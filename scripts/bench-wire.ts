/**
 * Measures what each sync operation costs end to end: HTTP requests and their body bytes (as JSON and as sent: the
 * client gzips a long push and the edge compresses JSON responses), live-socket bytes (as JSON and deflated, each
 * message on its own, which is what a socket that negotiated permessage-deflate sends at most), and the server's SQL
 * statements, rows returned and rows changed.
 * The rows Cloudflare bills, which count index entries, are measured under workerd by `scripts/bench-rows.ts`.
 * Two real sync clients talk to one in-process space through `handleSync` and a stub socket hub that sends what the
 * servers send: `bun scripts/bench-wire.ts [--json] [--rev1]`. With `--rev1` the server answers as it does a client
 * from before revision 2, which is sent series as text.
 */
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Database } from "bun:sqlite";
import { bunSqlite } from "../packages/bun-sqlite/src/index.ts";
import { createSyncClient, type SyncClient } from "../packages/client/src/index.ts";
import { compressed } from "../packages/cloudflare/src/compress.ts";
import {
  createSpace,
  defineSchema,
  handleSync,
  liveReader,
  type LiveReader,
  type Row,
  type Schema,
  type SqlDriver,
  type SqlValue,
} from "../packages/core/src/index.ts";

const WIDE_ROWS = 1500;
const NARROW_ROWS = 3000;
const SERIES_DAYS = 30;
const REV1 = Bun.argv.includes("--rev1");

const columns = {
  entries: {
    id: text("id").primaryKey(),
    day: text("day").notNull(),
    minute: integer("minute").notNull().default(720),
    food: text("food", { mode: "json" }).notNull().default({}),
    serving: text("serving", { mode: "json" }).notNull().default({}),
    section: text("section"),
    alterations: text("alterations", { mode: "json" }),
    created_at: text("created_at").notNull(),
    updated_at: text("updated_at").notNull(),
  },
  todos: {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    done: integer("done").notNull().default(0),
    position: integer("position").notNull().default(0),
    updated_at: text("updated_at").notNull(),
  },
  days: {
    id: text("id").primaryKey(),
    heart: text("heart", { mode: "json" }).notNull().default([]),
    stress: text("stress", { mode: "json" }).notNull().default([]),
    battery: text("battery", { mode: "json" }).notNull().default([]),
  },
};
const schema = defineSchema({
  tables: {
    entries: sqliteTable("entries", columns.entries),
    todos: sqliteTable("todos", columns.todos),
    days: sqliteTable("days", columns.days),
  },
});
/** The same tables after an app release added a column to `todos`. */
const grownSchema = defineSchema({
  tables: {
    entries: sqliteTable("entries", columns.entries),
    todos: sqliteTable("todos", { ...columns.todos, note: text("note") }),
    days: sqliteTable("days", columns.days),
  },
});

let seed = 7;
/** mulberry32, so every run measures the same rows. */
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const uuid = () =>
  "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () =>
    Math.floor(random() * 16).toString(16),
  );
const WORDS =
  "chicken breast grilled olive oil brown rice steamed broccoli greek yogurt oat milk almond butter whole wheat bread".split(
    " ",
  );
const words = (n: number) =>
  Array.from({ length: n }, () => WORDS[Math.floor(random() * WORDS.length)]).join(" ");
const stamp = () => new Date(1_780_000_000_000 + Math.floor(random() * 1e9)).toISOString();

/** About 1.5 KB of nutrition JSON, the shape a-better-me logs per food entry. */
const food = () =>
  JSON.stringify({
    id: uuid(),
    name: words(4),
    brand: words(2),
    nutrients: Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [String(200 + i), Math.round(random() * 5000) / 100]),
    ),
    servings: [
      { measure: "g", quantity: 100 },
      { measure: words(1), quantity: Math.round(random() * 400) },
    ],
    source: "usda",
  });

