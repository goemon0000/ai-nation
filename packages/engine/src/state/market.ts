// Orders, prices and the peddler: every event that changes them (slice in kernel/slices/market.ts).
import { applyBp, compareId, compareStr, MINUTES_PER_DAY, mulQty, toGameTime, type EntityId, type EventEnvelope } from '@ai-nation/core';
import { amtToQty, compareAsset, EXT, goodOf, NAT, qtyToAmt, startTrial, type LedgerOp, type LedgerTrial, type LedgerView } from '@ai-nation/ledger';
import { referencePrice, type GoodId, type Side } from '@ai-nation/rules';
import type { CommonData } from '../kernel/apply.ts';
import { accept, refuse, type Checked, type Ctx, type NewEvent, type ReadCtx, type StateModule } from '../kernel/module.ts';
import { scopeOf, type By, type Origin } from '../kernel/slices/common.ts';
import {
  emptyMarketIndex,
  ORDER_MARKETS,
  tradesOf,
  type MarketIndex,
  type MarketSlice,
  type Order,
  type OrderChange,
  type OrderMarket,
} from '../kernel/slices/market.ts';
import { insertSorted, removeSorted } from '../kernel/sorted.ts';
import type { ShardState } from '../kernel/state.ts';

const HOUR = 60;
const ORDER = 'order';
const ORDER_CHANGE = 'order_change';
/** Wheat bought from the stocks of the town: only for baking, never for sale. */
const WHEAT_TO_BAKE = 'wheat:bake';

type Written<T> = { [K in keyof T]: T[K] extends bigint ? string : T[K] };

interface OrderPlaced { order: Written<Order> }
interface ChangeRequested {
  order_id: string;
  owner: string;
  market: OrderMarket;
  to: { limit: string; qty: number } | null;
  extra_hold: string | null;
  accept_no: number;
  by: By;
}
interface ChangeApplied {
  order_id: string;
  owner: string;
  market: OrderMarket;
  /** Null = cancelled. `hold` = the one that takes the place of all others of a buyer. */
  to: { limit: string; left: number; hold: string | null } | null;
  accept_no: number;
}
interface OrderRef { id: string; market: OrderMarket }
interface OrdersClosed { owner: string; reason: CloseReason; orders: OrderRef[] }
interface OrdersShrunk { owner: string; asset: string; orders: (OrderRef & { qty: number; left: number })[] }
interface OrderUsed extends OrderRef { owner: string; for: 'meal' | 'emergency'; qty: number; left: number }
interface Settled {
  market: AuctionName;
  good: OrderMarket;
  minute: number;
  price: string;
  fills: { order_id: string; owner: string; side: Side; qty: number }[];
  /** Seller -> sales tax. Missing = there was none. */
  tax?: Record<string, string>;
}
interface Filled {
  owner: string;
  market: AuctionName;
  minute: number;
  side: Side;
  price: string;
  fills: { order_id: string; qty: number; left: number }[];
  /** Sales tax paid out of it. Missing = none. */
  tax?: string;
}
interface Cleared {
  market: AuctionName;
  minute: number;
  /** Null = nothing was sold. */
  price: string | null;
  volume: number;
  /** Quantity that wanted to trade at the price. */
  demand: number;
  supply: number;
  /** Left over in the orders that took part. */
  unfilled: { buy: number; sell: number };
  /** Null for the auctions of the town: their fixed price says nothing about the market. */
  prices: { last: string; ref: { price: string; volume: number; carried: boolean }; window_from: number } | null;
  /** What the town still has to sell today; null when the auction is not about that. */
  release_left: number | null;
  /** Buyers were left without bread, and nobody in the town had any more for sale. */
  short: boolean;
}
interface DayOfGood { volume: number; amount: string; high: string | null; low: string | null; wanted: number }
interface DayClosed { day: number; goods: Partial<Record<GoodId, DayOfGood>> }
interface PeddlerOpened { id: string; acc: string }
interface PeddlerRefilled { minute: number }
interface ReleaseSet { day: number; left_kg: number }

const data = <T>(event: EventEnvelope): T & CommonData => event.data as T & CommonData;

const handsKey = (owner: string, market: OrderMarket): string => `${owner}:${market}`;
const marketOfHands = (key: string): string => key.slice(key.indexOf(':') + 1);
export const holdsOf = (o: Readonly<Order>): string[] => [o.hold, ...o.more_holds];

function orderOf(own: Readonly<MarketSlice>, id: string): Order {
  const o = own.orders[id];
  if (!o) throw new Error(`no order ${id}`);
  return o;
}

function countHand(own: MarketSlice, by: By, owner: string, market: OrderMarket): void {
  if (by !== 'hand') return;
  const key = handsKey(owner, market);
  own.hands[key] = (own.hands[key] ?? 0) + 1;
}

function dropOrder(own: MarketSlice, id: string): void {
  orderOf(own, id);
  delete own.orders[id];
  delete own.changes[id];
}

/** What is left of the order, and which of its holds are still there. Nothing left = it is gone. */
function keep(own: MarketSlice, id: string, left: number, all: Readonly<ShardState>): void {
  const o = orderOf(own, id);
  if (left === 0) return dropOrder(own, id);
  const [first, ...more] = holdsOf(o).filter((h) => all.ledger.holds[h]);
  if (first === undefined) throw new Error(`${id} has nothing on hold any more`);
  o.left = left;
  o.hold = first;
  o.more_holds = more;
}

