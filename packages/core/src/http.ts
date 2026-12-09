import { z } from "zod";
import type { Space } from "./space.ts";
import { withoutSeries, withSeries, type WireValue } from "./series.ts";
import { rowKey } from "./sql.ts";
import type {
  LiveMessage,
  LiveReader,
  PackedRows,
  PulledRow,
  SyncRequest,
  SyncResponse,
  Value,
} from "./types.ts";

const ValueSchema = z.union([z.string(), z.number(), z.null()]);
const ValuesSchema = z.record(z.string(), ValueSchema);
const target = { seq: z.int(), table: z.string(), id: z.string() };
const WriteSchema = z.discriminatedUnion("op", [
  z.object({ ...target, op: z.literal("put"), values: ValuesSchema }),
  z.object({ ...target, op: z.literal("patch"), values: ValuesSchema }),
  z.object({ ...target, op: z.literal("delete") }),
]);

const AfterSchema = z.object({ table: z.string(), id: z.string() });
const body = {
  client: z.string().min(1),
  cursor: z.int().nonnegative(),
  writes: z.array(WriteSchema),
};
export const SyncRequestSchema = z
  .discriminatedUnion("protocol", [
    z.object({ protocol: z.literal(1), ...body }),
    z.object({
      protocol: z.literal(2),
      ...body,
      after: AfterSchema.optional(),
      space: z.string().optional(),
      refresh: z
        .object({
          tables: z.array(z.string()),
          after: AfterSchema.optional(),
          columns: z.record(z.string(), ValuesSchema).optional(),
        })
        .optional(),
      rev: z.int().nonnegative().optional(),
    }),
  ])
  .superRefine((req, ctx) => {
    if (req.protocol !== 2) return;
    if (req.space === "" && (req.after !== undefined || req.refresh?.after !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["space"],
        message: "after requires the space id returned by the first page",
      });
    }
    if (req.refresh?.after !== undefined && (req.cursor === 0 || req.after !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["refresh", "after"],
        message: "refresh.after cannot be sent with cursor 0 or after",
      });
    }
  });

/** A push of this many bytes or more goes up gzipped: below it the gzip frame costs about what it saves. */
export const GZIP_MIN_BYTES = 1024;
/**
 * On an answer that rejected writes, how many. A Worker in front of the object reads this instead of the body: reading
 * the body there costs its CPU on every sync, and makes the runtime compress the object's Brotli again, worse.
 */
export const REJECTED_HEADER = "x-sync-rejected";
/** The most a gzipped request may inflate to. A few bytes of gzip can hold gigabytes, and the server has 128 MB. */
export const MAX_INFLATED_BYTES = 32 * 1024 * 1024;

export class BodyTooLarge extends Error {}

/** Gzips a request body where the runtime can; null where it cannot, and the body goes up as it is. */
export async function gzipBody(text: string): Promise<ArrayBuffer | null> {
  if (typeof CompressionStream === "undefined") return null;
  const zipped = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(zipped).arrayBuffer();
}

/**
 * A request's body as text, inflated when the client sent it gzipped (`Content-Encoding: gzip`). An app that reads
 * the body before `handleSync`, as one that rewrites the client id does, reads it through this.
 */