type Counters = {
  requests: number;
  requestBytes: number;
  requestSent: number;
  responseBytes: number;
  responseGzip: number;
  responseBrotli: number;
  socketMessages: number;
  socketBytes: number;
  socketDeflated: number;
  statements: number;
  rowsReturned: number;
  rowsChanged: number;
};
const zero = (): Counters => ({
  requests: 0,
  requestBytes: 0,
  requestSent: 0,
  responseBytes: 0,
  responseGzip: 0,
  responseBrotli: 0,
  socketMessages: 0,
  socketBytes: 0,
  socketDeflated: 0,
  statements: 0,
  rowsReturned: 0,
  rowsChanged: 0,
});
let counters = zero();
const bytes = (text: string) => new TextEncoder().encode(text).length;

function countingDriver(db: Database): SqlDriver {
  const changes = db.query<{ n: number }, []>("SELECT total_changes() AS n");
  return {
    exec(sql: string, params: SqlValue[] = []) {
      const before = changes.get()!.n;
      const rows = db.query<Row, SqlValue[]>(sql).all(...params);
      counters.statements++;
      counters.rowsReturned += rows.length;
      counters.rowsChanged += changes.get()!.n - before;
      return rows;
    },
    transaction: (fn) => db.transaction(fn)(),
  };
}

type Hub = { sockets: Set<StubSocket> };
class StubSocket extends EventTarget {
  static OPEN = 1;
  static hub: Hub;
  static greeting: (reader: LiveReader) => string;
  readyState = 0;
  readonly reader: LiveReader;
  constructor(readonly url: string) {
    super();
    this.reader = liveReader(url);
    if (REV1) this.reader.rev = Math.min(this.reader.rev, 1);
    queueMicrotask(() => {
      this.readyState = 1;
      StubSocket.hub.sockets.add(this);
      this.dispatchEvent(new Event("open"));
      this.deliver(StubSocket.greeting(this.reader));
    });
  }
  deliver(data: string) {
    counters.socketMessages++;
    counters.socketBytes += bytes(data);
    counters.socketDeflated += Math.min(bytes(data), Bun.deflateSync(data).length);
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  send(data: string) {
    if (data === "ping") queueMicrotask(() => this.deliver("pong"));
  }
  close() {
    this.readyState = 3;
    StubSocket.hub.sockets.delete(this);
  }
}

const hub: Hub = { sockets: new Set() };
const serverDb = new Database(":memory:");
const space = createSpace(countingDriver(serverDb), schema, {
  onCommit: (commit) => {
    for (const socket of hub.sockets) {
      const message = space.live(commit, socket.reader);
      if (message !== null) socket.deliver(message);
    }
  },
});
space.migrate();
StubSocket.hub = hub;
StubSocket.greeting = (reader) => space.greet(reader);

const BR_READER = new Request("http://bench/sync", { headers: { "accept-encoding": "br" } });
const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  counters.requests++;
  const sent = init?.body ?? "";
  const zipped = typeof sent === "string" ? null : new Uint8Array(sent as ArrayBuffer);
  counters.requestBytes += zipped ? Bun.gunzipSync(zipped).length : bytes(sent as string);
  counters.requestSent += zipped ? zipped.length : bytes(sent as string);
  const said = JSON.parse(zipped ? new TextDecoder().decode(Bun.gunzipSync(zipped)) : (sent as string));
  const response = await handleSync(
    space,
    REV1 && said.rev
      ? new Request(input, { method: "POST", body: JSON.stringify({ ...said, rev: 1 }) })
      : request,
  );
  const body = await response.text();
  counters.responseBytes += bytes(body);
  // A body gzip would make longer goes out as it is.
  const gzipped = Math.min(bytes(body), Bun.gzipSync(body).length);
  counters.responseGzip += gzipped;
  // What the Durable Object sends a reader that accepts br; an answer it leaves alone is the edge's to compress.
  const fromObject = await compressed(BR_READER, new Response(body));
  counters.responseBrotli +=
    fromObject.headers.get("content-encoding") === "br" ? (await fromObject.arrayBuffer()).byteLength : gzipped;
  return new Response(body, { status: response.status, headers: response.headers });
}) as typeof fetch;