function unindex(index: MarketIndex, owner: string, market: OrderMarket, id: string): void {
  const own = index.by_owner[owner];
  const book = index.book[market];
  if (!own || !book) throw new Error(`${id} is not in the index`);
  removeSorted(own, id, compareId);
  removeSorted(book, id, compareId);
  if (own.length === 0) delete index.by_owner[owner];
  if (book.length === 0) delete index.book[market];
}
function addToIndex(index: MarketIndex, owner: string, market: OrderMarket, id: string): void {
  insertSorted((index.by_owner[owner] ??= []), id, compareId);
  insertSorted((index.book[market] ??= []), id, compareId);
}

export const market: StateModule<'market'> = {
  slice: 'market',
  appliers: {
    'market.order_placed@1': (own, event) => {
      const { order: w } = data<OrderPlaced>(event);
      if (own.orders[w.id]) throw new Error(`${w.id} exists already`);
      own.orders[w.id] = {
        ...w,
        limit: BigInt(w.limit),
        more_holds: [...w.more_holds],
        origin: w.origin && { ...w.origin },
      };
      countHand(own, w.by, w.owner, w.market);
    },
    'market.change_requested@1': (own, event) => {
      const d = data<ChangeRequested>(event);
      orderOf(own, d.order_id);
      own.changes[d.order_id] = {
        order_id: d.order_id,
        to: d.to && { limit: BigInt(d.to.limit), qty: d.to.qty },
        extra_hold: d.extra_hold,
        accept_no: d.accept_no,
        by: d.by,
      };
      countHand(own, d.by, d.owner, d.market);
    },
    'market.change_applied@1': (own, event, all) => {
      const d = data<ChangeApplied>(event);
      if (!d.to) return dropOrder(own, d.order_id);
      const o = orderOf(own, d.order_id);
      o.limit = BigInt(d.to.limit);
      o.accept_no = d.accept_no;
      if (d.to.hold) o.hold = d.to.hold;
      delete own.changes[d.order_id];
      keep(own, d.order_id, d.to.left, all);
    },
    'market.orders_closed@1': (own, event) => {
      for (const o of data<OrdersClosed>(event).orders) dropOrder(own, o.id);
    },
    'market.orders_shrunk@1': (own, event, all) => {
      for (const o of data<OrdersShrunk>(event).orders) keep(own, o.id, o.left, all);
    },
    'market.order_used@1': (own, event, all) => {
      const o = data<OrderUsed>(event);
      keep(own, o.id, o.left, all);
    },
    'market.settled@1': (own, event, all) => {
      const d = data<Settled>(event);
      for (const f of d.fills) {
        keep(own, f.order_id, orderOf(own, f.order_id).left - f.qty, all);
        if (f.owner !== own.merchant?.id) continue;
        const today = (own.peddler[d.good] ??= { sold: 0, bought: 0 });
        if (f.side === 'sell') today.sold += f.qty;
        else today.bought += f.qty;
      }
    },
    // For the owner to read; `market.settled` has done the work.
    'market.filled@1': () => {},
    'market.cleared@1': (own, event) => {
      const d = data<Cleared>(event);
      if (d.release_left !== null && own.release) own.release.left_kg = d.release_left;
      if (d.market === 'wheat_release' || d.market === 'wheat_buyback' || !d.prices) return;
      for (const key of Object.keys(own.hands)) if (marketOfHands(key) === d.market) delete own.hands[key];
      const { last, ref, window_from } = d.prices;
      const before = own.goods[d.market];
      const window = (before?.window ?? []).filter((w) => w.minute > window_from);
      const today = before?.today ?? { volume: 0, amount: 0n, high: null, low: null, wanted: 0 };
      if (d.price !== null) {
        const price = BigInt(d.price);
        window.push({ minute: d.minute, price, qty: d.volume });
        today.volume += d.volume;
        today.amount += mulQty(price, d.volume);
        if (today.high === null || price > today.high) today.high = price;
        if (today.low === null || price < today.low) today.low = price;
      }
      today.wanted = d.unfilled.buy;
      own.goods[d.market] = {
        last_price: BigInt(last),
        ref: { price: BigInt(ref.price), volume: ref.volume, carried: ref.carried },
        window,
        today,
      };
      if (d.market === 'bread') own.bread_short_at = d.short ? d.minute : null;
    },
    'market.day_closed@1': (own) => {
      for (const g of Object.values(own.goods)) g.today = { volume: 0, amount: 0n, high: null, low: null, wanted: 0 };
      own.peddler = {};
    },
    'market.peddler_opened@1': (own, event) => {
      const { id, acc } = data<PeddlerOpened>(event);
      if (own.merchant) throw new Error('there is a peddler already');
      own.merchant = { id, acc };
    },
    // Only the ledger: goods come in from outside the town, and go out.
    'market.peddler_refilled@1': () => {},
    'market.release_set@1': (own, event) => {
      const { day, left_kg } = data<ReleaseSet>(event);
      own.release = { day, left_kg };
    },
  },
  derive: (state) => {
    const index = emptyMarketIndex();
    for (const o of Object.values(state.market.orders)) addToIndex(index, o.owner, o.market, o.id);
    return index;
  },
  index: {
    'market.order_placed@1': (index, event) => {
      const { order: o } = data<OrderPlaced>(event);
      addToIndex(index, o.owner, o.market, o.id);
    },
    'market.change_applied@1': (index, event) => {
      const d = data<ChangeApplied>(event);
      if (!d.to) unindex(index, d.owner, d.market, d.order_id);
    },
    'market.orders_closed@1': (index, event) => {
      const d = data<OrdersClosed>(event);
      for (const o of d.orders) unindex(index, d.owner, o.market, o.id);
    },
    'market.orders_shrunk@1': (index, event) => {
      const d = data<OrdersShrunk>(event);
      for (const o of d.orders) if (o.left === 0) unindex(index, d.owner, o.market, o.id);
    },
    'market.order_used@1': (index, event) => {
      const o = data<OrderUsed>(event);
      if (o.left === 0) unindex(index, o.owner, o.market, o.id);
    },
    'market.settled@1': (index, event, state) => {
      const d = data<Settled>(event);
      for (const f of d.fills) if (!state.market.orders[f.order_id]) unindex(index, f.owner, d.good, f.order_id);
    },
  },
  invariants: (state) => {
    const own = state.market;
    const holds = state.ledger.holds;
    const out: string[] = [];
    const bad = (text: string): void => void out.push(`market: ${text}`);
    const used = new Set<string>();
    /** The hold exists, belongs to the order and nobody else counts on it. Returns what is left of it. */
    const held = (o: Order, id: string, purpose: string, asset: (a: string) => boolean): bigint => {
      const h = holds[id];
      if (!h) {
        bad(`${o.id} has no hold ${id}`);
        return 0n;
      }
      if (used.has(id)) bad(`${id} is used twice`);
      used.add(id);
      if (h.acc !== o.acc || h.purpose !== purpose || h.ref !== o.id || !asset(h.asset)) bad(`${id} does not fit ${o.id}`);
      return h.left;
    };
    const next = nextAuction(state.progress.now);
    const sides = new Map<string, Side>();
    for (const [id, o] of Object.entries(own.orders)) {
      if (o.id !== id) bad(`${id} is called ${o.id}`);
      if (state.ledger.accounts[o.acc]?.owner !== o.owner) bad(`${id}: ${o.acc} is not of ${o.owner}`);
      if (o.left < 1 || o.limit < 1n) bad(`${id} is empty`);
      const buys = o.side === 'buy';
      let left = 0n;
      for (const h of holdsOf(o)) left += held(o, h, ORDER, (a) => (buys ? a === NAT : goodOf(a) === o.market && a !== WHEAT_TO_BAKE));
      if (left !== (buys ? mulQty(o.limit, o.left) : qtyToAmt(o.left))) bad(`${id} holds ${left}`);
      if (o.owner === own.merchant?.id || o.expires_at <= next) continue;
      const key = handsKey(o.owner, o.market);
      if ((sides.get(key) ?? o.side) !== o.side) bad(`${key} buys and sells`);
      sides.set(key, o.side);
    }
    for (const [id, c] of Object.entries(own.changes)) {
      const o = own.orders[id];
      if (c.order_id !== id || !o) {
        bad(`change of ${id} without its order`);
        continue;
      }
      if (c.extra_hold) held(o, c.extra_hold, ORDER_CHANGE, (a) => a === NAT);
    }
    for (const [id, h] of Object.entries(holds)) {
      if ((h.purpose === ORDER || h.purpose === ORDER_CHANGE) && !used.has(id)) bad(`${id} belongs to no order`);
    }
    for (const [key, n] of Object.entries(own.hands)) {
      if (n < 1 || !(ORDER_MARKETS as readonly string[]).includes(marketOfHands(key))) bad(`hands ${key} = ${n}`);
    }
    if (own.merchant && state.ledger.accounts[own.merchant.acc]?.owner !== own.merchant.id) bad('the peddler has no account');
    return out;
  },
};

