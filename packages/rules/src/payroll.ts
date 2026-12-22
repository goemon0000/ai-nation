// 賃金・所得税・分配・公共事業の予算（time.md §9、経済 §10）。

import { applyBp } from '@ai-nation/core';
import { allocateProportional, type LotKey, type Share } from './allocate.ts';
import type { EconomyRules } from './config.ts';
import { RuleInputError, assertMoney, assertNat, assertPos, idiv, maxBig, subFloor0 } from './int.ts';

export interface WageResult {
  readonly wage: bigint;
  /** 切り捨てた分（分母は 1 時間の枠数）。雇い主に残る。 */
  readonly dropped: bigint;
}

/** 勤務 1 回分の賃金 = 時間給 × 働いた枠 ÷ 4 を 1 回だけ切り捨て。 */
export function shiftWage(hourlyWage: bigint, slots: number, slotsPerHour: number): WageResult {
  assertMoney(hourlyWage, 'hourly wage');
  assertNat(slots, 'slots');
  assertPos(slotsPerHour, 'slots per hour');
  const raw = hourlyWage * BigInt(slots);
  const per = BigInt(slotsPerHour);
  return { wage: raw / per, dropped: raw % per };
}

function assertRate(bp: number, what: string): void {
  if (!Number.isSafeInteger(bp) || bp < 0 || bp > 10000) throw new RuleInputError(`bad ${what}: ${bp}`);
}

export interface TaxResult {
  readonly tax: bigint;
  readonly net: bigint;
  /** 切り捨てた税（分母 10000）。納税者に残る。 */
  readonly dropped: bigint;
}

export function incomeTax(gross: bigint, taxBp: number): TaxResult {
  assertMoney(gross, 'gross');
  assertRate(taxBp, 'tax bp');
  const { part, dropped } = applyBp(gross, taxBp);
  return { tax: part, net: gross - part, dropped };
}

/** 分けられる額 = 利用可能な現金 − 運転資金（0 未満なら 0）。available は予約を除いた額。 */
export function distributable(available: bigint, workingCapital: bigint): bigint {
  assertMoney(available, 'available');
  assertMoney(workingCapital, 'working capital');
  return subFloor0(available, workingCapital);
}

export interface DistributionResult {
  /** 分配に回した額 = 分けられる額 × 分配率 の切り捨て。持ち主が居なければ 0。 */
  readonly total: bigint;
  readonly shares: readonly Share[];
}

/** 口数で比例配分。`lot` は用途 `distribution_remainder` のキー。 */
export function distribute(
  amount: bigint,
  payoutBp: number,
  holders: readonly { readonly id: string; readonly units: number }[],
  lot: LotKey,
): DistributionResult {
  assertMoney(amount, 'amount');
  assertRate(payoutBp, 'payout bp');
  for (const h of holders) assertNat(h.units, 'units');
  const total = holders.some((h) => h.units > 0) ? applyBp(amount, payoutBp).part : 0n;
  return { total, shares: allocateProportional(total, holders.map((h) => ({ id: h.id, weight: BigInt(h.units) })), lot) };
}

/** 量を n 回に等しく分け、端数は早い回に 1 ずつ寄せる（time.md §4 の行商人の 1 日の上限など）。 */
export function splitEarly(total: number, parts: number): number[] {
  const base = idiv(total, parts);
  const extra = total % parts;
  return Array.from({ length: parts }, (_, i) => base + (i < extra ? 1 : 0));
}

export interface PublicWorksBudget {
  readonly total: bigint;
  /** 1 日ごとの額。端数は早い日に。 */
  readonly per_day: readonly bigint[];
}

/**
 * 既定の公共事業（経済 §10）: max(0, 現金 − 救済の積立以外の予約 − max(1,200 NAT, 救済の積立)) を日数に分ける。
 */
export function defaultPublicWorksBudget(
  town: { readonly cash: bigint; readonly holds_except_relief: bigint; readonly relief_reserve: bigint },
  e: EconomyRules,
): PublicWorksBudget {
  assertMoney(town.cash, 'cash');
  assertMoney(town.holds_except_relief, 'holds');
  assertMoney(town.relief_reserve, 'relief reserve');
  const total = subFloor0(town.cash, town.holds_except_relief + maxBig(e.public_works.town_cash_floor, town.relief_reserve));
  const n = e.public_works.spread_days;
  const base = total / BigInt(n);
  const extra = Number(total % BigInt(n));
  return { total, per_day: Array.from({ length: n }, (_, i) => base + (i < extra ? 1n : 0n)) };
}
