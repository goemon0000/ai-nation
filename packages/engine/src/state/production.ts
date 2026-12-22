// Equipment, work in progress and construction: every event that changes them
// (slice in kernel/slices/production.ts).
import { toGameTime, type EventEnvelope } from '@ai-nation/core';
import { EXT, qtyToAmt, type LedgerOp } from '@ai-nation/ledger';
import type { CommonData } from '../kernel/apply.ts';
import { thaw } from '../kernel/data.ts';
import { compareKey } from '../kernel/key.ts';
import type { Ctx, ReadCtx, SchedRequest, StateModule } from '../kernel/module.ts';
import type { Origin } from '../kernel/slices/common.ts';
import type { Construction, Facility, FacilityKind, ProductionSlice, Recipe, Run } from '../kernel/slices/production.ts';
import type { ShardState } from '../kernel/state.ts';

const START = 'construct.start';
const END = 'construct.end';
/** Place of `construct.end` in the occurrence table: rank and group. */
const END_RANK = 2;
const END_GROUP = 52;

type FacilityAdded = Omit<Facility, 'today' | 'today_qty' | 'work_acc'>;
interface FacilityMoved { id: string; owner: string }
type RunStarted = Run;
interface RunFinished { shift_id: string; owner: string; facility_id: string; recipe: Recipe; day: number; qty: number; made: number; asset: string; work_acc: number }
type ConstructionStarted = Omit<Construction, 'slots_done' | 'no'>;
interface ConstructionAdvanced { construction_id: string; owner: string; slots: number }
interface ConstructionFinished { construction_id: string; facility: FacilityAdded }
/** `from`: the lots, each with what was free and what was held. */
export interface SpoiledLot { asset: string; free: string; held: { hold: string; amt: string }[] }
interface Spoiled { owner: string; acc: string; reason: 'old' | 'overflow'; lots: SpoiledLot[] }
interface LotsRetired { assets: string[] }

const data = <T>(event: EventEnvelope): T & CommonData => event.data as T & CommonData;

function find<T>(from: Readonly<Record<string, T>>, id: string): T {
  const x = from[id];
  if (x === undefined) throw new Error(`production has no ${id}`);
  return x;
}
function addNew<T>(to: Record<string, T>, id: string, x: T): void {
  if (to[id] !== undefined) throw new Error(`${id} exists already`);
  to[id] = x;
}
function addFacilityTo(own: ProductionSlice, { id, owner, kind, cap_per_day }: FacilityAdded): void {
  addNew(own.facilities, id, { id, owner, kind, cap_per_day, today: 0, today_qty: 0, work_acc: 0 });
}
const plannedNo = (event: EventEnvelope, kind: string, ref: string): number | null =>
  data(event).sched?.add?.find((e) => e.kind === kind && e.ref === ref)?.no ?? null;

export const production: StateModule<'production'> = {
  slice: 'production',
  appliers: {
    'facility.added@1': (own, event) => addFacilityTo(own, data<FacilityAdded>(event)),
    'facility.moved@1': (own, event) => {
      const { id, owner } = data<FacilityMoved>(event);
      find(own.facilities, id).owner = owner;
    },
    'run.started@1': (own, event) => {
      const { shift_id, owner, facility_id, recipe, qty, input_holds, day, origin } = data<RunStarted>(event);
      addNew(own.runs, shift_id, {
        shift_id, owner, facility_id, recipe, qty, input_holds: thaw(input_holds), day, origin: thaw(origin),
      });
      const f = find(own.facilities, facility_id);
      if (f.today !== day) {
        f.today = day;
        f.today_qty = 0;
      }
      f.today_qty += qty;
    },
    'run.finished@1': (own, event) => {
      const d = data<RunFinished>(event);
      find(own.runs, d.shift_id);
      delete own.runs[d.shift_id];
      const f = find(own.facilities, d.facility_id);
      // Work over midnight counts for the day it began.
      if (f.today === d.day) f.today_qty -= d.qty - d.made;
      f.work_acc = d.work_acc;
    },
    'construction.started@1': (own, event) => {
      const { id, owner, kind, hold, slots_needed } = data<ConstructionStarted>(event);
      addNew(own.constructions, id, { id, owner, kind, hold, slots_needed, slots_done: 0, no: plannedNo(event, START, id) });
    },
    'construction.advanced@1': (own, event) => {
      const { construction_id, slots } = data<ConstructionAdvanced>(event);
      const c = find(own.constructions, construction_id);
      c.slots_done += slots;
      c.no = plannedNo(event, END, c.id);
    },
    'construction.finished@1': (own, event) => {
      const { construction_id, facility } = data<ConstructionFinished>(event);
      find(own.constructions, construction_id);
      delete own.constructions[construction_id];
      addFacilityTo(own, facility);
    },
    // The goods are in the ledger; nothing is kept here.
    'goods.spoiled@1': () => {},
    'goods.lots_retired@1': () => {},
  },
  derive: () => null,
  refs: {
    [START]: (state, ref, no) => state.production.constructions[ref]?.no === no && !isBuilt(state.production.constructions[ref]),
    [END]: (state, ref, no) => state.production.constructions[ref]?.no === no && isBuilt(state.production.constructions[ref]),
  },
  invariants: (state) => [...brokenRuns(state), ...brokenConstructions(state)],
};

