import { describe, expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { bunSqlite } from "../bun-sqlite/src/index.ts";
import {
  createClient,
  createSpace,
  defineSchema,
  type Client,
  type Space,
  type SqlDriver,
  type SyncResponse,
} from "./src/index.ts";

const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  owner: text("owner").notNull(),
  title: text("title").notNull(),
});
const plain = defineSchema({ tables: { notes } });
const schema = defineSchema({ tables: { notes }, sources: { notes: "owner" } });

function server() {
  const space = createSpace(bunSqlite(":memory:"), schema);
  space.migrate();
  return space;
}

function sync(space: Space, client: Client, batch = client.collect()): SyncResponse {
  let response: SyncResponse;
  let more: boolean;
  do {
    response = space.sync(client.request(batch.writes));
    ({ more } = client.apply(response, batch.acked));
    batch = { writes: [], acked: 0 };
  } while (more);
  return response;
}

/** One device's database, with a client for each of two servers. */
function device() {
  const db = bunSqlite(":memory:");
  const ann = createClient(db, schema, "ann");
  const bob = createClient(db, schema, "bob");
  ann.migrate();
  bob.migrate();
  return { db, ann, bob };
}

const insert = (db: SqlDriver, id: string, owner: string, title = id) =>
  db.exec("INSERT INTO notes (id, owner, title) VALUES (?, ?, ?)", [id, owner, title]);
const titles = (db: SqlDriver) =>
  db
    .exec("SELECT id, owner, title FROM notes ORDER BY id")
    .map((row) => `${row.owner}/${row.title}`);
const stored = (space: Space) => space.dump().notes!.map((row) => String(row.id));

