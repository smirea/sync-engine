import type {
  DurableObjectStorage,
  SqlStorageCursor,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import {
  isMissingMetaTableError,
  QuotaExceededError,
  type QuotaDimension,
} from "../../core/src/index.ts";

export const DEFAULT_ROWS_READ_LIMIT = 250_000;
export const DEFAULT_ROWS_WRITTEN_LIMIT = 20_000;
export const DEFAULT_CHECKPOINT_READS = 5_000;
export const DEFAULT_CHECKPOINT_WRITES = 500;
export const DEFAULT_CLOUDFLARE_COOLDOWN_MS = 60_000;
export const DEFAULT_GATE_PROBE_MS = 60_000;
export const QUOTA_TRIP_PATH = "/internal/quota-trip";
export const QUOTA_RESET_PATH = "/internal/quota-reset";
export const QUOTA_TRIPPED_HEADER = "X-Quota-Tripped";
export const QUOTA_SIGNATURE_HEADER = "X-Quota-Signature";

const DAY_MS = 86_400_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Recognizes Cloudflare's native Durable Object SQLite free-tier quota errors so DOs degrade to 503 instead of 500. */
function isCloudflareQuotaError(error: unknown): QuotaDimension | null {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (!message.includes("exceeded") && !message.includes("quota") && !message.includes("free tier")) {
    return null;
  }
  if (message.includes("rows written") || message.includes("row written")) return "rows_written";
  if (message.includes("rows read") || message.includes("row read")) return "rows_read";
  if (message.includes("durable objects free tier")) return "rows_read";
  return null;
}

export type QuotaLimits = {
  rowsRead?: number;
  rowsWritten?: number;
};

export type QuotaWebhookConfig = {
  url: string;
  secret: string;
};

export type QuotaConfig = {
  project: string;
  limits?: QuotaLimits;
  checkpointReads?: number;
  checkpointWrites?: number;
  cloudflareCooldownMs?: number;
  webhook?: QuotaWebhookConfig;
  tripSecret?: string;
  /**
   * Whether the work running now may use storage while the breaker is tripped, such as an owner's request to reset
   * it. Its rows still count. Requests run concurrently, so an app answers from its own async context
   * (`AsyncLocalStorage`), never from a flag it sets and clears.
   */
  isExempt?: () => boolean;
  now?: () => number;
  fetch?: typeof fetch;
  waitUntil?: (promise: Promise<unknown>) => void;
};

export type QuotaSnapshot = {
  project: string;
  day: string;
  rowsRead: number;
  rowsWritten: number;
  rowsReadLimit: number;
  rowsWrittenLimit: number;
  tripped: boolean;
  trippedDimension: QuotaDimension | null;
  trippedAt: number | null;
  skippedBackupDay: string | null;
};

export type QuotaController = {
  snapshot(): QuotaSnapshot;
  isTripped(): boolean;
  assertAdmitted(): void;
  nextResetAt(): number;
  markSkippedBackup(): void;
  consumeSkippedBackup(): string | null;
  handleQuotaTrip(request: Request): Promise<Response>;
  handleQuotaReset(request: Request): Promise<Response>;
  tripLocally(dimension: QuotaDimension, observed: number, limit: number): void;
  flush(): void;
  /**
   * Reopens today's budget: zeroes both counters, clears the trip, and lets a later trip today alert again. A native
   * Cloudflare cooldown stays, since that limit is the platform's. Answers the fresh snapshot. Throws inside a
   * transaction.
   */
  reset(): QuotaSnapshot;
  /**
   * Runs synchronous work, such as a migration, that the breaker does not stop partway. A migration stopped partway
   * rolls back and runs again on the next wake, writing its rows each day without ever finishing. It starts only where
   * other work would be admitted; its rows count, and a limit they cross trips the breaker once the work is done.
   */
  exempt<T>(work: () => T): T;
};

export type QuotaGate = {
  check(request?: Request): Response | null;
  observe(response: Response): Response;
  trip(day: string): void;
  clear(): void;
};

type PersistedQuotaState = {
  day: string;
  rowsRead: number;
  rowsWritten: number;
  tripped: boolean;
  trippedDimension: QuotaDimension | null;
  trippedAt: number | null;
  notifiedDay: string | null;
  skippedBackupDay: string | null;
};

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function nextUtcMidnightMs(ms: number): number {
  return (Math.floor(ms / DAY_MS) + 1) * DAY_MS;
}

export function secondsUntilNextUtcMidnight(ms: number): number {
  return Math.max(1, Math.ceil((nextUtcMidnightMs(ms) - ms) / 1000));
}

export function quotaTrippedResponse(
  input:
    | QuotaExceededError
    | {
        day: string;
        retryAfterSeconds?: number;
        dimension?: QuotaDimension;
        project?: string;
        transient?: boolean;
      },
  nowMs = Date.now(),
): Response {
  const day = input.day;
  const transient = input.transient === true;
  const retryAfterSeconds =
    input.retryAfterSeconds ??
    (transient
      ? Math.ceil(DEFAULT_CLOUDFLARE_COOLDOWN_MS / 1000)
      : secondsUntilNextUtcMidnight(nowMs));
  const dimension = input.dimension ?? "rows_read";
  return Response.json(
    {
      ok: false,
      error: "quota_tripped",
      project: input.project,
      day,
      dimension,
      retryAfterSeconds,
      ...(transient ? { transient: true } : {}),
    },
    {
      status: 503,
      headers: {
        "Cache-Control": "no-store",
        "Retry-After": String(retryAfterSeconds),
        [QUOTA_TRIPPED_HEADER]: transient ? "transient" : day,
      },
    },
  );
}

export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export async function signQuotaWebhook(body: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  const hex = Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
  return `sha256=${hex}`;
}

/**
 * Stops requests at the Worker once the object answered tripped. Every `probeMs` one request goes through anyway, so
 * an isolate learns of a reset from the object's next untripped answer. Pass `observe` only the object's responses.
 */
export function createQuotaGate(options?: {
  project?: string;
  now?: () => number;
  probeMs?: number;
}): QuotaGate {
  const now = options?.now ?? Date.now;
  const probeMs = options?.probeMs ?? DEFAULT_GATE_PROBE_MS;
  let trippedDay: string | null = null;
  let lastProbe = 0;
  let transientBlockedUntil = 0;
  return {
    check(request?: Request): Response | null {
      if (request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === QUOTA_TRIP_PATH || pathname === QUOTA_RESET_PATH || pathname === "/internal/health") {
          return null;
        }
      }
      const current = now();
      const today = utcDay(current);
      if (trippedDay === today) {
        if (current - lastProbe < probeMs) {
          return quotaTrippedResponse({ day: today, project: options?.project }, current);
        }
        lastProbe = current;
      }
      if (current < transientBlockedUntil) {
        return quotaTrippedResponse(
          {
            day: today,
            project: options?.project,
            retryAfterSeconds: Math.max(1, Math.ceil((transientBlockedUntil - current) / 1000)),
            transient: true,
          },
          current,
        );
      }
      return null;
    },
    observe(response: Response): Response {
      const current = now();
      const header = response.headers.get(QUOTA_TRIPPED_HEADER)?.trim();
      if (header === utcDay(current)) {
        if (trippedDay !== header) lastProbe = current;
        trippedDay = header;
      } else if (!header) {
        trippedDay = null;
      } else if (header === "transient") {
        const retryAfter = Number(response.headers.get("retry-after")?.trim() ?? "");
        const cooldownMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : DEFAULT_CLOUDFLARE_COOLDOWN_MS;
        transientBlockedUntil = Math.max(transientBlockedUntil, current + cooldownMs);
      }
      return response;
    },
    trip(day: string): void {
      if (!DAY_RE.test(day)) return;
      trippedDay = day;
      lastProbe = now();
    },
    clear(): void {
      trippedDay = null;
    },
  };
}

