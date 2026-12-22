// What a shift makes. The name of the work says what is done at the place of the employer (time.md §5.1):
//   bake, quarry   bread and stone, one run on one piece of equipment
//   farm           sowing, then tending
//   construct      the buildings of the employer in progress
// Other names, and work without equipment, land or a building, are paid and make nothing.
import { compareId } from '@ai-nation/core';
import { amtToQty } from '@ai-nation/ledger';
import { idiv, produceDay, type Production } from '@ai-nation/rules';
import type { Ctx, ReadCtx, SchedRequest } from '../../kernel/module.ts';
import type { Contract, Shift } from '../../kernel/slices/labor.ts';
import type { Facility, Recipe } from '../../kernel/slices/production.ts';
import { sow, tend, tendedOn } from '../../state/land.ts';
import { advanceConstruction, bakingWheat, finishRun, roomOf, slotsWanted, startRun } from '../../state/production.ts';
import { recordActual } from '../../state/plans.ts';
import { contractOf, settleShift } from './labor.ts';
import { leftToMake, originOf, planStep, trade } from './plans.ts';
import { proxyLeftToMake, proxySellNew } from './proxy.ts';
import { sellMade } from './town.ts';

/** Skill and strength of everybody until the ones of the persons count (E5): 100%. */
const FULL_BP = 10000;

const slotsPerUnit = (ctx: ReadCtx, recipe: Recipe): number =>
  recipe === 'quarry' ? ctx.rules.economy.production.quarry.slots : ctx.rules.economy.production.bake.slots;

/** `carried` work and `slots` more give this many units, at most `cap`. */
const produce = (ctx: ReadCtx, recipe: Recipe, carried: number, slots: number, cap: number): Production =>
  produceDay(carried, [{ slots, skill_bp: FULL_BP, efficiency_bp: FULL_BP }], slotsPerUnit(ctx, recipe), cap);

const byId = <T extends { id: string }>(all: Readonly<Record<string, T>>): T[] => Object.values(all).sort((a, b) => compareId(a.id, b.id));

/** The first one that can make all of it; else the one that can make most. */
function pickFacility(ctx: ReadCtx, owner: string, kind: Facility['kind'], day: number, qty: number): Facility | undefined {
  const own = byId(ctx.state.production.facilities).filter((f) => f.owner === owner && f.kind === kind);
  const room = (f: Facility): number => Math.min(qty, roomOf(f, day));
  return own.reduce<Facility | undefined>((best, f) => (best && room(best) >= room(f) ? best : f), undefined);
}

/**
 * A shift has just started: it takes the inputs and its part of the limit of the day. With less room
 * or wheat it makes less; with none it makes nothing, and the time is paid all the same. Nor does it
 * make more than the plan of the employer has left for the day.
 */
export function beginWork(ctx: Ctx, s: Shift): void {
  const { employer, work, by } = contractOf(ctx, s.contract_id);
  if (work !== 'bake' && work !== 'quarry') return;
  const recipe = work === 'bake' ? 'bake_bread' : 'quarry';
  // Others may leave part of a unit by the time this shift ends: enough for the most that can come out.
  const most = produce(ctx, recipe, slotsPerUnit(ctx, recipe) * FULL_BP * FULL_BP - 1, s.slots, Number.MAX_SAFE_INTEGER).units;
  const facility = pickFacility(ctx, employer, work === 'bake' ? 'oven' : 'quarry', s.day, most);
  if (!facility) return;
  let qty = Math.min(most, roomOf(facility, s.day));
  if (work === 'bake') {
    const { wheat_kg } = ctx.rules.economy.production.bake;
    qty = Math.min(qty, idiv(amtToQty(bakingWheat(ctx, employer)), wheat_kg));
  }
  const inProxy = by === 'substitute' || ctx.state.plans.seats[employer]?.substitute;
  const planned = leftToMake(ctx, employer, recipe, s.day) ?? (inProxy ? proxyLeftToMake(ctx, employer, recipe, s.day) : null);
  if (planned !== null) qty = Math.min(qty, planned);
  if (qty > 0) startRun(ctx, s, facility.id, qty, originOf(ctx, employer, 'produce', `produce:${recipe}`, s.day, s.origin));
}

/**
 * Seed for each empty parcel in the days for it, or for as many crops as the plan wants. Then a usual
 * day of care for each crop, and more where slots are left. Returns the slots of care.
 */
function farm(ctx: Ctx, holder: string, day: number, worked: number): number {
  const own = byId(ctx.state.land.parcels).filter((p) => p.holder === holder).map((p) => p.id);
  const sowing = planStep(ctx, holder, 'sow');
  let crops = own.filter((id) => ctx.state.land.parcels[id]?.crop).length;
  let sown = 0;
  for (const id of own) {
    if (sowing && crops >= sowing.parcels) break;
    if (!sow(ctx, id, day)) continue;
    crops += 1;
    sown += 1;
  }
  if (sowing) recordActual(ctx, { owner: holder, step: 'sow', day }, sown, 0n);
  const { tend_slots_per_day, tend_slots_max_per_day } = ctx.rules.economy.production.farm;
  let left = worked;
  for (const goal of [tend_slots_per_day, tend_slots_max_per_day]) {
    for (const id of own) {
      const crop = ctx.state.land.parcels[id]?.crop;
      // Work that began before the crop was sown was not for this crop.
      if (!crop || day < crop.sown_day) continue;
      const want = Math.min(left, goal - tendedOn(crop, day));
      if (want > 0) left -= tend(ctx, id, day, want);
    }
  }
  return worked - left;
}

/** Returns the slots that a building could use. */
function construct(ctx: Ctx, owner: string, worked: number): number {
  let left = worked;
  for (const c of byId(ctx.state.production.constructions)) {
    const slots = c.owner === owner ? Math.min(left, slotsWanted(c)) : 0;
    if (slots > 0) advanceConstruction(ctx, c.id, slots);
    left -= slots;
  }
  return worked - left;
}

/** The work of `worked` slots becomes goods, crops and buildings. What the run did not use is free again. */
function finishWork(ctx: Ctx, s: Shift, c: Contract, worked: number): void {
  const run = ctx.state.production.runs[s.id];
  if (run) {
    const carried = ctx.state.production.facilities[run.facility_id]?.work_acc ?? 0;
    const { units, acc } = produce(ctx, run.recipe, carried, worked, run.qty);
    finishRun(ctx, s.id, units, acc);
    recordActual(ctx, run.origin, units, 0n);
    if (units > 0) {
      const good = run.recipe === 'quarry' ? 'material' : 'bread';
      trade(ctx, c.employer, good);
      proxySellNew(ctx, c.employer, good);
      sellMade(ctx, good);
    }
  }
  if (worked === 0) return;
  if (c.work === 'farm') recordActual(ctx, originOf(ctx, c.employer, 'tend', 'tend', s.day, s.origin), farm(ctx, c.employer, s.day, worked), 0n);
  if (c.work === 'construct') recordActual(ctx, s.origin, construct(ctx, c.employer, worked), 0n);
}

/** The end of a shift with all that comes of it, on time (`done`) or early (`cancel`, fewer slots). */
export function finishShift(ctx: Ctx, s: Shift, worked: number, sched: SchedRequest): void {
  const c = contractOf(ctx, s.contract_id);
  settleShift(ctx, s, worked, sched, () => finishWork(ctx, s, c, worked));
}
