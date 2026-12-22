// Counts what a town lives through, one row for each day (docs/spec/time.md §10 #4 and #12).
// It reads the log and the state of the moment, and changes nothing. A day ends with the rollover:
// what happens at 0:00 belongs to the day before, except the wheat that the new day cannot pay for.
import { DAYS_PER_SEASON, toGameTime, type EventEnvelope } from '@ai-nation/core';
import { goodOf, NAT } from '@ai-nation/ledger';
import type { EngineRules, ShardState } from '@ai-nation/engine';
import type { ShardHost } from '@ai-nation/host';
import { proxyBakeryWheatBuy } from '@ai-nation/rules';
import { freeMoney, freeStock, GOODS, moneyOf, perGood, stockOf, type Good, type PerGood } from './books.ts';

const none = (): PerGood => perGood(() => 0);

/** Money is in units of the ledger, as a number: a town has far less than 2^53. */
export interface DayRow {
  readonly day: number;
  alive: number;
  ate: number;
  missed: number;
  died: number;
  /** The highest hunger of anybody at the end of the day. */
  hunger: number;
  /** People that relief had to leave without bread. */
  short: number;
  imported: number;
  /** What the town paid for the bread of emergency imports. */
  import_cost: number;
  wages: number;
  /** Earned today and not paid. */
  unpaid_new: number;
  /** Not paid at the end of the day, of all days. */
  unpaid_left: number;
  worked: number;
  /** Openings with nobody in them when the work began. */
  unfilled: number;
  /** Those of them that the employer had no money for. */
  unfunded: number;
  /** Of `unfunded`: farm and bakery. */
  unfunded_food: number;
  /** Shifts that were agreed and fell for want of money. */
  dropped_no_funds: number;
  /** kg the substitute of the bakery wanted for this day and could not pay for. */
  wheat_unaffordable: number;
  harvest_kg: number;
  /** Quantity sold on the market, and how much of it the travelling merchant bought or sold. */
  volume: PerGood;
  merchant: PerGood;
  spoiled_bread: number;
  town_money: number;
  town_free_money: number;
  town_wheat: number;
  town_bread: number;
  /** Bread of the town that is held for the people on relief. */
  town_bread_held: number;
  town_bread_ordered: number;
  town_bread_bought: number;
  town_bread_spoiled: number;
  /** kg of everybody but the town and the merchant. */
  private_wheat: number;
  private_bread: number;
  business_money: Record<string, number>;
}

export interface PersonRow {
  readonly id: string;
  missed: number;
  longest: number;
  died: number | null;
  days_worked: number;
  /** Units ordered by them or for them, and units of these orders that were filled. */
  ordered: number;
  filled: number;
  /** Money and goods at the reference prices, without shares. */
  assets_start: number;
  assets: number;
}

interface Offer {
  readonly employer: string;
  readonly payer: string;
  readonly wage: number;
  open: number;
}

export const merchantOf = (state: ShardState): string => state.market.merchant?.id ?? '';
const alive = (state: ShardState) => Object.values(state.people.persons).filter((p) => !p.died);
const sum = (list: Iterable<number>): number => [...list].reduce((a, b) => a + b, 0);
/** The payload of an event. The engine has checked it when it was made. */
const read = <T>(e: EventEnvelope): T => e.data as T;

export function assetsOf(state: ShardState, rules: EngineRules, acc: string): number {
  const price = (good: Good): bigint => BigInt(state.market.goods[good]?.ref.price ?? rules.economy.prices.base[good]);
  return Number(GOODS.reduce((total, good) => total + BigInt(stockOf(state, acc, good)) * price(good), moneyOf(state, acc)));
}

export class Diary {
  readonly days: DayRow[] = [];
  readonly people = new Map<string, PersonRow>();
  private readonly rules: EngineRules;
  private seen = 0;
  private today: DayRow | null = null;
  private readonly workers = new Set<string>();
  private readonly offers = new Map<string, Offer>();
  private readonly orders = new Map<string, string>();
  private readonly run = new Map<string, number>();

  constructor(rules: EngineRules) {
    this.rules = rules;
  }

  /** To be called after every step of the clock, from the beginning of the world (`watch` of Play). */
  observe(shard: ShardHost): void {
    const events = shard.history(this.seen);
    this.seen = events.at(-1)?.seq ?? this.seen;
    const { state, now } = shard;
    const { day } = toGameTime(now);
    if (!this.today) {
      for (const p of alive(state)) this.person(p.id).assets_start = assetsOf(state, this.rules, p.acc);
      this.today = this.newRow(day);
    }
    for (const e of events) this.count(this.today, e, state);
    if (day === this.today.day) return;
    if (day !== this.today.day + 1) throw new Error(`the diary was not kept between day ${this.today.day} and day ${day}`);
    this.close(this.today, state);
    this.today = this.newRow(day);
    this.today.wheat_unaffordable = this.wheatNotAffordable(state, events.filter((e) => e.game_time === now));
  }

