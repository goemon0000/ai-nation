// 最後の救済と町の備え（経済 §4.1）。

import { applyBp, type Season } from '@ai-nation/core';
import { compareLot, type LotKey } from './allocate.ts';
import type { EconomyRules } from './config.ts';
import { RuleInputError, addNat, assertMoney, assertNat, maxBig, minBig, subFloor0, toNat } from './int.ts';

/**
 * 他の主体へ移した分。value はその時の評価額、paid は対価。
 * `off_market`・`share_sale` は渡した側（paid を受け取った）、`off_market_buy` は買った側（paid を払った）。
 */
export type AssetTransfer =
  | { readonly kind: 'gift' | 'investment'; readonly day: number; readonly value: bigint }
  | { readonly kind: 'off_market' | 'off_market_buy' | 'share_sale'; readonly day: number; readonly value: bigint; readonly paid: bigint };

/** 1 件の足し戻し。板寄せ以外の取引は参考価格の 80% より安く渡した分・120% より高く払った分、持分は評価額との差の全額。 */
export function addbackOf(t: AssetTransfer, e: EconomyRules): bigint {
  assertMoney(t.value, 'transfer value');
  if (!('paid' in t)) return t.value;
  assertMoney(t.paid, 'transfer paid');
  if (t.kind === 'off_market_buy') return subFloor0(t.paid, applyBp(t.value, e.relief.above_market_bp).part);
  return subFloor0(t.kind === 'share_sale' ? t.value : applyBp(t.value, e.relief.below_market_bp).part, t.paid);
}

export interface ReliefSubject {
  /** 売り注文で予約中の分も含む。 */
  readonly bread: number;
  /** 予約中の分も含む。 */
  readonly cash: bigint;
  readonly wheat: number;
  readonly material: number;
  readonly transfers: readonly AssetTransfer[];
}

export interface ReliefAssessment {
  readonly eligible: boolean;
  readonly has_bread: boolean;
  /** 判定額 = 現金 ＋ 財の評価 ＋ 足し戻し。 */
  readonly assets: bigint;
  readonly goods_value: bigint;
  readonly addback: bigint;
  readonly line: bigint;
}

/** 日替わり・食事の時の判定。足し戻しは直前 90 日と当日の分。 */
export function assessRelief(
  s: ReliefSubject,
  day: number,
  ref: { readonly wheat: bigint; readonly material: bigint },
  e: EconomyRules,
): ReliefAssessment {
  assertNat(s.bread, 'bread');
  assertMoney(s.cash, 'cash');
  assertNat(s.wheat, 'wheat');
  assertNat(s.material, 'material');
  assertMoney(ref.wheat, 'wheat reference');
  assertMoney(ref.material, 'material reference');
  assertNat(day, 'day');
  const goods_value = ref.wheat * BigInt(s.wheat) + ref.material * BigInt(s.material);
  let addback = 0n;
  for (const t of s.transfers) {
    if (t.day <= day && t.day >= day - e.relief.addback_days) addback += addbackOf(t, e);
  }
  const assets = s.cash + goods_value + addback;
  const line = e.relief.line;
  const has_bread = s.bread > 0;
  return { eligible: !has_bread && assets < line, has_bread, assets, goods_value, addback, line };
}

/** 救済の積立 = max(直前 7 日の延べ人数, 人口 × 10% × 7) × 判定の線（最後に 1 回だけ切り捨て）。 */
export function reliefReserve(countInWindow: number, population: number, e: EconomyRules): bigint {
  assertNat(countInWindow, 'relief count');
  assertNat(population, 'population');
  const r = e.relief;
  const floor = BigInt(population) * BigInt(r.reserve_population_bp) * BigInt(r.reserve_window_days);
  return (maxBig(BigInt(countInWindow) * 10000n, floor) * r.line) / 10000n;
}

export interface TownFunds {
  /** 救済にだけ使える分（積立のうち、実際に現金がある分）。 */
  readonly reserve: bigint;
  /** 積立を除いて使える分。 */
  readonly other: bigint;
}

/** 町の利用可能な現金を積立とそれ以外に分ける。 */
export function splitTownFunds(cash: bigint, holdsExceptRelief: bigint, reserveTarget: bigint): TownFunds {
  assertMoney(cash, 'cash');
  assertMoney(holdsExceptRelief, 'holds');
  assertMoney(reserveTarget, 'reserve target');
  const free = subFloor0(cash, holdsExceptRelief);
  const reserve = minBig(free, reserveTarget);
  return { reserve, other: free - reserve };
}

export interface ReliefClaimant {
  readonly person_id: string;
  readonly short_yesterday: boolean;
  readonly hunger: number;
}

