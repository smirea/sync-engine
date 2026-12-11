import type { DrizzleConfig } from "drizzle-orm";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import type { SqlValue, SyncResponse } from "../../core/src/index.ts";
import type { Source, SyncStatus } from "../../client/src/index.ts";
import {
  SyncWebError,
  type Call,
  type FromTab,
  type Input,
  type Kind,
  type Output,
  type QueryResult,
  type Statement,
  type ToTab,
  type WebSyncStatus,
} from "./protocol.ts";

export { SyncWebError };
export type { ErrorCode, QueryResult, Statement, WebSyncStatus } from "./protocol.ts";
export type { SyncWorkerOptions } from "./worker.ts";
export type { Source, SyncStatus };

export type WebDatabase = {
  exec(sql: string, params?: SqlValue[]): Promise<QueryResult>;
  /** Runs every statement in one transaction and answers one result per statement. */
  batch(statements: Statement[]): Promise<QueryResult[]>;
  /**
   * Syncs now. With a sourced schema, `source` names the server to sync and its response is answered; without it
   * every source syncs and the answer is null, rejecting with the first failure.
   */
  sync(source?: string): Promise<SyncResponse | null>;
  status(): Promise<WebSyncStatus>;
  /** A string starts or re-authenticates the sync loop, `null` stops it. Reaches every tab's worker. */
  setToken(token: string | null): Promise<void>;
  /**
   * The servers a sourced schema syncs from now on (`SyncSources.set`): a source no longer listed loses its rows, so
   * pass only a list known to be whole. Reaches every tab's worker.
   */
  setSources(sources: Source[]): Promise<void>;
  /** Empties the database for every tab, as a fresh one: before another user signs in. Stop the loop first. */
  reset(): Promise<void>;
  /** Lifts a quota pause at once, such as after the server's quota was reset; see `SyncClient.resume`. */
  resume(): Promise<void>;
  /** Fires with the tables a local write or a pull touched, in this tab or any other. */
  onChange(listener: (tables: ReadonlySet<string>) => void): () => void;
  /**
   * Fires with the host's status after each of its syncs settles, failed or not, in every tab. `source` is the
   * server that synced, in a sourced schema.
   */
  onStatus(listener: (status: SyncStatus, source?: string) => void): () => void;
  /** Closes this tab's worker. Another tab's worker takes over the database when this one hosted it. */
  close(): Promise<void>;
};

type Pending = { resolve: (value: unknown) => void; reject: (error: SyncWebError) => void };

export function openSyncDatabase({ worker }: { worker: Worker }): WebDatabase {
  const pending = new Map<number, Pending>();
  const listeners = new Set<(tables: ReadonlySet<string>) => void>();
  const statusListeners = new Set<(status: SyncStatus, source?: string) => void>();
  let next = 1;
  let closed = false;

  const fail = (error: SyncWebError) => {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };
  worker.addEventListener("message", ({ data }: MessageEvent<ToTab>) => {
    if (data.kind === "sync-status") {
      for (const listener of statusListeners) listener(data.status, data.source);
      return;
    }
    if (!("id" in data)) {
      const tables = new Set(data.tables);
      for (const listener of listeners) listener(tables);
      return;
    }
    const waiting = pending.get(data.id);
    if (!waiting) return;
    pending.delete(data.id);
    if (data.ok) waiting.resolve(data.result);
    else waiting.reject(new SyncWebError(data.error.code, data.error.message));
  });
  worker.addEventListener("error", (event) => fail(new SyncWebError("open-failed", event.message)));

  // Dedicated workers have no `document` and unreliable `online` delivery across browsers; forward both from the page.
  const sendWake = () => {
    if (!closed) worker.postMessage({ kind: "wake" } satisfies FromTab);
  };
  const onVisibility = () => {
    if (globalThis.document?.visibilityState === "visible") sendWake();
  };
  globalThis.document?.addEventListener("visibilitychange", onVisibility);
  globalThis.window?.addEventListener("online", sendWake);

  function call<K extends Kind>(kind: K, input: Input<K>): Promise<Output<K>> {
    if (closed) return Promise.reject(new SyncWebError("closed", "the database is closed"));
    const id = next++;
    return new Promise<Output<K>>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      worker.postMessage({ id, kind, ...input } as Call<K>);
    });
  }

  return {
    exec: (sql, params = []) => call("exec", { sql, params }),
    batch: (statements) => call("batch", { statements }),
    sync: (source) => call("sync", source === undefined ? {} : { source }),
    status: () => call("status", {}),
    setToken: async (token) => void (await call("setToken", { token })),
    setSources: async (sources) => void (await call("setSources", { sources })),
    reset: async () => void (await call("reset", {})),
    resume: async () => void (await call("resume", {})),
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    onStatus(listener) {
      statusListeners.add(listener);
      return () => void statusListeners.delete(listener);
    },
    async close() {
      globalThis.document?.removeEventListener("visibilitychange", onVisibility);
      globalThis.window?.removeEventListener("online", sendWake);
      await call("close", {});
      closed = true;
      worker.terminate();
      fail(new SyncWebError("closed", "the database is closed"));
    },
  };
}

type Method = "run" | "all" | "values" | "get";
const shape = (method: Method, result: QueryResult) => ({
  rows: method === "get" ? (result.rows[0] as unknown[]) : method === "run" ? [] : result.rows,
});

/**
 * Drizzle over the worker. `db.batch([...])` is the transactional form; `db.transaction()` sends a bare `BEGIN`,
 * which the shared connection refuses with `explicit-transaction`.
 */
export function drizzleSyncDatabase<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(db: WebDatabase, config?: DrizzleConfig<TSchema>) {
  return drizzle<TSchema>(
    async (sql, params, method) => shape(method, await db.exec(sql, params as SqlValue[])),
    async (statements) => {
      const results = await db.batch(
        statements.map((statement) => ({
          sql: statement.sql,
          params: statement.params as SqlValue[],
        })),
      );
      return results.map((result, i) => shape(statements[i]!.method, result));
    },
    config,
  );
}
