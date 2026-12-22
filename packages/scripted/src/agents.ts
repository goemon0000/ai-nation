// The scripts: a household that keeps bread at home and looks for work, and the manager of a business
// who plans it as the substitute would, but with fixed teams for a week. They are no model of a good
// player: they show that the rules carry a town whose people do use them.
import { DAYS_PER_SEASON, MINUTES_PER_DAY } from '@ai-nation/core';
import type { Agent, Command } from './play.ts';
import type { Business, View } from './view.ts';

type Step = Readonly<Record<string, unknown>>;
type Kind = Business['kind'];

const TRADES = ['farm', 'bake', 'quarry'] as const;
const KINDS: readonly Kind[] = ['farm', 'bakery', 'quarry'];
/** Slots of one shift: two hours. */
const SHIFT = 8;
const CONTRACT_DAYS = 7;
/** Minutes at which the teams begin. The shifts of a business follow one another, so that its people come to eat. */
const STARTS: Readonly<Record<Kind, readonly number[]>> = { farm: [420, 540, 660, 780], bakery: [240, 360], quarry: [540] };

const percent = (price: bigint, n: bigint): bigint => (price * n + 99n) / 100n;
const least = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const most = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/** The plan has to be made again now, if at the next visit it would be too late: a plan begins at midnight. */
function ends(until_day: number | null, view: View, every: number): boolean {
  return until_day === null || until_day < view.day + 1 + Math.ceil(every / MINUTES_PER_DAY);
}

/** `last`: no later than that day. Nothing to send when it would not go on for longer than the plan that is there. */
function plan(view: View, every: number, now: number | null, steps: readonly Step[], owner?: string, last = Infinity): Command[] {
  const valid_until_day = Math.min(view.day + view.rules.time.plans.max_days, last);
  if (!ends(now, view, every) || (now !== null && valid_until_day <= now)) return [];
  return [{ type: 'plan.set', payload: { ...(owner === undefined ? {} : { owner }), valid_until_day, min_cash: '0', steps, guards: [] } }];
}

function household(view: View, every: number): Command[] {
  const { me, price, rules } = view;
  const cap = rules.economy.prices.cap.bread;
  const target_stock = rules.time.person_default.bread_stock_target;
  // Everybody asks for another trade first, so that all of them find people.
  const first = Number(me.id.replace(/\D/g, '').slice(0, -4)) % TRADES.length;
  const wishes = [{ work: TRADES[first] }, { work: TRADES[(first + 1) % TRADES.length] }, {}];
  const commands = plan(view, every, me.plan.until_day, [
    { do: 'buy', good: 'bread', amount: { target_stock, max_qty_per_day: target_stock }, limit_price: String(least(percent(price.bread, 120n), cap)) },
    ...wishes.map((wish) => ({ do: 'apply_job', wish })),
  ]);
  // Hungry, and the plan has found nothing: whatever it costs.
  const asked = me.orders.some((o) => o.by === 'hand' && o.market === 'bread');
  if (me.hunger > 0 && me.stock.bread === 0 && !asked && me.free_money >= cap) {
    commands.push({ type: 'market.place', payload: { orders: [{ market: 'bread', side: 'buy', price: String(cap), qty: 1 }] } });
  }
  return commands;
}

/** Votes for the first of the candidates, everywhere. */
const votes = (view: View): Command[] =>
  view.elections.flatMap(({ meeting_id, candidates: [vote], may_vote }) =>
    may_vote && vote !== undefined ? [{ type: 'org.vote', payload: { meeting_id, vote } }] : []);

/** Wants to manage every business of this kind that nobody manages. */
const stands = (view: View, kind: Kind): Command[] =>
  view.elections.flatMap(({ org_id, candidates, runoff }) => {
    const org = view.orgs.find((o) => o.id === org_id);
    return org?.kind === kind && org.manager === null && !runoff && !candidates.includes(view.me.id)
      ? [{ type: 'org.stand', payload: { org_id } }]
      : [];
  });

function teams(view: View, kind: Kind, slots: number): Step[] {
  const hourly_wage = String(most(view.minimum_wage, view.rules.economy.prices.base_hourly_wage));
  const shifts = Math.ceil(slots / SHIFT);
  return STARTS[kind].flatMap((start_minute, i, all) => {
    const openings = Math.floor(shifts / all.length) + (i < shifts % all.length ? 1 : 0);
    const work = TRADES[KINDS.indexOf(kind)];
    return openings === 0 ? [] : [{ do: 'offer_job', work, hourly_wage, slots: SHIFT, openings, days: CONTRACT_DAYS, start_minute }];
  });
}

