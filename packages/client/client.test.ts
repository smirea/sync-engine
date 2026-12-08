import { afterEach, describe, expect, jest, test } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { bunSqlite } from "../bun-sqlite/src/index.ts";
import {
  bearerToken,
  createSpace,
  defineSchema,
  handleSync,
  seriesOf,
  type Commit,
  type SqlDriver,
  type SyncRequest,
  type SyncResponse,
} from "../core/src/index.ts";
import {
  createSyncClient,
  QuotaCooldownError,
  type SyncClient,
  type SyncClientOptions,
  type SyncStatus,
} from "./src/index.ts";

const schema = defineSchema({
  tables: {
    notes: sqliteTable("notes", {
      id: text("id").primaryKey(),
      title: text("title").notNull(),
      done: integer("done").notNull().default(0),
    }),
    tags: sqliteTable("tags", { id: text("id").primaryKey(), label: text("label").notNull() }),
  },
});

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).toReversed()) fn();
  jest.useRealTimers();
});

/** A space answered in-process: `fetch` hands each request to `handleSync`, so no port or network is involved. */
function server(options: { pageSize?: number; authorize?: (request: Request) => boolean } = {}) {
  const commits: Commit[] = [];
  const space = createSpace(bunSqlite(":memory:"), schema, {
    pageSize: options.pageSize,
    onCommit: (commit) => commits.push(commit),
  });
  space.migrate();
  /** What the server sends a revision 1 reader's socket for its latest commit. */
  const live = () => space.live(commits.at(-1)!, { rev: 1, client: "reader" })!;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (options.authorize && !options.authorize(request))
      return new Response("unauthorized", { status: 401 });
    return handleSync(space, request);
  }) as typeof globalThis.fetch;
  return { space, fetch, live };
}

/** WebSockets that open, deliver and close only when a test says so. */
function sockets() {
  const created: Stub[] = [];
  class Stub extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    sent: string[] = [];
    constructor() {
      super();
      created.push(this);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
    open() {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }
    message(data: string) {
      this.dispatchEvent(new MessageEvent("message", { data }));
    }
  }
  return { Socket: Stub as unknown as typeof WebSocket, created };
}

function peer(fetch: typeof globalThis.fetch, extra: Partial<SyncClientOptions> = {}) {
  const db = bunSqlite(":memory:");
  const client = createSyncClient({
    driver: db,
    schema,
    endpoint: "http://sync.test",
    fetch,
    WebSocket: sockets().Socket,
    ...extra,
  });
  client.migrate();
  cleanup.push(() => client.stop());
  return {
    db,
    client,
    rows: () => db.exec("SELECT * FROM notes ORDER BY id"),
    nextChange: () =>
      new Promise<ReadonlySet<string>>((resolve) => {
        const off = client.onChange((tables) => {
          off();
          resolve(tables);
        });
      }),
  };
}

const settled = (client: SyncClient) =>
  new Promise<SyncStatus>((resolve) => {
    const off = client.onStatus((status) => {
      off();
      resolve(status);
    });
  });

const insert = (db: SqlDriver, id: string, title: string) =>
  db.exec("INSERT INTO notes (id, title) VALUES (?, ?)", [id, title]);