// ---- what flows call ----

/** The next auction: orders that come at the minute of one are too late for it (time.md §4). */
export const nextAuction = (now: number): number => now - (now % HOUR) + HOUR;

/** Who may see what is about one owner only. */
const free = (ledger: LedgerView, acc: string, good: OrderMarket) =>
  ledger.lots(acc, good).filter((l) => l.asset !== WHEAT_TO_BAKE && l.available > 0n);
/** Units that `acc` may put up for sale. */
export const sellable = (ctx: ReadCtx, acc: string, good: OrderMarket): number =>
  amtToQty(free(ctx.ledger, acc, good).reduce((sum, l) => sum + l.available, 0n));

export interface OrderRequest {
  owner: string;
  acc: string;
  market: OrderMarket;
  side: Side;
  limit: bigint;
  qty: number;
  expires_at: number;
  accept_no: number;
  by: By;
  origin: Origin | null;
  /** The budget that a buyer pays out of, instead of the account. */
  parent?: string;
}
export interface ChangeRequest {
  order_id: string;
  owner: string;
  /** Null = cancel. */
  to: { limit: bigint; qty: number } | null;
  accept_no: number;
  by: By;
}

/**
 * A copy to try the operations of one command on, one after the other: the ledger, the orders,
 * the changes and the acts by hand. What passes is kept as events; `commit` writes them.
 */
export class MarketDraft {
  readonly events: NewEvent[] = [];
  readonly #ctx: ReadCtx;
  readonly #ledger: LedgerTrial;
  readonly #placed: Order[] = [];
  readonly #changes = new Map<string, OrderChange>();
  readonly #hands = new Map<string, number>();
  #new_holds = 0;

  constructor(ctx: ReadCtx) {
    this.#ctx = ctx;
    this.#ledger = startTrial(ctx.ledger);
  }

