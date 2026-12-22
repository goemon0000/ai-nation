// Relief of the town (economy §4.1): who is in need, what the town can pay, who gets the bread.
import { compareId, tiebreakKey, toGameTime } from '@ai-nation/core';
import { amtToQty, NAT } from '@ai-nation/ledger';
import { assessRelief, bakeryWheatTarget, planRelief, reliefReserve, splitTownFunds, subFloor0, wheatReleaseQty, type ReliefPlan, type TownFunds } from '@ai-nation/rules';
import type { Ctx, ReadCtx } from '../../kernel/module.ts';
import type { Town } from '../../kernel/slices/gov.ts';
import type { RationSource } from '../../kernel/slices/relief.ts';
import { refPrice, setRelease } from '../../state/market.ts';
import { grantRation, reliefCount } from '../../state/relief.ts';
import { holdingsOf, type Worths } from './holdings.ts';

/** Origin of the order for the bread of tomorrow. */
export const RELIEF_BREAD = 'relief:bread';

/** Money of the town that is not on hold: what only relief may use, and the rest. `freed` = on hold, but about to be let go. */
export function townFunds(ctx: ReadCtx, town: Readonly<Town>, freed = 0n): TownFunds {
  const cash = ctx.ledger.balance(town.acc, NAT);
  const { economy } = ctx.rules;
  // What is on hold for relief bread is a part of the reserve that is already in use.
  const spoken = Object.values(ctx.state.market.orders).reduce(
    (sum, o) => sum + (o.owner === town.id && o.origin?.step === RELIEF_BREAD ? ctx.ledger.holdLeft(o.hold) : 0n),
    0n,
  );
  const reserve = subFloor0(reliefReserve(reliefCount(ctx), ctx.derived.people.ids.length, economy), spoken);
  return splitTownFunds(cash, cash - ctx.ledger.available(town.acc, NAT) - freed, reserve);
}

/** Emergency imports that are left today, for relief and for the emergency sale together. */
export function importLeft(ctx: ReadCtx): number {
  const { market, relief } = ctx.state;
  return market.merchant ? ctx.rules.economy.relief.emergency_import_cap_per_day - relief.rations.imported : 0;
}

/** No bread, and less than the line in money, goods and what was given away. What is on hold counts. */
export function inNeed(ctx: ReadCtx, person: string): boolean {
  const p = ctx.state.people.persons[person];
  if (!p) throw new Error(`no person ${person}`);
  const has = (good: string): number => amtToQty(ctx.ledger.goodBalance(p.acc, good));
  const given = Object.entries(ctx.state.relief.transfers[person] ?? {});
  return assessRelief(
    {
      bread: has('bread'),
      cash: ctx.ledger.balance(p.acc, NAT),
      wheat: has('wheat'),
      material: has('material'),
      transfers: given.map(([day, value]) => ({ kind: 'gift', day: Number(day), value })),
    },
    toGameTime(ctx.now).day,
    { wheat: refPrice(ctx, 'wheat'), material: refPrice(ctx, 'material') },
    ctx.rules.economy,
  ).eligible;
}

/** Who of these people in need gets bread, and from where. Changes nothing. */
export function planFor(ctx: ReadCtx, town: Readonly<Town>, persons: readonly string[]): ReliefPlan {
  const bread = ctx.ledger.lots(town.acc, 'bread').reduce((sum, l) => sum + l.available, 0n);
  return planRelief(
    persons.map((person_id) => ({
      person_id,
      short_yesterday: ctx.state.relief.yesterday?.short[person_id] !== undefined,
      hunger: ctx.state.people.persons[person_id]?.hunger ?? 0,
    })),
    { bread: amtToQty(bread), funds: townFunds(ctx, town), import_left: importLeft(ctx) },
    ctx.rules.economy,
    (id) => tiebreakKey(ctx.state.world.seed, `relief.assess:${ctx.now}`, 'relief_allocation', id, 0),
  );
}

/**
 * Bread for somebody with shares is an advance (economy §4.1): what it cost the town, or the base price
 * out of its stock. Never more in all than the shares are worth now.
 */
function advanceFor(ctx: ReadCtx, person: string, source: RationSource, worth: Worths): bigint {
  const { prices, relief } = ctx.rules.economy;
  const cost = (source === 'emergency_import' ? prices.cap.bread : prices.base.bread) * BigInt(relief.bread_per_person_day);
  const room = holdingsOf(ctx, person, worth) - (ctx.state.relief.advances[person] ?? 0n);
  if (room <= 0n) return 0n;
  return cost < room ? cost : room;
}

/** Keeps the bread of a plan for its people. */
export function allocate(ctx: Ctx, plan: ReliefPlan): void {
  const seller = ctx.state.market.merchant?.acc;
  const worth: Worths = new Map();
  for (const { person_id, source } of plan.allocated) {
    const buy = source === 'emergency_import' && seller !== undefined ? { seller, payer: 'town' as const } : undefined;
    if (!grantRation(ctx, person_id, source, buy, advanceFor(ctx, person_id, source, worth))) throw new Error(`the bread planned for ${person_id} is not there`);
  }
}

/** Wheat that the council has voted to sell today. It goes at the reference price, so a lowest price stops it below that. */
function votedRelease(ctx: ReadCtx): number {
  const { day } = toGameTime(ctx.now);
  let kg = 0;
  for (const { body, from_day, until_day } of Object.values(ctx.state.gov.programmes)) {
    if (body.kind !== 'reserve_release' || day < from_day || day > until_day) continue;
    if (body.min_price === null || refPrice(ctx, 'wheat') >= body.min_price) kg += body.kg_per_day;
  }
  return kg;
}

/** How much wheat the town sells to the bakeries today, after yesterday's need and by its law. */
export function decideRelease(ctx: Ctx, town: Readonly<Town>): void {
  const { gov, orgs, relief } = ctx.state;
  const bakeries = Object.values(orgs.orgs).filter((o) => o.kind === 'bakery').sort((a, b) => compareId(a.id, b.id));
  const theirs = (good: string): number => amtToQty(bakeries.reduce((sum, o) => sum + ctx.ledger.goodBalance(o.acc, good), 0n));
  const { kg } = wheatReleaseQty(
    {
      relief_yesterday: relief.yesterday?.eligible.length ?? 0,
      unfilled_yesterday: relief.yesterday?.unfilled.length ?? 0,
      bread_ref: refPrice(ctx, 'bread'),
      bakery_target: bakeryWheatTarget(ctx.derived.people.ids.length, ctx.rules),
      council_kg: votedRelease(ctx),
      bakery_bread: theirs('bread'),
      bakery_wheat: theirs('wheat'),
      town_wheat: amtToQty(ctx.ledger.available(town.acc, 'wheat')),
    },
    gov.values?.reserve_release ?? null,
    ctx.rules.economy,
  );
  if (kg > 0) setRelease(ctx, toGameTime(ctx.now).day, kg);
}
