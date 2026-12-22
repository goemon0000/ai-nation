// Relief: bread kept for people, and what they gave away (slice in kernel/slices/relief.ts).
import { compareId, toGameTime, type EventEnvelope } from '@ai-nation/core';
import { EXT, NAT, qtyToAmt, type LedgerOp } from '@ai-nation/ledger';
import type { ReliefShortReason } from '@ai-nation/rules';
import type { CommonData } from '../kernel/apply.ts';
import type { Ctx, ReadCtx, StateModule } from '../kernel/module.ts';
import type { RationSource, ReliefDay, ReliefSlice } from '../kernel/slices/relief.ts';
import { insertSorted } from '../kernel/sorted.ts';

const RATION = 'ration';
/** Today and the 90 days before it (`relief.addback_days`): what the assessment looks back on. */
const MAX_TRANSFER_DAYS = 91;
/** `relief.reserve_window_days`: how far back the reserve of the town looks. */
const RECENT_DAYS = 7;

interface Assessed { day: number; eligible: string[] }
interface Allocated {
  person_id: string;
  day: number;
  source: RationSource;
  hold_id: string;
  /** False: the person has paid for it (the emergency sale). */
  relief: boolean;
  /** What went out of the town for it. */
  price: string;
  /** What the person owes the town for it, out of the next payout. */
  advance: string;
}
interface AdvanceRepaid { person_id: string; value: string }
interface Shortfall { person_id: string; day: number; reasons: ReliefShortReason[] }
interface Consumed { person_id: string; day: number }
interface Returned { day: number; persons: string[] }
interface DayClosed { day: number; next_day: number; eligible: number; short: number; imported: number }
interface BuyerUnfilled { person_id: string; day: number }
interface BreadSold { day: number; persons: string[] }
interface TransferRecorded { person_id: string; day: number; value: string }
interface TransfersDropped { before: number }

const data = <T>(event: EventEnvelope): T & CommonData => event.data as T & CommonData;

function dayOf(own: Readonly<ReliefSlice>, day: number): ReliefDay {
  if (own.today?.day !== day) throw new Error(`relief of day ${day} is not open`);
  return own.today;
}

function addEligible(today: ReliefDay, person: string): void {
  if (!today.eligible.includes(person)) insertSorted(today.eligible, person, compareId);
}

