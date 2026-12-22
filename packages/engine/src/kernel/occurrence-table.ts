// Everything that happens by itself, in its fixed order (engine.md §3). The only place that
// knows ranks and groups; the tests compare it with time.md §2.
import { DAYS_PER_SEASON, MINUTES_PER_DAY, toGameTime } from '@ai-nation/core';
import { personParts } from './person-parts.ts';
import type { ShardState } from './state.ts';

export interface RecurringRow {
  readonly type: 'recurring';
  readonly kind: string;
  readonly rank: number;
  readonly group: number;
  /** Happens at every minute m with m mod every = offset. */
  readonly every: number;
  readonly offset: number;
  /** Which one, when several rows share a kind (the market of a batch). */
  readonly arg?: string;
  /** Looked at when its turn comes, not before. False = there is no occurrence, no transaction. */
  readonly open?: (state: Readonly<ShardState>, minute: number) => boolean;
  /** Number of parts, done one by one with the number of the key 0, 1, … */
  readonly parts?: (state: Readonly<ShardState>) => number;
}
export interface PlannedRow {
  readonly type: 'planned';
  readonly kind: string;
  readonly rank: number;
  readonly group: number;
}
export type OccurrenceRow = RecurringRow | PlannedRow;

const HOUR = 60;
const SEASON = DAYS_PER_SEASON * MINUTES_PER_DAY;
/** Minute within the season of hh:00 on its last day. */
const lastDayAt = (hour: number): number => (DAYS_PER_SEASON - 1) * MINUTES_PER_DAY + hour * HOUR;

type Extra = Pick<RecurringRow, 'arg' | 'open' | 'parts'>;
const every = (kind: string, rank: number, group: number, period: number, offset: number, extra: Extra = {}): RecurringRow => ({
  type: 'recurring',
  kind,
  rank,
  group,
  every: period,
  offset,
  ...extra,
});
const daily = (kind: string, rank: number, group: number, extra?: Extra): RecurringRow =>
  every(kind, rank, group, MINUTES_PER_DAY, 0, extra);
const planned = (kind: string, rank: number, group: number): PlannedRow => ({ type: 'planned', kind, rank, group });

type Open = NonNullable<RecurringRow['open']>;
const harvestedToday: Open = (state, minute) => state.land.last_harvest_day === toGameTime(minute).day;
const releasesToday: Open = (state, minute) => {
  const r = state.market.release;
  return r !== null && r.day === toGameTime(minute).day && r.left_kg > 0;
};
/** Set by the bread auction of the same minute, which comes just before. */
const breadWasShort: Open = (state, minute) => state.market.bread_short_at === minute;

export const OCCURRENCE_TABLE: readonly OccurrenceRow[] = [
  daily('day.expire', 1, 10),
  daily('gov.law_effective', 1, 20),
  planned('task.deadline', 1, 50),
  planned('gov.deadline', 1, 50),
  planned('org.deadline', 1, 50),
  planned('shift.end', 2, 50),
  planned('travel.end', 2, 51),
  planned('construct.end', 2, 52),
  planned('crop.harvest', 2, 53),
  daily('day.close', 3, 10),
  daily('day.spoil', 3, 11),
  daily('day.stats', 3, 12),
  daily('day.quota', 3, 13),
  every('season.roll', 3, 14, SEASON, 0),
  daily('labor.capacity', 3, 15),
  daily('day.person', 3, 16, { parts: personParts }),
  every('season.distribute', 3, 20, SEASON, lastDayAt(22)),
  daily('relief.assess', 4, 10),
  daily('plan.open', 4, 11),
  every('peddler.refill', 4, 12, 6 * HOUR, 0),
  every('season.close_works', 4, 20, SEASON, lastDayAt(22)),
  every('season.default_works', 4, 21, SEASON, lastDayAt(22)),
  every('market.apply_changes', 5, 5, HOUR, 0),
  every('market.batch', 5, 10, SEASON, lastDayAt(21), { arg: 'wheat_buyback', open: harvestedToday }),
  every('market.batch', 5, 20, HOUR, 0, { arg: 'wheat_release', open: releasesToday }),
  every('market.batch', 5, 30, HOUR, 0, { arg: 'wheat' }),
  every('market.batch', 5, 40, HOUR, 0, { arg: 'bread' }),
  every('market.batch', 5, 50, HOUR, 0, { arg: 'bread_emergency', open: breadWasShort }),
  every('market.batch', 5, 60, HOUR, 0, { arg: 'material' }),
  every('labor.batch', 6, 10, HOUR, 30),
  planned('person.meal', 7, 50),
  every('guard.check', 8, 10, HOUR, 45),
  planned('shift.start', 9, 50),
  planned('travel.start', 9, 51),
  planned('construct.start', 9, 52),
];