function bearerSecret(request: Request): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  return match ? match[1]! : null;
}

/**
 * Checks the `Authorization: Bearer` header against the configured quota control secret, returning a 503 or 401
 * denial response when unauthorized and null when admitted. Safe to run in the stateless Worker before waking the DO.
 */
export function authorizeQuotaControl(
  request: Request,
  tripSecret: string | null | undefined,
): Response | null {
  if (!tripSecret) {
    return Response.json({ ok: false, error: "quota trip secret not configured" }, { status: 503 });
  }
  const presented = bearerSecret(request);
  if (!presented || !timingSafeEqual(presented, tripSecret)) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  return null;
}

export type QuotaControlOptions = {
  secret: string | null | undefined;
  /** Forwards an already-authorized control request to the Durable Object. */
  forward(request: Request): Promise<Response>;
  gate?: QuotaGate;
  /** Handle `POST /internal/quota-reset` with the same bearer secret. Default `true`. */
  reset?: boolean;
  /** Optional bearer-authenticated `GET` health route (for example `"/internal/health"`). */
  healthPath?: string;
  now?: () => number;
};

/**
 * Handles internal quota control routes (`POST /internal/quota-trip`, `POST /internal/quota-reset`, and an optional
 * `GET` health route) at the stateless Worker edge, authenticating the bearer secret before calling `forward` so
 * unauthenticated probes never wake the Durable Object, and updating `gate` on success. Returns `null` for all other
 * requests.
 */
