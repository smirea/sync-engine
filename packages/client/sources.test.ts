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

  test("reconciles persisted sources on first set after a restart and drops omitted ones", async () => {
    const { spaces, fetch } = servers("ann", "bob");
    const db = bunSqlite(":memory:");
    const first = createSyncSources({
      driver: db,
      schema,
      fetch,
      WebSocket: NoSocket as unknown as typeof WebSocket,
      token: (source) => `token-for-${source.id}`,
    });
    first.migrate();
    await first.set([ANN, BOB]);
    insert(db, "a1", "ann");
    insert(db, "b1", "bob");
    await Promise.all([first.sync("ann"), first.sync("bob")]);
    first.stop();
    insert(db, "b2", "bob");

    // Simulate an app restart: a fresh SyncSources instance over the same database receives only ANN.
    const restarted = createSyncSources({
      driver: db,
      schema,
      fetch,
      WebSocket: NoSocket as unknown as typeof WebSocket,
      token: (source) => `token-for-${source.id}`,
    });
    cleanup.push(() => restarted.stop());
    restarted.migrate();
    const changed: string[][] = [];
    restarted.onChange((tables) => changed.push([...tables]));
    await restarted.set([ANN]);

    expect(ids(db)).toEqual(["a1"]);
    expect(changed).toEqual([["notes"]]);
    expect(db.exec("SELECT key FROM _meta WHERE key LIKE 'cursor:%'").map((r) => r.key)).toEqual([
      "cursor:ann",
    ]);
    expect(db.exec("SELECT id FROM _outbox WHERE source = 'bob'")).toEqual([]);
    expect(
      spaces
        .get("bob")!
        .space.dump()
        .notes!.map((row) => row.id),
    ).toEqual(["b1"]);
  });

  test("drains an in-flight sync before replacing a source endpoint", async () => {
    const { spaces, fetch: inner } = servers("ann-old", "ann-new");
    spaces
      .get("ann-old")!
      .space.write([{ table: "notes", id: "a1", op: "put", values: { owner: "ann", title: "old" } }]);
    spaces
      .get("ann-new")!
      .space.write([{ table: "notes", id: "a1", op: "put", values: { owner: "ann", title: "new" } }]);

    const oldStarted = Promise.withResolvers<void>();
    const releaseOld = Promise.withResolvers<void>();
    let newRequestedWhileOldInFlight = false;
    let oldDone = false;

    const gatedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const host = new URL(request.url).hostname;
      if (host === "ann-old") {
        oldStarted.resolve();
        await releaseOld.promise;
        const response = await inner(request);
        oldDone = true;
        return response;
      }
      if (!oldDone) newRequestedWhileOldInFlight = true;
      return inner(request);
    }) as typeof globalThis.fetch;

    const { db, sources } = device(gatedFetch);
    await sources.set([{ id: "ann", endpoint: "http://ann-old" }]);

    const inflight = sources.sync("ann");
    await oldStarted.promise;

    const moving = sources.set([{ id: "ann", endpoint: "http://ann-new" }]);
    // Give microtasks a turn so a non-draining implementation would open ann-new immediately.
    await Promise.resolve();
    releaseOld.resolve();

    await Promise.all([inflight, moving]);
    await sources.sync("ann");

    expect(newRequestedWhileOldInFlight).toBe(false);
    expect(db.exec("SELECT title FROM notes WHERE id = 'a1'")[0]?.title).toBe("new");
  });

  test("a quota 503 pauses only that source across restarts and clears when its endpoint changes", async () => {
    const { spaces, fetch: inner } = servers("ann", "bob", "bob-own");
    spaces
      .get("ann")!
      .space.write([{ table: "notes", id: "a1", op: "put", values: { owner: "ann", title: "a1" } }]);
    spaces
      .get("bob-own")!
      .space.write([{ table: "notes", id: "b1", op: "put", values: { owner: "bob", title: "own" } }]);

    let now = 1_796_587_200_000;
    const quotaFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).hostname === "bob") {
        return new Response(JSON.stringify({ ok: false, error: "quota_tripped" }), {
          status: 503,
          headers: { "Retry-After": "120", "X-Quota-Tripped": "2026-12-06" },
        });
      }
      return inner(request);
    }) as typeof globalThis.fetch;

    const db = bunSqlite(":memory:");
    const first = createSyncSources({
      driver: db,
      schema,
      fetch: quotaFetch,
      WebSocket: NoSocket as unknown as typeof WebSocket,
      now: () => now,
      cooldownJitterMs: () => 0,
    });
    first.migrate();
    await first.set([ANN, BOB]);

    await expect(first.sync("bob")).rejects.toThrow(/paused/i);
    // Ann is completely unaffected by Bob's quota cooldown.
    await first.sync("ann");
    expect(first.status().ann!.pausedUntil).toBeNull();
    expect(first.status().bob!.pausedUntil).toBe(now + 120_000);
    expect(ids(db)).toEqual(["a1"]);
    first.stop();

    // Restart preserves Bob's cooldown while Ann remains unpaused.
    const restarted = createSyncSources({
      driver: db,
      schema,
      fetch: quotaFetch,
      WebSocket: NoSocket as unknown as typeof WebSocket,
      now: () => now,
      cooldownJitterMs: () => 0,
    });
    cleanup.push(() => restarted.stop());
    restarted.migrate();
    await restarted.set([ANN, BOB]);
    expect(restarted.status().ann!.pausedUntil).toBeNull();
    expect(restarted.status().bob!.pausedUntil).toBe(now + 120_000);

    // Moving Bob to a fresh endpoint clears the old server's cooldown so it syncs immediately.
    await restarted.set([ANN, { id: "bob", endpoint: "http://bob-own" }]);
    expect(restarted.status().bob!.pausedUntil).toBeNull();
    await restarted.sync("bob");
    expect(ids(db)).toEqual(["a1", "b1"]);
  });
});