export type ReliefShortReason = 'town_stock' | 'town_funds' | 'import_cap';

export interface ReliefPlan {
  /** 渡す順。 */
  readonly allocated: readonly {
    readonly person_id: string;
    readonly source: 'town_stock' | 'emergency_import';
    readonly from_reserve: bigint;
    readonly from_other: bigint;
  }[];
  readonly short: readonly string[];
  /** 渡せない人が出た理由。全員に渡せたら空。 */
  readonly short_reasons: readonly ReliefShortReason[];
  readonly imported: number;
  readonly import_cost: bigint;
  /** 渡せた人と渡せなかった人の境目が抽選で決まったか。 */
  readonly by_lot: boolean;
}

/** 対象者へ 1 個ずつ。町のパン → 緊急輸入（積立 → ほかの現金）。`lot` は用途 `relief_allocation`。 */
export function planRelief(
  claimants: readonly ReliefClaimant[],
  town: { readonly bread: number; readonly funds: TownFunds; readonly import_left: number },
  e: EconomyRules,
  lot: LotKey,
): ReliefPlan {
  assertNat(town.bread, 'town bread');
  assertNat(town.import_left, 'import left');
  assertMoney(town.funds.reserve, 'reserve');
  assertMoney(town.funds.other, 'other funds');
  const seen = new Set<string>();
  for (const c of claimants) {
    if (seen.has(c.person_id)) throw new RuleInputError(`duplicate person: ${c.person_id}`);
    seen.add(c.person_id);
    assertNat(c.hunger, 'hunger');
  }
  const price = e.prices.cap.bread;
  const n = claimants.length;
  const fromStock = town.bread < n ? town.bread : n;
  const affordable = (town.funds.reserve + town.funds.other) / price;
  let imported = n - fromStock;
  if (town.import_left < imported) imported = town.import_left;
  if (affordable < BigInt(imported)) imported = toNat(affordable);
  const served = fromStock + imported;

  const rank = (a: ReliefClaimant, b: ReliefClaimant): number =>
    Number(b.short_yesterday) - Number(a.short_yesterday) || b.hunger - a.hunger;
  // 全員に渡せる時は抽選しない（ID の順）。
  const rows = claimants.map((c) => ({ c, key: served < n ? lot(c.person_id) : '' }));
  rows.sort((a, b) => rank(a.c, b.c) || compareLot(a.c.person_id, b.c.person_id, a.key, b.key));

  let reserve = town.funds.reserve;
  const allocated = rows.slice(0, served).map(({ c }, i) => {
    if (i < fromStock) return { person_id: c.person_id, source: 'town_stock' as const, from_reserve: 0n, from_other: 0n };
    const from_reserve = minBig(reserve, price);
    reserve -= from_reserve;
    return { person_id: c.person_id, source: 'emergency_import' as const, from_reserve, from_other: price - from_reserve };
  });
  const last = rows[served - 1];
  const next = rows[served];
  const short_reasons: ReliefShortReason[] = [];
  if (next) {
    short_reasons.push('town_stock');
    if (affordable <= BigInt(imported)) short_reasons.push('town_funds');
    if (town.import_left <= imported) short_reasons.push('import_cap');
  }
  return {
    allocated,
    short: rows.slice(served).map((r) => r.c.person_id),
    short_reasons,
    imported,
    import_cost: price * BigInt(imported),
    by_lot: last !== undefined && next !== undefined && rank(last.c, next.c) === 0,
  };
}

/** 町の備えのパンの買い: 前日の救済の人数分を参考価格まで。0 人なら買わない。 */
export function reliefBreadBuy(reliefYesterday: number, breadRef: bigint, e: EconomyRules): { qty: number; limit: bigint } | null {
  assertNat(reliefYesterday, 'relief count');
  assertMoney(breadRef, 'bread reference');
  return reliefYesterday === 0 ? null : { qty: reliefYesterday * e.relief.bread_per_person_day, limit: breadRef };
}

export interface HungryBuyerFacts {
  /** 食事の時刻にパンを持っていたか。 */
  readonly had_bread_at_meal: boolean;
  /** その日のパンの買い注文のうち最も高い指値。無ければ null。 */
  readonly best_limit: bigint | null;
  /** 品切れのために約定しなかったか。 */
  readonly unfilled_by_stockout: boolean;
  readonly bought_in_emergency: boolean;
  readonly relieved: boolean;
  readonly cancelled: boolean;
  readonly funds_short: boolean;
  readonly gave_or_sold_bread: boolean;
}

