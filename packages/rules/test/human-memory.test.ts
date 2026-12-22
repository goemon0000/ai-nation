import { describe, expect, it } from 'vitest';
import { NO_CUE, countUse, importance, recall, recency, relevance, type MemoryItem } from '../src/index.ts';
import { human } from './helpers.ts';

const item = (event_id: string, day: number, over: Partial<MemoryItem> = {}): MemoryItem => ({
  event_id,
  day,
  kind: 'daily_trade',
  person: event_id,
  contract: null,
  org: null,
  good: null,
  place: null,
  amount: 0n,
  assets: 0n,
  uses: 1,
  last_used_day: day,
  ...over,
});
const ids = (items: MemoryItem[], today: number, cue = NO_CUE): string[] => recall(items, cue, today, human).map((x) => x.item.event_id);

describe('points', () => {
  it('recency falls with days and rises with use', () => {
    const at = (day: number, uses = 1, last = day): number => recency({ day, uses, last_used_day: last }, 100);
    expect([at(100), at(97), at(1)]).toEqual([10000, 5000, 1000]);
    expect(at(1, 2)).toBeGreaterThan(at(1));
    expect(at(100, 50)).toBe(10000);
    expect(() => at(100, 1, 99)).toThrow();
    expect(() => at(100, 0)).toThrow();
  });

  it('importance adds the share of the assets, up to 3,000', () => {
    const at = (amount: bigint, assets: bigint): number => importance({ kind: 'daily_trade', amount, assets }, human);
    const k = human.memory.kind_points.daily_trade;
    expect([at(0n, 0n), at(50n, 100n), at(100n, 100n), at(10n ** 25n, 1n), at(5n, 0n)]).toEqual([k, k + 1500, k + 3000, k + 3000, k + 3000]);
    expect(importance({ kind: 'death', amount: 9n, assets: 1n }, human)).toBeLessThanOrEqual(10000);
  });

  it('relevance: contract and organisation count once', () => {
    const m = item('a', 0, { person: 'p', contract: 'c', org: 'o', good: 'bread', place: 'x' });
    expect(relevance(m, NO_CUE, human)).toBe(0);
    expect(relevance(m, { persons: ['p'], contracts: ['c'], orgs: ['o'], goods: ['bread'], places: ['x'] }, human)).toBe(10000);
    expect(relevance(item('b', 0, { person: null }), { ...NO_CUE, persons: ['p'] }, human)).toBe(0);
  });
});

describe('recall', () => {
  it('gives five, in the order of points, whatever the input order', () => {
    const items = Array.from({ length: 20 }, (_, i) => item(`e${String(i).padStart(2, '0')}`, 80 + i));
    expect(ids(items, 100)).toEqual(['e19', 'e18', 'e17', 'e16', 'e15']);
    expect(ids([...items].reverse(), 100)).toEqual(ids(items, 100));
    expect(ids([], 100)).toEqual([]);
  });

  it('ties go to the smaller id', () => {
    expect(ids(['c', 'a', 'b'].map((x) => item(x, 5)), 10)).toEqual(['a', 'b', 'c']);
  });

  it('one place is for something old and important', () => {
    const fresh = Array.from({ length: 10 }, (_, i) => item(`n${i}`, 100, { kind: 'first_job', uses: 9 }));
    const old = item('old', 0, { kind: 'death' });
    expect(ids([...fresh, old], 100)).toContain('old');
    expect(ids([...fresh, item('small', 0)], 100)).not.toContain('small');
    expect(ids([...fresh, { ...old, day: 80, last_used_day: 80 }], 100)).not.toContain('old');
  });

  it('at most two of the same person and kind', () => {
    const same = Array.from({ length: 6 }, (_, i) => item(`s${i}`, 100, { person: 'p' }));
    expect(ids([...same, item('x', 1)], 100)).toEqual(['s0', 's1', 'x']);
  });
});

describe('use', () => {
  const m = item('a', 0, { person: 'p', good: 'bread', org: 'o', place: 'x' });
  it('counts once a day, only when the action is about the same thing', () => {
    const cue = { ...NO_CUE, persons: ['p'] };
    const used = countUse(m, cue, 3);
    expect([used.uses, used.last_used_day]).toEqual([2, 3]);
    expect(countUse(used, cue, 3)).toBe(used);
    expect(countUse(m, { ...NO_CUE, orgs: ['o'], places: ['x'] }, 3)).toBe(m);
    expect(countUse(m, { ...NO_CUE, goods: ['bread'] }, 1).uses).toBe(2);
  });
});
