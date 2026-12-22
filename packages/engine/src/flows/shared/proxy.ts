// The substitute plan of a business: what happens on a day without a plan of its own (time.md §5.3).
// It looks at making, buying and selling one by one, and leaves alone what the owner has planned.
import { compareId, MINUTES_PER_DAY } from '@ai-nation/core';
import { amtToQty, NAT } from '@ai-nation/ledger';
import { canSow, idiv, proxyBakeryWheatBuy, proxyBreadAsk, shiftWage, splitProxyWork, type GoodId } from '@ai-nation/rules';
import type { Ctx, ReadCtx } from '../../kernel/module.ts';
import type { OrgKind } from '../../kernel/slices/orgs.ts';
import type { PlanStep } from '../../kernel/slices/plans.ts';
import type { Recipe } from '../../kernel/slices/production.ts';
import { tendedOn } from '../../state/land.ts';
import { closeJob, openJob } from '../../state/labor.ts';
import { closeOrders, MarketDraft, nextAuction, refPrice, sellable } from '../../state/market.ts';
import { skipStep } from '../../state/plans.ts';
import { bakingWheat, roomOf } from '../../state/production.ts';
import { mayOffer, medianOf } from './authority.ts';
import { nextBatch } from './jobs.ts';
import { doneOn, openOrders, stockOf, todayOf } from './plans.ts';

type Making = 'farm' | 'bake' | 'quarry';
const WORK: Readonly<Record<OrgKind, Making>> = { farm: 'farm', bakery: 'bake', quarry: 'quarry' };
const PRODUCT: Readonly<Record<OrgKind, GoodId>> = { farm: 'wheat', bakery: 'bread', quarry: 'material' };
/** The names of the steps of a plan: what was done today goes on counting when a plan takes over, or stops. */
const STEP: Readonly<Record<Making, string>> = { farm: 'tend', bake: 'produce:bake_bread', quarry: 'produce:quarry' };
const MAKING: readonly PlanStep['do'][] = ['produce', 'sow', 'tend', 'offer_job'];

const population = (ctx: ReadCtx): number => ctx.derived.people.ids.length;
/** What the town eats in a day. */
const breadOfDay = (ctx: ReadCtx): number => population(ctx) * ctx.rules.economy.living.bread_per_day;

function isPlanned(ctx: ReadCtx, owner: string, kinds: readonly PlanStep['do'][]): boolean {
  const seat = ctx.state.plans.seats[owner];
  return !seat?.substitute && seat?.current?.steps.some((s) => kinds.includes(s.do)) === true;
}
const hasOrderByHand = (ctx: ReadCtx, owner: string, side: 'buy' | 'sell', good: GoodId): boolean =>
  openOrders(ctx, owner).some((o) => o.by === 'hand' && o.side === side && o.market === good);

/** One order for the rest of the day, with the step that a plan would have for it. */
export function placeForToday(ctx: Ctx, owner: string, side: 'buy' | 'sell', good: GoodId, limit: bigint, qty: number): void {
  const day = todayOf(ctx);
  const expires_at = (day + 1) * MINUTES_PER_DAY;
  const acc = ctx.ledger.accountOf(owner);
  if (qty <= 0 || acc === undefined || expires_at <= nextAuction(ctx.now)) return;
  const step = `${side}:${good}`;
  const draft = new MarketDraft(ctx);
  const accept_no = ctx.state.progress.input_no;
  const placed = draft.place({ owner, acc, market: good, side, limit, qty, expires_at, accept_no, by: 'substitute', origin: { owner, step, day } });
  if (placed.ok) draft.commit(ctx);
  else skipStep(ctx, owner, step, placed.error.code);
}

// ---- Work ----

/** The usual wage, or the lowest that the law allows. */
export function proxyWage(ctx: ReadCtx): bigint {
  const usual = ctx.rules.economy.prices.base_hourly_wage;
  const minimum = ctx.state.gov.values?.minimum_hourly_wage ?? 0n;
  return minimum > usual ? minimum : usual;
}

export interface ProxyWork {
  employer: string;
  /** Account, or the hold of a programme, that the wages come from. */
  payer: string;
  work: string;
  /** Step that the work counts for. */
  step: string;
  public_works: boolean;
  hourly_wage: bigint;
}
/** Offers `slots` of work today in short shifts over the day. What would start before the next matching starts after it. */
export function offerShifts(ctx: Ctx, { employer, payer, work, step, public_works, hourly_wage }: ProxyWork, slots: number): void {
  const day = todayOf(ctx);
  const { shift_starts, shift_start_step_minutes: every } = ctx.rules.time.proxy;
  const activity = work === 'bake' ? 'bake' : 'other';
  const { first_minute, last_minute } = shift_starts[activity];
  const late = Math.max(0, nextBatch(ctx) - day * MINUTES_PER_DAY - first_minute);
  const earliest = first_minute + idiv(late + every - 1, every) * every;
  if (earliest > last_minute) return;
  for (const post of splitProxyWork(slots, activity, ctx.rules)) {
    const start_minute = Math.max(post.start_minute, earliest);
    const job = { employer, payer, rule: 'spread' as const, public_works, place: employer, hourly_wage, slots: post.slots, openings: post.openings, start_day: day, days: 1, start_minute };
    openJob(ctx, { job, work, by: 'substitute', origin: { owner: employer, step, day } }, null);
  }
}

