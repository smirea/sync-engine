import {
  createClient,
  migrateClient,
  persistedSources,
  resetClient,
  type Schema,
  type SqlDriver,
  type SyncResponse,
} from "../../core/src/index.ts";
import { createSyncClient, type SyncClient, type SyncStatus } from "./index.ts";

/** One server a database syncs: `id` is the value its rows carry in their source column. */
export type Source = { id: string; endpoint: string };

export type SyncSourcesOptions = {
  driver: SqlDriver;
  /** A schema with sources. */
  schema: Schema;
  /** The bearer for a source's requests, asked before each one. */
  token?: (source: Source) => string | Promise<string>;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  interval?: number | null;
  maxBackoff?: number;
  pingInterval?: number;
  /** Runs before a sync that sends writes to `source`; see `SyncClientOptions.beforePush`. */
  beforePush?: (source: Source) => Promise<void>;
  /** Clock used for `Retry-After` cooldowns. Defaults to `Date.now`. */
  now?: () => number;
  /** Random jitter (ms) added after a quota `Retry-After` window. Defaults to `0..60_000`. */
  cooldownJitterMs?: () => number;
};

/**
 * Several servers synced into one database, one loop each, so a server that is down or refuses this device holds up
 * only its own rows. The app says which servers with `set`, whenever it learns them.
 */
export type SyncSources = {
  /** Brings the database up to the schema. Needs no source, so the app can read and write before it knows one. */
  migrate(): void;
  /**
   * The servers to sync from now on. A new one starts at a snapshot, one whose endpoint changed restarts against the
   * new endpoint with its cursor, which the server's space id then accepts or answers with a snapshot, and one no
   * longer listed is forgotten: its rows, queued writes and cursor go. Pass only a list known to be whole.
   */
  set(sources: readonly Source[]): Promise<void>;
  /** Starts every source's loop, and those of sources set later. */
  start(): void;
  stop(): void;
  /** After a local write: syncs the sources that have writes waiting. */
  markDirty(): void;
  /** Re-checks live connectivity for every running source; see `SyncClient.wake`. */
  wake(): void;
  /** Lifts any active quota pause across running sources; see `SyncClient.resume`. */
  resume(): void;
  /** Syncs one source now, or all of them. A source that fails rejects only its own promise. */
  sync(source: string): Promise<SyncResponse>;
  sources(): Source[];
  status(): Record<string, SyncStatus>;
  onChange(listener: (tables: ReadonlySet<string>) => void): () => void;
  /** Runs after every sync of any source settles, with that source's id. */
  onStatus(listener: (source: string, status: SyncStatus) => void): () => void;
  /** Stops and forgets every source and empties the database as a fresh one. */
  reset(): Promise<void>;
  clientId(): string;
};

type Running = { source: Source; client: SyncClient; unsubscribe: () => void };

export function createSyncSources(options: SyncSourcesOptions): SyncSources {
  if (!options.schema.sourced) throw new Error("createSyncSources needs a schema with sources");
  const running = new Map<string, Running>();
  const listeners = new Set<(tables: ReadonlySet<string>) => void>();
  const statusListeners = new Set<(source: string, status: SyncStatus) => void>();
  let migrated = false;
  let started = false;
  // `set` and `reset` wait for syncs in flight, so they run one after another.
  let changing: Promise<void> = Promise.resolve();

  const ready = () => {
    if (!migrated) throw new Error("call migrate() before using the sync sources");
  };

  function open(source: Source): Running {
    const { token, beforePush } = options;
    const client = createSyncClient({
      driver: options.driver,
      schema: options.schema,
      endpoint: source.endpoint,
      source: source.id,
      token: token && (() => token(source)),
      headers: options.headers,
      fetch: options.fetch,
      WebSocket: options.WebSocket,
      interval: options.interval,
      maxBackoff: options.maxBackoff,
      pingInterval: options.pingInterval,
      beforePush: beforePush && (() => beforePush(source)),
      now: options.now,
      cooldownJitterMs: options.cooldownJitterMs,
    });
    client.migrate();
    const offChange = client.onChange((tables) => {
      for (const listener of listeners) listener(tables);
    });
    const offStatus = client.onStatus((status) => {
      for (const listener of statusListeners) listener(source.id, status);
    });
    return {
      source,
      client,
      unsubscribe: () => {
        offChange();
        offStatus();
      },
    };
  }

  const serial = (work: () => Promise<void>) => {
    const next = changing.then(work);
    changing = next.catch(() => {});
    return next;
  };

  return {
    migrate() {
      migrateClient(options.driver, options.schema);
      migrated = true;
    },
    set: (sources) =>
      serial(async () => {
        ready();
        const wanted = new Map(sources.map((source) => [source.id, source]));
        for (const entry of running.values()) {
          const next = wanted.get(entry.source.id);
          if (next?.endpoint === entry.source.endpoint) continue;
          entry.client.stop();
          if (!next) {
            await entry.client.forget();
          } else {
            await entry.client.drain();
            // A moved source targets a new server, so the old endpoint's quota cooldown does not apply to it.
            createClient(options.driver, options.schema, entry.source.id).setNotBefore(null);
          }
          entry.unsubscribe();
          running.delete(entry.source.id);
        }
        // Reconcile sources stored from before a restart that are absent from the complete list.
        for (const id of persistedSources(options.driver)) {
          if (wanted.has(id)) continue;
          const tables = createClient(options.driver, options.schema, id).forget();
          if (tables.size) for (const listener of listeners) listener(tables);
        }
        for (const source of wanted.values()) {
          if (running.has(source.id)) continue;
          const entry = open(source);
          running.set(source.id, entry);
          if (started) entry.client.start();
        }
      }),
    start() {
      ready();
      started = true;
      for (const { client } of running.values()) client.start();
    },
    stop() {
      started = false;
      for (const { client } of running.values()) client.stop();
    },
    markDirty() {
      ready();
      for (const { client } of running.values()) if (client.pending() > 0) client.markDirty();
    },
    wake() {
      ready();
      for (const { client } of running.values()) client.wake();
    },
    resume() {
      ready();
      for (const { client } of running.values()) client.resume();
    },
    sync(source) {
      ready();
      const entry = running.get(source);
      if (!entry) return Promise.reject(new Error(`no source ${source}`));
      return entry.client.sync();
    },
    sources: () => [...running.values()].map((entry) => entry.source),
    status() {
      ready();
      return Object.fromEntries(
        [...running.values()].map((entry) => [entry.source.id, entry.client.status()]),
      );
    },
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    onStatus(listener) {
      statusListeners.add(listener);
      return () => void statusListeners.delete(listener);
    },
    reset: () =>
      serial(async () => {
        ready();
        if (started)
          throw new Error(
            "stop() the sync sources before reset(): a running loop would pull the old rows back",
          );
        for (const entry of running.values()) {
          // Waits out a sync in flight before the rows under it go.
          await entry.client.forget();
          entry.unsubscribe();
          running.delete(entry.source.id);
        }
        const tables = resetClient(options.driver, options.schema);
        for (const listener of listeners) listener(tables);
      }),
    clientId() {
      ready();
      return String(options.driver.exec("SELECT value FROM _meta WHERE key = 'client'")[0]!.value);
    },
  };
}
