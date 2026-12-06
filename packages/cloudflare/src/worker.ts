import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { withBearer } from "../../core/src/index.ts";
import type { QuotaGate } from "./quota.ts";

export type SyncOptions = {
  namespace: DurableObjectNamespace;
  spaceId: string;
  authorize(request: Request): boolean | Promise<boolean>;
  quotaGate?: QuotaGate;
};

export async function handleSync(
  request: Request,
  { namespace, spaceId, authorize, quotaGate }: SyncOptions,
): Promise<Response> {
  if (!(await authorize(withBearer(request)))) return new Response("unauthorized", { status: 401 });
  const blocked = quotaGate?.check(request);
  if (blocked) return blocked;
  // The stub speaks the Workers Request and Response types, which this tsconfig's Bun globals do not know.
  const stub = namespace.get(namespace.idFromName(spaceId)) as unknown as { fetch: typeof fetch };
  const response = await stub.fetch(request);
  return quotaGate ? quotaGate.observe(response) : response;
}
