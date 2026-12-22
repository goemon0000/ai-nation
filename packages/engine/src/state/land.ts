// Parcels, crops, weather: every event that changes them (slice in kernel/slices/land.ts).
import { calendarOf, DAYS_PER_SEASON, MINUTES_PER_DAY, toGameTime, type EventEnvelope } from '@ai-nation/core';
import { EXT, qtyToAmt, type LedgerOp } from '@ai-nation/ledger';
import { canSow, tendRoom, type Forecast, type YearWeather } from '@ai-nation/rules';
import type { CommonData } from '../kernel/apply.ts';
import { thaw } from '../kernel/data.ts';
import type { Ctx, ReadCtx, StateModule } from '../kernel/module.ts';
import type { Crop, LandSlice, Parcel } from '../kernel/slices/land.ts';

const HARVEST = 'crop.harvest';
const SEED = 'seed';
const WHEAT = 'wheat';

interface WeatherRolled { year: number; weather: YearWeather }
interface Forecasted { year: number; season: string; forecast: Forecast }
interface Leased { parcel_id: string; holder: string | null }
interface Sown { parcel_id: string; day: number; seed_kg: number }
interface Tended { parcel_id: string; day: number; slots: number }
interface Harvested extends Harvest { parcel_id: string; day: number; seed_hold: string | null }

const data = <T>(event: EventEnvelope): T & CommonData => event.data as T & CommonData;

function parcelOf(own: Readonly<LandSlice>, id: string): Parcel {
  const p = own.parcels[id];
  if (!p) throw new Error(`no parcel ${id}`);
  return p;
}

function cropOf(p: Parcel): Crop {
  if (!p.crop) throw new Error(`nothing grows on ${p.id}`);
  return p.crop;
}

/** Tended on `day`, which is the last day with work on the crop, the day before it, or a later one. */
export function tendedOn(crop: Readonly<Crop>, day: number): number {
  if (day < crop.today - 1) throw new Error(`work of day ${day} comes after work of day ${crop.today}`);
  if (day > crop.today) return 0;
  return day === crop.today ? crop.today_slots : crop.day_before_slots;
}

