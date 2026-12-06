import { isQuotaExceededError } from "./errors.ts";
import {
  isMissingMetaTableError,
  migrate,
  migrateServerEngine,
  serverSchemaFingerprint,
} from "./schema.ts";
import { rowKey, upsert } from "./sql.ts";
import type {
  After,
  Column,
  PulledRow,
  Rejected,
  Row,
  Schema,
  SqlDriver,
  SqlValue,
  SyncRequest,
  SyncResponse,
  Table,
  Value,
  Values,
  Write,
} from "./types.ts";

/**
 * The app's rules, run by the space inside the sync transaction with the context the app passed for the request (the
 * signed-in user, say). Every hook is synchronous, since the transaction is.
 */
export type SpaceHooks<C> = {
  /**
   * Runs for each write that passed the column checks, before it applies. Answers the write to apply, which may carry
   * other values (a stamp the server owns), a string to refuse it with that reason, or null to skip it: acked and not
   * counted, like a patch of a missing row. A patch of a missing row never reaches it.
   */
  admit?(write: Write, context: C): Write | string | null;
  /**
   * Runs once after a request's writes applied, with the writes that counted, as applied. `server` writes rows of its
   * own in the same transaction (derived rows), which count and sync like any other but skip the hooks.
   */
  landed?(writes: readonly Write[], context: C, server: ServerWriter): void;
  /** What the request's reader may pull. Without it every reader pulls every row. */
  view?(context: C): View;
};

/**
 * One reader's slice of the space. `sees` decides each live row of a pull. Tombstones always pass: the reader deletes a
 * row it never had at no cost, and the server no longer knows whose the row was. `expand` runs on a delta before the
 * filter and answers rows to add, such as the rows a new grant opened or tombstones for the rows a lost grant closed.
 */
export type View = {
  sees(table: string, values: Values): boolean;
  expand?(rows: readonly PulledRow[]): PulledRow[];
};

export type ServerWriter = {
  put(table: string, id: string, values: Values): void;
  patch(table: string, id: string, values: Values): void;
  delete(table: string, id: string): void;
};

/** A write the server makes for itself through `Space.write`, which has no client sequence. */
export type ServerWrite =
  | { table: string; id: string; op: "put" | "patch"; values: Values }
  | { table: string; id: string; op: "delete" };

/**
 * Server-only schema, indexes, and idempotent seed migrations owned by the app and gated by `space.migrate()`'s single
 * `_meta['server_schema']` fingerprint check so cold wakes cost one primary-key lookup.
 */
export type ServerMigration = {
  /** Stable identifier for the app's server-only schema, indexes, and seed version. */
  descriptor: string;
  /** Runs inside `space.migrate()`'s transaction after synced and engine tables exist. */
  apply(driver: SqlDriver, server: ServerWriter): void;
};

export type SpaceOptions<C = void> = {
  hooks?: SpaceHooks<C>;
  /** Milliseconds a tombstone stays before compaction may drop it. Default 30 days. */
  retention?: number;
  /** Milliseconds between compactions, checked at the end of every sync. Default one hour. */
  compactEvery?: number;
  /** Most rows in one protocol 2 snapshot page. Default 1000. */
  pageSize?: number;
  now?: () => number;
  /** Optional app-owned server tables, indexes, and versioned seeds run inside `migrate()`. */
  serverMigration?: ServerMigration;
  /** Called after a committed transaction advances `head` (sync, write, change, or migration seed). */
  onHead?: (head: number) => void;
};

export type Space<C = void> = {
  migrate(): void;
  sync(request: SyncRequest, context: C): SyncResponse;
  /** The id minted when the space was created, which every protocol 2 response carries. */
  space(): string;
  /**
   * Applies the server's own writes through the hooks, as the client `server`, in one transaction. With `atomic`, one
   * refusal rolls the whole call back and nothing applies. Answers the refusals and the head after the call.
   */
  write(
    writes: readonly ServerWrite[],
    context: C,
    options?: { atomic?: boolean },
  ): { rejected: Rejected[]; head: number };
  /**
   * Runs `fn` in one transaction with a writer whose rows count and sync like any other, without the hooks, as the
   * client `server`: the app's derived rows outside a sync, such as grants recomputed after a share changes.
   */
  change<T>(fn: (server: ServerWriter) => T): T;
  /** Drops tombstones older than `retention`, moves the horizon up to them and returns it. */
  compact(): number;
  head(): number;
  dump(): Record<string, Row[]>;
};

