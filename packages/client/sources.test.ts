import { afterEach, describe, expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { bunSqlite } from "../bun-sqlite/src/index.ts";
import { createSpace, defineSchema, handleSync, type SqlDriver } from "../core/src/index.ts";
import { createSyncSources } from "./src/index.ts";

const schema = defineSchema({
  tables: {
    notes: sqliteTable("notes", {
      id: text("id").primaryKey(),
      owner: text("owner").notNull(),
      title: text("title").notNull(),
    }),
  },
  sources: { notes: "owner" },
});

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

/** Servers answered in-process by host name, each with the bearer it was last sent. */
function servers(...names: string[]) {
  const spaces = new Map(
    names.map((name) => {
      const space = createSpace(bunSqlite(":memory:"), schema);
      space.migrate();
      return [name, { space, down: false, bearer: "" }];
    }),
  );
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const server = spaces.get(new URL(request.url).hostname)!;
    if (server.down) throw new Error("unreachable");
    server.bearer = request.headers.get("authorization") ?? "";
    return handleSync(server.space, request);
  }) as typeof globalThis.fetch;
  return { spaces, fetch };
}

class NoSocket extends EventTarget {
  static OPEN = 1;
  readyState = 0;
  send() {}
  close() {}
}

function device(fetch: typeof globalThis.fetch) {
  const db = bunSqlite(":memory:");
  const sources = createSyncSources({
    driver: db,
    schema,
    fetch,
    WebSocket: NoSocket as unknown as typeof WebSocket,
    token: (source) => `token-for-${source.id}`,
  });
  sources.migrate();
  cleanup.push(() => sources.stop());
  return { db, sources };
}

const insert = (db: SqlDriver, id: string, owner: string) =>
  db.exec("INSERT INTO notes (id, owner, title) VALUES (?, ?, ?)", [id, owner, id]);
const ids = (db: SqlDriver) => db.exec("SELECT id FROM notes ORDER BY id").map((row) => row.id);
const ANN = { id: "ann", endpoint: "http://ann" };
const BOB = { id: "bob", endpoint: "http://bob" };

describe("createSyncSources", () => {
  test("each source syncs with its own server under its own token", async () => {
    const { spaces, fetch } = servers("ann", "bob");
    const { db, sources } = device(fetch);
    await sources.set([ANN, BOB]);
    insert(db, "a1", "ann");
    insert(db, "b1", "bob");
    await Promise.all([sources.sync("ann"), sources.sync("bob")]);

    expect(
      spaces
        .get("ann")!
        .space.dump()
        .notes!.map((row) => row.id),
    ).toEqual(["a1"]);
    expect(
      spaces
        .get("bob")!
        .space.dump()
        .notes!.map((row) => row.id),
    ).toEqual(["b1"]);
    expect(spaces.get("ann")!.bearer).toBe("Bearer token-for-ann");
    expect(spaces.get("bob")!.bearer).toBe("Bearer token-for-bob");
  });

  test("a server that is down fails only its own source", async () => {
    const { spaces, fetch } = servers("ann", "bob");
    const { db, sources } = device(fetch);
    await sources.set([ANN, BOB]);
    spaces.get("bob")!.down = true;
    insert(db, "a1", "ann");
    insert(db, "b1", "bob");

    await sources.sync("ann");
    await expect(sources.sync("bob")).rejects.toThrow("unreachable");
    const status = sources.status();
    expect([status.ann!.pending, status.ann!.lastError]).toEqual([0, null]);
    expect([status.bob!.pending, status.bob!.lastError]).toEqual([1, "unreachable"]);
  });

  test("a source no longer listed loses its rows on the device and keeps them on its server", async () => {
    const { spaces, fetch } = servers("ann", "bob");
    const { db, sources } = device(fetch);
    await sources.set([ANN, BOB]);
    insert(db, "a1", "ann");
    insert(db, "b1", "bob");
    await Promise.all([sources.sync("ann"), sources.sync("bob")]);

    const changed: string[][] = [];
    sources.onChange((tables) => changed.push([...tables]));
    await sources.set([ANN]);
    expect(ids(db)).toEqual(["a1"]);
    expect(changed).toEqual([["notes"]]);
    expect(
      spaces
        .get("bob")!
        .space.dump()
        .notes!.map((row) => row.id),
    ).toEqual(["b1"]);
  });

  test("a write to a source the device does not sync waits until that source is set", async () => {
    const { spaces, fetch } = servers("ann", "bob");
    const { db, sources } = device(fetch);
    await sources.set([ANN]);
    insert(db, "b1", "bob");
    await sources.sync("ann");
    expect(spaces.get("bob")!.space.dump().notes).toEqual([]);

    await sources.set([ANN, BOB]);
    await sources.sync("bob");
    expect(
      spaces
        .get("bob")!
        .space.dump()
        .notes!.map((row) => row.id),
    ).toEqual(["b1"]);
  });
});
