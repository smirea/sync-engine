import { describe, expect, test } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { bunSqlite } from "../bun-sqlite/src/index.ts";
import { CLIENT_REV } from "./src/client.ts";
import {
  createClient,
  createSpace,
  defineSchema,
  fromLive,
  QuotaExceededError,
  seriesOf,
  type Client,
  type Commit,
  type LiveMessage,
  type PulledRow,
  type Row,
  type Schema,
  type ServerWriter,
  type Space,
  type SpaceHooks,
  type SpaceOptions,
  type SqlDriver,
  type SyncResponse,
  type Write,
} from "./src/index.ts";

const notesColumns = {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
  done: integer("done", { mode: "boolean" }).notNull().default(false),
  tags: text("tags", { mode: "json" }).notNull().default([]),
};
const notes = sqliteTable("notes", notesColumns);
const schema = defineSchema({
  tables: { notes },
  values: { notes: { tags: z.array(z.string()) } },
});

function syncPages(server: Space, client: Client, batch = client.collect()): SyncResponse {
  let response: SyncResponse;
  let more: boolean;
  do {
    response = server.sync(client.request(batch.writes));
    ({ more } = client.apply(response, batch.acked));
    batch = { writes: [], acked: 0 };
  } while (more);
  return response;
}

function setup(s: Schema = schema, options: SpaceOptions = {}) {
  const serverDb = bunSqlite(":memory:");
  const server = createSpace(serverDb, s, options);
  server.migrate();
  const peer = () => {
    const db = bunSqlite(":memory:");
    const client = createClient(db, s);
    client.migrate();
    return {
      db,
      client,
      sync: () => syncPages(server, client),
      pull: () => syncPages(server, client, { writes: [], acked: 0 }),
      rows: () => db.exec("SELECT * FROM notes ORDER BY id"),
    };
  };
  return { serverDb, server, a: peer(), b: peer() };
}
type Peer = ReturnType<typeof setup>["a"];

const insert = (peer: Peer, id: string, title: string) =>
  peer.db.exec("INSERT INTO notes (id, title) VALUES (?, ?)", [id, title]);
const update = (peer: Peer, id: string, column: string, value: string | number) =>
  peer.db.exec(`UPDATE notes SET ${column} = ? WHERE id = ?`, [value, id]);
const columns = (driver: SqlDriver) => driver.exec("PRAGMA table_info(notes)").map((c) => c.name);
const put = (seq: number, table: string, id: string, values: Record<string, string>): Write => ({
  seq,
  table,
  id,
  op: "put",
  values,
});
const row = (id: string, title: string, rest: Record<string, string | number> = {}) => ({
  id,
  title,
  body: "",
  done: 0,
  tags: "[]",
  ...rest,
});
/** A row's values as a revision 1 client is sent them: the id rides beside them, not in them. */
const sent = (title: string, rest: Record<string, string | number> = {}) => {
  const { id: _, ...values } = row("", title, rest);
  return values;
};

describe("two clients and one space", () => {
  test("converge after each syncs twice", () => {
    const { server, a, b } = setup();
    insert(a, "n1", "from a");
    insert(b, "n2", "from b");
    a.sync();
    b.sync();
    a.sync();
    const both = [row("n1", "from a"), row("n2", "from b")];
    expect(server.dump()).toEqual({ notes: both });
    expect(a.rows()).toEqual(both);
    expect(b.rows()).toEqual(both);
  });

  test("column-level last write wins", () => {
    const { server, a, b } = setup();
    insert(a, "n1", "original");
    a.sync();
    b.sync();
    update(a, "n1", "title", "A title");
    update(b, "n1", "body", "B body");
    a.sync();
    b.sync();
    a.sync();
    expect(a.rows()).toEqual([row("n1", "A title", { body: "B body" })]);
    expect(b.rows()).toEqual(a.rows());
    update(a, "n1", "title", "A again");
    update(b, "n1", "title", "B arrives later");
    a.sync();
    b.sync();
    a.sync();
    expect(server.dump().notes![0]!.title).toBe("B arrives later");
    expect(a.rows()[0]!.title).toBe("B arrives later");
  });

  test("delete beats a later patch", () => {
    const { server, a, b } = setup();
    insert(a, "n1", "doomed");
    a.sync();
    b.sync();
    a.db.exec("DELETE FROM notes WHERE id = 'n1'");
    update(b, "n1", "title", "edited offline");
    a.sync();
    const response = b.sync();
    expect(response.rows).toEqual([{ table: "notes", id: "n1", deleted: 1 }]);
    expect(server.dump()).toEqual({ notes: [] });
    expect(b.rows()).toEqual([]);
    expect(server.head()).toBe(2);
  });

  test("a replayed batch applies once", () => {
    const { server, a } = setup();
    insert(a, "n1", "once");
    const { writes } = a.client.collect();
    const request = { protocol: 1 as const, client: a.client.clientId(), cursor: 0, writes };
    const first = server.sync(request);
    const second = server.sync(request);
    expect(first).toEqual({
      head: 1,
      acked: 1,
      rejected: [],
      snapshot: true,
      rows: [{ table: "notes", id: "n1", deleted: 0, values: row("n1", "once") }],
    });
    expect(second).toEqual(first);
    expect(server.head()).toBe(1);
  });

  test("a rejected write is dropped and the server row comes back", () => {
    const { a } = setup();
    insert(a, "n1", "tagged");
    a.sync();
    update(a, "n1", "tags", "[1]");
    const response = a.sync();
    expect(response.rejected).toEqual([
      { seq: 2, table: "notes", id: "n1", reason: expect.any(String) },
    ]);
    expect(response.rows).toEqual([{ table: "notes", id: "n1", deleted: 0, values: sent("tagged") }]);
    expect(a.rows()).toEqual([row("n1", "tagged")]);
    expect(a.client.pending()).toBe(0);
  });

  test("an id validator runs against the write id", () => {
    const items = sqliteTable("items", {
      id: text("id").primaryKey(),
      name: text("name").notNull(),
    });
    const { server } = setup(
      defineSchema({
        tables: { items },
        values: { items: { id: z.string().startsWith("custom-", "needs a custom- prefix") } },
      }),
    );
    const sync = (seq: number, id: string) =>
      server.sync({
        protocol: 1,
        client: "c",
        cursor: 0,
        writes: [put(seq, "items", id, { name: "x" })],
      });
    expect(sync(1, "x1").rejected).toEqual([
      { seq: 1, table: "items", id: "x1", reason: "id: needs a custom- prefix" },
    ]);
    expect(sync(2, "custom-x1").rejected).toEqual([]);
    expect(server.dump()).toEqual({ items: [{ id: "custom-x1", name: "x" }] });
  });

  test("cursor 0 gets a snapshot and the triggers stay quiet while applying", () => {
    const { a, b } = setup();
    insert(a, "n1", "one");
    insert(a, "n2", "two");
    a.sync();
    a.db.exec("DELETE FROM notes WHERE id = 'n2'");
    a.sync();
    const response = b.sync();
    expect(response.snapshot).toBe(true);
    expect(response.rows).toEqual([{ table: "notes", id: "n1", deleted: 0, values: sent("one") }]);
    expect(b.rows()).toEqual([row("n1", "one")]);
    expect(b.client.pending()).toBe(0);
    expect(b.client.cursor()).toBe(3);
  });

  test("a pending column edit survives a pull that lands the row's other columns, and the next sync pushes it", () => {
    const { server, a, b } = setup();
    insert(a, "n1", "shared");
    a.sync();
    b.sync();
    update(b, "n1", "title", "remote title");
    b.sync();
    update(a, "n1", "body", "local body");
    a.pull();
    expect(a.rows()).toEqual([row("n1", "remote title", { body: "local body" })]);
    expect(a.client.pending()).toBe(1);
    a.sync();
    expect(server.dump()).toEqual({ notes: [row("n1", "remote title", { body: "local body" })] });
    expect(a.rows()).toEqual(server.dump().notes!);
  });

  test("a row an older build skipped under a waiting edit comes back with the first push, which says no revision", () => {
    const { server, a, b } = setup();
    insert(a, "n1", "shared");
    a.sync();
    b.sync();
    update(b, "n1", "body", "remote body");
    b.sync();
    // What that build left: the edit waiting, the cursor past the row it skipped, and no word of a revision.
    update(a, "n1", "title", "local title");
    a.db.exec("UPDATE _meta SET value = ? WHERE key = 'cursor'", [server.head()]);
    a.db.exec("DELETE FROM _meta WHERE key = 'rev'");
    a.client.migrate();
    expect(a.client.request([]).rev).toBeUndefined();
    a.sync();
    expect(a.rows()).toEqual([row("n1", "local title", { body: "remote body" })]);
    expect(a.rows()).toEqual(server.dump().notes!);
    expect(a.client.request([]).rev).toBe(CLIENT_REV);
  });

  test("an additive migration adds a column on both sides", () => {
    const v1 = setup();
    insert(v1.a, "n1", "old");
    v1.a.sync();
    const v2 = defineSchema({
      tables: {
        notes: sqliteTable("notes", {
          id: text("id").primaryKey(),
          title: text("title").notNull(),
          body: text("body").notNull().default(""),
          done: integer("done", { mode: "boolean" }).notNull().default(false),
          tags: text("tags", { mode: "json" }).notNull().default([]),
          priority: integer("priority").notNull().default(0),
        }),
      },
    });
    const server = createSpace(v1.serverDb, v2);
    server.migrate();
    const client = createClient(v1.a.db, v2);
    client.migrate();
    expect(columns(v1.serverDb)).toEqual(["id", "title", "body", "done", "tags", "priority"]);
    expect(columns(v1.a.db)).toEqual(columns(v1.serverDb));
    expect(v1.a.rows()).toEqual([row("n1", "old", { priority: 0 })]);
    update(v1.a, "n1", "priority", 5);
    const { writes, acked } = client.collect();
    expect(writes).toEqual([
      { seq: 2, table: "notes", id: "n1", op: "patch", values: { priority: 5 } },
    ]);
    client.apply(
      server.sync({ protocol: 1, client: client.clientId(), cursor: client.cursor(), writes }),
      acked,
    );
    expect(server.dump()).toEqual({ notes: [row("n1", "old", { priority: 5 })] });
    const required = defineSchema({
      tables: {
        notes: sqliteTable("notes", {
          id: text("id").primaryKey(),
          owner: text("owner").notNull(),
        }),
      },
    });
    expect(() => createSpace(v1.serverDb, required).migrate()).toThrow();
  });

  test("a client that gains a column or a table re-pulls the values other devices set before it upgraded", () => {
    const v1 = setup();
    insert(v1.a, "n1", "old");
    v1.a.sync();
    v1.b.pull();
    const labels = sqliteTable("labels", {
      id: text("id").primaryKey(),
      name: text("name").notNull(),
    });
    const v2 = defineSchema({
      tables: {
        notes: sqliteTable("notes", {
          id: text("id").primaryKey(),
          title: text("title").notNull(),
          body: text("body").notNull().default(""),
          done: integer("done", { mode: "boolean" }).notNull().default(false),
          tags: text("tags", { mode: "json" }).notNull().default([]),
          priority: integer("priority").notNull().default(0),
        }),
        labels,
      },
    });
    const server = createSpace(v1.serverDb, v2);
    server.migrate();
    const a = createClient(v1.a.db, v2);
    a.migrate();
    update(v1.a, "n1", "priority", 5);
    v1.a.db.exec("INSERT INTO labels (id, name) VALUES ('l1', 'home')");
    syncPages(server, a);
    syncPages(server, v1.b.client);
    expect(v1.b.client.cursor()).toBe(a.cursor());
    insert(v1.b, "n2", "pending");
    const b = createClient(v1.b.db, v2);
    b.migrate();
    syncPages(server, b);
    expect(v1.b.rows()).toEqual([
      row("n1", "old", { priority: 5 }),
      row("n2", "pending", { priority: 0 }),
    ]);
    expect(v1.b.db.exec("SELECT id, name FROM labels")).toEqual([{ id: "l1", name: "home" }]);
    expect(server.dump().notes).toEqual([
      row("n1", "old", { priority: 5 }),
      row("n2", "pending", { priority: 0 }),
    ]);
    const head = b.cursor();
    b.migrate();
    expect(b.cursor()).toBe(head);
  });
});

