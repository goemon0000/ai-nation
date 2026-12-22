// 空腹・働ける枠・腐敗（経済 §3・§4、time.md §8）。

import type { EconomyRules, GoodId } from './config.ts';
import { assertNat } from './int.ts';

/** 日替わりの判定: 前のゲーム日に食べていなければ +1、食べていれば −1（下限 0）。 */
export function nextHunger(hunger: number, ate: boolean, e: EconomyRules): number {
  assertNat(hunger, 'hunger');
  const l = e.living;
  if (!ate) return hunger + l.hunger_gain_per_missed_day;
  return hunger > l.hunger_recovery_per_day ? hunger - l.hunger_recovery_per_day : 0;
}

/** その日の働ける枠 = 32 − 8 × hunger（下限 8）。 */
export function workableSlots(hunger: number, e: EconomyRules): number {
  assertNat(hunger, 'hunger');
  const left = e.labor.slots_per_day - hunger * e.living.slots_lost_per_hunger;
  return left > e.living.min_slots_per_day ? left : e.living.min_slots_per_day;
}

/** 腐るか。day は日替わりで始まる日。作った日から spoil_days 日たった日の始まりに消える。 */
export function isSpoiled(good: GoodId, madeDay: number, day: number, e: EconomyRules): boolean {
  assertNat(madeDay, 'made day');
  assertNat(day, 'day');
  const spoil = e.goods[good].spoil_days;
  return spoil !== null && day - madeDay >= spoil;
}
