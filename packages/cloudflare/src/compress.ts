import { brotliCompressSync, constants } from "node:zlib";

/** Below this many bytes an answer goes out as it is: the edge compresses it about as well as anything can. */
export const BROTLI_MIN_BYTES = 1024;
/**
 * The largest answer compressed at quality 10, which costs a Durable Object about a second of CPU a megabyte. A larger
 * one is compressed at quality 9, a seventh of that.
 */
export const BROTLI_BEST_BYTES = 1_500_000;

/** Whether the client itself named `br`: the edge replaces `Accept-Encoding` and keeps the original on `cf`. */
function acceptsBrotli(request: Request): boolean {
  const cf = (request as { cf?: { clientAcceptEncoding?: string } }).cf;
  const named = cf?.clientAcceptEncoding ?? request.headers.get("accept-encoding") ?? "";
  return named.split(",").some((entry) => {
    const [name, ...params] = entry.split(";");
    return name!.trim().toLowerCase() === "br" && !params.some((param) => /^\s*q=0(\.0*)?\s*$/i.test(param));
  });
}

/**
 * A JSON answer as Brotli for a reader that accepts it. The edge compresses a Worker's answer at a low level and
 * passes one that is already compressed through as it is, so the CPU a Durable Object spends here is bytes off the
 * wire: a quarter of a megabyte answer. Anything but a 200 of JSON is returned untouched and unread, a stream included.
 */
export async function compressed(request: Request, response: Response): Promise<Response> {
  if (response.status !== 200 || response.headers.has("content-encoding")) return response;
  if (!/^application\/json\b/i.test(response.headers.get("content-type") ?? "")) return response;
  if (!acceptsBrotli(request)) return response;
  const body = new Uint8Array(await response.arrayBuffer());
  const headers = new Headers(response.headers);
  if (body.length < BROTLI_MIN_BYTES) return new Response(body, { status: 200, headers });
  const packed = brotliCompressSync(body, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: body.length <= BROTLI_BEST_BYTES ? 10 : 9,
      [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
    },
  });
  headers.set("content-encoding", "br");
  // Without `encodeBody: "manual"` the runtime would compress the compressed bytes again.
  // Copied out of the Buffer: a DOM `Response` takes bytes over an `ArrayBuffer`, which a pooled Buffer is not.
  return new Response(new Uint8Array(packed), { status: 200, headers, encodeBody: "manual" } as ResponseInit);
}