describe("protocol amendments", () => {
  test("a put over an existing row is an upsert, so a cascading child survives", () => {
    const parents = sqliteTable("parents", {
      id: text("id").primaryKey(),
      name: text("name").notNull(),
    });
    const children = sqliteTable("children", {
      id: text("id").primaryKey(),
      parent_id: text("parent_id").notNull(),
    });
    const s = defineSchema({ tables: { parents, children } });
    const fkDdl = [
      "PRAGMA foreign_keys = ON",
      "CREATE TABLE parents (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
      "CREATE TABLE children (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parents(id) ON DELETE CASCADE)",
    ];
    const serverDb = bunSqlite(":memory:");
    for (const sql of fkDdl) serverDb.exec(sql);
    const server = createSpace(serverDb, s);
    server.migrate();
    server.sync({
      protocol: 1,
      client: "w",
      cursor: 0,
      writes: [
        put(1, "parents", "p", { name: "v1" }),
        put(2, "children", "c", { parent_id: "p" }),
        put(3, "parents", "p", { name: "v2" }),
      ],
    });
    expect(server.dump()).toEqual({
      parents: [{ id: "p", name: "v2" }],
      children: [{ id: "c", parent_id: "p" }],
    });

    const clientDb = bunSqlite(":memory:");
    for (const sql of fkDdl) clientDb.exec(sql);
    const client = createClient(clientDb, s);
    client.migrate();
    client.apply(server.sync({ protocol: 1, client: "r", cursor: 0, writes: [] }), 0);
    client.apply(server.sync({ protocol: 1, client: "r", cursor: 0, writes: [] }), 0);
    expect(clientDb.exec("SELECT * FROM children")).toEqual([{ id: "c", parent_id: "p" }]);
  });

  test("a put or patch whose local row is gone is dropped, not turned into a delete", () => {
    const { server, a } = setup();
    insert(a, "n1", "ghost");
    a.db.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 1)");
    a.db.exec("DELETE FROM notes WHERE id = 'n1'");
    a.db.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 0)");
    expect(a.client.collect()).toEqual({ writes: [], acked: 1 });
    a.sync();
    expect(a.client.pending()).toBe(0);
    expect(server.dump()).toEqual({ notes: [] });
    expect(server.head()).toBe(0);
  });

  test("a snapshot keeps the locally pending row and the next sync pushes it", () => {
    const { server, a, b } = setup();
    insert(a, "n1", "on server");
    a.sync();
    insert(b, "n9", "offline on b");
    const response = b.pull();
    expect(response.snapshot).toBe(true);
    expect(b.rows()).toEqual([row("n1", "on server"), row("n9", "offline on b")]);
    expect(b.client.pending()).toBe(1);
    b.sync();
    expect(server.dump()).toEqual({ notes: [row("n1", "on server"), row("n9", "offline on b")] });
  });

  test("a rejected write returns the server row below the cursor, and acked is the stored max", () => {
    const { server, a } = setup();
    insert(a, "n1", "kept");
    a.sync();
    const cursor = a.client.cursor();
    const response = server.sync({
      protocol: 1,
      client: a.client.clientId(),
      cursor,
      writes: [{ seq: 2, table: "notes", id: "n1", op: "patch", values: { title: 42 } }],
    });
    expect(response).toEqual({
      head: 1,
      acked: 2,
      rejected: [{ seq: 2, table: "notes", id: "n1", reason: expect.any(String) }],
      snapshot: false,
      rows: [{ table: "notes", id: "n1", deleted: 0, values: row("n1", "kept") }],
    });
    const high = server.sync({
      protocol: 1,
      client: "x",
      cursor: 1,
      writes: [{ seq: 5, table: "notes", id: "n2", op: "delete" }],
    });
    const low = server.sync({
      protocol: 1,
      client: "x",
      cursor: 2,
      writes: [{ seq: 2, table: "notes", id: "n3", op: "delete" }],
    });
    expect([high.acked, high.head, low.acked, low.head]).toEqual([5, 2, 5, 2]);
  });

  test("interleaved edits give a batch out of seq order and every write still applies", () => {
    const { server, a, b } = setup();
    insert(a, "n1", "A");
    insert(a, "n2", "B");
    update(a, "n1", "title", "A2");
    expect(a.client.collect().writes.map((w) => w.seq)).toEqual([3, 2]);
    const response = a.sync();
    expect(response.acked).toBe(3);
    expect(server.dump().notes).toEqual([row("n1", "A2"), row("n2", "B")]);
    expect(a.client.pending()).toBe(0);
    b.sync();
    expect(b.rows()).toEqual([row("n1", "A2"), row("n2", "B")]);
  });

  test("a rejected insert the server never stored comes back as a tombstone", () => {
    const { a } = setup();
    insert(a, "n1", "first");
    a.sync();
    a.db.exec("INSERT INTO notes (id, title, tags) VALUES ('n2', 'bad', '[1]')");
    const response = a.sync();
    expect(response.rejected.map((r) => r.id)).toEqual(["n2"]);
    expect(response.rows).toEqual([{ table: "notes", id: "n2", deleted: 1 }]);
    expect(a.rows()).toEqual([row("n1", "first")]);
  });

  test("an explicit null from the server stays null, the default fills only an absent column", () => {
    const drafts = sqliteTable("drafts", {
      id: text("id").primaryKey(),
      body: text("body").default("fallback"),
    });
    const { a, b } = setup(defineSchema({ tables: { drafts } }));
    a.db.exec("INSERT INTO drafts (id, body) VALUES ('d1', NULL)");
    a.sync();
    b.pull();
    expect(b.db.exec("SELECT * FROM drafts")).toEqual([{ id: "d1", body: null }]);
  });

  test("the echo of a pushed write touches no table, a changed or deleted row does", () => {
    const { server, a, b } = setup();
    const sync = (peer: Peer) => {
      const batch = peer.client.collect();
      const response = server.sync({
        protocol: 2,
        client: peer.client.clientId(),
        cursor: peer.client.cursor(),
        writes: batch.writes,
      });
      return {
        rows: response.rows.map((r) => r.id),
        touched: [...peer.client.apply(response, batch.acked).tables],
      };
    };
    insert(b, "n1", "from b");
    b.sync();
    a.pull();
    insert(a, "n2", "from a");
    expect(sync(a)).toEqual({ rows: ["n2"], touched: [] });
    b.pull();
    update(b, "n2", "title", "b edit");
    b.sync();
    expect(sync(a)).toEqual({ rows: ["n2"], touched: ["notes"] });
    a.db.exec("DELETE FROM notes WHERE id = 'n2'");
    expect(sync(a)).toEqual({ rows: ["n2"], touched: [] });
    b.db.exec("DELETE FROM notes WHERE id = 'n1'");
    b.sync();
    expect(sync(a)).toEqual({ rows: ["n1"], touched: ["notes"] });
    expect(a.rows()).toEqual([]);
  });

  test("a copied database mints a new client id and re-sends its outbox", () => {
    const { server, a, b } = setup();
    for (let i = 1; i <= 5; i++) insert(a, `n${i}`, `note ${i}`);
    a.sync();
    b.db.exec("UPDATE _meta SET value = ? WHERE key = 'client'", [a.client.clientId()]);
    insert(b, "n6", "six");
    insert(b, "n7", "seven");
    expect(b.client.collect().acked).toBe(2);
    const skipped = b.sync();
    expect(skipped.acked).toBe(5);
    expect(b.client.clientId()).not.toBe(a.client.clientId());
    expect(b.client.pending()).toBe(2);
    expect(b.client.cursor()).toBe(0);
    expect(b.rows()).toEqual([row("n6", "six"), row("n7", "seven")]);
    b.sync();
    expect(b.client.pending()).toBe(0);
    expect(server.dump().notes!.map((r) => r.id)).toEqual([
      "n1",
      "n2",
      "n3",
      "n4",
      "n5",
      "n6",
      "n7",
    ]);
    expect(b.rows()).toHaveLength(7);
  });
});

