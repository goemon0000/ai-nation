import { afterEach, describe, expect, it } from 'vitest';
import { Diary, passLine, summarize, type Summary } from '../src/index.ts';
import { cleanUp, found, lived, rules } from './harness.ts';

afterEach(cleanUp);
const good = { days: 100, alive: 29, died: 1, short: 0, hungry_days: 15, longest_hunger: 3, most_missed: 7, unpaid_new: 0, unfunded_food_days: 0, town_wheat: 150 } as Summary;
const failed = (more: Partial<Summary>) => passLine({ ...good, ...more }, 300).filter((v) => !v.ok).map((v) => v.what);

describe('the pass line', () => {
  it('is passed at the limit', () => expect(failed({})).toEqual([]));
  it.each<[Partial<Summary>, string]>([
    [{ short: 1 }, 'people left without relief'],
    [{ hungry_days: 16 }, 'hungry days'],
    [{ longest_hunger: 4 }, 'longest hunger'],
    [{ most_missed: 8 }, 'hungry days of one person'],
    [{ unpaid_new: 1 }, 'unpaid wages'],
    [{ unfunded_food_days: 1 }, 'days without money for the work on food'],
    [{ town_wheat: 149 }, 'wheat of the town at the end'],
  ])('%j fails: %s', (more, what) => expect(failed(more)).toEqual([what]));
});

describe('the summary', () => {
  it('adds up the diary', () => {
    const { diary, state } = lived('town', 10);
    const s = summarize(diary, state, rules);
    const sum = (of: (d: (typeof diary.days)[number]) => number) => diary.days.reduce((n, d) => n + of(d), 0);
    expect(s).toMatchObject({ days: 10, alive: 30, died: 0, hungry_days: 0, wages: sum((d) => d.wages), import_cost: sum((d) => d.import_cost), spoiled_bread: sum((d) => d.spoiled_bread) });
    expect(s.employment_bp).toBe(Math.round((sum((d) => d.worked) * 10_000) / 300));
    expect(s.fill_bp).toBeGreaterThan(5000);
    expect(s.fill_bp).toBeLessThanOrEqual(10_000);
    expect(s.merchant_bp.bread).toBe(0);
    expect(s.assets[0]).toBeLessThanOrEqual(s.assets[1]);
    expect(s.assets[1]).toBeLessThanOrEqual(s.assets[2]);
    // 種と 1 季節分のパン。足りない分だけ。
    expect(s.spring_gap_kg).toBe(Math.max(0, 1050 - s.private_wheat));
  });

  it('takes the worst, the last and the middle where it must', () => {
    const { diary, state } = lived('none', 2);
    const [a, b, c] = [...diary.people.values()];
    const [first, last] = diary.days;
    if (!a || !b || !c || !first || !last) throw new Error('nobody');
    diary.people.clear();
    for (const p of [a, b, c]) diary.people.set(p.id, p);
    Object.assign(a, { missed: 5, longest: 2, assets: 30, ordered: 4, filled: 1 });
    Object.assign(b, { missed: 1, longest: 4, assets: 10, ordered: 4, filled: 2 });
    Object.assign(c, { missed: 0, longest: 0, assets: 20, ordered: 0, filled: 0 });
    Object.assign(first, { unpaid_left: 9, unfunded_food: 3, town_wheat: 5, private_wheat: 5, volume: { wheat: 6, bread: 0, material: 1 }, merchant: { wheat: 2, bread: 0, material: 0 } });
    Object.assign(last, { unpaid_left: 7, unfunded_food: 0, town_wheat: 6, private_wheat: 50, volume: { wheat: 2, bread: 0, material: 0 }, merchant: { wheat: 0, bread: 0, material: 0 } });
    expect(summarize(diary, state, rules)).toMatchObject({
      most_missed: 5, longest_hunger: 4, unpaid_left: 7, unfunded_food_days: 1, town_wheat: 6, private_wheat: 50, spring_gap_kg: 1000,
      fill_bp: 3750, merchant_bp: { wheat: 2500, bread: 0, material: 0 }, assets: [10, 20, 30],
    });
    Object.assign(last, { private_wheat: 2000 });
    expect(summarize(diary, state, rules).spring_gap_kg).toBe(0);
    // 死んだ人の財産は数えない。
    b.died = 1;
    expect(summarize(diary, state, rules).assets).toEqual([20, 30, 30]);
  });

  it('needs a day', () => {
    expect(() => summarize(new Diary(rules), found().shard.state, rules)).toThrow('no day has ended');
  });
});