const isBuilt = (c: Construction): boolean => c.slots_done >= c.slots_needed;

function brokenRuns({ production: own, labor, ledger }: Readonly<ShardState>): string[] {
  const out: string[] = [];
  const running = new Map<string, number>();
  for (const [id, r] of Object.entries(own.runs)) {
    if (r.shift_id !== id) out.push(`production: ${r.shift_id} is stored as ${id}`);
    const s = labor.shifts[id];
    if (s?.status !== 'working' || s.day !== r.day) out.push(`production: nobody works on ${id}`);
    const f = own.facilities[r.facility_id];
    if (f?.owner !== r.owner) out.push(`production: ${id} uses ${r.facility_id}, which ${r.owner} does not have`);
    if (f?.today === r.day) running.set(f.id, (running.get(f.id) ?? 0) + r.qty);
    for (const hold of r.input_holds) {
      const h = ledger.holds[hold];
      if (!h || h.ref !== id || ledger.accounts[h.acc]?.owner !== r.owner) out.push(`production: ${hold} does not hold the inputs of ${id}`);
    }
  }
  for (const [id, f] of Object.entries(own.facilities)) {
    if (f.id !== id) out.push(`production: ${f.id} is stored as ${id}`);
    if (f.today_qty < (running.get(id) ?? 0) || f.today_qty > f.cap_per_day) {
      out.push(`production: ${id} makes ${f.today_qty} on day ${f.today}, at most ${f.cap_per_day}`);
    }
  }
  return out;
}

function brokenConstructions({ production: own, ledger, schedule }: Readonly<ShardState>): string[] {
  const out: string[] = [];
  for (const [id, c] of Object.entries(own.constructions)) {
    if (c.id !== id || own.facilities[id]) out.push(`production: ${c.id} is stored as ${id}, or built already`);
    const h = ledger.holds[c.hold];
    if (!h || h.ref !== id || ledger.accounts[h.acc]?.owner !== c.owner) out.push(`production: ${c.hold} does not hold the material of ${id}`);
    if (c.slots_done > c.slots_needed) out.push(`production: ${id} has ${c.slots_done} of ${c.slots_needed} slots`);
    if (isBuilt(c) && c.no === null) out.push(`production: ${id} is built and does not end`);
    if (c.no !== null) {
      const e = schedule.entries[c.no];
      if (e?.ref !== id || e.kind !== (isBuilt(c) ? END : START)) out.push(`production: ${id} is not planned`);
    }
  }
  return out;
}

const idOf = (id: string) => id as ReturnType<Ctx['peek']>;

/** Those who may look into the store of the owner. */
function insideOf(ctx: ReadCtx, owner: string): string {
  if (ctx.state.gov.town?.id === owner) return `gov:${owner}`;
  return owner.startsWith('org_') ? `org:${owner}` : `self:${owner}`;
}
function accOf(ctx: ReadCtx, owner: string): string {
  const acc = ctx.ledger.accountOf(owner);
  if (acc === undefined) throw new Error(`${owner} has no account`);
  return acc;
}

const RECIPE_OF: Readonly<Partial<Record<FacilityKind, Recipe>>> = { oven: 'bake_bread', quarry: 'quarry' };
function capOf(ctx: ReadCtx, kind: FacilityKind): number {
  const { bake, quarry } = ctx.rules.economy.production;
  return kind === 'oven' ? bake.cap_per_oven_day : kind === 'quarry' ? quarry.cap_per_quarry_day : 0;
}

