// Which occurrence comes next: the smallest key after the last one, out of the table and the plan.
import { batchId } from '@ai-nation/core';
import { entryKey, type Derived } from './derived.ts';
import { compareKey, type OccurrenceKey } from './key.ts';
import type { Occurrence } from './module.ts';
import type { OccurrenceRow, RecurringRow } from './occurrence-table.ts';
import type { ShardState } from './state.ts';

export interface NextOccurrence extends Occurrence {
  /** `kind:minute`, with the number when there can be several. */
  readonly id: string;
  readonly planned: boolean;
}

/** First key of the row after `after`, not looking at `open`. */
function keyAfter(row: RecurringRow, after: OccurrenceKey | null, state: Readonly<ShardState>): OccurrenceKey {
  const at = (minute: number, no = 0): OccurrenceKey => ({ minute, rank: row.rank, group: row.group, no });
  if (after === null) return at(row.offset);
  const phase = (after.minute - row.offset) % row.every;
  if (after.minute < row.offset) return at(row.offset);
  if (phase !== 0) return at(after.minute - phase + row.every);
  if (compareKey(at(after.minute), after) > 0) return at(after.minute);
  if (row.rank === after.rank && row.group === after.group && after.no + 1 < (row.parts?.(state) ?? 1)) {
    return at(after.minute, after.no + 1);
  }
  return at(after.minute + row.every);
}

/** Null when nothing is left up to and including the minute `target`. */
export function nextOccurrence(
  state: Readonly<ShardState>,
  derived: Readonly<Derived>,
  table: readonly OccurrenceRow[],
  target: number,
): NextOccurrence | null {
  const entry = derived.schedule[0];
  const planned = entry ? entryKey(entry) : null;
  let after = state.progress.last;
  if (planned && after && compareKey(planned, after) <= 0) throw new Error(`${entry?.kind} ${entry?.no} was passed over`);
  for (;;) {
    let row: RecurringRow | null = null;
    let key: OccurrenceKey | null = null;
    for (const r of table) {
      if (r.type !== 'recurring') continue;
      const k = keyAfter(r, after, state);
      if (key === null || compareKey(k, key) < 0) {
        key = k;
        row = r;
      }
    }
    if (entry && planned && (key === null || compareKey(planned, key) < 0)) {
      if (planned.minute > target) return null;
      return { kind: entry.kind, key: planned, arg: null, ref: entry.ref, id: `${entry.kind}:${planned.minute}:${planned.no}`, planned: true };
    }
    if (!row || !key || key.minute > target) return null;
    if ((row.open?.(state, key.minute) ?? true) && key.no < (row.parts?.(state) ?? 1)) {
      const id = row.kind === 'market.batch' ? batchId(row.arg as string, key.minute) : `${row.kind}:${key.minute}${row.parts ? `:${key.no}` : ''}`;
      return { kind: row.kind, key, arg: row.arg ?? null, ref: null, id, planned: false };
    }
    after = key;
  }
}
