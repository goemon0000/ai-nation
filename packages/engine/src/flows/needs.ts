// Eating and hunger (time.md §8), and the bread of the town for people in need (economy §4.1).
import { MINUTES_PER_DAY, toGameTime } from '@ai-nation/core';
import { EXT, qtyToAmt, type LedgerOp } from '@ai-nation/ledger';
import { countsAsUnfilledHungry, nextHunger } from '@ai-nation/rules';
import { Type } from '@sinclair/typebox';
import { accept, defineCommand, refuse, type Ctx, type Flow, type ReadCtx, type SchedRequest } from '../kernel/module.ts';
import type { Person } from '../kernel/slices/people.ts';
import { breadOnSale, eatOnSale } from '../state/market.ts';
import { ate, changeHunger, missedMeal, plannedMeal, setMealTime } from '../state/people.ts';
import { closeReliefDay, dropTransfers, openReliefDay, recordShortfall, recordUnfilled, returnRations, useRation } from '../state/relief.ts';
import { allocate, decideRelease, inNeed, planFor } from './shared/relief.ts';

/** Takes the bread of a day, oldest first, from what is not held; null when there is not enough. */
function breadOfDay(ctx: ReadCtx, acc: string): LedgerOp[] | null {
  let need = qtyToAmt(ctx.rules.economy.living.bread_per_day);
  const ops: LedgerOp[] = [];
  for (const lot of ctx.ledger.lots(acc, 'bread')) {
    if (need === 0n) break;
    const take = lot.available < need ? lot.available : need;
    if (take <= 0n) continue;
    ops.push({ op: 'post', asset: lot.asset, legs: [[acc, `-${take}`], [EXT.consume, `${take}`]] });
    need -= take;
  }
  return need === 0n ? ops : null;
}

interface Food {
  ledger: LedgerOp[];
  /** What else changes, once the meal is marked. */
  after?: (ctx: Ctx) => void;
}

/** What the person can eat now: the bread kept for them, then free bread, then bread they have for sale. */
function foodOf(ctx: ReadCtx, p: Person): Food | null {
  if (ctx.state.relief.today?.kept[p.id]) return { ledger: [], after: (c) => void useRation(c, p.id) };
  const free = breadOfDay(ctx, p.acc);
  if (free) return { ledger: free };
  const qty = ctx.rules.economy.living.bread_per_day;
  const order = breadOnSale(ctx, p.id, qty);
  return order && { ledger: [], after: (c) => eatOnSale(c, order, qty) };
}

function eat(ctx: Ctx, p: Person, by: 'auto' | 'hand', food: Food, sched: SchedRequest): void {
  ate(ctx, p.id, by, food.ledger, sched);
  food.after?.(ctx);
}

/** A meal without food: the town helps who has lost everything since the morning, with what is left. */
function withoutFood(ctx: Ctx, p: Person, sched: SchedRequest): void {
  const { gov, relief } = ctx.state;
  const { town } = gov;
  const asks = relief.today !== null && !relief.rations.got[p.id] && inNeed(ctx, p.id);
  // The first event of an occurrence ends it, so the plan comes before the meal is marked.
  const plan = town && asks ? planFor(ctx, town, [p.id]) : null;
  if (plan && plan.allocated.length > 0) {
    ate(ctx, p.id, 'auto', [], sched);
    allocate(ctx, plan);
    useRation(ctx, p.id);
    return;
  }
  missedMeal(ctx, p.id, sched);
  if (plan && !relief.today?.short[p.id]) recordShortfall(ctx, p.id, plan.short_reasons);
  if (wantedBread(ctx, p.id)) recordUnfilled(ctx, p.id);
}

/** Did the person offer enough for bread, and there was none to sell? (`market.unfilled_hungry`) */
function wantedBread(ctx: ReadCtx, person: string): boolean {
  const { market, relief } = ctx.state;
  const short_at = market.bread_short_at;
  const orders = (ctx.derived.market.by_owner[person] ?? [])
    .flatMap((id) => market.orders[id] ?? [])
    .filter((o) => o.market === 'bread' && o.side === 'buy');
  // Orders that came after the auction have not met the shortage yet.
  const unfilled = orders.filter((o) => short_at !== null && o.accepted_at < short_at);
  return countsAsUnfilledHungry(
    {
      had_bread_at_meal: false,
      best_limit: unfilled.reduce<bigint | null>((best, o) => (best === null || o.limit > best ? o.limit : best), null),
      unfilled_by_stockout: unfilled.length > 0,
      bought_in_emergency: false,
      relieved: false, // they have just missed the meal
      cancelled: orders.some((o) => market.changes[o.id]?.to === null),
      funds_short: false, // an order has its money on hold
      gave_or_sold_bread: relief.today?.sold.includes(person) ?? false,
    },
    ctx.rules.economy,
  );
}

