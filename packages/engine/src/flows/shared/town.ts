// What the town does by itself every day, with nobody in office (economy §4.1 and §10, organizations.md §10,
// time.md §5.3): bread for relief, the programmes in force, and the businesses that have come back to it.
import { compareId, MINUTES_PER_DAY, tiebreakKey } from '@ai-nation/core';
import { amtToQty, NAT } from '@ai-nation/ledger';
import { canSow, idiv, proxyBakeryWheatBuy, proxyBreadAsk, reliefBreadBuy, shiftWage, splitEarly, splitProxyWork, subFloor0, tendRoom } from '@ai-nation/rules';
import type { Ctx, ReadCtx } from '../../kernel/module.ts';
import type { Programme, ProgrammeBody, Town } from '../../kernel/slices/gov.ts';
import type { OrderMarket } from '../../kernel/slices/market.ts';
import type { FacilityKind } from '../../kernel/slices/production.ts';
import { noteShortfall, paySubsidy } from '../../state/gov.ts';
import { fundsOf, openJob } from '../../state/labor.ts';
import { MarketDraft, refPrice, sellable } from '../../state/market.ts';
import { skipStep } from '../../state/plans.ts';
import { bakingWheat, slotsWanted } from '../../state/production.ts';
import { usualWage } from './authority.ts';
import { contractOf } from './labor.ts';
import { openOrders, stockOf, todayOf } from './plans.ts';
import { importLeft, RELIEF_BREAD, townFunds } from './relief.ts';
import { stores } from './stores.ts';

/** Work of the default works while the town builds nothing. It is paid and makes nothing. */
export const CARE_WORK = 'land_care';

const wageOf = (ctx: ReadCtx, hourly: bigint, slots: number): bigint => shiftWage(hourly, slots, ctx.rules.economy.labor.slots_per_hour).wage;
/** Units that the money pays at the price, at most `most`. */
const affordable = (money: bigint, price: bigint, most: number): number => (money < price * BigInt(most) ? Number(money / price) : most);

/** An order until the end of the day. Out of a budget the money is held there and not in the account. */
function order(ctx: Ctx, town: Readonly<Town>, side: 'buy' | 'sell', good: OrderMarket, limit: bigint, qty: number, step = `${side}:${good}`, parent?: string): void {
  if (qty <= 0) return;
  const day = todayOf(ctx);
  const draft = new MarketDraft(ctx);
  const placed = draft.place({
    owner: town.id,
    acc: town.acc,
    market: good,
    side,
    limit,
    qty,
    expires_at: (day + 1) * MINUTES_PER_DAY,
    accept_no: ctx.state.progress.input_no,
    by: 'substitute',
    origin: { owner: town.id, step, day },
    ...(parent !== undefined && { parent }),
  });
  if (placed.ok) draft.commit(ctx);
  else skipStep(ctx, town.id, step, placed.error.code);
}
const buyingWheat = (ctx: ReadCtx, town: Readonly<Town>): number =>
  openOrders(ctx, town.id).reduce((sum, o) => sum + (o.market === 'wheat' && o.side === 'buy' ? o.left : 0), 0);

interface Work {
  payer: string;
  public_works: boolean;
  work: string;
  step: string;
  hourly_wage: bigint;
  slots: number;
  /** For all of it together. */
  money: bigint;
}
/** Jobs for one day in the shape of the substitute plan. */
function offer(ctx: Ctx, town: Readonly<Town>, w: Work): void {
  const day = todayOf(ctx);
  let { money } = w;
  for (const post of splitProxyWork(Math.max(0, w.slots), w.work === 'bake' ? 'bake' : 'other', ctx.rules)) {
    const wage = wageOf(ctx, w.hourly_wage, post.slots);
    const openings = affordable(money, wage, post.openings);
    if (openings === 0) continue;
    money -= wage * BigInt(openings);
    const { payer, public_works, hourly_wage } = w;
    const job = { ...post, openings, employer: town.id, payer, rule: 'spread' as const, public_works, place: town.id, hourly_wage, start_day: day, days: 1 };
    openJob(ctx, { job, work: w.work, by: 'substitute', origin: { owner: town.id, step: w.step, day } }, null);
  }
}

