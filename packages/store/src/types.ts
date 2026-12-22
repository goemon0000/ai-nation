// What goes into and comes out of the store. The store does not know the engine: `progress`,
// `key` and snapshot states are plain values that encodeState accepts (bigint allowed), and
// input bodies, events and results are JSON data (bigint refused, because it would come back
// as text and replay would then differ from the first run).

import type { CommandEnvelope, EventEnvelope } from '@ai-nation/core';

/** Body of a `clock.advance`. The store reads only `to`; the rest is for the engine. */
export interface AdvanceBody {
  /** Game minute to advance to. */
  readonly to: number;
  readonly [key: string]: unknown;
}

export type InputPayload =
  /** `binding_id` and `person_id` come from authentication, never from the envelope. */
  | { readonly kind: 'command'; readonly binding_id: string; readonly person_id: string; readonly envelope: CommandEnvelope }
  /** `advance_no` is the scheduler's own serial number. */
  | { readonly kind: 'advance'; readonly advance_no: number; readonly body: AdvanceBody }
  | { readonly kind: 'mail'; readonly mail_id: string; readonly body: unknown }
  | { readonly kind: 'genesis'; readonly body: unknown }
  /** Stop and restart by the operator (`clock.paused` / `clock.resumed`, time.md §2). */
  | { readonly kind: 'paused' | 'resumed'; readonly body: unknown };
export type InputKind = InputPayload['kind'];

export type StoredInput = InputPayload & {
  readonly input_no: number;
  /** `to` of the last advance up to and including this input; 0 before the first (time.md §2). */
  readonly game_time: number;
  /** Wall clock in milliseconds, as given by the caller. For operators, not for the engine. */
  readonly received_at: number;
};

export interface InputStatus {
  readonly input_no: number;
  readonly game_time: number;
  readonly status: 'waiting' | 'processing' | 'done';
  /** What `commit` stored for the input; null when it has none (yet). */
  readonly result: unknown;
}

/**
 * `added`: stored now. `duplicate`: the same input was stored before. `conflict`: the same
 * identity was used before with other contents (IDEMPOTENCY_CONFLICT for a command).
 * For the last two the other fields describe the first one, and nothing was written.
 */
export type AppendResult = InputStatus & { readonly outcome: 'added' | 'duplicate' | 'conflict' };

/** One transaction of the engine (ADR-0014 §4). */
export interface TransactionRecord {
  readonly tx_no: number;
  /** The input being processed. Inputs are processed strictly in order. */
  readonly input_no: number;
  /** True when this transaction finishes the input. */
  readonly input_done: boolean;
  /** What the transaction was, e.g. `command` or `market.batch`. */
  readonly kind: string;
  /** Occurrence key (ADR-0014 §6), or null. */
  readonly key: unknown;
  readonly game_time: number;
  readonly events: readonly EventEnvelope[];
  /** Position of the engine after this transaction. */
  readonly progress: unknown;
}
export type NewTransaction = TransactionRecord & {
  /** Reply to the input (SubmitResult of a command). Only with `input_done`. */
  readonly result?: unknown;
};
export type StoredTransaction = TransactionRecord & {
  /** Number of the last event up to and including this transaction (0 = none yet). */
  readonly seq: number;
};

export interface StoreHead {
  /** Last committed transaction and event; 0 = none. */
  readonly tx_no: number;
  readonly seq: number;
  /** Input of the last transaction (0 = none) and whether that transaction finished it. */
  readonly input_no: number;
  readonly input_done: boolean;
  /** Last input in the queue; 0 = none. */
  readonly last_input_no: number;
  /** Clock at the end of the queue: `to` of the last advance in it. */
  readonly queue_time: number;
}

export interface SnapshotInfo {
  readonly tx_no: number;
  readonly seq: number;
  readonly state_hash: string;
  /** Size as stored, compressed. */
  readonly bytes: number;
}
export interface SkippedSnapshot {
  readonly tx_no: number;
  readonly reason: string;
}
export interface LoadedSnapshot<S> {
  readonly tx_no: number;
  readonly seq: number;
  readonly state_hash: string;
  readonly state: S;
}

export interface EventQuery {
  /** Default 1. */
  readonly from_seq?: number;
  /** Inclusive. Default: the last event at the time of the call. */
  readonly to_seq?: number;
  /** Full types with version, e.g. `market.cleared@1`. Default: all. */
  readonly types?: readonly string[];
}

/** Ranges are inclusive; `from` = `to` + 1 means none. */
export interface ArchiveRange {
  readonly from_tx: number;
  readonly to_tx: number;
  readonly from_seq: number;
  readonly to_seq: number;
  readonly from_input: number;
  readonly to_input: number;
}
export interface ArchiveInfo extends ArchiveRange {
  readonly world_id: string;
  readonly shard_id: string;
  /** Hash over the header and the hashes of all chunks. */
  readonly sha256: string;
}
export interface ArchiveRecord extends ArchiveRange {
  /** Name without directory: archives may be moved to cold storage. */
  readonly file_name: string;
  readonly sha256: string;
}
