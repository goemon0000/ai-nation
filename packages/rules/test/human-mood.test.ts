import { describe, expect, it } from 'vitest';
import {
  drawBase,
  eventEffect,
  livingEffect,
  needScore,
  needsOf,
  nextMood,
  satisfaction,
  type LifeEvent,
  type NeedFacts,
} from '../src/index.ts';
import { human, rng } from './helpers.ts';

const none: NeedFacts = { own_slots: 0, worked_slots: 0, kept_contracts: 0, due_contracts: 0, partners: 0 };
const middle = needsOf(none, human);
const effect = (events: LifeEvent[], day: number): number => eventEffect(events, day, human);

describe('satisfaction', () => {
  it('nothing known: the base', () => {
    expect(middle).toEqual({ autonomy: 5000, competence: 5000, relatedness: 5000 });
    const x = { base: 5000, events: [], consumption: 0n, median: 0n, needs: middle };
    expect(satisfaction(x, 0, human)).toBe(5000);
    expect(satisfaction({ ...x, base: 100, consumption: 0n, median: 1n }, 0, human)).toBe(0);
  });

  it('events fade to zero, only the latest of a kind counts', () => {
    const e: LifeEvent = { kind: 'bereavement', day: 0 };
    expect(effect([e], 10)).toBe(-720);
    expect(effect([e], 960)).toBe(0);
    expect(effect([e, { ...e, day: 5 }], 15)).toBe(-720);
    expect(effect([{ ...e, day: 5 }, e], 15)).toBe(-720);
    expect(() => effect([e], -1)).toThrow();
  });

  it('ongoing unemployment does not fade above the limit', () => {
    const e: LifeEvent = { kind: 'unemployment', day: 0, ongoing: true };
    expect([effect([e], 10), effect([e], 500)]).toEqual([-645, -300]);
    expect(effect([{ ...e, ongoing: false }], 500)).toBe(0);
  });

  it('living: 100 for each doubling, exact on powers of two, capped, symmetric', () => {
    const at = (a: bigint, b: bigint): number => livingEffect(a, b, human);
    expect([at(100n, 100n), at(200n, 100n), at(50n, 100n), at(400n, 100n)]).toEqual([0, 100, -100, 200]);
    expect([at(10n ** 20n, 1n), at(1n, 10n ** 20n), at(0n, 5n), at(5n, 0n)]).toEqual([300, -300, -300, 0]);
    for (const [a, b] of [[3n, 2n], [777n, 400n], [1001n, 1000n]] as const) {
      expect(at(a, b)).toBe(Math.trunc(100 * Math.log2(Number(a) / Number(b))));
      expect(at(b, a)).toBe(0 - at(a, b));
    }
  });

  it('needs: weighted, small, and absent days are not a loss', () => {
    const best = needsOf({ own_slots: 9, worked_slots: 9, kept_contracts: 3, due_contracts: 3, partners: 99 }, human);
    expect(best.autonomy).toBe(10000);
    expect(needScore(middle, human)).toBe(5000);
    const x = { base: 5000, events: [], consumption: 1n, median: 1n, needs: best };
    expect(satisfaction(x, 0, human)).toBe(5400);
    expect(() => needsOf({ ...none, own_slots: 2, worked_slots: 1 }, human)).toThrow();
  });

  it('base is drawn around 5,000', () => {
    const xs = Array.from({ length: 4000 }, (_, i) => drawBase(rng('base', i), human));
    expect(Math.abs(xs.reduce((a, b) => a + b, 0) / 4000 - 5000)).toBeLessThan(60);
  });
});

describe('mood', () => {
  it('30% stays, each kind counts once a day, and it is bounded', () => {
    expect(nextMood(1000, [], human)).toBe(300);
    expect(nextMood(-1000, [], human)).toBe(-300);
    expect(nextMood(0, ['hungry', 'hungry'], human)).toBe(nextMood(0, ['hungry'], human));
    let m = 0;
    for (let i = 0; i < 100; i++) {
      m = nextMood(m, ['bereavement', 'job_lost', 'promise_broken_to_me', 'hungry'], human);
      expect(m).toBeGreaterThanOrEqual(-10000);
    }
  });
});
