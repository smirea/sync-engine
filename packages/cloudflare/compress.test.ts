import { expect, test } from "bun:test";
import { brotliDecompressSync } from "node:zlib";
import { BROTLI_MIN_BYTES, compressed } from "./src/compress.ts";

const answer = (chars: number, status = 200) =>
  new Response(JSON.stringify({ rows: "oat milk ".repeat(Math.ceil(chars / 9)).slice(0, chars - 11) }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
/** A request as the edge hands it over: `Accept-Encoding` replaced, and what the client named kept on `cf`. */
const reader = (named: string | null, edge?: string) =>
  Object.assign(
    new Request("https://space/sync", { method: "POST", headers: named === null ? {} : { "accept-encoding": edge ?? named } }),
    edge === undefined ? {} : { cf: { clientAcceptEncoding: named ?? "" } },
  );
const sent = async (request: Request, response: Response) => {
  const out = await compressed(request, response);
  return { encoding: out.headers.get("content-encoding"), type: out.headers.get("content-type"), bytes: Buffer.from(await out.arrayBuffer()) };
};

test("an answer of a kilobyte or more goes to a reader that named br as Brotli of the same bytes", async () => {
  const text = await answer(20_000).text();
  for (const request of [reader("gzip, deflate, br"), reader("br;q=1.0, gzip;q=0.8"), reader("gzip, deflate, br, zstd", "gzip, br")]) {
    const out = await sent(request, answer(20_000));
    expect({ encoding: out.encoding, type: out.type }).toEqual({ encoding: "br", type: "application/json" });
    expect(out.bytes.length).toBeLessThan(text.length / 10);
    expect(brotliDecompressSync(out.bytes).toString()).toBe(text);
  }
});

test("a shorter answer, one that is not a 200 of JSON, and a reader that did not name br get the answer as it was", async () => {
  const image = new Response("j".repeat(20_000), { headers: { "content-type": "image/jpeg" } });
  expect(await compressed(reader("br"), image)).toBe(image);
  const short = await answer(BROTLI_MIN_BYTES - 1).text();
  expect(await sent(reader("br"), answer(BROTLI_MIN_BYTES - 1))).toEqual({ encoding: null, type: "application/json", bytes: Buffer.from(short) });
  const long = await answer(20_000).text();
  const failed = await answer(20_000, 503).text();
  expect((await sent(reader("br"), answer(20_000, 503))).bytes.toString()).toBe(failed);
  for (const request of [reader(null), reader("gzip"), reader("gzip, br;q=0"), reader("gzip", "gzip, br"), reader("identity", "gzip, br")]) {
    expect(await sent(request, answer(20_000))).toEqual({ encoding: null, type: "application/json", bytes: Buffer.from(long) });
  }
});
