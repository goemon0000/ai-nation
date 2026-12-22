// A run in a few numbers, and the pass line that time.md §10 #4 proposes for a town where nobody answers.
import type { EngineRules, ShardState } from '@ai-nation/engine';
import { GOODS, type Good } from './books.ts';
import { springNeed, type DayRow, type Diary } from './measure.ts';

export interface Summary {
  readonly days: number;
  readonly alive: number;
  readonly died: number;
  /** Meals missed, by everybody and all days. */
  readonly hungry_days: number;
  readonly longest_hunger: number;
  /** Most meals missed by one person. */
  readonly most_missed: number;
  /** People relief left without bread, all days. */
  readonly short: number;
  readonly imported: number;
  readonly import_cost: number;
  readonly wages: number;
  readonly unpaid_new: number;
  readonly unpaid_left: number;
  /** Worked days of all people for each day they lived, in basis points. */
  readonly employment_bp: number;
  /** Units filled of the units ordered by or for people, in basis points. */
  readonly fill_bp: number;
  readonly unfilled: number;
  readonly unfunded: number;
  /** Days on which work of the farm or the bakery fell for want of money. */
  readonly unfunded_food_days: number;
  readonly wheat_unaffordable: number;
  readonly harvest_kg: number;
  /** Part of the trade that the travelling merchant took, in basis points. */
  readonly merchant_bp: Readonly<Record<Good, number>>;
  readonly spoiled_bread: number;
  readonly town_money: number;
  readonly town_wheat: number;
  readonly private_wheat: number;
  /** What the private wheat of the last day lacks for the next season. Recorded, not judged. */
  readonly spring_gap_kg: number;
  /** Money and goods of the living, lowest, middle and highest. */
  readonly assets: readonly [number, number, number];
}

const bp = (part: number, whole: number): number => (whole === 0 ? 0 : Math.round((part * 10_000) / whole));

export function summarize(diary: Diary, state: ShardState, rules: EngineRules): Summary {
  const { days } = diary;
  const people = [...diary.people.values()];
  const last = days.at(-1);
  if (!last) throw new Error('no day has ended');
  const total = (of: (d: DayRow) => number): number => days.reduce((n, d) => n + of(d), 0);
  const most = (of: (p: (typeof people)[number]) => number): number => Math.max(0, ...people.map(of));
  const parcels = Object.values(state.land.parcels).filter((p) => p.holder !== null).length;
  const assets = people.filter((p) => p.died === null).map((p) => p.assets).sort((a, b) => a - b);
  return {
    days: days.length,
    alive: last.alive,
    died: total((d) => d.died),
    hungry_days: total((d) => d.missed),
    longest_hunger: most((p) => p.longest),
    most_missed: most((p) => p.missed),
    short: total((d) => d.short),
    imported: total((d) => d.imported),
    import_cost: total((d) => d.import_cost),
    wages: total((d) => d.wages),
    unpaid_new: total((d) => d.unpaid_new),
    unpaid_left: last.unpaid_left,
    employment_bp: bp(total((d) => d.worked), total((d) => d.alive)),
    fill_bp: bp(people.reduce((n, p) => n + p.filled, 0), people.reduce((n, p) => n + p.ordered, 0)),
    unfilled: total((d) => d.unfilled),
    unfunded: total((d) => d.unfunded),
    unfunded_food_days: days.filter((d) => d.unfunded_food > 0).length,
    wheat_unaffordable: total((d) => d.wheat_unaffordable),
    harvest_kg: total((d) => d.harvest_kg),
    merchant_bp: Object.fromEntries(GOODS.map((g) => [g, bp(total((d) => d.merchant[g]), total((d) => d.volume[g]))])) as Record<Good, number>,
    spoiled_bread: total((d) => d.spoiled_bread),
    town_money: last.town_money,
    town_wheat: last.town_wheat,
    private_wheat: last.private_wheat,
    spring_gap_kg: Math.max(0, springNeed(rules, last.alive, parcels) - last.private_wheat),
    assets: [assets[0] ?? 0, assets[Math.floor(assets.length / 2)] ?? 0, assets.at(-1) ?? 0],
  };
}

export interface Verdict {
  readonly what: string;
  readonly value: number;
  readonly limit: number;
  readonly ok: boolean;
}

/** A proposal: 0.10 fixes the line, with 100 seeds. `capacity` = kg the stores of the town hold. */
export function passLine(s: Summary, capacity: number): Verdict[] {
  const atMost = (what: string, value: number, limit: number): Verdict => ({ what, value, limit, ok: value <= limit });
  return [
    atMost('people left without relief', s.short, 0),
    atMost('hungry days', s.hungry_days, Math.floor((s.alive + s.died) * s.days * 0.005)),
    atMost('longest hunger', s.longest_hunger, 3),
    atMost('hungry days of one person', s.most_missed, 7),
    atMost('unpaid wages', s.unpaid_new, 0),
    atMost('days without money for the work on food', s.unfunded_food_days, 0),
    { what: 'wheat of the town at the end', value: s.town_wheat, limit: capacity / 2, ok: s.town_wheat >= capacity / 2 },
  ];
}