type Peer = { db: SqlDriver; client: SyncClient; raw: Database };
function peer(using: Schema = schema, raw = new Database(":memory:")): Peer {
  const db = bunSqlite(raw);
  const client = createSyncClient({
    driver: db,
    schema: using,
    endpoint: "http://bench.test",
    fetch: fetchStub,
    WebSocket: StubSocket as unknown as typeof WebSocket,
  });
  client.migrate();
  return { db, client, raw };
}

async function quiet(...peers: Peer[]) {
  let stable = 0;
  let last = "";
  while (stable < 3) {
    await Bun.sleep(5);
    const now = JSON.stringify(counters) + peers.map((p) => p.client.status().syncing).join();
    stable = now === last && peers.every((p) => !p.client.status().syncing) ? stable + 1 : 0;
    last = now;
  }
}

const results: { operation: string; side: string; cost: Counters }[] = [];
async function measure(operation: string, side: string, peers: Peer[], run: () => unknown) {
  await quiet(...peers);
  counters = zero();
  await run();
  await quiet(...peers);
  results.push({ operation, side, cost: { ...counters } });
}

const insertEntry = (p: Peer, id = uuid()) => {
  p.db.exec(
    "INSERT INTO entries (id, day, minute, food, serving, section, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      "2026-12-08",
      Math.floor(random() * 1440),
      food(),
      JSON.stringify({ measure: "g", quantity: 150 }),
      "lunch",
      stamp(),
      stamp(),
    ],
  );
  return id;
};
const insertTodo = (p: Peer, id = uuid()) => {
  p.db.exec("INSERT INTO todos (id, title, done, position, updated_at) VALUES (?, ?, 0, ?, ?)", [
    id,
    words(5),
    Math.floor(random() * 1000),
    stamp(),
  ]);
  return id;
};

/**
 * A day of wearable samples up to `hours`, the shape a-better-me keeps per day: a heart rate every 2 minutes, and a
 * stress score to two places and a battery level every 3.
 */
function daySeries(day: number, hours: number) {
  const start = 1_780_000_000 + day * 86_400;
  const walk = (name: string, every: number, low: number, high: number, places: number) => {
    const points: [number, number][] = [];
    let s = day * 7919 + name.length;
    const next = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296);
    let value = (low + high) / 2;
    for (let at = 0; at < hours * 3600; at += every) {
      value = Math.min(high, Math.max(low, value + (next() - 0.5) * (high - low) * 0.06));
      points.push([start + at, Math.round(value * 10 ** places) / 10 ** places]);
    }
    return JSON.stringify(points);
  };
  return [walk("heart", 120, 45, 160, 0), walk("stress", 180, 0, 100, 2), walk("battery", 180, 5, 100, 0)];
}
const insertDay = (p: Peer, day: number, hours: number) =>
  p.db.exec("INSERT INTO days (id, heart, stress, battery) VALUES (?, ?, ?, ?)", [
    `2026-06-${String(day + 1).padStart(2, "0")}`,
    ...daySeries(day, hours),
  ]);

/** A push by the writer, measured apart from what it costs the reader that hears about it over its live socket. */
async function pushAndFollow(operation: string, a: Peer, b: Peer, change: () => unknown) {
  b.client.stop();
  await measure(operation, "writer", [a], async () => {
    await change();
    await a.client.sync();
  });
  // The reader was offline for the write, so reconnecting shows what catching up costs.
  await measure(operation, "reader catching up", [a, b], () => b.client.start());
}

async function liveFollow(operation: string, a: Peer, b: Peer, change: () => unknown) {
  await measure(operation, "writer + live reader", [a, b], async () => {
    await change();
    await a.client.sync();
  });
}

const seeder = peer();
for (let i = 0; i < WIDE_ROWS; i++) insertEntry(seeder);
for (let i = 0; i < NARROW_ROWS; i++) insertTodo(seeder);
await seeder.client.sync();

const a = peer();
const b = peer();
await measure(`first sync of ${WIDE_ROWS + NARROW_ROWS} rows`, "new device", [a], () =>
  a.client.sync(),
);
await b.client.sync();
a.client.start();
b.client.start();
await quiet(a, b);

