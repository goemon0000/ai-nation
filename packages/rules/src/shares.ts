// 持分の評価・増資の払込額・賃金の歯止め（organizations.md §2・§6・§8）。

import type { EconomyRules } from './config.ts';
import { RuleInputError, assertMoney, assertNat, assertPos, maxBig, subFloor0 } from './int.ts';
import { referencePrice } from './price.ts';

/** 純資産 = 現金（予約中の分も）＋ 在庫の評価 − 未払いの義務。0 未満なら 0。在庫をどの価格で評価するかは呼ぶ側。 */
export function netWorth(cash: bigint, goodsValue: bigint, owed: bigint): bigint {
  assertMoney(cash, 'cash');
  assertMoney(goodsValue, 'goods value');
  assertMoney(owed, 'owed');
  return subFloor0(cash + goodsValue, owed);
}

/** 持分の評価額 = 純資産 × 持つ口数 ÷ 全口数。掛けてから切り捨て。 */
export function holdingValue(net: bigint, units: number, total: number): bigint {
  assertMoney(net, 'net worth');
  assertNat(units, 'units');
  assertPos(total, 'total units');
  if (units > total) throw new RuleInputError(`more units than there are: ${units} of ${total}`);
  return (net * BigInt(units)) / BigInt(total);
}

/** 1 口の純資産の切り上げ。増資の下限と、その 120 日の最高に使う（切り捨てると評価額より安く出せる）。 */
export function unitFloorPrice(net: bigint, total: number): bigint {
  assertMoney(net, 'net worth');
  assertPos(total, 'total units');
  const n = BigInt(total);
  return (net + n - 1n) / n;
}

/** 増資の 1 口の払込額の下限。`highest` は直前 120 日の `unitFloorPrice` の最高。 */
export function minIssuePrice(net: bigint, total: number, highest: bigint, e: EconomyRules): bigint {
  assertMoney(highest, 'highest unit price');
  return maxBig(maxBig(unitFloorPrice(net, total), highest), BigInt(e.currency.minor_per_unit));
}

export interface PaidWork {
  readonly hourly: bigint;
  readonly slots: number;
}

/** 町の時間給の中央値。重みは枠の数、2 つの間なら低い方。直前 7 日に払った勤務が無ければ基準の時間給。 */
export function medianWage(work: readonly PaidWork[], e: EconomyRules): bigint {
  return referencePrice(work.map((w) => ({ price: w.hourly, qty: w.slots })), e.prices.base_hourly_wage).price;
}

/** 事業体の求人に総会の承認が要るか。関係者を雇うなら中央値を超えた時、ほかは中央値の 150% を超えた時。 */
export function wageNeedsApproval(hourly: bigint, median: bigint, related: boolean): boolean {
  assertMoney(hourly, 'hourly wage');
  assertMoney(median, 'median wage');
  return related ? hourly > median : hourly * 2n > median * 3n;
}