/** What the equipment can still make on that day. */
export function roomOf(f: Facility, day: number): number {
  return f.cap_per_day - (f.today === day ? f.today_qty : 0);
}

export function addFacility(ctx: Ctx, owner: string, kind: FacilityKind): string {
  const id = ctx.peek('bld');
  ctx.emit({
    type: 'facility.added@1',
    visibility: insideOf(ctx, owner),
    data: { id, owner, kind, cap_per_day: capOf(ctx, kind) } satisfies FacilityAdded,
    alloc: [id],
  });
  return id;
}

/** The equipment gets another owner. Nobody may be working with it. */
export function moveFacility(ctx: Ctx, id: string, owner: string): void {
  ctx.emit({ type: 'facility.moved@1', visibility: insideOf(ctx, owner), data: { id, owner } satisfies FacilityMoved });
}

/** Wheat that was given for bread only goes first, then the other. */
const WHEAT_LOTS = ['wheat:bake', 'wheat'];
/** Wheat the owner can bake with now. */
export function bakingWheat(ctx: ReadCtx, owner: string): bigint {
  const acc = accOf(ctx, owner);
  return WHEAT_LOTS.reduce((sum, asset) => sum + ctx.ledger.available(acc, asset), 0n);
}

/**
 * A shift that has just started begins to make `qty`. The inputs are held until the end. The
 * caller has looked at `roomOf` and `bakingWheat`.
 */
export function startRun(ctx: Ctx, shift: { id: string; day: number }, facility_id: string, qty: number, origin: Origin | null): void {
  const f = find(ctx.state.production.facilities, facility_id);
  const recipe = RECIPE_OF[f.kind];
  if (!recipe) throw new Error(`nothing is made in ${facility_id}`);
  if (qty < 1 || qty > roomOf(f, shift.day)) throw new Error(`${facility_id} cannot make ${qty} on day ${shift.day}`);
  const acc = accOf(ctx, f.owner);
  const ledger: LedgerOp[] = [];
  const holds: string[] = [];
  let need = recipe === 'bake_bread' ? qtyToAmt(qty * ctx.rules.economy.production.bake.wheat_kg) : 0n;
  for (const asset of WHEAT_LOTS) {
    const free = ctx.ledger.available(acc, asset);
    const take = free < need ? free : need;
    if (take <= 0n) continue;
    const id = ctx.peek('hld', holds.length);
    ledger.push({ op: 'hold', id, acc, asset, amt: `${take}`, purpose: 'production', ref: shift.id });
    holds.push(id);
    need -= take;
  }
  if (need > 0n) throw new Error(`${f.owner} has not enough wheat for ${qty}`);
  ctx.emit({
    type: 'run.started@1',
    visibility: insideOf(ctx, f.owner),
    data: { shift_id: shift.id, owner: f.owner, facility_id, recipe, qty, input_holds: holds, day: shift.day, origin } satisfies RunStarted,
    alloc: holds.map(idOf),
    ledger,
  });
}

/**
 * `made` came out (0 to the planned amount): its inputs are used up and the rest is given back.
 * `work_acc`: the work that is left over, less than one unit.
 */
export function finishRun(ctx: Ctx, shift_id: string, made: number, work_acc: number): void {
  const r = find(ctx.state.production.runs, shift_id);
  if (made < 0 || made > r.qty) throw new Error(`${shift_id} cannot make ${made} of ${r.qty}`);
  const ledger: LedgerOp[] = [];
  let used = r.recipe === 'bake_bread' ? qtyToAmt(made * ctx.rules.economy.production.bake.wheat_kg) : 0n;
  for (const hold of r.input_holds) {
    const left = ctx.ledger.holdLeft(hold);
    const take = left < used ? left : used;
    if (take > 0n) ledger.push({ op: 'use', hold, legs: [[EXT.consume, `${take}`]] });
    if (left > take) ledger.push({ op: 'close', hold });
    used -= take;
  }
  const asset = r.recipe === 'bake_bread' ? `bread:${toGameTime(ctx.now).day}` : 'material';
  if (made > 0) {
    const amt = qtyToAmt(made);
    ledger.push({ op: 'post', asset, legs: [[EXT.produce, `-${amt}`], [accOf(ctx, r.owner), `${amt}`]] });
  }
  ctx.emit({
    type: 'run.finished@1',
    visibility: insideOf(ctx, r.owner),
    data: { shift_id, owner: r.owner, facility_id: r.facility_id, recipe: r.recipe, day: r.day, qty: r.qty, made, asset, work_acc } satisfies RunFinished,
    ledger,
  });
}