  private person(id: string): PersonRow {
    let row = this.people.get(id);
    if (!row) {
      row = { id, missed: 0, longest: 0, died: null, days_worked: 0, ordered: 0, filled: 0, assets_start: 0, assets: 0 };
      this.people.set(id, row);
    }
    return row;
  }

  private newRow(day: number): DayRow {
    return {
      day, alive: 0, ate: 0, missed: 0, died: 0, hunger: 0, short: 0, imported: 0, import_cost: 0, wages: 0, unpaid_new: 0,
      unpaid_left: 0, worked: 0, unfilled: 0, unfunded: 0, unfunded_food: 0, dropped_no_funds: 0, wheat_unaffordable: 0,
      harvest_kg: 0, volume: none(), merchant: none(), spoiled_bread: 0, town_money: 0, town_free_money: 0, town_wheat: 0,
      town_bread: 0, town_bread_held: 0, town_bread_ordered: 0, town_bread_bought: 0, town_bread_spoiled: 0, private_wheat: 0,
      private_bread: 0, business_money: {},
    };
  }

  private count(row: DayRow, e: EventEnvelope, state: ShardState): void {
    switch (e.type) {
      case 'person.ate@1':
        row.ate++;
        this.run.delete(read<{ person_id: string }>(e).person_id);
        return;
      case 'person.meal_missed@1': {
        const { person_id } = read<{ person_id: string }>(e);
        const run = (this.run.get(person_id) ?? 0) + 1;
        this.run.set(person_id, run);
        const p = this.person(person_id);
        p.missed++;
        p.longest = Math.max(p.longest, run);
        row.missed++;
        return;
      }
      case 'person.died@1': {
        const { person_id, day } = read<{ person_id: string; day: number }>(e);
        this.person(person_id).died = day;
        row.died++;
        return;
      }
      case 'relief.shortfall@1':
        row.short++;
        return;
      case 'relief.allocated@1': {
        const { source, price } = read<{ source: string; price: string | null }>(e);
        if (source !== 'emergency_import') return;
        row.imported++;
        row.import_cost += Number(price ?? 0);
        return;
      }
      case 'wage.paid@1': {
        const { person, gross, unpaid } = read<{ person: string; gross: string; unpaid: string }>(e);
        row.wages += Number(gross) - Number(unpaid);
        row.unpaid_new += Number(unpaid);
        this.workers.add(person);
        return;
      }
      case 'job.opened@1': {
        const { id, job } = read<{ id: string; job: { employer: string; payer: string; hourly_wage: string; slots: number; openings: number } }>(e);
        const wage = Math.ceil((Number(job.hourly_wage) * job.slots) / this.rules.economy.labor.slots_per_hour);
        this.offers.set(id, { employer: job.employer, payer: job.payer, wage, open: job.openings });
        return;
      }
      case 'contract.made@1': {
        const offer = this.offers.get(read<{ contract: { job_id: string } }>(e).contract.job_id);
        if (offer) offer.open--;
        return;
      }
      case 'job.closed@1': {
        const { job_id, reason } = read<{ job_id: string; reason: string }>(e);
        const offer = this.offers.get(job_id);
        this.offers.delete(job_id);
        if (!offer || reason !== 'started') return;
        row.unfilled += offer.open;
        if (this.fundsOf(state, offer.payer) >= BigInt(offer.wage)) return;
        row.unfunded += offer.open;
        if (this.makesFood(state, offer.employer)) row.unfunded_food += offer.open;
        return;
      }
      case 'shift.dropped@1': {
        const { reason, employer } = read<{ reason: string; employer: string }>(e);
        if (reason !== 'no_funds') return;
        row.dropped_no_funds++;
        if (this.makesFood(state, employer)) row.unfunded_food++;
        return;
      }
      case 'crop.harvested@1':
        for (const op of read<{ ledger?: { op: string; asset?: string; legs: [string, string][] }[] }>(e).ledger ?? []) {
          if (op.op === 'post' && op.asset === 'wheat') row.harvest_kg += sum(op.legs.map(([, amt]) => Math.max(0, Number(amt))));
        }
        return;
      case 'market.order_placed@1': {
        const { order } = read<{ order: { id: string; owner: string; market: string; side: string; left: number } }>(e);
        if (order.owner.startsWith('per_')) {
          this.orders.set(order.id, order.owner);
          this.person(order.owner).ordered += order.left;
        }
        if (order.owner.startsWith('gov_') && order.side === 'buy' && order.market.startsWith('bread')) row.town_bread_ordered += order.left;
        return;
      }
      case 'market.settled@1': {
        const { good, fills } = read<{ good: Good; fills: { order_id: string; owner: string; side: string; qty: number }[] }>(e);
        for (const { order_id, owner, side, qty } of fills) {
          if (side === 'buy') row.volume[good] += qty;
          if (owner === merchantOf(state)) row.merchant[good] += qty;
          if (owner.startsWith('gov_') && side === 'buy' && good === 'bread') row.town_bread_bought += qty;
          const who = this.orders.get(order_id);
          if (who) this.person(who).filled += qty;
        }
        return;
      }
      case 'goods.spoiled@1': {
        const { owner, lots } = read<{ owner: string; lots: { asset: string; free: string; held: { amt: string }[] }[] }>(e);
        const bread = sum(lots.filter((l) => goodOf(l.asset) === 'bread').map((l) => Number(l.free) + sum(l.held.map((h) => Number(h.amt)))));
        row.spoiled_bread += bread;
        if (owner.startsWith('gov_')) row.town_bread_spoiled += bread;
        return;
      }
    }
  }

