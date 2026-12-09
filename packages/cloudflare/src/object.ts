import "./cloudflare-workers.d.ts";
import type { DurableObjectState, WebSocket } from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import {
  createSpace,
  handleSync as syncOverHttp,
  isQuotaExceededError,
  LIVE_PROTOCOL,
  liveReader,
  type LiveReader,
  type Schema,
  type Space,
  type SpaceOptions,
  type SqlDriver,
} from "../../core/src/index.ts";
import { compressed } from "./compress.ts";
import { durableDriver, type DurableStorage } from "./driver.ts";
import {
  meteredStorage,
  QUOTA_RESET_PATH,
  QUOTA_TRIP_PATH,
  quotaTrippedResponse,
  type QuotaConfig,
  type QuotaController,
} from "./quota.ts";

export type SpaceObjectOptions = SpaceOptions & {
  quota?: QuotaConfig;
};

export class SpaceObject<Env = unknown> extends DurableObject<Env> {
  protected readonly storage: DurableStorage;
  protected readonly driver: SqlDriver;
  protected readonly quota: QuotaController | null;
  protected readonly space: Space;
  protected migrated = false;

  constructor(ctx: DurableObjectState, env: Env, schema: Schema, options?: SpaceObjectOptions) {
    super(ctx, env);
    if (options?.quota) {
      const metered = meteredStorage(ctx.storage, {
        ...options.quota,
        waitUntil: options.quota.waitUntil ?? ((p) => ctx.waitUntil(p)),
      });
      this.storage = metered.storage;
      this.quota = metered.quota;
    } else {
      this.storage = ctx.storage;
      this.quota = null;
    }
    // oxlint-disable-next-line sync-engine/no-unmetered-driver -- storage is metered above when quota is configured
    this.driver = durableDriver(this.storage);
    const userOnCommit = options?.onCommit;
    this.space = createSpace(this.driver, schema, {
      ...options,
      onCommit: (commit) => {
        for (const socket of this.ctx.getWebSockets()) {
          // What the socket's client said when it connected, which outlives hibernation with the socket.
          const reader = (socket.deserializeAttachment() ?? { rev: 0, client: null }) as Reader;
          const message = this.space.live(commit, reader);
          if (message !== null) this.send(socket, message);
        }
        userOnCommit?.(commit);
      },
    });
    ctx.blockConcurrencyWhile(async () => {
      try {
        this.migrate();
      } catch (error) {
        // Keep the DO constructible while tripped so /internal/quota-trip and 503 responses still answer cleanly.
        if (!isQuotaExceededError(error)) throw error;
      }
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  protected ensureMigrated(): void {
    if (!this.migrated) this.migrate();
  }

  private migrate() {
    if (this.quota) this.quota.exempt(() => this.space.migrate());
    else this.space.migrate();
    this.migrated = true;
  }

  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === QUOTA_TRIP_PATH && this.quota) {
      return this.quota.handleQuotaTrip(request);
    }
    if (request.method === "POST" && pathname === QUOTA_RESET_PATH && this.quota) {
      return this.quota.handleQuotaReset(request);
    }
    try {
      this.quota?.assertAdmitted();
      this.ensureMigrated();
      if (request.method === "POST" && pathname === "/sync") {
        return await compressed(request, await syncOverHttp(this.space, request));
      }
      if (request.method === "GET" && pathname === "/live") {
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
          return new Response("expected a WebSocket", { status: 426 });
        }
        const { 0: client, 1: server } = new WebSocketPair();
        const reader = liveReader(request.url);
        this.ctx.acceptWebSocket(server);
        server.serializeAttachment({ rev: reader.rev, client: reader.client } satisfies Reader);
        server.send(this.space.greet(reader));
        const offered = request.headers
          .get("sec-websocket-protocol")
          ?.split(",")
          .some((p) => p.trim() === LIVE_PROTOCOL);
        return new Response(null, {
          status: 101,
          webSocket: client,
          headers: offered ? { "Sec-WebSocket-Protocol": LIVE_PROTOCOL } : {},
        } as ResponseInit);
      }
      return new Response("not found", { status: 404 });
    } catch (error) {
      if (isQuotaExceededError(error)) return quotaTrippedResponse(error);
      throw error;
    }
  }

  protected broadcast(message: string) {
    for (const socket of this.ctx.getWebSockets()) this.send(socket, message);
  }

  private send(socket: WebSocket, message: string) {
    try {
      socket.send(message);
    } catch {
      // a socket mid-close throws on send, and it has no one left to tell
    }
  }
}

type Reader = Pick<LiveReader, "rev" | "client">;
