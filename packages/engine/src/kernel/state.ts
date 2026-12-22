// The state of one shard: plain data, one owner per slice (ADR-0014 §2, engine.md §1).
import type { IdCounters } from '@ai-nation/core';
import { emptyLedger, type LedgerState } from '@ai-nation/ledger';
import type { OccurrenceKey } from './key.ts';
import { emptyPeople, type PeopleSlice } from './slices/people.ts';

export interface WorldSlice {
  world_id: string;
  shard_id: string;
  rules_version: string;
  /** Seed of every draw. In the state and snapshots, never in anything public (engine.md §6). */
  seed: string;
}

/** Where the engine stands (ADR-0014 §4). Set after the events of a transaction, never by an event. */
export interface Progress {
  tx_no: number;
  /** Last event written; 0 = none. */
  seq: number;
  input_no: number;
  input_done: boolean;
  now: number;
  /** Target of the `clock.advance` in progress. */
  target: number | null;
  /** Last occurrence done; null only before the first `clock.advance`. */
  last: OccurrenceKey | null;
  /** Wall clock of the last clock input; null before the first. */
  real_time: number | null;
  uptime_ms: number;
  paused: boolean;
}

export interface ScheduleEntry {
  no: number;
  at: number;
  rank: number;
  group: number;
  kind: string;
  /** What it is about; must exist as long as the entry does. */
  ref: string;
}
/** Waits for an uptime (time.md §2, deadlines in real time) and then becomes a ScheduleEntry. */
export interface UptimeEntry {
  no: number;
  due_ms: number;
  kind: string;
  ref: string;
}
export interface ScheduleSlice {
  next_no: number;
  entries: Record<string, ScheduleEntry>;
  uptime: Record<string, UptimeEntry>;
}

export interface QuotaUse {
  action: number;
  speech: number;
  /** Things already accepted once after the limit (time.md §6). */
  once: string[];
}

export interface ShardState {
  world: WorldSlice;
  progress: Progress;
  ids: IdCounters;
  schedule: ScheduleSlice;
  /** Person -> use of the current game day. No entry = nothing used. */
  quota: Record<string, QuotaUse>;
  ledger: LedgerState;
  people: PeopleSlice;
}

export function newState(): ShardState {
  return {
    world: { world_id: '', shard_id: '', rules_version: '', seed: '' },
    progress: {
      tx_no: 0,
      seq: 0,
      input_no: 0,
      input_done: true,
      now: 0,
      target: null,
      last: null,
      real_time: null,
      uptime_ms: 0,
      paused: false,
    },
    ids: {},
    schedule: { next_no: 1, entries: {}, uptime: {} },
    quota: {},
    ledger: emptyLedger(),
    people: emptyPeople(),
  };
}

/** Slices owned by a state module (the others belong to the kernel and the ledger). */
export type ModuleSlice = Exclude<keyof ShardState, 'world' | 'progress' | 'ids' | 'schedule' | 'quota' | 'ledger'>;