describe("protocol 2", () => {
  const ids = (response: SyncResponse) => response.rows.map((r) => r.id);

  test("a cursor behind the compaction horizon is sent the rows changed since it and only the ids of the rest, and one at the horizon a delta", () => {
    let clock = 1000;
    const { server, a, b } = setup(schema, { now: () => clock, retention: 100, compactEvery: 10 });
    insert(a, "n1", "one");
    insert(a, "n2", "two");
    a.sync();
    b.sync();
    a.db.exec("DELETE FROM notes WHERE id = 'n1'");
    a.sync();
    clock = 1200;
    insert(a, "n3", "three");
    a.sync();
    expect(server.compact()).toBe(3);

    expect(b.client.cursor()).toBe(2);
    const response = b.sync();
    expect(response).toEqual({
      space: server.space(),
      head: 4,
      acked: 0,
      rejected: [],
      snapshot: true,
      rows: [{ table: "notes", id: "n3", deleted: 0, values: sent("three") }],
      held: [{ table: "notes", ids: ["n2"] }],
      next: null,
    });
    expect(b.rows()).toEqual([row("n2", "two"), row("n3", "three")]);
    expect(b.client.cursor()).toBe(4);

    const atHorizon = server.sync({ protocol: 2, client: "x", cursor: 3, writes: [] });
    expect({ snapshot: atHorizon.snapshot, ids: ids(atHorizon) }).toEqual({
      snapshot: false,
      ids: ["n3"],
    });
  });

  /** Six notes both devices hold, then a delete b misses whose tombstone compaction drops: b is below the horizon. */
  function behind(options: SpaceOptions = {}) {
    let clock = 1000;
    const peers = setup(schema, { now: () => clock, retention: 100, compactEvery: 10, ...options });
    const { server, a, b } = peers;
    for (let i = 1; i <= 6; i++) insert(a, `n${i}`, `note ${i}`);
    a.sync();
    b.sync();
    a.db.exec("DELETE FROM notes WHERE id = 'n2'");
    a.sync();
    clock = 1200;
    update(a, "n4", "title", "edited");
    a.sync();
    expect(server.compact()).toBe(7);
    return { ...peers, tick: () => (clock += 200) };
  }
  const page = (server: Space, peer: Peer) => {
    const response = server.sync(peer.client.request([]));
    peer.client.apply(response, 0);
    return response;
  };

  test("a reader below the horizon keeps the rows it is sent the ids of over pages, with a pending edit and a write between pages", () => {
    const { server, a, b } = behind({ pageSize: 2 });
    update(b, "n1", "body", "mine");
    const first = page(server, b);
    expect(first.held).toEqual([{ table: "notes", ids: ["n1", "n3"] }]);
    expect(first.rows).toEqual([]);
    update(a, "n1", "title", "late");
    a.db.exec("DELETE FROM notes WHERE id = 'n6'");
    a.sync();
    const second = page(server, b);
    expect(second.held).toEqual([{ table: "notes", ids: ["n5"] }]);
    expect(ids(second)).toEqual(["n4"]);
    b.sync();
    b.sync();
    expect(b.rows()).toEqual(server.dump().notes!);
    expect(b.rows().map((note) => note.id)).toEqual(["n1", "n3", "n4", "n5"]);
    expect(b.rows()[0]).toMatchObject({ title: "late", body: "mine" });
  });

  test("a horizon the app moved by hand sends every reader below it the rows whole, also after compaction moves it on", () => {
    const { server, serverDb, a, b, tick } = behind();
    serverDb.exec("UPDATE _meta SET value = 100 WHERE key IN ('head', 'horizon')");
    const forced = server.sync(b.client.request([]));
    expect(forced.held).toBeUndefined();
    expect(ids(forced)).toEqual(["n1", "n3", "n4", "n5", "n6"]);
    const c = setup(schema).a;
    c.client.apply(server.sync(c.client.request([])), 0);
    expect(c.client.cursor()).toBe(100);
    a.sync();
    a.db.exec("DELETE FROM notes WHERE id = 'n6'");
    a.sync();
    tick();
    expect(server.compact()).toBe(101);
    expect(server.sync(b.client.request([])).held).toBeUndefined();
    expect(server.sync(c.client.request([])).held).toEqual([
      { table: "notes", ids: ["n1", "n3", "n4", "n5"] },
    ]);
  });

  test("a reader below the horizon of a space with a view is sent the rows whole, since a view can show it a row that did not change", () => {
    const { server, b } = behind({ hooks: { view: () => ({ sees: () => true }) } });
    const response = server.sync(b.client.request([]));
    expect(response.held).toBeUndefined();
    expect(ids(response)).toEqual(["n1", "n3", "n4", "n5", "n6"]);
  });

  test("a client that lacks a row it was sent only the id of takes the snapshot again from cursor 0", () => {
    const { server, b } = behind();
    b.db.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 1)");
    b.db.exec("DELETE FROM notes WHERE id = 'n5'");
    b.db.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 0)");
    const { more } = b.client.apply(server.sync(b.client.request([])), 0);
    expect(more).toBe(true);
    expect(b.client.request([]).cursor).toBe(0);
    b.sync();
    expect(b.rows()).toEqual(server.dump().notes!);
  });

  test("a snapshot that brings every row is paged at cursor 0, so none of its pages leaves a row out", () => {
    const { server, b } = behind({ pageSize: 2 });
    const other = setup(schema, { pageSize: 2 });
    for (let i = 1; i <= 5; i++) insert(other.a, `n${i}`, "another space's");
    other.a.sync();
    expect(b.client.request([]).cursor).toBe(6);
    const first = other.server.sync(b.client.request([]));
    b.client.apply(first, 0);
    expect(first.held).toBeUndefined();
    expect(b.client.request([]).cursor).toBe(0);
    syncPages(other.server, b.client, { writes: [], acked: 0 });
    expect(b.rows()).toEqual(other.server.dump().notes!);
    expect(server.head()).toBe(8);
  });

  test("a pageSize-2 snapshot over 7 rows converges, with a write between pages and a crash between pages", () => {
    const { server, a, b } = setup(schema, { pageSize: 2 });
    for (let i = 1; i <= 7; i++) insert(a, `n${i}`, `note ${i}`);
    a.sync();
    expect(a.rows()).toHaveLength(7);

    const request = (after?: { table: string; id: string }) =>
      server.sync({
        protocol: 2,
        client: b.client.clientId(),
        cursor: 0,
        writes: [],
        ...(after ? { after } : {}),
      });
    const page1 = request();
    expect(page1).toEqual({
      space: server.space(),
      head: 7,
      acked: 0,
      rejected: [],
      snapshot: true,
      rows: [
        { table: "notes", id: "n1", deleted: 0, values: row("n1", "note 1") },
        { table: "notes", id: "n2", deleted: 0, values: row("n2", "note 2") },
      ],
      next: { table: "notes", id: "n2" },
    });
    b.client.apply(page1, 0);
    expect(b.client.snapshot()).toEqual({ after: { table: "notes", id: "n2" }, head: 7 });
    expect(b.client.cursor()).toBe(0);

    update(a, "n1", "title", "changed between pages");
    a.sync();
    const page2 = request({ table: "notes", id: "n2" });
    expect({ head: page2.head, ids: ids(page2), next: page2.next }).toEqual({
      head: 8,
      ids: ["n3", "n4"],
      next: { table: "notes", id: "n4" },
    });
    b.client.apply(page2, 0);

    const resumed = createClient(b.db, schema);
    resumed.migrate();
    expect(resumed.snapshot()).toEqual({ after: { table: "notes", id: "n4" }, head: 7 });
    const last = syncPages(server, resumed, { writes: [], acked: 0 });
    expect({ ids: ids(last), next: last.next }).toEqual({ ids: ["n7"], next: null });
    expect(resumed.snapshot()).toBeNull();
    expect(resumed.cursor()).toBe(7);
    expect(b.rows().map((r) => [r.id, r.title])).toEqual([
      ["n1", "note 1"],
      ["n2", "note 2"],
      ["n3", "note 3"],
      ["n4", "note 4"],
      ["n5", "note 5"],
      ["n6", "note 6"],
      ["n7", "note 7"],
    ]);

    const delta = b.pull();
    expect({ snapshot: delta.snapshot, ids: ids(delta), head: delta.head }).toEqual({
      snapshot: false,
      ids: ["n1"],
      head: 8,
    });
    expect(b.rows()).toEqual(server.dump().notes!);
    expect(b.client.cursor()).toBe(8);
  });

  test("a pending local row survives a paged snapshot that would overwrite it", () => {
    const { server, a, b } = setup(schema, { pageSize: 2 });
    for (let i = 1; i <= 3; i++) insert(a, `n${i}`, `note ${i}`);
    a.sync();
    insert(b, "n2", "offline on b");
    b.pull();
    expect(b.rows().map((r) => [r.id, r.title])).toEqual([
      ["n1", "note 1"],
      ["n2", "offline on b"],
      ["n3", "note 3"],
    ]);
    b.sync();
    expect(server.dump().notes!.map((r) => r.title)).toEqual(["note 1", "offline on b", "note 3"]);
  });

  test("a protocol 1 request gets an unpaged snapshot and no next", () => {
    const { server, a } = setup(schema, { pageSize: 2 });
    for (let i = 1; i <= 3; i++) insert(a, `n${i}`, `note ${i}`);
    a.sync();
    const response = server.sync({ protocol: 1, client: "v1", cursor: 0, writes: [] });
    expect(response).toEqual({
      head: 3,
      acked: 0,
      rejected: [],
      snapshot: true,
      rows: [
        { table: "notes", id: "n1", deleted: 0, values: row("n1", "note 1") },
        { table: "notes", id: "n2", deleted: 0, values: row("n2", "note 2") },
        { table: "notes", id: "n3", deleted: 0, values: row("n3", "note 3") },
      ],
    });
    expect("next" in response).toBe(false);
  });

  test("a page crosses a table boundary in schema order", () => {
    const items = sqliteTable("items", {
      id: text("id").primaryKey(),
      name: text("name").notNull(),
    });
    const s = defineSchema({ tables: { notes, items } });
    const { server } = setup(s, { pageSize: 2 });
    server.sync({
      protocol: 1,
      client: "w",
      cursor: 0,
      writes: [
        put(1, "items", "i1", { name: "first item" }),
        put(2, "notes", "n1", { title: "first note" }),
        put(3, "items", "i2", { name: "second item" }),
      ],
    });
    const page1 = server.sync({ protocol: 2, client: "r", cursor: 0, writes: [] });
    expect({ keys: page1.rows.map((r) => `${r.table}/${r.id}`), next: page1.next }).toEqual({
      keys: ["notes/n1", "items/i1"],
      next: { table: "items", id: "i1" },
    });
    const page2 = server.sync({
      protocol: 2,
      client: "r",
      cursor: 0,
      writes: [],
      after: page1.next!,
    });
    expect({ keys: page2.rows.map((r) => `${r.table}/${r.id}`), next: page2.next }).toEqual({
      keys: ["items/i2"],
      next: null,
    });
  });

  test("a page ends once the values it holds pass pageChars, after a row or at the end of a table, and the pages hold every row once", () => {
    const items = sqliteTable("items", {
      id: text("id").primaryKey(),
      name: text("name").notNull(),
    });
    const s = defineSchema({ tables: { notes, items } });
    const writes = [
      ...Array.from({ length: 40 }, (_, n) =>
        put(n + 1, "notes", `n${String(n).padStart(2, "0")}`, { title: "x".repeat(400) }),
      ),
      put(41, "items", "i1", { name: "an item" }),
    ];
    const pagesOf = (options: SpaceOptions) => {
      const { server } = setup(s, options);
      server.sync({ protocol: 1, client: "w", cursor: 0, writes });
      const pages: SyncResponse[] = [];
      for (let after: SyncResponse["next"] | undefined; after !== null && pages.length < 10; after = pages.at(-1)!.next) {
        pages.push(server.sync({ protocol: 2, client: "r", cursor: 0, writes: [], ...(after ? { after } : {}) }));
      }
      return pages;
    };
    const small = pagesOf({ pageChars: 1000 });
    expect(small.map((page) => page.rows.length)).toEqual([16, 16, 8, 1]);
    expect(small.map((page) => page.next)).toEqual([
      { table: "notes", id: "n15" },
      { table: "notes", id: "n31" },
      { table: "notes", id: "n39" },
      null,
    ]);
    expect(new Set(small.flatMap((page) => page.rows.map((r) => `${r.table}/${r.id}`))).size).toBe(41);
    expect(pagesOf({}).map((page) => page.rows.length)).toEqual([41]);
  });
});

/** Applies one response at a time, so a test can look between pages. */
function step(server: Space, client: Client, batch = { writes: [] as Write[], acked: 0 }) {
  const request = client.request(batch.writes);
  const response = server.sync(request);
  const applied = client.apply(response, batch.acked);
  return { request, response, touched: [...applied.tables], more: applied.more };
}

describe("a snapshot keeps what it does not change", () => {
  /** `b` holds n1 to n5 at a cursor compaction has passed, so its next pull is a snapshot in pages of two. */
  function behindTheHorizon(drop: (a: Peer) => void) {
    let clock = 1000;
    const peers = setup(schema, {
      pageSize: 2,
      now: () => clock,
      retention: 100,
      compactEvery: 10,
    });
    const { server, a, b } = peers;
    for (let i = 1; i <= 5; i++) insert(a, `n${i}`, `note ${i}`);
    a.sync();
    b.pull();
    drop(a);
    a.sync();
    clock = 1200;
    server.compact();
    return peers;
  }
  const noteIds = (peer: Peer) => peer.rows().map((r) => r.id);

  test("a snapshot of rows the client already holds changes no table, on any page", () => {
    const { server, b } = behindTheHorizon((a) => {
      insert(a, "n9", "never reached b");
      a.db.exec("DELETE FROM notes WHERE id = 'n9'");
    });
    const before = b.rows();
    const pages = [step(server, b.client), step(server, b.client), step(server, b.client)];
    expect(pages.map((page) => [page.response.snapshot, page.touched, page.more])).toEqual([
      [true, [], true],
      [true, [], true],
      [true, [], false],
    ]);
    expect(b.rows()).toEqual(before);
    expect(b.client.cursor()).toBe(server.head());
  });

  test("rows the server dropped go only when the last page lands, and a row with a pending write stays", () => {
    const { server, b } = behindTheHorizon((a) =>
      a.db.exec("DELETE FROM notes WHERE id IN ('n1', 'n4')"),
    );
    insert(b, "n0", "offline on b");
    update(b, "n4", "title", "edited offline on b");

    expect(step(server, b.client).touched).toEqual([]);
    expect(noteIds(b)).toEqual(["n0", "n1", "n2", "n3", "n4", "n5"]);
    const last = step(server, b.client);
    expect({ more: last.more, touched: last.touched }).toEqual({ more: false, touched: ["notes"] });
    expect(noteIds(b)).toEqual(["n0", "n2", "n3", "n4", "n5"]);

    b.sync();
    expect(noteIds(b)).toEqual(["n0", "n2", "n3", "n5"]);
    expect(b.rows()).toEqual(server.dump().notes!);
  });

  test("a row pushed while a snapshot is paging stays when its last page lands", () => {
    const { server, a, b } = setup(schema, { pageSize: 2 });
    for (let i = 3; i <= 6; i++) insert(a, `n${i}`, `note ${i}`);
    a.sync();
    expect(step(server, b.client).request).toMatchObject({ cursor: 0 });
    expect(b.client.snapshot()?.after).toEqual({ table: "notes", id: "n4" });

    insert(b, "n1", "sorts before the pages already taken");
    syncPages(server, b.client);
    expect(noteIds(b)).toEqual(["n1", "n3", "n4", "n5", "n6"]);
    expect(server.dump().notes!.map((r) => r.id)).toEqual(["n1", "n3", "n4", "n5", "n6"]);
  });

  test("a put that landed in a lost response and was deleted by another device goes with the snapshot", () => {
    const { server, a, b } = setup();
    insert(b, "n1", "lands, but b never hears");
    const batch = b.client.collect();
    server.sync(b.client.request(batch.writes));
    a.pull();
    a.db.exec("DELETE FROM notes WHERE id = 'n1'");
    a.sync();

    // A server from before replays were answered with a row acks the retry and says nothing about n1.
    const retry = { ...server.sync(b.client.request(batch.writes)), rows: [] };
    expect({ snapshot: retry.snapshot, acked: retry.acked }).toEqual({ snapshot: true, acked: 1 });
    b.client.apply(retry, batch.acked);
    expect(b.rows()).toEqual([]);
    expect(b.client.pending()).toBe(0);
  });

  test("an edit of a row the server dropped is undone even when the response that said so was lost", () => {
    const { server, b } = behindTheHorizon((a) => a.db.exec("DELETE FROM notes WHERE id = 'n4'"));
    update(b, "n4", "title", "edited while the snapshot still showed it");
    b.pull();
    expect(noteIds(b)).toEqual(["n1", "n2", "n3", "n4", "n5"]);

    const lost = server.sync(b.client.request(b.client.collect().writes));
    expect(lost.rows).toEqual([{ table: "notes", id: "n4", deleted: 1 }]);
    const retry = b.sync();
    expect({ acked: retry.acked, rows: retry.rows }).toEqual({
      acked: lost.acked,
      rows: lost.rows,
    });
    expect(b.rows()).toEqual(server.dump().notes!);
  });

  test("pages another engine version applied are not trusted: the snapshot starts over", () => {
    const { server, a, b } = setup(schema, { pageSize: 2 });
    for (let i = 1; i <= 5; i++) insert(a, `n${i}`, `note ${i}`);
    a.sync();
    step(server, b.client);
    // What a build from before `_seen` leaves after it applied the next page: `after` moved, `_seen` did not.
    b.db.exec(`UPDATE _meta SET value = '{"table":"notes","id":"n4"}' WHERE key = 'after'`);

    const updated = createClient(b.db, schema);
    updated.migrate();
    expect(updated.request([])).toMatchObject({ cursor: 0 });
    expect(updated.snapshot()).toBeNull();
    syncPages(server, updated);
    expect(noteIds(b)).toEqual(["n1", "n2", "n3", "n4", "n5"]);
  });

  test("pages a build from before revisions applied are taken again from cursor 0, since that build kept its cursor through the snapshot", () => {
    const { server, a, b } = setup(schema, { pageSize: 2 });
    for (let i = 1; i <= 5; i++) insert(a, `n${i}`, `note ${i}`);
    a.sync();
    step(server, b.client);
    // What that build leaves after a first page: the cursor it had, and `seen` written for it with no revision.
    b.db.exec("UPDATE _meta SET value = 3 WHERE key = 'cursor'");
    b.db.exec(
      `INSERT OR REPLACE INTO _meta (key, value) VALUES ('seen', (SELECT group_concat(coalesce((SELECT value FROM _meta WHERE key = name), ''), char(10)) FROM (SELECT 'cursor' AS name UNION ALL SELECT 'after' UNION ALL SELECT 'snapshot_head' UNION ALL SELECT 'refresh')))`,
    );

    const updated = createClient(b.db, schema);
    updated.migrate();
    expect(updated.request([])).toMatchObject({ cursor: 0 });
    expect(updated.snapshot()).toBeNull();
  });
});

