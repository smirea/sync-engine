import type { SqlValue, SyncResponse } from "../../core/src/index.ts";
import type { Source, SyncStatus } from "../../client/src/index.ts";

export type Statement = { sql: string; params?: SqlValue[] };
export type QueryResult = { columns: string[]; rows: SqlValue[][] };
/**
 * With a sourced schema the status is every source's folded into one (`pending` summed, `live` only when all are),
 * and `sources` holds each one's own.
 */
export type WebSyncStatus = SyncStatus & {
  clientId: string;
  host: boolean;
  sources?: Record<string, SyncStatus>;
};
export type ErrorCode =
  | "already-open"
  | "open-failed"
  | "sql"
  | "sync"
  | "explicit-transaction"
  | "closed";
export type Failure = { code: ErrorCode; message: string };

export class SyncWebError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SyncWebError";
  }
}

type Commands = {
  exec: { input: { sql: string; params: SqlValue[] }; output: QueryResult };
  batch: { input: { statements: Statement[] }; output: QueryResult[] };
  /** `source` names the one to sync in a sourced schema; without it every source syncs and the answer is null. */
  sync: { input: { source?: string }; output: SyncResponse | null };
  status: { input: Record<never, never>; output: WebSyncStatus };
  setToken: { input: { token: string | null }; output: null };
  setSources: { input: { sources: Source[] }; output: null };
  reset: { input: Record<never, never>; output: null };
  resume: { input: Record<never, never>; output: null };
  close: { input: Record<never, never>; output: null };
};
export type Kind = keyof Commands;
export type HostKind = "exec" | "batch" | "sync" | "status" | "reset" | "resume";
export type Input<K extends Kind> = Commands[K]["input"];
export type Output<K extends Kind> = Commands[K]["output"];
export type Call<K extends Kind = Kind> = K extends Kind
  ? { id: number; kind: K } & Input<K>
  : never;
/** Fire-and-forget signals from a tab's page scope (which sees `document`/`window`) to its worker. */
export type TabSignal = { kind: "wake" };
export type FromTab = Call | TabSignal;
export type Reply<K extends Kind = Kind> = K extends Kind
  ? | { id: number; kind: K; ok: true; result: Output<K> }
    | { id: number; kind: K; ok: false; error: Failure }
  : never;
export type Change = { kind: "change"; tables: string[] };
/** The host's sync status after each sync settles, for every tab. */
export type StatusChange = { kind: "sync-status"; status: SyncStatus; source?: string };
export type ToTab = Reply | Change | StatusChange;
export type Bus =
  | { kind: "call"; from: string; call: Call<HostKind> }
  | { kind: "reply"; to: string; reply: Reply }
  | Change
  | StatusChange
  | { kind: "host" }
  | { kind: "hello" }
  | { kind: "token"; token: string | null | undefined }
  | { kind: "sources"; sources: Source[] }
  | { kind: "wake" };