/** Work of today that the budget has jobs open for, or people hired for. `unpaid` = slots with no money held yet. */
function pending(ctx: ReadCtx, hold: string): { slots: number; unpaid: number } {
  const day = todayOf(ctx);
  let slots = 0;
  // An open job has not begun: its first day is today or later.
  for (const { job: j } of Object.values(ctx.state.labor.jobs)) {
    if (j.payer === hold && j.start_day === day) slots += (j.openings - j.filled) * j.slots;
  }
  let unpaid = slots;
  for (const s of Object.values(ctx.state.labor.shifts)) {
    if (s.day !== day || contractOf(ctx, s.contract_id).payer !== hold) continue;
    slots += s.slots;
    if (s.wage_hold === null) unpaid += s.slots;
  }
  return { slots, unpaid };
}

// ---- Relief ----

/** The bread that went to people in need yesterday; as much is to be there today. */
const reliefBread = (ctx: ReadCtx) => reliefBreadBuy(ctx.state.relief.yesterday?.eligible.length ?? 0, refPrice(ctx, 'bread'), ctx.rules.economy);

function buyRelief(ctx: Ctx, town: Readonly<Town>): void {
  const want = reliefBread(ctx);
  // A town that bakes keeps its own bread for that.
  if (!want || runs(ctx, town, 'oven')) return;
  // The money for the emergency imports of today stays free: somebody may still come to need one.
  const imports = ctx.rules.economy.prices.cap.bread * BigInt(importLeft(ctx));
  const money = subFloor0(ctx.ledger.available(town.acc, NAT), imports);
  order(ctx, town, 'buy', 'bread', want.limit, affordable(money, want.limit, want.qty), RELIEF_BREAD);
}

/** People who got nothing the day before: for everybody to talk about, without their names. */
function reportShortfall(ctx: Ctx): void {
  const { yesterday } = ctx.state.relief;
  if (!yesterday) return;
  const short = Object.values(yesterday.short);
  if (short.length > 0) noteShortfall(ctx, yesterday.day, short.length, [...new Set(short.flat())].sort());
}

// ---- Programmes ----

type Kind<K extends ProgrammeBody['kind']> = Extract<ProgrammeBody, { kind: K }>;

/** The hungriest first when the budget is not enough for all; nobody gets a part. */
function subsidise(ctx: Ctx, p: Readonly<Programme>, hold: string, { min_hunger, max_cash, per_person_day }: Kind<'food_subsidy'>): void {
  const lot = (id: string): string => tiebreakKey(ctx.state.world.seed, `gov.subsidy:${ctx.now}`, 'food_subsidy', id, 0);
  const { persons } = ctx.state.people;
  const entitled = ctx.derived.people.ids
    .flatMap((id) => persons[id] ?? [])
    .filter((x) => x.hunger >= min_hunger && (max_cash === null || ctx.ledger.balance(x.acc, NAT) < max_cash))
    .map((x) => ({ x, key: lot(x.id) }))
    .sort((a, b) => b.x.hunger - a.x.hunger || (a.key < b.key ? -1 : 1));
  for (const { x } of entitled.slice(0, affordable(fundsOf(ctx, hold), per_person_day, entitled.length))) paySubsidy(ctx, p.id, hold, x, per_person_day);
}

function buyReserve(ctx: Ctx, town: Readonly<Town>, hold: string, { kg_per_day, max_price }: Kind<'reserve_purchase'>): void {
  const { stock, capacity } = stores(ctx, town.id);
  const room = Math.min(kg_per_day, capacity - stock - buyingWheat(ctx, town));
  if (room > 0) order(ctx, town, 'buy', 'wheat', max_price, affordable(fundsOf(ctx, hold), max_price, room), undefined, hold);
}

