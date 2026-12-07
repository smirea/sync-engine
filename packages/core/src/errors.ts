export type QuotaDimension = "rows_read" | "rows_written" | "requests" | "duration" | "external";

export type QuotaExceededInfo = {
  day: string;
  dimension: QuotaDimension;
  count: number;
  limit: number;
  retryAfterSeconds: number;
  project?: string;
  /** True for upstream Cloudflare free-tier rejections that use a short probe cooldown instead of a full-day latch. */
  transient?: boolean;
};

const QUOTA_EXCEEDED_MARKER = Symbol.for("sync-engine.quota-exceeded");

export class QuotaExceededError extends Error {
  readonly [QUOTA_EXCEEDED_MARKER] = true;
  readonly day: string;
  readonly dimension: QuotaDimension;
  readonly count: number;
  readonly limit: number;
  readonly retryAfterSeconds: number;
  readonly project?: string;
  readonly transient: boolean;

  constructor(info: QuotaExceededInfo) {
    super(
      `Quota exceeded for ${info.project ?? "space"} (${info.dimension}: ${info.count}/${info.limit} on ${info.day})`,
    );
    this.name = "QuotaExceededError";
    this.day = info.day;
    this.dimension = info.dimension;
    this.count = info.count;
    this.limit = info.limit;
    this.retryAfterSeconds = info.retryAfterSeconds;
    this.project = info.project;
    this.transient = info.transient === true;
  }
}

export function isQuotaExceededError(error: unknown): error is QuotaExceededError {
  return (
    error instanceof QuotaExceededError ||
    (typeof error === "object" &&
      error !== null &&
      Reflect.get(error, QUOTA_EXCEEDED_MARKER) === true)
  );
}

export class QuotaCooldownError extends Error {
  readonly notBefore: number;
  readonly retryAfterMs: number;

  constructor(notBefore: number, now: number) {
    const retryAfterMs = Math.max(0, notBefore - now);
    super(`sync paused until ${new Date(notBefore).toISOString()} (quota)`);
    this.name = "QuotaCooldownError";
    this.notBefore = notBefore;
    this.retryAfterMs = retryAfterMs;
  }
}
