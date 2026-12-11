import { getTableColumns, getTableName, is, SQL } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { ZodType } from "zod";
import { sha256Hex } from "./hash.ts";
import type { Column, Schema, SqlDriver, StorageClass, Table, Value } from "./types.ts";

const STORAGE: Record<string, StorageClass> = {
  SQLiteText: "TEXT",
  SQLiteTextJson: "TEXT",
  SQLiteInteger: "INTEGER",
  SQLiteTimestamp: "INTEGER",
  SQLiteBoolean: "INTEGER",
  SQLiteReal: "REAL",
};
const NAME = /^[a-z_][a-z0-9_]*$/;
/**
 * SQLite's keywords. The DDL, the triggers and the upserts write names unquoted on every client, so a keyword such as
 * `order` would fail only once a database runs the statement; it fails here, when the schema is defined.
 */
const KEYWORDS = new Set(
  "abort action add after all alter always analyze and as asc attach autoincrement before begin between by cascade case cast check collate column commit conflict constraint create cross current current_date current_time current_timestamp database default deferrable deferred delete desc detach distinct do drop each else end escape except exclude exclusive exists explain fail filter first following for foreign from full generated glob group groups having if ignore immediate in index indexed initially inner insert instead intersect into is isnull join key last left like limit match materialized natural no not nothing notnull null nulls of offset on or order others outer over partition plan pragma preceding primary query raise range recursive references regexp reindex release rename replace restrict returning right rollback row rows savepoint select set table temp temporary then ties to transaction trigger unbounded union unique update using vacuum values view virtual when where window with without".split(
    " ",
  ),
);
const checkName = (where: string, name: string) => {
  if (!NAME.test(name)) throw new Error(`${where}: name ${name} must match ${NAME}`);
  if (KEYWORDS.has(name))
    throw new Error(`${where}: ${name} is an SQLite keyword, which the engine never quotes`);
};

type DrizzleColumn = {
  name: string;
  columnType: string;
  notNull: boolean;
  primary: boolean;
  default: unknown;
};
type Tables = Record<string, SQLiteTable>;
type Validators<T extends Tables> = {
  [K in keyof T]?: { [C in keyof T[K]["_"]["columns"]]?: ZodType };
};
type Sources<T extends Tables> = { [K in keyof T]: keyof T[K]["_"]["columns"] & string };

function plainDefault(where: string, raw: unknown, json: boolean): Value | undefined {
  if (raw === undefined) return undefined;
  if (is(raw, SQL)) throw new Error(`${where}: sql defaults are not supported, use a plain value`);
  if (json) return JSON.stringify(raw);
  if (typeof raw === "boolean") return raw ? 1 : 0;
  if (typeof raw === "string" || typeof raw === "number" || raw === null) return raw;
  throw new Error(`${where}: unsupported default ${String(raw)}`);
}

function toColumn(
  table: string,
  key: string,
  column: DrizzleColumn,
  validate: ZodType | undefined,
): Column {
  const where = `${table}.${key}`;
  checkName(where, column.name);
  const type = STORAGE[column.columnType];
  if (!type)
    throw new Error(
      `${where}: ${column.columnType} has no SQLite storage class here (use text, integer or real)`,
    );
  const json = column.columnType === "SQLiteTextJson";
  const out: Column = { name: column.name, type, notNull: column.notNull, json };
  const fallback = plainDefault(where, column.default, json);
  if (fallback !== undefined) out.default = fallback;
  if (validate) out.validate = validate;
  return out;
}

function toTable(
  table: SQLiteTable,
  validators: Record<string, ZodType | undefined>,
  sourceKey: string | undefined,
): Table {
  const name = getTableName(table);
  checkName(`table ${name}`, name);
  const entries = Object.entries(getTableColumns(table) as Record<string, DrizzleColumn>);
  for (const key of Object.keys(validators)) {
    if (!entries.some(([k]) => k === key))
      throw new Error(`${name}.${key}: values names a column the table lacks`);
  }
  const id = entries.find(([, column]) => column.name === "id");
  if (!id || !id[1].primary || id[1].columnType !== "SQLiteText") {
    throw new Error(`${name}: every synced table needs id TEXT PRIMARY KEY`);
  }
  const rest = entries.filter((entry) => entry !== id);
  const out: Table = {
    name,
    columns: [id, ...rest].map(([key, column]) => toColumn(name, key, column, validators[key])),
  };
  if (sourceKey !== undefined) {
    const column = rest.find(([key]) => key === sourceKey)?.[1];
    if (!column) throw new Error(`${name}.${sourceKey}: sources names a column the table lacks`);
    if (column.columnType !== "SQLiteText" || !column.notNull)
      throw new Error(`${name}.${sourceKey}: a source column is TEXT NOT NULL`);
    out.source = column.name;
  }
  return out;
}