describe("refresh", () => {
  const labelColumns = { id: text("id").primaryKey(), name: text("name").notNull() };
  const before = defineSchema({ tables: { notes, labels: sqliteTable("labels", labelColumns) } });
  const after = defineSchema({
    tables: {
      notes,
      labels: sqliteTable("labels", { ...labelColumns, color: text("color") }),
      items: sqliteTable("items", { id: text("id").primaryKey(), name: text("name").notNull() }),
    },
  });
  const keys = (response: SyncResponse) => response.rows.map((r) => `${r.table}/${r.id}`);
  /** What `b` asks for: `items` whole, and of `labels` the column it added where a row holds a value. */
  const asked = { tables: ["labels", "items"], columns: { labels: { color: null } } };

  /**
   * `b` synced under the schema before `labels` gained `color` and `items` existed, pulled past the values `a` set in
   * them, and has just migrated to the schema that has both.
   */
  function grown(options: SpaceOptions = {}) {
    const old = setup(before, options);
    for (let i = 1; i <= 3; i++) insert(old.a, `n${i}`, `note ${i}`);
    old.a.db.exec(
      "INSERT INTO labels (id, name) VALUES ('l1', 'home'), ('l2', 'work'), ('l3', 'idea')",
    );
    old.a.sync();
    old.b.pull();

    const server = createSpace(old.serverDb, after, options);
    server.migrate();
    const a = createClient(old.a.db, after);
    a.migrate();
    old.a.db.exec("UPDATE labels SET color = 'red' WHERE id = 'l1'");
    old.a.db.exec("INSERT INTO items (id, name) VALUES ('i1', 'lamp')");
    syncPages(server, a);
    syncPages(server, old.b.client);

    const b = createClient(old.b.db, after);
    b.migrate();
    const local = (): Record<string, Row[]> => ({
      notes: old.b.db.exec("SELECT * FROM notes ORDER BY id"),
      labels: old.b.db.exec("SELECT * FROM labels ORDER BY id"),
      items: old.b.db.exec("SELECT * FROM items ORDER BY id"),
    });
    return { server, a: { ...old.a, client: a }, b: { db: old.b.db, client: b, local } };
  }

  test("a client whose schema grew pulls the tables it created whole and of the others the added columns that hold a value, across a restart, then the rest as a delta", () => {
    const { server, a, b } = grown({ pageSize: 1 });
    const cursor = b.client.cursor();
    expect(cursor).toBeGreaterThan(0);
    expect(b.client.refresh()).toEqual(asked);
    update(a, "n2", "title", "edited after b last pulled");
    syncPages(server, a.client);

    const first = step(server, b.client);
    const restarted = createClient(b.db, after);
    restarted.migrate();
    const rest = [step(server, restarted), step(server, restarted)];
    expect(
      [first, ...rest].map(({ request, response, more }) => ({
        cursor: request.cursor,
        asked: request.refresh ?? null,
        tables: response.tables ?? null,
        rows: keys(response),
        patches: response.patches ?? [],
        more,
      })),
    ).toEqual([
      {
        cursor,
        asked,
        tables: ["items"],
        rows: [],
        patches: [{ table: "labels", id: "l1", values: { color: "red" } }],
        more: true,
      },
      {
        cursor,
        asked: { ...asked, after: { table: "labels", id: "l1" } },
        tables: ["items"],
        rows: ["items/i1"],
        patches: [],
        more: true,
      },
      { cursor, asked: null, tables: null, rows: ["notes/n2"], patches: [], more: false },
    ]);
    expect(b.local()).toEqual(server.dump());
    expect(restarted.cursor()).toBe(server.head());
    expect(restarted.refresh()).toBeNull();
  });

  test("a server older than refresh answers a delta, and the client takes a full snapshot instead", () => {
    const { server, b } = grown();
    const kinds: boolean[] = [];
    let more = true;
    while (more) {
      // A server from before refresh drops the request's `refresh` as an unknown key.
      const { refresh: _dropped, ...request } = b.client.request([]);
      const response = server.sync(request);
      kinds.push(response.snapshot);
      ({ more } = b.client.apply(response, 0));
    }
    expect(kinds).toEqual([false, true]);
    expect(b.local()).toEqual(server.dump());
    expect(b.client.refresh()).toBeNull();
    expect(b.client.cursor()).toBe(server.head());
  });

  test("a refresh whose cursor another engine version moved starts its pages over", () => {
    const { server, b } = grown({ pageSize: 1 });
    step(server, b.client);
    expect(b.client.refresh()).toMatchObject({ after: { table: "labels", id: "l1" } });
    // A build from before refresh ignores `_meta.refresh` and pulls a delta, which moves the cursor.
    b.db.exec("UPDATE _meta SET value = value + 1 WHERE key = 'cursor'");

    const updated = createClient(b.db, after);
    updated.migrate();
    expect(updated.refresh()).toEqual(asked);
  });

  test("a refresh holds only the named tables the server has", () => {
    const { server, b } = grown();
    const response = server.sync({
      ...b.client.request([]),
      refresh: { tables: ["unknown", "items", "labels"] },
    });
    expect({
      snapshot: response.snapshot,
      tables: response.tables,
      rows: keys(response),
      next: response.next,
    }).toEqual({
      snapshot: true,
      tables: ["labels", "items"],
      rows: ["labels/l1", "labels/l2", "labels/l3", "items/i1"],
      next: null,
    });
  });

  test("a cursor that needs a full snapshot gets it from the first page, whatever refresh it asks for", () => {
    let clock = 1000;
    const { server, a, b } = grown({
      pageSize: 1,
      now: () => clock,
      retention: 100,
      compactEvery: 10,
    });
    expect(step(server, b.client).response.tables).toEqual(["items"]);
    a.db.exec("DELETE FROM notes WHERE id = 'n1'");
    syncPages(server, a.client);
    clock = 1200;
    server.compact();

    const page = step(server, b.client);
    expect(page.request).toMatchObject({ refresh: { after: { table: "labels", id: "l1" } } });
    expect({ tables: page.response.tables, rows: keys(page.response) }).toEqual({
      tables: undefined,
      rows: ["notes/n2"],
    });
    expect(b.client.refresh()).toBeNull();
    syncPages(server, b.client, { writes: [], acked: 0 });
    expect(b.local()).toEqual(server.dump());
  });

  test("the last page of a refresh removes the rows its tables no longer hold and leaves every other table alone", () => {
    const { server, b } = grown();
    const cursor = b.client.cursor();
    const { tables, more } = b.client.apply(
      {
        head: server.head() + 5,
        acked: 0,
        rejected: [],
        snapshot: true,
        tables: ["labels"],
        rows: [
          {
            table: "labels",
            id: "l2",
            deleted: 0,
            values: { id: "l2", name: "work", color: null },
          },
        ],
        next: null,
        space: server.space(),
      },
      0,
    );
    expect({ tables: [...tables], more }).toEqual({ tables: ["labels"], more: true });
    expect(b.local().labels!.map((r) => r.id)).toEqual(["l2"]);
    expect(b.local().notes!.map((r) => r.id)).toEqual(["n1", "n2", "n3"]);
    expect(b.client.cursor()).toBe(cursor);
  });
});

describe("a client at the head", () => {
  /** `a` and `b` both hold n1 and stand at the head. */
  function caughtUp(options: SpaceOptions = {}) {
    const peers = setup(schema, options);
    insert(peers.b, "n1", "one");
    peers.b.sync();
    peers.a.pull();
    return peers;
  }
  const carried = (response: SyncResponse) => ({
    rows: response.rows,
    patches: response.patches ?? [],
  });

  test("is sent no row for a write of its own that applied as sent", () => {
    const { server, a } = caughtUp();
    insert(a, "n2", "two");
    const put = a.sync();
    update(a, "n2", "title", "edited");
    const patched = a.sync();
    a.db.exec("DELETE FROM notes WHERE id = 'n2'");
    const gone = a.sync();
    expect([put, patched, gone].map(carried)).toEqual(
      Array.from({ length: 3 }, () => ({ rows: [], patches: [] })),
    );
    expect(a.client.cursor()).toBe(server.head());
    expect(a.rows()).toEqual(server.dump().notes!);
  });

  test("that fell behind is sent every row changed since its cursor, its own write among them", () => {
    const { a, b } = caughtUp();
    insert(b, "n2", "theirs");
    b.sync();
    insert(a, "n3", "mine");
    expect(a.sync().rows.map((row) => row.id)).toEqual(["n2", "n3"]);
  });

  test("is sent the whole row for a write the server's admit changed", () => {
    const { server, a } = caughtUp({
      hooks: {
        admit: (write) =>
          write.op === "put" ? { ...write, values: { ...write.values, body: "stamped" } } : write,
      },
    });
    insert(a, "n2", "two");
    expect(carried(a.sync())).toEqual({
      rows: [{ table: "notes", id: "n2", deleted: 0, values: sent("two", { body: "stamped" }) }],
      patches: [],
    });
    expect(a.rows()).toEqual(server.dump().notes!);
  });

  test("is sent the server's row for a write that named a column the server lacks", () => {
    const { server, a } = caughtUp();
    const wider = defineSchema({
      tables: { notes: sqliteTable("notes", { ...notesColumns, mood: text("mood") }) },
    });
    const ahead = createClient(a.db, wider);
    ahead.migrate();
    syncPages(server, ahead);
    a.db.exec("UPDATE notes SET mood = 'glad' WHERE id = 'n1'");
    syncPages(server, ahead);
    expect(a.db.exec("SELECT mood FROM notes")).toEqual([{ mood: null }]);
  });

  test("is sent, of a row the server derived from its write, the columns that changed", () => {
    const { server, a } = caughtUp({
      hooks: {
        landed: (writes, _context, derived) =>
          derived.patch("notes", "n1", { body: `after ${writes.map((w) => w.id).join()}` }),
      },
    });
    insert(a, "n2", "two");
    expect(carried(a.sync())).toEqual({
      rows: [],
      patches: [{ table: "notes", id: "n1", values: { body: "after n2" } }],
    });
    expect(a.rows()).toEqual(server.dump().notes!);
  });
});

