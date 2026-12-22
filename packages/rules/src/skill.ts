// 技能: 練習・能率・忘却・産出の端数（human-model §4）。

import type { HumanRules } from './human-config.ts';
import { RuleInputError, addNat, assertNat, assertPos, idiv, toNat } from './int.ts';
import { lerpAt } from './smath.ts';

export interface SkillState {
  /** 練習した枠。`day0` の時点の値で、その後の忘却は読む時に引く。 */
  readonly practice: number;
  readonly peak: number;
  /** `day0` の時点の休んだ日数。 */
  readonly idle0: number;
  readonly day0: number;
}

export const newSkill = (today: number): SkillState => ({ practice: 0, peak: 0, idle0: 0, day0: today });

function idleOn(s: SkillState, today: number): number {
  if (today < s.day0) throw new RuleInputError(`day ${today} is before ${s.day0}`);
  return s.idle0 + (today - s.day0);
}

/** 今の練習の量。`day0` までに落ちた分は `practice` に入っているので、その後の日数だけ落とす。 */
export function practiceOn(s: SkillState, today: number, h: HumanRules): number {
  const grace = h.skills.forget_grace_days;
  const past = (d: number): number => (d > grace ? d - grace : 0);
  const lost = past(idleOn(s, today)) - past(s.idle0);
  const t = h.forget_keep_e9;
  const keep = t[lost < t.length ? lost : t.length - 1] as number;
  const now = idiv(s.practice * keep, 1000000000);
  const floor = idiv(s.peak * h.skills.forget_floor_bp, 10000);
  return now > floor ? now : floor < s.practice ? floor : s.practice;
}

export function skillBp(s: SkillState, today: number, h: HumanRules): number {
  return lerpAt(h.skills.speed_bp_by_practice, practiceOn(s, today, h));
}

/**
 * 働いた日の練習を足す。翌日の `day.person` で、働いた日 day を渡して呼ぶ。
 * 先に忘却を確定し、休んだ日数は働いた枠の数だけ減らす。
 */
export function addPractice(s: SkillState, day: number, usedSlots: number, h: HumanRules): SkillState {
  assertNat(usedSlots, 'used slots');
  if (usedSlots === 0) return s;
  const cap = (h.skills.speed_bp_by_practice.at(-1) as readonly [number, number])[0];
  const sum = addNat(practiceOn(s, day, h), usedSlots);
  const practice = sum < cap ? sum : cap;
  const idle = idleOn(s, day);
  return {
    practice,
    peak: practice > s.peak ? practice : s.peak,
    idle0: idle > usedSlots ? idle - usedSlots : 0,
    day0: day,
  };
}

export interface WorkerSlots {
  readonly slots: number;
  readonly skill_bp: number;
  readonly efficiency_bp: number;
}

export interface Production {
  readonly units: number;
  /** 次の日へ持ち越す端数（1 個分に満たない）。 */
  readonly acc: number;
  /** 練習に数える枠。workers と同じ並び。 */
  readonly practiced: readonly number[];
}

/**
 * （仕事場・レシピ）ごとの 1 日分の産出。cap は材料と設備で決まる今日の上限の個数。
 * 上限で止まった日は、上限の分を作るのに使われた割合だけを練習に数える。
 */
export function produceDay(acc: number, workers: readonly WorkerSlots[], slotsPerUnit: number, cap: number): Production {
  assertPos(slotsPerUnit, 'slots per unit');
  assertNat(cap, 'cap');
  const unit = slotsPerUnit * 100000000;
  assertPos(unit, 'unit');
  assertNat(acc, 'carried work');
  if (acc >= unit) throw new RuleInputError('carried work must be less than one unit');
  let added = 0;
  for (const w of workers) {
    assertNat(w.slots, 'slots');
    added = addNat(added, w.slots * w.skill_bp * w.efficiency_bp);
  }
  const total = addNat(acc, added);
  const possible = idiv(total, unit);
  const units = possible < cap ? possible : cap;
  // 上限に届いたら、それより後の仕事には材料（か設備）が無い。
  const usable = units * unit - acc;
  const used = units < cap ? added : usable > 0 ? usable : 0;
  const practiced = workers.map((w) => (added === 0 ? 0 : toNat((BigInt(w.slots) * BigInt(used)) / BigInt(added))));
  return { units, acc: total % unit, practiced };
}