export const relief: StateModule<'relief'> = {
  slice: 'relief',
  appliers: {
    'relief.assessed@1': (own, event) => {
      const { day, eligible } = data<Assessed>(event);
      if (own.today) throw new Error(`relief of day ${own.today.day} is still open`);
      own.today = { day, eligible: [...eligible], kept: {}, short: {}, unfilled: [], sold: [] };
      own.rations = { day, imported: 0, got: {} };
    },
    'relief.allocated@1': (own, event) => {
      const { person_id, day, source, hold_id, relief: free, advance } = data<Allocated>(event);
      const today = dayOf(own, day);
      today.kept[person_id] = { source, hold: hold_id };
      delete today.short[person_id];
      if (free) addEligible(today, person_id);
      own.rations.got[person_id] = source;
      if (source === 'emergency_import') own.rations.imported += 1;
      if (advance !== '0') own.advances[person_id] = (own.advances[person_id] ?? 0n) + BigInt(advance);
    },
    'relief.advance_repaid@1': (own, event) => {
      const { person_id, value } = data<AdvanceRepaid>(event);
      const left = (own.advances[person_id] ?? 0n) - BigInt(value);
      if (left < 0n) throw new Error(`${person_id} gives back more than the town advanced`);
      if (left === 0n) delete own.advances[person_id];
      else own.advances[person_id] = left;
    },
    'relief.shortfall@1': (own, event) => {
      const { person_id, day, reasons } = data<Shortfall>(event);
      const today = dayOf(own, day);
      today.short[person_id] = [...reasons];
      addEligible(today, person_id);
    },
    'relief.consumed@1': (own, event) => {
      const { person_id, day } = data<Consumed>(event);
      delete dayOf(own, day).kept[person_id];
    },
    'relief.returned@1': (own, event) => {
      const { day, persons } = data<Returned>(event);
      const { kept } = dayOf(own, day);
      for (const id of persons) delete kept[id];
    },
    'relief.day_closed@1': (own, event) => {
      const { day, next_day } = data<DayClosed>(event);
      const closed = dayOf(own, day);
      own.yesterday = closed;
      own.today = null;
      own.recent = [...own.recent, closed.eligible.length].slice(-RECENT_DAYS);
      own.rations = { day: next_day, imported: 0, got: {} };
    },
    'relief.buyer_unfilled@1': (own, event) => {
      const { person_id, day } = data<BuyerUnfilled>(event);
      insertSorted(dayOf(own, day).unfilled, person_id, compareId);
    },
    'relief.bread_sold@1': (own, event) => {
      const { day, persons } = data<BreadSold>(event);
      const today = dayOf(own, day);
      for (const id of persons) insertSorted(today.sold, id, compareId);
      today.unfilled = today.unfilled.filter((id) => !persons.includes(id));
    },
    'relief.transfer_recorded@1': (own, event) => {
      const { person_id, day, value } = data<TransferRecorded>(event);
      const days = (own.transfers[person_id] ??= {});
      days[day] = (days[day] ?? 0n) + BigInt(value);
    },
    'relief.transfers_dropped@1': (own, event) => {
      const { before } = data<TransfersDropped>(event);
      for (const [id, days] of Object.entries(own.transfers)) {
        for (const day of Object.keys(days)) if (Number(day) < before) delete days[day];
        if (Object.keys(days).length === 0) delete own.transfers[id];
      }
    },
  },
  derive: () => null,
  invariants: (state) => {
    const out: string[] = [];
    const { today, yesterday, recent, rations, transfers, advances } = state.relief;
    const { holds, accounts } = state.ledger;
    const persons = state.people.persons;
    const now = toGameTime(state.progress.now).day;

    const imported = Object.values(rations.got).filter((s) => s === 'emergency_import').length;
    if (rations.imported !== imported) out.push(`relief: ${rations.imported} imported, but ${imported} people got them`);
    if (today && today.day !== rations.day) out.push(`relief: rations of day ${rations.day} on day ${today.day}`);
    if (!today && Object.keys(rations.got).length > 0) out.push('relief: rations without an open day');

    for (const [id, { source, hold }] of Object.entries(today?.kept ?? {})) {
      const h = holds[hold];
      if (h?.purpose !== RATION || h.ref !== id || !h.asset.startsWith('bread:')) out.push(`relief: ${hold} is not bread for ${id}`);
      else {
        const owner = accounts[h.acc]?.owner;
        if (owner !== id && owner !== state.gov.town?.id) out.push(`relief: ${hold} belongs to ${owner}`);
      }
      if (rations.got[id] !== source) out.push(`relief: ${id} has bread kept, but did not get it`);
    }
    for (const [id, h] of Object.entries(holds)) {
      if (h.purpose === RATION && today?.kept[h.ref ?? '']?.hold !== id) out.push(`relief: ${id} is bread for nobody`);
    }
    if (Object.keys(yesterday?.kept ?? {}).length > 0) out.push('relief: bread of yesterday is still kept');

    for (const d of [today, yesterday]) {
      if (!d) continue;
      for (const list of ['eligible', 'unfilled', 'sold'] as const) {
        const ids = d[list];
        if (ids.some((id, i) => !persons[id] || (i > 0 && compareId(ids[i - 1] as string, id) >= 0))) {
          out.push(`relief: bad list ${list} of day ${d.day}`);
        }
      }
      for (const id of d.unfilled) {
        if (d.sold.includes(id) || d.eligible.includes(id)) out.push(`relief: ${id} counts twice, or sold bread`);
      }
      for (const [id, reasons] of Object.entries(d.short)) {
        if (!d.eligible.includes(id) || reasons.length === 0) out.push(`relief: ${id} went short without need or reason`);
        if (d === today && rations.got[id]) out.push(`relief: ${id} went short with bread`);
      }
    }
    if (recent.length > RECENT_DAYS || (yesterday && recent.at(-1) !== yesterday.eligible.length)) {
      out.push('relief: bad count of the last days');
    }
    for (const [id, days] of Object.entries(transfers)) {
      const list = Object.entries(days);
      if (!persons[id]) out.push(`relief: transfers of ${id}`);
      if (list.length === 0 || list.length > MAX_TRANSFER_DAYS) out.push(`relief: ${id} has transfers on ${list.length} days`);
      if (list.some(([day, value]) => Number(day) > now || value <= 0n)) out.push(`relief: ${id} has a bad transfer`);
    }
    for (const [id, value] of Object.entries(advances)) {
      if (!persons[id] || value <= 0n) out.push(`relief: ${id} owes the town ${value}`);
    }
    return out;
  },
};

const today = (ctx: ReadCtx): number => toGameTime(ctx.now).day;
const self = (person: string): string => `self:${person}`;

/** Start the day with the people in need. Also without any: the emergency sale needs an open day. */
export function openReliefDay(ctx: Ctx, eligible: readonly string[]): void {
  ctx.emit({
    type: 'relief.assessed@1',
    visibility: 'admin',
    data: { day: today(ctx), eligible: [...eligible].sort(compareId) } satisfies Assessed,
  });
}

