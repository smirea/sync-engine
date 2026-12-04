import {
  createClient,
  fromLive,
  fromTerse,
  GZIP_MIN_BYTES,
  gzipBody,
  LIVE_PROTOCOL,
  type LiveMessage,
  QuotaCooldownError,
  type Rejected,
  type Schema,
  type SqlDriver,
  type SyncResponse,
  type TerseResponse,
  type Write,
} from "../../core/src/index.ts";

export { QuotaCooldownError };

export type SyncClientOptions = {
  driver: SqlDriver;
  schema: Schema;
  /** The server's base URL, such as `http://127.0.0.1:1234`. */
  endpoint: string;
  /**
   * The source this client syncs, which a schema with sources requires: the rows whose source column holds it go to
   * and come from `endpoint`, and other clients over the same database sync the rest.
   */
  source?: string;
  /**
   * The bearer for every request. A function is asked before each one, so it can answer a short-lived token it
   * renews; its throw fails that sync like a network error.
   */
  token?: string | (() => string | Promise<string>);
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  /** Milliseconds between periodic syncs while started. Disabled by default; set a positive number to poll. */
  interval?: number | null;
  /**
   * Runs before a sync that sends writes, such as to upload files the rows name so a reader never sees a row before
   * what it points at. A throw fails the sync, which retries like any other failure, and the writes wait.
   */
  beforePush?: () => Promise<void>;
  /**
   * Longest wait in milliseconds before a failed sync is retried, a dropped socket is reopened, or a closed socket
   * pulls over HTTP, so an outage costs at most this per side.
   */
  maxBackoff?: number;
  /** Milliseconds between keepalive `ping` frames on an open socket. Default 30 seconds. */
  pingInterval?: number;
  /** Clock used for `Retry-After` cooldowns. Defaults to `Date.now`. */
  now?: () => number;
  /** Random jitter (ms) added after a quota `Retry-After` window. Defaults to `0..60_000`. */
  cooldownJitterMs?: () => number;
};

export type SyncStatus = {
  live: boolean;
  syncing: boolean;
  pending: number;
  cursor: number;
  lastError: string | null;
  /** A paged snapshot in progress and the rows this run has applied so far, else null. */
  snapshot: { rows: number } | null;
  /**
   * The server answered 401. Nothing syncs on its own until `start()` (a new token) or an explicit `sync()`, so a bad
   * token costs one request.
   */
  unauthorized: boolean;
  /** Epoch milliseconds until which sync is paused after a quota `Retry-After`, else null. */
  pausedUntil: number | null;
  /** The last 20 writes the server refused, newest first. The server dropped them, so this is their only trace. */
  rejected: Rejected[];
};

export type SyncClient = {
  migrate(): void;
  sync(): Promise<SyncResponse>;
  start(): void;
  stop(): void;
  markDirty(): void;
  /**
   * Re-checks live connectivity after a tab becomes visible or the network returns: reconnects a dropped socket at
   * once, probes an open one with a ping so a silently dead connection drops and reconnects, and pushes immediately if
   * local work or a retry is waiting.
   */
  wake(): void;
  /**
   * Lifts a quota pause before its `Retry-After`, such as once the server's quota was reset, and syncs at once if the
   * loop is running. A server still tripped answers 503 again and pauses it anew.
   */
  resume(): void;
  status(): SyncStatus;
  onChange(listener: (tables: ReadonlySet<string>) => void): () => void;
  /** Runs after every sync settles, failed or not. */
  onStatus(listener: (status: SyncStatus) => void): () => void;
  /**
   * Waits for a sync in flight, then empties the database as a fresh one (`Client.reset`) and tells `onChange`. Call
   * it stopped, as before another user signs in.
   */
  reset(): Promise<void>;
  /**
   * Waits for any sync in flight to settle without changing database state. Call it stopped before replacing a
   * source's endpoint so the old client cannot overwrite rows pulled by the new one.
   */
  drain(): Promise<void>;
  /**
   * Waits for a sync in flight, then drops this client's source from the database (`Client.forget`) and tells
   * `onChange`. Call it stopped, as when the source stops sharing with this device.
   */
  forget(): Promise<void>;
  clientId(): string;
  /** Writes of this client's source that the server has not acknowledged. */
  pending(): number;
};

const REJECTED_KEPT = 20;

class Unauthorized extends Error {}

type Run =
  | { kind: "idle" }
  | { kind: "running"; done: Promise<void> }
  | { kind: "queued"; done: Promise<void>; next: Promise<SyncResponse> };

