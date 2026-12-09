import { describe, expect, jest, test } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { bunSqlite } from "../bun-sqlite/src/index.ts";
import {
  bearerToken,
  createSpace,
  defineSchema,
  BodyTooLarge,
  fromTerse,
  seriesOf,
  gzipBody,
  handleSync,
  REJECTED_HEADER,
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

  test("an answer that rejected writes says how many in x-sync-rejected, and one that rejected none has no such header", async () => {
    const push = (ids: string[]) =>
      post(
        JSON.stringify({
          protocol: 2,
          rev: 2,
          client: "header",
          cursor: space.head(),
          space: space.space(),
          writes: ids.map((id, at) => ({ seq: at + 1, table: "no_such_table", id, op: "put", values: { n: 1 } })),
        }),
      );
    const refused = await push(["h1", "h2"]);
    expect(refused.headers.get(REJECTED_HEADER)).toBe("2");
    expect(((await refused.json()) as { rejected: unknown[] }).rejected).toHaveLength(2);
    expect((await push([])).headers.get(REJECTED_HEADER)).toBeNull();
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

  test("a revision 2 client is sent long series as their differences, alone or packed, and reads back the rows the server holds; a revision 1 client is sent text", async () => {
    const days = createSpace(
      bunSqlite(":memory:"),
      defineSchema({
        tables: {
          days: sqliteTable("days", {
            id: text("id").primaryKey(),
            beats: text("beats"),
            note: text("note"),
          }),
        },
      }),
    );
    days.migrate();
    const beats = (day: number) =>
      JSON.stringify(Array.from({ length: 80 }, (_, n) => [1_765_200_000 + day * 86_400 + n * 120, 60 + n]));
    days.write([1, 2, 3].map((day) => ({ table: "days", id: `d${day}`, op: "put", values: { beats: beats(day), note: "x" } })));
    const pull = async (rev: number, cursor: number) => {
      const response = await handleSync(
        days,
        new Request("http://x/sync", {
          method: "POST",
          body: JSON.stringify({ protocol: 2, client: `r${rev}`, cursor, writes: [], space: days.space(), rev }),
        }),
      );
      return response.text();
    };
    const [old, now] = [await pull(1, 0), await pull(2, 0)];
    expect(old).toContain(JSON.stringify(beats(1)));
    expect(JSON.parse(now).packed[0].cols[1][0]).toEqual(seriesOf(beats(1)));
    expect(now.length).toBeLessThan(old.length / 2);
    expect(fromTerse(JSON.parse(now))).toEqual(fromTerse(JSON.parse(old)));

    days.write([{ table: "days", id: "d2", op: "patch", values: { beats: beats(9) } }]);
    const alone = JSON.parse(await pull(2, 3));
    expect(alone.rows[0].values.beats).toEqual(seriesOf(beats(9)));
    expect(fromTerse(alone).rows).toEqual([
      { table: "days", id: "d2", deleted: 0, values: { beats: beats(9), note: "x" } },
    ]);
  });

  test("a revision 2 client is sent packed rows by column, a long value many rows hold once, and reads back the rows a revision 1 client is sent by row", () => {
    const meal = "oats with milk and a banana";
    const rows: PulledRow[] = ["a", "b", "c", "d"].map((id, n) => ({
      table: "meals",
      id,
      deleted: 0,
      values: { food: n === 2 ? "eggs" : meal, grams: 100 + n, note: n ? null : "first" },
    }));
    const response: SyncResponse = { head: 9, acked: 0, rejected: [], snapshot: true, rows, next: null };
    const columns = ["food", "grams", "note"];
    expect(terse(response, "s", 1).packed).toEqual([
      {
        table: "meals",
        columns,
        rows: [["a", meal, 100, "first"], ["b", meal, 101, null], ["c", "eggs", 102, null], ["d", meal, 103, null]],
      },
    ]);
    const sent = terse(response, "s", 2);
    expect(sent.packed).toEqual([
      {
        table: "meals",
        columns,
        cols: [["a", "b", "c", "d"], { d: [meal, "eggs"], i: [0, 0, 1, 0] }, [100, 101, 102, 103], ["first", null, null, null]],
      },
    ]);
    expect(fromTerse(JSON.parse(JSON.stringify(sent))).rows).toEqual(rows);
  });

  test("packed columns no server made are refused, not read as some rows", () => {
    const packed = (cols: unknown) => ({ head: 1, packed: [{ table: "meals", columns: ["food"], cols }] });
    expect(() => fromTerse(packed([["a", "b"]]) as never)).toThrow(TypeError);
    expect(() => fromTerse(packed([["a", "b"], ["x"]]) as never)).toThrow(TypeError);
    expect(() => fromTerse(packed([["a", "b"], { d: ["x"], i: [0, 1] }]) as never)).toThrow(TypeError);
  });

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

  test("400 when a paging cursor is sent with an empty space or alongside cursor 0", async () => {
    const emptySpaceAfter = await post(
      JSON.stringify({
        protocol: 2,
        client: "pager",
        cursor: 0,
        writes: [],
        space: "",
        after: { table: "notes", id: "n1" },
      }),
    );
    expect(emptySpaceAfter.status).toBe(400);

    const emptySpaceRefreshAfter = await post(
      JSON.stringify({
        protocol: 2,
        client: "pager",
        cursor: 1,
        writes: [],
        space: "",
        refresh: { tables: ["notes"], after: { table: "notes", id: "n1" } },
      }),
    );
    expect(emptySpaceRefreshAfter.status).toBe(400);

    const zeroCursorRefreshAfter = await post(
      JSON.stringify({
        protocol: 2,
        client: "pager",
        cursor: 0,
        writes: [],
        space: space.space(),
        refresh: { tables: ["notes"], after: { table: "notes", id: "n1" } },
      }),
    );
    expect(zeroCursorRefreshAfter.status).toBe(400);

    const bothAfters = await post(
      JSON.stringify({
        protocol: 2,
        client: "pager",
        cursor: 1,
        writes: [],
        space: space.space(),
        after: { table: "notes", id: "n1" },
        refresh: { tables: ["notes"], after: { table: "notes", id: "n1" } },
      }),
    );
    expect(bothAfters.status).toBe(400);
  });

  test("repeated paging requests with a wrong space fail with 409 instead of looping page 1, while adopting the space recovers", async () => {
    const paged = createSpace(bunSqlite(":memory:"), schema, { pageSize: 1 });
    paged.migrate();
    paged.write([
      { table: "notes", id: "a", op: "put", values: { n: 1 } },
      { table: "notes", id: "b", op: "put", values: { n: 2 } },
    ]);
    const send = (payload: Record<string, unknown>) =>
      handleSync(paged, new Request("http://x/sync", { method: "POST", body: JSON.stringify(payload) }));

    const wrong = {
      protocol: 2,
      client: "stuck",
      cursor: 0,
      writes: [],
      space: "wrong-space",
      after: { table: "notes", id: "a" },
    };
    for (let i = 0; i < 3; i++) {
      const res = await send(wrong);
      expect(res.status).toBe(200);
      expect((await res.json()).next).toEqual({ table: "notes", id: "a" });
    }
    const blocked = await send(wrong);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ space: paged.space() });

    const recovered = await send({ ...wrong, space: paged.space() });
    expect(recovered.status).toBe(200);
    const page2 = await recovered.json();
    expect(page2.rows.map((r: PulledRow) => r.id)).toEqual(["b"]);
    expect(page2.next).toBeNull();
  });

  test("a wrong-space paging lockout expires after the window so a client recovering from lost responses is not permanently stuck", async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date("2026-12-08T20:00:00Z"));
      const paged = createSpace(bunSqlite(":memory:"), schema, { pageSize: 1 });
      paged.migrate();
      paged.write([
        { table: "notes", id: "a", op: "put", values: { n: 1 } },
        { table: "notes", id: "b", op: "put", values: { n: 2 } },
      ]);
      const send = (payload: Record<string, unknown>) =>
        handleSync(paged, new Request("http://x/sync", { method: "POST", body: JSON.stringify(payload) }));
      const wrong = {
        protocol: 2,
        client: "flaky",
        cursor: 0,
        writes: [],
        space: "old-space",
        after: { table: "notes", id: "a" },
      };

      for (let i = 0; i < 3; i++) expect((await send(wrong)).status).toBe(200);
      expect((await send(wrong)).status).toBe(409);

      jest.advanceTimersByTime(60_000);
      expect((await send(wrong)).status).toBe(200);
    } finally {
      jest.useRealTimers();
    }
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
