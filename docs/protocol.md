# Protocol v2

The exact shapes every implementation shares: the TypeScript core and clients, the Swift client, and the Bend model in `spec/`. The decisions behind them are in [`decisions/sync.md`](decisions/sync.md).

Protocol 2 adds horizon compaction on the server and paged snapshots. A server accepts protocol 1 and protocol 2 for one release; see [Protocol 1](#protocol-1) for what a v1 request gets. `space`, `refresh` and `rev` are optional fields of protocol 2, added without a new version: a side that does not know one leaves it out or ignores it, and the other side converges anyway. `rev` is the protocol 2 revision a client speaks; what a server may send a client at [revision 1](#revision-1) is collected in one section, and every other section describes what a client without `rev` gets.

## App tables

Every synced table has `id TEXT PRIMARY KEY`. Columns use SQLite storage classes only: `TEXT`, `INTEGER`, `REAL`. JSON is `TEXT`. Booleans are `INTEGER` 0 or 1. Timestamps are whatever text or integer the app chooses; the engine never interprets them. The DDL is identical on the server and on every client, generated from the app's Drizzle `sqlite-core` schema.

Schema evolution is additive only. On start, server and client compare `PRAGMA table_info` with the schema and run `CREATE TABLE IF NOT EXISTS` and `ALTER TABLE ... ADD COLUMN` for what is missing. A removed column stays in place and is ignored. A column whose type must change gets a new name. Unknown columns in a write are ignored by the server; unknown columns in a pulled row are ignored by the client. Rows a client pulled before it had a table or a column were stored without it, and the server resends a row only when it changes. So a client whose migrate created a table or added a column records those tables in `_meta.refresh`, in the same transaction, and keeps its cursor: its next sync pulls a created table whole, of a table that gained columns only those columns where they hold another value than the default the migrate filled in, and everything else as a delta ([Refresh](#refresh)). Two cases start a full snapshot over instead, by setting `_meta.cursor` to 0 and deleting `after`, `snapshot_head` and `refresh`: a cursor of 0, which gets a full snapshot anyway, and a snapshot in progress, whose earlier pages were stored without the new column.

## Server tables

```sql
CREATE TABLE IF NOT EXISTS _changes ("table" TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER, PRIMARY KEY ("table", id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS _changes_seq ON _changes (seq);
CREATE INDEX IF NOT EXISTS _changes_deleted_at ON _changes (deleted_at, seq) WHERE deleted = 1;
CREATE TABLE IF NOT EXISTS _clients (client TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID;
```

The server creates these tables, and each app table, `WITHOUT ROWID`: the primary key is the table's own tree, so an insert writes one entry where a rowid table writes the row and an entry of the key's index. A table that exists with a rowid is rebuilt into this shape once, by the migration that follows, unless another table's foreign key names it; every statement of the engine reads and writes both shapes alike. An app's own SQL must not name `rowid` on a synced table, which only the older shape has. The clients' DDL is unchanged.

`_meta` holds integers, all 0 on a fresh space and inserted with `INSERT OR IGNORE` on every migrate, so an existing space gains them on upgrade:

- `horizon`: every tombstone with `seq <= horizon` may be gone. A pull from a cursor below it gets a snapshot.
- `compacted_at`: when compaction last ran, in the server's clock (`Date.now()` milliseconds unless the space was given another clock).
- `head`: a number the head never exceeds, not the head. See below.
- `compacted_to`: the horizon as compaction last left it. A horizon that differs was moved by the app.
- `lean_from`: the lowest cursor below the horizon that may be answered with ids ([Revision 1](#revision-1)): the last horizon the app set by hand.

and one text value, also inserted with `INSERT OR IGNORE` on every migrate:

- `space`: a random UUID minted when the space is created and never changed. A cursor means something only in the space that issued it.

`_changes` keeps one row per app row written since the horizon, with `deleted = 1` as a tombstone and `deleted_at` the server clock at that delete, null on a live row. A live row's entry is never removed, since delta pulls need it.

### The head

The head is the last assigned seq. It is not stored: `head = max(max(_changes.seq), horizon)`, read through `_changes_seq` once per transaction, and the next seq is `head + 1`. Every counted write already stores its seq in `_changes`, so a commit writes no row for the head. The horizon is the floor because compaction can delete the tombstone that held the highest seq, and it moves the horizon up to that seq in the same transaction.

Two rules keep the head exact:

- At the end of the outermost transaction in which the app's own code ran (a hook, `space.change`, or a server migration), the seqs it stored are read back from `_changes`. A `space.write` a hook makes is inside that transaction and settles nothing itself, since the hook can still roll it back. Such code can roll back a savepoint of its own around a derived write, and the write and its seq go with it. When the seqs stored are not the ones the server assigned and kept track of, the head is the highest one stored, the writer's response is the delta from its cursor as for a client without `rev`, and every socket is sent `{"head": N}` and pulls. A row written more than once in such a transaction is read again and sent whole, since an earlier write of it may be gone while its last one stayed. A transaction with no app code in it reads nothing back.
- `_meta.head` stays at or above the head. When the head passes it, it is set to `head + 64`, one row written per 64 seqs. A build from before this reads `_meta.head` as the head, so a rollback to it starts at a head no cursor is ahead of, and the seqs it skips are never missed. An app that moves the horizon by hand, as after a restore, sets `_meta.head` to the same number.

That older build may have given a reader `_meta.head` as its cursor while no row held that seq: after a rollback to it during which no one wrote, or where it stored a seq it gave out and rolled back. A change of build changes the schema fingerprint, so migrate runs between any two builds, and every migrate moves the head up to `_meta.head`: when that number is above `max(max(seq), horizon)`, the `_changes` row with the highest seq takes it as its seq (and is sent once more to every reader), or the horizon is set to it when `_changes` is empty. No cursor is then ahead of the head, no seq at or below a cursor is given out again, and no client is sent a snapshot for the upgrade.

### Compaction

A space has `retention` (default 90 days) and `compactEvery` (default one day). At the end of a sync, after the response is computed, when `now - compacted_at > compactEvery`, the server compacts in the same transaction:

1. `expired := max(seq) of the tombstones with deleted_at < now - retention`, read from `_changes_deleted_at`.
2. When there is one: if `horizon` is not `compacted_to`, the app moved it, so `lean_from := horizon`. Then `horizon := max(horizon, expired)`, `DELETE FROM _changes WHERE deleted = 1 AND deleted_at < now - retention`, and store `horizon` and `compacted_to := horizon`.
3. Store `compacted_at := now`.

`space.compact()` runs the same steps on demand and returns the horizon. The horizon never decreases, and live rows never move it. A tombstone written for a rejected insert follows the same rule as any other.

## Client tables

```sql
CREATE TABLE IF NOT EXISTS _outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, "table" TEXT NOT NULL, id TEXT NOT NULL, op TEXT NOT NULL, col TEXT, source TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value);
CREATE TABLE IF NOT EXISTS _seen ("table" TEXT NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', PRIMARY KEY ("table", id)) WITHOUT ROWID;
```

`source` is `''` everywhere in a database that syncs one server, and the server a row belongs to in one that syncs several ([Sources](#sources)). A database made before the column existed gains it at migrate with `ALTER TABLE ... ADD COLUMN source TEXT NOT NULL DEFAULT ''`.

`_seen` holds the key of every live row a snapshot in progress has delivered. It is empty between snapshots. The client's migrate creates it. It is not part of the schema's client DDL or of a generated `SyncSchema.swift`, since no trigger names it.

`_meta` holds:

- `client`: a UUID minted once per install.
- `cursor`: 0 on a fresh database.
- `applying`: 1 while pulled rows are being written, else absent or 0.
- `space`: the `space` of the last response that carried one, absent before the first.
- `after` and `snapshot_head`: present together only while a paged snapshot is in progress. `after` is the JSON `{"table": ..., "id": ...}` of the last row received, `snapshot_head` the `head` of the snapshot's first page. Both are written and cleared in the same transaction as the rows they describe.
- `rev`: the protocol 2 revision every row was last pulled under, which is the `rev` requests carry. Migrate sets it when it is absent and the outbox is empty, and so does the first response applied to a push. See [Revision 1](#revision-1).
- `refresh`: present only while tables the schema grew are still to be pulled. It is the JSON `{"tables": [...], "after": {"table": ..., "id": ...}, "columns": {...}}`, sent as the request's `refresh`, with `after` present once a page of them has landed. The client never leaves a full snapshot in progress and `refresh` set together.
- `seen`: `rev 1`, then the `cursor`, `after`, `snapshot_head` and `refresh` values as the last apply left them, one per line, which are the values `_seen` was written for. Migrate compares it with the current values.

Writes are captured by generated triggers, one set per app table, so no client code can forget to queue a change:

```sql
CREATE TRIGGER IF NOT EXISTS _ob_i_<t> AFTER INSERT ON <t>
  WHEN coalesce((SELECT value FROM _meta WHERE key = 'applying'), 0) = 0
  BEGIN INSERT INTO _outbox ("table", id, op, col) VALUES ('<t>', NEW.id, 'insert', NULL); END;
CREATE TRIGGER IF NOT EXISTS _ob_d_<t> AFTER DELETE ON <t>
  WHEN coalesce((SELECT value FROM _meta WHERE key = 'applying'), 0) = 0
  BEGIN INSERT INTO _outbox ("table", id, op, col) VALUES ('<t>', OLD.id, 'delete', NULL); END;
-- one per column c, id excluded
CREATE TRIGGER IF NOT EXISTS _ob_u_<t>_<c> AFTER UPDATE OF <c> ON <t>
  WHEN coalesce((SELECT value FROM _meta WHERE key = 'applying'), 0) = 0 AND OLD.<c> IS NOT NEW.<c>
  BEGIN INSERT INTO _outbox ("table", id, op, col) VALUES ('<t>', NEW.id, 'update', '<c>'); END;
```

The outbox stores no values. At push time the client reads the current row, so a column edited five times offline is sent once with its latest value.

## Sources

One client database can sync several servers, each the owner of its own rows, as when every user's data lives on a server of their own and a device holds its user's rows next to the rows other users share with it. The app's schema then names, for every table, the **source column**: a `TEXT NOT NULL` column whose value says which server the row belongs to (`defineSchema({ sources })`, `SyncTable.source` in Swift). A source is that value, a non-empty string the app chooses, such as a user id. The wire protocol does not change: a server never learns that its client syncs others.

- **Each source is one client over the shared database.** It has its own cursor, space, snapshot and refresh, stored in `_meta` under the usual key followed by `:` and the source (`cursor:<source>`, `space:<source>`, `after:<source>`, `snapshot_head:<source>`, `refresh:<source>`, `seen:<source>`). `client` and `applying` stay one per database.
- **A write goes to the server its row names.** The triggers of a sourced table record the row's source with each change, so they are named `_os_*` and replace the `_ob_*` triggers a database had before:

  ```sql
  CREATE TRIGGER IF NOT EXISTS _os_i_<t> AFTER INSERT ON <t>
    WHEN coalesce((SELECT value FROM _meta WHERE key = 'applying'), 0) = 0
    BEGIN INSERT INTO _outbox ("table", id, op, col, source) VALUES ('<t>', NEW.id, 'insert', NULL, NEW.<source column>); END;
  ```

  and the same for delete (`OLD.<source column>`) and each column's update. A source collects, acks and clears only the outbox rows that carry it. Sequence numbers stay one series per database, so each server sees a growing subset of them, which is all the replay rule needs. A write to a source the device does not sync waits in the outbox.

- **A server answers its own rows only.** A pulled live row whose source column is not the source it came from is not stored, a stored row is never overwritten by another source's row of the same id, and a tombstone deletes only a row of its own source. So an id belongs to the source that first brought it, and no server can change or remove another's rows on the device.
- **A snapshot's end is scoped the same way.** `_seen` rows carry the source that delivered them, a first page empties only its own, and the last page deletes, among the rows whose source column is this source, those neither seen nor queued.
- **Forgetting a source** deletes its rows, its outbox and `_seen` rows and its `_meta` keys in one transaction with `applying` set, so nothing is captured and the server keeps its rows: what a device does when a server stops sharing with it.
- **A schema that grows** is migrated once for the database, and every source it has a cursor for pulls the grown tables again ([Refresh](#refresh)).
- **A database that gains sources** had one cursor and an outbox without them. At migrate each queued write takes the source of the row it names and stays queued, a queued delete, whose row and source are gone, is dropped, and the unsourced `_meta` keys go, so every source starts with a snapshot. The rows already there stay until the snapshot of their source says they are gone.

## Coalescing the outbox into writes

Group outbox rows by `(table, id)`, ordered by the group's first `seq`. For each group:

- If the last op is `delete`: one `delete` write.
- Else if any op is `insert`: one `put` write with every column of the current row.
- Else: one `patch` write with the current values of the distinct `col`s recorded.

Each write carries `seq` = the largest outbox `seq` in its group. A `put` or `patch` whose row no longer exists locally is dropped, never turned into a `delete`; its outbox rows go with the acked ones. Outbox rows whose `seq` is at or below the acked `seq` are deleted after a successful sync. The writes leave in group order, which is not seq order: `[insert n1, insert n2, update n1]` yields seqs `[3, 2]`. The server sorts.

## Request

`POST /sync` with the app's own authorization. JSON body:

```json
{
  "protocol": 2,
  "client": "4f0a...",
  "cursor": 42,
  "writes": [
    {
      "seq": 7,
      "table": "workout_templates",
      "id": "a1",
      "op": "put",
      "values": { "name": "Push", "archived": 0 }
    },
    {
      "seq": 9,
      "table": "settings",
      "id": "settings",
      "op": "patch",
      "values": { "weight_unit": "lb" }
    },
    { "seq": 11, "table": "body_weights", "id": "b7", "op": "delete" }
  ],
  "after": { "table": "workout_templates", "id": "a1" },
  "space": "6f1c2d3e-0a4b-4c5d-8e6f-7a8b9c0d1e2f"
}
```

`writes` may be empty, which makes the call a pull. Values are JSON `string`, `number`, or `null`. A `put` must carry every `NOT NULL` column without a default. `after` is optional and only meaningful on a snapshot: it is the `next` of the previous page, and the response continues after that row. The server ignores `after` on a delta. `space` is the client's `_meta.space`, or `""` when it has none; clients older than spaces leave it out.

A client with `_meta.refresh` and no snapshot in progress sends that value as `refresh` and no top-level `after`:

```json
{
  "protocol": 2,
  "client": "4f0a...",
  "cursor": 42,
  "writes": [],
  "space": "6f1c...",
  "refresh": { "tables": ["tasks", "labels"], "after": { "table": "tasks", "id": "t9" } }
}
```

`refresh.after` is the `next` of the previous refresh page. It sits inside `refresh` so that a server older than refresh, which drops the whole field, never reads it as the `after` of a full snapshot.

`refresh.columns` is optional and names, for a table of `refresh.tables` that only gained columns, those columns with the value the client's migrate gave every row it held (the column's default, or null):

```json
"refresh": { "tables": ["tasks", "labels"], "columns": { "tasks": { "github": null, "title_mode": "auto" } } }
```

A table without an entry is pulled whole. A server older than `columns` ignores it and answers every table whole.

A client at [revision 1](#revision-1) adds `"rev": 1` to every request.

The body may be gzipped, sent with `Content-Encoding: gzip`. Both clients gzip a body of 1,024 or more (characters of JSON in TypeScript, bytes in Swift) and send a shorter one as it is, since gzip makes a short body longer. The server inflates at most 32 MB and answers 413 past that, however few bytes arrived. Nothing is negotiated: a server that cannot read a gzipped body answers 400 or 415, the client sends the same body again as it is, and once that request succeeds it gzips nothing for the rest of its run. The TypeScript client does the same when the gzipped request threw, which is what a cross-origin server that does not allow the `content-encoding` header looks like to a page. An app that reads the body before `handleSync` reads it with `requestText(request)`, which inflates it under the same limit.

## Server apply

In one transaction, in ascending `seq` order (the server sorts the batch, since coalescing emits groups in first-seen order with each group's largest `seq`), for each write:

1. If `seq <= _clients[client]`, skip it as a replay, and otherwise set `_clients[client] := seq` before the next write. This is the exactly-once replay rule, and it is what the Bend model proves.
2. Validate: known table, known op, column names filtered to the schema, storage class per column, `NOT NULL` respected, the app's optional validator per column (for JSON shapes). An `id` validator runs against the write's `id` for `put` and `patch`, and its failure reads `id: <message>`. A failure puts `{ seq, table, id, reason }` into `rejected` and the write is otherwise skipped.
3. `put`: upsert the full row with `INSERT ... ON CONFLICT (id) DO UPDATE SET` every column (missing nullable columns become their default or null). Never `INSERT OR REPLACE`: it is a delete plus an insert and cascades through foreign keys. `patch`: `UPDATE` the named columns; if no row exists, the write is a no-op and not counted. `delete`: `DELETE`, counted even when no row exists, so the tombstone reaches clients that still hold the row.
4. For a counted write: `head := head + 1` and `_changes[(table, id)] := (head, deleted, deleted_at)`. A `patch` updates only the columns whose value differs from the row's, and is counted also when none does.
5. `_clients[client] := max(_clients[client], max(seq) over the batch)`, applied even when writes were rejected or no-ops, so the client clears its outbox. `acked` in the response is that stored value.
6. For every rejected, skipped or replayed write, the current server row or tombstone for its `(table, id)` is included in `rows` whatever its `seq`, so the client replaces the value the server did not take. A replay gets one because the response that said whether the write landed, and with which row, never reached the client. A row whose `_changes` entry was compacted comes back as a tombstone.

Then the pull (below), then compaction when due.

A reader's view decides the rows of a pull (`View.sees`), and may hold a tombstone back (`View.forgets`) when its id says the row was never the reader's, as an id that starts with another reader's does. Every other tombstone goes out: the server no longer knows whose a deleted row was, and deleting a row it never had costs a client nothing.

Conflicts resolve as column-level last write to arrive. A delete beats a later patch. A rejected write is dropped by the client; the server's row comes back in the same response if it changed since the cursor.

## Response

The body is JSON. A Cloudflare Durable Object answers a reader that accepts `br` with a Brotli body (`Content-Encoding: br`) when the answer is a kilobyte or more; HTTP clients decode it before the protocol sees it. An answer whose `rejected` is not empty also carries its length in the `X-Sync-Rejected` header, so a Worker in front of the object can report rejected writes without reading every answer's body.

```json
{
  "head": 57,
  "acked": 11,
  "rejected": [
    { "seq": 9, "table": "settings", "id": "settings", "reason": "weight_unit: expected kg or lb" }
  ],
  "snapshot": false,
  "rows": [
    {
      "table": "workout_templates",
      "id": "a1",
      "deleted": 0,
      "values": { "id": "a1", "name": "Push", "archived": 0, "...": "every column" }
    },
    { "table": "body_weights", "id": "b7", "deleted": 1 }
  ],
  "next": null,
  "space": "6f1c2d3e-0a4b-4c5d-8e6f-7a8b9c0d1e2f"
}
```

The server answers one of three things.

- A **full snapshot** when `cursor = 0`, `cursor < horizon`, `after` is present, `cursor > head`, or the request carries a `space` other than its own. A `space` other than its own means the cursor and any `after` came from another space, so that snapshot starts at the first page and ignores `after`. A cursor past the head came from another space too, but a client keeps that cursor until its snapshot ends, so those pages continue from `after`. A full snapshot ignores `refresh`: it holds those tables too.
- A **refresh** when none of that holds and the request carries `refresh`.
- A **delta** otherwise.

Every protocol 2 response carries `space`.

- Delta: `snapshot` is `false`, `rows` are every `_changes` entry with `seq > cursor` joined with the current full row, `next` is `null`.
- Full snapshot: `snapshot` is `true`, `rows` holds live rows only, in schema table order then by `id` (SQLite's default text order), starting after `after` when the request carried one, at most `pageSize` rows (space option, default 1000). A page also ends early, after a row, once the values it holds pass `pageChars` characters (space option, default 4,000,000): the server reads a page 16 rows first and then four times as many each time, and stops after the read that passed it. `next` is the `{ table, id }` of the last row when more rows follow, else `null`. A page ended by its size names its last row without having looked past it, so the page after it may hold no rows. Every page carries the current `head`.
- Refresh: a snapshot of the tables `refresh.tables` names that the server has, in the same order and pages, starting after `refresh.after`. `snapshot` is `true` and `tables` lists those tables in schema order, which is how the client tells a refresh from a full snapshot. A name the server does not have is skipped, so `tables` and `rows` may be empty. A table with an entry in `refresh.columns` is answered by column instead: for each row where one of the named columns `IS NOT` the value the client named, in id order, one entry of `patches` with the named columns. Such a table is left out of `tables`, since the page does not hold it whole, and `next` may be the key of a patched row. No index covers the comparison, so one request may read the rest of the table to fill a page: as many rows as a whole-table refresh reads over all its pages. The rows of step 6 of the server apply ride along as in any response, also when their table is not one of `tables`. No other response carries `tables`.

Status codes: 200 on success even with rejections; 400 for a body that is not this shape; 401 from the app's auth; 426 when `protocol` is not 1 or 2.

## Client apply

First, if the request carried writes and `acked` is greater than the largest `seq` it sent, the database is a restored backup or a copy sharing a client id with another device: mint a new `_meta.client`, keep the outbox, and discard the response; the next sync re-sends everything under the new id.

Otherwise, in one transaction:

1. Set `_meta.applying = 1`. If the response carries a `space` other than `_meta.space`, store it and delete `after`, `snapshot_head` and `refresh`: the server restarted from the first page of a full snapshot. Then read what is in progress: `after` with `snapshot_head` is a full snapshot, `refresh` is a refresh.
2. Name the response. `snapshot` with `tables` is a refresh page. `snapshot` without `tables` is a full snapshot page, and it deletes `_meta.refresh`, since it holds those tables too. Anything else is a delta. Empty `_seen` on a first page: a full snapshot page with no full snapshot in progress, or a refresh page with no `refresh.after` stored.
3. On a snapshot page of either kind that is not a first page, copy the key of every `_outbox` row with `seq <= acked` into `_seen`. The page of such a row may already have gone by, so the snapshot's silence says nothing about it. A write that landed did so after the cursor the snapshot ends on, and the next delta says what became of its row. A write that did not land comes back as a row of the same response. A write acked with the first page gets no such entry: it landed before any page was read, also when the ack is the replay of a request whose response was lost, so the snapshot holds its row or the row is gone. Then delete `_outbox` rows with `seq <= acked`.
4. For each row, skip it when `_outbox` still holds an entry for its `(table, id)` (the next sync re-sends that write and the row comes back merged); otherwise `DELETE` for a tombstone or upsert (`INSERT ... ON CONFLICT (id) DO UPDATE SET ... WHERE (columns) IS NOT (excluded columns)`) for a live row, and on a snapshot page add the live row's key to `_seen`. The `WHERE` leaves a row whose values already match untouched, so neither the echo of the client's own write nor a snapshot of a row the client already holds fires an update hook.
5. On a snapshot page with `next` null, the snapshot is whole. In every app table for a full snapshot, or in every table of `tables` for a refresh, delete the rows that are neither in `_seen` nor named by an `_outbox` entry, then empty `_seen`. No page deletes rows before this one: a snapshot never empties a table first.
6. Store where the sync stands:
   - Refresh page: with `next`, `_meta.refresh.after := next`; else delete `_meta.refresh`. `_meta.cursor` does not move. Another request follows.
   - Full snapshot page with `next`: `_meta.after := next` and `_meta.snapshot_head := snapshot_head ?? head`, `_meta.cursor` left alone. Another request follows.
   - Delta while `_meta.refresh` is set: the server is older than refresh and dropped the field. Set `_meta.cursor := 0` and delete `_meta.refresh`, so the next request takes a full snapshot. Another request follows.
   - Otherwise (a delta, or the last page of a full snapshot): `_meta.cursor := snapshot_head ?? head` and delete `after` and `snapshot_head`. The sync is done.
7. Set `_meta.seen` to the `cursor`, `after`, `snapshot_head` and `refresh` values now stored, and `_meta.applying = 0`. Then notify observers of the tables where a row was inserted, updated or deleted.

The cursor lands on the **first** page's head, not the last, so a row that changed while later pages were fetched is re-pulled by the next delta. A refresh leaves the cursor where it was for the same reason: the delta from it follows the last refresh page in the same sync and brings every row that changed since, in the refreshed tables and outside them.

Migrate trusts `_seen` only when `_meta.seen` equals `rev 1` followed by the stored `cursor`, `after`, `snapshot_head` and `refresh`, one per line. The first line is the revision the pages were applied under: a build from before revisions wrote the four values alone and kept its cursor through a snapshot, so a page of ids answered to that cursor would keep rows the snapshot was sent to replace (found in review on 2026-12-08, for a build rolled back in the middle of a snapshot of another space and then forward again). A client from before `_seen` wrote no `_meta.seen`, emptied the tables on its first page and recorded no row, so step 5 would delete the rows of its pages. The same holds for such a build that runs between two launches of this one, as after a rollback: it moves `after` or the cursor and leaves `_meta.seen` behind. On a mismatch a full snapshot in progress starts over at cursor 0, and a refresh that has `after` drops it and starts its pages over.

### Refresh

A refresh is how a client catches up on tables its schema grew without pulling the whole space. The client keeps its cursor, pulls what the grown tables lack, then pulls a delta:

1. Migrate records the grown tables in `_meta.refresh`. For a table it only added columns to, it also records each added column with the value SQLite gave the rows already there: the column's default, or null. The TypeScript client takes it from the schema; the Swift client, whose schema carries no defaults, evaluates the column's `dflt_value` from `PRAGMA table_info`. A table it created, or one whose default it cannot evaluate, gets no entry and is pulled whole. A refresh already recorded is merged: a table pending whole stays whole.
2. Each request carries `refresh` until the server answers a page with `next` null. Rows of the tables in `tables` are upserted, so only rows whose values differ are written, and rows of those tables the server no longer shows the reader are deleted with the last page. `patches` update the columns they name and delete nothing: of a table refreshed by column the client keeps every row it has.
3. The next request carries no `refresh` and gets the delta from the cursor the client kept.

The server decides whether a refresh is enough. A cursor that needs a full snapshot gets one from the first page whatever the request's `refresh` says, also in the middle of a refresh, and the client drops `_meta.refresh` when that page arrives. A server older than refresh answers the first refresh request with a delta, and the client falls back to a full snapshot as step 6 says. A client older than refresh never sends the field and resets its cursor to 0 when its schema grows, which every server answers with a full snapshot.

### The sync loop

One sync is: collect the outbox, build the request from `_meta` (`cursor`, `space`, then `after` when a full snapshot is in progress, else `refresh` when one is set), send it with the outbox, and apply the response. While the apply says another request follows, build the next request the same way with `writes: []`, send it and apply. A client that crashes between pages resumes from `_meta.after` or `_meta.refresh` on its next sync, and `_seen` still holds the rows of the pages before the crash. The outbox collected after the first request waits for the next sync.

## Protocol 1

A `{ "protocol": 1, ... }` request is served as before: a snapshot carries every live row in one response and the response has no `next` key. Protocol 1 ignores the horizon on the client side by construction: a v1 client at a cursor below the horizon gets a full snapshot like cursor 0 and wipes, which is what it already does for `snapshot: true`. The removal condition is in [`decisions/sync.md`](decisions/sync.md).

## Revision 1

A client that sends `"rev": 1` says three things about itself, and the server uses each to send less. A server that does not know `rev` ignores it and answers as the sections above say, which such a client reads the same way.

**It merges a pulled row under its pending column edits.** Step 4 of the client apply becomes: a row whose `_outbox` entries are all `update`s is written in every column but the ones those entries name; a row with a pending `insert` or `delete` is skipped as before; a tombstone is skipped while any entry for its row is pending. So the server need not send a writer its own write back for the other columns to arrive, and when the request's cursor equals the head as it was before the request's writes, the response is built from what the transaction changed and `_changes` is not read:

- A write that applied as sent is left out. A `put` or `patch` applied as sent when every value the server stored is the value the client sent and the client sent no column the server lacks; a `delete` always did.
- A write the server stored differently (a hook's `admit` changed it, or the client sent a column the server lacks) comes back as the whole current row. A `put` without a column the server has comes from a client that lacks the column and counts as applied as sent.
- A row a hook derived comes back whole when it is new, as a tombstone when deleted, and as a patch of the changed columns otherwise.
- The rows of step 6 of the server apply come back as in any response.

With a `view`, the rows of the delta pass through it as before, and then the client's own writes that applied as sent are dropped.

A client from before revisions skipped a pulled row while the outbox held an edit of it, and took the row from the echo of that edit's push. A database such a build left with a non-empty outbox may hold a row it skipped, so the client sends no `rev` until a push has been answered: migrate writes `_meta.rev` only when the outbox is empty, the request carries `rev` only when `_meta.rev` is there, and applying a response to a request that carried writes writes it.

**It takes `patches`.** A response or a live message may carry `patches: [{ "table", "id", "values" }]`: columns of a row the reader holds. The client updates those columns except the ones with a pending `update`, skips the patch when the row has a pending `insert` or `delete`, and writes nothing when the row already holds the values. `patches` is left out when empty. The `values` of a row in `rows` leave out `id`, which the row already names.

**It keeps the rows a snapshot names only by id.** A reader below the horizon missed tombstones that are gone and nothing else: every row changed since its cursor still has `seq > cursor` in `_changes`. So the full snapshot such a reader gets carries those rows in `rows` and every other row of the page only as its id, in `held: [{ "table", "ids" }]`, in page order. `next` is the key of the page's last row, held or sent. The client adds each held id to `_seen` and writes nothing else for it, so the last page deletes exactly the rows the server no longer has. `held` is on every page of such a snapshot, also when empty, and on no other response.

The server answers this way only when all of these hold: the request carries `rev` 1 or more and no `refresh`, its `space` is the server's, `0 < cursor < horizon`, the space has no `view` (a view can show a reader a row that did not change), `horizon = compacted_to` and `cursor >= lean_from`. The last two keep a horizon the app moved by hand, as after restoring a backup, sending every reader below it the rows whole: restored rows keep seqs below those cursors. A row with no entry in `_changes` is sent whole.

Two client rules keep a page of ids from ever meeting a client that does not hold those rows. On the first page of a full snapshot that has `next` and no `held`, the client sets `_meta.cursor` to 0, so the later pages of a snapshot that brings every row are asked for at cursor 0 and answered whole whatever the cursor was. (A snapshot a build from before revisions left in progress starts over at cursor 0, by the `_meta.seen` rule above.) And before applying a page, the client checks that each held id is a row it has or one its outbox names. If one is not, it applies nothing, sets `_meta.cursor` to 0, deletes `after`, `snapshot_head` and `refresh`, empties `_seen`, and the next request starts a snapshot of every row; the writes it sent with that request stay in the outbox and go again as replays (the Swift client drops them when the next page lands, since the server acked them; both end with the same rows).

**It reads rows sent as arrays.** A response may carry `packed: [{ "table", "columns", "rows" }]` beside `rows`: live rows of one table that carry the same columns, each as an array of its id followed by the values in `columns` order. The client reads them as the rows they are, after the ones in `rows`. The server packs a table's rows when the response holds two or more with the same columns, and never when the response names a row twice, since rows apply in order. A page of small rows is otherwise half column names.

**It reads a field left out as that field holding no news.** The response leaves out `snapshot` when false, `rows` when empty, `next` when null, and `space` when it equals the request's. `head`, `acked` and `rejected` are always there. The answer to a push that applied as sent is `{"head": 58, "acked": 12, "rejected": []}`.

## Revision 2

A client that sends `"rev": 2`, in its requests and in the query of its `/live` URL, says everything revision 1 says and three things more.

**It reads series.** A value of 256 characters or more that is a JSON array of number tuples, such as a day of `[second, heart rate]` samples, may be sent as an object in place of the string, in `rows`, in `packed` and in `patches`, in a response or a live message:

```json
{ "s": [[1765200000, 120, 120], [6000, 25, -650]], "e": [0, 2] }
```

`s` holds one array per tuple position: that position's first number, then each number's difference from the one before it. `e` gives the decimal places each position was scaled by to make its numbers integers, and is left out when no position was scaled. The object above stands for the text `[[1765200000,60],[1765200120,60.25],[1765200240,53.75]]`. The client rebuilds that text and stores it, so neither side's tables, nor an app's own code, know a series was sent: add each difference to the running total of its position, write the total with `e` decimal places and without trailing zeros or a bare point, and join the tuples with commas and no space.

The server sends a value this way only when the rebuilt text is the stored text character for character: every tuple has the same number of positions (at most 8), every number is written as `JSON.stringify` writes it (no space, no exponent, no leading or trailing zero, no `-0`) in at most 15 digits, and every scaled number is within ±2^52. Any other value is sent as its text. One response or message is read for series up to 8,000,000 characters of such values; past that the rest goes out as text, which bounds the CPU a large snapshot page costs. A client that is sent a series no server could have made (columns of different lengths, a number that is not an integer) fails that response, and pulls in place of that live message.

Samples at a steady interval become one number repeated, which compression on the wire all but removes.

**It reads packed rows by column.** An entry of `packed` carries `cols` in place of `rows`: one array per column, the ids first and then each of `columns` in order, every one as long as the entry has rows.

```json
{
  "table": "meals",
  "columns": ["food", "grams", "note"],
  "cols": [
    ["a", "b", "c", "d"],
    { "d": ["oats with milk and a banana", "eggs"], "i": [0, 0, 1, 0] },
    [100, 101, 102, 103],
    ["first", null, null, null]
  ]
}
```

A column may be an object instead of an array: `d` holds each distinct value once, in the order rows first hold it, and `i` holds one position in `d` per row. The server sends a column this way when every value in it is a string or null and the repeats come to more than 8 characters a row. Row `n` of the entry is the `n`th value of each column. A client that is sent columns of different lengths, another number of columns than `columns` names plus one, or a position `d` does not hold, fails that response. Live messages carry no `packed`.

**Its live messages leave out an empty `rows`.** A message with `from` and no `rows` holds none, as most do: a commit that only patched rows is `{"head": 58, "from": 57, "patches": [...]}`.

A client at revision 1 is sent series as text, packed rows by row and `rows` in every live message that has `from`, and a server older than revision 2 answers a revision 2 client as it answers revision 1. Requests carry text either way: a client does not know its server's revision before it is answered.

## Live updates

The server exposes a WebSocket at `/live` with the same authorization. Immediately upon accepting a connection, it sends `{"head": 57, "space": "6f1c..."}` so a reconnecting client already at that `(head, space)` with no pending writes, snapshot, or refresh can skip `POST /sync` (older servers that omit the greeting fall back to a pull after 1 s). After any commit that advanced `head`, it sends `{"head": 57}` to every connected client, the writer included. A client pulls when `head > cursor` (deferring nudges that arrive mid-sync until that sync settles), when `space` differs, or when `head < cursor`.

A client at revision 1 opens `/live?rev=1&client=<its id>`, and adds `&cursor=<cursor>&space=<space>` when its cursor is above 0 and it has nothing to push and no snapshot or refresh in progress. Its socket then carries the changes themselves:

- **After a commit**, each revision 1 socket is sent `{"head": 58, "from": 57, "rows": [...], "patches": [...]}`: every change between the two heads, as a reader that held every row at `from` needs it (a new row whole, a tombstone, or a patch of the changed columns). The socket whose `client` made the commit is sent nothing: the response to its request says the same. With a `view`, each reader is sent the changed rows whole, as its view shows them, and no patches. A message longer than `liveBytes` (default 128 KB, counted in UTF-8 bytes), and a commit some of whose writes the app's code rolled back, go out as `{"head": 58}`.
- **In the greeting**, when the query's `space` is the server's, `horizon <= cursor < head` and `head - cursor <= 128`, the server answers the delta from that cursor as `{"head": 58, "space": "6f1c...", "from": 42, "rows": [...], "patches": [...]}`, unless it is longer than `liveBytes`. Any other reader gets the plain greeting.

The client applies a message with `from` as a delta with `acked` 0, in one transaction, only when `from` equals its cursor, `head >= from`, it holds a space and the message names no other, and no snapshot or refresh is in progress. A patch for a row the client does not hold and has no pending entry for rolls that transaction back. A message it does not apply counts as `{"head": N}`, and it pulls. A message that arrives while a sync is in flight waits for that sync and is then applied in order, and a socket that opens while a sync is in flight starts no second request. A client keeps 32 such messages; past that, or when the sync fails, it drops them and pulls. Clients keep the socket alive with `ping`/`pong` (text `"ping"`/`"pong"` via edge auto-response in browsers, RFC 6455 protocol pings in Swift) and do not run a periodic HTTP poll while the socket is healthy, falling back to HTTP pulls only while the socket is disconnected.

## What the Bend model covers

`spec/sync.bend` models the server over opaque naturals: tables, ids, columns and values are `Nat`, `_changes` is the model's `changes`, `_clients` is `clients`, `_meta.horizon` is `horizon`. `apply` is one write; `applyBatch` sorts by seq and folds `apply`; `compact(s, h)` is compaction to horizon `h`; `pull(s, cursor)` answers `Snapshot{rows, head}` below the horizon (or at cursor 0) and `Delta{items, head}` above; `pullPage(s, after, n)` is one snapshot page. The client side is `applyPull` (no outbox skip) and `collect(client, local, outbox)`, the coalescing rule over `Entry{seq, table, id, op}`. `spec/vectors.json` is generated from the model's JavaScript build and replayed through the TypeScript core in `packages/core/spec.test.ts`, including compaction at a fixed write, an outbox through `collect` and one batch, and pages taken while writes land followed by a delta. The model's `applyPull` replaces the client's rows with a snapshot's. The clients reach the same rows by upserting and deleting what the snapshot lacked, which the vectors check. Refresh is outside the model, as views and space identity are: it is a snapshot of some tables followed by a delta the model already has. Revision 1 is outside it too, the snapshot by id included: the model's snapshot is every live row, and a client that keeps the rows whose ids it is sent ends with the same rows. It changes which of the model's rows a response or a socket carries to a reader that already holds the others, never the server state a write leaves or the rows a client ends with, which `packages/core/sync.test.ts` and the Swift tests check per rule. A page ended by `pageChars` is outside it as well: `pullPage(s, after, n)` ends a page on its row count alone, and a snapshot cut at other rows is the same rows over more pages, each starting after the last. Sources are outside it too: each source is the modelled client over its own rows. The model's `head` is the head as [The head](#the-head) derives it.
