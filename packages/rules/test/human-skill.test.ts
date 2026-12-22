import { describe, expect, it } from 'vitest';
import { addPractice, newSkill, practiceOn, produceDay, skillBp, type SkillState } from '../src/index.ts';
import { human } from './helpers.ts';

const trained = (practice: number): SkillState => ({ practice, peak: practice, idle0: 0, day0: 0 });
const bp = (practice: number): number => skillBp(trained(practice), 0, human);

describe('practice and forgetting', () => {
  it('starts at 10,000 and ends at 19,000', () => {
    expect([0, 240, 360, 7200].map(bp)).toEqual([10000, 10960, 11335, 19000]);
    let s = newSkill(0);
    for (let d = 0; d < 300; d++) s = addPractice(s, d, 32, human);
    expect([s.practice, s.peak]).toEqual([7200, 7200]);
  });

  it('30 free days, then 0.4% a day, down to half of the peak', () => {
    const s = trained(7200);
    expect([30, 31, 32].map((d) => practiceOn(s, d, human))).toEqual([7200, 7171, 7142]);
    expect([500, 100000].map((d) => practiceOn(s, d, human))).toEqual([3600, 3600]);
  });

  it('reading changes nothing, and the loss is not counted twice', () => {
    const s = trained(6000);
    const lost = practiceOn(s, 60, human);
    const after = addPractice(s, 60, 1, human);
    expect(after).toEqual({ practice: lost + 1, peak: 6000, idle0: 59, day0: 60 });
    expect(practiceOn(after, 60, human)).toBe(lost + 1);
    // 次の日に落ちるのは 1 日分だけ。
    expect(practiceOn(after, 61, human)).toBe(Math.floor((lost + 1) * 0.996));
  });

  it('one slot every 30 days does not stop forgetting; no work leaves the state alone', () => {
    let s = trained(7200);
    for (let d = 30; d <= 720; d += 30) s = addPractice(s, d, 1, human);
    expect(practiceOn(s, 720, human)).toBeLessThan(3700);
    expect(addPractice(s, 730, 0, human)).toBe(s);
    expect(() => addPractice(s, 1, 1, human)).toThrow();
  });
});

describe('production', () => {
  const w = (slots: number, skill_bp = 10000, efficiency_bp = 10000) => ({ slots, skill_bp, efficiency_bp });

  it('carries less than one unit to the next day', () => {
    const a = produceDay(0, [w(5)], 2, 100);
    expect(a).toEqual({ units: 2, acc: 100000000, practiced: [5] });
    expect(produceDay(a.acc, [w(1)], 2, 100).units).toBe(1);
    expect(() => produceDay(200000000, [], 2, 100)).toThrow();
  });

  it('one day or many days, the total is the same', () => {
    const whole = produceDay(0, [w(320, 11335, 9687)], 3, 1000);
    let acc = 0;
    let units = 0;
    for (let i = 0; i < 320; i++) {
      const r = produceDay(acc, [w(1, 11335, 9687)], 3, 1000);
      acc = r.acc;
      units += r.units;
    }
    expect({ units, acc }).toEqual({ units: whole.units, acc: whole.acc });
  });

  it('counts only the work that was used, and keeps no stock of work', () => {
    const r = produceDay(0, [w(32), w(32, 19000)], 2, 10);
    expect(r.units).toBe(10);
    expect(r.acc).toBeLessThan(200000000);
    // 使われたのは 20 枠分の仕事 / 全部で 92.8 枠分。
    expect(r.practiced).toEqual([6, 6]);
    expect(produceDay(0, [w(32)], 2, 0)).toEqual({ units: 0, acc: 0, practiced: [0] });
    expect(produceDay(5, [], 2, 3)).toEqual({ units: 0, acc: 5, practiced: [] });
  });
});