/** Who pays for bread from outside the town, and who sells it. */
export interface Purchase {
  /** Account of the peddler, who fetches the bread for this sale. */
  seller: string;
  /**
   * `town`: relief. The town pays and keeps the bread for the person.
   * `person`: the emergency sale. The person pays and has the bread, but only to eat it.
   */
  payer: 'town' | 'person';
  /** Money set aside for it (the reserve of the town, the order of the person). Used before free money. */
  hold?: string;
}

/** Moves the price to the seller; null when the money is not there. */
function payFor(ctx: ReadCtx, acc: string, price: bigint, buy: Purchase): LedgerOp[] | null {
  const ops: LedgerOp[] = [];
  let rest = price;
  if (buy.hold !== undefined) {
    const hold = ctx.ledger.findHold(buy.hold);
    if (hold?.acc !== acc || hold.asset !== NAT) throw new Error(`${buy.hold} is not money of ${acc}`);
    const part = hold.left < rest ? hold.left : rest;
    if (part > 0n) ops.push({ op: 'use', hold: buy.hold, legs: [[buy.seller, `${part}`]] });
    rest -= part;
  }
  if (rest > ctx.ledger.available(acc, NAT)) return null;
  if (rest > 0n) ops.push({ op: 'post', asset: NAT, legs: [[acc, `-${rest}`], [buy.seller, `${rest}`]] });
  return ops;
}

/**
 * Keep the bread of today for a person. The only place that looks at "one piece per person and day"
 * and at what is left of the emergency imports. False, and nothing changes: the person has had
 * bread today, or stock, imports or money do not suffice. `advance`: what the person gives back
 * later, out of a payout.
 */
export function grantRation(ctx: Ctx, person_id: string, source: RationSource, buy?: Purchase, advance = 0n): boolean {
  const { economy } = ctx.rules;
  const { rations } = ctx.state.relief;
  const day = today(ctx);
  dayOf(ctx.state.relief, day);
  const person = ctx.state.people.persons[person_id];
  if (!person) throw new Error(`no person ${person_id}`);
  if (rations.got[person_id]) return false;

  const qty = economy.relief.bread_per_person_day;
  const amt = qtyToAmt(qty);
  const bySelf = source === 'emergency_import' && buy?.payer === 'person';
  const acc = bySelf ? person.acc : ctx.state.gov.town?.acc;
  if (acc === undefined) return false; // no town, no relief
  let asset: string;
  let price = 0n;
  const ledger: LedgerOp[] = [];
  if (source === 'town_stock') {
    const lot = ctx.ledger.lots(acc, 'bread').find((l) => l.available >= amt);
    if (!lot) return false;
    asset = lot.asset;
  } else {
    if (!buy) throw new Error('an emergency import has a seller');
    if ((rations.imported + 1) * qty > economy.relief.emergency_import_cap_per_day) return false;
    price = economy.prices.cap.bread * amt;
    const paid = payFor(ctx, acc, price, buy);
    if (!paid) return false;
    asset = `bread:${day}`;
    ledger.push(...paid, { op: 'post', asset, legs: [[EXT.produce, `-${amt}`], [acc, `${amt}`]] });
  }
  const hold_id = ctx.peek('hld');
  ledger.push({ op: 'hold', id: hold_id, acc, asset, amt: `${amt}`, purpose: RATION, ref: person_id });
  ctx.emit({
    type: 'relief.allocated@1',
    visibility: self(person_id),
    data: { person_id, day, source, hold_id, relief: !bySelf, price: `${price}`, advance: `${advance}` } satisfies Allocated,
    alloc: [hold_id],
    ledger,
  });
  return true;
}

/** Somebody in need for whom there is nothing. */
export function recordShortfall(ctx: Ctx, person_id: string, reasons: readonly ReliefShortReason[]): void {
  ctx.emit({
    type: 'relief.shortfall@1',
    visibility: self(person_id),
    data: { person_id, day: today(ctx), reasons: [...reasons] } satisfies Shortfall,
  });
}

/**
 * The bread kept for the person is eaten; false when there is none. `ate` marks the meal, before
 * this: it belongs to `people`.
 */
export function useRation(ctx: Ctx, person_id: string): boolean {
  const kept = ctx.state.relief.today?.kept[person_id];
  if (!kept) return false;
  ctx.emit({
    type: 'relief.consumed@1',
    visibility: self(person_id),
    data: { person_id, day: today(ctx) } satisfies Consumed,
    ledger: [{ op: 'use', hold: kept.hold, legs: [[EXT.consume, `${ctx.ledger.holdLeft(kept.hold)}`]] }],
  });
  return true;
}