export async function handleQuotaControl(
  request: Request,
  options: QuotaControlOptions,
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const isTrip = request.method === "POST" && pathname === QUOTA_TRIP_PATH;
  const isReset =
    options.reset !== false && request.method === "POST" && pathname === QUOTA_RESET_PATH;
  const isHealth =
    options.healthPath !== undefined && request.method === "GET" && pathname === options.healthPath;
  if (!isTrip && !isReset && !isHealth) return null;
  const denied = authorizeQuotaControl(request, options.secret);
  if (denied) return denied;
  const response = await options.forward(request);
  if (response.ok && options.gate) {
    if (isTrip) options.gate.trip(utcDay((options.now ?? Date.now)()));
    else if (isReset) options.gate.clear();
  }
  return response;
}

/**
 * Wraps a Durable Object `DurableObjectStorage` so every SQL query — whether through `durableDriver` or Drizzle — is
 * metered against daily per-project read/write budgets, persists coarse checkpoints and tripped days to `_meta['quota']`
 * safely outside rolled-back transactions, and triggers one signed T3 review webhook per tripped UTC day.
 */
export function meteredStorage<S extends Pick<DurableObjectStorage, "sql" | "transactionSync">>(
  rawStorage: S,
  config: QuotaConfig,
): { storage: S; quota: QuotaController } {
  const now = config.now ?? Date.now;
  const fetchFn = config.fetch ?? globalThis.fetch;
  const rowsReadLimit = config.limits?.rowsRead ?? DEFAULT_ROWS_READ_LIMIT;
  const rowsWrittenLimit = config.limits?.rowsWritten ?? DEFAULT_ROWS_WRITTEN_LIMIT;
  const checkpointReads = config.checkpointReads ?? DEFAULT_CHECKPOINT_READS;
  const checkpointWrites = config.checkpointWrites ?? DEFAULT_CHECKPOINT_WRITES;
  const cloudflareCooldownMs = config.cloudflareCooldownMs ?? DEFAULT_CLOUDFLARE_COOLDOWN_MS;
  // oxlint-disable-next-line sync-engine/no-raw-do-sql -- approved metering composition root
  const rawSql = rawStorage.sql;

  let loaded = false;
  let txDepth = 0;
  let persistedRead = 0;
  let persistedWrite = 0;
  let persistedTripped = false;
  let cfBlockedUntil = 0;
  let cfBlockedDimension: QuotaDimension | null = null;
  let cfBlockedAt: number | null = null;
  let state: PersistedQuotaState = {
    day: utcDay(now()),
    rowsRead: 0,
    rowsWritten: 0,
    tripped: false,
    trippedDimension: null,
    trippedAt: null,
    notifiedDay: null,
    skippedBackupDay: null,
  };

  function rolloverIfNeeded() {
    const today = utcDay(now());
    if (state.day === today) return;
    state = {
      day: today,
      rowsRead: 0,
      rowsWritten: 0,
      tripped: false,
      trippedDimension: null,
      trippedAt: null,
      notifiedDay: state.notifiedDay === today ? today : null,
      skippedBackupDay: state.skippedBackupDay,
    };
    persistedRead = 0;
    persistedWrite = 0;
    persistedTripped = false;
  }

  /**
   * Cloudflare's daily free-tier reset propagates asynchronously after 00:00 UTC, so an upstream
   * quota rejection enters a short in-memory probe cooldown instead of latching for the whole day.
   */
  function latchCloudflareQuota(dim: QuotaDimension) {
    const current = now();
    cfBlockedAt = current;
    cfBlockedUntil = current + cloudflareCooldownMs;
    cfBlockedDimension = dim;
  }

  function isCloudflareBlocked(): boolean {
    return now() < cfBlockedUntil;
  }

  function ensureLoaded() {
    rolloverIfNeeded();
    if (loaded) return;
    if (isCloudflareBlocked()) return;
    const today = state.day;
    try {
      const row = rawSql.exec("SELECT value FROM _meta WHERE key = 'quota'").toArray()[0];
      loaded = true;
      if (row && typeof row.value === "string") {
        const parsed = JSON.parse(row.value) as Partial<PersistedQuotaState>;
        const keptSkippedBackup =
          state.skippedBackupDay ??
          (typeof parsed.skippedBackupDay === "string" ? parsed.skippedBackupDay : null);
        if (parsed.day === today) {
          const storedRead = Number(parsed.rowsRead ?? 0);
          const storedWrite = Number(parsed.rowsWritten ?? 0);
          const storedTripped = Boolean(parsed.tripped);
          state = {
            day: today,
            rowsRead: state.rowsRead + storedRead,
            rowsWritten: state.rowsWritten + storedWrite,
            tripped: state.tripped || storedTripped,
            trippedDimension: state.trippedDimension ?? parsed.trippedDimension ?? null,
            trippedAt:
              state.trippedAt ?? (typeof parsed.trippedAt === "number" ? parsed.trippedAt : null),
            notifiedDay:
              state.notifiedDay ??
              (typeof parsed.notifiedDay === "string" ? parsed.notifiedDay : null),
            skippedBackupDay: keptSkippedBackup,
          };
          persistedRead = storedRead;
          persistedWrite = storedWrite;
          persistedTripped = storedTripped;
          return;
        }
        state = {
          ...state,
          day: today,
          skippedBackupDay: keptSkippedBackup,
        };
        persistedRead = 0;
        persistedWrite = 0;
        persistedTripped = false;
      }
    } catch (error) {
      const cfDim = isCloudflareQuotaError(error);
      if (cfDim) {
        latchCloudflareQuota(cfDim);
        return;
      }
      if (isMissingMetaTableError(error)) {
        loaded = true;
        return;
      }
      throw error;
    }
  }

  function writePersistedState(next: PersistedQuotaState) {
    rawSql.exec("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID");
    rawSql.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('quota', ?)", JSON.stringify(next));
    persistedRead = next.rowsRead;
    persistedWrite = next.rowsWritten;
    persistedTripped = next.tripped;
  }

  function persistStateBestEffort() {
    try {
      writePersistedState(state);
    } catch {
      // If Cloudflare already blocked SQLite writes, in-memory latching and webhook delivery still hold.
    }
  }

  function maybeCheckpoint() {
    if (txDepth > 0) return;
    if (
      state.rowsRead - persistedRead >= checkpointReads ||
      state.rowsWritten - persistedWrite >= checkpointWrites
    ) {
      persistStateBestEffort();
    }
  }

  function notifyTripOnce(observed?: number, limit?: number) {
    if (!config.webhook) return;
    const today = state.day;
    if (state.notifiedDay === today) return;
    state.notifiedDay = today;
    if (txDepth === 0) persistStateBestEffort();
    const dimension = state.trippedDimension ?? "rows_read";
    const count =
      observed ?? (dimension === "rows_written" ? state.rowsWritten : state.rowsRead);
    const cap =
      limit ?? (dimension === "rows_written" ? rowsWrittenLimit : rowsReadLimit);
    const body = JSON.stringify({
      id: `${config.project}:${today}`,
      project: config.project,
      day: today,
      source: "durable-object",
      dimension,
      observed: count,
      limit: cap,
      rowsRead: state.rowsRead,
      rowsWritten: state.rowsWritten,
      trippedAt: new Date(state.trippedAt ?? now()).toISOString(),
    });
    const { url, secret } = config.webhook;
    const deliver = (async () => {
      try {
        const signature = await signQuotaWebhook(body, secret);
        await fetchFn(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [QUOTA_SIGNATURE_HEADER]: signature,
          },
          body,
        });
      } catch (error) {
        console.error(`quota webhook delivery failed for ${config.project}:`, error);
      }
    })();
    if (config.waitUntil) config.waitUntil(deliver);
    else void deliver;
  }

  function makeTrippedError(): QuotaExceededError {
    const dimension = state.trippedDimension ?? "rows_read";
    const count = dimension === "rows_written" ? state.rowsWritten : state.rowsRead;
    const limit = dimension === "rows_written" ? rowsWrittenLimit : rowsReadLimit;
    return new QuotaExceededError({
      project: config.project,
      day: state.day,
      dimension,
      count,
      limit,
      retryAfterSeconds: secondsUntilNextUtcMidnight(now()),
    });
  }

  function makeCloudflareCooldownError(): QuotaExceededError {
    const dimension = cfBlockedDimension ?? "rows_read";
    const count = dimension === "rows_written" ? state.rowsWritten : state.rowsRead;
    const limit = dimension === "rows_written" ? rowsWrittenLimit : rowsReadLimit;
    return new QuotaExceededError({
      project: config.project,
      day: state.day,
      dimension,
      count,
      limit,
      retryAfterSeconds: Math.max(1, Math.ceil((cfBlockedUntil - now()) / 1000)),
      transient: true,
    });
  }

  let exemptDepth = 0;
  const exempt = () => exemptDepth > 0 || config.isExempt?.() === true;

  function assertAdmitted() {
    ensureLoaded();
    if (state.tripped && !exempt()) throw makeTrippedError();
    if (isCloudflareBlocked()) throw makeCloudflareCooldownError();
  }

  function record(dr: number, dw: number) {
    if (dr <= 0 && dw <= 0) return;
    state.rowsRead += dr;
    state.rowsWritten += dw;
    if (!state.tripped) {
      if (state.rowsRead >= rowsReadLimit) {
        state.tripped = true;
        state.trippedDimension = "rows_read";
        state.trippedAt = now();
      } else if (state.rowsWritten >= rowsWrittenLimit) {
        state.tripped = true;
        state.trippedDimension = "rows_written";
        state.trippedAt = now();
      }
    }
    if (state.tripped) {
      if (txDepth === 0 && exemptDepth === 0) {
        persistStateBestEffort();
        notifyTripOnce();
      }
      if (!exempt()) throw makeTrippedError();
    }
    maybeCheckpoint();
  }

  function wrapCursor<T extends Record<string, SqlStorageValue>>(
    cursor: SqlStorageCursor<T>,
  ): SqlStorageCursor<T> {
    let countedRead = 0;
    let countedWritten = 0;
    const sample = () => {
      const r = Number(cursor.rowsRead ?? 0);
      const w = Number(cursor.rowsWritten ?? 0);
      const dr = r - countedRead;
      const dw = w - countedWritten;
      if (dr > 0 || dw > 0) {
        countedRead = r;
        countedWritten = w;
        record(dr, dw);
      }
    };
    sample();

    const runMetered = <R>(fn: () => R): R => {
      try {
        return fn();
      } catch (error) {
        const cfDim = isCloudflareQuotaError(error);
        if (cfDim) {
          latchCloudflareQuota(cfDim);
          throw makeCloudflareCooldownError();
        }
        throw error;
      } finally {
        if ((!state.tripped || exempt()) && !isCloudflareBlocked()) sample();
      }
    };

    const wrapRawIterator = <U>(rawIter: IterableIterator<U> & { toArray?: () => U[] }) => {
      const wrapped: IterableIterator<U> & { toArray(): U[] } = {
        next() {
          return runMetered(() => rawIter.next());
        },
        return(value?: unknown) {
          return runMetered(() =>
            rawIter.return
              ? rawIter.return(value as never)
              : { done: true as const, value: value as never },
          );
        },
        throw(err?: unknown) {
          return runMetered(() => {
            if (rawIter.throw) return rawIter.throw(err);
            throw err;
          });
        },
        toArray() {
          return runMetered(() => {
            if (typeof rawIter.toArray === "function") return rawIter.toArray();
            const out: U[] = [];
            for (const row of rawIter) out.push(row);
            return out;
          });
        },
        [Symbol.iterator]() {
          return wrapped;
        },
      };
      return wrapped;
    };

    const wrappedCursor = {
      get columnNames() {
        return cursor.columnNames;
      },
      get rowsRead() {
        return cursor.rowsRead;
      },
      get rowsWritten() {
        return cursor.rowsWritten;
      },
      toArray() {
        return runMetered(() => cursor.toArray());
      },
      one() {
        return runMetered(() => cursor.one());
      },
      raw() {
        const inner = cursor.raw() as unknown as IterableIterator<unknown[]> & {
          toArray?: () => unknown[][];
        };
        return wrapRawIterator(inner);
      },
      next() {
        return runMetered(() => cursor.next());
      },
      [Symbol.iterator]() {
        const inner = cursor[Symbol.iterator]();
        return {
          next() {
            return runMetered(() => inner.next());
          },
          return(value?: unknown) {
            return runMetered(() =>
              inner.return
                ? inner.return(value as never)
                : { done: true as const, value: value as never },
            );
          },
          throw(err?: unknown) {
            return runMetered(() => {
              if (inner.throw) return inner.throw(err);
              throw err;
            });
          },
          [Symbol.iterator]() {
            return this;
          },
        };
      },
    };
    return wrappedCursor as unknown as SqlStorageCursor<T>;
  }

  const wrappedSql = {
    get databaseSize() {
      return rawSql.databaseSize;
    },
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
      assertAdmitted();
      try {
        const cursor = rawSql.exec<T>(query, ...bindings);
        return wrapCursor(cursor);
      } catch (error) {
        const cfDim = isCloudflareQuotaError(error);
        if (cfDim) {
          latchCloudflareQuota(cfDim);
          throw makeCloudflareCooldownError();
        }
        throw error;
      }
    },
  };

  function transactionSync<T>(fn: () => T): T {
    assertAdmitted();
    txDepth++;
    let failed = false;
    try {
      return rawStorage.transactionSync(fn);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      txDepth--;
      if (txDepth === 0) {
        if (state.tripped && !persistedTripped) {
          // Stored now even inside exempt work, whose later statements may fail to write anything.
          persistStateBestEffort();
          if (exemptDepth === 0) notifyTripOnce();
        } else if (!failed) {
          maybeCheckpoint();
        }
      }
    }
  }

  const storage = new Proxy(rawStorage as Record<PropertyKey, unknown>, {
    get(target, prop, receiver) {
      if (prop === "sql") return wrappedSql;
      if (prop === "transactionSync") return transactionSync;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as S;

  const quota: QuotaController = {
    snapshot() {
      ensureLoaded();
      const cfBlocked = !state.tripped && isCloudflareBlocked();
      return {
        project: config.project,
        day: state.day,
        rowsRead: state.rowsRead,
        rowsWritten: state.rowsWritten,
        rowsReadLimit,
        rowsWrittenLimit,
        tripped: state.tripped || cfBlocked,
        trippedDimension: state.tripped
          ? state.trippedDimension
          : cfBlocked
            ? cfBlockedDimension
            : null,
        trippedAt: state.tripped ? state.trippedAt : cfBlocked ? cfBlockedAt : null,
        skippedBackupDay: state.skippedBackupDay,
      };
    },
    isTripped() {
      ensureLoaded();
      return state.tripped || isCloudflareBlocked();
    },
    assertAdmitted,
    nextResetAt() {
      ensureLoaded();
      if (state.tripped) return nextUtcMidnightMs(now());
      if (isCloudflareBlocked()) return cfBlockedUntil;
      return nextUtcMidnightMs(now());
    },
    markSkippedBackup() {
      ensureLoaded();
      state.skippedBackupDay = state.day;
      persistStateBestEffort();
    },
    consumeSkippedBackup() {
      ensureLoaded();
      const skipped = state.skippedBackupDay;
      if (!skipped) return null;
      state.skippedBackupDay = null;
      persistStateBestEffort();
      return skipped;
    },
    tripLocally(dimension: QuotaDimension, observed: number, limit: number) {
      ensureLoaded();
      state.tripped = true;
      state.trippedDimension = dimension;
      state.trippedAt = now();
      if (txDepth === 0) {
        persistStateBestEffort();
        notifyTripOnce(observed, limit);
      }
    },
    flush() {
      ensureLoaded();
      if (txDepth === 0) persistStateBestEffort();
    },
    exempt(work) {
      assertAdmitted();
      const trippedDay = state.tripped ? state.day : null;
      exemptDepth++;
      try {
        const result = work();
        if (result instanceof Promise) throw new Error("quota.exempt() runs synchronous work only");
        return result;
      } finally {
        exemptDepth--;
        if (exemptDepth === 0 && txDepth === 0 && state.tripped && trippedDay !== state.day) {
          persistStateBestEffort();
          notifyTripOnce();
        }
      }
    },
    reset() {
      // A rollback would undo the persisted reset while memory kept it, and the trip would return after eviction.
      if (txDepth > 0) throw new Error("quota.reset() must run outside a transaction");
      ensureLoaded();
      if (isCloudflareBlocked()) throw makeCloudflareCooldownError();
      const next: PersistedQuotaState = {
        ...state,
        rowsRead: 0,
        rowsWritten: 0,
        tripped: false,
        trippedDimension: null,
        trippedAt: null,
        notifiedDay: null,
      };
      try {
        writePersistedState(next);
      } catch (error) {
        const cfDim = isCloudflareQuotaError(error);
        if (cfDim) {
          latchCloudflareQuota(cfDim);
          throw makeCloudflareCooldownError();
        }
        throw error;
      }
      state = next;
      return quota.snapshot();
    },
    async handleQuotaTrip(request: Request): Promise<Response> {
      const denied = authorizeQuotaControl(request, config.tripSecret);
      if (denied) return denied;
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ ok: false, error: "invalid JSON" }, { status: 400 });
      }
      if (!body || typeof body !== "object") {
        return Response.json({ ok: false, error: "expected JSON object" }, { status: 400 });
      }
      const recordBody = body as Record<string, unknown>;
      const day = typeof recordBody.day === "string" ? recordBody.day.trim() : "";
      if (!DAY_RE.test(day)) {
        return Response.json({ ok: false, error: "day must be YYYY-MM-DD" }, { status: 400 });
      }
      ensureLoaded();
      const currentDay = state.day;
      if (day !== currentDay) {
        return Response.json(
          { ok: false, error: "day mismatch", requestedDay: day, currentDay },
          { status: 409 },
        );
      }
      const alreadyTripped = state.tripped;
      if (!alreadyTripped) {
        const dim =
          recordBody.dimension === "rows_read" ||
          recordBody.dimension === "rows_written" ||
          recordBody.dimension === "requests" ||
          recordBody.dimension === "duration" ||
          recordBody.dimension === "external"
            ? recordBody.dimension
            : "external";
        state.tripped = true;
        state.trippedDimension = dim;
        state.trippedAt = now();
        persistStateBestEffort();
        if (recordBody.notify === true) {
          notifyTripOnce(
            typeof recordBody.observed === "number" ? recordBody.observed : undefined,
            typeof recordBody.limit === "number" ? recordBody.limit : undefined,
          );
        }
      }
      return Response.json({ ok: true, project: config.project, day: currentDay, alreadyTripped });
    },
    async handleQuotaReset(request: Request): Promise<Response> {
      const denied = authorizeQuotaControl(request, config.tripSecret);
      if (denied) return denied;
      try {
        const snapshot = quota.reset();
        return Response.json({ ok: true, ...snapshot });
      } catch (error) {
        if (error instanceof QuotaExceededError) return quotaTrippedResponse(error, now());
        return Response.json(
          {
            ok: false,
            error: error instanceof Error ? error.message : "failed to persist quota reset",
          },
          { status: 503 },
        );
      }
    },
  };

  return { storage, quota };
}
