import { startSyncWorker } from "../src/worker.ts";
import { schema, sourcedSchema } from "./schema.ts";

const params = new URLSearchParams(self.location.search);
const endpoint = params.get("endpoint");
if (!endpoint) throw new Error("the test page passes ?endpoint=");
// WebKit keeps OPFS across persistent contexts, so each server, one per test, gets its own file.
const filename = `web-test-${new URL(endpoint).port}.db`;
if (params.has("sourced")) {
  startSyncWorker({
    schema: sourcedSchema,
    filename,
    token: null,
    authorize: (source, token) => `${token}:${source.id}`,
  });
} else {
  startSyncWorker({ schema, endpoint, filename, token: params.has("wait") ? null : undefined });
}
