// 板寄せ（経済 §6 の細則・time.md §4）。

import { compareId, compareStr } from '@ai-nation/core';
import { allocateProportional, type LotKey, type Share } from './allocate.ts';
import { RuleInputError, addNat, assertNat, assertPos, toNat } from './int.ts';

export type Side = 'buy' | 'sell';

export interface AuctionOrder {
  readonly order_id: string;
  readonly actor: string;
  readonly side: Side;
  readonly price: bigint;
  readonly qty: number;
  /** 受付番号。1 つのコマンドの中の複数の注文では同じになりうる（その時は注文 ID の順）。 */
  readonly accept_no: number;
}

export interface Fill {
  readonly order_id: string;
  readonly actor: string;
  readonly side: Side;
  readonly limit: bigint;
  readonly qty: number;
  readonly remaining: number;
}

/** 全部は約定しなかった価格の段（片側に高々 1 つ）。 */
export interface MarginalLevel {
  readonly price: bigint;
  readonly requested: number;
  readonly filled: number;
  readonly shares: readonly Share[];
}

export interface AuctionResult {
  /** 約定価格。約定なしなら null。 */
  readonly price: bigint | null;
  readonly volume: number;
  /** 約定量が最大になる価格区間（両端を含む）。 */
  readonly range: { readonly low: bigint; readonly high: bigint } | null;
  /** 約定価格での買い・売りの量（売り越し・買い越しの元）。約定なしなら 0。 */
  readonly demand: number;
  readonly supply: number;
  /** 約定した注文だけ。買い → 売り、価格の良い順、受付番号の順。 */
  readonly fills: readonly Fill[];
  readonly marginal: { readonly buy: MarginalLevel | null; readonly sell: MarginalLevel | null };
}

interface Level {
  readonly price: bigint;
  readonly orders: AuctionOrder[];
  qty: number;
}

export function validateOrders(orders: readonly AuctionOrder[]): void {
  const ids = new Set<string>();
  const sides = new Map<string, Side>();
  for (const o of orders) {
    if (ids.has(o.order_id)) throw new RuleInputError(`duplicate order: ${o.order_id}`);
    ids.add(o.order_id);
    if (o.side !== 'buy' && o.side !== 'sell') throw new RuleInputError(`bad side: ${String(o.side)}`);
    if (typeof o.price !== 'bigint' || o.price <= 0n) throw new RuleInputError(`price must be positive: ${o.order_id}`);
    assertPos(o.qty, 'order qty');
    assertNat(o.accept_no, 'accept_no');
    const prev = sides.get(o.actor);
    if (prev !== undefined && prev !== o.side) throw new RuleInputError(`actor on both sides: ${o.actor}`);
    sides.set(o.actor, o.side);
  }
}

/** 同じ側の注文の順: 価格の良い順 → 受付番号 → 注文 ID。 */
export function compareBest(a: AuctionOrder, b: AuctionOrder): number {
  if (a.price !== b.price) return a.price < b.price === (a.side === 'sell') ? -1 : 1;
  return a.accept_no - b.accept_no || compareId(a.order_id, b.order_id) || compareStr(a.order_id, b.order_id);
}

/** 片側を価格の良い順の段にする。段の中は受付番号の順。 */
function levelsOf(orders: readonly AuctionOrder[], side: Side): Level[] {
  const sorted = orders.filter((o) => o.side === side).sort(compareBest);
  const levels: Level[] = [];
  for (const o of sorted) {
    let cur = levels[levels.length - 1];
    if (!cur || cur.price !== o.price) {
      cur = { price: o.price, orders: [], qty: 0 };
      levels.push(cur);
    }
    cur.orders.push(o);
    cur.qty = addNat(cur.qty, o.qty);
  }
  return levels;
}

interface Cross {
  volume: number;
  low: bigint;
  high: bigint;
}

/**
 * 約定量が最大の価格区間。需要は価格について減るだけ、供給は増えるだけの階段なので、
 * 指値の点と、隣り合う指値の間（整数の価格がある時）だけを見ればよく、最大の区間は 1 つにつながる。
 */
