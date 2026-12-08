import { z } from "zod";
import type { Space } from "./space.ts";
import type { LiveReader, SyncRequest, SyncResponse } from "./types.ts";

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
export const SyncRequestSchema = z.discriminatedUnion("protocol", [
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
]);

/** `context` reaches the space's hooks; an app without hooks passes nothing. */
export async function handleSync<C = void>(
  space: Space<C>,
  request: Request,
  ...context: C extends void ? [] : [C]
): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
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
  const response = space.sync(typed, context[0] as C);
  return Response.json(
    typed.protocol === 2 && (typed.rev ?? 0) >= 1 ? terse(response, typed.space) : response,
  );
}

/**
 * The response as a revision 1 client is sent it: what holds no news is left out, and `fromTerse` puts it back. Most
 * responses answer a push or an empty pull, where this is all but `head` and `acked`.
 */
export function terse(response: SyncResponse, space: string | undefined): Partial<SyncResponse> {
  const { snapshot, rows, next, space: own, ...rest } = response;
  return {
    ...rest,
    ...(snapshot ? { snapshot } : {}),
    ...(rows.length ? { rows } : {}),
    ...(next ? { next } : {}),
    ...(own !== undefined && own !== space ? { space: own } : {}),
  };
}

/** A response as it was before `terse`, for a client to read whichever server sent it. */
export const fromTerse = (response: Partial<SyncResponse>): SyncResponse => ({
  head: 0,
  acked: 0,
  rejected: [],
  snapshot: false,
  rows: [],
  next: null,
  ...response,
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
