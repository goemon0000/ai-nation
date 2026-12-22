// 町の備えの小さな板寄せ 3 つ（経済 §4.1、time.md §2 の順位 5）。

import { compareId, compareStr } from '@ai-nation/core';
import { allocateProportional, compareLot, type LotKey, type Share } from './allocate.ts';
import { compareBest, validateOrders, type AuctionOrder, type Fill, type Side } from './auction.ts';
import type { EconomyRules } from './config.ts';
import { RuleInputError, addNat, assertMoney, assertNat, subFloor0, toNat } from './int.ts';

export interface FixedPriceResult {
  readonly price: bigint;
  /** 配れる総量。 */
  readonly offered: number;
  /** 指値の条件を満たした注文の量。 */
  readonly eligible: number;
  readonly volume: number;
  readonly fills: readonly Fill[];
  /** 総量が足りず比例配分した時だけ。 */
  readonly shares: readonly Share[] | null;
}

/** 価格を固定し、条件を満たす注文に比例で配る。主体の中は価格の良い順・受付番号の順。 */
function rationFixedPrice(orders: readonly AuctionOrder[], side: Side, price: bigint, offered: number, lot: LotKey): FixedPriceResult {
  validateOrders(orders);
  assertNat(offered, 'offered');
  if (typeof price !== 'bigint' || price <= 0n) throw new RuleInputError(`bad price: ${price}`);
  if (orders.some((o) => o.side !== side)) throw new RuleInputError(`only ${side} orders are allowed`);
  const ok = orders.filter((o) => (side === 'buy' ? o.price >= price : o.price <= price)).sort(compareBest);
  const byActor = new Map<string, number>();
  let eligible = 0;
  for (const o of ok) {
    byActor.set(o.actor, addNat(byActor.get(o.actor) ?? 0, o.qty));
    eligible = addNat(eligible, o.qty);
  }
  let shares: Share[] | null = null;
  if (eligible > offered) {
    shares = allocateProportional(BigInt(offered), [...byActor].map(([id, q]) => ({ id, weight: BigInt(q) })), lot);
    for (const s of shares) byActor.set(s.id, toNat(s.amount));
  }
  const fills: Fill[] = [];
  for (const o of ok) {
    const left = byActor.get(o.actor) as number;
    const qty = left < o.qty ? left : o.qty;
    byActor.set(o.actor, left - qty);
    if (qty > 0) fills.push({ order_id: o.order_id, actor: o.actor, side, limit: o.price, qty, remaining: o.qty - qty });
  }
  return { price, offered, eligible, volume: eligible < offered ? eligible : offered, fills, shares };
}

/**
 * `wheat_release`: 町の備蓄をパン屋だけに参考価格で売る。売れ残り（offered − volume）は次の時へ。
 * orders はパン屋の小麦の買い注文だけを渡す（パン屋かどうかは呼ぶ側が知っている）。
 */
export function runWheatRelease(orders: readonly AuctionOrder[], offeredKg: number, wheatRef: bigint, lot: LotKey): FixedPriceResult {
  return rationFixedPrice(orders, 'buy', wheatRef, offeredKg, lot);
}

export type BuybackLimit = 'capacity' | 'funds' | 'keep' | 'orders';
export interface BuybackResult extends FixedPriceResult {
  readonly limits: { readonly capacity: number; readonly funds: number; readonly keep: number };
  /** 量を決めた条件（同じ値なら複数）。 */
  readonly limited_by: readonly BuybackLimit[];
}

/**
 * `wheat_buyback`: 町だけが買い手、価格は基準価格。
 * orders と private_wheat に `wheat:bake`（パン用のロット）を含めない。
 */
