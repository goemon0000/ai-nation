// 作付けと収穫（経済 §5、time.md §8）。

import { DAYS_PER_SEASON, calendarOf } from '@ai-nation/core';
import type { EconomyRules } from './config.ts';
import { assertNat, toNat } from './int.ts';

/** その日に種をまけるか（春・夏・秋の最初の 5 日間）。区画が空いているかは呼ぶ側。 */
export function canSow(day: number, e: EconomyRules): boolean {
  const c = calendarOf(day);
  const f = e.production.farm;
  return (f.sow_seasons as readonly string[]).includes(c.season) && c.day_of_season <= f.sow_window_days;
}

/** 満作に要る世話の枠の合計（16 枠 × 30 日）。 */
export function fullTendSlots(e: EconomyRules): number {
  return e.production.farm.tend_slots_per_day * DAYS_PER_SEASON;
}

/** その区画に今日あと何枠の世話が効くか（1 日の上限と、満作までの残りの小さい方）。 */
export function tendRoom(tendedToday: number, tendedTotal: number, e: EconomyRules): number {
  assertNat(tendedToday, 'tended today');
  assertNat(tendedTotal, 'tended total');
  return Math.max(0, Math.min(e.production.farm.tend_slots_max_per_day - tendedToday, fullTendSlots(e) - tendedTotal));
}

export interface HarvestResult {
  readonly kg: number;
  readonly full_tend_slots: number;
  /** 数えた世話の枠（満作の枠で頭打ち）。 */
  readonly counted_tend_slots: number;
  /** 1 kg 未満を切り捨てたか。 */
  readonly truncated: boolean;
}

/** 1 区画の収量 = 150 × 係数 × min(1, 世話の枠 ÷ (16×30))。まとめて 1 回だけ切り捨て。 */
export function harvestYield(coefBp: number, tendedSlots: number, e: EconomyRules): HarvestResult {
  assertNat(coefBp, 'coefficient');
  assertNat(tendedSlots, 'tended slots');
  const full = fullTendSlots(e);
  const counted = tendedSlots < full ? tendedSlots : full;
  const num = BigInt(e.production.farm.yield_kg_per_parcel) * BigInt(coefBp) * BigInt(counted);
  const den = 10000n * BigInt(full);
  return { kg: toNat(num / den), full_tend_slots: full, counted_tend_slots: counted, truncated: num % den !== 0n };
}

/** 保管容量を超えた分は失われる（time.md §8）。 */
export function storeWithinCapacity(stock: number, add: number, capacity: number): { stored: number; lost: number } {
  assertNat(stock, 'stock');
  assertNat(add, 'add');
  assertNat(capacity, 'capacity');
  const room = capacity > stock ? capacity - stock : 0;
  const stored = add < room ? add : room;
  return { stored, lost: add - stored };
}