/** Bread that nobody ate is free again: for the town, or for the person who has paid for it. */
export function returnRations(ctx: Ctx): void {
  const open = ctx.state.relief.today;
  const kept = Object.entries(open?.kept ?? {}).sort(([a], [b]) => compareId(a, b));
  if (!open || kept.length === 0) return;
  ctx.emit({
    type: 'relief.returned@1',
    visibility: 'admin',
    data: { day: open.day, persons: kept.map(([id]) => id) } satisfies Returned,
    ledger: kept.map(([, k]) => ({ op: 'close', hold: k.hold })),
  });
}

/** The open day becomes yesterday, after `returnRations`. The public learns numbers, not names. */
export function closeReliefDay(ctx: Ctx): void {
  const { today: open, rations } = ctx.state.relief;
  if (!open) return;
  if (Object.keys(open.kept).length > 0) throw new Error(`bread of day ${open.day} is still kept`);
  ctx.emit({
    type: 'relief.day_closed@1',
    visibility: 'public',
    data: {
      day: open.day,
      next_day: today(ctx),
      eligible: open.eligible.length,
      short: Object.keys(open.short).length,
      imported: rations.imported,
    } satisfies DayClosed,
  });
}

/**
 * A person who had no bread because the town had none to sell: more wheat goes to the bakeries
 * tomorrow. Nobody counts twice, and nobody who is in need already or parted with bread today.
 */
export function recordUnfilled(ctx: Ctx, person_id: string): void {
  const open = ctx.state.relief.today;
  if (!open || open.unfilled.includes(person_id) || open.sold.includes(person_id) || open.eligible.includes(person_id)) return;
  ctx.emit({
    type: 'relief.buyer_unfilled@1',
    visibility: 'admin',
    data: { person_id, day: open.day } satisfies BuyerUnfilled,
  });
}

/** People who sold bread of their own or gave it away. They do not count as unfilled today. */
export function recordBreadSold(ctx: Ctx, persons: readonly string[]): void {
  const open = ctx.state.relief.today;
  const fresh = [...new Set(persons)].filter((id) => open && !open.sold.includes(id)).sort(compareId);
  if (!open || fresh.length === 0) return;
  ctx.emit({
    type: 'relief.bread_sold@1',
    visibility: 'admin',
    data: { day: open.day, persons: fresh } satisfies BreadSold,
  });
}

/** People in need in the last days, each day counted anew. */
export function reliefCount(ctx: ReadCtx): number {
  const days = ctx.rules.economy.relief.reserve_window_days;
  if (days > RECENT_DAYS) throw new Error(`the last ${days} days are not kept`);
  return ctx.state.relief.recent.slice(-days).reduce((sum, n) => sum + n, 0);
}

/** What a person gave away today, in the value that the assessment adds back (`addbackOf`). */
export function recordTransfer(ctx: Ctx, person_id: string, value: bigint): void {
  if (value < 0n) throw new Error(`${person_id} gave away ${value}`);
  if (value === 0n) return;
  ctx.emit({
    type: 'relief.transfer_recorded@1',
    visibility: self(person_id),
    data: { person_id, day: today(ctx), value: `${value}` } satisfies TransferRecorded,
  });
}

/**
 * A payout of `most` goes to the person: first the town gets back what it advanced, from the account
 * that pays. Returns how much of the payout that took.
 */
export function repayAdvance(ctx: Ctx, person_id: string, from: string, most: bigint): bigint {
  const owed = ctx.state.relief.advances[person_id] ?? 0n;
  const value = owed < most ? owed : most;
  const town = ctx.state.gov.town?.acc;
  if (value <= 0n || town === undefined) return 0n;
  ctx.emit({
    type: 'relief.advance_repaid@1',
    visibility: self(person_id),
    data: { person_id, value: `${value}` } satisfies AdvanceRepaid,
    ledger: [{ op: 'post', asset: NAT, legs: [[from, `-${value}`], [town, `${value}`]] }],
  });
  return value;
}

/** Forget the transfers that no assessment looks at any more. */
export function dropTransfers(ctx: Ctx): void {
  const before = today(ctx) - ctx.rules.economy.relief.addback_days;
  const old = Object.values(ctx.state.relief.transfers).some((days) => Object.keys(days).some((day) => Number(day) < before));
  if (old) ctx.emit({ type: 'relief.transfers_dropped@1', visibility: 'admin', data: { before } satisfies TransfersDropped });
}
