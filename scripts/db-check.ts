/**
 * Verifies production sync-engine server migrations (fresh + legacy upgrade from pre-`deleted_at` with `_log`) and
 * asserts `EXPLAIN QUERY PLAN` uses selective indexes without table scans or temp B-tree sorts on every hot query.
 */
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { bunSqlite } from "../packages/bun-sqlite/src/index.ts";
import { createSpace, defineSchema, type SqlDriver, type SqlValue } from "../packages/core/src/index.ts";

const schema = defineSchema({
  tables: {
    items: sqliteTable("items", {
      id: text("id").primaryKey(),
      name: text("name").notNull(),
      qty: integer("qty"),
    }),
  },
});

type QueryCheck = {
  name: string;
  sql: string;
  params?: SqlValue[];
  mustInclude: RegExp[];
  forbid?: RegExp[];
};

const FORBID_DEFAULT = [/\bSCAN\b/i, /\bUSE TEMP B-TREE\b/i];

function checkPlans(driver: SqlDriver, label: string, checks: QueryCheck[]) {
  const failures: string[] = [];
  for (const check of checks) {
    const rows = driver.exec(`EXPLAIN QUERY PLAN ${check.sql}`, check.params ?? []);
    const plan = rows.map((row) => String(row.detail)).join(" | ");
    for (const pattern of check.forbid ?? FORBID_DEFAULT) {
      if (pattern.test(plan)) {
        failures.push(`[${label}] ${check.name}: forbidden ${pattern} in plan "${plan}"\n  SQL: ${check.sql}`);
      }
    }
    for (const pattern of check.mustInclude) {
      if (!pattern.test(plan)) {
        failures.push(`[${label}] ${check.name}: missing ${pattern} in plan "${plan}"\n  SQL: ${check.sql}`);
      }
    }
  }
  if (failures.length) {
    throw new Error(`db:check failed:\n${failures.join("\n")}`);
  }
}

/** A table created `WITHOUT ROWID` is searched by its key's own tree, one an upgraded database kept by the key's index. */
const byKey = (table: string) =>
  new RegExp(`SEARCH ${table} USING (?:INDEX sqlite_autoindex_${table}_1|PRIMARY KEY)`, "i");

const HOT_QUERIES: QueryCheck[] = [
  {
    name: "meta lookup",
    sql: "SELECT key, value FROM _meta WHERE key IN ('head', 'horizon', 'compacted_at', 'space')",
    mustInclude: [byKey("_meta")],
  },
  {
    name: "server_schema fingerprint lookup",
    sql: "SELECT value FROM _meta WHERE key = 'server_schema'",
    mustInclude: [byKey("_meta")],
  },
  {
    name: "client ack lookup",
    sql: "SELECT seq FROM _clients WHERE client = ?",
    params: ["c1"],
    mustInclude: [byKey("_clients")],
  },
  {
    name: "delta pull ordered by seq",
    sql: 'SELECT "table", id, deleted FROM _changes WHERE seq > ? ORDER BY seq',
    params: [10],
    mustInclude: [/SEARCH _changes USING INDEX _changes_seq/i],
  },
  {
    name: "head: the highest seq",
    sql: "SELECT max(seq) AS seq FROM _changes",
    mustInclude: [/SEARCH _changes USING COVERING INDEX _changes_seq/i],
  },
  {
    name: "seqs a transaction with hooks stored, read back at its end",
    sql: "SELECT seq FROM _changes WHERE seq > ?",
    params: [10],
    mustInclude: [/SEARCH _changes USING COVERING INDEX _changes_seq/i],
  },
  {
    name: "tombstone compaction max(seq)",
    sql: "SELECT max(seq + 0) AS seq FROM _changes WHERE deleted = 1 AND deleted_at < ?",
    params: [1000],
    mustInclude: [/SEARCH _changes USING COVERING INDEX _changes_deleted_at/i],
  },
  {
    name: "tombstone compaction delete",
    sql: "DELETE FROM _changes WHERE deleted = 1 AND deleted_at < ?",
    params: [1000],
    mustInclude: [/SEARCH _changes USING (?:COVERING )?INDEX _changes_deleted_at/i],
  },
  {
    name: "row as it was before a put or a patch",
    sql: "SELECT id, name, qty FROM items WHERE id = ?",
    params: ["a"],
    mustInclude: [byKey("items")],
  },
  {
    name: "changed-columns update",
    sql: "UPDATE items SET qty = ? WHERE id = ?",
    params: [1, "a"],
    mustInclude: [byKey("items")],
  },
  {
    name: "refresh page of an added column, ordered by id",
    sql: "SELECT id, name, qty FROM items WHERE (qty IS NOT ?) AND id > ? ORDER BY id LIMIT ?",
    params: [null, "a", 1000],
    mustInclude: [byKey("items")],
  },
  {
    name: "snapshot page for a reader below the horizon: each row with the seq of its last change",
    sql: 'SELECT items.id, items.name, items.qty, _changes.seq AS changed_seq FROM items LEFT JOIN _changes ON _changes."table" = ? AND _changes.id = items.id WHERE items.id > ? ORDER BY items.id LIMIT ?',
    params: ["items", "a", 1000],
    mustInclude: [byKey("items"), byKey("_changes")],
  },
  {
    name: "snapshot page ordered by id",
    sql: "SELECT id, name, qty FROM items WHERE id > ? ORDER BY id LIMIT ?",
    params: ["a", 1000],
    mustInclude: [byKey("items")],
  },
];

