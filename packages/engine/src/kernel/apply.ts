// Applying an event: the only place where the state changes, for a new event and for a replayed one.
import { advanceId, type EventEnvelope } from '@ai-nation/core';
import { applyOps, type LedgerOp } from '@ai-nation/ledger';
import { compareEntry, compareUptime, deriveKernel, type Derived } from './derived.ts';
import { KERNEL_APPLIERS } from './kernel-events.ts';
import type { SchedOps } from './module.ts';
import type { Registry } from './registry.ts';
import { insertSorted, removeSorted } from './sorted.ts';
import type { ScheduleEntry, ShardState, UptimeEntry } from './state.ts';

/** Fields of `data` that belong to the kernel and the ledger. */
export interface CommonData {
  readonly alloc?: readonly string[];
  readonly sched?: Readonly<SchedOps>;
  readonly ledger?: readonly LedgerOp[];
}

function addEntry(state: ShardState, derived: Derived, e: Readonly<ScheduleEntry>): void {
  const entry = { ...e };
  state.schedule.entries[entry.no] = entry;
  insertSorted(derived.schedule, entry, compareEntry);
}

function removeEntry(state: ShardState, derived: Derived, no: number): boolean {
  const entry = state.schedule.entries[no];
  if (!entry) return false;
  delete state.schedule.entries[no];
  removeSorted(derived.schedule, entry, compareEntry);
  return true;
}

function takeUptime(state: ShardState, derived: Derived, no: number): UptimeEntry | undefined {
  const entry = state.schedule.uptime[no];
  if (!entry) return undefined;
  delete state.schedule.uptime[no];
  removeSorted(derived.uptime, entry, compareUptime);
  return entry;
}

function takeNumber(state: ShardState, no: number): void {
  if (no !== state.schedule.next_no) throw new Error(`planned number ${no}, but ${state.schedule.next_no} comes next`);
  state.schedule.next_no = no + 1;
}

function applySched(state: ShardState, derived: Derived, registry: Registry, s: Readonly<SchedOps>): void {
  if (s.done !== undefined && !removeEntry(state, derived, s.done)) throw new Error(`done: nothing is planned as ${s.done}`);
  for (const no of s.cancel ?? []) {
    if (!removeEntry(state, derived, no) && !takeUptime(state, derived, no)) throw new Error(`cancel: nothing is planned as ${no}`);
  }
  for (const { no, at } of s.due ?? []) {
    const w = takeUptime(state, derived, no);
    const row = w && registry.planned.get(w.kind);
    if (!w || !row) throw new Error(`due: nothing waits as ${no}`);
    addEntry(state, derived, { no, at, rank: row.rank, group: row.group, kind: w.kind, ref: w.ref });
  }
  for (const e of s.add ?? []) {
    takeNumber(state, e.no);
    addEntry(state, derived, e);
  }
  for (const e of s.wait ?? []) {
    takeNumber(state, e.no);
    const entry = { ...e };
    state.schedule.uptime[entry.no] = entry;
    insertSorted(derived.uptime, entry, compareUptime);
  }
}

/** On an exception the state is half changed and must be thrown away (ADR-0014 §3). */
export function applyEvent(state: ShardState, derived: Derived, registry: Registry, event: EventEnvelope): void {
  const owner = registry.owners.get(event.type);
  if (owner === undefined) throw new Error(`unknown event type: ${event.type}`);
  const { alloc, sched, ledger } = event.data as CommonData;
  for (const id of alloc ?? []) advanceId(state.ids, id, event.shard_id);
  if (sched) applySched(state, derived, registry, sched);
  if (ledger) applyOps(state.ledger, derived.ledger, ledger as LedgerOp[]);
  if (owner === null) {
    (KERNEL_APPLIERS[event.type] as (typeof KERNEL_APPLIERS)[string])(state, event);
    return;
  }
  (owner.appliers[event.type] as (typeof owner.appliers)[string])(state[owner.slice], event, state);
  owner.index?.[event.type]?.(derived[owner.slice], event, state);
}

/** All indexes from the state alone, as after a restore. */
export function deriveAll(state: Readonly<ShardState>, registry: Registry): Derived {
  const derived = deriveKernel(state);
  for (const m of registry.modules) (derived as unknown as Record<string, unknown>)[m.slice] = m.derive(state);
  return derived;
}