describe("createSyncClient", () => {
  test("a server older than spaces keeps a client in deltas after its first snapshot", async () => {
    const { fetch } = server();
    const responses: SyncResponse[] = [];
    // A server from before spaces drops the request's `space` and `rev` as unknown keys and never sends a space.
    const older = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { space: _sent, rev: _rev, ...request } = JSON.parse(String(init!.body));
      const reply = await fetch(input, { ...init, body: JSON.stringify(request) });
      const { space: _answered, ...response } = (await reply.json()) as SyncResponse;
      responses.push(response);
      return Response.json(response, { status: reply.status });
    }) as typeof fetch;
    const a = peer(older);
    const b = peer(older);

    insert(a.db, "n1", "one");
    await a.client.sync();
    await b.client.sync();
    insert(b.db, "n2", "two");
    await b.client.sync();
    a.db.exec("UPDATE notes SET title = 'edited' WHERE id = 'n1'");
    await a.client.sync();
    await b.client.sync();
    await b.client.sync();

    expect(responses.map((response) => response.snapshot)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(b.rows().map((row) => [row.id, row.title])).toEqual([
      ["n1", "edited"],
      ["n2", "two"],
    ]);
    expect(b.client.status().cursor).toBe(3);
  });

  test("a paged snapshot runs in one sync and reports the rows applied so far", async () => {
    const { fetch } = server({ pageSize: 2 });
    const a = peer(fetch);
    for (let i = 1; i <= 5; i++) insert(a.db, `n${i}`, `note ${i}`);
    await a.client.sync();

    const seen: (SyncStatus["snapshot"] | "done")[] = [];
    const pages: (SyncRequest & { protocol: 2 })[] = [];
    const watching = (async (input: RequestInfo | URL, init?: RequestInit) => {
      pages.push(JSON.parse(String(init?.body)) as SyncRequest & { protocol: 2 });
      const response = await fetch(input, init);
      seen.push(c.client.status().snapshot ?? "done");
      return response;
    }) as typeof fetch;
    const c = peer(watching);
    const changed = c.nextChange();
    const last = await c.client.sync();
    expect(pages.map((page) => [page.cursor, page.after?.id ?? null, page.writes.length])).toEqual([
      [0, null, 0],
      [0, "n2", 0],
      [0, "n4", 0],
    ]);
    expect(seen).toEqual(["done", { rows: 2 }, { rows: 4 }]);
    expect({ snapshot: last.snapshot, next: last.next, head: last.head }).toEqual({
      snapshot: true,
      next: null,
      head: 5,
    });
    expect(await changed).toEqual(new Set(["notes"]));
    expect(c.rows().map((r) => r.id)).toEqual(["n1", "n2", "n3", "n4", "n5"]);
    expect(c.client.status()).toMatchObject({
      syncing: false,
      pending: 0,
      cursor: 5,
      snapshot: null,
    });
  });

  test("a page that fails after a committed page still reports the committed tables", async () => {
    const { fetch } = server({ pageSize: 2 });
    const a = peer(fetch);
    insert(a.db, "n1", "one");
    insert(a.db, "n2", "two");
    a.db.exec("INSERT INTO tags (id, label) VALUES ('t1', 'red'), ('t2', 'blue')");
    await a.client.sync();

    let calls = 0;
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      if (calls === 2) throw new Error("page 2 lost");
      return fetch(input, init);
    }) as typeof fetch;
    const c = peer(flaky);
    await expect(c.client.sync()).rejects.toThrow("page 2 lost");
    expect(c.rows().map((r) => r.id)).toEqual(["n1", "n2"]);
    expect(c.client.status().snapshot).toEqual({ rows: 2 });

    const changed = c.nextChange();
    await c.client.sync();
    expect(await changed).toEqual(new Set(["notes", "tags"]));
    expect(c.db.exec("SELECT id FROM tags ORDER BY id")).toEqual([{ id: "t1" }, { id: "t2" }]);
    expect(c.client.status().snapshot).toBeNull();
  });

  test("overlapping syncs run one after another, and the calls queued behind a run share one sync", async () => {
    const { fetch } = server();
    const calls: { start: number; end: number }[] = [];
    let clock = 0;
    const recording = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = { start: ++clock, end: 0 };
      calls.push(call);
      const response = await fetch(input, init);
      call.end = ++clock;
      return response;
    }) as typeof fetch;
    const a = peer(recording);

    insert(a.db, "n1", "first");
    const resolved: string[] = [];
    const first = a.client.sync().then((response) => (resolved.push("first"), response));
    insert(a.db, "n2", "second");
    const second = a.client.sync().then((response) => (resolved.push("second"), response));
    const third = a.client.sync().then((response) => (resolved.push("third"), response));
    expect(a.client.status().syncing).toBe(true);

    expect((await first).acked).toBe(1);
    expect((await second).acked).toBe(2);
    expect(await third).toBe(await second);
    expect(resolved).toEqual(["first", "second", "third"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.end).toBeLessThan(calls[1]!.start);
    expect(a.client.status().syncing).toBe(false);
  });

  test("a 401 rejects the sync, keeps the outbox and marks the client unauthorized", async () => {
    const { fetch } = server({ authorize: (request) => bearerToken(request) === "secret" });
    const wrong = peer(fetch, { token: "wrong" });
    insert(wrong.db, "n1", "kept");
    await expect(wrong.client.sync()).rejects.toThrow("401");
    expect(wrong.client.status()).toMatchObject({ pending: 1, cursor: 0, unauthorized: true });

    const right = peer(fetch, { token: "secret" });
    insert(right.db, "n2", "sent");
    expect((await right.client.sync()).acked).toBe(1);
    expect(right.client.status()).toMatchObject({ pending: 0, unauthorized: false });
  });

  test("after a 401 nothing syncs on its own until start or sync", async () => {
    jest.useFakeTimers();
    let requests = 0;
    const refused = peer(
      (async () => {
        requests++;
        return new Response("unauthorized", { status: 401 });
      }) as unknown as typeof fetch,
      { token: "expired", maxBackoff: 20 },
    );
    let status = settled(refused.client);
    refused.client.start();
    jest.advanceTimersByTime(20);
    expect((await status).unauthorized).toBe(true);
    expect(requests).toBe(1);

    insert(refused.db, "n1", "waits");
    refused.client.markDirty();
    jest.advanceTimersByTime(60_000);
    expect(requests).toBe(1);

    await expect(refused.client.sync()).rejects.toThrow("401");
    expect(requests).toBe(2);
    status = settled(refused.client);
    refused.client.start();
    await status;
    expect(requests).toBe(3);
  });

  /** A server whose requests are noted by how their body was encoded; `reads` says whether it takes gzip. */
  function encodings(reads: { gzip: boolean }) {
    const { space, fetch } = server();
    const seen: (string | null)[] = [];
    const noting = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const encoding = request.headers.get("content-encoding");
      seen.push(encoding);
      if (encoding && !reads.gzip) return Response.json({ error: "body is not JSON" }, { status: 400 });
      return fetch(request);
    }) as typeof globalThis.fetch;
    return { space, seen, fetch: noting };
  }
  const long = (word: string) => word.repeat(400);

  test("a push of a kilobyte or more goes up gzipped and lands as written, and a smaller one goes up as it is", async () => {
    const { space, seen, fetch } = encodings({ gzip: true });
    const a = peer(fetch);
    insert(a.db, "n1", long("oat "));
    await a.client.sync();
    insert(a.db, "n2", "short");
    await a.client.sync();
    expect(seen).toEqual(["gzip", null]);
    expect(space.dump().notes).toEqual([
      { id: "n1", title: long("oat "), done: 0 },
      { id: "n2", title: "short", done: 0 },
    ]);
  });

  test("a server that cannot read a gzipped push is sent it again as it is, and nothing gzipped for the rest of the run", async () => {
    const { space, seen, fetch } = encodings({ gzip: false });
    const a = peer(fetch);
    insert(a.db, "n1", long("oat "));
    await a.client.sync();
    insert(a.db, "n2", long("rye "));
    await a.client.sync();
    expect(seen).toEqual(["gzip", null, null]);
    expect(space.dump().notes!.map((note) => note.id)).toEqual(["n1", "n2"]);
    expect(a.client.status().pending).toBe(0);
  });

  test("keeps the last writes the server refused, newest first", async () => {
    const reply = (rejected: SyncResponse["rejected"]): SyncResponse => ({
      head: 0,
      acked: 2,
      rejected,
      snapshot: false,
      rows: [],
      next: null,
    });
    const answers = [
      reply([{ seq: 1, table: "notes", id: "a", reason: "first" }]),
      reply([{ seq: 2, table: "notes", id: "b", reason: "second" }]),
    ];
    const client = peer((async () => Response.json(answers.shift())) as unknown as typeof fetch);
    await client.client.sync();
    await client.client.sync();
    expect(client.client.status().rejected.map((r) => r.reason)).toEqual(["second", "first"]);
  });

  test("a head above the cursor on the live socket makes a started client pull", async () => {
    const { fetch } = server();
    const live = sockets();
    const a = peer(fetch);
    const b = peer(fetch, { WebSocket: live.Socket });
    b.client.start();
    const opened = settled(b.client);
    live.created[0]!.open();
    await opened;

    insert(a.db, "n1", "live");
    await a.client.sync();
    const changed = b.nextChange();
    live.created[0]!.message(JSON.stringify({ head: 1 }));
    expect(await changed).toEqual(new Set(["notes"]));
    expect(b.rows()).toEqual([{ id: "n1", title: "live", done: 0 }]);
  });

  test("a started client whose socket never opens still pulls on every maxBackoff tick", async () => {
    const { fetch } = server();
    const a = peer(fetch);
    insert(a.db, "n1", "while dead");
    await a.client.sync();

    jest.useFakeTimers();
    const b = peer(fetch, { maxBackoff: 250 });
    b.client.start();
    const changed = b.nextChange();
    jest.advanceTimersByTime(250);
    expect(await changed).toEqual(new Set(["notes"]));
    expect(b.rows()).toEqual([{ id: "n1", title: "while dead", done: 0 }]);
    expect(b.client.status().live).toBe(false);
  });

  test("beforePush runs before a sync that sends writes, and its throw keeps the writes for the retry", async () => {
    const { fetch, space } = server();
    let fail = true;
    let calls = 0;
    const a = peer(fetch, {
      beforePush: async () => {
        calls++;
        if (fail) throw new Error("upload the files first");
      },
    });
    await a.client.sync();
    expect(calls).toBe(0);
    insert(a.db, "n1", "needs a file");
    await expect(a.client.sync()).rejects.toThrow("upload the files first");
    expect(a.client.status().pending).toBe(1);
    fail = false;
    await a.client.sync();
    expect(calls).toBe(2);
    expect(space.dump().notes!.map((row) => row.id)).toEqual(["n1"]);
  });

  test("reset refuses while the loop runs, and clears the status it leaves", async () => {
    const { fetch } = server();
    const a = peer(fetch);
    insert(a.db, "n1", "one");
    await a.client.sync();
    a.client.start();
    await expect(a.client.reset()).rejects.toThrow();
    a.client.stop();
    await a.client.reset();
    expect(a.rows()).toEqual([]);
    expect(a.client.status()).toMatchObject({
      pending: 0,
      cursor: 0,
      lastError: null,
      unauthorized: false,
      pausedUntil: null,
      rejected: [],
    });
  });

  test("a quota 503 persists Retry-After across restarts, gates all triggers, and resumes after cooldown", async () => {
    const db = bunSqlite(":memory:");
    const clock = { now: Date.UTC(2026, 11, 6, 20, 0, 0) };
    let requests = 0;
    const { fetch: okFetch } = server();
    let mode: "quota-seconds" | "quota-date" | "quota-malformed" | "ok" = "quota-seconds";
    const controlled = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests++;
      if (mode === "quota-seconds") {
        return new Response("tripped", {
          status: 503,
          headers: { "Retry-After": "120", "X-Quota-Tripped": "2026-12-06" },
        });
      }
      if (mode === "quota-date") {
        const until = new Date(clock.now + 300_000).toUTCString();
        return new Response("tripped", {
          status: 503,
          headers: { "Retry-After": until, "X-Quota-Tripped": "2026-12-06" },
        });
      }
      if (mode === "quota-malformed") {
        return new Response("tripped", {
          status: 503,
          headers: { "Retry-After": "not-a-date", "X-Quota-Tripped": "2026-12-06" },
        });
      }
      return okFetch(input, init);
    }) as typeof fetch;

    const make = () => {
      const c = createSyncClient({
        driver: db,
        schema,
        endpoint: "http://sync.test",
        fetch: controlled,
        WebSocket: sockets().Socket,
        now: () => clock.now,
        cooldownJitterMs: () => 0,
      });
      c.migrate();
      cleanup.push(() => c.stop());
      return c;
    };

    const first = make();
    insert(db, "n1", "keep me");
    await expect(first.sync()).rejects.toThrow(QuotaCooldownError);
    expect(requests).toBe(1);
    expect(first.status().pausedUntil).toBe(clock.now + 120_000);
    expect(first.status().pending).toBe(1);

    // Manual sync during cooldown hits zero network calls and preserves outbox.
    await expect(first.sync()).rejects.toThrow(QuotaCooldownError);
    expect(requests).toBe(1);
    first.stop();

    // Cold restart on the same DB reads persisted not_before and still blocks.
    const restarted = make();
    expect(restarted.status().pausedUntil).toBe(clock.now + 120_000);
    await expect(restarted.sync()).rejects.toThrow(QuotaCooldownError);
    expect(requests).toBe(1);

    // Once clock passes notBefore, sync resumes and pushes the preserved outbox.
    clock.now += 120_000;
    mode = "ok";
    const ok = await restarted.sync();
    expect(requests).toBe(2);
    expect(ok.acked).toBe(1);
    expect(restarted.status()).toMatchObject({ pending: 0, pausedUntil: null, lastError: null });

    // HTTP-date Retry-After parses accurately.
    mode = "quota-date";
    await expect(restarted.sync()).rejects.toThrow(QuotaCooldownError);
    expect(restarted.status().pausedUntil).toBe(clock.now + 300_000);

    // Malformed Retry-After with X-Quota-Tripped falls back to next UTC midnight.
    clock.now += 300_000;
    mode = "quota-malformed";
    await expect(restarted.sync()).rejects.toThrow(QuotaCooldownError);
    expect(restarted.status().pausedUntil).toBe(Date.UTC(2026, 11, 7, 0, 0, 0));
  });

  test("resume lifts a quota pause before Retry-After and across restarts", async () => {
    const db = bunSqlite(":memory:");
    const clock = { now: Date.UTC(2026, 11, 6, 20, 0, 0) };
    const { fetch: okFetch } = server();
    let tripped = true;
    const controlled = (async (input: RequestInfo | URL, init?: RequestInit) =>
      tripped
        ? new Response("tripped", {
            status: 503,
            headers: { "Retry-After": "3600", "X-Quota-Tripped": "2026-12-06" },
          })
        : okFetch(input, init)) as typeof fetch;
    const make = () => {
      const c = createSyncClient({
        driver: db,
        schema,
        endpoint: "http://sync.test",
        fetch: controlled,
        WebSocket: sockets().Socket,
        now: () => clock.now,
        cooldownJitterMs: () => 0,
      });
      c.migrate();
      cleanup.push(() => c.stop());
      return c;
    };

    const client = make();
    insert(db, "n1", "keep me");
    await expect(client.sync()).rejects.toThrow(QuotaCooldownError);
    tripped = false;
    client.resume();
    expect(client.status().pausedUntil).toBeNull();
    expect((await client.sync()).acked).toBe(1);
    client.stop();

    expect(make().status().pausedUntil).toBeNull();
  });

  test("an ordinary 503 without Retry-After or X-Quota-Tripped does not enter persistent cooldown", async () => {
    let calls = 0;
    const flaky = peer((async () => {
      calls++;
      return new Response("down", { status: 503 });
    }) as unknown as typeof fetch);
    await expect(flaky.client.sync()).rejects.toThrow("503");
    expect(flaky.client.status().pausedUntil).toBeNull();
    await expect(flaky.client.sync()).rejects.toThrow("503");
    expect(calls).toBe(2);
  });

  test("an open socket never polls on a timer, pings at pingInterval, and drops when a ping goes unanswered", async () => {
    jest.useFakeTimers();
    const { fetch, space } = server();
    let requests = 0;
    const counting = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests++;
      return fetch(input, init);
    }) as typeof fetch;
    const a = peer(fetch);
    insert(a.db, "n1", "seed");
    await a.client.sync();

    const live = sockets();
    const b = peer(counting, { WebSocket: live.Socket, maxBackoff: 100, pingInterval: 30_000 });
    await b.client.sync();
    expect(requests).toBe(1);

    b.client.start();
    live.created[0]!.open();
    live.created[0]!.message(JSON.stringify({ head: space.head(), space: space.space() }));

    // Advance one hour while answering every 30 s ping: zero HTTP polls and pings stay on pingInterval, not maxBackoff.
    for (let i = 0; i < 120; i++) {
      jest.advanceTimersByTime(30_000);
      expect(live.created[0]!.sent).toHaveLength(i + 1);
      expect(live.created[0]!.sent.at(-1)).toBe("ping");
      live.created[0]!.message("pong");
    }
    expect(requests).toBe(1);

    // An unanswered ping drops the dead socket within pongTimeout and opens a replacement.
    jest.advanceTimersByTime(30_000);
    expect(live.created[0]!.sent).toHaveLength(121);
    jest.advanceTimersByTime(10_000);
    expect(live.created[0]!.readyState).toBe(3);
    jest.advanceTimersByTime(100);
    expect(live.created).toHaveLength(2);
  });

  test("a live greeting with the current head and space skips a pull on open, while a newer head or space pulls", async () => {
    jest.useFakeTimers();
    const { fetch, space } = server();
    let requests = 0;
    const counting = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests++;
      return fetch(input, init);
    }) as typeof fetch;
    const a = peer(fetch);
    insert(a.db, "n1", "initial");
    await a.client.sync();

    const live = sockets();
    const b = peer(counting, { WebSocket: live.Socket });
    await b.client.sync();
    expect(requests).toBe(1);

    // Warm connect at current (head, space): greeting suppresses the fallback pull.
    b.client.start();
    live.created[0]!.open();
    live.created[0]!.message(JSON.stringify({ head: space.head(), space: space.space() }));
    jest.advanceTimersByTime(5_000);
    expect(requests).toBe(1);

    // A different space on a later greeting forces a pull immediately.
    const pulled = settled(b.client);
    live.created[0]!.message(JSON.stringify({ head: space.head(), space: "other-space" }));
    await pulled;
    expect(requests).toBe(2);

    // An older server that sends no greeting on open still falls back to a pull after 1 s.
    live.created[0]!.dispatchEvent(new Event("close"));
    const reconnected = settled(b.client);
    jest.advanceTimersByTime(1_000);
    // The reconnect attempt triggers its own fallback pull; settle it before testing the open greeting grace.
    await reconnected;
    const beforeOpen = requests;
    live.created[1]!.open();
    const graced = settled(b.client);
    jest.advanceTimersByTime(1_000);
    await graced;
    expect(requests).toBe(beforeOpen + 1);
  });

  test("a head nudge heard mid-sync does not queue a redundant empty pull when the sync reaches that head", async () => {
    const { fetch, space } = server();
    const live = sockets();
    let requests = 0;
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const gated = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests++;
      const response = await fetch(input, init);
      if (requests === 1) {
        // Simulate server broadcasting the new head over WS before the HTTP response lands on the writer.
        live.created[0]!.message(JSON.stringify({ head: space.head() }));
        reached.resolve();
        await gate.promise;
      }
      return response;
    }) as typeof fetch;

    const a = peer(gated, { WebSocket: live.Socket });
    a.client.start();
    insert(a.db, "n1", "mine");
    live.created[0]!.open();
    await reached.promise;
    const done = settled(a.client);
    gate.resolve();
    await done;
    await Promise.resolve();
    expect(requests).toBe(1);
    expect(a.client.status().cursor).toBe(1);
  });

  test("changes on the live socket that start at the cursor are applied without a request, and others are pulled", async () => {
    const { fetch, live, space } = server();
    let requests = 0;
    const counting = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests++;
      return fetch(input, init);
    }) as typeof fetch;
    const a = peer(fetch);
    insert(a.db, "n1", "one");
    await a.client.sync();
    const socket = sockets();
    const b = peer(counting, { WebSocket: socket.Socket });
    await b.client.sync();
    b.client.start();
    socket.created[0]!.open();
    socket.created[0]!.message(JSON.stringify({ head: space.head(), space: space.space() }));

    a.db.exec("UPDATE notes SET title = 'edited' WHERE id = 'n1'");
    await a.client.sync();
    const changed = b.nextChange();
    socket.created[0]!.message(live());
    expect(await changed).toEqual(new Set(["notes"]));
    expect(b.rows()).toEqual([{ id: "n1", title: "edited", done: 0 }]);
    expect(b.client.status().cursor).toBe(space.head());
    expect(requests).toBe(1);

    // The socket missed one commit, so the next message starts past the cursor.
    insert(a.db, "n2", "two");
    await a.client.sync();
    a.db.exec("UPDATE notes SET done = 1 WHERE id = 'n2'");
    await a.client.sync();
    const pulled = settled(b.client);
    socket.created[0]!.message(live());
    await pulled;
    expect(requests).toBe(2);
    expect(b.rows()).toEqual(a.rows());
  });

  test("a series heard on the live socket is stored as the text its writer stored, and one that cannot be read is pulled", async () => {
    const { fetch, space } = server();
    let requests = 0;
    const counting = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests++;
      return fetch(input, init);
    }) as typeof fetch;
    const series = (first: number) =>
      JSON.stringify(Array.from({ length: 60 }, (_, n) => [first + n * 120, 60 + (n % 5)]));
    const a = peer(fetch);
    insert(a.db, "n1", "one");
    await a.client.sync();
    const socket = sockets();
    const b = peer(counting, { WebSocket: socket.Socket });
    await b.client.sync();
    b.client.start();
    socket.created[0]!.open();
    socket.created[0]!.message(JSON.stringify({ head: space.head(), space: space.space() }));
    const heard = (title: string) => {
      const from = space.head();
      a.db.exec("UPDATE notes SET title = ? WHERE id = 'n1'", [title]);
      return a.client.sync().then(() => ({ head: space.head(), from, rows: [] }));
    };

    const first = await heard(series(1_765_200_000));
    const changed = b.nextChange();
    socket.created[0]!.message(
      JSON.stringify({
        ...first,
        patches: [{ table: "notes", id: "n1", values: { title: seriesOf(series(1_765_200_000)) } }],
      }),
    );
    await changed;
    expect(b.rows()).toEqual([{ id: "n1", title: series(1_765_200_000), done: 0 }]);
    expect(requests).toBe(1);

    const second = await heard(series(1_765_300_000));
    const pulled = settled(b.client);
    socket.created[0]!.message(
      JSON.stringify({ ...second, patches: [{ table: "notes", id: "n1", values: { title: { s: [[1, 2], [3]] } } }] }),
    );
    await pulled;
    expect(b.rows()).toEqual([{ id: "n1", title: series(1_765_300_000), done: 0 }]);
    expect(requests).toBe(2);
  });

  test("changes heard on the live socket during a sync are applied when it settles, without another request", async () => {
    const { fetch, live, space } = server();
    const socket = sockets();
    let requests = 0;
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const a = peer(fetch);
    const gated = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      if (++requests === 2) {
        // Another device commits right after this push, and its changes reach the socket before the response.
        insert(a.db, "n2", "theirs");
        await a.client.sync();
        socket.created[0]!.message(live());
        reached.resolve();
        await gate.promise;
      }
      return response;
    }) as typeof fetch;
    const b = peer(gated, { WebSocket: socket.Socket });
    insert(a.db, "n0", "seed");
    await a.client.sync();
    await b.client.sync();
    b.client.start();
    socket.created[0]!.open();
    socket.created[0]!.message(JSON.stringify({ head: space.head(), space: space.space() }));

    insert(b.db, "n1", "mine");
    const pushed = b.client.sync();
    await reached.promise;
    gate.resolve();
    await pushed;
    expect(b.rows().map((row) => row.id)).toEqual(["n0", "n1", "n2"]);
    expect(b.client.status().cursor).toBe(space.head());
    expect(requests).toBe(2);
  });

  test("a socket that opens and greets during a sync starts no request for what that sync brings", async () => {
    const { fetch, space } = server();
    const socket = sockets();
    let requests = 0;
    const gate = Promise.withResolvers<void>();
    const gated = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests++;
      const response = await fetch(input, init);
      await gate.promise;
      return response;
    }) as typeof fetch;
    const a = peer(fetch);
    insert(a.db, "n1", "one");
    await a.client.sync();
    const b = peer(gated, { WebSocket: socket.Socket });
    b.client.start();
    const first = b.client.sync();
    socket.created[0]!.open();
    socket.created[0]!.message(JSON.stringify({ head: space.head(), space: space.space() }));
    gate.resolve();
    await first;
    expect(b.rows()).toEqual(a.rows());
    // An explicit sync runs behind anything the socket queued, so it is the second request only if nothing was.
    await b.client.sync();
    expect(requests).toBe(2);
  });

  test("wake probes an open up-to-date socket with a ping instead of firing an HTTP pull", async () => {
    jest.useFakeTimers();
    const { fetch, space } = server();
    let requests = 0;
    const counting = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests++;
      return fetch(input, init);
    }) as typeof fetch;
    const a = peer(fetch);
    insert(a.db, "n1", "one");
    await a.client.sync();

    const live = sockets();
    const b = peer(counting, { WebSocket: live.Socket, maxBackoff: 100, pingInterval: 30_000 });
    await b.client.sync();
    b.client.start();
    live.created[0]!.open();
    live.created[0]!.message(JSON.stringify({ head: space.head(), space: space.space() }));
    expect(requests).toBe(1);

    b.client.wake();
    expect(live.created[0]!.sent).toEqual(["ping"]);
    live.created[0]!.message("pong");
    jest.advanceTimersByTime(10_000);
    expect(requests).toBe(1);
  });
});
