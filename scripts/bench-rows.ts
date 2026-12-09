/**
 * Measures what each sync operation costs in the units Cloudflare bills a SQLite Durable Object: rows read and rows
 * written, index entries included, as the storage cursor counts them. Two real sync clients talk to the engine's
 * Durable Object under `wrangler dev`, whose meter is read before and after each operation:
 * `bun scripts/bench-rows.ts`. `scripts/bench-wire.ts` measures the same operations in bytes. With `--legacy` the
 * object starts with the tables a database from before `WITHOUT ROWID` has, and the platform's own, which its first
 * migrate rebuilds, so every operation should then cost what it costs on a fresh database.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bunSqlite } from "../packages/bun-sqlite/src/index.ts";
import { createSyncClient } from "../packages/client/src/index.ts";
import { schema } from "./bench-rows/schema.ts";

const port = 8798;
const server = `127.0.0.1:${port}`;
const state = mkdtempSync(join(tmpdir(), "sync-engine-bench-rows-"));
const wrangler = Bun.spawn(
  [
    join(import.meta.dir, "../node_modules/.bin/wrangler"),
    "dev",
    "--config",
    join(import.meta.dir, "bench-rows/wrangler.jsonc"),
    "--ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--persist-to",
    state,
    ...(process.argv.includes("--legacy") ? ["--var", "LEGACY:1"] : []),
  ],
  {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: { PATH: Bun.env.PATH, HOME: Bun.env.HOME, WRANGLER_SEND_METRICS: "false" },
  },
);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let tries = 0; tries < 400; tries++) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

type Meter = { rowsRead: number; rowsWritten: number };
const meter = async () => (await (await fetch(`http://${server}/meter`)).json()) as Meter;

function peer() {
  const db = bunSqlite(":memory:");
  let requests = 0;
  const client = createSyncClient({
    driver: db,
    schema,
    endpoint: `http://${server}`,
    token: "dev",
    fetch: ((input, init) => {
      requests++;
      return fetch(input, init);
    }) as typeof fetch,
  });
  client.migrate();
  return {
    db,
    client,
    requests: () => requests,
    count: () => Number(db.exec("SELECT count(*) AS n FROM entries")[0]!.n),
    done: (id: string) => db.exec("SELECT done FROM entries WHERE id = ?", [id])[0]?.done,
  };
}

const body = (n: number) =>
  Array.from({ length: 180 }, (_, i) => `w${(n * 31 + i * 7) % 997}`).join(" ");

try {
  await until(async () => {
    try {
      return (await fetch(`http://${server}/meter`)).ok;
    } catch {
      return false;
    }
  }, "wrangler dev");
  const a = peer();
  const b = peer();
  const idle = (peer: typeof a) => peer.client.status().pending === 0 && !peer.client.status().syncing;
  const level = (what: string) =>
    until(() => idle(a) && idle(b) && a.client.status().cursor === b.client.status().cursor, what);
  const lines: string[] = [];

  async function measure(name: string, run: () => Promise<void>) {
    // The meter is read over HTTP, so a response still on its way would count against the next operation.
    await sleep(150);
    const before = await meter();
    const requests = a.requests() + b.requests();
    await run();
    await sleep(150);
    const after = await meter();
    lines.push(
      [
        name,
        a.requests() + b.requests() - requests,
        after.rowsRead - before.rowsRead,
        after.rowsWritten - before.rowsWritten,
      ].join(" | "),
    );
  }

  await measure("push 300 new rows", async () => {
    a.db.transaction(() => {
      for (let i = 0; i < 300; i++) {
        a.db.exec("INSERT INTO entries (id, title, body) VALUES (?, ?, ?)", [
          `e${String(i).padStart(4, "0")}`,
          `title ${i}`,
          body(i),
        ]);
      }
    });
    await a.client.sync();
  });
  await measure("first sync of 300 rows", async () => {
    await b.client.sync();
  });
  a.client.start();
  b.client.start();
  await until(() => a.client.status().live && b.client.status().live, "live sockets");
  await level("both at the head");
  await measure("idle second with two sockets open", () => sleep(1000));
  await measure("patch 1 column, live reader", async () => {
    a.db.exec("UPDATE entries SET done = 1 WHERE id = 'e0001'");
    a.client.markDirty();
    await until(() => b.done("e0001") === 1, "the patch at the reader");
    await level("patch");
  });
  await measure("insert 1 row, live reader", async () => {
    a.db.exec("INSERT INTO entries (id, title, body) VALUES ('x1', 'new', ?)", [body(999)]);
    a.client.markDirty();
    await until(() => b.count() === 301, "the insert at the reader");
    await level("insert");
  });
  await measure("delete 1 row, live reader", async () => {
    a.db.exec("DELETE FROM entries WHERE id = 'x1'");
    a.client.markDirty();
    await until(() => b.count() === 300, "the delete at the reader");
    await level("delete");
  });
  await measure("a patch that restores the server's value", async () => {
    a.db.exec("UPDATE entries SET done = 5 WHERE id = 'e0002'");
    a.db.exec("UPDATE entries SET done = 0 WHERE id = 'e0002'");
    a.client.markDirty();
    await until(() => idle(a) && a.client.status().cursor > b.client.status().cursor - 1, "the push");
    await level("restoring patch");
  });
  await measure("explicit sync with nothing to do", async () => {
    await b.client.sync();
  });
  await measure("push 50 new rows, live reader", async () => {
    a.db.transaction(() => {
      for (let i = 0; i < 50; i++) {
        a.db.exec("INSERT INTO entries (id, title, body) VALUES (?, ?, ?)", [
          `y${i}`,
          `burst ${i}`,
          body(i),
        ]);
      }
    });
    a.client.markDirty();
    await until(() => b.count() === 350, "the burst at the reader");
    await level("burst");
  });
  await measure("reader reconnects having missed 1 patch", async () => {
    b.client.stop();
    await sleep(100);
    a.db.exec("UPDATE entries SET done = 2 WHERE id = 'e0003'");
    a.client.markDirty();
    await until(() => idle(a), "the push");
    b.client.start();
    await until(() => b.done("e0003") === 2, "the reader catching up");
    await level("catch up");
  });
  a.client.stop();
  b.client.stop();
  console.log("operation | requests | rows read | rows written");
  for (const line of lines) console.log(line);
} finally {
  wrangler.kill();
  await wrangler.exited;
  rmSync(state, { recursive: true, force: true });
}