const DAY = 86_400_000;

type Checked = { values: Values } | { reason: string };

function checkValue(column: Column, value: Value): string | null {
  if (value === null) return column.notNull ? `${column.name}: NOT NULL` : null;
  let parsed: unknown = value;
  if (typeof value === "string") {
    if (column.type !== "TEXT") return `${column.name}: expected ${column.type}`;
    if (column.json) {
      try {
        parsed = JSON.parse(value);
      } catch {
        return `${column.name}: invalid JSON`;
      }
    }
  } else if (
    column.type === "TEXT" ||
    !Number.isFinite(value) ||
    (column.type === "INTEGER" && !Number.isInteger(value))
  ) {
    return `${column.name}: expected ${column.type}`;
  }
  if (column.validate) {
    const result = column.validate.safeParse(parsed);
    if (!result.success) return `${column.name}: ${result.error.issues[0]?.message ?? "invalid"}`;
  }
  return null;
}

function checkValues(table: Table, write: Extract<Write, { values: Values }>): Checked {
  const values: Values = {};
  for (const column of table.columns) {
    if (column.name === "id") {
      const reason = checkValue(column, write.id);
      if (reason) return { reason };
      continue;
    }
    const given = write.values[column.name];
    if (given === undefined) {
      if (write.op === "patch") continue;
      if (column.default !== undefined) values[column.name] = column.default;
      else if (column.notNull) return { reason: `${column.name}: required` };
      else values[column.name] = null;
      continue;
    }
    const reason = checkValue(column, given);
    if (reason) return { reason };
    values[column.name] = given;
  }
  return { values };
}

const columnList = (table: Table) => table.columns.map((c) => c.name).join(", ");
const wire = (table: Table, row: Row): Values =>
  Object.fromEntries(table.columns.map((c) => [c.name, row[c.name] as Value]));

/** The client id the space's own writes are logged under. */
export const SERVER_CLIENT = "server";