/** One day of a budget that is spread evenly over its days. Returns the slots of building it asks for. */
function publicWorks(ctx: Ctx, town: Readonly<Town>, p: Readonly<Programme>, hold: string, body: Kind<'public_works'>, to_build: number): number {
  const share = splitEarly(Number(ctx.ledger.findHold(hold)?.amt ?? 0n), p.until_day - p.from_day + 1)[todayOf(ctx) - p.from_day] ?? 0;
  const left = fundsOf(ctx, hold);
  const minimum = ctx.state.gov.values?.minimum_hourly_wage ?? 0n;
  const hourly_wage = body.hourly_wage > minimum ? body.hourly_wage : minimum;
  const paidBy = (money: bigint): number => Number((money * BigInt(ctx.rules.economy.labor.slots_per_hour)) / hourly_wage);
  const there = pending(ctx, hold);
  const free = Math.max(0, Math.min(paidBy(BigInt(share)) - there.slots, paidBy(left) - there.unpaid));
  const builds = body.work === 'construct' && to_build > 0;
  const slots = builds ? Math.min(free, to_build) : free;
  const work = body.work === 'construct' && !builds ? CARE_WORK : body.work;
  offer(ctx, town, { payer: hold, public_works: true, work, step: builds ? 'construct' : 'offer_job', hourly_wage, slots, money: left });
  return builds ? slots : 0;
}

function runProgrammes(ctx: Ctx, town: Readonly<Town>): void {
  const day = todayOf(ctx);
  let to_build = Object.values(ctx.state.production.constructions).reduce((sum, c) => sum + (c.owner === town.id ? slotsWanted(c) : 0), 0);
  const all = Object.values(ctx.state.gov.programmes).sort((a, b) => compareId(a.id, b.id));
  for (const p of all) {
    const { body, hold } = p;
    if (hold === null || day < p.from_day || day > p.until_day) continue;
    if (body.kind === 'food_subsidy') subsidise(ctx, p, hold, body);
    if (body.kind === 'reserve_purchase') buyReserve(ctx, town, hold, body);
    if (body.kind === 'public_works') to_build -= publicWorks(ctx, town, p, hold, body, to_build);
  }
}

// ---- Businesses that have come back to the town ----

/** The town goes on with a trade that nobody else in it has the equipment or the land for. */
function runs(ctx: ReadCtx, town: Readonly<Town>, kind: FacilityKind | 'land'): boolean {
  const owners =
    kind === 'land'
      ? Object.values(ctx.state.land.parcels).flatMap((p) => p.holder ?? [])
      : Object.values(ctx.state.production.facilities).flatMap((f) => (f.kind === kind ? f.owner : []));
  return owners.length > 0 && owners.every((o) => o === town.id);
}

/** Slots to make `goal` units today, less what is still in store. The town has all the equipment there is (`runs`). */
function slotsFor(ctx: ReadCtx, town: Readonly<Town>, good: 'bread' | 'material', goal: number): number {
  const { bake, quarry } = ctx.rules.economy.production;
  const kind = good === 'bread' ? 'oven' : 'quarry';
  const cap = Object.values(ctx.state.production.facilities).reduce((sum, f) => sum + (f.kind === kind ? f.cap_per_day : 0), 0);
  const units = Math.min(cap, goal - stockOf(ctx, town.acc, good));
  if (good === 'material') return units * quarry.slots;
  return Math.min(units, idiv(amtToQty(bakingWheat(ctx, town.id)), bake.wheat_kg)) * bake.slots;
}

/** A usual day of care for every crop, and for every parcel that can be sown today and has its seed. */
function slotsOnLand(ctx: ReadCtx, town: Readonly<Town>): number {
  const { economy } = ctx.rules;
  const { seed_kg_per_parcel, tend_slots_per_day } = economy.production.farm;
  const day = todayOf(ctx);
  let seed = amtToQty(ctx.ledger.available(town.acc, 'wheat'));
  let slots = 0;
  for (const { holder, crop, seed_hold } of Object.values(ctx.state.land.parcels)) {
    if (holder !== town.id) continue;
    if (crop) {
      slots += Math.min(tend_slots_per_day, tendRoom(0, crop.tended_slots, economy));
    } else if (canSow(day, economy) && (seed_hold !== null || seed >= seed_kg_per_parcel)) {
      if (seed_hold === null) seed -= seed_kg_per_parcel;
      slots += tend_slots_per_day;
    }
  }
  return slots;
}

