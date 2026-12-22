// 参考価格と指値の規則（time.md §4・§5.3・§9）。

import { applyBp } from '@ai-nation/core';
import type { Rules } from './config.ts';
import { RuleInputError, addNat, assertMoney, assertNat, maxBig, minBig } from './int.ts';

export interface Trade {
  readonly price: bigint;
  readonly qty: number;
}

export interface ReferencePrice {
  readonly price: bigint;
  readonly volume: number;
  /** その窓に約定が無く、前の参考価格を引き継いだか。 */
  readonly carried: boolean;
}

/** 窓の中の約定（板寄せごとの価格と量）の出来高加重中央値。2 つの間なら低い方。窓の切り出しは呼ぶ側。 */
export function referencePrice(trades: readonly Trade[], previous: bigint): ReferencePrice {
  assertMoney(previous, 'previous price');
  let volume = 0;
  for (const t of trades) {
    assertMoney(t.price, 'trade price');
    assertNat(t.qty, 'trade qty');
    volume = addNat(volume, t.qty);
  }
  if (volume === 0) return { price: previous, volume, carried: true };
  const sorted = trades.slice().sort((a, b) => (a.price < b.price ? -1 : a.price > b.price ? 1 : 0));
  let seen = 0n;
  for (const t of sorted) {
    seen += BigInt(t.qty);
    if (seen * 2n >= BigInt(volume)) return { price: t.price, volume, carried: false };
  }
  throw new RuleInputError('unreachable: weighted median');
}

/** 価格 × bp ÷ 10000 の切り捨て。 */
export function scalePrice(price: bigint, bp: number): bigint {
  assertMoney(price, 'price');
  assertNat(bp, 'bp');
  return applyBp(price, bp).part;
}

export interface OrderSketch {
  readonly qty: number;
  readonly limit: bigint;
}

/** 個人の既定の暮らしのパンの買い（time.md §5.3）。買わない日は null。 */
export function defaultBreadBuy(breadHeld: number, breadRef: bigint, r: Rules): OrderSketch | null {
  assertNat(breadHeld, 'bread held');
  const d = r.time.person_default;
  if (breadHeld >= d.bread_stock_target) return null;
  const cap = r.economy.prices.cap.bread;
  const limit = breadHeld === 0 ? cap : minBig(scalePrice(breadRef, d.bread_limit_bp), cap);
  return { qty: d.bread_buy_qty, limit };
}

/** パン屋の目標在庫（小麦 kg）: 町の需要の 3 日分。 */
export function bakeryWheatTarget(population: number, r: Rules): number {
  assertNat(population, 'population');
  const target =
    population * r.economy.living.bread_per_day * r.time.proxy.bakery_wheat_target_days * r.economy.production.bake.wheat_kg;
  assertNat(target, 'target');
  return target;
}

/** パン屋の代行の小麦の買い: 目標在庫（人口の 3 日分）までの不足と、参考価格 × 110% の指値。 */
export function proxyBakeryWheatBuy(wheatHeld: number, population: number, wheatRef: bigint, r: Rules): OrderSketch | null {
  assertNat(wheatHeld, 'wheat held');
  assertNat(population, 'population');
  const p = r.time.proxy;
  const target = bakeryWheatTarget(population, r);
  if (wheatHeld >= target) return null;
  return { qty: target - wheatHeld, limit: scalePrice(wheatRef, p.bakery_wheat_limit_bp) };
}

/** パン屋の代行の売り値: max(原価 + 10%, 参考価格)。1 個の原価は呼ぶ側が出す。 */
export function proxyBreadAsk(unitCost: bigint, breadRef: bigint, r: Rules): bigint {
  assertMoney(breadRef, 'reference price');
  return maxBig(scalePrice(unitCost, r.time.proxy.bakery_bread_markup_bp), breadRef);
}
