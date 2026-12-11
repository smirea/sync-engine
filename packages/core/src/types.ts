import type { ZodType } from "zod";

export type SqlValue = string | number | null | Uint8Array;
export type Row = Record<string, SqlValue>;

export interface SqlDriver {
  exec(sql: string, params?: SqlValue[]): Row[];
  transaction<T>(fn: () => T): T;
}

export type Value = string | number | null;
export type Values = Record<string, Value>;

export type Write =
  | { seq: number; table: string; id: string; op: "put"; values: Values }
  | { seq: number; table: string; id: string; op: "patch"; values: Values }
  | { seq: number; table: string; id: string; op: "delete" };

/** The last row of a snapshot page, by schema table order then id; the next page starts after it. */
export type After = { table: string; id: string };
/** The tables a client pulls whole again after its schema grew them, and where the next page of them starts. */
/**
 * `columns` names, for a table that only gained columns, those columns with the value the client's migration gave
 * every row it held. The server then answers only the rows that hold another value, as patches, and not the table.
 */
export type Refresh = { tables: string[]; after?: After; columns?: Record<string, Values> };
export type SyncRequest =
  | { protocol: 1; client: string; cursor: number; writes: Write[] }
  | {
      protocol: 2;
      client: string;
      cursor: number;
      writes: Write[];
      after?: After;
      /** The space the cursor came from, `''` when the client has none yet. Left out by clients older than spaces. */
      space?: string;
      /** Left out by clients older than refresh, and ignored when the cursor gets a full snapshot anyway. */
      refresh?: Refresh;
      /**
       * The protocol 2 revision the client speaks, left out by clients older than revisions. At 1 the client merges a
       * pulled row under its pending column edits and takes `patches`, so the server may leave out rows the client
       * already holds and send only the columns that changed.
       */
      rev?: number;
    };
export type Rejected = { seq: number; table: string; id: string; reason: string };
export type PulledRow =
  | { table: string; id: string; deleted: 0; values: Values }
  | { table: string; id: string; deleted: 1 };
/** Columns of a row the reader already holds: only these changed. Sent only to a reader at revision 1 or later. */
export type PatchedRow = { table: string; id: string; values: Values };
/** Rows of a snapshot page the reader holds as they are, by id: it keeps them, and they are not sent again. */
export type HeldRows = { table: string; ids: string[] };
/** Rows of one table that carry the same columns, as arrays: the id, then each column's value in `columns` order. */
export type PackedRows = { table: string; columns: string[]; rows: Value[][] };
export type SyncResponse = {
  head: number;
  acked: number;
  rejected: Rejected[];
  snapshot: boolean;
  rows: PulledRow[];
  /** Protocol 2 only: where the next snapshot page starts, null on the last page and on every delta. */
  next?: After | null;
  /** The id this space minted when it was created. Servers older than spaces leave it out. */
  space?: string;
  /** Only on the answer to a refresh: the tables this snapshot holds, which are the requested ones the server has. */
  tables?: string[];
  /** Revision 1 only, and left out when empty. */
  patches?: PatchedRow[];
  /**
   * Revision 1 only, on the pages of a full snapshot answered to a cursor below the horizon: the rows that did not
   * change since that cursor. Present, also when empty, on every such page.
   */
  held?: HeldRows[];
};

/**
 * What a live socket carries. `head` alone is a nudge to pull. With `from`, `rows` and `patches` are every change
 * between the two heads, so a reader whose cursor is `from` applies them and makes no request.
 */
export type LiveMessage = {
  head: number;
  space?: string;
  from?: number;
  rows?: PulledRow[];
  patches?: PatchedRow[];
};

/** What a client said when it opened its live socket, read from the URL's query by `liveReader`. */
export type LiveReader = {
  rev: number;
  /** The client's id, so the socket of the client that wrote a change is not sent it again. */
  client: string | null;
  /** Set with `space` by a client that has nothing to push, so the greeting can bring the changes it missed. */
  cursor: number | null;
  space: string | null;
};

export type StorageClass = "TEXT" | "INTEGER" | "REAL";
export type Column = {
  name: string;
  type: StorageClass;
  notNull: boolean;
  default?: Value;
  json: boolean;
  validate?: ZodType;
};
/**
 * `source` names the column that says which server a row belongs to, in a schema whose client syncs several servers
 * into one database. Every table of such a schema has one.
 */
export type Table = { name: string; columns: Column[]; source?: string };
export type Schema = {
  tables: Table[];
  /** Whether rows are partitioned by a source column, so a client is one source's loop over its own rows. */
  sourced: boolean;
  ddl: { app: string[]; server: string[]; client: string[] };
};
