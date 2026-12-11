import sqlite3InitModule, { type Database, type Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import type { Row, Schema, SqlDriver, SqlValue, SyncResponse } from "../../core/src/index.ts";
import {
  createSyncClient,
  createSyncSources,
  type Source,
  type SyncStatus,
} from "../../client/src/index.ts";
import {
  SyncWebError,
  type Bus,
  type Call,
  type ErrorCode,
  type Failure,
  type FromTab,
  type HostKind,
  type QueryResult,
  type Reply,
  type ToTab,
  type WebSyncStatus,
} from "./protocol.ts";

export type SyncWorkerOptions = {
  schema: Schema;
  /**
   * The server's base URL, such as `https://api.example.com`. A sourced schema has none: its servers arrive through
   * `setSources`.
   */
  endpoint?: string;
  /**
   * With a sourced schema, the bearer for one source's requests, made from the token `setToken` gave, such as a
   * short-lived token minted for that server. Without it every source gets that token itself.
   */
  authorize?: (source: Source, token: string) => string | Promise<string>;
  /** The database file inside OPFS. One host per filename serves every tab of the origin. */
  filename: string;
  /** `undefined` starts the loop without auth, a string starts it with the token, `null` waits for `setToken`. */
  token?: string | null;
  /** Sent with every sync request, such as an app's own client header. */
  headers?: Record<string, string>;
  /**
   * Runs in the host's worker before a sync that sends writes; see `SyncClientOptions.beforePush`. `source` is the
   * server the writes go to, in a sourced schema.
   */
  beforePush?: (source?: Source) => Promise<void>;
  interval?: number | null;
  maxBackoff?: number;
  pingInterval?: number;
  /** Where `sqlite3.wasm` is served from, when the bundler does not resolve it next to the worker script. */
  locateFile?: (file: string) => string;
};

/** The sync loop of the database: one client, or one per source of a sourced schema. */
type Engine = {
  start(): void;
  stop(): void;
  markDirty(): void;
  wake(): void;
  resume(): void;
  sync(source?: string): Promise<SyncResponse | null>;
  status(): Omit<WebSyncStatus, "host">;
  reset(): Promise<void>;
  setSources(sources: Source[]): Promise<void>;
};

type Host = {
  kind: "host";
  sqlite3: Sqlite3Static;
  db: Database;
  engine: Engine;
  started: boolean;
  touched: Set<string>;
};
type Role =
  | { kind: "peer"; inflight: Map<number, Call<HostKind>> }
  | { kind: "opening"; inflight: Map<number, Call<HostKind>> }
  | Host
  | { kind: "failed"; error: SyncWebError };

type WorkerScope = {
  postMessage(message: ToTab): void;
  addEventListener(type: "message", listener: (event: MessageEvent<FromTab>) => void): void;
  close(): void;
};
type InitModule = (config: {
  print: (text: string) => void;
  printErr: (text: string) => void;
  locateFile?: (file: string) => string;
}) => Promise<Sqlite3Static>;

type InstallPool = (
  options: Parameters<Sqlite3Static["installOpfsSAHPoolVfs"]>[0] & {
    forceReinitIfPreviouslyFailed?: boolean;
  },
) => ReturnType<Sqlite3Static["installOpfsSAHPoolVfs"]>;

const OPEN_RETRY_MS = 100;
const OPEN_DEADLINE_MS = 3000;
const HELD_ERRORS = new Set(["NoModificationAllowedError", "InvalidStateError"]);

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const failure = (error: unknown, fallback: ErrorCode): Failure =>
  error instanceof SyncWebError
    ? { code: error.code, message: error.message }
    : { code: fallback, message: message(error) };
const hidden = (table: string) => table.startsWith("_") || table.startsWith("sqlite_");

export function startSyncWorker(options: SyncWorkerOptions): void {
  const scope = self as unknown as WorkerScope;
  const name = `sync-engine:${options.filename}`;
  const bus = new BroadcastChannel(name);
  const from = crypto.randomUUID();
  const appTables = new Set(options.schema.tables.map((table) => table.name));
  let token = options.token;
  // Undefined until a tab says which servers to sync, so a host that never heard forgets none.
  let sources: Source[] | undefined;
  let role: Role = { kind: "peer", inflight: new Map() };
  let sqlite3Loading: Promise<Sqlite3Static> | null = null;
  const released = Promise.withResolvers<void>();

  if (typeof navigator.locks === "undefined") void becomeHost();
  else void navigator.locks.request(name, () => becomeHost().then(() => released.promise));
  if (typeof token === "string") bus.postMessage({ kind: "token", token } satisfies Bus);
  else bus.postMessage({ kind: "hello" } satisfies Bus);

  async function becomeHost() {
    const inflight =
      role.kind === "peer" || role.kind === "opening"
        ? role.inflight
        : new Map<number, Call<HostKind>>();
    role = { kind: "opening", inflight };
    try {
      const host = await open();
      if (sources) await host.engine.setSources(sources);
      if (token !== null) {
        host.engine.start();
        host.started = true;
      }
      role = host;
      bus.postMessage({ kind: "host" } satisfies Bus);
      for (const call of inflight.values()) scope.postMessage(await execute(host, call));
    } catch (error) {
      const typed =
        error instanceof SyncWebError ? error : new SyncWebError("open-failed", message(error));
      role = { kind: "failed", error: typed };
      for (const call of inflight.values()) scope.postMessage(refuse(call, typed));
    }
  }

  async function open(): Promise<Host> {
    sqlite3Loading ??= (sqlite3InitModule as unknown as InitModule)({
      print: () => {},
      printErr: () => {},
      locateFile: options.locateFile,
    });
    const sqlite3 = await sqlite3Loading;
    const deadline = Date.now() + OPEN_DEADLINE_MS;
    for (;;) {
      try {
        const pool = await (sqlite3.installOpfsSAHPoolVfs as InstallPool)({
          name: `sync-engine-${options.filename}`,
          directory: `/.sync-engine/${options.filename}`,
          // On failure the pool would otherwise remove its directory, which is another worker's live database.
          preserveOnInitFailure: true,
          forceReinitIfPreviouslyFailed: true,
        });
        return attach(sqlite3, new pool.OpfsSAHPoolDb(`/${options.filename}`));
      } catch (error) {
        const held = error instanceof Error && HELD_ERRORS.has(error.name);
        if (!held) throw new SyncWebError("open-failed", message(error));
        // The previous host's access handles are released a moment after its worker dies.
        if (Date.now() > deadline)
          throw new SyncWebError("already-open", "the database is open in another tab");
        await new Promise((resolve) => setTimeout(resolve, OPEN_RETRY_MS));
      }
    }
  }

  function attach(sqlite3: Sqlite3Static, db: Database): Host {
    const touched = new Set<string>();
    sqlite3.capi.sqlite3_update_hook(db, (_ctx, _op, _dbName, table) => void touched.add(table), 0);
    const driver: SqlDriver = {
      exec: (sql, params = []) =>
        db.exec({
          sql,
          bind: params.length ? params : undefined,
          rowMode: "object",
          returnValue: "resultRows",
        }) as Row[],
      transaction: (fn) => db.transaction(fn),
    };
    const status = (status: SyncStatus, source?: string) => {
      const change = { kind: "sync-status", status, ...(source ? { source } : {}) } satisfies Bus;
      scope.postMessage(change);
      bus.postMessage(change);
    };
    const engine = options.schema.sourced ? manySources(driver, status) : oneServer(driver, status);
    return { kind: "host", sqlite3, db, engine, started: false, touched };
  }

  function oneServer(driver: SqlDriver, onStatus: (status: SyncStatus) => void): Engine {
    if (!options.endpoint) throw new SyncWebError("open-failed", "the worker needs an endpoint");
    const { beforePush } = options;
    const client = createSyncClient({
      driver,
      schema: options.schema,
      endpoint: options.endpoint,
      token: () => token ?? "",
      headers: options.headers,
      beforePush: beforePush && (() => beforePush()),
      interval: options.interval,
      maxBackoff: options.maxBackoff,
      pingInterval: options.pingInterval,
    });
    client.migrate();
    client.onChange((tables) => notify([...tables]));
    client.onStatus(onStatus);
    return {
      start: client.start,
      stop: client.stop,
      markDirty: client.markDirty,
      wake: client.wake,
      resume: client.resume,
      sync: () => client.sync(),
      status: () => ({ ...client.status(), clientId: client.clientId() }),
      reset: client.reset,
      setSources: async () => {
        throw new SyncWebError("sync", "setSources needs a schema with sources");
      },
    };
  }

  function manySources(
    driver: SqlDriver,
    onStatus: (status: SyncStatus, source: string) => void,
  ): Engine {
    const { authorize, beforePush } = options;
    const set = createSyncSources({
      driver,
      schema: options.schema,
      token: (source) => (authorize ? authorize(source, token ?? "") : (token ?? "")),
      headers: options.headers,
      beforePush: beforePush && ((source) => beforePush(source)),
      interval: options.interval,
      maxBackoff: options.maxBackoff,
      pingInterval: options.pingInterval,
    });
    set.migrate();
    set.onChange((tables) => notify([...tables]));
    set.onStatus((source, status) => onStatus(status, source));
    return {
      start: set.start,
      stop: set.stop,
      markDirty: set.markDirty,
      wake: set.wake,
      resume: set.resume,
      async sync(source) {
        if (source !== undefined) return set.sync(source);
        const results = await Promise.allSettled(set.sources().map(({ id }) => set.sync(id)));
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
        return null;
      },
      status() {
        const each = set.status();
        const all = Object.values(each);
        const snapshots = all.flatMap((status) => (status.snapshot ? [status.snapshot.rows] : []));
        const paused = all.flatMap((status) =>
          status.pausedUntil !== null ? [status.pausedUntil] : [],
        );
        return {
          live: all.length > 0 && all.every((status) => status.live),
          syncing: all.some((status) => status.syncing),
          pending: Number(driver.exec("SELECT count(*) AS n FROM _outbox")[0]!.n),
          cursor: 0,
          lastError: all.find((status) => status.lastError)?.lastError ?? null,
          snapshot: snapshots.length
            ? { rows: snapshots.reduce((sum, rows) => sum + rows, 0) }
            : null,
          unauthorized: all.some((status) => status.unauthorized),
          pausedUntil: paused.length ? Math.max(...paused) : null,
          rejected: all.flatMap((status) => status.rejected),
          clientId: set.clientId(),
          sources: each,
        };
      },
      reset: set.reset,
      setSources: set.set,
    };
  }

  function notify(tables: string[]) {
    const change = { kind: "change", tables } satisfies Bus;
    scope.postMessage(change);
    bus.postMessage(change);
  }

  function query(host: Host, sql: string, params: SqlValue[]): QueryResult {
    const columns: string[] = [];
    const rows = host.db.exec({
      sql,
      bind: params.length ? params : undefined,
      rowMode: "array",
      returnValue: "resultRows",
      columnNames: columns,
    });
    return { columns, rows: rows as SqlValue[][] };
  }

  function rollbackIfOpen(host: Host): boolean {
    if (host.sqlite3.capi.sqlite3_get_autocommit(host.db) !== 0) return false;
    host.db.exec("ROLLBACK");
    return true;
  }

  function afterWrite(host: Host) {
    const tables = [...host.touched].filter((table) => !hidden(table));
    host.touched.clear();
    if (!tables.length) return;
    if (host.started && tables.some((table) => appTables.has(table))) host.engine.markDirty();
    notify(tables);
  }

  async function execute(host: Host, call: Call<HostKind>): Promise<Reply<HostKind>> {
    const { id } = call;
    try {
      switch (call.kind) {
        case "exec": {
          host.touched.clear();
          let result: QueryResult;
          try {
            result = query(host, call.sql, call.params);
          } catch (error) {
            rollbackIfOpen(host);
            throw error;
          }
          if (rollbackIfOpen(host)) {
            throw new SyncWebError(
              "explicit-transaction",
              "BEGIN is not allowed on the shared connection; use batch() to run statements in one transaction",
            );
          }
          afterWrite(host);
          return { id, kind: "exec", ok: true, result };
        }
        case "batch": {
          host.touched.clear();
          const result = host.db.transaction(() =>
            call.statements.map((statement) => query(host, statement.sql, statement.params ?? [])),
          );
          afterWrite(host);
          return { id, kind: "batch", ok: true, result };
        }
        case "sync":
          try {
            return { id, kind: "sync", ok: true, result: await host.engine.sync(call.source) };
          } catch (error) {
            return { id, kind: "sync", ok: false, error: failure(error, "sync") };
          }
        case "reset":
          await host.engine.reset();
          host.touched.clear();
          return { id, kind: "reset", ok: true, result: null };
        case "resume":
          host.engine.resume();
          return { id, kind: "resume", ok: true, result: null };
        case "status":
          return {
            id,
            kind: "status",
            ok: true,
            result: { ...host.engine.status(), host: true },
          };
      }
    } catch (error) {
      return { id, kind: call.kind, ok: false, error: failure(error, "sql") };
    }
  }

  const refuse = (call: Call, error: SyncWebError): Reply => ({
    id: call.id,
    kind: call.kind,
    ok: false,
    error: failure(error, "open-failed"),
  });

  function applyToken(next: string | null | undefined) {
    if (next === token) return;
    token = next;
    if (role.kind !== "host") return;
    const host = role;
    if (host.started) host.engine.stop();
    host.started = next !== null;
    if (host.started) host.engine.start();
  }

  /** A host that fails to apply the list keeps its old one, and the tab that sent it hears why. */
  async function applySources(next: Source[]) {
    sources = next;
    if (role.kind === "host") await role.engine.setSources(next);
  }

  function closeDown() {
    if (role.kind === "host") {
      if (role.started) role.engine.stop();
      role.db.close();
    }
    released.resolve();
    bus.close();
  }

  scope.addEventListener("message", async ({ data: call }) => {
    if (call.kind === "wake") {
      if (role.kind === "host") {
        if (role.started) role.engine.wake();
      } else if (role.kind === "peer") {
        bus.postMessage({ kind: "wake" } satisfies Bus);
      }
      return;
    }
    if (call.kind === "setToken") {
      applyToken(call.token);
      bus.postMessage({ kind: "token", token: call.token } satisfies Bus);
      scope.postMessage({ id: call.id, kind: "setToken", ok: true, result: null });
      return;
    }
    if (call.kind === "setSources") {
      bus.postMessage({ kind: "sources", sources: call.sources } satisfies Bus);
      try {
        await applySources(call.sources);
        scope.postMessage({ id: call.id, kind: "setSources", ok: true, result: null });
      } catch (error) {
        scope.postMessage({
          id: call.id,
          kind: "setSources",
          ok: false,
          error: failure(error, "sync"),
        });
      }
      return;
    }
    if (call.kind === "close") {
      closeDown();
      scope.postMessage({ id: call.id, kind: "close", ok: true, result: null });
      scope.close();
      return;
    }
    switch (role.kind) {
      case "host":
        scope.postMessage(await execute(role, call));
        return;
      case "peer":
        role.inflight.set(call.id, call);
        bus.postMessage({ kind: "call", from, call } satisfies Bus);
        return;
      case "opening":
        role.inflight.set(call.id, call);
        return;
      case "failed":
        role = { kind: "opening", inflight: new Map([[call.id, call]]) };
        void becomeHost();
    }
  });

  bus.addEventListener("message", async ({ data }: MessageEvent<Bus>) => {
    switch (data.kind) {
      case "call":
        if (role.kind === "host" || role.kind === "failed") {
          const reply =
            role.kind === "host" ? await execute(role, data.call) : refuse(data.call, role.error);
          bus.postMessage({ kind: "reply", to: data.from, reply } satisfies Bus);
        }
        return;
      case "reply": {
        if (data.to !== from || role.kind !== "peer" || !role.inflight.delete(data.reply.id))
          return;
        const { reply } = data;
        scope.postMessage(
          reply.kind === "status" && reply.ok
            ? { ...reply, result: { ...reply.result, host: false } }
            : reply,
        );
        return;
      }
      case "change":
      case "sync-status":
        scope.postMessage(data);
        return;
      case "host":
        if (role.kind === "peer") {
          for (const call of role.inflight.values())
            bus.postMessage({ kind: "call", from, call } satisfies Bus);
        }
        return;
      case "token":
        applyToken(data.token);
        return;
      case "sources":
        void applySources(data.sources).catch(() => {});
        return;
      case "hello":
        if (role.kind !== "host") return;
        bus.postMessage({ kind: "token", token } satisfies Bus);
        if (sources) bus.postMessage({ kind: "sources", sources } satisfies Bus);
        return;
      case "wake":
        if (role.kind === "host" && role.started) role.engine.wake();
        return;
    }
  });
}