const proxyOffers = (ctx: ReadCtx, employer: string, work: string) =>
  Object.values(ctx.state.labor.jobs).filter((o) => o.job.employer === employer && o.work === work && o.by === 'substitute');
const offeredSlots = (ctx: ReadCtx, employer: string, work: string): number =>
  proxyOffers(ctx, employer, work).reduce((sum, o) => sum + (o.job.openings - o.job.filled) * o.job.slots, 0);

/** Slots of today that somebody has taken and that `madeToday` and the crops do not show yet. */
function hiredSlots(ctx: ReadCtx, employer: string, work: Making): number {
  const { contracts, shifts } = ctx.state.labor;
  const day = todayOf(ctx);
  return Object.values(shifts)
    .filter((s) => s.day === day && (s.status === 'planned' || (work === 'farm' && s.status === 'working')))
    .filter((s) => contracts[s.contract_id]?.employer === employer && contracts[s.contract_id]?.work === work)
    .reduce((sum, s) => sum + s.slots, 0);
}

// ---- Making ----

const equipment = (ctx: ReadCtx, owner: string, recipe: Recipe) =>
  Object.values(ctx.state.production.facilities).filter((f) => f.owner === owner && f.kind === (recipe === 'quarry' ? 'quarry' : 'oven'));

/**
 * Units that the substitute still lets come out on the day: stone for the peddler, bread for the town. Of
 * bread it wants one day in the store tonight, no more: what lies there longer is sold old, and is lost
 * before it is eaten. The day's own baking and sales do not move that goal.
 */
export function proxyLeftToMake(ctx: ReadCtx, owner: string, recipe: Recipe, day: number): number {
  const goal = recipe === 'quarry' ? ctx.rules.economy.merchant.export_cap_per_day.material : breadOfDay(ctx);
  const made = equipment(ctx, owner, recipe).reduce((sum, f) => sum + f.cap_per_day - roomOf(f, day), 0);
  const left = Math.max(0, goal - made);
  const acc = ctx.ledger.accountOf(owner);
  if (recipe === 'quarry' || acc === undefined) return left;
  const inOven = Object.values(ctx.state.production.runs).filter((r) => r.owner === owner && r.recipe === recipe).reduce((sum, r) => sum + r.qty, 0);
  const had = stockOf(ctx, acc, 'bread') + inOven + doneOn(ctx, { owner, step: 'sell:bread', day });
  return Math.max(0, Math.min(left, 2 * goal - had));
}

const emptyParcels = (ctx: ReadCtx, owner: string) => Object.values(ctx.state.land.parcels).filter((p) => p.holder === owner && !p.crop);

/** A usual day of care for each crop, and for each empty parcel that can be sown today. */
function farmSlots(ctx: ReadCtx, owner: string, acc: string): number {
  const { tend_slots_per_day: usual, seed_kg_per_parcel: seed } = ctx.rules.economy.production.farm;
  const day = todayOf(ctx);
  let slots = 0;
  for (const { holder, crop } of Object.values(ctx.state.land.parcels)) {
    if (holder === owner && crop) slots += Math.max(0, usual - tendedOn(crop, day));
  }
  if (!canSow(day, ctx.rules.economy)) return slots;
  const empty = emptyParcels(ctx, owner);
  const ready = empty.filter((p) => p.seed_hold !== null).length;
  const wheat = amtToQty(ctx.ledger.available(acc, 'wheat'));
  return slots + usual * (ready + Math.min(empty.length - ready, idiv(wheat, seed)));
}

/** Slots of work that the business can use today and that nobody has done yet. */
function usefulSlots(ctx: ReadCtx, owner: string, acc: string, work: Making): number {
  if (work === 'farm') return farmSlots(ctx, owner, acc);
  const { bake, quarry } = ctx.rules.economy.production;
  const recipe = work === 'bake' ? 'bake_bread' : 'quarry';
  const day = todayOf(ctx);
  const room = equipment(ctx, owner, recipe).reduce((sum, f) => sum + roomOf(f, day), 0);
  const units = Math.min(proxyLeftToMake(ctx, owner, recipe, day), room);
  if (work === 'quarry') return units * quarry.slots;
  return Math.min(units, idiv(amtToQty(bakingWheat(ctx, owner)), bake.wheat_kg)) * bake.slots;
}

