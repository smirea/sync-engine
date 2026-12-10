import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { DurableObjectStorage, SqlStorageCursor, SqlStorageValue } from "@cloudflare/workers-types";
import {
  createSpace,
  defineSchema,
  isQuotaExceededError,
  QuotaExceededError,
} from "../core/src/index.ts";
import { durableDriver, type DurableStorage } from "./src/driver.ts";
import {
  createQuotaGate,
  handleQuotaControl,
  meteredStorage,
  QUOTA_RESET_PATH,
  QUOTA_SIGNATURE_HEADER,
  QUOTA_TRIP_PATH,
  QUOTA_TRIPPED_HEADER,
  quotaTrippedResponse,
  signQuotaWebhook,
  timingSafeEqual,
} from "./src/quota.ts";

/**
 * In-memory Durable Object SQLite shim backed by `bun:sqlite` that reports exact row counts via cursor `rowsRead` /
 * `rowsWritten` (matching workerd's lazy cursor consumption semantics for `toArray`, `one`, `raw().toArray()`, `next`,
 * and `for..of`) and rolls back `transactionSync` on throw.
 */
function fakeDurableStorage(sqlite: Database): DurableStorage {
  let txDepth = 0;

  function makeCursor<T extends Record<string, SqlStorageValue>>(
    query: string,
    bindings: unknown[],
  ): SqlStorageCursor<T> {
    const stmt = sqlite.query(query);
    const upper = query.trimStart().toUpperCase();
    const isRead =
      upper.startsWith("SELECT") ||
      upper.startsWith("PRAGMA") ||
      upper.startsWith("WITH") ||
      upper.startsWith("EXPLAIN");
    let rowsRead = 0;
    let rowsWritten = 0;
    let rows: T[] = [];
    if (isRead) {
      rows = stmt.all(...(bindings as never[])) as T[];
    } else {
      const info = stmt.run(...(bindings as never[]));
      rowsWritten = Math.max(1, Number(info.changes ?? 0));
      rowsRead = upper.startsWith("DELETE") || upper.startsWith("UPDATE") ? Math.max(1, rowsWritten) : 0;
    }

    let idx = 0;
    const consumeRow = (): IteratorResult<T> => {
      if (idx >= rows.length) {
        if (isRead && rows.length === 0 && rowsRead === 0) rowsRead = 1;
        return { done: true, value: undefined };
      }
      rowsRead++;
      return { done: false, value: rows[idx++]! };
    };

    const columnNames = rows[0] ? Object.keys(rows[0]) : [];
    const cursor = {
      get columnNames() {
        return columnNames;
      },
      get rowsRead() {
        return rowsRead;
      },
      get rowsWritten() {
        return rowsWritten;
      },
      toArray() {
        const out: T[] = [];
        for (;;) {
          const step = consumeRow();
          if (step.done) break;
          out.push(step.value);
        }
        return out;
      },
      one() {
        const step = consumeRow();
        if (step.done) throw new Error("expected one row");
        return step.value;
      },
      next() {
        return consumeRow();
      },
      raw() {
        const rawIter: IterableIterator<SqlStorageValue[]> & { toArray(): SqlStorageValue[][] } = {
          next() {
            const step = consumeRow();
            if (step.done) return { done: true, value: undefined };
            return { done: false, value: Object.values(step.value) };
          },
          toArray() {
            const out: SqlStorageValue[][] = [];
            for (;;) {
              const step = rawIter.next();
              if (step.done) break;
              out.push(step.value);
            }
            return out;
          },
          [Symbol.iterator]() {
            return rawIter;
          },
        };
        return rawIter;
      },
      [Symbol.iterator]() {
        return cursor;
      },
    };
    return cursor as unknown as SqlStorageCursor<T>;
  }

  return {
    sql: {
      get databaseSize() {
        return 4096;
      },
      exec: <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) =>
        makeCursor<T>(query, bindings),
    } as unknown as DurableObjectStorage["sql"],
    transactionSync<T>(fn: () => T): T {
      const outer = txDepth === 0;
      if (outer) sqlite.exec("BEGIN");
      txDepth++;
      try {
        const result = fn();
        if (outer) sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        if (outer) sqlite.exec("ROLLBACK");
        throw error;
      } finally {
        txDepth--;
      }
    },
  };
}