export async function requestText(request: Request, limit = MAX_INFLATED_BYTES): Promise<string> {
  const encoding = request.headers.get("content-encoding")?.trim().toLowerCase();
  if (encoding !== "gzip" || !request.body) return request.text();
  const reader = request.body.pipeThrough(new DecompressionStream("gzip")).getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      throw new BodyTooLarge(`body inflates past ${limit} bytes`);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

const MAX_FOREIGN_AFTER = 3;
const FOREIGN_AFTER_WINDOW_MS = 60_000;
const MAX_TRACKED_FOREIGN = 64;
const foreignAfter = new WeakMap<
  object,
  Map<string, { count: number; windowStart: number; serverSpace: string }>
>();

/** `context` reaches the space's hooks; an app without hooks passes nothing. */
export async function handleSync<C = void>(
  space: Space<C>,
  request: Request,
  ...context: C extends void ? [] : [C]
): Promise<Response> {
  let body: unknown;
  try {
    body = JSON.parse(await requestText(request));
  } catch (error) {
    if (error instanceof BodyTooLarge) return Response.json({ error: error.message }, { status: 413 });
    return Response.json({ error: "body is not JSON" }, { status: 400 });
  }
  if (
    typeof body === "object" &&
    body !== null &&
    !Array.isArray(body) &&
    ![1, 2].includes(Reflect.get(body, "protocol"))
  ) {
    return Response.json({ error: "protocol 1 or 2 required" }, { status: 426 });
  }
  const parsed = SyncRequestSchema.safeParse(body);
  if (!parsed.success)
    return Response.json({ error: z.prettifyError(parsed.error) }, { status: 400 });
  const typed: SyncRequest = parsed.data;
  const foreignSpace =
    typed.protocol === 2 &&
    (typed.after !== undefined || typed.refresh?.after !== undefined) &&
    typed.space !== undefined
      ? typed.space
      : null;
  const foreignKey = foreignSpace !== null ? `${typed.client}\u0000${foreignSpace}` : null;
  const nowMs = Date.now();
  const tracked = foreignAfter.get(space);
  if (foreignKey && tracked) {
    const entry = tracked.get(foreignKey);
    if (entry) {
      if (nowMs - entry.windowStart >= FOREIGN_AFTER_WINDOW_MS) {
        tracked.delete(foreignKey);
      } else if (entry.count >= MAX_FOREIGN_AFTER && foreignSpace !== entry.serverSpace) {
        tracked.delete(foreignKey);
        tracked.set(foreignKey, entry);
        return Response.json(
          {
            error: "repeated paging request with wrong space; adopt response.space",
            space: entry.serverSpace,
          },
          { status: 409 },
        );
      }
    }
  }
  const response = space.sync(typed, context[0] as C);
  if (typed.protocol === 2) {
    if (foreignKey && response.space !== undefined && foreignSpace !== response.space) {
      let map = tracked;
      if (!map) {
        map = new Map();
        foreignAfter.set(space, map);
      }
      const prev = map.get(foreignKey);
      const active = prev && nowMs - prev.windowStart < FOREIGN_AFTER_WINDOW_MS ? prev : undefined;
      if (prev) map.delete(foreignKey);
      else if (map.size >= MAX_TRACKED_FOREIGN) map.delete(map.keys().next().value!);
      map.set(foreignKey, {
        count: (active?.count ?? 0) + 1,
        windowStart: active?.windowStart ?? nowMs,
        serverSpace: response.space,
      });
    } else if (tracked) {
      const prefix = `${typed.client}\u0000`;
      for (const key of tracked.keys()) {
        if (key.startsWith(prefix)) tracked.delete(key);
      }
    }
  }
  return Response.json(
    typed.protocol === 2 && (typed.rev ?? 0) >= 1 ? terse(response, typed.space, typed.rev) : response,
    response.rejected.length ? { headers: { [REJECTED_HEADER]: String(response.rejected.length) } } : undefined,
  );
}

/**
 * One column of packed rows as a revision 2 reader is sent it: a value per row, or each distinct value once in `d` and
 * a position in it per row in `i`.
 */
export type PackedColumn = WireValue[] | { d: (string | null)[]; i: number[] };
/** Packed rows by column: the ids first, then each of `columns` in order. */
export type PackedColumns = { table: string; columns: string[]; cols: PackedColumn[] };

/** A response on the wire to a revision 1 client: `packed` holds rows that `rows` then leaves out. */
export type TerseResponse = Partial<SyncResponse> & { packed?: (PackedRows | PackedColumns)[] };

/**
 * The response as a revision 1 client is sent it: what holds no news is left out, and `fromTerse` puts it back. Most
 * responses answer a push or an empty pull, where this is all but `head` and `acked`. A revision 2 client is sent
 * long series of numbers as `Series`.
 */
export function terse(response: SyncResponse, space: string | undefined, rev = 1): TerseResponse {
  const { snapshot, rows, next, space: own, patches, ...rest } = response;
  const { packed, loose } = pack(rev >= 2 ? withSeries(rows) : rows);
  return {
    ...rest,
    ...(patches ? { patches: rev >= 2 ? withSeries(patches) : patches } : {}),
    ...(snapshot ? { snapshot } : {}),
    ...(loose.length ? { rows: loose } : {}),
    ...(packed.length ? { packed: rev >= 2 ? packed.map(byColumn) : packed } : {}),
    ...(next ? { next } : {}),
    ...(own !== undefined && own !== space ? { space: own } : {}),
  };
}

/**
 * Live rows of one table that carry the same columns go out as arrays, with the table and the column names said once:
 * a page of small rows is half names otherwise. Rows are applied in order, so a response that names a row twice
 * stays as it is.
 */
function pack(rows: PulledRow[]): { packed: PackedRows[]; loose: PulledRow[] } {
  const groups = new Map<string, PackedRows>();
  const group = new Map<PulledRow, PackedRows>();
  const keys = new Set<string>();
  for (const row of rows) {
    keys.add(rowKey(row.table, row.id));
    if (row.deleted) continue;
    const columns = Object.keys(row.values);
    const shape = [row.table, ...columns].join("\u0000");
    if (!groups.has(shape)) groups.set(shape, { table: row.table, columns, rows: [] });
    const packed = groups.get(shape)!;
    packed.rows.push([row.id, ...columns.map((name) => row.values[name]!)]);
    group.set(row, packed);
  }
  if (keys.size !== rows.length) return { packed: [], loose: rows };
  return {
    packed: [...groups.values()].filter((packed) => packed.rows.length > 1),
    loose: rows.filter((row) => (group.get(row)?.rows.length ?? 0) < 2),
  };
}

/** A column is sent as a dictionary when its repeats come to more than this many characters a row. */
const DICTIONARY_GAIN = 8;

function dictionary(column: WireValue[]): PackedColumn {
  const places = new Map<string | null, number>();
  const d: (string | null)[] = [];
  const i: number[] = [];
  let repeated = 0;
  for (const value of column) {
    if (value !== null && typeof value !== "string") return column;
    let place = places.get(value);
    if (place === undefined) {
      place = d.length;
      places.set(value, place);
      d.push(value);
    } else {
      repeated += value?.length ?? 0;
    }
    i.push(place);
  }
  return repeated > DICTIONARY_GAIN * column.length ? { d, i } : column;
}

/**
 * Packed rows turned on their side for a revision 2 reader. A column's values resemble each other more than a row's
 * do, so compression finds more to share, and a value many rows hold, such as the food logged every morning, is sent
 * once however far apart its rows are: gzip looks back 32 KB and no further.
 */
const byColumn = ({ table, columns, rows }: PackedRows): PackedColumns => ({
  table,
  columns,
  cols: Array.from({ length: columns.length + 1 }, (_, at) => {
    const column = rows.map((row) => row[at] as WireValue);
    return at ? dictionary(column) : column;
  }),
});

function byRow({ columns, cols }: PackedColumns): WireValue[][] {
  if (!Array.isArray(cols) || cols.length !== columns.length + 1) {
    throw new TypeError("packed columns that are not the id and one per name");
  }
  const read = cols.map((column) => {
    if (Array.isArray(column)) return column;
    return column.i.map((place) => {
      if (!Number.isInteger(place) || place < 0 || place >= column.d.length) {
        throw new TypeError("a packed value its dictionary does not hold");
      }
      return column.d[place]!;
    });
  });
  const count = read[0]!.length;
  if (read.some((column) => column.length !== count)) throw new TypeError("packed columns of different lengths");
  return Array.from({ length: count }, (_, row) => read.map((column) => column[row]!));
}

const unpack = (packed: PackedRows | PackedColumns): PulledRow[] =>
  ("cols" in packed ? byRow(packed) : packed.rows).map(([id, ...values]) => ({
    table: packed.table,
    id: String(id),
    deleted: 0,
    values: Object.fromEntries(packed.columns.map((name, i) => [name, (values[i] ?? null) as Value])),
  }));

/** A response as it was before `terse`, for a client to read whichever server sent it. */
export const fromTerse = ({ packed, patches, ...response }: TerseResponse): SyncResponse => ({
  head: 0,
  acked: 0,
  rejected: [],
  snapshot: false,
  next: null,
  ...response,
  ...(patches ? { patches: withoutSeries(patches) } : {}),
  rows: withoutSeries([...(response.rows ?? []), ...(packed ?? []).flatMap(unpack)]),
});

/** A socket message's rows as the store holds them. */
export const fromLive = (message: LiveMessage): LiveMessage => ({
  ...message,
  ...(message.rows ? { rows: withoutSeries(message.rows) } : {}),
  ...(message.patches ? { patches: withoutSeries(message.patches) } : {}),
});

export const LIVE_PROTOCOL = "sync-engine.v1";

/** Reads what a client put in the query of its `/live` URL. One that put nothing there gets nudges, as before. */
export function liveReader(url: string | URL): LiveReader {
  const query = new URL(url).searchParams;
  const natural = (name: string) => {
    const raw = query.get(name);
    return raw !== null && /^\d+$/.test(raw) ? Number(raw) : null;
  };
  return {
    rev: natural("rev") ?? 0,
    // A server keeps this with the socket, where space is short.
    client: query.get("client")?.slice(0, 64) || null,
    cursor: natural("cursor"),
    space: query.get("space"),
  };
}

export function bearerToken(request: Request): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  if (match) return match[1]!;
  const protocols = request.headers.get("sec-websocket-protocol")?.split(",") ?? [];
  const entry = protocols.map((p) => p.trim()).find((p) => p.startsWith("bearer."));
  return entry ? entry.slice("bearer.".length) : null;
}

/**
 * What the app's `authorize` sees. The Swift client sends the bearer on the `/live` upgrade as a header and a browser
 * can only send it as a subprotocol, so the subprotocol form is copied into `Authorization` and an owner check reads
 * one place. Servers still upgrade the original request.
 */
export function withBearer(request: Request): Request {
  if (request.headers.has("authorization")) return request;
  const token = bearerToken(request);
  if (!token) return request;
  const headers = new Headers(request.headers);
  headers.set("authorization", `Bearer ${token}`);
  return new Request(request, { headers });
}
