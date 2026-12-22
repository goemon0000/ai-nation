// Eating and hunger (time.md §8).
import { MINUTES_PER_DAY, toGameTime } from '@ai-nation/core';
import { EXT, qtyToAmt, type LedgerOp } from '@ai-nation/ledger';
import { nextHunger } from '@ai-nation/rules';
import { Type } from '@sinclair/typebox';
import { accept, defineCommand, refuse, type Flow, type ReadCtx } from '../kernel/module.ts';
import type { Person } from '../kernel/slices/people.ts';
import { ate, changeHunger, missedMeal, plannedMeal, setMealTime } from '../state/people.ts';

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
    'person.meal': (ctx, occ) => {
      const p = personOf(ctx, occ.ref as string);
      const day = today(ctx);
      const sched = { done: occ.key.no, add: [mealOn(p, day + 1)] };
      // A meal by hand moves the planned one to the next day, so nobody has eaten here already.
      const bread = breadOfDay(ctx, p.acc);
      if (bread) ate(ctx, p.id, 'auto', bread, sched);
      else missedMeal(ctx, p.id, sched);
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
    },
  },
  commands: {
    'person.eat': defineCommand(Type.Object({}, { additionalProperties: false }), {
      budget: 'action',
      afterLimit: () => 'eat',
      check: (ctx, cmd) => {
        const p = personOf(ctx, cmd.person_id);
        if (p.last_ate_day === today(ctx)) return refuse('INVALID_STATE', 'you have eaten today already');
        const bread = breadOfDay(ctx, p.acc);
        return bread ? accept({ p, bread }) : refuse('INSUFFICIENT_STOCK', 'you do not have enough free bread');
      },
      run: (ctx, { p, bread }) => {
        const day = today(ctx);
        const planned = toGameTime(mealAt(ctx, p)).day === day;
        ate(ctx, p.id, 'hand', bread, planned ? { cancel: [p.meal_no], add: [mealOn(p, day + 1)] } : {});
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