describe("live changes", () => {
  /** `a` and `b` hold n1 and n2 at the head, and `last` is what the latest commit sends a reader that is not `a`. */
  function live(options: SpaceOptions = {}) {
    const commits: Commit[] = [];
    const peers = setup(schema, { ...options, onCommit: (commit) => commits.push(commit) });
    insert(peers.a, "n1", "one");
    insert(peers.a, "n2", "two");
    peers.a.sync();
    peers.b.pull();
    const text = () => peers.server.live(commits.at(-1)!, { rev: 1, client: "reader" });
    return { ...peers, commits, text, last: () => JSON.parse(text()!) as LiveMessage };
  }

  test("a revision 2 socket is sent a long series as its differences and a revision 1 socket as text, and either reader holds the text", () => {
    const { server, a, b, commits } = live();
    const series = JSON.stringify(
      Array.from({ length: 60 }, (_, n) => [1_765_200_000 + n * 120, 60 + (n % 5) / 2]),
    );
    update(a, "n1", "body", series);
    a.sync();
    const sent = (rev: number) =>
      JSON.parse(server.live(commits.at(-1)!, { rev, client: "reader" })!) as LiveMessage;
    expect(sent(1).patches).toEqual([{ table: "notes", id: "n1", values: { body: series } }]);
    expect(sent(2).patches).toEqual([
      { table: "notes", id: "n1", values: { body: seriesOf(series) as never } },
    ]);
    expect(JSON.stringify(sent(2)).length).toBeLessThan(JSON.stringify(sent(1)).length / 2);
    b.client.live(fromLive(sent(2)));
    expect(b.rows()).toEqual(server.dump().notes!);
    expect(b.rows().find((note) => note.id === "n1")!.body).toBe(series);
  });

  test("a commit that is only patches is sent to a revision 2 socket without the empty list of rows a revision 1 socket is sent, and applies the same", () => {
    const { server, a, b, commits } = live();
    update(a, "n1", "title", "edited");
    a.sync();
    const sent = (rev: number) =>
      JSON.parse(server.live(commits.at(-1)!, { rev, client: "reader" })!) as LiveMessage;
    expect(sent(1).rows).toEqual([]);
    expect(sent(2)).toEqual({ head: sent(1).head, from: sent(1).from, patches: sent(1).patches });
    expect([...b.client.live(fromLive(sent(2)))!]).toEqual(["notes"]);
    expect(b.rows()).toEqual(server.dump().notes!);
  });

  test("a reader at the head a commit started from takes its changes and holds what the server holds", () => {
    const { server, a, b, last } = live();
    update(a, "n1", "title", "edited");
    a.sync();
    expect([...b.client.live(last())!]).toEqual(["notes"]);
    a.db.exec("DELETE FROM notes WHERE id = 'n2'");
    a.sync();
    b.client.live(last());
    insert(a, "n3", "three");
    a.sync();
    b.client.live(last());
    expect(b.rows()).toEqual(server.dump().notes!);
    expect(b.client.cursor()).toBe(server.head());
    expect(b.client.pending()).toBe(0);
  });

  test("an atomic write refused inside a commit leaves no trace in the head or in what readers are sent", () => {
    let armed: Space | null = null;
    const { server, a, b, last } = live({
      hooks: {
        landed() {
          const space = armed;
          armed = null;
          space?.write(
            [
              { table: "notes", id: "side", op: "put", values: { title: "never lands" } },
              { table: "nowhere", id: "x", op: "delete" },
            ],
            undefined,
            { atomic: true },
          );
        },
      },
    });
    armed = server;
    insert(a, "n3", "three");
    a.sync();
    expect(last().rows!.map((row) => row.id)).toEqual(["n3"]);
    expect(a.client.cursor()).toBe(server.head());
    b.client.live(last());
    expect(b.rows()).toEqual(server.dump().notes!);
    expect(b.pull().snapshot).toBe(false);
  });

  test("a derived write the hook's own savepoint rolled back is not sent to readers, who are told to pull", () => {
    let raw: SqlDriver | null = null;
    const { server, serverDb, a, b, text } = live({
      hooks: {
        landed(_writes, _context, derived) {
          try {
            raw?.transaction(() => {
              derived.put("notes", "phantom", { title: "rolled back" });
              throw new Error("undo");
            });
          } catch {}
        },
      },
    });
    raw = serverDb;
    insert(a, "n3", "three");
    a.sync();
    expect(JSON.parse(text()!)).toEqual({ head: server.head() });
    expect(a.client.cursor()).toBe(server.head());
    expect(b.pull().snapshot).toBe(false);
    expect(b.rows()).toEqual(server.dump().notes!);
  });

  /** A space whose `landed` runs `derive` with a way to undo part of what it writes, as a hook's own savepoint does. */
  function undoing(
    derive: (derived: ServerWriter, undone: (fn: () => void) => void) => void,
    admit?: SpaceHooks<void>["admit"],
  ) {
    let raw: SqlDriver | null = null;
    const undone = (fn: () => void) => {
      try {
        raw!.transaction(() => {
          fn();
          throw new Error("undo");
        });
      } catch {}
    };
    const peers = live({
      hooks: {
        ...(admit ? { admit } : {}),
        landed: (_writes, _context, derived) => {
          if (raw) derive(derived, undone);
        },
      },
    });
    raw = peers.serverDb;
    return peers;
  }

  test("a writer whose hook rolled back one derived write is sent what admit changed and the rows the hook kept", () => {
    const { server, a } = undoing(
      (derived, undone) => {
        derived.put("notes", "kept", { title: "kept" });
        undone(() => derived.put("notes", "phantom", { title: "rolled back" }));
      },
      (write) =>
        write.op === "put" ? { ...write, values: { ...write.values, body: "stamped" } } : write,
    );
    insert(a, "n3", "three");
    a.sync();
    expect(a.rows()).toEqual(server.dump().notes!);
    expect(a.rows().map((note) => note.id)).toEqual(["kept", "n1", "n2", "n3"]);
  });

  test("a derived write a hook rolled back before one it kept reaches neither the writer nor a reader", () => {
    const { server, a, b, text } = undoing((derived, undone) => {
      undone(() => derived.put("notes", "phantom", { title: "rolled back" }));
      derived.put("notes", "kept", { title: "kept" });
    });
    insert(a, "n3", "three");
    a.sync();
    expect(JSON.parse(text()!)).toEqual({ head: server.head() });
    b.pull();
    expect(a.rows()).toEqual(server.dump().notes!);
    expect(b.rows()).toEqual(server.dump().notes!);
    expect(server.dump().notes!.map((note) => note.id)).toEqual(["kept", "n1", "n2", "n3"]);
  });

  test("a column a hook wrote and rolled back is not sent when the hook writes that row again", () => {
    const { server, a, b, last } = undoing((derived, undone) => {
      undone(() => derived.patch("notes", "n1", { body: "rolled back" }));
      derived.patch("notes", "n1", { title: "kept" });
    });
    insert(a, "n3", "three");
    a.sync();
    b.client.live(last());
    expect(server.dump().notes![0]).toMatchObject({ id: "n1", title: "kept", body: "" });
    expect(a.rows()).toEqual(server.dump().notes!);
    expect(b.rows()).toEqual(server.dump().notes!);
  });

  test("a write a hook made through the space and rolled back reaches neither the writer nor a reader", () => {
    let armed: Space | null = null;
    const peers = undoing((_derived, undone) => {
      const space = armed;
      armed = null;
      if (!space) return;
      undone(() =>
        space.write(
          [{ table: "notes", id: "phantom", op: "put", values: { title: "rolled back" } }],
          undefined,
        ),
      );
    });
    const { server, a, b, text } = peers;
    armed = server;
    insert(a, "n3", "three");
    a.sync();
    expect(JSON.parse(text()!)).toEqual({ head: server.head() });
    expect(a.client.cursor()).toBe(server.head());
    b.pull();
    expect(a.rows()).toEqual(server.dump().notes!);
    expect(b.rows()).toEqual(server.dump().notes!);
    expect(server.dump().notes!.map((note) => note.id)).toEqual(["n1", "n2", "n3"]);
  });

  test("a change carries only the columns whose value differs, and a write that changes nothing carries no row", () => {
    const { server, last } = live();
    const reput = () =>
      server.write([
        { table: "notes", id: "n1", op: "put", values: { title: "one", body: "new" } },
      ]);
    reput();
    expect(last()).toEqual({
      head: 3,
      from: 2,
      rows: [],
      patches: [{ table: "notes", id: "n1", values: { body: "new" } }],
    });
    reput();
    expect(last()).toEqual({ head: 4, from: 3, rows: [] });
  });

  test("changes that start past the reader's cursor are refused and write nothing", () => {
    const { a, b, last } = live();
    update(a, "n1", "title", "first");
    a.sync();
    update(a, "n1", "title", "second");
    a.sync();
    expect(b.client.live(last())).toBeNull();
    expect(b.rows()[0]).toMatchObject({ title: "one" });
    expect(b.client.cursor()).toBe(2);
  });

  test("a patch for a row the reader does not hold is refused, so that a pull brings the row", () => {
    const { server, a, b, last } = live();
    b.db.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 1)");
    b.db.exec("DELETE FROM notes WHERE id = 'n1'");
    b.db.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 0)");
    update(a, "n1", "title", "edited");
    update(a, "n2", "title", "also edited");
    a.sync();
    expect(b.client.live(last())).toBeNull();
    expect(b.rows()).toEqual([row("n2", "two")]);
    b.pull();
    expect(b.rows()).toEqual(server.dump().notes!);
  });

  test("a pending column edit holds its column against a live change, which lands the row's other columns", () => {
    const { server, a, b, last } = live();
    update(b, "n1", "body", "b's body");
    update(a, "n1", "title", "a's title");
    update(a, "n1", "body", "a's body");
    a.sync();
    b.client.live(last());
    expect(b.rows()[0]).toEqual(row("n1", "a's title", { body: "b's body" }));
    b.sync();
    expect(server.dump().notes![0]).toEqual(row("n1", "a's title", { body: "b's body" }));
  });

  test("the client that made a commit is sent nothing, and a reader older than revisions a nudge to pull", () => {
    const { server, a, commits } = live();
    update(a, "n1", "title", "edited");
    a.sync();
    const commit = commits.at(-1)!;
    expect(server.live(commit, { rev: 1, client: a.client.clientId() })).toBeNull();
    expect(server.live(commit, { rev: 0, client: null })).toBe('{"head":3}');
  });

  test("changes larger than liveBytes go out as a nudge to pull", () => {
    const { a, text } = live({ liveBytes: 200 });
    insert(a, "n3", "t".repeat(200));
    a.sync();
    expect(text()).toBe('{"head":3}');
  });

  test("a greeting brings a reader that names its cursor the changes it missed, and any other reader the head", () => {
    const { server, a, b } = live();
    update(a, "n1", "title", "edited");
    a.sync();
    insert(a, "n3", "three");
    a.sync();
    const named = { rev: 1, client: b.client.clientId(), cursor: 2, space: server.space() };
    const greeting = JSON.parse(server.greet(named)) as LiveMessage;
    expect(greeting).toMatchObject({ head: 4, from: 2, space: server.space() });
    b.client.live(greeting);
    expect(b.rows()).toEqual(server.dump().notes!);
    expect(JSON.parse(server.greet({ ...named, cursor: null }))).toEqual({
      head: 4,
      space: server.space(),
    });
  });
});

describe("reset", () => {
  test("empties the tables and the outbox, captures nothing, and starts over under a new client id", () => {
    const { a } = setup();
    a.db.exec("INSERT INTO notes (id, title) VALUES ('n1', 'kept')");
    a.sync();
    a.db.exec("INSERT INTO notes (id, title) VALUES ('n2', 'pending')");
    const before = a.client.clientId();
    expect([...a.client.reset()]).toEqual(["notes"]);
    expect(a.rows()).toEqual([]);
    expect(a.client.pending()).toBe(0);
    expect(a.client.cursor()).toBe(0);
    expect(a.client.clientId()).not.toBe(before);
    a.pull();
    expect(a.rows().map((row) => row.id)).toEqual(["n1"]);
  });
});

/** A device that synced with `old` and is now pointed at `fresh`, a space that never saw its rows. */
function moved(oldNotes: string[], freshNotes: string[], options: SpaceOptions = {}) {
  const old = setup(schema, options);
  const fresh = setup(schema, options);
  for (const [index, id] of oldNotes.entries()) insert(old.a, id, `old ${index}`);
  old.a.sync();
  for (const [index, id] of freshNotes.entries()) insert(fresh.b, id, `fresh ${index}`);
  fresh.b.sync();
  const device = old.a;
  return { device, fresh, sync: () => syncPages(fresh.server, device.client) };
}

