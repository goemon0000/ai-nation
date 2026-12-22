import { describe, expect, it } from 'vitest';
import {
  TRAITS,
  VALUES,
  createPersona,
  drawCreatedAge,
  recordExperience,
  traitStage,
  traitsOn,
  yearlyChange,
  type IntSource,
  type PersonaState,
  type TraitStage,
} from '../src/index.ts';
import { human, rng, sum } from './helpers.ts';

const mean = (xs: readonly number[]): number => sum(xs) / xs.length;
const sd = (xs: readonly number[]): number => {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
};
const corr = (a: readonly number[], b: readonly number[]): number => {
  const [ma, mb] = [mean(a), mean(b)];
  return mean(a.map((x, i) => (x - ma) * ((b[i] as number) - mb))) / sd(a) / sd(b);
};
const counting = (n: number): IntSource & { count: number } => {
  const r = rng('persona', n);
  return {
    count: 0,
    int(k: number) {
      this.count++;
      return r.int(k);
    },
  };
};

const people: PersonaState[] = Array.from({ length: 40000 }, (_, i) => createPersona(rng('persona', i), 30, {}, human));
const raw = (t: (typeof TRAITS)[number]): number[] => people.map((p) => p.fixed[t] + p.moving[t]);

describe('creation', () => {
  it('mean, spread, and correlations match the design', () => {
    const cols = TRAITS.map(raw);
    const rows = TRAITS.map((t) => human.persona.factor_l[t].map((x) => x / 10000));
    cols.forEach((x, i) => {
      expect(Math.abs(mean(x))).toBeLessThan(30);
      expect(Math.abs(sd(x) - 1500)).toBeLessThan(30);
      for (let j = 0; j < i; j++) {
        const want = sum((rows[j] as number[]).map((l, k) => l * ((rows[i] as number[])[k] as number)));
        expect(Math.abs(corr(x, cols[j] as number[]) - want)).toBeLessThan(0.02);
      }
    });
  });

  it('values lean on their trait', () => {
    for (const v of VALUES) {
      const { trait, rho } = human.persona.values[v];
      const xs = people.map((p) => p.values[v]);
      expect(Math.abs(corr(xs, raw(trait)) - rho / 10000)).toBeLessThan(0.02);
      expect(Math.abs(mean(xs) - 5000)).toBeLessThan(30);
      expect(xs.every((x) => x >= 500 && x <= 9500)).toBe(true);
    }
  });

  it('same seed, same person; the age part is zero at 30', () => {
    expect(createPersona(rng('persona', 0), 30, {}, human)).toEqual(people[0]);
    const p = people[0] as PersonaState;
    for (const t of TRAITS) expect(traitsOn(p, 30, human)[t]).toBe(5000 + p.fixed[t] + p.moving[t]);
  });

  it('a chosen stage is the stage shown, at every age, with the same number of draws', () => {
    for (const age of [20, 45, 80]) {
      for (let i = 0; i < 200; i++) {
        const stage = ((i % 5) + 1) as TraitStage;
        const free = counting(i);
        createPersona(free, age, {}, human);
        const r = counting(i);
        const p = createPersona(r, age, { stability: stage, openness: stage }, human);
        expect(traitStage(traitsOn(p, age, human).stability, human)).toBe(stage);
        expect(traitStage(traitsOn(p, age, human).openness, human)).toBe(stage);
        expect(r.count).toBe(free.count);
      }
    }
    expect(() => createPersona(rng('persona'), 30, { stability: 6 as TraitStage }, human)).toThrow();
  });

  it('created age stays in range', () => {
    const ages = Array.from({ length: 2000 }, (_, i) => drawCreatedAge(rng('age', i), human));
    expect([Math.min(...ages), Math.max(...ages)]).toEqual([20, 45]);
  });
});

const atEdge = (ps: readonly PersonaState[], age: number, t: (typeof TRAITS)[number]): number =>
  ps.filter((p) => [500, 9500].includes(traitsOn(p, age, human)[t])).length / ps.length;

describe('yearly change', () => {
  it('after 50 years the spread is the same and few sit on the edges', () => {
    let some = people.slice(0, 4000);
    for (let y = 0; y < 50; y++) some = some.map((p, i) => yearlyChange(p, rng(`drift${y}`, i), human));
    for (const t of TRAITS) {
      const xs = some.map((p) => p.fixed[t] + p.moving[t]);
      expect(Math.abs(sd(xs) - 1500)).toBeLessThan(75);
      // 年齢の分を足す前（30 歳は 0）で 1% 未満。
      expect(atEdge(some, 30, t)).toBeLessThan(0.01);
    }
    // 年を取ると情緒安定の平均が 6,750 まで上がるので、上限に届く人は 3% ほどに増える。
    expect(atEdge(some, 80, 'stability')).toBeLessThan(0.05);
  });

  it('a chosen trait survives the first change', () => {
    const before = Array.from({ length: 500 }, (_, i) => createPersona(rng('persona', i), 30, { extraversion: 5 }, human));
    const after = before.map((p, i) => yearlyChange(p, rng('drift', i), human));
    const x = (ps: PersonaState[]): number => mean(ps.map((p) => traitsOn(p, 30, human).extraversion));
    expect(Math.abs(x(before) - x(after))).toBeLessThan(150);
  });

  it('experience counts once, from the next change, within the cap', () => {
    const p = people[1] as PersonaState;
    const one = recordExperience(p, 'first_job');
    expect(traitsOn(one, 30, human)).toEqual(traitsOn(p, 30, human));
    expect(recordExperience(one, 'first_job')).toBe(one);
    const next = yearlyChange(one, rng('drift'), human);
    expect(next.experience.conscientiousness).toBe(414);
    expect(next.pending).toEqual([]);
    expect(recordExperience(next, 'first_job')).toBe(next);
    const both = yearlyChange(recordExperience(next, 'unemployment'), rng('drift', 1), human);
    expect(both.experience.conscientiousness).toBe(414 - 87);
    expect(both.fixed).toEqual(p.fixed);
  });
});