type Live = {
  socket: WebSocket | null;
  backoff: number;
  timers: ReturnType<typeof setInterval>[];
  reconnect: ReturnType<typeof setTimeout> | null;
  disconnectedPull: ReturnType<typeof setInterval> | null;
  openSync: ReturnType<typeof setTimeout> | null;
  probe: ReturnType<typeof setTimeout> | null;
};

const FIRST_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15_000;
const DEFAULT_PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;
const OPEN_GREETING_GRACE_MS = 1_000;
const DIRTY_MS = 100;
/** Live changes that arrived during a sync wait for it; past this many the client pulls instead. */
const DEFERRED_KEPT = 32;
const DAY_MS = 86_400_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function nextUtcMidnightMs(nowMs: number): number {
  return (Math.floor(nowMs / DAY_MS) + 1) * DAY_MS;
}

function parseCooldownUntil(reply: Response, nowMs: number, jitterMs: number): number | null {
  if (reply.status !== 503 && reply.status !== 429) return null;
  const tripped = reply.headers.get("x-quota-tripped")?.trim() ?? "";
  const retryAfter = reply.headers.get("retry-after")?.trim() ?? "";
  if (!tripped && !retryAfter) return null;
  const jitter = Math.max(0, Math.trunc(jitterMs));
  if (/^\d+$/.test(retryAfter)) {
    return nowMs + Number(retryAfter) * 1000 + jitter;
  }
  if (retryAfter) {
    const parsed = Date.parse(retryAfter);
    if (Number.isFinite(parsed) && parsed > nowMs) return parsed + jitter;
  }
  if (tripped) return nextUtcMidnightMs(nowMs) + jitter;
  return null;
}