/** Looks for the workers who are missing today. An offer by hand that begins today is the plan of the manager, also when it is taken. */
export function proxyMake(ctx: Ctx, employer: string, payer: string, kind: OrgKind): void {
  const work = WORK[kind];
  const day = todayOf(ctx);
  const { jobs, contracts } = ctx.state.labor;
  if (Object.values(jobs).some((o) => o.by === 'hand' && o.job.employer === employer && o.work === work && o.job.start_day === day)) return;
  if (Object.values(contracts).some((c) => c.by === 'hand' && c.employer === employer && c.work === work && c.first_day === day)) return;
  const acc = ctx.ledger.accountOf(employer);
  if (acc === undefined) return;
  const missing = usefulSlots(ctx, employer, acc, work) - hiredSlots(ctx, employer, work) - offeredSlots(ctx, employer, work);
  if (missing <= 0) return;
  const hourly_wage = proxyWage(ctx);
  const org = ctx.state.orgs.orgs[employer];
  const high = org && mayOffer(ctx, org, hourly_wage, medianOf(ctx));
  if (high && !high.ok) skipStep(ctx, employer, STEP[work], high.error.code);
  else offerShifts(ctx, { employer, payer, work, step: STEP[work], public_works: false, hourly_wage }, missing);
}

// ---- Trade ----

/** Wheat for the next days of baking, out of the money that the offered work of today does not need. */
export function proxyBuyWheat(ctx: Ctx, owner: string): void {
  const acc = ctx.ledger.accountOf(owner);
  if (acc === undefined || hasOrderByHand(ctx, owner, 'buy', 'wheat')) return;
  const coming = openOrders(ctx, owner).filter((o) => o.market === 'wheat' && o.side === 'buy').reduce((sum, o) => sum + o.left, 0);
  const want = proxyBakeryWheatBuy(stockOf(ctx, acc, 'wheat') + coming, population(ctx), refPrice(ctx, 'wheat'), ctx.rules);
  if (!want) return;
  const wages = shiftWage(proxyWage(ctx), offeredSlots(ctx, owner, 'bake'), ctx.rules.economy.labor.slots_per_hour).wage;
  const money = (ctx.ledger.available(acc, NAT) - wages) / want.limit;
  placeForToday(ctx, owner, 'buy', 'wheat', want.limit, money < BigInt(want.qty) ? Number(money) : want.qty);
}

/** Sells what the business makes: bread for the town, stone for the peddler, and the wheat that is not needed as seed. */
export function proxySell(ctx: Ctx, owner: string, good: GoodId): void {
  const acc = ctx.ledger.accountOf(owner);
  if (acc === undefined || hasOrderByHand(ctx, owner, 'sell', good)) return;
  const stock = sellable(ctx, acc, good);
  const { economy } = ctx.rules;
  if (good === 'wheat') {
    const seed = emptyParcels(ctx, owner).filter((p) => p.seed_hold === null).length * economy.production.farm.seed_kg_per_parcel;
    placeForToday(ctx, owner, 'sell', good, refPrice(ctx, good), stock - seed);
    return;
  }
  const step = `sell:${good}`;
  const out = openOrders(ctx, owner).filter((o) => o.origin?.step === step).reduce((sum, o) => sum + o.left, 0);
  const used = doneOn(ctx, { owner, step, day: todayOf(ctx) }) + out;
  if (good === 'material') {
    placeForToday(ctx, owner, 'sell', good, economy.prices.floor.material, Math.min(stock, economy.merchant.export_cap_per_day.material - used));
    return;
  }
  const { wheat_kg, slots } = economy.production.bake;
  const cost = refPrice(ctx, 'wheat') * BigInt(wheat_kg) + shiftWage(proxyWage(ctx), slots, economy.labor.slots_per_hour).wage;
  placeForToday(ctx, owner, 'sell', good, proxyBreadAsk(cost, refPrice(ctx, good), ctx.rules), Math.min(stock, breadOfDay(ctx) - used));
}

// ---- A business and its day ----

/** Everything that the substitute wants now for the business. What is there already is not done twice. */
export function runProxy(ctx: Ctx, owner: string): void {
  const org = ctx.state.orgs.orgs[owner];
  if (org?.status !== 'active') return;
  const planned = { make: isPlanned(ctx, owner, MAKING), buy: isPlanned(ctx, owner, ['buy']), sell: isPlanned(ctx, owner, ['sell']) };
  // The plan goes on after a pause: what the substitute still has out makes room for it.
  const back = openOrders(ctx, owner).filter((o) => o.by === 'substitute' && o.side !== undefined && planned[o.side]);
  closeOrders(ctx, back.map((o) => o.id), 'guard');
  if (planned.make) {
    for (const { id } of proxyOffers(ctx, owner, WORK[org.kind]).sort((a, b) => compareId(a.id, b.id))) closeJob(ctx, id, 'withdrawn');
  } else proxyMake(ctx, owner, org.acc, org.kind);
  if (org.kind === 'bakery' && !planned.buy) proxyBuyWheat(ctx, owner);
  if (!planned.sell) proxySell(ctx, owner, PRODUCT[org.kind]);
}

/** Goods have just come out: the substitute sells them from the next auction on. */
export function proxySellNew(ctx: Ctx, owner: string, good: GoodId): void {
  const org = ctx.state.orgs.orgs[owner];
  if (org?.status === 'active' && PRODUCT[org.kind] === good && !isPlanned(ctx, owner, ['sell'])) proxySell(ctx, owner, good);
}