const schema = defineSchema({
  tables: {
    notes: sqliteTable("notes", {
      id: text("id").primaryKey(),
      title: text("title").notNull(),
    }),
  },
});

describe("meteredStorage and quota breaker", () => {
  test("tripping inside a transaction rolls back business writes, persists trip outside tx, signs one webhook, and stays tripped after eviction", async () => {
    const sqlite = new Database(":memory:");
    const clock = { now: Date.UTC(2026, 11, 6, 15, 0, 0) };
    const webhooks: { url: string; body: string; signature: string }[] = [];
    const pending: Promise<unknown>[] = [];

    const open = (readLimit = 15, writeLimit = 500) => {
      const metered = meteredStorage(fakeDurableStorage(sqlite), {
        project: "test-app",
        limits: { rowsRead: readLimit, rowsWritten: writeLimit },
        checkpointReads: 5,
        checkpointWrites: 5,
        webhook: { url: "https://t3.test/hook", secret: "top-secret" },
        tripSecret: "trip-secret",
        now: () => clock.now,
        waitUntil: (p) => void pending.push(p),
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          webhooks.push({
            url: String(input),
            body: String(init?.body ?? ""),
            signature: new Headers(init?.headers).get(QUOTA_SIGNATURE_HEADER) ?? "",
          });
          return new Response("ok", { status: 200 });
        }) as typeof fetch,
      });
      const space = createSpace(durableDriver(metered.storage), schema, { now: () => clock.now });
      return { ...metered, space };
    };

    // Migrate and seed 20 rows under a generous budget.
    const seed = open(500, 500);
    seed.space.migrate();
    seed.space.write(
      Array.from({ length: 20 }, (_, i) => ({
        table: "notes",
        id: `n${i}`,
        op: "put" as const,
        values: { title: `row ${i}` },
      })),
      undefined,
    );
    seed.quota.flush();

    // Reopen (simulating eviction) with a tight 10-row read budget so a write + snapshot trips mid-tx.
    const tight = open(10, 500);
    let caught: unknown;
    try {
      tight.space.sync(
        {
          protocol: 2,
          client: "c1",
          cursor: 0,
          writes: [{ seq: 1, table: "notes", id: "uncommitted", op: "put", values: { title: "x" } }],
        },
        undefined,
      );
    } catch (error) {
      caught = error;
    }
    expect(isQuotaExceededError(caught)).toBe(true);
    expect((caught as QuotaExceededError).day).toBe("2026-12-06");

    // Business write rolled back atomically.
    expect(sqlite.query("SELECT id FROM notes WHERE id = 'uncommitted'").all()).toEqual([]);

    // Webhook fired once with valid HMAC-SHA256 signature and per-day replay id.
    await Promise.all(pending);
    expect(webhooks).toHaveLength(1);
    const expectedSig = await signQuotaWebhook(webhooks[0]!.body, "top-secret");
    expect(timingSafeEqual(webhooks[0]!.signature, expectedSig)).toBe(true);
    expect(JSON.parse(webhooks[0]!.body)).toMatchObject({
      id: "test-app:2026-12-06",
      project: "test-app",
      day: "2026-12-06",
      dimension: "rows_read",
    });

    // Fresh DO instance after eviction loads tripped state from _meta['quota'] and rejects immediately.
    const reloaded = open(500, 500);
    expect(reloaded.quota.isTripped()).toBe(true);
    expect(() => reloaded.quota.assertAdmitted()).toThrow(QuotaExceededError);
    reloaded.quota.markSkippedBackup();

    // After UTC midnight rollover, quota resets cleanly while preserving skippedBackupDay until consumed.
    clock.now = Date.UTC(2026, 11, 7, 0, 1, 0);
    expect(reloaded.quota.isTripped()).toBe(false);
    expect(reloaded.quota.consumeSkippedBackup()).toBe("2026-12-06");
    expect(reloaded.quota.consumeSkippedBackup()).toBeNull();
  });

  test("raw().toArray() and early iterator exit meter consumed rows accurately", () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    for (let i = 0; i < 6; i++) sqlite.exec(`INSERT INTO items (id) VALUES ('i${i}')`);

    const metered = meteredStorage(fakeDurableStorage(sqlite), {
      project: "iter-test",
      limits: { rowsRead: 100, rowsWritten: 100 },
    });

    const rawIter = metered.storage.sql
      .exec("SELECT id FROM items")
      .raw() as unknown as IterableIterator<SqlStorageValue[]> & { toArray(): SqlStorageValue[][] };
    const rawRows = rawIter.toArray();
    expect(rawRows).toHaveLength(6);
    expect(metered.quota.snapshot().rowsRead).toBe(6);

    // Early break after 2 rows meters only the 2 consumed rows.
    let seen = 0;
    for (const _row of metered.storage.sql.exec("SELECT id FROM items")) {
      seen++;
      if (seen === 2) break;
    }
    expect(metered.quota.snapshot().rowsRead).toBe(8);
  });

  test("/internal/quota-trip validates bearer secret, rejects stale/future days, and latches today idempotently", async () => {
    const sqlite = new Database(":memory:");
    const clock = { now: Date.UTC(2026, 11, 6, 18, 0, 0) };
    const { quota } = meteredStorage(fakeDurableStorage(sqlite), {
      project: "trip-test",
      tripSecret: "secret-123",
      now: () => clock.now,
    });

    const req = (body: unknown, token?: string) =>
      new Request(`https://app.test${QUOTA_TRIP_PATH}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });

    expect((await quota.handleQuotaTrip(req({ day: "2026-12-06" }))).status).toBe(401);
    expect((await quota.handleQuotaTrip(req({ day: "2026-12-06" }, "wrong"))).status).toBe(401);
    expect((await quota.handleQuotaTrip(req({ day: "2026-12-05" }, "secret-123"))).status).toBe(409);
    expect((await quota.handleQuotaTrip(req({ day: "2026-12-07" }, "secret-123"))).status).toBe(409);

    const first = await quota.handleQuotaTrip(
      req({ day: "2026-12-06", dimension: "requests" }, "secret-123"),
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, day: "2026-12-06", alreadyTripped: false });
    expect(quota.isTripped()).toBe(true);

    const second = await quota.handleQuotaTrip(req({ day: "2026-12-06" }, "secret-123"));
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ ok: true, alreadyTripped: true });
  });

  test("createQuotaGate caches tripped day per isolate, bypasses internal control routes, and resets at UTC midnight", () => {
    const clock = { now: Date.UTC(2026, 11, 6, 23, 50, 0) };
    const gate = createQuotaGate({ project: "gate-test", now: () => clock.now });

    expect(gate.check(new Request("https://app.test/api/sync"))).toBeNull();
    gate.observe(quotaTrippedResponse({ day: "2026-12-06", project: "gate-test" }, clock.now));

    const blocked = gate.check(new Request("https://app.test/api/sync"));
    expect(blocked?.status).toBe(503);
    expect(blocked?.headers.get(QUOTA_TRIPPED_HEADER)).toBe("2026-12-06");
    expect(blocked?.headers.get("Cache-Control")).toBe("no-store");
    expect(Number(blocked?.headers.get("Retry-After"))).toBe(600);

    // Control and health routes stay reachable while tripped.
    expect(gate.check(new Request(`https://app.test${QUOTA_TRIP_PATH}`))).toBeNull();
    expect(gate.check(new Request("https://app.test/internal/health"))).toBeNull();

    // Midnight rollover expires the gate automatically.
    clock.now = Date.UTC(2026, 11, 7, 0, 0, 1);
    expect(gate.check(new Request("https://app.test/api/sync"))).toBeNull();
  });

  test("a reset reopens a tripped meter with a fresh budget, survives eviction, refuses to run inside a transaction, and a later trip alerts again", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    for (let i = 0; i < 6; i++) sqlite.exec(`INSERT INTO items (id) VALUES ('i${i}')`);
    const clock = { now: Date.UTC(2026, 11, 6, 15, 0, 0) };
    const webhooks: string[] = [];
    const pending: Promise<unknown>[] = [];
    const open = () =>
      meteredStorage(fakeDurableStorage(sqlite), {
        project: "reset-test",
        limits: { rowsRead: 10 },
        waitUntil: (p) => void pending.push(p),
        webhook: { url: "https://t3.test/hook", secret: "s" },
        now: () => clock.now,
        fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
          webhooks.push(String(init?.body));
          return new Response("ok");
        }) as typeof fetch,
      });
    const readAll = (storage: DurableStorage) => storage.sql.exec("SELECT id FROM items").toArray();

    const first = open();
    expect(() => first.storage.transactionSync(() => first.quota.reset())).toThrow("outside a transaction");
    readAll(first.storage);
    expect(() => readAll(first.storage)).toThrow(QuotaExceededError);
    expect(first.quota.reset()).toMatchObject({ tripped: false, rowsRead: 0, rowsWritten: 0 });
    expect(readAll(first.storage)).toHaveLength(6);

    const evicted = open();
    expect(evicted.quota.isTripped()).toBe(false);
    readAll(evicted.storage);
    expect(() => readAll(evicted.storage)).toThrow(QuotaExceededError);
    await Promise.all(pending);
    expect(webhooks).toHaveLength(2);
  });

  test("exempt work uses storage while tripped and its rows still count", () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    for (let i = 0; i < 6; i++) sqlite.exec(`INSERT INTO items (id) VALUES ('i${i}')`);
    let exempt = false;
    const { storage, quota } = meteredStorage(fakeDurableStorage(sqlite), {
      project: "exempt-test",
      limits: { rowsRead: 4 },
      isExempt: () => exempt,
      now: () => Date.UTC(2026, 11, 6, 15, 0, 0),
    });
    expect(() => storage.sql.exec("SELECT id FROM items").toArray()).toThrow(QuotaExceededError);
    const before = quota.snapshot().rowsRead;

    exempt = true;
    expect(storage.sql.exec("SELECT id FROM items").toArray()).toHaveLength(6);
    expect(quota.snapshot()).toMatchObject({ tripped: true, rowsRead: before + 6 });

    exempt = false;
    expect(() => quota.assertAdmitted()).toThrow(QuotaExceededError);
  });

  test("a migration that crosses the write limit finishes in one go, its rows count, and the breaker trips after it", () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    for (let i = 0; i < 40; i++) sqlite.exec(`INSERT INTO items (id) VALUES ('i${i}')`);
    const items = sqliteTable("items", { id: text("id").primaryKey() });
    const { storage, quota } = meteredStorage(fakeDurableStorage(sqlite), {
      project: "migration-test",
      limits: { rowsWritten: 20 },
      now: () => Date.UTC(2026, 11, 9, 15, 0, 0),
    });
    const space = createSpace(durableDriver(storage), defineSchema({ tables: { items } }));

    quota.exempt(() => space.migrate());

    expect(sqlite.query("PRAGMA table_list(items)").get()).toMatchObject({ wr: 1 });
    expect(sqlite.query("SELECT count(*) AS n FROM items").get()).toEqual({ n: 40 });
    expect(quota.snapshot()).toMatchObject({ tripped: true, trippedDimension: "rows_written" });
    expect(quota.snapshot().rowsWritten).toBeGreaterThan(40);
    expect(() => quota.assertAdmitted()).toThrow(QuotaExceededError);
  });

  test("a trip inside exempt work is stored when its transaction commits, before later work that fails", () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    sqlite.exec("CREATE TABLE _meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID");
    const { storage, quota } = meteredStorage(fakeDurableStorage(sqlite), {
      project: "stored-trip-test",
      limits: { rowsWritten: 5 },
      now: () => Date.UTC(2026, 11, 9, 15, 0, 0),
    });
    expect(() =>
      quota.exempt(() => {
        storage.transactionSync(() => {
          for (let i = 0; i < 10; i++) storage.sql.exec(`INSERT INTO items (id) VALUES ('i${i}')`);
        });
        // From here the platform refuses every write, as Cloudflare does once the account's day is spent.
        sqlite.exec(
          "CREATE TRIGGER refuse BEFORE INSERT ON _meta BEGIN SELECT RAISE(ABORT, 'Exceeded allowed rows written'); END",
        );
        throw new Error("Exceeded allowed rows written");
      }),
    ).toThrow(/rows written/);
    const stored = sqlite.query("SELECT value FROM _meta WHERE key = 'quota'").get() as { value: string };
    expect(JSON.parse(stored.value)).toMatchObject({ tripped: true, trippedDimension: "rows_written" });
  });

  test("exempt work does not start while the breaker is already tripped", () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    const { storage, quota } = meteredStorage(fakeDurableStorage(sqlite), {
      project: "tripped-test",
      now: () => Date.UTC(2026, 11, 9, 15, 0, 0),
    });
    quota.tripLocally("rows_written", 20_000, 20_000);
    let ran = false;
    expect(() =>
      quota.exempt(() => {
        ran = true;
        storage.sql.exec("INSERT INTO items (id) VALUES ('x')");
      }),
    ).toThrow(QuotaExceededError);
    expect(ran).toBe(false);
    expect(sqlite.query("SELECT count(*) AS n FROM items").get()).toEqual({ n: 0 });
  });

  test("a tripped gate lets one probe through per interval and reopens when the object answers untripped", () => {
    const clock = { now: Date.UTC(2026, 11, 6, 15, 0, 0) };
    const gate = createQuotaGate({ project: "probe-test", now: () => clock.now, probeMs: 60_000 });
    const request = () => new Request("https://app.test/api/sync");
    gate.observe(quotaTrippedResponse({ day: "2026-12-06", project: "probe-test" }, clock.now));
    expect(gate.check(request())?.status).toBe(503);

    clock.now += 60_000;
    expect(gate.check(request())).toBeNull();
    expect(gate.check(request())?.status).toBe(503);

    gate.observe(new Response("ok"));
    expect(gate.check(request())).toBeNull();
    expect(gate.check(request())).toBeNull();
  });

  test("native Cloudflare free-tier SQLite quota errors use a short transient cooldown and recover automatically", async () => {
    const sqlite = new Database(":memory:");
    const base = fakeDurableStorage(sqlite);
    const clock = { now: Date.UTC(2026, 11, 7, 0, 1, 0) };
    let cfBlocked = true;
    const webhooks: string[] = [];

    const flakeyStorage = {
      sql: {
        get databaseSize() {
          return base.sql.databaseSize;
        },
        exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
          if (cfBlocked) {
            throw new Error("Exceeded allowed rows read in Durable Objects free tier.");
          }
          return base.sql.exec<T>(query, ...bindings);
        },
      },
      transactionSync<T>(fn: () => T) {
        return base.transactionSync(fn);
      },
    } as unknown as DurableObjectStorage;

    const { storage, quota } = meteredStorage(flakeyStorage, {
      project: "shopalotl",
      tripSecret: "trip-secret",
      cloudflareCooldownMs: 60_000,
      webhook: { url: "https://t3.test/hook", secret: "hmac-secret" },
      now: () => clock.now,
      fetch: (async () => {
        webhooks.push("called");
        return new Response("ok");
      }) as unknown as typeof fetch,
    });

    // isTripped() answers true without throwing and does not latch for 24 hours.
    expect(quota.isTripped()).toBe(true);
    expect(quota.nextResetAt()).toBe(clock.now + 60_000);
    let caught: unknown;
    try {
      quota.assertAdmitted();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(QuotaExceededError);
    const quotaErr = caught as QuotaExceededError;
    expect(quotaErr.transient).toBe(true);
    expect(quotaErr.retryAfterSeconds).toBe(60);

    // The Worker isolate gate caches transient responses only for Retry-After, not the full UTC day.
    const gate = createQuotaGate({ project: "shopalotl", now: () => clock.now });
    const res = quotaTrippedResponse(quotaErr, clock.now);
    expect(res.status).toBe(503);
    expect(res.headers.get(QUOTA_TRIPPED_HEADER)).toBe("transient");
    expect(res.headers.get("Retry-After")).toBe("60");
    gate.observe(res);
    expect(gate.check(new Request("https://app.test/api/lists"))?.status).toBe(503);

    // Innocent projects do not fire their own review webhook for an account-wide Cloudflare block.
    expect(webhooks).toEqual([]);

    // Deferred backups recorded during transient outage survive recovery.
    quota.markSkippedBackup();

    // /internal/quota-trip still validates auth cleanly while Cloudflare blocks SQLite.
    const unauth = await quota.handleQuotaTrip(
      new Request(`https://app.test${QUOTA_TRIP_PATH}`, { method: "POST" }),
    );
    expect(unauth.status).toBe(401);

    // Once Cloudflare finishes propagating its reset and the 60s cooldown expires, both gate and DO self-heal.
    cfBlocked = false;
    clock.now += 61_000;
    expect(gate.check(new Request("https://app.test/api/lists"))).toBeNull();
    expect(quota.isTripped()).toBe(false);
    expect(storage.sql.exec("SELECT 1 AS ok").toArray()).toEqual([{ ok: 1 }]);
    expect(quota.consumeSkippedBackup()).toBe("2026-12-07");

    // An explicit /internal/quota-trip still upgrades to an authoritative full-day trip.
    const authed = await quota.handleQuotaTrip(
      new Request(`https://app.test${QUOTA_TRIP_PATH}`, {
        method: "POST",
        headers: { Authorization: "Bearer trip-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ day: "2026-12-07" }),
      }),
    );
    expect(authed.status).toBe(200);
    expect(quota.isTripped()).toBe(true);
    expect(quota.nextResetAt()).toBe(Date.UTC(2026, 11, 8, 0, 0, 0));
  });

  test("handleQuotaReset authenticates with tripSecret and persists a cleared meter across eviction", async () => {
    const sqlite = new Database(":memory:");
    const clock = { now: Date.UTC(2026, 11, 8, 19, 0, 0) };
    const { quota } = meteredStorage(fakeDurableStorage(sqlite), {
      project: "a-better-me",
      tripSecret: "secret-123",
      now: () => clock.now,
    });
    quota.tripLocally("rows_read", 250_000, 250_000);
    expect(quota.isTripped()).toBe(true);

    const unauth = await quota.handleQuotaReset(
      new Request(`https://app.test${QUOTA_RESET_PATH}`, {
        method: "POST",
        headers: { Authorization: "Bearer wrong" },
      }),
    );
    expect(unauth.status).toBe(401);
    expect(quota.isTripped()).toBe(true);

    const reset = await quota.handleQuotaReset(
      new Request(`https://app.test${QUOTA_RESET_PATH}`, {
        method: "POST",
        headers: { Authorization: "Bearer secret-123" },
      }),
    );
    expect(reset.status).toBe(200);
    expect(await reset.json()).toMatchObject({
      ok: true,
      project: "a-better-me",
      day: "2026-12-08",
      rowsRead: 0,
      rowsWritten: 0,
      tripped: false,
    });
    expect(quota.isTripped()).toBe(false);

    const reloaded = meteredStorage(fakeDurableStorage(sqlite), {
      project: "a-better-me",
      tripSecret: "secret-123",
      now: () => clock.now,
    });
    expect(reloaded.quota.isTripped()).toBe(false);
  });

  test("handleQuotaReset refuses with 503 during a native Cloudflare cooldown without clearing the persisted trip or gate cooldown", async () => {
    const sqlite = new Database(":memory:");
    const clock = { now: Date.UTC(2026, 11, 8, 19, 0, 0) };
    const seeded = meteredStorage(fakeDurableStorage(sqlite), {
      project: "a-better-me",
      tripSecret: "secret-123",
      now: () => clock.now,
    });
    seeded.quota.tripLocally("rows_read", 250_000, 250_000);

    const base = fakeDurableStorage(sqlite);
    let cfBlocked = true;
    const flakeyStorage = {
      sql: {
        get databaseSize() {
          return base.sql.databaseSize;
        },
        exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
          if (cfBlocked) throw new Error("Exceeded allowed rows written in Durable Objects free tier.");
          return base.sql.exec<T>(query, ...bindings);
        },
      },
      transactionSync<T>(fn: () => T) {
        return base.transactionSync(fn);
      },
    } as unknown as DurableObjectStorage;

    const { quota } = meteredStorage(flakeyStorage, {
      project: "a-better-me",
      tripSecret: "secret-123",
      cloudflareCooldownMs: 60_000,
      now: () => clock.now,
    });

    const denied = await quota.handleQuotaReset(
      new Request(`https://app.test${QUOTA_RESET_PATH}`, {
        method: "POST",
        headers: { Authorization: "Bearer secret-123" },
      }),
    );
    expect(denied.status).toBe(503);
    expect(denied.headers.get(QUOTA_TRIPPED_HEADER)).toBe("transient");

    const gate = createQuotaGate({ project: "a-better-me", now: () => clock.now });
    gate.observe(denied);
    gate.clear();
    expect(gate.check(new Request("https://app.test/api/sync"))?.status).toBe(503);

    cfBlocked = false;
    clock.now += 61_000;
    expect(quota.isTripped()).toBe(true);
  });

  test("handleQuotaControl rejects unauthorized trip, reset, and health requests without waking the object and updates the gate on success", async () => {
    const clock = { now: Date.UTC(2026, 11, 10, 1, 0, 0) };
    const gate = createQuotaGate({ project: "a-better-me", now: () => clock.now });
    const neverForward = async () => {
      throw new Error("object should not be woken");
    };

    expect(
      await handleQuotaControl(new Request("https://app.test/api/sync", { method: "POST" }), {
        secret: "secret-123",
        forward: neverForward,
        gate,
        healthPath: "/internal/health",
      }),
    ).toBeNull();

    for (const req of [
      new Request(`https://app.test${QUOTA_TRIP_PATH}`, { method: "POST" }),
      new Request(`https://app.test${QUOTA_RESET_PATH}`, {
        method: "POST",
        headers: { Authorization: "Bearer wrong" },
      }),
      new Request("https://app.test/internal/health", { method: "GET" }),
    ]) {
      const res = await handleQuotaControl(req, {
        secret: "secret-123",
        forward: neverForward,
        gate,
        healthPath: "/internal/health",
      });
      expect(res?.status).toBe(401);
    }

    const unconfigured = await handleQuotaControl(
      new Request(`https://app.test${QUOTA_TRIP_PATH}`, {
        method: "POST",
        headers: { Authorization: "Bearer secret-123" },
      }),
      { secret: null, forward: neverForward, gate },
    );
    expect(unconfigured?.status).toBe(503);

    const trip = await handleQuotaControl(
      new Request(`https://app.test${QUOTA_TRIP_PATH}`, {
        method: "POST",
        headers: { Authorization: "Bearer secret-123" },
      }),
      {
        secret: "secret-123",
        forward: async () => Response.json({ ok: true }),
        gate,
        now: () => clock.now,
      },
    );
    expect(trip?.status).toBe(200);
    expect(gate.check(new Request("https://app.test/api/sync"))?.status).toBe(503);

    const reset = await handleQuotaControl(
      new Request(`https://app.test${QUOTA_RESET_PATH}`, {
        method: "POST",
        headers: { Authorization: "Bearer secret-123" },
      }),
      {
        secret: "secret-123",
        forward: async () => Response.json({ ok: true }),
        gate,
        now: () => clock.now,
      },
    );
    expect(reset?.status).toBe(200);
    expect(gate.check(new Request("https://app.test/api/sync"))).toBeNull();

    const health = await handleQuotaControl(
      new Request("https://app.test/internal/health", {
        headers: { Authorization: "Bearer secret-123" },
      }),
      {
        secret: "secret-123",
        forward: async () => Response.json({ ok: true, tripped: false }),
        gate,
        healthPath: "/internal/health",
      },
    );
    expect(health?.status).toBe(200);
    expect(
      await handleQuotaControl(
        new Request(`https://app.test${QUOTA_RESET_PATH}`, {
          method: "POST",
          headers: { Authorization: "Bearer secret-123" },
        }),
        { secret: "secret-123", forward: neverForward, reset: false },
      ),
    ).toBeNull();
  });
});
