import { isQuotaExceededError } from "./errors.ts";
import {
  isMissingMetaTableError,
  keyWithoutRowid,
  migrate,
  migrateServerEngine,
  serverSchemaFingerprint,
} from "./schema.ts";
import { withSeries } from "./series.ts";
import { rowKey, upsert } from "./sql.ts";
import type {
  After,
  HeldRows,
  Column,
  LiveMessage,
  LiveReader,
  PatchedRow,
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
 * One reader's slice of the space. `sees` decides each live row of a pull. A tombstone passes unless `forgets` refuses
 * it: the reader deletes a row it never had at no cost, and the server no longer knows whose the row was, so only an
 * id that says so itself, such as one that starts with its reader, can be held back. `expand` runs on a delta before
 * the filter and answers rows to add, such as the rows a new grant opened or tombstones for the rows a lost grant
 * closed.
 */
export type View = {
  sees(table: string, values: Values): boolean;
  /** Whether a tombstone goes to the reader. Without it every tombstone does. */
  forgets?(table: string, id: string): boolean;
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
  /**
   * Milliseconds a tombstone stays before compaction may drop it. Default 90 days: a device away for longer pulls
   * every row again, and a tombstone kept is one small row.
   */
  retention?: number;
  /** Milliseconds between compactions, checked at the end of every sync. Default one day: each one writes a row. */
  compactEvery?: number;
  /** Most rows in one protocol 2 snapshot page. Default 1000. */
  pageSize?: number;
  /**
   * The size of values, in characters, past which a protocol 2 snapshot page ends early. Default 4,000,000: a page of
   * a thousand large rows would otherwise be one response of that many rows, held whole in the server's memory.
   */
  pageChars?: number;
  now?: () => number;
  /** Optional app-owned server tables, indexes, and versioned seeds run inside `migrate()`. */
  serverMigration?: ServerMigration;
  /** Called after a committed transaction advances `head` (sync, write, change, or migration seed). */
  onHead?: (head: number) => void;
  /**
   * Called where `onHead` is, with what the transaction changed. A server hands it to `live` for each open socket, so
   * a reader gets the change itself and makes no request.
   */
  onCommit?: (commit: Commit) => void;
  /** Most bytes of a live message that carries changes; a larger one goes out as a nudge and is pulled. Default 128 KB. */
  liveBytes?: number;
};

/** One row a transaction changed, as a reader who held the row before needs it. */
export type CommitChange = {
  readonly table: string;
  readonly id: string;
  /** `full` holds every column of a row that did not exist; `patch` only the columns whose value changed. */
  readonly kind: "full" | "patch" | "deleted";
  readonly values: Values;
};

/** What one committed transaction changed, from the head before it to the head after. */
export type Commit = {
  readonly from: number;
  readonly head: number;
  /** The client whose sync it was, null for the server's own writes. */
  readonly client: string | null;
  readonly changes: readonly CommitChange[];
};

export type Space<C = void> = {
  migrate(): void;
  sync(request: SyncRequest, context: C): SyncResponse;
  /** The id minted when the space was created, which every protocol 2 response carries. */
  space(): string;
  /**
   * The first message for a live socket: the head and the space, with the changes since the reader's cursor when it
   * named one that a delta answers, so a reconnect that missed a few rows makes no request.
   */
  greet(reader: LiveReader, context: C): string;
  /**
   * What to send one live socket for a commit, from inside `onCommit`: the changes for a reader at revision 1, a
   * nudge to pull for an older one or when the changes exceed `liveBytes`, and null for the socket of the client
   * that made the commit, which has them in its response.
   */
  live(commit: Commit, reader: Pick<LiveReader, "rev" | "client">, context: C): string | null;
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

/**
 * How a change comes back to the client that synced it: not at all when its own write applied as sent, as the
 * columns that changed when the server wrote the row, or as the whole current row when its write applied otherwise.
 */
type Echo = 0 | 1 | 2;
const [ECHO_NONE, ECHO_SPARSE, ECHO_CURRENT] = [0, 1, 2] as const;

/** The most seqs a reconnecting reader may be behind for the greeting to carry what it missed. */
const GREETED_SEQS = 128;

/** How far `_meta.head` is set ahead of the head each time the head reaches it: one row written per this many seqs. */
const HEAD_RESERVE = 64;
/** The rows a snapshot page reads first. Each later read of the page asks for four times as many. */
const FIRST_BATCH = 16;
type Scope = { table: Table; only?: Values };
/** A row of a snapshot page the reader already holds as it is. */
type Held = { table: string; id: string; held: true };
type Tracked = {
  table: string;
  id: string;
  kind: CommitChange["kind"];
  values: Values;
  echo: Echo;
  /** The seq its last write took, and how many writes the transaction made to it. */
  seq: number;
  touches: number;
};

/** Whether the server's row now holds what the client's own copy does, given that it held the row as it was before. */
function asSent(table: Table, sent: Write, applied: Write): boolean {
  if (sent.op === "delete" || applied.op === "delete") return true;
  for (const name of Object.keys(sent.values)) {
    // A column the server lacks stays on the client only, which the row coming back resets.
    if (!table.columns.some((column) => column.name === name)) return false;
  }
  for (const [name, value] of Object.entries(applied.values)) {
    const given = sent.values[name];
    // A put the client sent without a column comes from a client that lacks the column.
    if (given === undefined ? applied.op === "patch" : given !== value) return false;
  }
  return true;
}

const withoutId = (row: PulledRow): PulledRow => {
  if (row.deleted || !("id" in row.values)) return row;
  const { id: _, ...values } = row.values;
  return { ...row, values };
};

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
  const everything: Scope[] = schema.tables.map((table) => ({ table }));
  const retention = options.retention ?? 90 * DAY;
  const compactEvery = options.compactEvery ?? DAY;
  const pageSize = options.pageSize ?? 1000;
  const pageChars = options.pageChars ?? 4_000_000;
  const liveBytes = options.liveBytes ?? 131_072;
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
  let txHeadSettled = true;
  let txCeiling = 0;
  let txHorizon = 0;
  let txChanges = new Map<string, Tracked>();
  let txClient: string | null = null;
  let txLost = false;
  /** Whether the app's own code ran in the transaction: a hook, a `change` or a migration, which may roll back a savepoint. */
  let txGuest = false;
  /** Commits whose tracked changes cannot be trusted, so a reader is told only that the head moved. */
  const untracked = new WeakSet<Commit>();

  const meta = (key: string) => {
    const row = driver.exec("SELECT value FROM _meta WHERE key = ?", [key])[0];
    if (!row) throw new Error("space is not migrated");
    return Number(row.value);
  };
  /** A key a database restored from an older backup may lack until its next migrate. */
  const metaOr = (key: string, missing: number) =>
    Number(driver.exec("SELECT value FROM _meta WHERE key = ?", [key])[0]?.value ?? missing);
  const setMeta = (key: string, value: number) =>
    driver.exec("UPDATE _meta SET value = ? WHERE key = ?", [value, key]);
  const spaceId = () =>
    String(driver.exec("SELECT value FROM _meta WHERE key = 'space'")[0]!.value);

  /**
   * The head is the highest seq in `_changes`, so a commit writes no row to say it moved. The horizon is its floor:
   * the tombstones compaction drops may hold the highest seq, and a restore sets the horizon ahead of every cursor.
   */
  const storedHead = (horizon: number) =>
    Math.max(horizon, Number(driver.exec("SELECT max(seq) AS seq FROM _changes")[0]?.seq ?? 0));

  const enterHead = (ceiling: number, horizon: number): number => {
    const head = storedHead(horizon);
    if (txDepth > 0) {
      txHead = head;
      txHeadStart = head;
      txCeiling = ceiling;
      txHorizon = horizon;
    }
    return head;
  };

  const readHead = (): number => {
    if (txDepth > 0 && txHead !== null) return txHead;
    if (txDepth === 0) return storedHead(meta("horizon"));
    return enterHead(meta("head"), meta("horizon"));
  };

  const nextSeq = (): number => {
    const seq = readHead() + 1;
    if (txDepth > 0) {
      txHead = seq;
      txHeadDirty = true;
      txHeadSettled = false;
    }
    return seq;
  };

  /**
   * The head once the transaction's writes are in. App code that ran in it may have rolled back a savepoint of its
   * own around a write, which takes the write and its seq with it and leaves what was tracked here behind. So the
   * seqs the transaction stored are read back: when they are not the ones tracked, nothing tracked is trusted, the
   * head is the one stored and readers pull. A row written more than once may have lost an earlier write alone,
   * which its seq does not show, so it is read again and goes out whole. Only the outermost transaction settles:
   * a `write` a hook makes sits inside the savepoint the hook may still roll back.
   */
  const settledHead = (): number => {
    const head = readHead();
    if (txDepth !== 1 || txHeadSettled) return head;
    txHeadSettled = true;
    if (!txGuest) return head;
    const kept = new Set(
      driver
        .exec("SELECT seq FROM _changes WHERE seq > ?", [txHeadStart])
        .map((row) => Number(row.seq)),
    );
    const intact =
      !txLost &&
      kept.size === txChanges.size &&
      [...txChanges.values()].every((change) => kept.has(change.seq));
    if (!intact) {
      txHead = Math.max(txHeadStart!, txHorizon, ...kept);
      txChanges = new Map();
      txLost = true;
      return txHead;
    }
    for (const change of txChanges.values()) {
      if (change.touches < 2 || change.kind === "deleted") continue;
      const table = tables.get(change.table)!;
      const { id: _, ...values } = wire(table, rowOf(table, change.id)!);
      txChanges.set(rowKey(change.table, change.id), { ...change, kind: "full", values });
    }
    return head;
  };

  function withTx<T>(fn: () => T): T {
    const outer = txDepth === 0;
    // A nested transaction that throws is rolled back alone, so the seqs and changes it tracked go with it.
    const entered = outer
      ? null
      : {
          head: txHead,
          dirty: txHeadDirty,
          settled: txHeadSettled,
          changes: new Map(txChanges),
          client: txClient,
        };
    let commit: Commit | null = null;
    const result = driver.transaction(() => {
      txDepth++;
      try {
        const value = fn();
        if (outer && txHeadDirty && txHeadStart !== null) {
          const head = settledHead();
          // A build from before the head was read from `_changes` takes `_meta.head` for it. Kept ahead of the head,
          // it stays safe to roll back to: that build skips seqs, and never gives one out twice.
          if (head > txCeiling) setMeta("head", head + HEAD_RESERVE);
          if (head > txHeadStart) {
            commit = {
              from: txHeadStart,
              head,
              client: txClient,
              changes: [...txChanges.values()].map(({ table, id, kind, values }) => ({
                table,
                id,
                kind,
                values,
              })),
            };
            if (txLost) untracked.add(commit);
          }
        }
        return value;
      } catch (error) {
        if (entered) {
          txHead = entered.head;
          txHeadDirty = entered.dirty;
          txHeadSettled = entered.settled;
          txChanges = entered.changes;
          txClient = entered.client;
        }
        throw error;
      } finally {
        txDepth--;
        if (outer) {
          txHead = null;
          txHeadStart = null;
          txHeadDirty = false;
          txHeadSettled = true;
          txLost = false;
          txGuest = false;
          txChanges = new Map();
          txClient = null;
        }
      }
    });
    if (commit !== null) {
      options.onHead?.((commit as Commit).head);
      options.onCommit?.(commit);
    }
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
    const head = txHead ?? enterHead(Number(map.get("head")), Number(map.get("horizon")));
    return {
      head,
      horizon: Number(map.get("horizon")),
      compactedAt: Number(map.get("compacted_at")),
      space: String(map.get("space")),
    };
  }

  const liveRow = (table: Table, row: Row): PulledRow => ({
    table: table.name,
    id: String(row.id),
    deleted: 0,
    values: wire(table, row),
  });

  const current = (table: Table, id: string, deleted: SqlValue | undefined): PulledRow[] => {
    if (deleted) return [{ table: table.name, id, deleted: 1 }];
    const row = driver.exec(`SELECT ${columnList(table)} FROM ${table.name} WHERE id = ?`, [id])[0];
    return row ? [liveRow(table, row)] : [];
  };

  /**
   * One page of the scope's rows in table order then id. A table with `only` gives, as patches, those columns of the
   * rows where one of them holds another value than the one named, which is all a reader that just added the columns
   * lacks.
   */
  function snapshot(
    scope: readonly Scope[],
    after: After | null,
    limit: number | null,
    view?: View,
    since?: number,
  ): { rows: PulledRow[]; patches: PatchedRow[]; held: HeldRows[]; next: After | null } {
    const items: (PulledRow | PatchedRow | Held)[] = [];
    let chars = 0;
    const split = (next: After | null) => {
      const held: HeldRows[] = [];
      for (const item of items) {
        if (!("held" in item)) continue;
        if (held.at(-1)?.table === item.table) held.at(-1)!.ids.push(item.id);
        else held.push({ table: item.table, ids: [item.id] });
      }
      return {
        rows: items.filter((item): item is PulledRow => "deleted" in item),
        patches: items.filter((item): item is PatchedRow => "values" in item && !("deleted" in item)),
        held,
        next,
      };
    };
    const found = after ? scope.findIndex(({ table }) => table.name === after.table) : -1;
    const start = Math.max(0, found);
    for (let i = start; i < scope.length; i++) {
      const { table, only } = scope[i]!;
      const names = only && table.columns.filter((c) => c.name !== "id" && c.name in only);
      if (names && !names.length) continue;
      const own = (name: string) => `${table.name}.${name}`;
      // A page is read a batch at a time, small first, so one of large rows ends near `pageChars` without the
      // rows past it having been read.
      let from = after && i === found ? after.id : null;
      for (let batch = FIRST_BATCH; ; batch = Math.min(batch * 4, pageSize + 1)) {
        const where = [
          ...(names ? [`(${names.map((c) => `${c.name} IS NOT ?`).join(" OR ")})`] : []),
          ...(from !== null ? ["id > ?"] : []),
        ];
        // Each row with the seq of its last change, read by the key of both tables.
        const sql =
          since === undefined
            ? `SELECT ${columnList(table)} FROM ${table.name}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id LIMIT ?`
            : `SELECT ${table.columns.map((c) => own(c.name)).join(", ")}, _changes.seq AS changed_seq FROM ${table.name} LEFT JOIN _changes ON _changes."table" = ? AND _changes.id = ${own("id")}${from !== null ? ` WHERE ${own("id")} > ?` : ""} ORDER BY ${own("id")} LIMIT ?`;
        const want = limit === null ? -1 : Math.min(batch, limit + 1 - items.length);
        const read = driver.exec(sql, [
          ...(since === undefined ? [] : [table.name]),
          ...(names?.map((c) => only![c.name]!) ?? []),
          ...(from !== null ? [from] : []),
          want,
        ]);
        for (const row of read) {
          // A row with no entry in `_changes` was put there by something other than a write, so it goes whole.
          if (since !== undefined && row.changed_seq !== null && Number(row.changed_seq) <= since) {
            items.push({ table: table.name, id: String(row.id), held: true });
            continue;
          }
          if (!names) items.push(liveRow(table, row));
          else if (!view || view.sees(table.name, wire(table, row))) {
            items.push({
              table: table.name,
              id: String(row.id),
              values: Object.fromEntries(names.map((c) => [c.name, row[c.name] as Value])),
            });
          }
          for (const name in row) chars += typeof row[name] === "string" ? row[name].length : 8;
        }
        if (limit === null) break;
        if (items.length > limit) {
          items.length = limit;
          const last = items[limit - 1]!;
          return split({ table: last.table, id: last.id });
        }
        if (read.length) from = String(read.at(-1)!.id);
        const more = read.length === want || i < scope.length - 1;
        if (chars >= pageChars && from !== null && more) return split({ table: table.name, id: from });
        if (read.length < want) break;
      }
    }
    return split(null);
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
   * for a row that changed in the same delta that took the reader's grant away. Other readers' live rows never go out
   * as tombstones: their ids can name users and grants.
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
      const passes = row.deleted
        ? (view.forgets?.(row.table, row.id) ?? true)
        : view.sees(row.table, row.values);
      if (passes) out.push(row);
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
      // A horizon compaction did not leave was moved by the app, as after a restore, to send every reader below it
      // the rows whole. Those readers still get them once compaction moves the horizon on.
      if (metaOr("compacted_to", -1) !== horizon) setMeta("lean_from", horizon);
      horizon = Math.max(horizon, Number(expired));
      driver.exec("DELETE FROM _changes WHERE deleted = 1 AND deleted_at < ?", [cutoff]);
      setMeta("horizon", horizon);
      setMeta("compacted_to", horizon);
      if (txDepth > 0 && txHead !== null) txHorizon = horizon;
    }
    setMeta("compacted_at", at);
    return horizon;
  }

  /** Gives the row its seq and records the change as a reader that held the row before the transaction needs it. */
  const touch = (
    table: string,
    id: string,
    kind: CommitChange["kind"],
    values: Values,
    echo: Echo,
  ) => {
    const seq = nextSeq();
    const deleted = kind === "deleted" ? 1 : 0;
    driver.exec(
      'INSERT INTO _changes ("table", id, seq, deleted, deleted_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT("table", id) DO UPDATE SET seq = excluded.seq, deleted = excluded.deleted, deleted_at = excluded.deleted_at',
      [table, id, seq, deleted, deleted ? now() : null],
    );
    const key = rowKey(table, id);
    const earlier = txChanges.get(key);
    // Columns changed twice add up, and a row that was new or gone within the transaction stays a whole row.
    const merged =
      kind === "patch" && earlier && earlier.kind !== "deleted"
        ? { kind: earlier.kind, values: { ...earlier.values, ...values } }
        : { kind, values };
    txChanges.delete(key);
    txChanges.set(key, {
      table,
      id,
      ...merged,
      echo: Math.max(earlier?.echo ?? 0, echo) as Echo,
      seq,
      touches: (earlier?.touches ?? 0) + 1,
    });
  };

  const rowOf = (table: Table, id: string): Row | undefined =>
    driver.exec(`SELECT ${columnList(table)} FROM ${table.name} WHERE id = ?`, [id])[0];

  /**
   * Runs a checked write against the row as it was, writing only the columns whose value differs, so a write that
   * changes nothing costs the app table nothing and a reader is sent nothing but what changed.
   */
  const apply = (table: Table, write: Write, before: Row | undefined, echo: Echo) => {
    if (write.op === "delete") {
      driver.exec(`DELETE FROM ${table.name} WHERE id = ?`, [write.id]);
      touch(table.name, write.id, "deleted", {}, echo);
      return;
    }
    if (!before) {
      upsert(driver, table.name, write.id, write.values);
      touch(table.name, write.id, "full", write.values, echo);
      return;
    }
    const changed: Values = {};
    for (const [name, value] of Object.entries(write.values)) {
      if (before[name] !== value) changed[name] = value;
    }
    const names = Object.keys(changed);
    if (names.length) {
      driver.exec(
        `UPDATE ${table.name} SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE id = ?`,
        [...names.map((n) => changed[n]!), write.id],
      );
    }
    touch(table.name, write.id, "patch", changed, echo);
  };

  /** The write with its values checked, a reason to refuse it, or null for a patch of a row that is not there. */
  const checked = (table: Table, write: Write, before: Row | undefined): Write | string | null => {
    if (write.op === "delete") return write;
    const checked = checkValues(table, write);
    if ("reason" in checked) return checked.reason;
    if (write.op === "patch" && !before) return null;
    return { ...write, values: checked.values };
  };

  /**
   * Runs `admit` on one checked write. A throw refuses that write alone instead of failing the client's every sync,
   * and the write it answers is checked again, so a stamp of the wrong type is refused like a client's, and it may
   * not move to another table, row, or op.
   */
  function admitted(
    table: Table,
    write: Write,
    context: C,
    before: Row | undefined,
  ): Write | string | null {
    let outcome: Write | string | null;
    txGuest = true;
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
    return checked(table, outcome, before);
  }

  /**
   * Applies writes in the given order and answers the refusals. The transaction-local head advances as each write
   * counts, so the derived writes of `landed` follow on from it and `_meta.head` is written once at commit.
   */
  function applyAll(
    writes: readonly Write[],
    context: C,
    client: string | null,
  ): { rejected: Rejected[]; skipped: { table: string; id: string }[] } {
    const rejected: Rejected[] = [];
    const skipped: { table: string; id: string }[] = [];
    const counted: Write[] = [];
    txClient = client;

    for (const write of writes) {
      const table = tables.get(write.table);
      const before = table && write.op !== "delete" ? rowOf(table, write.id) : undefined;
      let outcome: Write | string | null = table
        ? checked(table, write, before)
        : `unknown table ${write.table}`;
      if (outcome !== null && typeof outcome !== "string" && hooks.admit)
        outcome = admitted(table!, outcome, context, before);
      if (typeof outcome === "string") {
        rejected.push({ seq: write.seq, table: write.table, id: write.id, reason: outcome });
        continue;
      }
      if (!outcome) {
        skipped.push({ table: write.table, id: write.id });
        continue;
      }
      const echo =
        client === null ? ECHO_SPARSE : asSent(table!, write, outcome) ? ECHO_NONE : ECHO_CURRENT;
      apply(table!, outcome, before, echo);
      counted.push(outcome);
    }

    if (counted.length && hooks.landed) {
      txGuest = true;
      hooks.landed(counted, context, writer);
    }
    return { rejected, skipped };
  }

  const writer: ServerWriter = (() => {
    const derived = (op: Write["op"], name: string, id: string, values?: Values) => {
      const table = tables.get(name);
      if (!table) throw new Error(`unknown table ${name}`);
      const write = { seq: 0, table: name, id, op, values: values ?? {} } as Write;
      const before = op === "delete" ? undefined : rowOf(table, id);
      const outcome = checked(table, write, before);
      if (typeof outcome === "string") throw new Error(`${name} ${id}: ${outcome}`);
      if (outcome) apply(table, outcome, before, ECHO_SPARSE);
    };
    return {
      put: (table, id, values) => derived("put", table, id, values),
      patch: (table, id, values) => derived("patch", table, id, values),
      delete: (table, id) => derived("delete", table, id),
    };
  })();

  function sync(
    request: SyncRequest,
    context: C,
    loaded?: ReturnType<typeof loadSyncMeta>,
  ): SyncResponse {
    return withTx(() => {
      const syncMeta = loaded ?? loadSyncMeta();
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
        ? applyAll(fresh, context, request.client)
        : { rejected: [], skipped: [] };

      if (last !== acked) {
        driver.exec(
          "INSERT INTO _clients (client, seq) VALUES (?, ?) ON CONFLICT(client) DO UPDATE SET seq = excluded.seq",
          [request.client, last],
        );
      }
      const head = settledHead();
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
      const rev = request.protocol === 2 ? (request.rev ?? 0) : 0;
      const scope: Scope[] | undefined =
        refresh &&
        schema.tables
          .filter((table) => refresh.tables.includes(table.name))
          .map((table) => ({ table, only: refresh.columns?.[table.name] }));
      const snapshotting = full || scope !== undefined;
      // A reader below the horizon missed tombstones that are gone, and nothing else: every row changed since its
      // cursor still says so in `_changes`. So it is sent those rows, and of every other row only the id, which
      // tells it what to keep. That holds only for a cursor of this space that compaction alone left behind, and
      // without a view, which can show a reader a row that did not change.
      const lean =
        full &&
        rev >= 1 &&
        !foreign &&
        !hooks.view &&
        request.protocol === 2 &&
        request.refresh === undefined &&
        request.cursor > 0 &&
        request.cursor < syncMeta.horizon &&
        metaOr("compacted_to", -1) === syncMeta.horizon &&
        request.cursor >= metaOr("lean_from", Infinity);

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

      const view = hooks.view?.(context);
      // A skipped write was acked without landing, so the client gets the server's row back like a refused one. So
      // does a replayed write: the response that told the client whether it landed, and with which row, was lost.
      const repaired = [...rejected, ...skipped, ...replayed];
      const repairedKeys = new Set(repaired.map((r) => rowKey(r.table, r.id)));
      // A client at revision 1 whose cursor was the head holds every row as it was before this request, under its own
      // pending edits. Its own writes that applied as sent tell it nothing, and nothing else changed but what this
      // transaction did, so the rows come from the transaction and `_changes` is not read.
      const caughtUp = rev >= 1 && !snapshotting && request.cursor === syncMeta.head && !txLost;
      const quiet = (change: Tracked) =>
        change.echo === ECHO_NONE && !repairedKeys.has(rowKey(change.table, change.id));
      let page: { rows: PulledRow[]; patches?: PatchedRow[]; held?: HeldRows[]; next: After | null };
      let patches: PatchedRow[] = [];
      if (scope) {
        page = snapshot(scope, refresh!.after ?? null, pageSize, view);
        patches = page.patches!;
      } else if (full)
        page = snapshot(
          everything,
          after,
          paged ? pageSize : null,
          undefined,
          lean ? request.cursor : undefined,
        );
      else if (caughtUp && !view) {
        const changes = [...txChanges.values()].filter(
          (change) => !quiet(change) && !repairedKeys.has(rowKey(change.table, change.id)),
        );
        const whole = changes.filter((change) => change.echo === ECHO_CURRENT);
        const sparse = sparseRows(changes.filter((change) => change.echo !== ECHO_CURRENT));
        patches = sparse.patches;
        page = {
          rows: [
            ...whole.flatMap((change) =>
              current(tables.get(change.table)!, change.id, change.kind === "deleted" ? 1 : 0),
            ),
            ...sparse.rows,
          ],
          next: null,
        };
      } else page = { rows: delta(request.cursor), next: null };
      let rows = withRejected(
        view?.expand && !snapshotting ? [...page.rows, ...view.expand(page.rows)] : page.rows,
        repaired,
      );
      if (view) rows = filtered(view, rows, repairedKeys);
      if (caughtUp && view) {
        // Dropped only where the row that would go out is the client's own write: a tombstone for a row it wrote
        // and may no longer see still goes.
        rows = rows.filter((row) => {
          const change = txChanges.get(rowKey(row.table, row.id));
          return !change || !quiet(change) || (row.deleted === 1) !== (change.kind === "deleted");
        });
      }
      if (rev >= 1) rows = rows.map(withoutId);
      const response: SyncResponse = { head, acked: last, rejected, snapshot: snapshotting, rows };
      if (paged) {
        response.next = page.next;
        response.space = space;
      }
      // The tables this page holds whole. Of one refreshed by column the reader keeps every row it has.
      if (scope) response.tables = scope.filter(({ only }) => !only).map(({ table }) => table.name);
      if (patches.length) response.patches = patches;
      // Sent also when empty: it is how the reader knows the page left out the rows it holds.
      if (lean) response.held = page.held ?? [];
      if (now() - syncMeta.compactedAt > compactEvery) compactNow(syncMeta.horizon);
      return response;
    });
  }

  /** The changes as a reader that held every row before them takes them: whole rows, tombstones and patches. */
  function sparseRows(changes: readonly CommitChange[]): {
    rows: PulledRow[];
    patches: PatchedRow[];
  } {
    const rows: PulledRow[] = [];
    const patches: PatchedRow[] = [];
    for (const { table, id, kind, values } of changes) {
      if (kind === "deleted") rows.push({ table, id, deleted: 1 });
      else if (kind === "full") rows.push({ table, id, deleted: 0, values });
      else if (Object.keys(values).length) patches.push({ table, id, values });
    }
    return { rows, patches };
  }

  const encoder = new TextEncoder();
  const nudge = (head: number) => JSON.stringify({ head } satisfies LiveMessage);
  const fits = (message: LiveMessage, rev: number): string | null => {
    const { rows, patches, ...rest } = message;
    // A revision 2 reader takes `from` alone as changes; most messages are a patch and hold no rows.
    const text = JSON.stringify(
      rev < 2
        ? message
        : {
            ...rest,
            ...(rows?.length ? { rows: withSeries(rows) } : {}),
            ...(patches ? { patches: withSeries(patches) } : {}),
          },
    );
    // No text is shorter in bytes than in code units, so most messages that are too long are never encoded.
    return text.length > liveBytes || encoder.encode(text).length > liveBytes ? null : text;
  };
  const shared = new WeakMap<Commit, string | null>();
  const sharedSeries = new WeakMap<Commit, string | null>();
  const whole = new WeakMap<Commit, PulledRow[]>();

  function live(
    commit: Commit,
    reader: Pick<LiveReader, "rev" | "client">,
    context: C,
  ): string | null {
    if (reader.rev < 1 || untracked.has(commit)) return nudge(commit.head);
    if (commit.client !== null && reader.client === commit.client) return null;
    const { from, head } = commit;
    const view = hooks.view?.(context);
    if (!view) {
      // Every reader of a space without views is sent the same text, one for each way of writing it.
      const texts = reader.rev < 2 ? shared : sharedSeries;
      if (!texts.has(commit)) {
        const { rows, patches } = sparseRows(commit.changes);
        texts.set(
          commit,
          fits({ head, from, rows, ...(patches.length ? { patches } : {}) }, reader.rev),
        );
      }
      return texts.get(commit) ?? nudge(head);
    }
    // A view decides on whole rows, and a row the reader starts to see is one it does not hold. They are read once
    // for every socket the commit goes to.
    let changed = whole.get(commit);
    if (!changed) {
      changed = commit.changes.flatMap(({ table, id, kind }) =>
        current(tables.get(table)!, id, kind === "deleted" ? 1 : 0),
      );
      whole.set(commit, changed);
    }
    const rows = filtered(
      view,
      view.expand ? [...changed, ...view.expand(changed)] : changed,
      new Set(),
    ).map(withoutId);
    return fits({ head, from, rows }, reader.rev) ?? nudge(head);
  }

  const greet = (reader: LiveReader, context: C): string => withTx(() => greeting(reader, context));

  function greeting(reader: LiveReader, context: C): string {
    const loaded = loadSyncMeta();
    const { space: id, head, horizon } = loaded;
    const { cursor } = reader;
    // A cursor from another space or below the horizon gets a snapshot, which the client asks for itself. So does one
    // far behind: no more rows changed than seqs went by, and reading many only to find them too large to send here
    // would read them twice.
    const behind =
      cursor !== null &&
      cursor > 0 &&
      cursor >= horizon &&
      cursor < head &&
      head - cursor <= GREETED_SEQS;
    if (reader.rev >= 1 && reader.space === id && behind) {
      const response = sync(
        { protocol: 2, client: reader.client ?? "", cursor, writes: [], space: id, rev: reader.rev },
        context,
        loaded,
      );
      if (!response.snapshot) {
        const { rows, patches } = response;
        const message = fits(
          { head: response.head, space: id, from: cursor, rows, ...(patches?.length ? { patches } : {}) },
          reader.rev,
        );
        if (message) return message;
      }
    }
    return JSON.stringify({ head, space: id } satisfies LiveMessage);
  }

  function write(writes: readonly ServerWrite[], context: C, { atomic = false } = {}) {
    const run = () => {
      const { rejected } = applyAll(
        writes.map((write) => ({ ...write, seq: 0 }) as Write),
        context,
        null,
      );
      if (atomic && rejected.length) throw new Refused(rejected);
      return { rejected, head: settledHead() };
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
      keyWithoutRowid(driver, [...schema.tables.map((table) => table.name), "_changes", "_clients", "_meta"]);
      withTx(() => {
        migrate(driver, schema, "server");
        migrateServerEngine(driver, now());
        driver.exec(
          "INSERT OR IGNORE INTO _meta (key, value) VALUES ('head', 0), ('horizon', 0), ('compacted_at', 0), ('compacted_to', 0), ('lean_from', 0)",
        );
        driver.exec("INSERT OR IGNORE INTO _meta (key, value) VALUES ('space', ?)", [
          crypto.randomUUID(),
        ]);
        // A build from before the head was read from `_changes` takes `_meta.head` for the head, and may have
        // given a reader that cursor: after a rollback to it, or where it stored a seq it gave out and rolled back.
        // Every migrate follows a change of build, so each one moves the head up to that number: the row with the
        // highest seq takes it, and is sent once more. No cursor is then ahead of the head.
        const [stored, horizon] = [meta("head"), meta("horizon")];
        const top = storedHead(0);
        if (stored > Math.max(top, horizon)) {
          if (top > 0) driver.exec("UPDATE _changes SET seq = ? WHERE seq = ?", [stored, top]);
          else setMeta("horizon", stored);
        }
        txGuest = true;
        options.serverMigration?.apply(driver, writer);
        driver.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('server_schema', ?)", [
          fingerprint,
        ]);
      });
    },
    space: spaceId,
    greet,
    live,
    sync: (request, context) => sync(request, context),
    write,
    change: (fn) =>
      withTx(() => {
        txGuest = true;
        return fn(writer);
      }),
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
