import {
  createSpace,
  handleSync,
  LIVE_PROTOCOL,
  liveReader,
  type LiveReader,
  type Schema,
  type SpaceOptions,
  type SqlDriver,
  withBearer,
} from "../../core/src/index.ts";
import type { ServerWebSocket } from "bun";
import { bunSqlite } from "../../bun-sqlite/src/index.ts";

export type ServeOptions = (
  | { driver: SqlDriver; file?: never }
  | { file: string; driver?: never }
) & {
  schema: Schema;
  authorize(request: Request): boolean | Promise<boolean>;
  port?: number;
  hostname?: string;
  space?: SpaceOptions;
};

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST",
  "access-control-allow-headers": "authorization, content-type",
};

export function serve({
  schema,
  authorize,
  port,
  hostname,
  space: spaceOptions,
  ...storage
}: ServeOptions) {
  const sockets = new Set<ServerWebSocket<LiveReader>>();
  const userOnCommit = spaceOptions?.onCommit;
  const space = createSpace(storage.driver ?? bunSqlite(storage.file!), schema, {
    ...spaceOptions,
    onCommit: (commit) => {
      for (const socket of sockets) {
        const message = space.live(commit, socket.data);
        if (message !== null) socket.send(message);
      }
      userOnCommit?.(commit);
    },
  });
  space.migrate();
  const server = Bun.serve<LiveReader>({
    port,
    hostname,
    async fetch(request, server) {
      const route = `${request.method} ${new URL(request.url).pathname}`;
      if (route === "OPTIONS /sync") return new Response(null, { status: 204, headers: CORS });
      if (route !== "POST /sync" && route !== "GET /live")
        return new Response("not found", { status: 404 });
      // withBearer may rebuild the request, which moves the body, so /sync reads the normalized copy from here on.
      const normalized = withBearer(request);
      if (!(await authorize(normalized))) {
        // Bun 1.4 resets the connection when a response leaves before the request body was read, so a client would see
        // ECONNRESET, which reads as offline, instead of the 401 that stops it.
        if (request.method === "POST") await normalized.arrayBuffer();
        return new Response("unauthorized", { status: 401, headers: CORS });
      }
      if (route === "GET /live") {
        // Echo the subprotocol only when offered: a client that sent none, like the Swift one, fails on an echo.
        const offered = request.headers
          .get("sec-websocket-protocol")
          ?.split(",")
          .some((p) => p.trim() === LIVE_PROTOCOL);
        const headers = offered ? { "Sec-WebSocket-Protocol": LIVE_PROTOCOL } : undefined;
        if (server.upgrade(request, { headers, data: liveReader(request.url) })) return undefined;
        return new Response("expected a WebSocket upgrade", { status: 400 });
      }
      const response = await handleSync(space, normalized);
      for (const [header, value] of Object.entries(CORS)) response.headers.set(header, value);
      return response;
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        ws.send(space.greet(ws.data));
      },
      message(ws, message) {
        if (message === "ping") ws.send("pong");
      },
      close(ws) {
        sockets.delete(ws);
      },
    },
  });
  return server;
}