export function runWheatBuyback(
  orders: readonly AuctionOrder[],
  town: { readonly capacity_room: number; readonly funds: bigint; readonly private_wheat: number; readonly keep: number },
  e: EconomyRules,
  lot: LotKey,
): BuybackResult {
  assertNat(town.capacity_room, 'capacity room');
  assertMoney(town.funds, 'funds');
  assertNat(town.private_wheat, 'private wheat');
  assertNat(town.keep, 'keep');
  const price = e.prices.base.wheat;
  const limits = {
    capacity: town.capacity_room,
    funds: toNat(town.funds / price),
    keep: toNat(subFloor0(BigInt(town.private_wheat), BigInt(town.keep))),
  };
  let offered = limits.capacity;
  for (const x of [limits.funds, limits.keep]) if (x < offered) offered = x;
  const r = rationFixedPrice(orders, 'sell', price, offered, lot);
  const limited_by: BuybackLimit[] = (['capacity', 'funds', 'keep'] as const).filter((k) => limits[k] === r.volume);
  if (r.eligible === r.volume) limited_by.push('orders');
  return { ...r, limits, limited_by };
}

export interface EmergencyBuyer {
  readonly person_id: string;
  /** 持っているパンと取り置きの合計。 */
  readonly bread: number;
  readonly ate_today: boolean;
  /** その日に受けた数（救済＋緊急の売り）。 */
  readonly received_today: number;
}

export interface EmergencyResult {
  readonly price: bigint;
  /** 板寄せの後に町内の売りが残っていて動かなかった時は false。 */
  readonly opened: boolean;
  /** 1 人 1 個。person_id の順。 */
  readonly sales: readonly { readonly person_id: string; readonly order_id: string }[];
  /** 対象なのに枠が足りず買えなかった人。 */
  readonly missed: readonly string[];
  readonly by_lot: boolean;
}

/**
 * `bread_emergency`: 行商人が緊急輸入の残り枠から上限価格で 1 人 1 個売る。
 * orders は `bread` の板寄せの後に残った、代金の予約のある買い注文。`lot` は用途 `emergency_sale`。
 */
export function runBreadEmergency(
  orders: readonly AuctionOrder[],
  buyers: readonly EmergencyBuyer[],
  market: { readonly local_sell_left: number; readonly import_left: number },
  e: EconomyRules,
  lot: LotKey,
): EmergencyResult {
  validateOrders(orders);
  assertNat(market.local_sell_left, 'local sell left');
  assertNat(market.import_left, 'import left');
  const price = e.prices.cap.bread;
  if (market.local_sell_left > 0) return { price, opened: false, sales: [], missed: [], by_lot: false };
  const may = new Set<string>();
  const seen = new Set<string>();
  for (const b of buyers) {
    if (seen.has(b.person_id)) throw new RuleInputError(`duplicate person: ${b.person_id}`);
    seen.add(b.person_id);
    assertNat(b.bread, 'bread');
    assertNat(b.received_today, 'received today');
    if (b.bread === 0 && !b.ate_today && b.received_today < e.relief.bread_per_person_day) may.add(b.person_id);
  }
  const pick = new Map<string, string>();
  for (const o of orders.filter((x) => x.side === 'buy' && x.price >= price && may.has(x.actor)).sort(compareBest)) {
    if (!pick.has(o.actor)) pick.set(o.actor, o.order_id);
  }
  const by_lot = pick.size > market.import_left && market.import_left > 0;
  const rows = [...pick].map(([person_id, order_id]) => ({ person_id, order_id, key: by_lot ? lot(person_id) : '' }));
  rows.sort((a, b) => compareLot(a.person_id, b.person_id, a.key, b.key));
  const byId = (a: string, b: string): number => compareId(a, b) || compareStr(a, b);
  return {
    price,
    opened: true,
    sales: rows
      .slice(0, market.import_left)
      .map(({ person_id, order_id }) => ({ person_id, order_id }))
      .sort((a, b) => byId(a.person_id, b.person_id)),
    missed: rows.slice(market.import_left).map((r) => r.person_id).sort(byId),
    by_lot,
  };
}