describe("sources", () => {
  test("a write goes to the server its row's source column names, and to no other", () => {
    const [annServer, bobServer] = [server(), server()];
    const { db, ann, bob } = device();
    insert(db, "a1", "ann");
    insert(db, "b1", "bob");

    sync(annServer, ann);
    expect(stored(annServer)).toEqual(["a1"]);
    expect(bob.pending()).toBe(1);

    sync(bobServer, bob);
    expect(stored(bobServer)).toEqual(["b1"]);
    expect(ann.pending() + bob.pending()).toBe(0);
  });

  test("a snapshot that ends deletes the rows its own server no longer has, and leaves another source's", () => {
    const [annServer, bobServer] = [server(), server()];
    const first = device();
    insert(first.db, "a1", "ann");
    insert(first.db, "a2", "ann");
    insert(first.db, "b1", "bob");
    sync(annServer, first.ann);
    sync(bobServer, first.bob);

    const other = device();
    sync(annServer, other.ann);
    sync(bobServer, other.bob);
    expect(titles(other.db)).toEqual(["ann/a1", "ann/a2", "bob/b1"]);

    // Ann's server comes back as another space without a2, so the device's next sync is a snapshot of it.
    const restored = server();
    restored.write([
      { table: "notes", id: "a1", op: "put", values: { owner: "ann", title: "a1" } },
    ]);
    sync(restored, other.ann);
    expect(titles(other.db)).toEqual(["ann/a1", "bob/b1"]);
  });

  test("a row that names another source is not stored, and an id another source holds is neither overwritten nor deleted", () => {
    const [annServer, bobServer] = [server(), server()];
    const { db, ann, bob } = device();
    bobServer.write([
      { table: "notes", id: "n1", op: "put", values: { owner: "bob", title: "real" } },
    ]);
    sync(bobServer, bob);

    annServer.write([
      { table: "notes", id: "x1", op: "put", values: { owner: "bob", title: "planted" } },
      { table: "notes", id: "n1", op: "put", values: { owner: "ann", title: "taken" } },
    ]);
    sync(annServer, ann);
    expect(titles(db)).toEqual(["bob/real"]);

    annServer.write([{ table: "notes", id: "n1", op: "delete" }]);
    sync(annServer, ann);
    expect(titles(db)).toEqual(["bob/real"]);
  });

  test("each source keeps its own cursor, so one server's head never skips another's rows", () => {
    const [annServer, bobServer] = [server(), server()];
    const { db, ann, bob } = device();
    for (const id of ["a1", "a2", "a3"]) insert(db, id, "ann");
    sync(annServer, ann);
    sync(bobServer, bob);
    expect([ann.cursor(), bob.cursor()]).toEqual([3, 0]);

    bobServer.write([
      { table: "notes", id: "b1", op: "put", values: { owner: "bob", title: "b1" } },
    ]);
    sync(bobServer, bob);
    expect(titles(db)).toContain("bob/b1");
  });

  test("forgetting a source drops its rows, its queued writes and its cursor, and leaves the others", () => {
    const [annServer, bobServer] = [server(), server()];
    const { db, ann, bob } = device();
    insert(db, "a1", "ann");
    insert(db, "b1", "bob");
    sync(annServer, ann);
    sync(bobServer, bob);
    insert(db, "b2", "bob");
    insert(db, "a2", "ann");

    expect(bob.forget()).toEqual(new Set(["notes"]));
    expect(titles(db)).toEqual(["ann/a1", "ann/a2"]);
    expect([ann.pending(), bob.pending(), bob.cursor()]).toEqual([1, 0, 0]);

    // The deletes were not captured, so nothing asks Bob's server to delete his rows.
    expect(stored(bobServer)).toEqual(["b1"]);
    sync(annServer, ann);
    expect(stored(annServer)).toEqual(["a1", "a2"]);
  });

  test("a schema that grows makes every source pull the grown table again", () => {
    const [annServer, bobServer] = [server(), server()];
    const { db, ann, bob } = device();
    insert(db, "a1", "ann");
    insert(db, "b1", "bob");
    sync(annServer, ann);
    sync(bobServer, bob);

    const grown = defineSchema({
      tables: {
        notes: sqliteTable("notes", {
          id: text("id").primaryKey(),
          owner: text("owner").notNull(),
          title: text("title").notNull(),
          body: text("body"),
        }),
      },
      sources: { notes: "owner" },
    });
    createClient(db, grown, "ann").migrate();
    expect(createClient(db, grown, "ann").refresh()).toEqual({
      tables: ["notes"],
      columns: { notes: { body: null } },
    });
    expect(createClient(db, grown, "bob").refresh()).toEqual({
      tables: ["notes"],
      columns: { notes: { body: null } },
    });
  });

  test("a patch or live delta from one source never modifies a row owned by another source", () => {
    const { db, ann, bob } = device();
    ann.apply({ head: 1, acked: 0, rejected: [], snapshot: true, space: "s-ann", rows: [{ table: "notes", id: "shared-id", deleted: 0, values: { owner: "ann", title: "ann-original" } }] }, 0);
    bob.apply({ head: 1, acked: 0, rejected: [], snapshot: true, space: "s-bob", rows: [{ table: "notes", id: "b1", deleted: 0, values: { owner: "bob", title: "bob-original" } }] }, 0);

    // Bob's server tries to patch Ann's colliding id via HTTP response or live delta.
    bob.apply(
      {
        head: 2,
        acked: 0,
        rejected: [],
        snapshot: false,
        space: "s-bob",
        rows: [],
        patches: [{ table: "notes", id: "shared-id", values: { title: "hijacked" } }],
      },
      0,
    );
    expect(titles(db)).toEqual(["bob/bob-original", "ann/ann-original"]);

    // In strict live mode, patching another source's id rolls back and returns null (never modifying Ann's row).
    expect(
      bob.live({
        head: 3,
        from: 2,
        space: "s-bob",
        patches: [{ table: "notes", id: "shared-id", values: { title: "live-hijack" } }],
      }),
    ).toBeNull();
    expect(titles(db)).toEqual(["bob/bob-original", "ann/ann-original"]);

    // Bob's own row patches cleanly over live.
    expect(
      bob.live({
        head: 3,
        from: 2,
        space: "s-bob",
        patches: [{ table: "notes", id: "b1", values: { title: "bob-live" } }],
      }),
    ).toEqual(new Set(["notes"]));
    expect(titles(db)).toEqual(["bob/bob-live", "ann/ann-original"]);
  });

  test("a database that synced one server keeps its queued writes when its schema gains sources", () => {
    const db = bunSqlite(":memory:");
    const before = createClient(db, plain);
    before.migrate();
    const old = createSpace(bunSqlite(":memory:"), plain);
    old.migrate();
    insert(db, "a1", "ann");
    sync(old, before);
    db.exec("UPDATE notes SET title = 'edited' WHERE id = 'a1'");
    insert(db, "b1", "bob");

    const ann = createClient(db, schema, "ann");
    ann.migrate();
    const bob = createClient(db, schema, "bob");
    bob.migrate();
    expect([ann.pending(), bob.pending(), ann.cursor()]).toEqual([1, 1, 0]);

    // The row the old server gave is still there, and the new server gets the edit queued before the change.
    const annServer = server();
    annServer.write([
      { table: "notes", id: "a1", op: "put", values: { owner: "ann", title: "a1" } },
    ]);
    sync(annServer, ann);
    expect(annServer.dump().notes).toEqual([{ id: "a1", owner: "ann", title: "edited" }]);

    // A write after the change is captured with its source by the new triggers alone, once.
    insert(db, "a2", "ann");
    expect(ann.collect().writes.map((write) => write.id)).toEqual(["a2"]);
  });

  test("a schema with sources refuses a client without one, and a schema without refuses one with", () => {
    const db = bunSqlite(":memory:");
    expect(() => createClient(db, schema)).toThrow("needs the source");
    expect(() => createClient(db, plain, "ann")).toThrow("needs a schema with sources");
  });
});

describe("view.forgets", () => {
  test("a tombstone the view forgets is not sent, and one it keeps is", () => {
    const space = createSpace<{ reader: string }>(bunSqlite(":memory:"), plain, {
      hooks: {
        view: ({ reader }) => ({
          sees: () => true,
          forgets: (_table, id) => id.startsWith(`${reader}:`),
        }),
      },
    });
    space.migrate();
    const values = { owner: "o", title: "t" };
    space.write(
      [
        { table: "notes", id: "ann:1", op: "put", values },
        { table: "notes", id: "bob:1", op: "put", values },
      ],
      { reader: "ann" },
    );
    const client = createClient(bunSqlite(":memory:"), plain);
    client.migrate();
    client.apply(space.sync(client.request([]), { reader: "ann" }), 0);
    space.write(
      [
        { table: "notes", id: "ann:1", op: "delete" },
        { table: "notes", id: "bob:1", op: "delete" },
      ],
      { reader: "ann" },
    );
    const delta = space.sync(client.request([]), { reader: "ann" });
    expect(delta.rows).toEqual([{ table: "notes", id: "ann:1", deleted: 1 }]);
  });
});
