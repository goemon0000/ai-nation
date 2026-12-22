// Relations and kept promises: every event that changes them (slice in kernel/slices/social.ts).
import { compareId, type EventEnvelope } from '@ai-nation/core';
import type { PromiseRecord, Relation, RelationBook } from '@ai-nation/rules';
import type { CommonData } from '../kernel/apply.ts';
import { thaw } from '../kernel/data.ts';
import type { Ctx, StateModule } from '../kernel/module.ts';
import type { Social } from '../kernel/slices/social.ts';

const LISTS = ['friends', 'family'] as const;

interface RowChange {
  /** New rows, and rows with other numbers than before. */
  set?: readonly Relation[];
  drop?: readonly string[];
}
interface PersonChange {
  person_id: string;
  friends?: RowChange;
  family?: RowChange;
  promises?: readonly (readonly [string, PromiseRecord])[];
}
interface Updated { day: number; people: PersonChange[] }

const data = (event: EventEnvelope): Updated & CommonData => event.data as unknown as Updated & CommonData;

/** Both lists are kept in the order of the IDs. */
function changedRows(rows: readonly Relation[], change: RowChange): Relation[] {
  const gone = new Set([...(change.drop ?? []), ...(change.set ?? []).map((r) => r.other)]);
  const kept = rows.filter((r) => !gone.has(r.other));
  return [...kept, ...thaw(change.set ?? [])].sort((a, b) => compareId(a.other, b.other));
}

export const social: StateModule<'social'> = {
  slice: 'social',
  appliers: {
    'social.updated@1': (own, event) => {
      for (const c of data(event).people) {
        const s: Social = (own[c.person_id] ??= { relations: { friends: [], family: [] }, promises: {} });
        const { friends, family } = s.relations;
        s.relations = {
          friends: c.friends ? changedRows(friends, c.friends) : friends,
          family: c.family ? changedRows(family, c.family) : family,
        };
        for (const [other, record] of c.promises ?? []) s.promises[other] = thaw(record);
      }
    },
  },
  derive: () => null,
  invariants: (state) => {
    const out: string[] = [];
    for (const [id, s] of Object.entries(state.social)) {
      if (!state.people.persons[id]) out.push(`social: ${id} is nobody`);
      const seen = new Set<string>();
      for (const list of LISTS) {
        s.relations[list].forEach((r, i, rows) => {
          const before = rows[i - 1];
          if (before && compareId(before.other, r.other) >= 0) out.push(`social: the ${list} of ${id} are out of order at ${r.other}`);
          if (r.other === id || seen.has(r.other)) out.push(`social: ${id} has a second row for ${r.other}`);
          if (!(Number.isSafeInteger(r.s) && r.s >= 0 && r.s <= 10000)) out.push(`social: ${id} is ${r.s} close to ${r.other}`);
          seen.add(r.other);
        });
      }
      for (const [other, p] of Object.entries(s.promises)) {
        if (other === id) out.push(`social: ${id} has promises to itself`);
        if (!(p.kept_milli >= 0 && p.broken_milli >= 0 && p.force_majeure >= 0)) out.push(`social: bad promises of ${id} to ${other}`);
      }
    }
    return out;
  },
};

export interface SocialUpdate {
  person_id: string;
  /** The whole book as it is now; the event holds only the rows that differ. */
  relations?: RelationBook;
  /** Other party -> the record as it is now. */
  promises?: readonly (readonly [string, PromiseRecord])[];
}

function rowChange(before: readonly Relation[], after: readonly Relation[]): RowChange | null {
  const old = new Map(before.map((r) => [r.other, r]));
  const set = after.filter((r) => {
    const o = old.get(r.other);
    return !o || o.s !== r.s || o.last_day !== r.last_day;
  });
  const now = new Set(after.map((r) => r.other));
  const drop = before.filter((r) => !now.has(r.other)).map((r) => r.other);
  if (set.length === 0 && drop.length === 0) return null;
  return { ...(set.length > 0 ? { set } : {}), ...(drop.length > 0 ? { drop } : {}) };
}

/** Relations and promises of everybody for whom something is another one now, after `day`. */
export function updateSocial(ctx: Ctx, day: number, updates: readonly SocialUpdate[]): void {
  const changes: PersonChange[] = [];
  for (const u of updates) {
    const before = ctx.state.social[u.person_id]?.relations;
    const c: PersonChange = { person_id: u.person_id };
    for (const list of LISTS) {
      const rows = u.relations && rowChange(before?.[list] ?? [], u.relations[list]);
      if (rows) c[list] = rows;
    }
    if (u.promises?.length) c.promises = u.promises;
    if (c.friends || c.family || c.promises) changes.push(c);
  }
  if (changes.length === 0) return;
  ctx.emit({ type: 'social.updated@1', visibility: 'admin', data: { day, people: changes } satisfies Updated });
}