  #nextHold(): EntityId {
    return this.#ctx.peek('hld', this.#new_holds++);
  }

  /** Null when it may act; counts the act. */
  #hand(by: By, owner: string, m: OrderMarket) {
    if (by !== 'hand') return null;
    const key = handsKey(owner, m);
    const n = this.#hands.get(key) ?? this.#ctx.state.market.hands[key] ?? 0;
    const max = this.#ctx.rules.time.market.manual_ops_per_batch;
    if (n >= max) {
      return refuse('MARKET_OPS_EXCEEDED', `you may act ${max} times by hand before each auction of ${m}`, {
        retryable: true,
        retry_after: nextAuction(this.#ctx.now),
      });
    }
    this.#hands.set(key, n + 1);
    return null;
  }

  place(r: OrderRequest): Checked<Order> {
    const { state, derived, now } = this.#ctx;
    const tired = this.#hand(r.by, r.owner, r.market);
    if (tired) return tired;
    const next = nextAuction(now);
    if (r.expires_at <= next) return refuse('INVALID_STATE', 'the order would end before the next auction');
    if (r.owner !== state.market.merchant?.id) {
      const mine = (derived.market.by_owner[r.owner] ?? []).map((id) => orderOf(state.market, id));
      const against = [...mine, ...this.#placed].find((o) => o.market === r.market && o.side !== r.side && o.expires_at > next);
      if (against) {
        return refuse('RULE_VIOLATION', `you cannot buy and sell ${r.market} in the same auction`, { rule: 'market.one_side' });
      }
    }
    const { qty, parent, ...rest } = r;
    const id = this.#ctx.peek('ord', this.#placed.length);
    const ops: LedgerOp[] = [];
    const holds: EntityId[] = [];
    const hold = (asset: string, amt: bigint): void => {
      const h = this.#nextHold();
      holds.push(h);
      ops.push({ op: 'hold', id: h, acc: r.acc, asset, amt: `${amt}`, purpose: ORDER, ref: id, ...(parent !== undefined && { parent }) });
    };
    if (r.side === 'buy') {
      const total = mulQty(r.limit, r.qty);
      if ((parent === undefined ? this.#ledger.available(r.acc, NAT) : this.#ledger.holdLeft(parent)) < total) return refuse('INSUFFICIENT_FUNDS', 'you do not have enough free money');
      hold(NAT, total);
    } else {
      const lots = free(this.#ledger, r.acc, r.market);
      let need = qtyToAmt(r.qty);
      if (lots.reduce((sum, l) => sum + l.available, 0n) < need) {
        return refuse('INSUFFICIENT_STOCK', `you do not have enough free ${r.market}`);
      }
      for (const l of lots) {
        if (need === 0n) break;
        const take = l.available < need ? l.available : need;
        hold(l.asset, take);
        need -= take;
      }
    }
    this.#ledger.apply(ops);
    const [first, ...more] = holds as [EntityId, ...EntityId[]];
    const order: Order = { id, ...rest, left: qty, hold: first, more_holds: more, accepted_at: now };
    this.#placed.push(order);
    this.events.push({
      type: 'market.order_placed@1',
      visibility: scopeOf(r.owner),
      data: { order: { ...order, limit: `${r.limit}` } } satisfies OrderPlaced,
      ledger: ops,
      alloc: [id, ...holds],
    });
    return accept(order);
  }

  change(r: ChangeRequest): Checked<OrderChange> {
    const { state, now } = this.#ctx;
    const o = state.market.orders[r.order_id];
    if (!o || o.owner !== r.owner) return refuse('NOT_FOUND', `you have no order ${r.order_id}`);
    const tired = this.#hand(r.by, r.owner, o.market);
    if (tired) return tired;
    if (o.expires_at <= nextAuction(now)) return refuse('INVALID_STATE', `${o.id} ends before the next auction`);
    if (r.to && r.to.qty > o.left) {
      return refuse('RULE_VIOLATION', `${o.id} has ${o.left} left; place a new order for more`, { rule: 'market.no_increase' });
    }
    const ops: LedgerOp[] = [];
    // The last change counts: what an earlier one has put aside is free at once.
    const earlier = this.#changes.get(o.id) ?? state.market.changes[o.id];
    if (earlier?.extra_hold) ops.push({ op: 'close', hold: earlier.extra_hold });
    this.#ledger.apply(ops);
    let extra: EntityId | null = null;
    if (r.to && o.side === 'buy') {
      const more = mulQty(r.to.limit, r.to.qty) - this.#ledger.holdLeft(o.hold);
      if (more > this.#ledger.available(o.acc, NAT)) return refuse('INSUFFICIENT_FUNDS', 'you do not have enough free money');
      if (more > 0n) {
        extra = this.#nextHold();
        const hold: LedgerOp = { op: 'hold', id: extra, acc: o.acc, asset: NAT, amt: `${more}`, purpose: ORDER_CHANGE, ref: o.id };
        this.#ledger.apply([hold]);
        ops.push(hold);
      }
    }
    const change: OrderChange = { order_id: o.id, to: r.to, extra_hold: extra, accept_no: r.accept_no, by: r.by };
    this.#changes.set(o.id, change);
    this.events.push({
      type: 'market.change_requested@1',
      visibility: scopeOf(o.owner),
      data: {
        ...change,
        owner: o.owner,
        market: o.market,
        to: r.to && { limit: `${r.to.limit}`, qty: r.to.qty },
      } satisfies ChangeRequested,
      ledger: ops,
      alloc: extra ? [extra] : [],
    });
    return accept(change);
  }

  /** `manager`: who acts here for a business. The events are then acts of the business, and name the person. */
  commit(ctx: Ctx, manager: { owner: string; person: string } | null = null): void {
    for (const e of this.events) {
      if (!manager) ctx.emit(e);
      else ctx.emit({ ...e, actor: manager.owner as EntityId, data: { ...e.data, person: manager.person } });
    }
  }
}

function sure<T>(result: Checked<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

/** For callers that have made sure it is possible. Commands use the draft. */
export function placeOrder(ctx: Ctx, request: OrderRequest): string {
  const draft = new MarketDraft(ctx);
  const { id } = sure(draft.place(request));
  draft.commit(ctx);
  return id;
}
export function requestChange(ctx: Ctx, request: ChangeRequest): void {
  const draft = new MarketDraft(ctx);
  sure(draft.change(request));
  draft.commit(ctx);
}

/** Puts every accepted change into force, just before the auctions of the minute. */
export function applyChanges(ctx: Ctx): void {
  for (const id of Object.keys(ctx.state.market.changes).sort(compareId)) {
    const c = ctx.state.market.changes[id] as OrderChange;
    const o = orderOf(ctx.state.market, id);
    const ledger: LedgerOp[] = [];
    let to: ChangeApplied['to'] = null;
    if (!c.to || o.side === 'buy') {
      for (const h of [...holdsOf(o), ...(c.extra_hold ? [c.extra_hold] : [])]) ledger.push({ op: 'close', hold: h });
    }
    if (c.to) {
      const left = c.to.qty < o.left ? c.to.qty : o.left;
      let hold: EntityId | null = null;
      if (o.side === 'buy') {
        hold = ctx.peek('hld');
        ledger.push({ op: 'hold', id: hold, acc: o.acc, asset: NAT, amt: `${mulQty(c.to.limit, left)}`, purpose: ORDER, ref: id });
      } else {
        // The youngest lots go back first: the oldest are to be sold first.
        let less = qtyToAmt(o.left - left);
        for (const h of holdsOf(o).reverse()) {
          if (less === 0n) break;
          const have = ctx.ledger.holdLeft(h);
          ledger.push(have <= less ? { op: 'close', hold: h } : { op: 'release', hold: h, amt: `${less}` });
          less -= have <= less ? have : less;
        }
      }
      to = { limit: `${c.to.limit}`, left, hold };
    }
    ctx.emit({
      type: 'market.change_applied@1',
      visibility: scopeOf(o.owner),
      data: { order_id: id, owner: o.owner, market: o.market, to, accept_no: c.accept_no } satisfies ChangeApplied,
      ledger,
      alloc: to?.hold ? [to.hold as EntityId] : [],
    });
  }
}

function byOwner<T extends { owner: string }>(items: readonly T[]): [string, T[]][] {
  const out = new Map<string, T[]>();
  for (const x of items) {
    const list = out.get(x.owner);
    if (list) list.push(x);
    else out.set(x.owner, [x]);
  }
  return [...out].sort((a, b) => compareId(a[0] as EntityId, b[0] as EntityId));
}

export type CloseReason = 'expired' | 'guard' | 'owner_gone';

/** Ends orders at once, with the changes that wait for them. Not counted as acts by hand. */
export function closeOrders(ctx: Ctx, ids: readonly string[], reason: CloseReason): void {
  const orders = [...ids].sort(compareId).map((id) => orderOf(ctx.state.market, id));
  for (const [owner, list] of byOwner(orders)) {
    const ledger: LedgerOp[] = [];
    for (const o of list) {
      const extra = ctx.state.market.changes[o.id]?.extra_hold;
      for (const h of extra ? [...holdsOf(o), extra] : holdsOf(o)) ledger.push({ op: 'close', hold: h });
    }
    ctx.emit({
      type: 'market.orders_closed@1',
      visibility: scopeOf(owner),
      data: { owner, reason, orders: list.map((o) => ({ id: o.id, market: o.market })) } satisfies OrdersClosed,
      ledger,
    });
  }
}

/** Takes a lot that is about to spoil out of every order. Orders with nothing else are gone. */
export function shrinkOrders(ctx: Ctx, asset: string): void {
  const book = ctx.derived.market.book[goodOf(asset) as OrderMarket] ?? [];
  const hit = book
    .map((id) => orderOf(ctx.state.market, id))
    .map((o) => ({ o, owner: o.owner, holds: holdsOf(o).filter((h) => ctx.ledger.hold(h).asset === asset) }))
    .filter((x) => x.holds.length > 0);
  for (const [owner, list] of byOwner(hit)) {
    ctx.emit({
      type: 'market.orders_shrunk@1',
      visibility: scopeOf(owner),
      data: {
        owner,
        asset,
        orders: list.map(({ o, holds }) => {
          const qty = holds.reduce((sum, h) => sum + amtToQty(ctx.ledger.holdLeft(h)), 0);
          return { id: o.id, market: o.market, qty, left: o.left - qty };
        }),
      } satisfies OrdersShrunk,
      ledger: list.flatMap(({ holds }) => holds.map((hold): LedgerOp => ({ op: 'close', hold }))),
    });
  }
}

/** Goods of an order go another way than through an auction. */
function useOrder(ctx: Ctx, o: Readonly<Order>, why: OrderUsed['for'], qty: number, ledger: LedgerOp[]): void {
  ctx.emit({
    type: 'market.order_used@1',
    visibility: scopeOf(o.owner),
    data: { id: o.id, market: o.market, owner: o.owner, for: why, qty, left: o.left - qty } satisfies OrderUsed,
    ledger,
  });
}

/** The order to sell bread that `owner` can eat `qty` pieces out of: the one with the oldest lot. */
export function breadOnSale(ctx: ReadCtx, owner: string, qty: number): Readonly<Order> | null {
  const oldest = (o: Order): string => ctx.ledger.hold(o.hold).asset;
  let best: Order | null = null;
  for (const id of ctx.derived.market.by_owner[owner] ?? []) {
    const o = orderOf(ctx.state.market, id);
    if (o.market !== 'bread' || o.side !== 'sell' || o.left < qty) continue;
    if (!best || compareAsset(oldest(o), oldest(best)) < 0) best = o;
  }
  return best;
}

/** The owner eats bread that was for sale (time.md §8). `ate` marks the meal, before this. */
export function eatOnSale(ctx: Ctx, order: Readonly<Order>, qty: number): void {
  let need = qtyToAmt(qty);
  const ledger: LedgerOp[] = [];
  for (const hold of holdsOf(order)) {
    if (need === 0n) break;
    const have = ctx.ledger.holdLeft(hold);
    const take = have < need ? have : need;
    ledger.push({ op: 'use', hold, legs: [[EXT.consume, `${take}`]] });
    need -= take;
  }
  useOrder(ctx, order, 'meal', qty, ledger);
}

/**
 * The emergency sale has served one piece of an order to buy bread, and has taken `paid` out of its
 * money. What the owner had offered above that is free again.
 */
export function serveOrder(ctx: Ctx, order: Readonly<Order>, paid: bigint): void {
  const rest = order.limit - paid;
  if (rest < 0n) throw new Error(`${order.id} does not pay ${paid}`);
  useOrder(ctx, order, 'emergency', 1, rest > 0n ? [{ op: 'release', hold: order.hold, amt: `${rest}` }] : []);
}

/** `wheat_release`: the town sells. `wheat_buyback`: the town buys. Both out of the orders for wheat. */
export type AuctionName = OrderMarket | 'wheat_release' | 'wheat_buyback';

export interface AuctionOutcome {
  market: AuctionName;
  /** Null = nothing was sold. */
  price: bigint | null;
  volume: number;
  demand: number;
  supply: number;
  /** The orders that took part. */
  orders: readonly Readonly<Order>[];
  fills: readonly { readonly order_id: string; readonly qty: number }[];
  /** Account of the town, in its two auctions. */
  town_acc?: string;
}

interface Party { acc: string; order: Readonly<Order> | null; qty: number }
type Legs = [string, bigint][];

/** Who hands how much to whom: both sides in the order of their fills, one after the other. */
function pairUp(from: readonly Party[], to: readonly Party[]): Legs[] {
  let i = 0;
  let room = to[0]?.qty ?? 0;
  return from.map((p) => {
    const legs = new Map<string, bigint>();
    let left = p.qty;
    while (left > 0) {
      const other = to[i];
      if (!other) throw new Error('the two sides of the auction do not match');
      const qty = left < room ? left : room;
      if (qty > 0) legs.set(other.acc, (legs.get(other.acc) ?? 0n) + BigInt(qty));
      left -= qty;
      room -= qty;
      if (room === 0) room = to[++i]?.qty ?? 0;
    }
    return [...legs];
  });
}

/** Takes an amount out of holds, one hold after the other. */
function useHolds(ledger: LedgerView, holds: readonly string[], legs: Legs): LedgerOp[] {
  const ops: LedgerOp[] = [];
  const open = legs.map(([acc, amt]) => ({ acc, amt }));
  for (const hold of holds) {
    let left = ledger.holdLeft(hold);
    const out: [string, string][] = [];
    while (left > 0n && open[0]) {
      const take = open[0].amt < left ? open[0].amt : left;
      out.push([open[0].acc, `${take}`]);
      left -= take;
      open[0].amt -= take;
      if (open[0].amt === 0n) open.shift();
    }
    if (out.length > 0) ops.push({ op: 'use', hold, legs: out });
  }
  if (open.length > 0) throw new Error('the holds of the order are too small');
  return ops;
}

const written = (legs: Legs): [string, string][] => legs.map(([acc, amt]) => [acc, `${amt}`]);

function settlement(ctx: Ctx, price: bigint, volume: number, buys: readonly Party[], sells: readonly Party[]): LedgerOp[] {
  const ops: LedgerOp[] = [];
  pairUp(buys, sells).forEach((goods, i) => {
    const { acc, order, qty } = buys[i] as Party;
    const money: Legs = goods.map(([to, n]) => [to, price * n]);
    if (!order) {
      ops.push({ op: 'post', asset: NAT, legs: [[acc, `-${mulQty(price, volume)}`], ...written(money)] });
      return;
    }
    ops.push(...useHolds(ctx.ledger, [order.hold], money));
    const back = mulQty(order.limit - price, qty);
    if (back > 0n) ops.push({ op: 'release', hold: order.hold, amt: `${back}` });
  });
  pairUp(sells, buys).forEach((goods, i) => {
    const { acc, order } = sells[i] as Party;
    const legs: Legs = goods.map(([to, n]) => [to, qtyToAmt(Number(n))]);
    if (order) {
      ops.push(...useHolds(ctx.ledger, holdsOf(order), legs));
      return;
    }
    const all = `${qtyToAmt(volume)}` as const;
    ops.push({ op: 'relabel', acc, from: 'wheat', to: WHEAT_TO_BAKE, amt: all });
    ops.push({ op: 'post', asset: WHEAT_TO_BAKE, legs: [[acc, `-${all}`], ...written(legs)] });
  });
  return ops;
}

/** Sales tax on what each seller takes in here, rounded down. The peddler comes from outside, and the town would pay itself. */
function salesTax(ctx: Ctx, price: bigint, sells: readonly Party[]): { owner: string; acc: string; tax: bigint }[] {
  const { town, values } = ctx.state.gov;
  const bp = values?.sales_tax_bp ?? 0;
  if (bp === 0) return [];
  const taxed = sells.flatMap(({ acc, order, qty }) => (order ? [{ owner: order.owner, acc, qty }] : []));
  return byOwner(taxed.filter((x) => x.owner !== ctx.state.market.merchant?.id && x.owner !== town?.id)).flatMap(([owner, list]) => {
    const { part } = applyBp(mulQty(price, list.reduce((sum, x) => sum + x.qty, 0)), bp);
    return part > 0n ? [{ owner, acc: (list[0] as (typeof list)[number]).acc, tax: part }] : [];
  });
}

/** Settles one auction, tells the owners, and publishes the price. */
export function clearBatch(ctx: Ctx, r: AuctionOutcome): void {
  const minute = ctx.now;
  const { market: m, price, volume } = r;
  const good: OrderMarket = m === 'wheat_release' || m === 'wheat_buyback' ? 'wheat' : m;
  const fills = r.fills.map((f) => {
    const o = orderOf(ctx.state.market, f.order_id);
    return { order_id: o.id, owner: o.owner, side: o.side, qty: f.qty, left: o.left - f.qty, o };
  });
  // Before the settlement changes the orders.
  const merchant = ctx.state.market.merchant?.id;
  const filled = new Map(fills.map((f) => [f.order_id, f.qty]));
  const unfilled = { buy: 0, sell: 0 };
  let for_sale = 0;
  for (const o of r.orders) {
    const left = o.left - (filled.get(o.id) ?? 0);
    unfilled[o.side] += left;
    if (o.side === 'sell' && o.owner !== merchant) for_sale += left;
  }
  if (price !== null && fills.length > 0) {
    const side = (s: Side): Party[] => fills.filter((f) => f.side === s).map(({ o, qty }) => ({ acc: o.acc, order: o, qty }));
    const buys = side('buy');
    const sells = side('sell');
    if (r.town_acc !== undefined) (m === 'wheat_buyback' ? buys : sells).push({ acc: r.town_acc, order: null, qty: volume });
    const taxes = salesTax(ctx, price, sells);
    const ledger = settlement(ctx, price, volume, buys, sells);
    if (taxes.length > 0) {
      const all = taxes.reduce((sum, t) => sum + t.tax, 0n);
      const town = ctx.state.gov.town?.acc as string;
      ledger.push({ op: 'post', asset: NAT, legs: [...taxes.map(({ acc, tax }): [string, string] => [acc, `-${tax}`]), [town, `${all}`]] });
    }
    ctx.emit({
      type: 'market.settled@1',
      visibility: 'admin',
      data: {
        market: m,
        good,
        minute,
        price: `${price}`,
        fills: fills.map(({ order_id, owner, side: s, qty }) => ({ order_id, owner, side: s, qty })),
        ...(taxes.length > 0 && { tax: Object.fromEntries(taxes.map((t) => [t.owner, `${t.tax}`])) }),
      } satisfies Settled,
      ledger,
    });
    for (const [owner, list] of byOwner(fills)) {
      const paid = taxes.find((t) => t.owner === owner);
      ctx.emit({
        type: 'market.filled@1',
        visibility: scopeOf(owner),
        data: {
          owner,
          market: m,
          minute,
          side: (list[0] as (typeof list)[number]).side,
          price: `${price}`,
          fills: list.map(({ order_id, qty, left }) => ({ order_id, qty, left })),
          ...(paid && { tax: `${paid.tax}` }),
        } satisfies Filled,
      });
    }
  }
  ctx.emit({
    type: 'market.cleared@1',
    visibility: 'public',
    data: {
      market: m,
      minute,
      price: price === null ? null : `${price}`,
      volume,
      demand: r.demand,
      supply: r.supply,
      unfilled,
      prices: m === good ? pricesAfter(ctx, good, price, volume) : null,
      release_left: m === 'wheat_release' && ctx.state.market.release ? ctx.state.market.release.left_kg - volume : null,
      short: m === 'bread' && unfilled.buy > 0 && for_sale === 0,
    } satisfies Cleared,
  });
}

/** The price of the last fill, or the base price before the first (time.md §4). */
export const lastPrice = (ctx: ReadCtx, good: OrderMarket): bigint =>
  ctx.state.market.goods[good]?.last_price ?? ctx.rules.economy.prices.base[good];
export const refPrice = (ctx: ReadCtx, good: OrderMarket): bigint =>
  ctx.state.market.goods[good]?.ref.price ?? ctx.rules.economy.prices.base[good];

function pricesAfter(ctx: ReadCtx, good: OrderMarket, price: bigint | null, qty: number): Cleared['prices'] {
  const window_from = ctx.now - ctx.rules.time.market.reference_window_days * MINUTES_PER_DAY;
  const window = (ctx.state.market.goods[good]?.window ?? []).filter((w) => w.minute > window_from);
  if (price !== null) window.push({ minute: ctx.now, price, qty });
  const ref = referencePrice(tradesOf(window), refPrice(ctx, good));
  return {
    last: `${price ?? lastPrice(ctx, good)}`,
    ref: { price: `${ref.price}`, volume: ref.volume, carried: ref.carried },
    window_from,
  };
}

/** The numbers of the day that has just ended. */
export function closeDay(ctx: Ctx): void {
  const day = toGameTime(ctx.now).day - 1;
  if (day < 0) return; // no day has passed yet
  const goods: DayClosed['goods'] = {};
  for (const good of ORDER_MARKETS) {
    const t = ctx.state.market.goods[good]?.today;
    if (!t) continue;
    goods[good] = {
      volume: t.volume,
      amount: `${t.amount}`,
      high: t.high === null ? null : `${t.high}`,
      low: t.low === null ? null : `${t.low}`,
      wanted: t.wanted,
    };
  }
  ctx.emit({ type: 'market.day_closed@1', visibility: 'public', data: { day, goods } satisfies DayClosed });
}

/** Wheat of the town for sale to the bakeries today; takes the place of what was set before. */
export function setRelease(ctx: Ctx, day: number, left_kg: number): void {
  ctx.emit({ type: 'market.release_set@1', visibility: 'admin', data: { day, left_kg } satisfies ReleaseSet });
}

/** The peddler comes to the world with money, and without goods (economy §7). */
export function openPeddler(ctx: Ctx, nat: bigint): { id: string; acc: string } {
  const id = ctx.peek('org');
  const acc = ctx.peek('acc');
  ctx.emit({
    type: 'market.peddler_opened@1',
    visibility: 'admin',
    data: { id, acc } satisfies PeddlerOpened,
    ledger: [
      { op: 'open', acc, owner: id, kind: 'entity' },
      { op: 'post', asset: NAT, legs: [[EXT.issue, `-${nat}`], [acc, `${nat}`]] },
    ],
    alloc: [id, acc],
  });
  return { id, acc };
}

const ROUNDS_PER_DAY = 4;
const ROUND = MINUTES_PER_DAY / ROUNDS_PER_DAY;

/** The part of this round of the day; what cannot be divided goes to the early rounds. */
function shareOf(cap: number, round: number): number {
  const rest = cap % ROUNDS_PER_DAY;
  return (cap - rest) / ROUNDS_PER_DAY + (round < rest ? 1 : 0);
}

/** Four times a day: new goods from outside the town, and new orders within the limits of the day. */
export function refillPeddler(ctx: Ctx): void {
  const own = ctx.state.market;
  if (!own.merchant) return;
  const { id: owner, acc } = own.merchant;
  const { merchant, prices, goods } = ctx.rules.economy;
  const { day } = toGameTime(ctx.now);
  const minute = ctx.now % MINUTES_PER_DAY;
  const round = (minute - (minute % ROUND)) / ROUND;
  const open = (ctx.derived.market.by_owner[owner] ?? []).map((id) => orderOf(own, id)).filter((o) => o.expires_at > ctx.now);
  /** Fills of the day and open orders never come to more than the limit of the day. */
  const part = (good: OrderMarket, side: Side): number => {
    const cap = side === 'sell' ? merchant.import_cap_per_day[good] : merchant.export_cap_per_day[good];
    const done = own.peddler[good]?.[side === 'sell' ? 'sold' : 'bought'] ?? 0;
    const out = open.reduce((sum, o) => (o.market === good && o.side === side ? sum + o.left : sum), 0);
    const room = cap - done - out;
    const share = shareOf(cap, round);
    return room < share ? (room < 0 ? 0 : room) : share;
  };
  const sells = ORDER_MARKETS.map((good) => ({ good, qty: part(good, 'sell') }));
  const buys = ORDER_MARKETS.map((good) => ({ good, qty: part(good, 'buy') }));

  const ledger: LedgerOp[] = [];
  for (const { good, qty } of sells) {
    // What was bought here has left the town by now; what is for sale comes in new.
    for (const l of free(ctx.ledger, acc, good)) {
      ledger.push({ op: 'post', asset: l.asset, legs: [[acc, `-${l.available}`], [EXT.consume, `${l.available}`]] });
    }
    if (qty === 0) continue;
    const asset = goods[good].spoil_days === null ? good : `${good}:${day}`;
    ledger.push({ op: 'post', asset, legs: [[EXT.produce, `-${qtyToAmt(qty)}`], [acc, `${qtyToAmt(qty)}`]] });
  }
  if (ledger.length > 0) {
    ctx.emit({
      type: 'market.peddler_refilled@1',
      visibility: 'admin',
      data: { minute: ctx.now } satisfies PeddlerRefilled,
      ledger,
    });
  }
  const place = (good: OrderMarket, side: Side, limit: bigint, qty: number): void => {
    if (qty === 0) return;
    placeOrder(ctx, {
      owner,
      acc,
      market: good,
      side,
      limit,
      qty,
      expires_at: (day + 1) * MINUTES_PER_DAY,
      accept_no: ctx.state.progress.input_no,
      by: 'plan',
      origin: null,
    });
  };
  for (const { good, qty } of sells) place(good, 'sell', prices.cap[good], qty);
  for (const { good, qty } of buys) {
    const affordable = ctx.ledger.available(acc, NAT) / prices.floor[good];
    place(good, 'buy', prices.floor[good], affordable < BigInt(qty) ? Number(affordable) : qty);
  }
}