export const land: StateModule<'land'> = {
  slice: 'land',
  appliers: {
    'weather.rolled@1': (own, event) => {
      own.weather = thaw(data<WeatherRolled>(event).weather);
    },
    // Only news: the state holds the weather itself.
    'weather.forecast@1': () => {},
    'land.leased@1': (own, event) => {
      const { parcel_id: id, holder } = data<Leased>(event);
      // What grows goes with the land.
      const crop = own.parcels[id]?.crop ?? null;
      if (crop && holder === null) throw new Error(`${id} has a crop`);
      own.parcels[id] = { id, holder, crop, seed_hold: null };
    },
    'crop.sown@1': (own, event) => {
      const { parcel_id, day, sched } = data<Sown>(event);
      const p = parcelOf(own, parcel_id);
      const planned = sched?.add?.find((e) => e.kind === HARVEST && e.ref === parcel_id);
      if (p.crop || !planned) throw new Error(`${parcel_id} cannot be sown`);
      p.crop = { sown_day: day, tended_slots: 0, today: day, today_slots: 0, day_before_slots: 0, harvest_no: planned.no };
      p.seed_hold = null;
    },
    'crop.tended@1': (own, event) => {
      const { parcel_id, day, slots } = data<Tended>(event);
      const crop = cropOf(parcelOf(own, parcel_id));
      if (day > crop.today) {
        crop.day_before_slots = day === crop.today + 1 ? crop.today_slots : 0;
        crop.today = day;
        crop.today_slots = 0;
      }
      if (day === crop.today) crop.today_slots += slots;
      else crop.day_before_slots += slots;
      crop.tended_slots += slots;
    },
    'crop.harvested@1': (own, event) => {
      const { parcel_id, day, seed_hold } = data<Harvested>(event);
      const p = parcelOf(own, parcel_id);
      cropOf(p);
      p.crop = null;
      p.seed_hold = seed_hold;
      own.last_harvest_day = day;
    },
  },
  derive: () => null,
  refs: {
    [HARVEST]: (state, ref, no) => state.land.parcels[ref]?.crop?.harvest_no === no,
  },
  invariants: (state) => {
    const out: string[] = [];
    const { holds, accounts } = state.ledger;
    const { parcels } = state.land;
    for (const [id, p] of Object.entries(parcels)) {
      if (p.id !== id) out.push(`land: ${p.id} is stored as ${id}`);
      if (p.holder !== null && !Object.values(accounts).some((a) => a.owner === p.holder)) out.push(`land: ${p.holder} has ${id}, but no account`);
      if (p.crop) {
        const { harvest_no, tended_slots, today_slots, day_before_slots } = p.crop;
        const plan = state.schedule.entries[harvest_no];
        if (plan?.kind !== HARVEST || plan.ref !== id) out.push(`land: the harvest of ${id} is not planned`);
        if (p.holder === null) out.push(`land: the crop on ${id} belongs to nobody`);
        if (p.seed_hold !== null) out.push(`land: ${id} is sown and still has seed`);
        if (today_slots + day_before_slots > tended_slots) out.push(`land: ${id} was tended for ${tended_slots} slots in all, but more on two days`);
      }
      if (p.seed_hold !== null) {
        const h = holds[p.seed_hold];
        if (h?.purpose !== SEED || h.ref !== id || h.asset !== WHEAT) out.push(`land: ${p.seed_hold} is not the seed for ${id}`);
        else if (accounts[h.acc]?.owner !== p.holder) out.push(`land: the seed for ${id} is not from ${p.holder}`);
      }
    }
    for (const [id, h] of Object.entries(holds)) {
      if (h.purpose === SEED && parcels[h.ref ?? '']?.seed_hold !== id) out.push(`land: ${id} is seed for no parcel`);
    }
    return out;
  },
};

/** Who may see what happens on the land of `holder`. */
function seenBy(holder: string): string {
  const prefix = holder.slice(0, holder.indexOf('_'));
  if (prefix === 'per') return `self:${holder}`;
  if (prefix === 'org' || prefix === 'gov') return `${prefix}:${holder}`;
  throw new Error(`${holder} cannot have land`);
}

function holderOf(p: Parcel): string {
  if (p.holder === null) throw new Error(`nobody rents ${p.id}`);
  return p.holder;
}

function accountOf(ctx: ReadCtx, owner: string): string {
  const acc = ctx.ledger.accountOf(owner);
  if (acc === undefined) throw new Error(`${owner} has no account`);
  return acc;
}

/** Secret: the public gets forecasts, and the harvests. */
export function rollWeather(ctx: Ctx, weather: YearWeather): void {
  const { year } = calendarOf(toGameTime(ctx.now).day);
  ctx.emit({ type: 'weather.rolled@1', visibility: 'admin', data: { year, weather } satisfies WeatherRolled });
}

export function announceForecast(ctx: Ctx, forecast: Forecast): void {
  const { year, season } = calendarOf(toGameTime(ctx.now).day);
  ctx.emit({ type: 'weather.forecast@1', visibility: 'public', data: { year, season, forecast } satisfies Forecasted });
}

/**
 * `holder` rents the parcel from now on; null = it goes back to the town. Without a parcel: a new
 * one. A crop goes with the land; seed kept by the last holder is theirs again. Returns the parcel.
 */
export function leaseParcel(ctx: Ctx, parcel: string | null, holder: string | null): string {
  const p = parcel === null ? null : parcelOf(ctx.state.land, parcel);
  if (p && p.holder === holder) return p.id;
  if (holder !== null) {
    seenBy(holder);
    accountOf(ctx, holder);
  }
  const parcel_id = p?.id ?? ctx.peek('par');
  ctx.emit({
    type: 'land.leased@1',
    visibility: 'public',
    data: { parcel_id, holder } satisfies Leased,
    alloc: p ? [] : [parcel_id],
    ledger: p?.seed_hold ? [{ op: 'close', hold: p.seed_hold }] : [],
  });
  return parcel_id;
}