describe("space identity", () => {
  test("every space mints its own id, kept across migrations and sent on every protocol 2 response", () => {
    const { server, a } = setup();
    const id = server.space();
    server.migrate();
    expect(server.space()).toBe(id);
    expect(setup().server.space()).not.toBe(id);
    expect(a.pull().space).toBe(id);
    expect(a.client.space()).toBe(id);
  });

  test("a cursor from another space below this head gets a snapshot, and the device ends with exactly this space", () => {
    const { device, fresh, sync } = moved(["o1"], ["f1", "f2", "f3"]);
    expect(device.client.cursor()).toBe(1);
    expect(fresh.server.head()).toBe(3);
    insert(device, "mine", "written offline");

    const response = sync();
    expect(response.snapshot).toBe(true);
    expect(device.rows().map((r) => [r.id, r.title])).toEqual([
      ["f1", "fresh 0"],
      ["f2", "fresh 1"],
      ["f3", "fresh 2"],
      ["mine", "written offline"],
    ]);
    expect(device.client.space()).toBe(fresh.server.space());
    expect(device.client.cursor()).toBe(4);
    expect(fresh.server.dump().notes!.map((r) => r.id)).toEqual(["f1", "f2", "f3", "mine"]);
    expect(sync().snapshot).toBe(false);
  });

  test("a client older than spaces gets a snapshot for a cursor past the head, which only another space issues", () => {
    const { device, fresh } = moved(["o1", "o2", "o3", "o4"], ["f1"]);
    const request = (cursor: number) =>
      fresh.server.sync({ protocol: 2, client: device.client.clientId(), cursor, writes: [] });
    expect(request(4)).toMatchObject({ head: 1, snapshot: true, rows: [{ id: "f1" }] });
    expect(request(1)).toMatchObject({ head: 1, snapshot: false, rows: [] });
    expect(
      fresh.server.sync({ protocol: 1, client: device.client.clientId(), cursor: 4, writes: [] }),
    ).toMatchObject({
      snapshot: true,
      rows: [{ id: "f1" }],
    });
  });

  test("a paged snapshot interrupted by a space change restarts from the first page and ends with only the new rows", () => {
    const { device, fresh } = moved([], ["f1", "f2", "f3"], { pageSize: 2 });
    const old = setup(schema, { pageSize: 2 });
    for (const id of ["o1", "o2", "o3"]) insert(old.a, id, id);
    old.a.sync();
    const first = old.server.sync({
      protocol: 2,
      client: device.client.clientId(),
      cursor: 0,
      writes: [],
      space: "",
    });
    device.client.apply(first, 0);
    expect(device.client.snapshot()).toEqual({ after: { table: "notes", id: "o2" }, head: 3 });

    const page = fresh.server.sync({
      protocol: 2,
      client: device.client.clientId(),
      cursor: device.client.cursor(),
      writes: [],
      after: device.client.snapshot()!.after,
      space: device.client.space(),
    });
    expect(page.rows.map((r) => r.id)).toEqual(["f1", "f2"]);
    device.client.apply(page, 0);
    syncPages(fresh.server, device.client, { writes: [], acked: 0 });
    expect(device.rows().map((r) => r.id)).toEqual(["f1", "f2", "f3"]);
    expect(device.client.cursor()).toBe(3);
  });

  test("a cursor past the head finishes a paged snapshot, with a space or without one", () => {
    for (const sendsSpace of [true, false]) {
      const { device, fresh } = moved(["o1", "o2", "o3", "o4", "o5"], ["f1", "f2", "f3"], {
        pageSize: 2,
      });
      expect(device.client.cursor()).toBeGreaterThan(fresh.server.head());
      const pages: string[][] = [];
      do {
        const progress = device.client.snapshot();
        const page = fresh.server.sync({
          protocol: 2,
          client: device.client.clientId(),
          cursor: device.client.cursor(),
          writes: [],
          ...(progress ? { after: progress.after } : {}),
          ...(sendsSpace ? { space: device.client.space() } : {}),
        });
        device.client.apply(page, 0);
        pages.push(page.rows.map((r) => r.id));
      } while (device.client.snapshot() && pages.length < 5);
      expect(pages).toEqual([["f1", "f2"], ["f3"]]);
      expect(device.rows().map((r) => r.id)).toEqual(["f1", "f2", "f3"]);
      expect(device.client.cursor()).toBe(3);
    }
  });

  test("a response from a server older than spaces leaves the stored space alone", () => {
    const { a, server } = setup();
    a.pull();
    const id = a.client.space();
    insert(a, "n1", "one");
    const batch = a.client.collect();
    const { space: _, ...older } = server.sync({
      protocol: 2,
      client: a.client.clientId(),
      cursor: a.client.cursor(),
      writes: batch.writes,
      space: id,
    });
    a.client.apply(older, batch.acked);
    expect(a.client.space()).toBe(id);
    expect(a.rows().map((r) => r.id)).toEqual(["n1"]);
  });
});