/** Holds the material. Work can begin at `at`. The building keeps the ID of the construction. */
export function startConstruction(ctx: Ctx, owner: string, kind: 'granary', at: number): string {
  const id = ctx.peek('bld');
  const hold = ctx.peek('hld');
  const { material, slots } = ctx.rules.economy.production.granary;
  ctx.emit({
    type: 'construction.started@1',
    visibility: insideOf(ctx, owner),
    data: { id, owner, kind, hold, slots_needed: slots } satisfies ConstructionStarted,
    alloc: [id, hold],
    ledger: [{ op: 'hold', id: hold, acc: accOf(ctx, owner), asset: 'material', amt: `${qtyToAmt(material)}`, purpose: 'construction', ref: id }],
    sched: { add: [{ at, kind: START, ref: id }] },
  });
  return id;
}

/** Work the construction still takes: 0 before it has started and when it is built. */
export const slotsWanted = (c: Construction): number => (c.no === null ? c.slots_needed - c.slots_done : 0);

/** Counts work (0 slots at the start itself). The last slot plans the end. */
export function advanceConstruction(ctx: Ctx, id: string, slots: number, sched: SchedRequest = {}): void {
  const c = find(ctx.state.production.constructions, id);
  if (slots < 0 || (slots > 0 && slots > slotsWanted(c))) throw new Error(`${id} does not take ${slots} slots`);
  // The end is an occurrence of its own; it can only be planned after the one that is handled now.
  const end = { minute: ctx.now, rank: END_RANK, group: END_GROUP, no: 0 };
  const at = compareKey(ctx.key, end) < 0 ? ctx.now : ctx.now + 1;
  const add = c.slots_done + slots === c.slots_needed ? [{ at, kind: END, ref: id }] : [];
  ctx.emit({
    type: 'construction.advanced@1',
    visibility: insideOf(ctx, c.owner),
    data: { construction_id: id, owner: c.owner, slots } satisfies ConstructionAdvanced,
    sched: { ...sched, add },
  });
}

/** Uses up the material; the building is there. */
export function finishConstruction(ctx: Ctx, id: string, done: number): void {
  const c = find(ctx.state.production.constructions, id);
  ctx.emit({
    type: 'construction.finished@1',
    visibility: insideOf(ctx, c.owner),
    data: { construction_id: id, facility: { id, owner: c.owner, kind: c.kind, cap_per_day: capOf(ctx, c.kind) } } satisfies ConstructionFinished,
    ledger: [{ op: 'use', hold: c.hold, legs: [[EXT.consume, `${ctx.ledger.holdLeft(c.hold)}`]] }],
    sched: { done },
  });
}

/** Goods that are lost: too old, or no room. What is held is taken straight out of its hold (ADR-0014). */
export function spoil(ctx: Ctx, owner: string, reason: Spoiled['reason'], lots: SpoiledLot[]): void {
  const acc = accOf(ctx, owner);
  const ledger = lots.flatMap(({ asset, free, held }): LedgerOp[] => [
    ...(BigInt(free) > 0n ? [{ op: 'post' as const, asset, legs: [[acc, `-${free}`], [EXT.spoil, free]] as [string, string][] }] : []),
    ...held.map(({ hold, amt }): LedgerOp => ({ op: 'use', hold, legs: [[EXT.spoil, amt]] })),
  ]);
  ctx.emit({ type: 'goods.spoiled@1', visibility: insideOf(ctx, owner), data: { owner, acc, reason, lots } satisfies Spoiled, ledger });
}

/** Forgets lots that nobody has any more. What was made and used of them still counts, without the lot. */
export function retireLots(ctx: Ctx, assets: readonly string[]): void {
  if (assets.length === 0) return;
  ctx.emit({
    type: 'goods.lots_retired@1',
    visibility: 'admin',
    data: { assets: [...assets] } satisfies LotsRetired,
    ledger: assets.map((asset): LedgerOp => ({ op: 'retire', asset })),
  });
}
