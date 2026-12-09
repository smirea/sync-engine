import type { DurableObjectNamespace, DurableObjectState } from "@cloudflare/workers-types";
import { handleSync, SpaceObject } from "../../packages/cloudflare/src/index.ts";
import { schema } from "./schema.ts";

type Env = { SPACE: DurableObjectNamespace; LEGACY?: string };

/** The tables as the engine created them before it keyed new ones without a rowid, which its first migrate rebuilds. */
const LEGACY_TABLES = [
  "CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT, kind TEXT NOT NULL DEFAULT 'note', done INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL DEFAULT 0)",
  'CREATE TABLE IF NOT EXISTS _changes ("table" TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER, PRIMARY KEY ("table", id))',
  "CREATE TABLE IF NOT EXISTS _clients (client TEXT PRIMARY KEY, seq INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value)",
];

export class Space extends SpaceObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    if (env.LEGACY) {
      // oxlint-disable-next-line sync-engine/no-raw-do-sql -- the bench sets up an older database before the engine opens it
      for (const table of LEGACY_TABLES) ctx.storage.sql.exec(table);
      // A value in the storage API makes the platform's own `_cf_` tables, which an app's object has beside the engine's.
      ctx.storage.kv.put("legacy", true);
    }
    super(ctx, env, schema, {
      quota: { project: "bench", limits: { rowsRead: 1e9, rowsWritten: 1e9 } },
    });
  }

  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/meter") return Response.json(this.quota!.snapshot());
    return super.fetch(request);
  }
}

export default {
  fetch: (request: Request, env: Env) => {
    if (new URL(request.url).pathname === "/meter") {
      const stub = env.SPACE.get(env.SPACE.idFromName("bench")) as unknown as { fetch: typeof fetch };
      return stub.fetch(request as never);
    }
    return handleSync(request, { namespace: env.SPACE, spaceId: "bench", authorize: () => true });
  },
};