describe("space hooks", () => {
  const notes = sqliteTable("notes", {
    id: text("id").primaryKey(),
    owner: text("owner").notNull(),
    title: text("title").notNull(),
    author: text("author"),
  });
  const grants = sqliteTable("grants", {
    id: text("id").primaryKey(),
    reader: text("reader").notNull(),
    note: text("note").notNull(),
  });
  const schema = defineSchema({ tables: { notes, grants } });

  type Context = { user: string };

  function setup(hooks: SpaceHooks<Context>) {
    const driver = bunSqlite(":memory:");
    const space = createSpace(driver, schema, { hooks });
    space.migrate();
    const sync = (user: string, writes: Write[], cursor = 0, client = `${user}-device`) =>
      space.sync({ protocol: 2, client, cursor, writes }, { user });
    return { driver, space, sync };
  }

  const put = (seq: number, id: string, values: Record<string, string | null>): Write => ({
    seq,
    table: "notes",
    id,
    op: "put",
    values,
  });
  const ids = (rows: readonly PulledRow[]) =>
    rows.map((row) => `${row.table}:${row.id}:${row.deleted}`);

  describe("admit", () => {
    const ownOnly: SpaceHooks<Context> = {
      admit(write, { user }) {
        if (write.op === "put" && write.values.owner !== user) return "not yours";
        if (write.op === "put" && write.values.title === "skip") return null;
        return write.op === "put" ? { ...write, values: { ...write.values, author: user } } : write;
      },
    };

    test("stamps, refuses, and skips with the request context", () => {
      const { driver, sync } = setup(ownOnly);
      const response = sync("ann", [
        put(1, "a", { owner: "ann", title: "mine", author: "forged" }),
        put(2, "b", { owner: "bob", title: "theirs" }),
        put(3, "c", { owner: "ann", title: "skip" }),
      ]);
      expect(response.acked).toBe(3);
      expect(response.head).toBe(1);
      expect(response.rejected).toEqual([{ seq: 2, table: "notes", id: "b", reason: "not yours" }]);
      expect(driver.exec("SELECT id, author FROM notes")).toEqual([{ id: "a", author: "ann" }]);
    });

    test("a skipped write gets the server row back, and a throw or a moved write refuses only that write", () => {
      const { sync } = setup({
        admit(write) {
          if (write.id === "boom") throw new Error("no such rule");
          if (write.id === "moved") return { ...write, id: "elsewhere" };
          if (write.op === "put" && write.values.title === "skip") return null;
          return write;
        },
      });
      sync("ann", [put(1, "a", { owner: "ann", title: "kept" })]);
      const response = sync("ann", [
        put(2, "a", { owner: "ann", title: "skip" }),
        put(3, "boom", { owner: "ann", title: "x" }),
        put(4, "moved", { owner: "ann", title: "x" }),
        put(5, "b", { owner: "ann", title: "lands" }),
      ]);
      expect(response.rejected.map((r) => r.id)).toEqual(["boom", "moved"]);
      expect(response.acked).toBe(5);
      const a = response.rows.find((row) => row.id === "a");
      expect(a && !a.deleted && a.values.title).toBe("kept");
    });

    test("a refused write is not replayed by a retry", () => {
      const { sync } = setup(ownOnly);
      sync("ann", [put(1, "b", { owner: "bob", title: "theirs" })]);
      expect(sync("ann", [put(1, "b", { owner: "bob", title: "theirs" })]).rejected).toEqual([]);
    });
  });

  describe("landed", () => {
    test("derived writes count, sync, and see the applied values", () => {
      const seen: string[] = [];
      const { space, sync } = setup({
        landed(writes, _context, server) {
          for (const write of writes) {
            seen.push(`${write.op}:${write.id}`);
            if (write.op === "put")
              server.put("grants", `g-${write.id}`, { reader: "bob", note: write.id });
            if (write.op === "delete") server.delete("grants", `g-${write.id}`);
          }
        },
      });
      sync("ann", [put(1, "a", { owner: "ann", title: "one" })]);
      expect(space.head()).toBe(2);
      expect(ids(sync("bob", [], 0).rows)).toEqual(["notes:a:0", "grants:g-a:0"]);
      sync("ann", [{ seq: 2, table: "notes", id: "a", op: "delete" }]);
      expect(seen).toEqual(["put:a", "delete:a"]);
      expect(ids(sync("bob", [], 2).rows)).toEqual(["notes:a:1", "grants:g-a:1"]);
    });

    test("runs only when a write counted", () => {
      let calls = 0;
      const { sync } = setup({ landed: () => void calls++ });
      sync("ann", [{ seq: 1, table: "notes", id: "gone", op: "patch", values: { title: "x" } }]);
      expect(calls).toBe(0);
    });
  });

  describe("view", () => {
    const shared: SpaceHooks<Context> = {
      view({ user }) {
        return {
          sees(table, values) {
            if (table === "grants") return values.reader === user;
            if (values.owner === user) return true;
            return grantedTo(user, String(values.id));
          },
          expand(rows) {
            return rows.flatMap((row) => {
              if (row.table !== "grants") return [];
              const [reader, note] = row.id.split(":");
              if (reader !== user) return [];
              const found = noteRow(note!);
              return row.deleted || !found
                ? [{ table: "notes", id: note!, deleted: 1 as const }]
                : [found];
            });
          },
        };
      },
      admit(write, { user }) {
        if (write.table === "notes" && write.op === "put" && write.values.owner !== user)
          return "not shared with you";
        return write;
      },
    };
    let grantedTo: (user: string, note: string) => boolean = () => false;
    let noteRow: (id: string) => PulledRow | undefined = () => undefined;

    function shareSetup() {
      const env = setup(shared);
      grantedTo = (user, note) =>
        env.driver.exec("SELECT 1 FROM grants WHERE reader = ? AND note = ?", [user, note]).length >
        0;
      noteRow = (id) => {
        const row = env.driver.exec("SELECT id, owner, title, author FROM notes WHERE id = ?", [
          id,
        ])[0];
        return (
          row && { table: "notes", id, deleted: 0, values: row as Record<string, string | null> }
        );
      };
      return env;
    }

    test("live changes reach a reader as its view shows them", () => {
      const commits: Commit[] = [];
      const driver = bunSqlite(":memory:");
      const space = createSpace(driver, schema, {
        hooks: shared,
        onCommit: (commit) => commits.push(commit),
      });
      space.migrate();
      space.sync(
        { protocol: 2, client: "ann-device", cursor: 0, writes: [put(1, "a", { owner: "ann", title: "one" })] },
        { user: "ann" },
      );
      const sentTo = (user: string) =>
        JSON.parse(space.live(commits.at(-1)!, { rev: 1, client: `${user}-reader` }, { user })!);
      expect(ids(sentTo("ann").rows)).toEqual(["notes:a:0"]);
      expect(sentTo("bob")).toEqual({ head: 1, from: 0, rows: [] });
    });

    test("a snapshot holds only the rows the reader sees", () => {
      const { space, sync } = shareSetup();
      sync("ann", [
        put(1, "a", { owner: "ann", title: "one" }),
        put(2, "b", { owner: "ann", title: "two" }),
      ]);
      space.write(
        [{ table: "grants", id: "bob:b", op: "put", values: { reader: "bob", note: "b" } }],
        { user: "ann" },
      );
      expect(ids(sync("bob", []).rows)).toEqual(["notes:b:0", "grants:bob:b:0"]);
      expect(ids(sync("cat", []).rows)).toEqual([]);
    });

    test("a grant made later opens an old row, and its removal closes it", () => {
      const { space, sync } = shareSetup();
      sync("ann", [put(1, "a", { owner: "ann", title: "one" })]);
      const cursor = sync("bob", []).head;
      space.write(
        [{ table: "grants", id: "bob:a", op: "put", values: { reader: "bob", note: "a" } }],
        { user: "ann" },
      );
      const opened = sync("bob", [], cursor);
      expect(ids(opened.rows)).toEqual(["grants:bob:a:0", "notes:a:0"]);
      space.write([{ table: "grants", id: "bob:a", op: "delete" }], { user: "ann" });
      expect(ids(sync("bob", [], opened.head).rows)).toEqual(["grants:bob:a:1", "notes:a:1"]);
    });

    test("a row that changed in the delta that also took its grant away comes back as a tombstone", () => {
      const { space, sync } = shareSetup();
      sync("ann", [put(1, "a", { owner: "ann", title: "one" })]);
      space.write(
        [{ table: "grants", id: "bob:a", op: "put", values: { reader: "bob", note: "a" } }],
        { user: "ann" },
      );
      const cursor = sync("bob", []).head;
      sync("ann", [put(2, "a", { owner: "ann", title: "renamed" })]);
      space.write([{ table: "grants", id: "bob:a", op: "delete" }], { user: "ann" });
      expect(ids(sync("bob", [], cursor).rows).toSorted()).toEqual(["grants:bob:a:1", "notes:a:1"]);
    });

    test("another reader's changes never reach a reader, not even as tombstones", () => {
      const { sync } = shareSetup();
      const cursor = sync("cat", []).head;
      sync("ann", [put(1, "a", { owner: "ann", title: "private" })]);
      expect(ids(sync("cat", [], cursor).rows)).toEqual([]);
    });

    test("a refused write the reader cannot see comes back as a tombstone", () => {
      const { sync } = shareSetup();
      sync("ann", [put(1, "a", { owner: "ann", title: "one" })]);
      const response = sync("bob", [put(1, "a", { owner: "ann", title: "stolen" })]);
      expect(response.rejected.map((r) => r.reason)).toEqual(["not shared with you"]);
      expect(ids(response.rows)).toEqual(["notes:a:1"]);
    });
  });

  describe("write", () => {
    const hooks: SpaceHooks<Context> = {
      admit: (write, { user }) =>
        write.op === "put" && write.values.owner !== user ? "not yours" : write,
    };

    test("applies through admit and reports the new head", () => {
      const { space } = setup(hooks);
      const result = space.write(
        [{ table: "notes", id: "a", op: "put", values: { owner: "ann", title: "one" } }],
        {
          user: "ann",
        },
      );
      expect(result).toEqual({ rejected: [], head: 1 });
    });

    test("atomic rolls back every write when one is refused", () => {
      const { driver, space } = setup(hooks);
      const result = space.write(
        [
          { table: "notes", id: "a", op: "put", values: { owner: "ann", title: "one" } },
          { table: "notes", id: "b", op: "put", values: { owner: "bob", title: "two" } },
        ],
        { user: "ann" },
        { atomic: true },
      );
      expect(result).toEqual({
        rejected: [{ seq: 0, table: "notes", id: "b", reason: "not yours" }],
        head: 0,
      });
      expect(driver.exec("SELECT id FROM notes")).toEqual([]);
    });
  });

  describe("change", () => {
    test("server rows written outside a sync count and reach readers", () => {
      const { space, sync } = setup({});
      const head = space.change((server) => {
        server.put("notes", "a", { owner: "ann", title: "derived" });
        return space.head();
      });
      expect(head).toBe(1);
      expect(ids(sync("bob", []).rows)).toEqual(["notes:a:0"]);
      expect(() => space.change((server) => server.put("notes", "b", { owner: "ann" }))).toThrow();
    });
  });

  describe("tombstone compaction, unified migrations, and commit hooks", () => {
    const DAY = 86_400_000;

    test("live-only edits older than retention keep horizon at 0 and deleted-then-recreated rows never expire", () => {
      const driver = bunSqlite(":memory:");
      const clock = { now: 100 };
      const space = createSpace(driver, schema, { now: () => clock.now, retention: 1000 });
      space.migrate();

      space.write(
        [
          { table: "notes", id: "live", op: "put", values: { owner: "ann", title: "v1" } },
          { table: "notes", id: "reborn", op: "put", values: { owner: "ann", title: "v1" } },
          { table: "notes", id: "reborn", op: "delete" },
        ],
        undefined,
      );
      clock.now = 500;
      space.write(
        [{ table: "notes", id: "reborn", op: "put", values: { owner: "ann", title: "back" } }],
        undefined,
      );

      clock.now = 5000;
      expect(space.compact()).toBe(0);
      const delta = space.sync({ protocol: 2, client: "c1", cursor: 1, writes: [] }, undefined);
      expect(delta.snapshot).toBe(false);
      expect(delta.rows.map((r) => `${r.id}:${r.deleted}`)).toEqual(["reborn:0"]);
    });

    test("the head stays where it was when the tombstone that held the highest seq is dropped", () => {
      const driver = bunSqlite(":memory:");
      const clock = { now: 1000 };
      const space = createSpace(driver, schema, { now: () => clock.now, retention: 500 });
      space.migrate();
      const put = (id: string) =>
        space.write(
          [{ table: "notes", id, op: "put", values: { owner: "ann", title: id } }],
          undefined,
        );
      put("n1");
      space.write([{ table: "notes", id: "n1", op: "delete" }], undefined);
      clock.now = 5000;
      expect(space.compact()).toBe(2);
      expect(space.head()).toBe(2);
      expect(put("n2").head).toBe(3);
      const delta = space.sync({ protocol: 2, client: "c1", cursor: 2, writes: [] }, undefined);
      expect(delta.snapshot).toBe(false);
      expect(delta.rows.map((row) => row.id)).toEqual(["n2"]);
    });

    test("a head stored above every seq, as a restore leaves it, is the head new changes count from", () => {
      const driver = bunSqlite(":memory:");
      const space = createSpace(driver, schema);
      space.migrate();
      const put = (id: string) =>
        space.write(
          [{ table: "notes", id, op: "put", values: { owner: "ann", title: id } }],
          undefined,
        );
      put("n1");
      driver.exec("UPDATE _meta SET value = 500 WHERE key IN ('head', 'horizon')");
      expect(space.head()).toBe(500);
      expect(put("n2").head).toBe(501);
      expect(
        space.sync({ protocol: 2, client: "c1", cursor: 1, writes: [] }, undefined).snapshot,
      ).toBe(true);
    });

    test("the head a build from before derived heads reads from _meta is never behind the head", () => {
      const driver = bunSqlite(":memory:");
      const space = createSpace(driver, schema);
      space.migrate();
      const stored = () => Number(driver.exec("SELECT value FROM _meta WHERE key = 'head'")[0]!.value);
      for (let i = 0; i < 70; i++) {
        space.write(
          [{ table: "notes", id: `n${i}`, op: "put", values: { owner: "ann", title: "t" } }],
          undefined,
        );
        expect(stored()).toBeGreaterThanOrEqual(space.head());
      }
      expect(space.head()).toBe(70);
    });

    test("a database upgraded with a stored head above every seq keeps that head, and its readers their cursors", () => {
      const driver = bunSqlite(":memory:");
      const space = createSpace(driver, schema);
      space.migrate();
      space.write(
        [{ table: "notes", id: "n1", op: "put", values: { owner: "ann", title: "a" } }],
        undefined,
      );
      // What a build from before left when a seq it gave out was rolled back: the head it stored, with no row at it.
      driver.exec("UPDATE _meta SET value = 4 WHERE key = 'head'");
      driver.exec("UPDATE _meta SET value = 'older build' WHERE key = 'server_schema'");
      space.migrate();
      expect(space.head()).toBe(4);
      const delta = space.sync({ protocol: 2, client: "c1", cursor: 4, writes: [] }, undefined);
      expect(delta.snapshot).toBe(false);
      expect(delta.rows).toEqual([]);
      const behind = space.sync({ protocol: 2, client: "c2", cursor: 1, writes: [] }, undefined);
      expect(behind.snapshot).toBe(false);
      expect(behind.rows.map((row) => row.id)).toEqual(["n1"]);
    });

    test("after a build from before derived heads ran again, the head starts at the one that build gave its readers", () => {
      const driver = bunSqlite(":memory:");
      const space = createSpace(driver, schema);
      space.migrate();
      const note = (id: string) =>
        space.write(
          [{ table: "notes", id, op: "put", values: { owner: "ann", title: "a" } }],
          undefined,
        );
      note("n1");
      // That build answers `_meta.head` as the head, writes nothing when no one writes, and migrates on its way in.
      const given = Number(driver.exec("SELECT value FROM _meta WHERE key = 'head'")[0]!.value);
      expect(given).toBeGreaterThan(space.head());
      driver.exec("UPDATE _meta SET value = 'older build' WHERE key = 'server_schema'");
      space.migrate();
      expect(space.head()).toBe(given);
      expect(note("n2").head).toBe(given + 1);
      const delta = space.sync({ protocol: 2, client: "c1", cursor: given, writes: [] }, undefined);
      expect(delta.snapshot).toBe(false);
      expect(delta.rows.map((row) => row.id)).toEqual(["n2"]);
    });

    test("expired tombstones advance horizon safely even when clocks jump backwards", () => {
      const driver = bunSqlite(":memory:");
      const clock = { now: 1000 };
      const space = createSpace(driver, schema, { now: () => clock.now, retention: 500 });
      space.migrate();

      space.write(
        [{ table: "notes", id: "n1", op: "put", values: { owner: "ann", title: "a" } }],
        undefined,
      );
      clock.now = 2000;
      space.write([{ table: "notes", id: "n1", op: "delete" }], undefined); // seq 2, deleted_at 2000
      clock.now = 100; // backward jump
      space.write([{ table: "notes", id: "n2", op: "delete" }], undefined); // seq 3, deleted_at 100

      clock.now = 1000; // cutoff = 500: seq 3 expired, seq 2 not yet
      expect(space.compact()).toBe(3);
      // Cursor 2 is below horizon 3 and must snapshot; cursor 3 gets an empty delta.
      expect(
        space.sync({ protocol: 2, client: "c1", cursor: 2, writes: [] }, undefined).snapshot,
      ).toBe(true);
      expect(
        space.sync({ protocol: 2, client: "c1", cursor: 3, writes: [] }, undefined).snapshot,
      ).toBe(false);
    });

    test("migrating a legacy database backfills tombstone deleted_at from _log and preserves space id", () => {
      const driver = bunSqlite(":memory:");
      driver.exec(
        "CREATE TABLE notes (id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, author TEXT)",
      );
      driver.exec(
        "CREATE TABLE grants (id TEXT PRIMARY KEY, reader TEXT NOT NULL, note TEXT NOT NULL)",
      );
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
        "INSERT INTO _meta (key, value) VALUES ('head', 2), ('horizon', 0), ('compacted_at', 0), ('space', 'keep-space')",
      );
      driver.exec("INSERT INTO _clients (client, seq) VALUES ('c1', 9)");
      driver.exec("INSERT INTO _changes (\"table\", id, seq, deleted) VALUES ('notes', 'gone', 1, 1)");
      driver.exec(
        "INSERT INTO _changes (\"table\", id, seq, deleted) VALUES ('notes', 'fallback', 2, 1)",
      );
      driver.exec(
        "INSERT INTO _log (seq, at, client, \"table\", id, op, \"values\") VALUES (1, 1000, 'c1', 'notes', 'gone', 'delete', NULL)",
      );

      const clock = { now: 50_000 };
      const space = createSpace(driver, schema, { now: () => clock.now, retention: 10 * DAY });
      space.migrate();
      expect(space.space()).toBe("keep-space");
      expect(
        driver.exec('SELECT id, deleted_at FROM _changes ORDER BY seq'),
      ).toEqual([
        { id: "gone", deleted_at: 1000 },
        { id: "fallback", deleted_at: 50_000 },
      ]);

      // Advance past 'gone' retention (1000 + 10d) but before 'fallback' (50_000 + 10d).
      clock.now = 1000 + 10 * DAY + 1;
      expect(space.compact()).toBe(1);
      expect(driver.exec('SELECT id FROM _changes')).toEqual([{ id: "fallback" }]);
    });

    test("serverMigration runs once per descriptor and re-runs when descriptor changes", () => {
      const driver = bunSqlite(":memory:");
      let runs = 0;
      const v1 = createSpace(driver, schema, {
        serverMigration: {
          descriptor: "v1",
          apply(d, server) {
            runs++;
            d.exec("CREATE TABLE IF NOT EXISTS _extra (k TEXT PRIMARY KEY)");
            server.put("notes", "seed", { owner: "sys", title: "seeded" });
          },
        },
      });
      v1.migrate();
      v1.migrate();
      expect(runs).toBe(1);
      expect(v1.head()).toBe(1);

      const v2 = createSpace(driver, schema, {
        serverMigration: {
          descriptor: "v2",
          apply(d) {
            runs++;
            d.exec("CREATE INDEX IF NOT EXISTS _extra_idx ON _extra (k)");
          },
        },
      });
      v2.migrate();
      v2.migrate();
      expect(runs).toBe(2);
    });

    test("a write a server migration rolled back is not sent to readers, who are told to pull", () => {
      const driver = bunSqlite(":memory:");
      const commits: Commit[] = [];
      const space = createSpace(driver, schema, {
        onCommit: (commit) => commits.push(commit),
        serverMigration: {
          descriptor: "v1",
          apply(d, server) {
            server.put("notes", "kept", { owner: "sys", title: "kept" });
            try {
              d.transaction(() => {
                server.put("notes", "phantom", { owner: "sys", title: "rolled back" });
                throw new Error("undo");
              });
            } catch {}
          },
        },
      });
      space.migrate();
      expect(space.dump().notes!.map((note) => note.id)).toEqual(["kept"]);
      expect(space.head()).toBe(1);
      expect(JSON.parse(space.live(commits.at(-1)!, { rev: 1, client: "reader" })!)).toEqual({
        head: 1,
      });
    });

    test("QuotaExceededError inside admit rolls back the transaction instead of becoming a refusal", () => {
      const driver = bunSqlite(":memory:");
      const space = createSpace(driver, schema, {
        hooks: {
          admit(write) {
            if (write.id === "n2") {
              throw new QuotaExceededError({
                day: "2026-12-06",
                dimension: "rows_read",
                count: 250_001,
                limit: 250_000,
                retryAfterSeconds: 600,
              });
            }
            return write;
          },
        },
      });
      space.migrate();
      expect(() =>
        space.sync(
          {
            protocol: 2,
            client: "c1",
            cursor: 0,
            writes: [
              put(1, "n1", { owner: "ann", title: "first" }),
              put(2, "n2", { owner: "ann", title: "trips" }),
            ],
          },
          undefined,
        ),
      ).toThrow(QuotaExceededError);
      expect(driver.exec("SELECT id FROM notes")).toEqual([]);
      expect(space.head()).toBe(0);
    });

    test("empty pull at current head skips view and preserves acked, and onHead fires only on commit", () => {
      const driver = bunSqlite(":memory:");
      const heads: number[] = [];
      let viewCalls = 0;
      const space = createSpace<Context>(driver, schema, {
        onHead: (h) => heads.push(h),
        hooks: {
          admit: (write, { user }) =>
            write.op === "put" && write.values.owner !== user ? "denied" : write,
          view: ({ user }) => {
            viewCalls++;
            return { sees: (_t, v) => v.owner === user };
          },
        },
      });
      space.migrate();

      const first = space.sync(
        {
          protocol: 2,
          client: "c1",
          cursor: 0,
          writes: [put(1, "n1", { owner: "ann", title: "hi" })],
        },
        { user: "ann" },
      );
      expect(heads).toEqual([1]);
      expect(viewCalls).toBe(1);

      const empty = space.sync(
        { protocol: 2, client: "c1", cursor: first.head, space: first.space, writes: [] },
        { user: "ann" },
      );
      expect(empty).toEqual({
        head: 1,
        acked: 1,
        rejected: [],
        snapshot: false,
        rows: [],
        next: null,
        space: first.space,
      });
      expect(viewCalls).toBe(1);
      expect(heads).toEqual([1]);

      // Atomic refusal rolls back and must not fire onHead.
      const refused = space.write(
        [
          { table: "notes", id: "n2", op: "put", values: { owner: "ann", title: "ok" } },
          { table: "notes", id: "n3", op: "put", values: { owner: "bob", title: "nope" } },
        ],
        { user: "ann" },
        { atomic: true },
      );
      expect(refused.rejected).toHaveLength(1);
      expect(heads).toEqual([1]);
    });

    test("upgrading a legacy database backfills tombstone deleted_at from _log, drops _log, and preserves space and replay state", () => {
      const driver = bunSqlite(":memory:");
      driver.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL)");
      driver.exec('CREATE TABLE _changes ("table" TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY ("table", id))');
      driver.exec("CREATE INDEX _changes_seq ON _changes (seq)");
      driver.exec("CREATE TABLE _clients (client TEXT PRIMARY KEY, seq INTEGER NOT NULL)");
      driver.exec("CREATE TABLE _meta (key TEXT PRIMARY KEY, value)");
      driver.exec(
        'CREATE TABLE _log (seq INTEGER PRIMARY KEY, "table" TEXT NOT NULL, id TEXT NOT NULL, op TEXT NOT NULL, client TEXT NOT NULL, at INTEGER NOT NULL)',
      );
      driver.exec("INSERT INTO _meta (key, value) VALUES ('space', 'legacy-space'), ('head', 5), ('horizon', 0)");
      driver.exec("INSERT INTO _clients (client, seq) VALUES ('dev-1', 2)");
      driver.exec("INSERT INTO notes (id, owner, title) VALUES ('n2', 'ann', 'live')");
      driver.exec('INSERT INTO _changes ("table", id, seq, deleted) VALUES (\'notes\', \'n1\', 3, 1), (\'notes\', \'n2\', 5, 0)');
      driver.exec(
        'INSERT INTO _log (seq, "table", id, op, client, at) VALUES (3, \'notes\', \'n1\', \'delete\', \'dev-1\', 1000), (5, \'notes\', \'n2\', \'put\', \'dev-1\', 2000)',
      );

      let clock = 5000;
      const space = createSpace(driver, schema, { now: () => clock, retention: 1000 });
      space.migrate();

      // Legacy _log is dropped while tombstone timestamp, space id, client acks, and live rows stay intact.
      expect(
        driver.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_log'"),
      ).toEqual([]);
      expect(space.space()).toBe("legacy-space");
      expect(
        driver.exec('SELECT id, deleted, deleted_at FROM _changes ORDER BY seq'),
      ).toEqual([
        { id: "n1", deleted: 1, deleted_at: 1000 },
        { id: "n2", deleted: 0, deleted_at: null },
      ]);
      // Replaying seq <= 2 from dev-1 is still deduplicated via _clients.
      const replayed = space.sync(
        {
          protocol: 2,
          client: "dev-1",
          cursor: 5,
          space: "legacy-space",
          writes: [put(2, "n3", { owner: "ann", title: "duplicate" })],
        },
        undefined,
      );
      expect(replayed.acked).toBe(2);
      expect(driver.exec("SELECT id FROM notes ORDER BY id")).toEqual([{ id: "n2" }]);
      // Expired tombstone n1 (deleted_at 1000 < 5000 - 1000) compacts and advances horizon to 3.
      expect(space.compact()).toBe(3);
    });

    test("a server table created with a rowid is rebuilt keyed without one on the next migrate, and every row, index, seq and cursor is kept", () => {
      const driver = bunSqlite(":memory:");
      driver.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL DEFAULT 'untitled', author TEXT)");
      driver.exec("CREATE TABLE grants (id TEXT PRIMARY KEY, reader TEXT NOT NULL, note TEXT NOT NULL)");
      driver.exec("ALTER TABLE notes ADD COLUMN retired TEXT");
      driver.exec("CREATE INDEX notes_owner ON notes (owner, title) WHERE owner IS NOT NULL");
      driver.exec('CREATE TABLE _changes ("table" TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER, PRIMARY KEY ("table", id))');
      driver.exec("CREATE INDEX _changes_seq ON _changes (seq)");
      driver.exec("CREATE TABLE _clients (client TEXT PRIMARY KEY, seq INTEGER NOT NULL)");
      driver.exec("CREATE TABLE _meta (key TEXT PRIMARY KEY, value)");
      driver.exec("INSERT INTO _meta (key, value) VALUES ('space', 'kept'), ('head', 0), ('horizon', 0), ('compacted_at', 0), ('compacted_to', 0), ('lean_from', 0)");
      driver.exec("INSERT INTO _clients (client, seq) VALUES ('dev-1', 2)");
      driver.exec("INSERT INTO notes (id, owner, title, retired) VALUES ('n2', 'ann', 'two', 'x'), ('n3', 'ann', 'three', NULL)");
      driver.exec(
        'INSERT INTO _changes ("table", id, seq, deleted, deleted_at) VALUES (\'notes\', \'n1\', 3, 1, 1000), (\'notes\', \'n2\', 4, 0, NULL), (\'notes\', \'n3\', 5, 0, NULL)',
      );
      const tables = ["notes", "grants", "_changes", "_clients", "_meta"];
      const contents = () =>
        tables.map((name) => driver.exec(`SELECT * FROM ${name} ORDER BY 1, 2`).filter((row) => row.key !== "server_schema"));
      const before = contents();

      const space = createSpace(driver, schema);
      space.migrate();

      expect(tables.map((name) => driver.exec(`PRAGMA table_list(${name})`)[0]!.wr)).toEqual([1, 1, 1, 1, 1]);
      expect(contents()).toEqual(before);
      expect(driver.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name")).toEqual([
        { name: "_changes_deleted_at" },
        { name: "_changes_seq" },
        { name: "notes_owner" },
      ]);
      expect(driver.exec("INSERT INTO notes (id, owner) VALUES ('n4', 'bo') RETURNING title")).toEqual([{ title: "untitled" }]);
      driver.exec("DELETE FROM notes WHERE id = 'n4'");
      expect(space.space()).toBe("kept");
      const delta = space.sync({ protocol: 2, client: "dev-1", cursor: 4, space: "kept", writes: [] }, undefined);
      expect(delta.snapshot).toBe(false);
      expect(delta.acked).toBe(2);
      expect(delta.rows.map((row) => row.id)).toEqual(["n3"]);
    });

    test("a table with a rowid that another table's foreign key names keeps it, so the rebuild cannot cascade a delete", () => {
      const driver = bunSqlite(":memory:");
      driver.exec("PRAGMA foreign_keys = ON");
      driver.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, author TEXT)");
      driver.exec(
        "CREATE TABLE grants (id TEXT PRIMARY KEY, reader TEXT NOT NULL, note TEXT NOT NULL REFERENCES Notes(id) ON DELETE CASCADE)",
      );
      driver.exec("INSERT INTO notes (id, owner, title) VALUES ('n1', 'ann', 'one')");
      driver.exec("INSERT INTO grants (id, reader, note) VALUES ('g1', 'bo', 'n1')");

      createSpace(driver, schema).migrate();

      expect(["notes", "grants"].map((name) => driver.exec(`PRAGMA table_list(${name})`)[0]!.wr)).toEqual([0, 1]);
      expect(driver.exec("SELECT id, note FROM grants")).toEqual([{ id: "g1", note: "n1" }]);
      expect(() => driver.exec("INSERT INTO grants (id, reader, note) VALUES ('g2', 'bo', 'nope')")).toThrow(/FOREIGN KEY/);
    });

    test("a rebuild stopped partway keeps the tables it finished, and the next migrate rebuilds the rest", () => {
      const sqlite = bunSqlite(":memory:");
      sqlite.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, author TEXT)");
      sqlite.exec('CREATE TABLE _changes ("table" TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER, PRIMARY KEY ("table", id))');
      sqlite.exec("INSERT INTO notes (id, owner, title) VALUES ('n1', 'ann', 'one')");
      sqlite.exec("INSERT INTO _changes (\"table\", id, seq) VALUES ('notes', 'n1', 1)");
      let limited = true;
      const driver: SqlDriver = {
        exec(sql, params) {
          if (limited && sql.startsWith('INSERT INTO "_rebuild__changes"')) throw new Error("Exceeded allowed rows written");
          return sqlite.exec(sql, params);
        },
        transaction: (fn) => sqlite.transaction(fn),
      };
      const space = createSpace(driver, schema);
      const shapes = () => ["notes", "_changes"].map((name) => sqlite.exec(`PRAGMA table_list(${name})`)[0]!.wr);

      expect(() => space.migrate()).toThrow(/rows written/);
      expect(shapes()).toEqual([1, 0]);

      limited = false;
      space.migrate();
      expect(shapes()).toEqual([1, 1]);
      expect(sqlite.exec('SELECT "table", id, seq FROM _changes')).toEqual([{ table: "notes", id: "n1", seq: 1 }]);
    });
  });
});