function bestRange(buys: readonly Level[], sells: readonly Level[]): Cross | null {
  const buyAsc = buys.slice().reverse();
  const prices: bigint[] = [];
  for (let i = 0, j = 0; i < buyAsc.length || j < sells.length; ) {
    const b = buyAsc[i]?.price;
    const s = sells[j]?.price;
    const p = b === undefined ? (s as bigint) : s === undefined || b < s ? b : s;
    if (b === p) i++;
    if (s === p) j++;
    prices.push(p);
  }
  let demand = buys.reduce((a, l) => addNat(a, l.qty), 0); // 価格 >= p の買い
  let supply = 0; // 価格 <= p の売り
  let bi = 0;
  let si = 0;
  let best: Cross | null = null;
  const offer = (low: bigint, high: bigint): void => {
    const volume = demand < supply ? demand : supply;
    if (volume === 0) return;
    if (best === null || volume > best.volume) best = { volume, low, high };
    else if (volume === best.volume) best.high = high;
  };
  for (let k = 0; k < prices.length; k++) {
    const p = prices[k] as bigint;
    const sell = sells[si];
    if (sell && sell.price === p) {
      supply = addNat(supply, sell.qty);
      si++;
    }
    offer(p, p);
    const buy = buyAsc[bi];
    if (buy && buy.price === p) {
      demand -= buy.qty;
      bi++;
    }
    const next = prices[k + 1];
    if (next !== undefined && next - p >= 2n) offer(p + 1n, next - 1n);
  }
  return best;
}

function fillSide(levels: readonly Level[], volume: number, lot: LotKey): { fills: Fill[]; marginal: MarginalLevel | null } {
  const fills: Fill[] = [];
  let marginal: MarginalLevel | null = null;
  let left = volume;
  const push = (o: AuctionOrder, qty: number): void => {
    if (qty === 0) return;
    fills.push({ order_id: o.order_id, actor: o.actor, side: o.side, limit: o.price, qty, remaining: o.qty - qty });
  };
  for (const level of levels) {
    if (left === 0) break;
    if (level.qty <= left) {
      for (const o of level.orders) push(o, o.qty);
      left -= level.qty;
      continue;
    }
    // 限界の段: 主体ごとに集約してから比例配分し、主体の中は受付番号の順。
    const byActor = new Map<string, bigint>();
    for (const o of level.orders) byActor.set(o.actor, (byActor.get(o.actor) ?? 0n) + BigInt(o.qty));
    const claims = [...byActor].map(([id, weight]) => ({ id, weight }));
    const shares = allocateProportional(BigInt(left), claims, lot);
    const quota = new Map(shares.map((s) => [s.id, toNat(s.amount)]));
    for (const o of level.orders) {
      const q = quota.get(o.actor) as number;
      const take = q < o.qty ? q : o.qty;
      quota.set(o.actor, q - take);
      push(o, take);
    }
    marginal = { price: level.price, requested: level.qty, filled: left, shares };
    left = 0;
  }
  return { fills, marginal };
}

/** 1 市場 1 回の板寄せ。`lastPrice` は前回の約定価格（無ければ基準価格）。`lot` は用途 `market_tiebreak` のキー。 */
export function runAuction(orders: readonly AuctionOrder[], lastPrice: bigint, lot: LotKey): AuctionResult {
  if (typeof lastPrice !== 'bigint' || lastPrice <= 0n) throw new RuleInputError(`bad last price: ${lastPrice}`);
  validateOrders(orders);
  const buys = levelsOf(orders, 'buy');
  const sells = levelsOf(orders, 'sell');
  const best = bestRange(buys, sells);
  if (best === null) {
    return { price: null, volume: 0, range: null, demand: 0, supply: 0, fills: [], marginal: { buy: null, sell: null } };
  }
  const { volume, low, high } = best;
  // 区間はつながっているので、前回価格に最も近い価格は 1 つに決まる（同じ距離の 2 つは起きない）。
  const price = lastPrice < low ? low : lastPrice > high ? high : lastPrice;
  const buy = fillSide(buys, volume, lot);
  const sell = fillSide(sells, volume, lot);
  return {
    price,
    volume,
    range: { low, high },
    demand: buys.reduce((a, l) => (l.price >= price ? a + l.qty : a), 0),
    supply: sells.reduce((a, l) => (l.price <= price ? a + l.qty : a), 0),
    fills: [...buy.fills, ...sell.fills],
    marginal: { buy: buy.marginal, sell: sell.marginal },
  };
}