/**
 * `sources` names, for every table, the column that holds the server a row belongs to. With it, one client database
 * syncs several servers: each row goes to and comes from the server its column names (`docs/protocol.md`, Sources).
 */
export function defineSchema<T extends Tables>({
  tables,
  values = {},
  sources,
}: {
  tables: T;
  values?: Validators<T>;
  sources?: Sources<T>;
}): Schema {
  for (const key of Object.keys(values)) {
    if (!(key in tables)) throw new Error(`values names table ${key}, which tables lacks`);
  }
  for (const key of Object.keys(sources ?? {})) {
    if (!(key in tables)) throw new Error(`sources names table ${key}, which tables lacks`);
  }
  const list = Object.entries(tables).map(([key, table]) => {
    const source = sources?.[key];
    if (sources && source === undefined) throw new Error(`sources lacks table ${key}`);
    return toTable(table, (values[key] ?? {}) as Record<string, ZodType | undefined>, source);
  });
  const names = new Set<string>();
  for (const table of list) {
    if (names.has(table.name)) throw new Error(`table ${table.name} is defined twice`);
    names.add(table.name);
  }
  return {
    tables: list,
    sourced: sources !== undefined,
    ddl: {
      app: list.map((table) => createTable(table)),
      server: SERVER_DDL,
      client: [...CLIENT_DDL, ...list.flatMap(triggers)],
    },
  };
}

const literal = (value: Value) =>
  value === null
    ? "NULL"
    : typeof value === "number"
      ? String(value)
      : `'${value.replaceAll("'", "''")}'`;

const columnDdl = (column: Column) =>
  column.name === "id"
    ? "id TEXT PRIMARY KEY"
    : `${column.name} ${column.type}${column.notNull ? " NOT NULL" : ""}${column.default === undefined ? "" : ` DEFAULT ${literal(column.default)}`}`;

const createTable = (table: Table, suffix = "") =>
  `CREATE TABLE IF NOT EXISTS ${table.name} (${table.columns.map(columnDdl).join(", ")})${suffix}`;

/**
 * A server bills each row a statement writes, and an index entry is one: a rowid table keyed by text stores every
 * row once in the table and once in the index of its key, so an insert costs two. `WITHOUT ROWID` keeps the row in
 * the key's own tree, for one. A table a database already has is rebuilt into this shape once (`keyWithoutRowid`).
 */
const KEYED = " WITHOUT ROWID";

const SERVER_BASE_DDL = [
  `CREATE TABLE IF NOT EXISTS _changes ("table" TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER, PRIMARY KEY ("table", id))${KEYED}`,
  "CREATE INDEX IF NOT EXISTS _changes_seq ON _changes (seq)",
  `CREATE TABLE IF NOT EXISTS _clients (client TEXT PRIMARY KEY, seq INTEGER NOT NULL)${KEYED}`,
  `CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value)${KEYED}`,
];

const CHANGES_DELETED_AT_INDEX =
  "CREATE INDEX IF NOT EXISTS _changes_deleted_at ON _changes (deleted_at, seq) WHERE deleted = 1";

const SERVER_DDL = [...SERVER_BASE_DDL, CHANGES_DELETED_AT_INDEX];

/** Bump whenever server-side engine DDL or data migrations change. */
export const ENGINE_SERVER_MIGRATION_REV = "5";

export function serverSchemaFingerprint(schema: Schema, descriptor?: string): string {
  const canonical = {
    rev: ENGINE_SERVER_MIGRATION_REV,
    tables: schema.tables.map((t) => ({
      name: t.name,
      columns: t.columns.map((c) => ({
        name: c.name,
        type: c.type,
        notNull: c.notNull,
        default: c.default ?? null,
      })),
    })),
    serverDdl: schema.ddl.server,
    descriptor: descriptor ?? "",
  };
  return sha256Hex(JSON.stringify(canonical));
}

export function isMissingMetaTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:\s*["'`[]?_meta["'`\]]?\b/i.test(message);
}

const CLIENT_DDL = [
  `CREATE TABLE IF NOT EXISTS _outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, "table" TEXT NOT NULL, id TEXT NOT NULL, op TEXT NOT NULL, col TEXT, source TEXT NOT NULL DEFAULT '')`,
  "CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value)",
];

