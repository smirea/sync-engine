import { addSourceColumn, migrate, SOURCE_COLUMNS } from "./schema.ts";
import { rowKey, update, upsert } from "./sql.ts";
import type {
  After,
  LiveMessage,
  Refresh,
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

/** A paged snapshot in progress: the page to request next and the head of its first page, the cursor once it ends. */
export type SnapshotProgress = { after: After; head: number };

/** The tables a response changed, and whether the sync needs another request before it is done. */
export type Applied = { tables: Set<string>; more: boolean };

export type Client = {
  migrate(): void;
  collect(): { writes: Write[]; acked: number };
  /** The next request: the cursor and space, plus the page of a snapshot in progress or the tables to refresh. */
  request(writes: Write[]): Extract<SyncRequest, { protocol: 2 }>;
  apply(response: SyncResponse, acked: number): Applied;
  /**
   * Applies the changes a live socket carried when they start at this client's cursor, and answers the tables they
   * changed. Answers null, having written nothing, when they do not fit, so the caller pulls instead.
   */
  live(message: LiveMessage): Set<string> | null;
  /** The query of the `/live` URL: the revision and client id, and the cursor when there is nothing to push. */
  liveQuery(): string;
  cursor(): number;
  /** The space the cursor came from, `''` before the first response that names one. */
  space(): string;
  snapshot(): SnapshotProgress | null;
  /** The tables the schema grew that are still to be pulled whole, else null. */
  refresh(): Refresh | null;
  pending(): number;
  clientId(): string;
  /** Epoch milliseconds until which sync is paused after a server quota `Retry-After`, else null. */
  notBefore(): number | null;
  setNotBefore(ms: number | null): void;
  /**
   * Empties every app table and the outbox and starts over under a new client id at cursor 0, as a fresh database
   * would: for an app that signs another user in on the same device. In a sourced schema that is every source's rows.
   * Captures nothing. Answers the tables it emptied.
   */
  reset(): Set<string>;
  /**
   * Drops this source from a sourced schema: its rows, its queued writes and its cursor, as when the server stops
   * sharing with this device. Captures nothing. Answers the tables it deleted rows from.
   */
  forget(): Set<string>;
};

/**
 * The rows a snapshot in progress has delivered. The client creates it, not the schema's DDL: no generated statement
 * names it, and an app that ships that DDL as a generated file pins the generator and the client separately. An id
 * belongs to one source, so the key needs no source.
 */
const SEEN_DDL = `CREATE TABLE IF NOT EXISTS _seen ("table" TEXT NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', PRIMARY KEY ("table", id)) WITHOUT ROWID`;

const PROGRESS = ["cursor", "after", "snapshot_head", "refresh"] as const;

type Group = { table: string; id: string; seq: number; ops: string[]; cols: Set<string> };

/** The protocol 2 revision this client speaks: it merges under pending column edits and takes patches. */
export const CLIENT_REV = 2;

/** A patch arrived for a row this client should hold and does not, so what it holds is not what the sender assumed. */
class Stale extends Error {}

/**
 * The local edits of one row still to be pushed. An insert or a delete holds the whole row back; column edits hold
 * back only their columns, so the server's other columns land now instead of with the echo of the next push.
 */
type Held = { whole: boolean; cols: Set<string> };

const keyed = (name: string, of: string) => (of ? `${name}:${of}` : name);

/** The `_meta` reads and writes every client over a database shares, each taking the source it is about. */
function metaOf(driver: SqlDriver) {
  const meta = (name: string) =>
    driver.exec("SELECT value FROM _meta WHERE key = ?", [name])[0]?.value;
  const setMeta = (name: string, value: SqlValue) =>
    driver.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)", [name, value]);
  const dropMeta = (...names: string[]) =>
    driver.exec(`DELETE FROM _meta WHERE key IN (${names.map(() => "?").join(", ")})`, names);
  const snapshot = (of: string): SnapshotProgress | null => {
    const after = meta(keyed("after", of));
    return after
      ? {
          after: JSON.parse(String(after)) as After,
          head: Number(meta(keyed("snapshot_head", of))),
        }
      : null;
  };
  const refresh = (of: string): Refresh | null => {
    const stored = meta(keyed("refresh", of));
    return stored ? (JSON.parse(String(stored)) as Refresh) : null;
  };
  /**
   * The values `_seen` was last written for. Another engine version that applies a page moves one of them without
   * recording the rows it stored, as a build from before `_seen` does after a rollback, so a mismatch at migrate means
   * `_seen` no longer describes the pages in the database. It starts with the revision the pages were applied under:
   * a build from before revisions keeps its cursor through a snapshot and writes the same four values, and a page of
   * ids answered to that cursor would keep rows the snapshot was sent to replace.
   */
  const seenFor = (of: string) =>
    `(SELECT 'rev 1' || char(10) || group_concat(coalesce((SELECT value FROM _meta WHERE key = name), ''), char(10)) FROM (${PROGRESS.map(
      (name, i) => `SELECT '${keyed(name, of).replaceAll("'", "''")}'${i ? "" : " AS name"}`,
    ).join(" UNION ALL ")}))`;
  const mintClient = () =>
    driver.exec("INSERT OR IGNORE INTO _meta (key, value) VALUES ('client', ?)", [
      crypto.randomUUID(),
    ]);
  // A build from before revisions skipped a pulled row whose edit was waiting in the outbox, and took the row from
  // the echo of that edit's push. A database it left with an outbox may hold such a row, so its first push goes out
  // without `rev` and is echoed. `rev` here is the revision every row was last pulled under.
  const ensureRev = (of: string) => {
    if (
      meta(keyed("rev", of)) === undefined &&
      !driver.exec("SELECT 1 FROM _outbox WHERE source = ? LIMIT 1", [of]).length
    ) {
      setMeta(keyed("rev", of), CLIENT_REV);
    }
  };
  return { meta, setMeta, dropMeta, snapshot, refresh, seenFor, mintClient, ensureRev };
}

/**
 * Brings a client database up to the schema, for every source it holds, without naming one: what an app runs before
 * it knows which servers it syncs. `Client.migrate` runs it and then starts its own source.
 */
export function migrateClient(driver: SqlDriver, schema: Schema): void {
  const { meta, setMeta, dropMeta, snapshot, refresh, seenFor, mintClient, ensureRev } =
    metaOf(driver);

  /**
   * A database that synced one server before its schema had sources: each queued write takes the source of the row
   * it names, so it still goes up, and the one cursor goes, so every source starts with a snapshot. A queued delete
   * names a row that is gone and no source with it, so it is dropped: the row comes back with that snapshot.
   */
  function adopt() {
    for (const table of schema.tables) {
      driver.exec(
        `UPDATE _outbox SET source = coalesce((SELECT ${table.source} FROM ${table.name} WHERE ${table.name}.id = _outbox.id), '') WHERE source = '' AND "table" = ?`,
        [table.name],
      );
    }
    driver.exec("DELETE FROM _outbox WHERE source = ''");
    driver.exec("DELETE FROM _seen WHERE source = ''");
    dropMeta(...PROGRESS, "space", "seen", "rev", "not_before");
  }

  driver.transaction(() => {
    const grown = migrate(driver, schema, "client");
    driver.exec(SEEN_DDL);
    addSourceColumn(driver, SOURCE_COLUMNS[1]!);
    mintClient();
    if (schema.sourced) adopt();
    else driver.exec("INSERT OR IGNORE INTO _meta (key, value) VALUES ('cursor', 0)");
    const known = schema.sourced ? persistedSources(driver) : [""];
    // The schema grows once for the whole database, so every source it holds pulls the grown tables again.
    for (const of of known) {
      ensureRev(of);
      const paging = snapshot(of) !== null;
      const pulling = refresh(of);
      // Pages another engine version applied are not in `_seen`, so the last page would take their rows for
      // rows the server lacks: a snapshot starts over at cursor 0, and a refresh starts its pages over.
      const untracked =
        (paging || pulling?.after !== undefined) &&
        driver.exec(`SELECT (SELECT value FROM _meta WHERE key = ?) IS ${seenFor(of)} AS same`, [
          keyed("seen", of),
        ])[0]!.same === 0;
      if (untracked && pulling) {
        const { after: _, ...restarted } = pulling;
        setMeta(keyed("refresh", of), JSON.stringify(restarted));
      }
      if (!grown.length && !(untracked && paging)) continue;
      // Rows pulled before a table or a column existed were stored without it, and a delta resends a row only
      // when it changes, so the grown tables are pulled whole again. A cursor that gets a full snapshot anyway,
      // or one in progress whose earlier pages predate the growth, starts that snapshot over instead.
      if (Number(meta(keyed("cursor", of))) === 0 || paging) {
        setMeta(keyed("cursor", of), 0);
        dropMeta(keyed("after", of), keyed("snapshot_head", of), keyed("refresh", of));
      } else {
        // A table that only gained columns needs those columns alone, and only where a row holds another value
        // than the default every local row just got. A created table, and one already waiting whole, come whole.
        const pending = refresh(of);
        const wanted = new Map<string, Values | null>();
        for (const name of pending?.tables ?? []) wanted.set(name, pending!.columns?.[name] ?? null);
        for (const { table, added } of grown) {
          const earlier = wanted.get(table);
          wanted.set(
            table,
            added === null || earlier === null
              ? null
              : {
                  ...earlier,
                  ...Object.fromEntries(added.map((c) => [c.name, c.default ?? null])),
                },
          );
        }
        const columns = Object.fromEntries([...wanted].filter(([, only]) => only !== null));
        setMeta(
          keyed("refresh", of),
          JSON.stringify({
            tables: [...wanted.keys()],
            ...(Object.keys(columns).length ? { columns } : {}),
          }),
        );
      }
    }
  });
}

/** The sources with stored sync state in `_meta`, used to reconcile removed sources across restarts. */
export function persistedSources(driver: SqlDriver): string[] {
  return driver
    .exec("SELECT key FROM _meta WHERE key LIKE 'cursor:%'")
    .map((row) => String(row.key).slice("cursor:".length));
}

/**
 * Empties every app table and the outbox and starts over under a new client id, as a fresh database would: for an
 * app that signs another user in on the same device. In a sourced schema that is every source's rows. Captures
 * nothing. Answers the tables it emptied.
 */
export function resetClient(driver: SqlDriver, schema: Schema): Set<string> {
  const { setMeta, mintClient, ensureRev } = metaOf(driver);
  return driver.transaction(() => {
    setMeta("applying", 1);
    for (const table of schema.tables) driver.exec(`DELETE FROM ${table.name}`);
    driver.exec("DELETE FROM _outbox");
    driver.exec("DELETE FROM _seen");
    driver.exec("DELETE FROM _meta");
    mintClient();
    if (!schema.sourced) {
      driver.exec("INSERT INTO _meta (key, value) VALUES ('cursor', 0)");
      ensureRev("");
    }
    return new Set(schema.tables.map((table) => table.name));
  });
}

/**
 * One server's sync state in a client database. Without `source` the database syncs one server and every row is its.
 * With one, which a sourced schema requires, the client reads and writes only the rows whose source column holds it,
 * and keeps its cursor, snapshot and refresh under its own `_meta` keys, so several clients share one database.
 */
export function createClient(driver: SqlDriver, schema: Schema, source?: string): Client {
  if (schema.sourced !== (source !== undefined)) {
    throw new Error(
      schema.sourced
        ? "a sourced schema needs the source this client syncs"
        : "a source needs a schema with sources",
    );
  }
  if (source === "") throw new Error("a source is a non-empty string");
  const from = source ?? "";
  const tables = new Map(schema.tables.map((table) => [table.name, table]));
  const state = metaOf(driver);
  const { meta, setMeta, dropMeta, ensureRev } = state;
  const key = (name: string) => keyed(name, from);
  const snapshot = () => state.snapshot(from);
  const refresh = () => state.refresh(from);

  const readRow = (table: Table, id: string): Values | null => {
    const row = driver.exec(
      `SELECT ${table.columns.map((c) => c.name).join(", ")} FROM ${table.name} WHERE id = ?`,
      [id],
    )[0];
    return row
      ? (Object.fromEntries(table.columns.map((c) => [c.name, row[c.name] as Value])) as Values)
      : null;
  };

  function collect() {
    const groups = new Map<string, Group>();
    let acked = 0;
    for (const row of driver.exec(
      'SELECT seq, "table", id, op, col FROM _outbox WHERE source = ? ORDER BY seq',
      [from],
    )) {
      const seq = Number(row.seq);
      acked = seq;
      const k = rowKey(String(row.table), String(row.id));
      const group = groups.get(k) ?? {
        table: String(row.table),
        id: String(row.id),
        seq,
        ops: [],
        cols: new Set(),
      };
      group.seq = seq;
      group.ops.push(String(row.op));
      if (row.col !== null) group.cols.add(String(row.col));
      groups.set(k, group);
    }
    const writes: Write[] = [];
    for (const { table, id, seq, ops, cols } of groups.values()) {
      if (ops.at(-1) === "delete") {
        writes.push({ seq, table, id, op: "delete" });
        continue;
      }
      const definition = tables.get(table);
      const row = definition && readRow(definition, id);
      if (!row) continue;
      if (ops.includes("insert")) writes.push({ seq, table, id, op: "put", values: row });
      else
        writes.push({
          seq,
          table,
          id,
          op: "patch",
          values: Object.fromEntries([...cols].map((c) => [c, row[c]!])),
        });
    }
    return { writes, acked };
  }

  function request(writes: Write[]): Extract<SyncRequest, { protocol: 2 }> {
    const progress = snapshot();
    const pulling = progress ? null : refresh();
    return {
      protocol: 2,
      client: String(meta("client")),
      cursor: Number(meta(key("cursor")) ?? 0),
      writes,
      ...(progress ? { after: progress.after } : {}),
      space: String(meta(key("space")) ?? ""),
      ...(pulling ? { refresh: pulling } : {}),
      ...(meta(key("rev")) === undefined ? {} : { rev: CLIENT_REV }),
    };
  }

  function held(): Map<string, Held> {
    const pending = new Map<string, Held>();
    for (const row of driver.exec('SELECT "table", id, op, col FROM _outbox WHERE source = ?', [
      from,
    ])) {
      const k = rowKey(String(row.table), String(row.id));
      const entry = pending.get(k) ?? { whole: false, cols: new Set() };
      if (row.op === "update" && row.col !== null) entry.cols.add(String(row.col));
      else entry.whole = true;
      pending.set(k, entry);
    }
    return pending;
  }

  function apply(response: SyncResponse, acked: number, strict = false): Applied {
    return driver.transaction(() => {
      const touched = new Set<string>();
      if (acked > 0 && response.acked > acked) {
        // The server knows this client id past what we sent: a restored backup or a copied database. Under a
        // fresh id the next sync re-sends the outbox instead of having it skipped as a replay.
        setMeta("client", crypto.randomUUID());
        return { tables: touched, more: false };
      }
      // The push that carried every edit an older build left waiting was answered, with its echo.
      if (acked > 0 && meta(key("rev")) === undefined) setMeta(key("rev"), CLIENT_REV);
      const kept = (response.held ?? []).flatMap(({ table, ids }) => {
        const definition = tables.get(table);
        return definition ? [{ table: definition, ids: JSON.stringify(ids) }] : [];
      });
      const lacking = kept.some(({ table, ids }) =>
        table.source
          ? driver.exec(
              `SELECT 1 FROM json_each(?) WHERE value NOT IN (SELECT id FROM ${table.name} WHERE ${table.source} = ?) AND value NOT IN (SELECT id FROM _outbox WHERE "table" = ? AND source = ?) LIMIT 1`,
              [ids, from, table.name, from],
            ).length > 0
          : driver.exec(
              `SELECT 1 FROM json_each(?) WHERE value NOT IN (SELECT id FROM ${table.name}) AND value NOT IN (SELECT id FROM _outbox WHERE "table" = ? AND source = ?) LIMIT 1`,
              [ids, table.name, from],
            ).length > 0,
      );
      if (lacking) {
        // The server left out a row it took this client to hold. Nothing it left out is trusted then: the snapshot
        // starts over from cursor 0, which brings every row, and the writes just sent go again as replays.
        setMeta(key("cursor"), 0);
        dropMeta(key("after"), key("snapshot_head"), key("refresh"));
        driver.exec("DELETE FROM _seen WHERE source = ?", [from]);
        return { tables: touched, more: true };
      }
      // An answer that changes no row writes nothing but what it moves: no trigger guard, and no `seen` below.
      const writes =
        response.rows.length > 0 ||
        (response.patches?.length ?? 0) > 0 ||
        (response.snapshot && !response.next);
      if (writes) setMeta("applying", 1);
      // The server answers another space's cursor with a full snapshot from its first page, so pages fetched before
      // and a refresh under way belong to the old space.
      const moved =
        response.space !== undefined && response.space !== String(meta(key("space")) ?? "");
      if (moved) {
        setMeta(key("space"), response.space!);
        dropMeta(key("after"), key("snapshot_head"), key("refresh"));
      }
      const progress = snapshot();
      const refreshing = refresh();
      const scoped = response.snapshot && response.tables !== undefined;
      const full = response.snapshot && !scoped;
      // A full snapshot holds the refreshed tables too.
      if (full && refreshing) dropMeta(key("refresh"));
      const first = (full && !progress) || (scoped && !refreshing?.after);
      if (first) driver.exec("DELETE FROM _seen WHERE source = ?", [from]);
      // Only a snapshot that says so with `held` leaves out rows this client holds, and it counts on the cursor it
      // was asked at. The pages of any other are asked for at cursor 0, so none of them is answered that way.
      if (full && first && response.next && !response.held && Number(meta(key("cursor")) ?? 0) !== 0)
        setMeta(key("cursor"), 0);
      for (const { table, ids } of kept) {
        driver.exec(
          'INSERT OR IGNORE INTO _seen ("table", id, source) SELECT ?, value, ? FROM json_each(?)',
          [table.name, from, ids],
        );
      }
      if (response.snapshot && !first) {
        // The page of a row pushed with a later page may already have gone by, so the snapshot's silence is no
        // verdict on it. A write that landed did so after the cursor this snapshot ends on, and the next delta
        // says what became of its row. One that did not land comes back as a row of this response. A write acked
        // with the first page landed before any page was read, so the snapshot itself is the verdict.
        driver.exec(
          'INSERT OR IGNORE INTO _seen ("table", id, source) SELECT "table", id, source FROM _outbox WHERE seq <= ? AND source = ?',
          [acked, from],
        );
      }
      if (acked > 0) driver.exec("DELETE FROM _outbox WHERE seq <= ? AND source = ?", [acked, from]);
      const pending = writes ? held() : new Map<string, Held>();
      for (const pulled of response.rows) {
        const table = tables.get(pulled.table);
        const mine = pending.get(rowKey(pulled.table, pulled.id));
        // A tombstone waits behind any pending edit: the push of that edit answers with it.
        if (!table || mine?.whole || (mine && pulled.deleted)) continue;
        if (pulled.deleted) {
          const gone = table.source
            ? driver.exec(
                `DELETE FROM ${table.name} WHERE id = ? AND ${table.source} = ? RETURNING 1`,
                [pulled.id, from],
              )
            : driver.exec(`DELETE FROM ${table.name} WHERE id = ? RETURNING 1`, [pulled.id]);
          if (gone.length) touched.add(table.name);
          continue;
        }
        // A server answers its own rows only. A row that names another source would be pulled, pushed and deleted
        // by that source's client, so it is not stored.
        if (table.source && pulled.values[table.source] !== from) continue;
        const columns = table.columns.filter((c) => c.name !== "id" && !mine?.cols.has(c.name));
        const values = Object.fromEntries(
          columns.map((c) => {
            const value = pulled.values[c.name];
            return [c.name, value === undefined ? (c.default ?? null) : value];
          }),
        );
        const owned = table.source ? { column: table.source, value: from } : undefined;
        const wrote = mine
          ? update(driver, table.name, pulled.id, values, owned)
          : upsert(driver, table.name, pulled.id, values, table.source);
        if (wrote) touched.add(table.name);
        if (response.snapshot) {
          driver.exec('INSERT OR IGNORE INTO _seen ("table", id, source) VALUES (?, ?, ?)', [
            table.name,
            pulled.id,
            from,
          ]);
        }
      }
      for (const patch of response.patches ?? []) {
        const table = tables.get(patch.table);
        const mine = pending.get(rowKey(patch.table, patch.id));
        if (!table || mine?.whole) continue;
        if (table.source && table.source in patch.values && patch.values[table.source] !== from)
          continue;
        const values = Object.fromEntries(
          table.columns
            .filter(
              (c) =>
                c.name !== "id" &&
                c.name !== table.source &&
                c.name in patch.values &&
                !mine?.cols.has(c.name),
            )
            .map((c) => [c.name, patch.values[c.name]!]),
        );
        const owned = table.source ? { column: table.source, value: from } : undefined;
        if (update(driver, table.name, patch.id, values, owned)) touched.add(table.name);
        else if (
          strict &&
          !mine &&
          !(table.source
            ? driver.exec(`SELECT 1 FROM ${table.name} WHERE id = ? AND ${table.source} = ?`, [
                patch.id,
                from,
              ]).length
            : driver.exec(`SELECT 1 FROM ${table.name} WHERE id = ?`, [patch.id]).length)
        )
          throw new Stale();
      }
      if (response.snapshot && !response.next) {
        // The snapshot is whole: what it did not hold is gone from the server. Rows are never emptied first, so a
        // snapshot of an unchanged space writes to no app table.
        const keptTables = scoped
          ? schema.tables.filter((table) => response.tables!.includes(table.name))
          : schema.tables;
        for (const table of keptTables) {
          const gone = driver.exec(
            `DELETE FROM ${table.name} WHERE ${table.source ? `${table.source} = ? AND ` : ""}id NOT IN (SELECT id FROM _seen WHERE "table" = ? AND source = ?) AND id NOT IN (SELECT id FROM _outbox WHERE "table" = ? AND source = ?) RETURNING 1`,
            [...(table.source ? [from] : []), table.name, from, table.name, from],
          );
          if (gone.length) touched.add(table.name);
        }
        driver.exec("DELETE FROM _seen WHERE source = ?", [from]);
      }
      let more: boolean;
      if (scoped) {
        // The cursor stays: the delta from it follows the last page and brings what changed while paging.
        if (response.next)
          setMeta(
            key("refresh"),
            JSON.stringify({
              ...(refreshing ?? { tables: response.tables! }),
              after: response.next,
            }),
          );
        else dropMeta(key("refresh"));
        more = true;
      } else if (response.next) {
        setMeta(key("after"), JSON.stringify(response.next));
        setMeta(key("snapshot_head"), progress?.head ?? response.head);
        more = true;
      } else if (!full && refreshing) {
        // A delta answered a refresh: the server is older than refresh and dropped it. A full snapshot is the
        // only other way to the rows stored before the tables grew.
        setMeta(key("cursor"), 0);
        dropMeta(key("refresh"));
        more = true;
      } else {
        // The first page's head: rows that changed while later pages were fetched come with the next delta.
        const cursor = progress?.head ?? response.head;
        if (cursor !== Number(meta(key("cursor")) ?? 0)) setMeta(key("cursor"), cursor);
        if (progress) dropMeta(key("after"), key("snapshot_head"));
        more = false;
      }
      // `seen` is read only while a snapshot or a refresh is in progress, so a plain delta leaves it alone.
      if (response.snapshot || moved || progress || refreshing) {
        driver.exec(`INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ${state.seenFor(from)})`, [
          key("seen"),
        ]);
      }
      if (writes) setMeta("applying", 0);
      return { tables: touched, more };
    });
  }

  function live(message: LiveMessage): Set<string> | null {
    if (message.from === undefined || message.from !== Number(meta(key("cursor")) ?? 0))
      return null;
    if (message.head < message.from) return null;
    // A client that never synced holds no space, so no cursor of its own to compare `from` with.
    const space = String(meta(key("space")) ?? "");
    if (!space || (message.space !== undefined && message.space !== space)) return null;
    if (snapshot() || refresh()) return null;
    try {
      return apply(
        {
          head: message.head,
          acked: 0,
          rejected: [],
          snapshot: false,
          rows: message.rows ?? [],
          patches: message.patches,
        },
        0,
        true,
      ).tables;
    } catch (error) {
      if (error instanceof Stale) return null;
      throw error;
    }
  }

  function liveQuery(): string {
    const query = new URLSearchParams({ rev: String(CLIENT_REV), client: String(meta("client")) });
    const cursor = Number(meta(key("cursor")) ?? 0);
    const space = String(meta(key("space")) ?? "");
    const pushing =
      driver.exec("SELECT 1 FROM _outbox WHERE source = ? LIMIT 1", [from]).length > 0;
    // With something to push the client syncs anyway, and that response brings what it missed.
    if (cursor > 0 && space && !pushing && !snapshot() && !refresh()) {
      query.set("cursor", String(cursor));
      query.set("space", space);
    }
    return query.toString();
  }

  return {
    migrate() {
      migrateClient(driver, schema);
      driver.transaction(() => {
        driver.exec("INSERT OR IGNORE INTO _meta (key, value) VALUES (?, 0)", [key("cursor")]);
        ensureRev(from);
      });
    },
    reset: () => {
      const emptied = resetClient(driver, schema);
      driver.transaction(() => {
        driver.exec("INSERT OR IGNORE INTO _meta (key, value) VALUES (?, 0)", [key("cursor")]);
        ensureRev(from);
      });
      return emptied;
    },
    forget: () =>
      driver.transaction(() => {
        if (!schema.sourced) throw new Error("forget() drops one source of a sourced schema");
        const touched = new Set<string>();
        setMeta("applying", 1);
        for (const table of schema.tables) {
          if (
            driver.exec(`DELETE FROM ${table.name} WHERE ${table.source} = ? RETURNING 1`, [from])
              .length
          )
            touched.add(table.name);
        }
        driver.exec("DELETE FROM _outbox WHERE source = ?", [from]);
        driver.exec("DELETE FROM _seen WHERE source = ?", [from]);
        dropMeta(...[...PROGRESS, "space", "seen", "rev", "not_before"].map(key));
        setMeta("applying", 0);
        return touched;
      }),
    collect,
    request,
    apply,
    live,
    liveQuery,
    cursor: () => Number(meta(key("cursor")) ?? 0),
    space: () => String(meta(key("space")) ?? ""),
    snapshot,
    refresh,
    pending: () =>
      Number(driver.exec("SELECT count(*) AS n FROM _outbox WHERE source = ?", [from])[0]!.n),
    clientId: () => String(meta("client")),
    notBefore: () => {
      const stored = meta(key("not_before"));
      if (stored === undefined || stored === null || stored === "") return null;
      const value = Number(stored);
      return Number.isFinite(value) ? value : null;
    },
    setNotBefore: (ms: number | null) => {
      if (ms === null) dropMeta(key("not_before"));
      else setMeta(key("not_before"), Math.trunc(ms));
    },
  };
}
