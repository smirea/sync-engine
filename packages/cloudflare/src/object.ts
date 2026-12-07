import "./cloudflare-workers.d.ts";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import {
  createSpace,
  handleSync as syncOverHttp,
  isQuotaExceededError,
  LIVE_PROTOCOL,
  type Schema,
  type Space,
  type SpaceOptions,
  type SqlDriver,
} from "../../core/src/index.ts";
import { durableDriver, type DurableStorage } from "./driver.ts";
import {
  meteredStorage,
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
    const userOnHead = options?.onHead;
    this.space = createSpace(this.driver, schema, {
      ...options,
      onHead: (head) => {
        this.broadcast(JSON.stringify({ head }));
        userOnHead?.(head);
      },
    });
    ctx.blockConcurrencyWhile(async () => {
      try {
        this.space.migrate();
        this.migrated = true;
      } catch (error) {
        // Keep the DO constructible while tripped so /internal/quota-trip and 503 responses still answer cleanly.
        if (!isQuotaExceededError(error)) throw error;
      }
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  protected ensureMigrated(): void {
    if (this.migrated) return;
    this.space.migrate();
    this.migrated = true;
  }

  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === QUOTA_TRIP_PATH && this.quota) {
      return this.quota.handleQuotaTrip(request);
    }
    try {
      this.quota?.assertAdmitted();
      this.ensureMigrated();
      if (request.method === "POST" && pathname === "/sync") {
        return await syncOverHttp(this.space, request);
      }
      if (request.method === "GET" && pathname === "/live") {
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
          return new Response("expected a WebSocket", { status: 426 });
        }
        const { 0: client, 1: server } = new WebSocketPair();
        this.ctx.acceptWebSocket(server);
        server.send(JSON.stringify({ head: this.space.head(), space: this.space.space() }));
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
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(message);
      } catch {
        // a socket mid-close throws on send, and it has no one left to nudge
      }
    }
  }
}