  /** Free money of an account, or what is left of a programme. */
  private fundsOf(state: ShardState, payer: string): bigint {
    const hold = state.ledger.holds[payer];
    if (hold) return hold.left;
    return state.ledger.accounts[payer] ? freeMoney(state, payer) : 0n;
  }

  private makesFood(state: ShardState, employer: string): boolean {
    const kind = state.orgs.orgs[employer]?.kind;
    return kind === 'farm' || kind === 'bakery';
  }

  private close(row: DayRow, state: ShardState): void {
    const living = alive(state);
    const { town } = state.gov;
    row.alive = living.length;
    row.hunger = Math.max(0, ...living.map((p) => p.hunger));
    row.unpaid_left = sum(Object.values(state.labor.unpaid).map((u) => Number(u.amount)));
    row.worked = this.workers.size;
    for (const id of this.workers) this.person(id).days_worked++;
    this.workers.clear();
    if (town) {
      row.town_money = Number(moneyOf(state, town.acc));
      row.town_free_money = Number(freeMoney(state, town.acc));
      row.town_wheat = stockOf(state, town.acc, 'wheat');
      row.town_bread = stockOf(state, town.acc, 'bread');
      row.town_bread_held = row.town_bread - freeStock(state, town.acc, 'bread');
    }
    const others = [...living.map((p) => p.acc), ...Object.values(state.orgs.orgs).map((o) => o.acc)];
    row.private_wheat = sum(others.map((acc) => stockOf(state, acc, 'wheat')));
    row.private_bread = sum(others.map((acc) => stockOf(state, acc, 'bread')));
    for (const o of Object.values(state.orgs.orgs)) row.business_money[o.kind] = Number(moneyOf(state, o.acc));
    for (const p of living) this.person(p.id).assets = assetsOf(state, this.rules, p.acc);
    this.days.push(row);
  }

  /** What the substitute asked for at 0:00 against what it needed. Wheat that came in the same minute was not there yet. */
  private wheatNotAffordable(state: ShardState, atRollover: readonly EventEnvelope[]): number {
    const bakery = Object.values(state.orgs.orgs).find((o) => o.kind === 'bakery' && o.status === 'active');
    if (!bakery || state.plans.seats[bakery.id]?.current) return 0;
    let placed = 0;
    let came = 0;
    for (const e of atRollover) {
      if (e.type === 'market.order_placed@1') {
        const { order } = read<{ order: { owner: string; market: string; side: string; left: number } }>(e);
        if (order.owner === bakery.id && order.market === 'wheat' && order.side === 'buy') placed += order.left;
      } else if (e.type === 'market.settled@1') {
        const { good, fills } = read<{ good: Good; fills: { owner: string; side: string; qty: number }[] }>(e);
        if (good === 'wheat') came += sum(fills.filter((f) => f.owner === bakery.id && f.side === 'buy').map((f) => f.qty));
      }
    }
    const ref = state.market.goods.wheat?.ref.price;
    const want = proxyBakeryWheatBuy(stockOf(state, bakery.acc, 'wheat') - came, alive(state).length, BigInt(ref ?? this.rules.economy.prices.base.wheat), this.rules);
    return Math.max(0, (want?.qty ?? 0) - placed);
  }
}

/** kg that everybody but the town needs for the next season: bread for all, and seed for the parcels in use. */
export function springNeed(rules: EngineRules, people: number, parcels: number): number {
  const { living, production } = rules.economy;
  return people * living.bread_per_day * production.bake.wheat_kg * DAYS_PER_SEASON + parcels * production.farm.seed_kg_per_parcel;
}