/**
 * Sow with the seed kept for the parcel, or else with free wheat of the holder. `day` = the day the
 * work began. False, and nothing changes: not the time for it, sown already, no holder or no seed.
 */
export function sow(ctx: Ctx, parcel_id: string, day: number): boolean {
  const p = parcelOf(ctx.state.land, parcel_id);
  const { economy, time } = ctx.rules;
  if (p.holder === null || p.crop || !canSow(day, economy)) return false;
  const seed_kg = economy.production.farm.seed_kg_per_parcel;
  const amt = qtyToAmt(seed_kg);
  let ledger: LedgerOp;
  if (p.seed_hold !== null) {
    ledger = { op: 'use', hold: p.seed_hold, legs: [[EXT.consume, `${amt}`]] };
  } else {
    // Only this lot: wheat for baking must not be sown (economy §4.1).
    const acc = accountOf(ctx, p.holder);
    if (ctx.ledger.available(acc, WHEAT) < amt) return false;
    ledger = { op: 'post', asset: WHEAT, legs: [[acc, `-${amt}`], [EXT.consume, `${amt}`]] };
  }
  const last_day = day - calendarOf(day).day_of_season + DAYS_PER_SEASON;
  ctx.emit({
    type: 'crop.sown@1',
    visibility: seenBy(p.holder),
    data: { parcel_id, day, seed_kg } satisfies Sown,
    ledger: [ledger],
    sched: { add: [{ at: last_day * MINUTES_PER_DAY + time.season_end.harvest_minute, kind: HARVEST, ref: parcel_id }] },
  });
  return true;
}

/** Work on the crop. `day` = the day the work began. Returns the slots that help; the rest is in vain. */
export function tend(ctx: Ctx, parcel_id: string, day: number, slots: number): number {
  const p = parcelOf(ctx.state.land, parcel_id);
  if (!p.crop) return 0;
  const room = tendRoom(tendedOn(p.crop, day), p.crop.tended_slots, ctx.rules.economy);
  const useful = slots < room ? slots : room;
  if (useful <= 0) return 0;
  ctx.emit({
    type: 'crop.tended@1',
    visibility: seenBy(holderOf(p)),
    data: { parcel_id, day, slots: useful } satisfies Tended,
  });
  return useful;
}

export interface Harvest {
  coef_bp: number;
  tended_slots: number;
  /** What the parcel gave, and how much of it found no room in the stores. */
  kg: number;
  lost_kg: number;
  /** Held as seed for the next crop; 0 = none. */
  seed_kg: number;
}

/** `done`: the number of the planned harvest. */
export function harvest(ctx: Ctx, parcel_id: string, h: Harvest, done: number): void {
  const holder = holderOf(parcelOf(ctx.state.land, parcel_id));
  const acc = accountOf(ctx, holder);
  const stored = qtyToAmt(h.kg - h.lost_kg);
  const seed_hold = h.seed_kg > 0 ? ctx.peek('hld') : null;
  const ledger: LedgerOp[] = [];
  if (stored > 0n) ledger.push({ op: 'post', asset: WHEAT, legs: [[EXT.produce, `-${stored}`], [acc, `${stored}`]] });
  if (seed_hold) {
    ledger.push({ op: 'hold', id: seed_hold, acc, asset: WHEAT, amt: `${qtyToAmt(h.seed_kg)}`, purpose: SEED, ref: parcel_id });
  }
  ctx.emit({
    type: 'crop.harvested@1',
    visibility: seenBy(holder),
    data: { parcel_id, day: toGameTime(ctx.now).day, ...h, seed_hold } satisfies Harvested,
    alloc: seed_hold ? [seed_hold] : [],
    ledger,
    sched: { done },
  });
}