/** `market.unfilled_hungry` に数える人か。 */
export function countsAsUnfilledHungry(f: HungryBuyerFacts, e: EconomyRules): boolean {
  if (f.relieved || f.cancelled || f.funds_short || f.gave_or_sold_bread) return false;
  if (f.bought_in_emergency) return true;
  return !f.had_bread_at_meal && f.unfilled_by_stockout && f.best_limit !== null && f.best_limit >= e.prices.base.bread;
}

export type ReserveReleaseLaw = EconomyRules['initial_laws']['reserve_release'];

export interface WheatRelease {
  readonly kg: number;
  readonly reasons: { readonly relief: number; readonly unfilled: number; readonly law: number; readonly council: number };
  readonly wanted: number;
  /** 翌日の不足の見込み（救済・品切れの分の上限）。 */
  readonly shortage: number;
  /** パン屋の目標在庫までの空き（法・議会の分を含めた全体の上限）。 */
  readonly bakery_room: number;
  readonly limited_by: 'none' | 'shortage' | 'bakery_room' | 'stock';
}

/**
 * その日の備蓄の放出量。救済・品切れの分は不足の見込みまで。法・議会の分は、足してパン屋の目標在庫に届くまで
 * （食べられない人が出る前に値上がりを抑えるための物なので、不足の見込みでは縛らない）。最後に備蓄の残りで止める。
 */
export function wheatReleaseQty(
  d: {
    readonly relief_yesterday: number;
    readonly unfilled_yesterday: number;
    readonly bread_ref: bigint;
    /** パン屋の目標在庫（小麦 kg）。price.ts の bakeryWheatTarget。 */
    readonly bakery_target: number;
    readonly council_kg: number;
    readonly bakery_bread: number;
    /** パン屋が持つ小麦。ロットを問わない。 */
    readonly bakery_wheat: number;
    readonly town_wheat: number;
  },
  law: ReserveReleaseLaw | null,
  e: EconomyRules,
): WheatRelease {
  assertNat(d.relief_yesterday, 'relief count');
  assertNat(d.unfilled_yesterday, 'unfilled count');
  assertMoney(d.bread_ref, 'bread reference');
  assertNat(d.council_kg, 'council kg');
  assertNat(d.bakery_target, 'bakery target');
  assertNat(d.bakery_bread, 'bakery bread');
  assertNat(d.bakery_wheat, 'bakery wheat');
  assertNat(d.town_wheat, 'town wheat');
  const per = e.town_reserve.wheat_per_person_kg;
  const lawHit =
    law !== null &&
    (d.relief_yesterday >= law.relief_count_at_least ||
      d.bread_ref * 10000n >= e.prices.base.bread * BigInt(law.bread_ref_at_least_bp));
  const reasons = {
    relief: d.relief_yesterday * per,
    unfilled: d.unfilled_yesterday * per,
    law: lawHit ? law.wheat_kg_per_day : 0,
    council: d.council_kg,
  };
  const wanted = addNat(addNat(reasons.relief, reasons.unfilled), addNat(reasons.law, reasons.council));
  const need = BigInt(reasons.relief + reasons.unfilled);
  const covered = BigInt(d.bakery_bread) * BigInt(e.production.bake.wheat_kg) + BigInt(d.bakery_wheat);
  const shortage = toNat(subFloor0(need, covered));
  const bakery_room = toNat(subFloor0(BigInt(d.bakery_target), covered));
  const auto = reasons.relief + reasons.unfilled;
  const extra = wanted - auto;
  let kg = Math.min(auto, shortage);
  let limited_by: WheatRelease['limited_by'] = kg < auto ? 'shortage' : 'none';
  const extraRoom = Math.max(0, bakery_room - kg);
  if (extraRoom < extra) limited_by = 'bakery_room';
  kg += Math.min(extra, extraRoom);
  if (d.town_wheat < kg) [kg, limited_by] = [d.town_wheat, 'stock'];
  return { kg, reasons, wanted, shortage, bakery_room, limited_by };
}

/** 買い戻しの時に民間へ残す小麦。冬は買い戻さないので null。seededParcels は次の作付けの区画数。 */
export function wheatToKeep(season: Season, population: number, seededParcels: number, e: EconomyRules): number | null {
  assertNat(population, 'population');
  assertNat(seededParcels, 'parcels');
  if (season === 'winter') return null;
  const t = e.town_reserve;
  const days = season === 'autumn' ? t.keep_days_after_autumn : t.keep_days_after_spring_summer;
  const food = BigInt(days) * BigInt(population) * BigInt(e.living.bread_per_day * e.production.bake.wheat_kg);
  return toNat(food + BigInt(seededParcels) * BigInt(e.production.farm.seed_kg_per_parcel));
}