/**
 * What a database made before sources lacks. `_seen` is the client's own table, so its statement is here and not in
 * the schema's DDL (`SEEN_DDL` in `client.ts`).
 */
export const SOURCE_COLUMNS = [
  { table: "_outbox", ddl: "ALTER TABLE _outbox ADD COLUMN source TEXT NOT NULL DEFAULT ''" },
  { table: "_seen", ddl: "ALTER TABLE _seen ADD COLUMN source TEXT NOT NULL DEFAULT ''" },
];

const NOT_APPLYING = "coalesce((SELECT value FROM _meta WHERE key = 'applying'), 0) = 0";

/**
 * A sourced table's triggers record the row's source with each change, so they carry another name than the
 * unsourced ones, which they replace in a database that had those.
 */
function triggers({ name: t, columns, source }: Table): string[] {
  const prefix = source ? "_os" : "_ob";
  const queue = (row: "NEW" | "OLD", op: string, col: string) =>
    source
      ? `  BEGIN INSERT INTO _outbox ("table", id, op, col, source) VALUES ('${t}', ${row}.id, '${op}', ${col}, ${row}.${source}); END`
      : `  BEGIN INSERT INTO _outbox ("table", id, op, col) VALUES ('${t}', ${row}.id, '${op}', ${col}); END`;
  const updated = columns.filter((c) => c.name !== "id");
  return [
    ...(source
      ? [
          `DROP TRIGGER IF EXISTS _ob_i_${t}`,
          `DROP TRIGGER IF EXISTS _ob_d_${t}`,
          ...updated.map(({ name: c }) => `DROP TRIGGER IF EXISTS _ob_u_${t}_${c}`),
        ]
      : []),
    `CREATE TRIGGER IF NOT EXISTS ${prefix}_i_${t} AFTER INSERT ON ${t}\n  WHEN ${NOT_APPLYING}\n${queue("NEW", "insert", "NULL")}`,
    `CREATE TRIGGER IF NOT EXISTS ${prefix}_d_${t} AFTER DELETE ON ${t}\n  WHEN ${NOT_APPLYING}\n${queue("OLD", "delete", "NULL")}`,
    ...updated.map(
      ({ name: c }) =>
        `CREATE TRIGGER IF NOT EXISTS ${prefix}_u_${t}_${c} AFTER UPDATE OF ${c} ON ${t}\n  WHEN ${NOT_APPLYING} AND OLD.${c} IS NOT NEW.${c}\n${queue("NEW", "update", `'${c}'`)}`,
    ),
  ];
}

/**
 * The client DDL as the Swift generator ships it: every table's CREATE followed by one ADD COLUMN per column, which a
 * client without PRAGMA diffing runs and lets fail on the columns it already has, then the client tables and triggers.
 * The outbox's `source` column goes the same way, after the statement that creates the outbox.
 */
export const clientStatements = (schema: Schema): string[] => [
  ...schema.tables.flatMap((table) => [
    createTable(table),
    ...table.columns
      .filter((c) => c.name !== "id")
      .map((c) => `ALTER TABLE ${table.name} ADD COLUMN ${columnDdl(c)}`),
  ]),
  ...CLIENT_DDL,
  SOURCE_COLUMNS[0]!.ddl,
  ...schema.ddl.client.slice(CLIENT_DDL.length),
];

/** A table a migration created (`added` null) or gave columns, which every row it held now has at their default. */
export type Grown = { table: string; added: Column[] | null };

/**
 * Adds what the database lacks and answers the tables it created or gave a column, which hold rows stored before
 * that shape existed. Runs in the caller's transaction, so a crash cannot leave the shape grown and its cursor kept.
 */
export function migrate(driver: SqlDriver, schema: Schema, side: "server" | "client"): Grown[] {
  const grown: Grown[] = [];
  for (const [index, table] of schema.tables.entries()) {
    const present = new Set(driver.exec(`PRAGMA table_info(${table.name})`).map((row) => row.name));
    if (present.size === 0) {
      driver.exec(side === "server" ? createTable(table, KEYED) : schema.ddl.app[index]!);
      grown.push({ table: table.name, added: null });
      continue;
    }
    const missing = table.columns.filter((column) => !present.has(column.name));
    for (const column of missing) {
      if (column.notNull && column.default === undefined) {
        throw new Error(
          `${table.name}.${column.name}: a NOT NULL column without a default cannot be added to an existing table`,
        );
      }
      driver.exec(`ALTER TABLE ${table.name} ADD COLUMN ${columnDdl(column)}`);
    }
    if (missing.length) grown.push({ table: table.name, added: missing });
  }
  if (side === "server") {
    for (const sql of SERVER_BASE_DDL) driver.exec(sql);
  } else {
    // The outbox before its triggers, which name its `source` column.
    for (const sql of CLIENT_DDL) driver.exec(sql);
    addSourceColumn(driver, SOURCE_COLUMNS[0]!);
    for (const sql of schema.ddl.client) driver.exec(sql);
  }
  return grown;
}