function trade(view: View, b: Business): Step[] {
  const { economy, time } = view.rules;
  const { farm, bake, quarry } = economy.production;
  const { price } = view;
  switch (b.kind) {
    case 'farm': {
      const { season, day_of_season } = view.tomorrow;
      const seasons: readonly string[] = farm.sow_seasons;
      const sowing = seasons.includes(season) && day_of_season <= farm.sow_window_days;
      const fields = sowing ? b.parcels : b.crops;
      const slots = fields * farm.tend_slots_per_day;
      return [
        ...(sowing ? [{ do: 'sow', parcels: fields }] : []),
        ...(fields > 0 ? [{ do: 'tend', slots_per_day: slots }, ...teams(view, b.kind, slots)] : []),
        // The seed of the next season stays, and the rest is sold evenly until then.
        { do: 'sell', good: 'wheat', qty_per_day: Math.max(1, Math.ceil((b.parcels * farm.yield_kg_per_parcel) / DAYS_PER_SEASON)), keep: b.parcels * farm.seed_kg_per_parcel, limit_price: String(price.wheat) },
      ];
    }
    case 'bakery': {
      const eaten = view.population * economy.living.bread_per_day;
      // Two days of bread, with what is left on the shelf: old bread is thrown away.
      const loaves = Math.min(eaten, 2 * eaten - b.stock.bread);
      const target_stock = eaten * bake.wheat_kg * time.proxy.bakery_wheat_target_days;
      const cost = price.wheat * BigInt(bake.wheat_kg) + economy.prices.base_hourly_wage / BigInt(economy.labor.slots_per_hour);
      return [
        { do: 'buy', good: 'wheat', amount: { target_stock, max_qty_per_day: target_stock }, limit_price: String(percent(price.wheat, 110n)) },
        ...(loaves > 0 ? [{ do: 'produce', recipe: 'bake_bread', qty_per_day: loaves }, ...teams(view, b.kind, loaves * bake.slots)] : []),
        { do: 'sell', good: 'bread', qty_per_day: 2 * eaten, keep: 0, limit_price: String(most(percent(cost, 110n), price.bread)) },
      ];
    }
    case 'quarry': {
      const qty_per_day = economy.merchant.export_cap_per_day.material;
      return [
        { do: 'produce', recipe: 'quarry', qty_per_day },
        ...teams(view, b.kind, qty_per_day * quarry.slots),
        { do: 'sell', good: 'material', qty_per_day, keep: 0, limit_price: String(economy.prices.floor.material) },
      ];
    }
  }
}

function business(view: View, every: number, b: Business): Command[] {
  const { day, tomorrow, rules } = view;
  const last = {
    // Its work changes with the season: no plan reaches into the next one.
    farm: day + 1 + DAYS_PER_SEASON - tomorrow.day_of_season,
    // How much to bake depends on what was sold: that plan is made again as often as its manager comes.
    bakery: day + 1 + Math.ceil(every / MINUTES_PER_DAY),
    quarry: Infinity,
  }[b.kind];
  return plan(view, every, b.plan.until_day, [...trade(view, b), { do: 'distribute', payout_bp: rules.time.proxy.payout_bp }], b.id, last);
}

/** A person who comes back every `every` minutes. `kind`: what they want to manage. */
export function player(person_id: string, every: number, first: number, kind?: Kind): Agent {
  return {
    person_id,
    every,
    first,
    act: (view) => [
      ...household(view, every),
      ...(kind === undefined ? [] : stands(view, kind)),
      ...votes(view),
      ...view.businesses.flatMap((b) => business(view, every, b)),
    ],
  };
}

const DAY = MINUTES_PER_DAY;
/** Minutes between two visits of the person number `i`, null = never comes. */
export const SOCIETIES = {
  none: () => null,
  town: () => DAY / 4,
  /** The same scripts, and only the visits differ (time.md §10 #12). */
  mixed: (i: number) => [DAY / 4, DAY, 7 * DAY, null][i % 4] ?? null,
} as const satisfies Record<string, (i: number) => number | null>;
export type Society = keyof typeof SOCIETIES;

/** The people of a society. The first three want to manage a business each. Nobody comes at the same minute. */
export function players(society: Society, people: readonly string[]): Agent[] {
  return people.flatMap((id, i) => {
    const every = SOCIETIES[society](i);
    return every === null ? [] : [player(id, every, 8 + 4 * i, KINDS[i])];
  });
}