const todo = String(a.db.exec("SELECT id FROM todos ORDER BY id LIMIT 1")[0]!.id);
const entry = String(a.db.exec("SELECT id FROM entries ORDER BY id LIMIT 1")[0]!.id);

await liveFollow("patch 1 column of a small row", a, b, () =>
  a.db.exec("UPDATE todos SET done = 1 WHERE id = ?", [todo]),
);
await liveFollow("patch 1 column of a 1.8 KB row", a, b, () =>
  a.db.exec("UPDATE entries SET minute = 1 WHERE id = ?", [entry]),
);
await liveFollow("insert a 1.8 KB row", a, b, () => insertEntry(a));
await liveFollow("delete a row", a, b, () =>
  a.db.exec("DELETE FROM entries WHERE id = ?", [entry]),
);
await liveFollow("offline burst: 50 inserts of 1.8 KB rows", a, b, () => {
  for (let i = 0; i < 50; i++) insertEntry(a);
});
await liveFollow("a patch that restores the server's value", a, b, () => {
  a.db.exec("UPDATE todos SET done = 0 WHERE id = ?", [todo]);
  a.db.exec("UPDATE todos SET done = 1 WHERE id = ?", [todo]);
});

await pushAndFollow("patch 1 column of a 1.8 KB row, reader offline", a, b, () =>
  a.db.exec(
    "UPDATE entries SET minute = 2 WHERE id = (SELECT id FROM entries ORDER BY id LIMIT 1)",
  ),
);

await measure("explicit sync with nothing to do", "idle device", [a], () => a.client.sync());
await measure("reconnect with nothing new", "idle device", [a, b], () => {
  b.client.stop();
  b.client.start();
});
await measure("tab becomes visible, socket open", "idle device", [a, b], () => b.client.wake());

await pushAndFollow(`${SERIES_DAYS} days of wearable series`, a, b, () => {
  for (let day = 0; day < SERIES_DAYS; day++) insertDay(a, day, day === SERIES_DAYS - 1 ? 12 : 24);
});
await liveFollow("the day's series grow by an hour", a, b, () =>
  a.db.exec("UPDATE days SET heart = ?, stress = ?, battery = ? WHERE id = ?", [
    ...daySeries(SERIES_DAYS - 1, 13),
    `2026-06-${String(SERIES_DAYS).padStart(2, "0")}`,
  ]),
);

{
  // An app release that grew one table: the device migrates and pulls that table whole.
  b.client.stop();
  const grown = peer(grownSchema, b.raw);
  await measure(`refresh after 1 of 2 tables grew (${NARROW_ROWS} rows)`, "upgraded device", [grown], () =>
    grown.client.sync(),
  );
}

{
  // A device back after its cursor fell behind the horizon holds nearly every row already.
  const stale = peer();
  await stale.client.sync();
  const gone = insertTodo(a);
  await a.client.sync();
  a.db.exec("DELETE FROM todos WHERE id = ?", [gone]);
  await a.client.sync();
  serverDb.run("UPDATE _changes SET deleted_at = 0 WHERE deleted = 1");
  space.compact();
  await measure("resync after the tombstone horizon passed the cursor", "stale device", [stale], () =>
    stale.client.sync(),
  );
}

a.client.stop();

if (Bun.argv.includes("--json")) {
  console.log(JSON.stringify(results, null, 2));
} else {
  const kb = (n: number) => (n < 2048 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);
  console.log(
    [
      "operation",
      "side",
      "requests",
      "request",
      "sent",
      "response",
      "gzipped",
      "as br",
      "socket",
      "deflated",
      "sql",
      "rows returned",
      "rows changed",
    ].join(" | "),
  );
  for (const { operation, side, cost } of results) {
    console.log(
      [
        operation,
        side,
        cost.requests,
        kb(cost.requestBytes),
        kb(cost.requestSent),
        kb(cost.responseBytes),
        kb(cost.responseGzip),
        kb(cost.responseBrotli),
        `${cost.socketMessages} msg ${kb(cost.socketBytes)}`,
        kb(cost.socketDeflated),
        cost.statements,
        cost.rowsReturned,
        cost.rowsChanged,
      ].join(" | "),
    );
  }
}
process.exit(0);