export function createSpace<C = void>(
  driver: SqlDriver,
  schema: Schema,
  options: SpaceOptions<C> = {},
): Space<C> {
  const tables = new Map(schema.tables.map((table) => [table.name, table]));
  const retention = options.retention ?? 30 * DAY;
  const compactEvery = options.compactEvery ?? DAY / 24;
  const pageSize = options.pageSize ?? 1000;
  const now = options.now ?? Date.now;
  const hooks = options.hooks ?? {};
  if (!Number.isInteger(pageSize) || pageSize < 1)
    throw new Error(`pageSize must be a positive integer, got ${pageSize}`);
  if (retention < 0 || compactEvery < 0)
    throw new Error("retention and compactEvery must not be negative");

  const fingerprint = serverSchemaFingerprint(schema, options.serverMigration?.descriptor);

  let txDepth = 0;
  let txHead: number | null = null;
  let txHeadStart: number | null = null;
  let txHeadDirty = false;

  const meta = (key: string) => {
    const row = driver.exec("SELECT value FROM _meta WHERE key = ?", [key])[0];
    if (!row) throw new Error("space is not migrated");
    return Number(row.value);
  };
  const setMeta = (key: string, value: number) =>
    driver.exec("UPDATE _meta SET value = ? WHERE key = ?", [value, key]);
  const spaceId = () =>
    String(driver.exec("SELECT value FROM _meta WHERE key = 'space'")[0]!.value);

  const readHead = (): number => {
    if (txDepth > 0 && txHead !== null) return txHead;
    const value = meta("head");
    if (txDepth > 0) {
      txHead = value;
      txHeadStart = value;
    }
    return value;
  };

  const nextSeq = (): number => {
    const seq = readHead() + 1;
    if (txDepth > 0) {
      txHead = seq;
      txHeadDirty = true;
    } else {
      setMeta("head", seq);
    }
    return seq;
  };

  function withTx<T>(fn: () => T): T {
    const outer = txDepth === 0;
    let notifyHead: number | null = null;
    const result = driver.transaction(() => {
      txDepth++;
      try {
        const value = fn();
        if (outer && txHeadDirty && txHead !== null) {
          setMeta("head", txHead);
          if (txHeadStart === null || txHead > txHeadStart) notifyHead = txHead;
          txHeadDirty = false;
        }
        return value;
      } finally {
        txDepth--;
        if (outer) {
          txHead = null;
          txHeadStart = null;
          txHeadDirty = false;
        }
      }
    });
    if (notifyHead !== null) options.onHead?.(notifyHead);
    return result;
  }

  function loadSyncMeta() {
    const rows = driver.exec(
      "SELECT key, value FROM _meta WHERE key IN ('head', 'horizon', 'compacted_at', 'space')",
    );
    const map = new Map<string, SqlValue>();
    for (const row of rows) map.set(String(row.key), row.value!);
    if (!map.has("head") || !map.has("horizon") || !map.has("compacted_at") || !map.has("space")) {
      throw new Error("space is not migrated");
    }
    const head = Number(map.get("head"));
    if (txDepth > 0 && txHead === null) {
      txHead = head;
      txHeadStart = head;
    }
    return {
      head: txHead ?? head,
      horizon: Number(map.get("horizon")),
      compactedAt: Number(map.get("compacted_at")),
      space: String(map.get("space")),
    };
  }

  const live = (table: Table, row: Row): PulledRow => ({
    table: table.name,
    id: String(row.id),
    deleted: 0,
    values: wire(table, row),
  });

  const current = (table: Table, id: string, deleted: SqlValue | undefined): PulledRow[] => {
    if (deleted) return [{ table: table.name, id, deleted: 1 }];
    const row = driver.exec(`SELECT ${columnList(table)} FROM ${table.name} WHERE id = ?`, [id])[0];
    return row ? [live(table, row)] : [];
  };

  function snapshot(
    scope: readonly Table[],
    after: After | null,
    limit: number | null,
  ): { rows: PulledRow[]; next: After | null } {
    const rows: PulledRow[] = [];
    const found = after ? scope.findIndex((table) => table.name === after.table) : -1;
    const start = Math.max(0, found);
    for (let i = start; i < scope.length; i++) {
      const table = scope[i]!;
      const from = after && i === found ? [after.id] : [];
      const sql = `SELECT ${columnList(table)} FROM ${table.name}${from.length ? " WHERE id > ?" : ""} ORDER BY id LIMIT ?`;
      for (const row of driver.exec(sql, [...from, limit === null ? -1 : limit + 1 - rows.length]))
        rows.push(live(table, row));
      if (limit !== null && rows.length > limit) {
        rows.length = limit;
        const last = rows[limit - 1]!;
        return { rows, next: { table: last.table, id: last.id } };
      }
    }
    return { rows, next: null };
  }

  const delta = (cursor: number): PulledRow[] =>
    driver
      .exec('SELECT "table", id, deleted FROM _changes WHERE seq > ? ORDER BY seq', [cursor])
      .flatMap((change) => {
        const table = tables.get(String(change.table));
        return table ? current(table, String(change.id), change.deleted) : [];
      });

  function withRejected(
    rows: PulledRow[],
    rejected: readonly { table: string; id: string }[],
  ): PulledRow[] {
    const seen = new Set(rows.map((row) => rowKey(row.table, row.id)));
    for (const { table: name, id } of rejected) {
      const table = tables.get(name);
      if (!table || seen.has(rowKey(name, id))) continue;
      seen.add(rowKey(name, id));
      const change = driver.exec('SELECT deleted FROM _changes WHERE "table" = ? AND id = ?', [
        name,
        id,
      ])[0];
      rows.push(
        ...(change
          ? current(table, id, change.deleted)
          : [{ table: name, id, deleted: 1 as const }]),
      );
    }
    return rows;
  }

  /**
   * The reader's rows: a live row it does not see is dropped, or becomes a tombstone when `hide` names it, as for a
   * refused write. A dropped row does not count as sent, so a tombstone `expand` adds for it later still goes out, as
   * for a row that changed in the same delta that took the reader's grant away. Other readers' rows never go out as
   * tombstones: their ids can name users and grants.
   */
  function filtered(
    view: View,
    rows: readonly PulledRow[],
    hide: ReadonlySet<string>,
  ): PulledRow[] {
    const sent = new Set<string>();
    const out: PulledRow[] = [];
    for (const row of rows) {
      const key = rowKey(row.table, row.id);
      if (sent.has(key)) continue;
      if (row.deleted || view.sees(row.table, row.values)) out.push(row);
      else if (hide.has(key)) out.push({ table: row.table, id: row.id, deleted: 1 });
      else continue;
      sent.add(key);
    }
    return out;
  }

  function compactNow(currentHorizon?: number): number {
    const at = now();
    const cutoff = at - retention;
    // `seq + 0` defeats SQLite's reverse-scan MIN/MAX heuristic on `_changes_seq`, which would otherwise scan every
    // live row when no tombstone is expired, keeping the query on the covering partial index `_changes_deleted_at`.
    const expired = driver.exec(
      "SELECT max(seq + 0) AS seq FROM _changes WHERE deleted = 1 AND deleted_at < ?",
      [cutoff],
    )[0]?.seq;
    let horizon = currentHorizon ?? meta("horizon");
    if (expired !== null && expired !== undefined) {
      horizon = Math.max(horizon, Number(expired));
      driver.exec("DELETE FROM _changes WHERE deleted = 1 AND deleted_at < ?", [cutoff]);
      setMeta("horizon", horizon);
    }
    setMeta("compacted_at", at);
    return horizon;
  }

  const touch = (write: Pick<Write, "table" | "id" | "op">, deleted: 0 | 1) => {
    const seq = nextSeq();
    const deletedAt = deleted === 1 ? now() : null;
    driver.exec(
      'INSERT INTO _changes ("table", id, seq, deleted, deleted_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT("table", id) DO UPDATE SET seq = excluded.seq, deleted = excluded.deleted, deleted_at = excluded.deleted_at',
      [write.table, write.id, seq, deleted, deletedAt],
    );
  };

  /** Runs a checked write. Answers whether it counted. */
  const apply = (table: Table, write: Write): boolean => {
    switch (write.op) {
      case "delete":
        driver.exec(`DELETE FROM ${table.name} WHERE id = ?`, [write.id]);
        touch(write, 1);
        return true;
      case "put":
        upsert(driver, table.name, write.id, write.values);
        touch(write, 0);
        return true;
      case "patch": {
        const names = Object.keys(write.values);
        if (names.length) {
          driver.exec(
            `UPDATE ${table.name} SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE id = ?`,
            [...names.map((n) => write.values[n]!), write.id],
          );
        }
        touch(write, 0);
        return true;
      }
    }
  };

  const checked = (table: Table, write: Write): Write | string | null => {
    if (write.op === "delete") return write;
    const checked = checkValues(table, write);
    if ("reason" in checked) return checked.reason;
    if (
      write.op === "patch" &&
      !driver.exec(`SELECT 1 FROM ${table.name} WHERE id = ?`, [write.id]).length
    )
      return null;
    return { ...write, values: checked.values };
  };

  /**
   * Runs `admit` on one checked write. A throw refuses that write alone instead of failing the client's every sync,
   * and the write it answers is checked again, so a stamp of the wrong type is refused like a client's, and it may
   * not move to another table, row, or op.
   */
  function admitted(table: Table, write: Write, context: C): Write | string | null {
    let outcome: Write | string | null;
    try {
      outcome = hooks.admit!(write, context);
    } catch (error) {
      if (isQuotaExceededError(error)) throw error;
      return `admit failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (outcome === null || typeof outcome === "string") return outcome;
    if (outcome.table !== write.table || outcome.id !== write.id || outcome.op !== write.op) {
      return "admit changed the write's table, id or op";
    }
    return checked(table, outcome);
  }

  /**
   * Applies writes in the given order and answers the refusals. The transaction-local head advances as each write
   * counts, so the derived writes of `landed` follow on from it and `_meta.head` is written once at commit.
   */
  function applyAll(
    writes: readonly Write[],
    context: C,
  ): { rejected: Rejected[]; skipped: { table: string; id: string }[] } {
    const rejected: Rejected[] = [];
    const skipped: { table: string; id: string }[] = [];
    const counted: Write[] = [];

    for (const write of writes) {
      const table = tables.get(write.table);
      let outcome: Write | string | null = table
        ? checked(table, write)
        : `unknown table ${write.table}`;
      if (outcome !== null && typeof outcome !== "string" && hooks.admit)
        outcome = admitted(table!, outcome, context);
      if (typeof outcome === "string") {
        rejected.push({ seq: write.seq, table: write.table, id: write.id, reason: outcome });
        continue;
      }
      if (!outcome) skipped.push({ table: write.table, id: write.id });
      else if (apply(table!, outcome)) counted.push(outcome);
    }

    if (counted.length && hooks.landed) hooks.landed(counted, context, writer);
    return { rejected, skipped };
  }

  const writer: ServerWriter = (() => {
    const derived = (op: Write["op"], name: string, id: string, values?: Values) => {
      const table = tables.get(name);
      if (!table) throw new Error(`unknown table ${name}`);
      const write = { seq: 0, table: name, id, op, values: values ?? {} } as Write;
      const outcome = checked(table, write);
      if (typeof outcome === "string") throw new Error(`${name} ${id}: ${outcome}`);
      if (outcome) apply(table, outcome);
    };
    return {
      put: (table, id, values) => derived("put", table, id, values),
      patch: (table, id, values) => derived("patch", table, id, values),
      delete: (table, id) => derived("delete", table, id),
    };
  })();

  function sync(request: SyncRequest, context: C): SyncResponse {
    return withTx(() => {
      const syncMeta = loadSyncMeta();
      const acked = Number(
        driver.exec("SELECT seq FROM _clients WHERE client = ?", [request.client])[0]?.seq ?? 0,
      );
      let last = acked;
      const fresh: Write[] = [];
      const replayed: Write[] = [];
      for (const write of request.writes.toSorted((x, y) => x.seq - y.seq)) {
        if (write.seq <= last) {
          replayed.push(write);
          continue;
        }
        last = write.seq;
        fresh.push(write);
      }
      const { rejected, skipped } = fresh.length
        ? applyAll(fresh, context)
        : { rejected: [], skipped: [] };

      if (last !== acked) {
        driver.exec(
          "INSERT INTO _clients (client, seq) VALUES (?, ?) ON CONFLICT(client) DO UPDATE SET seq = excluded.seq",
          [request.client, last],
        );
      }
      const head = readHead();
      const space = syncMeta.space;
      // A cursor counts only in the space that issued it, so one from another space would skip rows: it gets a snapshot
      // like cursor 0, from the first page, since an `after` it carries is another space's too. The client stores this
      // space with the first page, so its next pages match and advance.
      const foreign =
        request.protocol === 2 && request.space !== undefined && request.space !== space;
      const paged = request.protocol === 2;
      const after = paged && !foreign ? (request.after ?? null) : null;
      // A cursor past the head was issued by another space too, for a client that sends no space. The client keeps it
      // until its snapshot's last page, so its later pages still carry it and must continue from `after`.
      // A cursor below the horizon may have missed tombstones that are gone, so it gets a snapshot like cursor 0.
      const full =
        foreign ||
        after !== null ||
        request.cursor === 0 ||
        request.cursor > head ||
        request.cursor < syncMeta.horizon;
      // A refresh rides on a cursor that is good for a delta: the client keeps that cursor and pulls the delta once
      // the tables are in. A cursor that gets a full snapshot gets it from the first page, whatever the refresh says.
      const refresh = request.protocol === 2 && !full ? request.refresh : undefined;
      const scope = refresh && schema.tables.filter((table) => refresh.tables.includes(table.name));
      const snapshotting = full || scope !== undefined;

      // Empty pull at current head: no writes arrived and no row in `_changes` has `seq > head`, so skip both
      // `_changes` and the app view hook while preserving the client's real `acked` and periodic compaction.
      if (request.writes.length === 0 && !snapshotting && request.cursor === head) {
        if (now() - syncMeta.compactedAt > compactEvery) compactNow(syncMeta.horizon);
        const response: SyncResponse = { head, acked: last, rejected: [], snapshot: false, rows: [] };
        if (paged) {
          response.next = null;
          response.space = space;
        }
        return response;
      }

      const page = scope
        ? snapshot(scope, refresh!.after ?? null, pageSize)
        : full
          ? snapshot(schema.tables, after, paged ? pageSize : null)
          : { rows: delta(request.cursor), next: null };
      const view = hooks.view?.(context);
      // A skipped write was acked without landing, so the client gets the server's row back like a refused one. So
      // does a replayed write: the response that told the client whether it landed, and with which row, was lost.
      const repaired = [...rejected, ...skipped, ...replayed];
      let rows = withRejected(
        view?.expand && !snapshotting ? [...page.rows, ...view.expand(page.rows)] : page.rows,
        repaired,
      );
      if (view) rows = filtered(view, rows, new Set(repaired.map((r) => rowKey(r.table, r.id))));
      const response: SyncResponse = { head, acked: last, rejected, snapshot: snapshotting, rows };
      if (paged) {
        response.next = page.next;
        response.space = space;
      }
      if (scope) response.tables = scope.map((table) => table.name);
      if (now() - syncMeta.compactedAt > compactEvery) compactNow(syncMeta.horizon);
      return response;
    });
  }

  function write(writes: readonly ServerWrite[], context: C, { atomic = false } = {}) {
    const run = () => {
      const { rejected } = applyAll(
        writes.map((write) => ({ ...write, seq: 0 }) as Write),
        context,
      );
      if (atomic && rejected.length) throw new Refused(rejected);
      return { rejected, head: readHead() };
    };
    try {
      return withTx(run);
    } catch (error) {
      if (error instanceof Refused) return { rejected: error.rejected, head: readHead() };
      throw error;
    }
  }

  return {
    migrate() {
      let current: string | null = null;
      try {
        const row = driver.exec("SELECT value FROM _meta WHERE key = 'server_schema'")[0];
        current = row ? String(row.value) : null;
      } catch (error) {
        if (!isMissingMetaTableError(error)) throw error;
      }
      if (current === fingerprint) return;
      withTx(() => {
        migrate(driver, schema, "server");
        migrateServerEngine(driver, now());
        driver.exec(
          "INSERT OR IGNORE INTO _meta (key, value) VALUES ('head', 0), ('horizon', 0), ('compacted_at', 0)",
        );
        driver.exec("INSERT OR IGNORE INTO _meta (key, value) VALUES ('space', ?)", [
          crypto.randomUUID(),
        ]);
        options.serverMigration?.apply(driver, writer);
        driver.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('server_schema', ?)", [
          fingerprint,
        ]);
      });
    },
    space: spaceId,
    sync,
    write,
    change: (fn) => withTx(() => fn(writer)),
    compact: () => withTx(() => compactNow()),
    head: readHead,
    dump: () =>
      Object.fromEntries(
        schema.tables.map((table) => [
          table.name,
          driver.exec(`SELECT ${columnList(table)} FROM ${table.name} ORDER BY id`),
        ]),
      ),
  };
}

class Refused extends Error {
  constructor(readonly rejected: Rejected[]) {
    super("refused");
  }
}