export function addSourceColumn(
  driver: SqlDriver,
  { table, ddl }: (typeof SOURCE_COLUMNS)[number],
) {
  if (!driver.exec(`PRAGMA table_info(${table})`).some((row) => row.name === "source"))
    driver.exec(ddl);
}

/**
 * Upgrades server engine tables created before `deleted_at` existed, backfilling existing tombstones from `_log.at`
 * by primary key `seq` (falling back to `now` if `_log` is absent or missing an entry), creating the partial
 * tombstone expiry index, and dropping the retired `_log` table to reclaim storage.
 */
export function migrateServerEngine(driver: SqlDriver, now: number): void {
  const cols = new Set(driver.exec("PRAGMA table_info(_changes)").map((row) => String(row.name)));
  if (!cols.has("deleted_at")) {
    driver.exec("ALTER TABLE _changes ADD COLUMN deleted_at INTEGER");
  }
  const hasLog =
    driver.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_log'").length > 0;
  if (hasLog) {
    driver.exec(
      "UPDATE _changes SET deleted_at = COALESCE((SELECT at FROM _log WHERE _log.seq = _changes.seq), ?) WHERE deleted = 1 AND deleted_at IS NULL",
      [now],
    );
  } else {
    driver.exec("UPDATE _changes SET deleted_at = ? WHERE deleted = 1 AND deleted_at IS NULL", [
      now,
    ]);
  }
  driver.exec(CHANGES_DELETED_AT_INDEX);
  driver.exec("DROP TABLE IF EXISTS _log");
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * Rebuilds each named server table created before tables were keyed `WITHOUT ROWID` into that shape, so each row it
 * is later written costs one row instead of two, and answers the ones it rebuilt. The table is made again from its own
 * stored `CREATE`, so its columns, defaults and constraints stay, then its rows and indexes; readers see nothing
 * change. A table another table's foreign key names stays as it is: dropping it would delete its rows first, and that
 * cascades. The copy writes each row and index entry once more, so it runs from a migration. Each table is its own
 * transaction, so a platform limit hit partway keeps the tables already rebuilt and the next run does the rest.
 */
export function keyWithoutRowid(driver: SqlDriver, names: readonly string[]): string[] {
  const legacy = names.filter((name) => {
    const [shape] = driver.exec(`PRAGMA table_list(${quoted(name)})`);
    return shape !== undefined && Number(shape.wr) === 0;
  });
  if (!legacy.length) return [];
  // Only tables whose own CREATE names a reference: the platform refuses a PRAGMA on its internal `_cf_` tables.
  const referenced = new Set(
    driver
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%REFERENCES%'")
      .flatMap((table) => driver.exec(`PRAGMA foreign_key_list(${quoted(String(table.name))})`))
      .map((key) => String(key.table).toLowerCase()),
  );
  const rebuilt = legacy.filter((name) => !referenced.has(name.toLowerCase()));
  for (const name of rebuilt) driver.transaction(() => rebuild(driver, name));
  return rebuilt;
}

function rebuild(driver: SqlDriver, name: string) {
  const [created] = driver.exec("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", [name]);
  const sql = String(created!.sql);
  const body = sql.slice(sql.indexOf("(")).trimEnd();
  const attached = driver
    .exec("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL", [
      name,
    ])
    .map((row) => String(row.sql));
  const next = quoted(`_rebuild_${name}`);
  driver.exec(`CREATE TABLE ${next} ${body}${body.endsWith(")") ? "" : ","}${KEYED}`);
  driver.exec(`INSERT INTO ${next} SELECT * FROM ${quoted(name)}`);
  driver.exec(`DROP TABLE ${quoted(name)}`);
  driver.exec(`ALTER TABLE ${next} RENAME TO ${quoted(name)}`);
  for (const statement of attached) driver.exec(statement);
}