function sellBread(ctx: Ctx, town: Readonly<Town>): void {
  const { slots, wheat_kg } = ctx.rules.economy.production.bake;
  const cost = refPrice(ctx, 'wheat') * BigInt(wheat_kg) + wageOf(ctx, usualWage(ctx), slots);
  order(ctx, town, 'sell', 'bread', proxyBreadAsk(cost, refPrice(ctx, 'bread'), ctx.rules), sellable(ctx, town.acc, 'bread') - (reliefBread(ctx)?.qty ?? 0));
}
const sellMaterial = (ctx: Ctx, town: Readonly<Town>): void =>
  order(ctx, town, 'sell', 'material', ctx.rules.economy.prices.floor.material, sellable(ctx, town.acc, 'material'));

function feedOven(ctx: Ctx, town: Readonly<Town>): void {
  const held = stockOf(ctx, town.acc, 'wheat') + buyingWheat(ctx, town);
  const want = proxyBakeryWheatBuy(held, ctx.derived.people.ids.length, refPrice(ctx, 'wheat'), ctx.rules);
  if (!want) return;
  const { stock, capacity } = stores(ctx, town.id);
  const room = Math.min(want.qty, capacity - stock - buyingWheat(ctx, town));
  if (room > 0) order(ctx, town, 'buy', 'wheat', want.limit, affordable(townFunds(ctx, town).other, want.limit, room));
}

/** The substitute plans of the businesses, out of the account of the town. The reserve for relief is not touched. */
function runBusinesses(ctx: Ctx, town: Readonly<Town>): void {
  const { economy } = ctx.rules;
  const hourly_wage = usualWage(ctx);
  const hire = (work: string, step: string, slots: number): void => {
    // Nothing is held for open places: what they may cost is counted here.
    const promised = Object.values(ctx.state.labor.jobs)
      .filter(({ job: j }) => j.payer === town.acc)
      .reduce((sum, { job: j }) => sum + wageOf(ctx, j.hourly_wage, j.slots) * BigInt(j.openings - j.filled), 0n);
    const { other } = townFunds(ctx, town);
    if (other > promised) offer(ctx, town, { payer: town.acc, public_works: false, work, step, hourly_wage, slots, money: other - promised });
  };
  if (runs(ctx, town, 'oven')) {
    sellBread(ctx, town);
    feedOven(ctx, town);
    hire('bake', 'produce:bake_bread', slotsFor(ctx, town, 'bread', ctx.derived.people.ids.length * economy.living.bread_per_day));
  }
  if (runs(ctx, town, 'land')) hire('farm', 'tend', slotsOnLand(ctx, town));
  if (runs(ctx, town, 'quarry')) {
    sellMaterial(ctx, town);
    hire('quarry', 'produce:quarry', slotsFor(ctx, town, 'material', economy.merchant.export_cap_per_day.material));
  }
}

// ---- When ----

/** Once a day. The town has no plan of its own that could do any of this: it acts by votes and by its offices. */
export function townDay(ctx: Ctx): void {
  const { town } = ctx.state.gov;
  if (!town) return;
  reportShortfall(ctx);
  buyRelief(ctx, town);
  runProgrammes(ctx, town);
  runBusinesses(ctx, town);
}

/** What was just made goes to the next auction, if it is the town that makes it. */
export function sellMade(ctx: Ctx, good: 'bread' | 'material'): void {
  const { town } = ctx.state.gov;
  if (!town) return;
  if (good === 'bread' && runs(ctx, town, 'oven')) sellBread(ctx, town);
  if (good === 'material' && runs(ctx, town, 'quarry')) sellMaterial(ctx, town);
}