export function createSyncClient(options: SyncClientOptions): SyncClient {
  const core = createClient(options.driver, options.schema, options.source);
  const bearer = async () =>
    typeof options.token === "function" ? await options.token() : options.token;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const Socket = options.WebSocket ?? globalThis.WebSocket;
  const maxBackoff = options.maxBackoff ?? MAX_BACKOFF_MS;
  const firstBackoff = Math.min(FIRST_BACKOFF_MS, maxBackoff);
  const pingInterval = options.pingInterval ?? DEFAULT_PING_INTERVAL_MS;
  const pongTimeout = Math.min(PONG_TIMEOUT_MS, pingInterval);
  const now = options.now ?? Date.now;
  const jitter = options.cooldownJitterMs ?? (() => Math.floor(Math.random() * 60_000));
  const listeners = new Set<(tables: ReadonlySet<string>) => void>();
  const statusListeners = new Set<(status: SyncStatus) => void>();
  let migrated = false;
  let unauthorized = false;
  // Moves on each start() and explicit sync(), so a 401 from a run begun under the previous token is not held against
  // the new one.
  let epoch = 0;
  let rejected: Rejected[] = [];
  let run: Run = { kind: "idle" };
  let lastError: string | null = null;
  let dirty: ReturnType<typeof setTimeout> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let retryBackoff = firstBackoff;
  let notBefore: number | null = null;
  let cooldownTimer: ReturnType<typeof setTimeout> | null = null;
  let live: Live | null = null;
  let liveHead = 0;
  let deferred: LiveMessage[] = [];
  let snapshotRows = 0;
  // Tables changed by committed pages of a run that then failed; the next run that succeeds reports them.
  const touched = new Set<string>();

  const ready = () => {
    if (!migrated) throw new Error("call migrate() before using the sync client");
  };

  function clearCooldownTimer() {
    if (cooldownTimer) clearTimeout(cooldownTimer);
    cooldownTimer = null;
  }

  function activeCooldown(): number | null {
    if (notBefore === null) return null;
    if (notBefore <= now()) {
      notBefore = null;
      clearCooldownTimer();
      core.setNotBefore(null);
      return null;
    }
    return notBefore;
  }

  function scheduleCooldownWake(until: number) {
    clearCooldownTimer();
    if (!live) return;
    const delay = Math.max(0, until - now());
    cooldownTimer = setTimeout(() => {
      cooldownTimer = null;
      const remaining = activeCooldown();
      if (remaining !== null) {
        scheduleCooldownWake(remaining);
        return;
      }
      const state = live;
      if (!state || unauthorized) return;
      retryBackoff = firstBackoff;
      state.backoff = firstBackoff;
      if (!state.socket && !state.reconnect) {
        startDisconnectedPull(state);
        connect(state);
      }
      background();
    }, Math.min(delay, MAX_TIMEOUT_MS));
  }

  function enterCooldown(until: number) {
    notBefore = until;
    core.setNotBefore(until);
    clearRetry();
    if (dirty) {
      clearTimeout(dirty);
      dirty = null;
    }
    if (live) {
      clearDisconnectedPull(live);
      clearOpenSync(live);
      clearProbe(live);
      if (live.reconnect) {
        clearTimeout(live.reconnect);
        live.reconnect = null;
      }
      const socket = live.socket;
      live.socket = null;
      socket?.close();
      scheduleCooldownWake(until);
    }
  }

  const background = () => {
    if (!unauthorized && activeCooldown() === null) void serialized().catch(() => {});
  };

  /** Set once this server turned out not to read a gzipped body, until the next start of the app. */
  let plain = false;

  /**
   * A large push goes up gzipped. No server is asked first whether it reads one: a server from before this answers
   * 400, and a proxy or a CORS rule may refuse the header outright, so a gzipped request that fails goes again as it
   * is, and when that one is answered nothing is gzipped for the rest of the run.
   */
  async function send(text: string): Promise<Response> {
    const token = await bearer();
    const headers = {
      ...options.headers,
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    const asIs = () => fetchFn(`${options.endpoint}/sync`, { method: "POST", headers, body: text });
    const zipped = !plain && text.length >= GZIP_MIN_BYTES ? await gzipBody(text) : null;
    if (!zipped) return asIs();
    let reply: Response | null = null;
    try {
      reply = await fetchFn(`${options.endpoint}/sync`, {
        method: "POST",
        headers: { ...headers, "content-encoding": "gzip" },
        body: zipped,
      });
    } catch {}
    if (reply && reply.status !== 400 && reply.status !== 415) return reply;
    const again = await asIs();
    if (again.ok) plain = true;
    return again;
  }

  async function post(writes: Write[]): Promise<SyncResponse> {
    const reply = await send(JSON.stringify(core.request(writes)));
    if (reply.status === 401) throw new Unauthorized(`sync failed with 401: ${await reply.text()}`);
    const cooldownUntil = parseCooldownUntil(reply, now(), jitter());
    if (cooldownUntil !== null) throw new QuotaCooldownError(cooldownUntil, now());
    if (!reply.ok) throw new Error(`sync failed with ${reply.status}: ${await reply.text()}`);
    return fromTerse((await reply.json()) as TerseResponse);
  }

  async function once(): Promise<SyncResponse> {
    const began = epoch;
    try {
      const paused = activeCooldown();
      if (paused !== null) throw new QuotaCooldownError(paused, now());
      let batch = core.collect();
      if (batch.writes.length && options.beforePush) await options.beforePush();
      let response: SyncResponse;
      let more: boolean;
      do {
        response = await post(batch.writes);
        if (response.rejected.length)
          rejected = [...response.rejected.toReversed(), ...rejected].slice(0, REJECTED_KEPT);
        const applied = core.apply(response, batch.acked);
        for (const table of applied.tables) touched.add(table);
        more = applied.more;
        batch = { writes: [], acked: 0 };
        snapshotRows = core.snapshot()
          ? snapshotRows +
            response.rows.length +
            (response.held ?? []).reduce((sum, { ids }) => sum + ids.length, 0)
          : 0;
      } while (more);
      lastError = null;
      unauthorized = false;
      return response;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (error instanceof Unauthorized && began === epoch) unauthorized = true;
      if (error instanceof QuotaCooldownError) enterCooldown(error.notBefore);
      throw error;
    }
  }

  function announce() {
    if (!statusListeners.size) return;
    const current = status();
    for (const listener of statusListeners) listener(current);
  }

  async function begin(): Promise<SyncResponse> {
    const done = Promise.withResolvers<void>();
    run = { kind: "running", done: done.promise };
    const settle = () => {
      if (run.kind === "running" && run.done === done.promise) run = { kind: "idle" };
      done.resolve();
    };
    try {
      const spaceBefore = core.space();
      const response = await once();
      if (core.space() !== spaceBefore) liveHead = 0;
      retryBackoff = firstBackoff;
      // Settle before notifying so a listener reads the status of a finished sync.
      settle();
      if (touched.size) {
        const tables = new Set(touched);
        touched.clear();
        for (const listener of listeners) listener(tables);
      }
      // Changes that arrived over the socket while this sync ran often start where it ended, and a greeting that
      // did is older than what this sync brought, so only another space or a later head is news.
      for (const message of deferred.splice(0)) {
        if (message.from !== undefined && applyLive(message)) continue;
        if (message.space === undefined) continue;
        if (message.space !== core.space()) {
          liveHead = 0;
          background();
        } else if (message.head > liveHead) liveHead = message.head;
      }
      if (live && liveHead > core.cursor() && !unauthorized && activeCooldown() === null) {
        background();
      }
      return response;
    } catch (error) {
      if (
        live &&
        !retry &&
        !unauthorized &&
        !(error instanceof QuotaCooldownError) &&
        activeCooldown() === null
      ) {
        retry = setTimeout(() => {
          retry = null;
          background();
        }, retryBackoff);
        retryBackoff = Math.min(retryBackoff * 2, maxBackoff);
      }
      throw error;
    } finally {
      deferred = [];
      settle();
      announce();
    }
  }

  /** Applies changes the socket carried when they start at the cursor. Answers false when a pull has to bring them. */
  function applyLive(message: LiveMessage): boolean {
    const tables = core.live(message);
    if (!tables) return false;
    if (message.head > liveHead) liveHead = message.head;
    if (tables.size) for (const listener of listeners) listener(tables);
    announce();
    return true;
  }

  function received(state: Live, message: LiveMessage) {
    if (message.space !== undefined) clearOpenSync(state);
    if (run.kind !== "idle" && (message.from !== undefined || message.space !== undefined)) {
      if (deferred.length < DEFERRED_KEPT) deferred.push(message);
      else deferred = [];
      // The sync in flight may already answer a greeting, so it is read when that sync settles.
      if (message.space === undefined) receivedHead(state, message.head, undefined);
      return;
    }
    if (message.from !== undefined && applyLive(message)) return;
    receivedHead(state, message.head, message.space);
  }

  function clearRetry() {
    if (retry) clearTimeout(retry);
    retry = null;
  }

  function sync(): Promise<SyncResponse> {
    ready();
    const paused = activeCooldown();
    if (paused !== null) {
      const error = new QuotaCooldownError(paused, now());
      lastError = error.message;
      announce();
      return Promise.reject(error);
    }
    unauthorized = false;
    epoch++;
    return serialized();
  }

  function serialized(): Promise<SyncResponse> {
    ready();
    switch (run.kind) {
      case "idle":
        return begin();
      case "running": {
        const next = run.done.then(begin);
        run = { kind: "queued", done: run.done, next };
        return next;
      }
      case "queued":
        return run.next;
    }
  }

  function needsLocalSync(): boolean {
    return (
      core.cursor() === 0 ||
      core.space() === "" ||
      core.pending() > 0 ||
      core.snapshot() !== null ||
      core.refresh() !== null
    );
  }

  function clearDisconnectedPull(state: Live) {
    if (state.disconnectedPull) clearInterval(state.disconnectedPull);
    state.disconnectedPull = null;
  }

  function startDisconnectedPull(state: Live) {
    if (state.disconnectedPull || live !== state || activeCooldown() !== null) return;
    state.disconnectedPull = setInterval(() => {
      if (state.socket?.readyState !== Socket.OPEN) pull();
    }, maxBackoff);
  }

  function clearOpenSync(state: Live) {
    if (state.openSync) clearTimeout(state.openSync);
    state.openSync = null;
  }

  function clearProbe(state: Live) {
    if (state.probe) clearTimeout(state.probe);
    state.probe = null;
  }

  function receivedHead(state: Live, head: number, space: string | undefined) {
    if (space !== undefined) {
      clearOpenSync(state);
      if (space !== core.space()) {
        liveHead = 0;
        background();
        return;
      }
      if (head === core.cursor() && !needsLocalSync()) return;
      if (head < core.cursor()) {
        liveHead = 0;
        background();
        return;
      }
    }
    if (head > liveHead) liveHead = head;
    if (head > core.cursor()) {
      clearOpenSync(state);
      // The server nudges the writer too, often before the HTTP response lands; defer until the in-flight sync settles.
      if (run.kind === "idle") background();
    }
  }

  function probeSocket(state: Live) {
    if (activeCooldown() !== null) return;
    const socket = state.socket;
    if (!socket || socket.readyState !== Socket.OPEN || state.probe) return;
    try {
      socket.send("ping");
    } catch {
      drop(state);
      return;
    }
    state.probe = setTimeout(() => {
      state.probe = null;
      if (state.socket === socket) drop(state);
    }, pongTimeout);
  }

  function connect(state: Live) {
    if (unauthorized || activeCooldown() !== null) return;
    if (typeof options.token !== "function") return open(state, options.token);
    // No socket yet, so the tick pulls over HTTP until the token arrives; a token that cannot be had is tried again
    // like a socket that closed.
    void bearer().then(
      (token) => {
        if (live === state && !state.socket && activeCooldown() === null) open(state, token);
      },
      () => {
        if (live === state && !state.socket) drop(state);
      },
    );
  }

  function open(state: Live, token: string | undefined) {
    const url = `${options.endpoint.replace(/^http/, "ws")}/live?${core.liveQuery()}`;
    let socket: WebSocket;
    try {
      socket = new Socket(url, token ? [LIVE_PROTOCOL, `bearer.${token}`] : [LIVE_PROTOCOL]);
    } catch {
      drop(state);
      return;
    }
    state.socket = socket;
    socket.addEventListener("open", () => {
      if (state.socket !== socket) return;
      state.backoff = firstBackoff;
      clearDisconnectedPull(state);
      clearProbe(state);
      clearOpenSync(state);
      // A sync in flight already pushes and pulls, and the greeting says whether anything came after it.
      if (needsLocalSync() && run.kind === "idle") {
        background();
      } else {
        // Servers greet with `{ head, space }` right on accept; fall back to a pull for older servers.
        state.openSync = setTimeout(() => {
          state.openSync = null;
          if (state.socket === socket) background();
        }, OPEN_GREETING_GRACE_MS);
      }
    });
    socket.addEventListener("message", (event) => {
      if (state.socket !== socket) return;
      clearProbe(state);
      if (event.data === "pong") return;
      let parsed: Partial<LiveMessage>;
      try {
        parsed = JSON.parse(String(event.data)) as Partial<LiveMessage>;
      } catch {
        return;
      }
      if (typeof parsed.head !== "number") return;
      let message: LiveMessage;
      try {
        message = fromLive({
          head: parsed.head,
          space: typeof parsed.space === "string" ? parsed.space : undefined,
          from: typeof parsed.from === "number" ? parsed.from : undefined,
          rows: Array.isArray(parsed.rows) ? parsed.rows : undefined,
          patches: Array.isArray(parsed.patches) ? parsed.patches : undefined,
        });
      } catch {
        // Rows that cannot be read are pulled instead.
        message = { head: parsed.head };
      }
      received(state, message);
    });
    socket.addEventListener("close", () => {
      if (state.socket === socket) drop(state);
    });
  }

  function drop(state: Live) {
    clearOpenSync(state);
    clearProbe(state);
    const socket = state.socket;
    state.socket = null;
    socket?.close();
    if (live !== state || unauthorized || activeCooldown() !== null) return;
    startDisconnectedPull(state);
    state.reconnect = setTimeout(() => {
      state.reconnect = null;
      if (live !== state || activeCooldown() !== null) return;
      connect(state);
      pull();
    }, state.backoff);
    state.backoff = Math.min(state.backoff * 2, maxBackoff);
  }

  function wake() {
    ready();
    if (unauthorized || activeCooldown() !== null) return;
    const hadRetry = retry !== null;
    retryBackoff = firstBackoff;
    clearRetry();
    const state = live;
    if (!state) return;
    state.backoff = firstBackoff;
    if (state.reconnect) {
      clearTimeout(state.reconnect);
      state.reconnect = null;
      connect(state);
      if (hadRetry || needsLocalSync()) background();
      return;
    }
    if (!state.socket) {
      startDisconnectedPull(state);
      connect(state);
      if (hadRetry || needsLocalSync()) background();
      return;
    }
    if (state.socket.readyState === Socket.OPEN) {
      probeSocket(state);
      if (hadRetry || needsLocalSync()) background();
      return;
    }
    if (hadRetry || needsLocalSync()) background();
  }

  const visible = () => {
    if (globalThis.document?.visibilityState !== "hidden") wake();
  };

  // HTTP often answers while the socket still fails (iOS after an outage), so a reconnect attempt and a tick without
  // an open socket pull, unless a retry is already due within maxBackoff.
  function pull() {
    if (!retry && activeCooldown() === null) background();
  }

  return {
    migrate() {
      core.migrate();
      migrated = true;
      const stored = core.notBefore();
      if (stored !== null && stored > now()) {
        notBefore = stored;
      } else {
        notBefore = null;
        if (stored !== null) core.setNotBefore(null);
      }
    },
    sync,
    start() {
      ready();
      unauthorized = false;
      epoch++;
      const paused = activeCooldown();
      // Already running: a start after a 401, as with a new token, resumes the loop it latched.
      if (live) {
        if (paused !== null) scheduleCooldownWake(paused);
        else {
          if (!live.socket && !live.reconnect) {
            startDisconnectedPull(live);
            connect(live);
          }
          background();
        }
        return;
      }
      const state: Live = {
        socket: null,
        backoff: firstBackoff,
        timers: [],
        reconnect: null,
        disconnectedPull: null,
        openSync: null,
        probe: null,
      };
      live = state;
      state.timers.push(setInterval(() => probeSocket(state), pingInterval));
      if (options.interval !== undefined && options.interval !== null && options.interval > 0) {
        state.timers.push(setInterval(background, options.interval));
      }
      globalThis.addEventListener?.("online", wake);
      globalThis.document?.addEventListener("visibilitychange", visible);
      if (paused !== null) scheduleCooldownWake(paused);
      else {
        startDisconnectedPull(state);
        connect(state);
      }
    },
    stop() {
      const state = live;
      if (!state) return;
      live = null;
      clearRetry();
      clearCooldownTimer();
      clearDisconnectedPull(state);
      clearOpenSync(state);
      clearProbe(state);
      for (const timer of state.timers) clearInterval(timer);
      if (state.reconnect) clearTimeout(state.reconnect);
      globalThis.removeEventListener?.("online", wake);
      globalThis.document?.removeEventListener("visibilitychange", visible);
      drop(state);
    },
    markDirty() {
      ready();
      if (activeCooldown() !== null) return;
      clearRetry();
      if (dirty) return;
      dirty = setTimeout(() => {
        dirty = null;
        background();
      }, DIRTY_MS);
    },
    wake,
    resume() {
      ready();
      if (notBefore === null) return;
      notBefore = null;
      clearCooldownTimer();
      core.setNotBefore(null);
      announce();
      const state = live;
      if (!state || unauthorized) return;
      retryBackoff = firstBackoff;
      state.backoff = firstBackoff;
      if (!state.socket && !state.reconnect) {
        startDisconnectedPull(state);
        connect(state);
      }
      background();
    },
    status,
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    onStatus(listener) {
      statusListeners.add(listener);
      return () => void statusListeners.delete(listener);
    },
    async reset() {
      ready();
      if (live)
        throw new Error(
          "stop() the sync client before reset(): a running loop would pull the old rows back",
        );
      while (run.kind !== "idle") await run.done.catch(() => {});
      rejected = [];
      lastError = null;
      unauthorized = false;
      notBefore = null;
      liveHead = 0;
      deferred = [];
      clearCooldownTimer();
      snapshotRows = 0;
      touched.clear();
      const tables = core.reset();
      for (const listener of listeners) listener(tables);
      announce();
    },
    async drain() {
      ready();
      if (live) throw new Error("stop() the sync client before drain()");
      while (run.kind !== "idle") await run.done.catch(() => {});
    },
    async forget() {
      ready();
      if (live)
        throw new Error(
          "stop() the sync client before forget(): a running loop would pull the rows back",
        );
      while (run.kind !== "idle") await run.done.catch(() => {});
      rejected = [];
      lastError = null;
      unauthorized = false;
      notBefore = null;
      clearCooldownTimer();
      snapshotRows = 0;
      touched.clear();
      const tables = core.forget();
      if (tables.size) for (const listener of listeners) listener(tables);
      announce();
    },
    clientId() {
      ready();
      return core.clientId();
    },
    pending() {
      ready();
      return core.pending();
    },
  };

  function status(): SyncStatus {
    ready();
    return {
      live: live?.socket?.readyState === Socket.OPEN,
      syncing: run.kind !== "idle",
      pending: core.pending(),
      cursor: core.cursor(),
      lastError,
      snapshot: core.snapshot() ? { rows: snapshotRows } : null,
      unauthorized,
      pausedUntil: activeCooldown(),
      rejected,
    };
  }
}

export {
  createSyncSources,
  type Source,
  type SyncSources,
  type SyncSourcesOptions,
} from "./sources.ts";
