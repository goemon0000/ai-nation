// Indexes kept next to the state. Never saved: rebuilt from the state after a restore.
import { deriveLedger, type LedgerDerived } from '@ai-nation/ledger';
import type { OccurrenceKey } from './key.ts';
import { compareKey } from './key.ts';
import { emptyPeopleIndex, type PeopleIndex } from './slices/people.ts';
import type { ScheduleEntry, ShardState, UptimeEntry } from './state.ts';

export interface ModuleIndexes {
  people: PeopleIndex;
}

export interface Derived extends ModuleIndexes {
  ledger: LedgerDerived;
  /** Planned occurrences in key order. */
  schedule: ScheduleEntry[];
  /** Deadlines in uptime, in order of (due_ms, no). */
  uptime: UptimeEntry[];
}

export const entryKey = (e: ScheduleEntry): OccurrenceKey => ({ minute: e.at, rank: e.rank, group: e.group, no: e.no });
export const compareEntry = (a: ScheduleEntry, b: ScheduleEntry): number => compareKey(entryKey(a), entryKey(b));
export const compareUptime = (a: UptimeEntry, b: UptimeEntry): number => a.due_ms - b.due_ms || a.no - b.no;

/** The part of the indexes that the kernel owns; the modules fill in theirs. */
export function deriveKernel(state: Readonly<ShardState>): Derived {
  return {
    ledger: deriveLedger(state.ledger),
    schedule: Object.values(state.schedule.entries).sort(compareEntry),
    uptime: Object.values(state.schedule.uptime).sort(compareUptime),
    people: emptyPeopleIndex(),
  };
}
