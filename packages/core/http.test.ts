import { describe, expect, test } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { bunSqlite } from "../bun-sqlite/src/index.ts";
import {
  bearerToken,
  createSpace,
  defineSchema,
  BodyTooLarge,
  fromTerse,
  gzipBody,
  handleSync,
  requestText,
  terse,
  withBearer,
  type PulledRow,
  type SyncResponse,
} from "./src/index.ts";

const schema = defineSchema({
  tables: {
    notes: sqliteTable("notes", {
      id: text("id").primaryKey(),
      n: integer("n").notNull().default(0),
    }),
  },
});
const space = createSpace(bunSqlite(":memory:"), schema);
space.migrate();
const post = (body: string) =>
  handleSync(space, new Request("http://x/sync", { method: "POST", body }));

describe("handleSync", () => {
  test("answers the sync response with 200", async () => {
    const response = await post(
      JSON.stringify({
        protocol: 1,
        client: "a",
        cursor: 0,
        writes: [{ seq: 1, table: "notes", id: "n1", op: "put", values: { n: 2 } }],
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      head: 1,
      acked: 1,
      rejected: [],
      snapshot: true,
      rows: [{ table: "notes", id: "n1", deleted: 0, values: { id: "n1", n: 2 } }],
    });
  });

  test("a revision 1 client is sent only what holds news, which reads back as the whole response", async () => {
    const request = {
      protocol: 2,
      client: "terse",
      cursor: space.head(),
      writes: [{ seq: 1, table: "notes", id: "n2", op: "put", values: { n: 1 } }],
      space: space.space(),
      rev: 1,
    };
    const body = await (await post(JSON.stringify(request))).json();
    expect(body).toEqual({ head: space.head(), acked: 1, rejected: [] });
    expect(fromTerse(body)).toEqual({
      head: space.head(),
      acked: 1,
      rejected: [],
      snapshot: false,
      rows: [],
      next: null,
    });
  });

  test("rows of one table with the same columns are sent as arrays under their column names, and read back as the rows", async () => {
    const page = await (
      await post(
        JSON.stringify({ protocol: 2, client: "new", cursor: 0, writes: [], space: "", rev: 1 }),
      )
    ).json();
    expect(page).toEqual({
      head: space.head(),
      acked: 0,
      rejected: [],
      snapshot: true,
      space: space.space(),
      packed: [
        {
          table: "notes",
          columns: ["n"],
          rows: [
            ["n1", 2],
            ["n2", 1],
          ],
        },
      ],
    });
    expect(fromTerse(page).rows).toEqual([
      { table: "notes", id: "n1", deleted: 0, values: { n: 2 } },
      { table: "notes", id: "n2", deleted: 0, values: { n: 1 } },
    ]);
  });

  test("a response that names a row twice, a lone row and a tombstone are sent as rows, in their order", () => {
    const live = (id: string, n: number) =>
      ({ table: "notes", id, deleted: 0, values: { n } }) as const;
    const response = (rows: PulledRow[]): SyncResponse => ({
      head: 9,
      acked: 0,
      rejected: [],
      snapshot: false,
      rows,
      next: null,
    });
    const twice = [live("a", 1), live("b", 1), live("a", 2)];
    expect(terse(response(twice), undefined)).toEqual({ head: 9, acked: 0, rejected: [], rows: twice });
    const mixed = [live("a", 1), { table: "notes", id: "b", deleted: 1 } as const];
    expect(terse(response(mixed), undefined).rows).toEqual(mixed);
    expect(fromTerse(terse(response([live("a", 1), mixed[1]!, live("c", 3)]), undefined)).rows).toEqual([
      mixed[1]!,
      live("a", 1),
      live("c", 3),
    ]);
  });

  const zip = async (body: string) =>
    new Request("http://x/sync", {
      method: "POST",
      headers: { "content-encoding": "gzip" },
      body: (await gzipBody(body))!,
    });
  const gzipped = async (body: string) => handleSync(space, await zip(body));

  test("a body sent gzipped is read as the request it holds", async () => {
    const response = await gzipped(
      JSON.stringify({
        protocol: 2,
        client: "zipper",
        cursor: 0,
        writes: [{ seq: 1, table: "notes", id: "zipped", op: "put", values: { n: 7 } }],
      }),
    );
    expect(response.status).toBe(200);
    expect(space.dump().notes).toContainEqual({ id: "zipped", n: 7 });
  });

  test("a gzipped body that inflates past the cap is refused, however few bytes it took to send", async () => {
    const small = await zip(" ".repeat(100_000));
    expect((await small.clone().arrayBuffer()).byteLength).toBeLessThan(1000);
    expect(requestText(small, 50_000)).rejects.toBeInstanceOf(BodyTooLarge);
  });

  test("426 for another protocol, before the shape is checked", async () => {
    expect((await post(JSON.stringify({ protocol: 3, writes: "nope" }))).status).toBe(426);
    expect((await post(JSON.stringify({ clientId: "old", cursor: 0 }))).status).toBe(426);
  });

  test("400 for a body that is not the request shape", async () => {
    expect((await post("{not json")).status).toBe(400);
    expect((await post("[1]")).status).toBe(400);
    expect(
      (await post(JSON.stringify({ protocol: 1, client: "a", cursor: -1, writes: [] }))).status,
    ).toBe(400);
    expect(
      (
        await post(
          JSON.stringify({
            protocol: 1,
            client: "a",
            cursor: 0,
            writes: [{ seq: 1, table: "notes", id: "x", op: "upsert" }],
          }),
        )
      ).status,
    ).toBe(400);
  });
});

describe("bearerToken", () => {
  test("reads the Authorization header or the WebSocket subprotocol", () => {
    expect(bearerToken(new Request("http://x", { headers: { authorization: "Bearer abc" } }))).toBe(
      "abc",
    );
    expect(
      bearerToken(
        new Request("http://x", {
          headers: { "sec-websocket-protocol": "sync-engine.v1, bearer.t0k" },
        }),
      ),
    ).toBe("t0k");
    expect(bearerToken(new Request("http://x", { headers: { authorization: "Basic abc" } }))).toBe(
      null,
    );
    expect(bearerToken(new Request("http://x"))).toBe(null);
  });
});

describe("withBearer", () => {
  test("copies a subprotocol token into the Authorization header and leaves a header alone", () => {
    const upgrade = new Request("http://x/live", {
      headers: { "sec-websocket-protocol": "sync-engine.v1, bearer.t0k" },
    });
    expect(withBearer(upgrade).headers.get("authorization")).toBe("Bearer t0k");
    expect(withBearer(upgrade).headers.get("sec-websocket-protocol")).toBe(
      "sync-engine.v1, bearer.t0k",
    );
    const header = new Request("http://x/live", { headers: { authorization: "Bearer abc" } });
    expect(withBearer(header)).toBe(header);
    expect(withBearer(new Request("http://x/live")).headers.get("authorization")).toBe(null);
  });
});