// 1. Fresh database migration + plan checks.
{
  const driver = bunSqlite(":memory:");
  const space = createSpace(driver, schema, { now: () => 5000 });
  space.migrate();
  // Second migrate must be idempotent.
  space.migrate();
  checkPlans(driver, "fresh", HOT_QUERIES);
}

// 2. Upgraded database from legacy pre-deleted_at schema with _log rows.
{
  const driver = bunSqlite(":memory:");
  driver.exec("CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL, qty INTEGER)");
  driver.exec(
    'CREATE TABLE _changes ("table" TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY ("table", id))',
  );
  driver.exec("CREATE INDEX _changes_seq ON _changes (seq)");
  driver.exec("CREATE TABLE _clients (client TEXT PRIMARY KEY, seq INTEGER NOT NULL)");
  driver.exec(
    'CREATE TABLE _log (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, client TEXT NOT NULL, "table" TEXT NOT NULL, id TEXT NOT NULL, op TEXT NOT NULL, "values" TEXT)',
  );
  driver.exec("CREATE TABLE _meta (key TEXT PRIMARY KEY, value)");
  driver.exec(
    "INSERT INTO _meta (key, value) VALUES ('head', 2), ('horizon', 0), ('compacted_at', 0), ('space', 'legacy-space')",
  );
  driver.exec("INSERT INTO _changes (\"table\", id, seq, deleted) VALUES ('items', 'old', 1, 1)");
  driver.exec("INSERT INTO _changes (\"table\", id, seq, deleted) VALUES ('items', 'live', 2, 0)");
  driver.exec("INSERT INTO items (id, name, qty) VALUES ('live', 'keep', 1)");
  driver.exec(
    "INSERT INTO _log (seq, at, client, \"table\", id, op, \"values\") VALUES (1, 1234, 'c1', 'items', 'old', 'delete', NULL)",
  );

  const space = createSpace(driver, schema, { now: () => 9999 });
  space.migrate();

  const backfilled = driver.exec(
    'SELECT id, deleted, deleted_at FROM _changes ORDER BY seq',
  );
  if (
    backfilled.length !== 2 ||
    backfilled[0]?.id !== "old" ||
    backfilled[0]?.deleted_at !== 1234 ||
    backfilled[1]?.id !== "live" ||
    backfilled[1]?.deleted_at !== null
  ) {
    throw new Error(`db:check legacy backfill mismatch: ${JSON.stringify(backfilled)}`);
  }
  checkPlans(driver, "upgraded", HOT_QUERIES);
}

console.log(`db:check passed (${HOT_QUERIES.length} hot queries verified on fresh and upgraded databases)`);
