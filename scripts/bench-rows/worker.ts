import type { DurableObjectNamespace, DurableObjectState } from "@cloudflare/workers-types";
import { handleSync, SpaceObject } from "../../packages/cloudflare/src/index.ts";
import { schema } from "./schema.ts";

type Env = { SPACE: DurableObjectNamespace };

export class Space extends SpaceObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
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