function personOf(ctx: ReadCtx, id: string): Person {
  const p = ctx.state.people.persons[id];
  if (!p) throw new Error(`no person ${id}`);
  return p;
}

const today = (ctx: ReadCtx): number => toGameTime(ctx.now).day;
const mealOn = (p: Person, day: number) => plannedMeal(p.id, day * MINUTES_PER_DAY + p.meal_minute);

/** Minute of the planned meal of the person. */
function mealAt(ctx: ReadCtx, p: Person): number {
  const e = ctx.state.schedule.entries[p.meal_no];
  if (!e) throw new Error(`${p.id} has no planned meal`);
  return e.at;
}

export const needs: Flow = {
  name: 'needs',
  occurrences: {
    'relief.assess': (ctx) => {
      const { town } = ctx.state.gov;
      const eligible = town ? ctx.derived.people.ids.filter((id) => inNeed(ctx, id)) : [];
      openReliefDay(ctx, eligible);
      if (!town) return;
      const plan = planFor(ctx, town, eligible);
      allocate(ctx, plan);
      for (const id of plan.short) recordShortfall(ctx, id, plan.short_reasons);
      decideRelease(ctx, town);
    },
    'person.meal': (ctx, occ) => {
      const p = personOf(ctx, occ.ref as string);
      const day = today(ctx);
      const sched = { done: occ.key.no, add: [mealOn(p, day + 1)] };
      // A meal by hand moves the planned one to the next day, so nobody has eaten here already.
      const food = foodOf(ctx, p);
      if (food) eat(ctx, p, 'auto', food, sched);
      else withoutFood(ctx, p, sched);
    },
    'day.close': (ctx) => {
      const day = today(ctx);
      if (day === 0) return; // no day has passed yet
      const changes: [string, number][] = [];
      for (const id of ctx.derived.people.ids) {
        const p = personOf(ctx, id);
        const next = nextHunger(p.hunger, p.last_ate_day === day - 1, ctx.rules.economy);
        if (next !== p.hunger) changes.push([id, next]);
      }
      changeHunger(ctx, changes);
      returnRations(ctx);
      closeReliefDay(ctx);
      dropTransfers(ctx);
    },
  },
  commands: {
    'person.eat': defineCommand(Type.Object({}, { additionalProperties: false }), {
      budget: 'action',
      afterLimit: () => 'eat',
      check: (ctx, cmd) => {
        const p = personOf(ctx, cmd.person_id);
        if (p.last_ate_day === today(ctx)) return refuse('INVALID_STATE', 'you have eaten today already');
        const food = foodOf(ctx, p);
        return food ? accept({ p, food }) : refuse('INSUFFICIENT_STOCK', 'you do not have enough free bread');
      },
      run: (ctx, { p, food }) => {
        const day = today(ctx);
        const planned = toGameTime(mealAt(ctx, p)).day === day;
        eat(ctx, p, 'hand', food, planned ? { cancel: [p.meal_no], add: [mealOn(p, day + 1)] } : {});
      },
    }),
    'person.set_meal_time': defineCommand(
      Type.Object({ meal_minute: Type.Integer({ minimum: 0, maximum: MINUTES_PER_DAY - 1 }) }, { additionalProperties: false }),
      {
        budget: 'action',
        check: (ctx, cmd) => accept(personOf(ctx, cmd.person_id)),
        run: (ctx, p, cmd) => {
          const { meal_minute } = cmd.payload;
          const day = toGameTime(mealAt(ctx, p)).day;
          // The meal of today stays where it is: moving it could skip it or bring a second one.
          const moved = { cancel: [p.meal_no], add: [plannedMeal(p.id, day * MINUTES_PER_DAY + meal_minute)] };
          setMealTime(ctx, p.id, meal_minute, day > today(ctx) ? moved : {});
        },
      },
    ),
  },
};
