import { readFileSync } from 'node:fs';
import { DAYS_PER_YEAR } from '@ai-nation/core';
import { describe, expect, it } from 'vitest';
import {
  addWork,
  ageOn,
  bodySlots,
  breadShortage,
  closeBodyDay,
  createBody,
  eat,
  efficiencyBp,
  infectionPpb,
  lossBp,
  mortalityCause,
  naturalDeathPpb,
  parseHuman,
  stepAt,
  workMetMin,
  DEATH_CAUSES,
  type BodyState,
  type DeathCause,
  type HumanRules,
  type IntSource,
  type WorkKind,
} from '../src/index.ts';
import { human, humanJson, rng } from './helpers.ts';

const withDeath = (): HumanRules => {
  const j = humanJson();
  j.mortality.enabled = true;
  return parseHuman(j);
};
/** 30〜49 歳（基礎代謝 1,370）で、試験の間に年齢の段をまたがない人。 */
const adult = (): BodyState => createBody(30, 0, human);

interface Run {
  body: BodyState;
  breads: number;
  maxLoss: number;
}
function live(days: number, kind: WorkKind | null, supply: number, h = human, start = adult()): Run {
  let body = start;
  let breads = 0;
  let maxLoss = 0;
  for (let d = 0; d < days; d++) {
    if (kind !== null) body = addWork(body, 480, kind, h);
    const r = eat(body, supply, 0, d, h);
    breads += r.eaten;
    body = closeBodyDay(r.body, d, h).body;
    maxLoss = Math.max(maxLoss, body.loss_milli_bp);
  }
  return { body, breads, maxLoss };
}

describe('daily need', () => {
  it.each<[WorkKind | null, number, number]>([
    [null, 1969, 0.82],
    ['office', 2060, 0.86],
    ['mill_bake', 2745, 1.14],
    ['carpentry', 2827, 1.18],
    ['farm', 2964, 1.23],
    ['farm_heavy', 3786, 1.58],
  ])('%s: %i kcal, %f breads a day, and no loss with enough bread', (kind, need, perDay) => {
    const b = kind === null ? adult() : addWork(adult(), 480, kind, human);
    expect(closeBodyDay(b, 0, human).need).toBe(need);
    const r = live(200, kind, 2);
    expect(r.maxLoss).toBe(0);
    expect(Math.abs(r.breads / 200 - perDay)).toBeLessThan(0.011);
  });

  it('eats no more than needed, no more than two, and only what is held', () => {
    expect(eat(adult(), 5, 0, 0, human).eaten).toBe(1);
    const planned = workMetMin(480, 'farm_heavy', human);
    const first = eat(adult(), 5, planned, 0, human);
    expect(first.eaten).toBe(2);
    expect(eat(first.body, 5, planned, 0, human).eaten).toBe(0);
    expect(eat(adult(), 1, planned, 0, human).eaten).toBe(1);
    expect(eat(adult(), 0, planned, 0, human)).toEqual({ body: adult(), eaten: 0 });
  });

  it('a morning meal can be topped up after more work appears', () => {
    const morning = eat(adult(), 5, 0, 0, human);
    const evening = eat(addWork(morning.body, 480, 'farm', human), 4, 0, 0, human);
    expect([morning.eaten, evening.eaten]).toEqual([1, 1]);
  });

  it('splitting the same work changes nothing', () => {
    let split = adult();
    for (let i = 0; i < 32; i++) split = addWork(split, 15, 'farm', human);
    expect(split).toEqual(addWork(adult(), 480, 'farm', human));
    expect(() => addWork(adult(), 1441, 'farm', human)).toThrow();
  });

  it('relief counts the missing breads from the day before', () => {
    expect(breadShortage(adult(), 0, human)).toBe(1);
    expect(breadShortage(adult(), 1, human)).toBe(0);
    const farmer = closeBodyDay(addWork(adult(), 480, 'farm', human), 0, human).body;
    expect([0, 1, 2, 3].map((n) => breadShortage(farmer, n, human))).toEqual([2, 1, 0, 0]);
  });
});

describe('hunger and recovery', () => {
  it('a small daily shortage is not lost to rounding', () => {
    let b = adult();
    for (let d = 0; d < 100; d++) b = closeBodyDay({ ...b, energy_kcal: 1969 - 48 }, d, human).body;
    expect(b.loss_milli_bp).toBe(100 * 1218);
    expect(b.fast_days).toBe(0);
  });

  it('slots follow the worst of the tables', () => {
    const at = (fast_days: number, bp: number): number => bodySlots({ ...adult(), fast_days, loss_milli_bp: bp * 1000 }, human);
    expect([0, 3, 4, 7, 8, 14, 15, 30, 31].map((d) => at(d, 0))).toEqual([32, 32, 24, 24, 16, 16, 8, 8, 0]);
    expect([999, 1000, 1500, 2000, 2999, 3000].map((l) => at(0, l))).toEqual([32, 24, 16, 8, 8, 0]);
    expect(at(4, 2000)).toBe(8);
    expect(bodySlots(adult(), human, 5)).toBe(5);
  });

  it('refeeding starts on eating, grows for 7 days, and blocks recovery', () => {
    let b = live(14, null, 0).body;
    const lost = b.loss_milli_bp;
    expect([b.fast_days, lost]).toEqual([14, 14 * 50000]);
    expect(eat(b, 0, 0, 14, human).body.refeed).toBeNull();
    const needs: number[] = [];
    for (let d = 14; d < 21; d++) {
      const day = closeBodyDay(eat(b, 2, 0, d, human).body, d, human);
      needs.push(day.need);
      b = day.body;
      expect(b.loss_milli_bp).toBe(lost);
    }
    expect(needs).toEqual([1250, 2708, 4167, 5625, 7083, 8542, 10000].map((bp) => Math.floor((1370 * 207000 * bp) / 144000 / 10000)));
    expect(b.refeed).toBeNull();
    expect(closeBodyDay(eat(b, 2, 0, 21, human).body, 21, human).body.loss_milli_bp).toBe(lost - 25000);
  });

  it('refeeding waits on days without food and keeps the heavier stage', () => {
    let b = live(14, null, 0).body;
    b = closeBodyDay(eat(b, 1, 0, 14, human).body, 14, human).body;
    expect(b.refeed).toEqual({ stage: 2, left: 6 });
    b = { ...b, energy_kcal: 0 };
    for (let d = 15; d < 20; d++) b = closeBodyDay(b, d, human).body;
    expect([b.fast_days, b.refeed]).toEqual([5, { stage: 2, left: 6 }]);
    expect(eat(b, 1, 0, 20, human).body.refeed).toEqual({ stage: 2, left: 7 });
  });

  it('with death off, loss stops at 3,000 and no one dies', () => {
    const { body } = live(200, null, 0);
    expect(lossBp(body)).toBe(3000);
    const zero = { int: () => 0 };
    const all = { accident: zero, starvation: zero, sickness: zero, natural: zero };
    const risk = { accident_ppb: 1000000000, sickness_ppb: 1000000000, natural_ppb: 1000000000 };
    expect(mortalityCause(closeBodyDay(body, 200, human), risk, all, human)).toBeNull();
  });
});

describe('work and age', () => {
  it('efficiency: 9,687 for 32 slots every day, and no division by zero', () => {
    const eff = (perDay: number): number => efficiencyBp({ work_min7: Array(7).fill(perDay) }, human);
    expect([eff(0), eff(420), eff(480)]).toEqual([10000, 10000, 9687]);
    for (let m = 435; m <= 1440; m += 15) expect(eff(m)).toBeLessThanOrEqual(eff(m - 15));
    expect(eff(1440)).toBeGreaterThanOrEqual(0);
  });

  it('five body years pass in one game year', () => {
    const b = createBody(20, 100, human);
    expect([100, 123, 124, 219, 220].map((d) => ageOn(b, d, human))).toEqual([20, 20, 21, 24, 25]);
    expect(() => ageOn(b, 99, human)).toThrow();
    expect(() => createBody(0, 0, human)).toThrow();
  });
});

describe('death', () => {
  const h = withDeath();
  const noRisk = { accident_ppb: 0, sickness_ppb: 0, natural_ppb: 0 };
  const same = (s: IntSource): Record<DeathCause, IntSource> => ({ accident: s, starvation: s, sickness: s, natural: s });

  it('full fasting: 95 / 50 / 5% alive near day 53 / 65 / 74', () => {
    let b = createBody(30, 0, h);
    let alive = 1;
    const reached: number[] = [];
    for (let d = 0; d < 80; d++) {
      b = closeBodyDay(b, d, h).body;
      alive *= 1 - stepAt(h.mortality.starvation_bp_by_loss_bp, lossBp(b)) / 10000;
      if (reached.length < 3 && alive <= ([0.95, 0.5, 0.05][reached.length] as number)) reached.push(d + 1);
    }
    [53, 65, 74].forEach((d, i) => expect(Math.abs((reached[i] as number) - d)).toBeLessThanOrEqual(1));
    expect(alive).toBe(0);
  });

  it('the table is what mortalityCause uses', () => {
    const closed = { body: { ...createBody(30, 0, h), loss_milli_bp: 3000000 }, need: 100, intake: 0 };
    const at = (n: number): DeathCause | null => mortalityCause(closed, noRisk, same({ int: () => n }), h);
    expect([at(79999999), at(80000000)]).toEqual(['starvation', null]);
    expect(mortalityCause({ ...closed, intake: 100 }, noRisk, same({ int: () => 0 }), h)).toBeNull();
  });

  it('first cause in the fixed order wins; always four draws', () => {
    const closed = { body: { ...createBody(30, 0, h), loss_milli_bp: 4000000 }, need: 100, intake: 0 };
    let draws = 0;
    const s = same({ int: () => (draws++, 0) });
    const risk = { accident_ppb: 1, sickness_ppb: 1, natural_ppb: 1 };
    expect(mortalityCause(closed, risk, s, h)).toBe(DEATH_CAUSES[0]);
    expect(mortalityCause(closed, { ...risk, accident_ppb: 0 }, s, h)).toBe('starvation');
    expect(mortalityCause({ ...closed, intake: 100 }, { ...risk, accident_ppb: 0 }, s, h)).toBe('sickness');
    expect(mortalityCause({ ...closed, intake: 100 }, noRisk, s, h)).toBeNull();
    expect(mortalityCause(closed, risk, s, human)).toBeNull();
    expect(draws).toBe(20);
    expect(mortalityCause(closed, noRisk, same(rng('death')), h)).toBe('starvation');
  });

  it('infection is 1 - (1 - p)^n over places', () => {
    expect(infectionPpb([])).toBe(0);
    expect(infectionPpb([{ p_bp: 10000, infected: 1 }])).toBe(1000000000);
    expect(infectionPpb([{ p_bp: 100, infected: 0 }])).toBe(0);
    const list = [
      { p_bp: 100, infected: 13 },
      { p_bp: 25, infected: 700 },
    ];
    expect(Math.abs(infectionPpb(list) - (1 - 0.99 ** 13 * 0.9975 ** 700) * 1e9)).toBeLessThanOrEqual(1);
    expect(infectionPpb([...list].reverse())).toBe(infectionPpb(list));
  });
});

describe('老病の率', () => {
  const life = JSON.parse(readFileSync(new URL('../../../data/life-table-ja-2024.json', import.meta.url), 'utf8')) as {
    yearly_e6_by_age: number[];
  };
  const years = human.mortality.body_years_per_game_year;

  it('表は、生命表と年を取る速さから作った物のまま（違ったら node scripts/gen-mortality.mjs）', () => {
    const made = life.yearly_e6_by_age.map((q) => Math.round((1 - (1 - q / 1e6) ** (years / DAYS_PER_YEAR)) * 1e9));
    // べき乗の引き算で落ちる桁の分だけ、1 のずれを許す。
    human.mortality.natural.ppb_by_age.forEach((x, age) => expect(Math.abs(x - (made[age] as number)), `${age} 歳`).toBeLessThanOrEqual(1));
    expect(made.length).toBe(106);
  });

  it('研究メモ（lit-body §3.4）で別に計算した値と同じ', () => {
    expect(years).toBe(5);
    expect([0, 10, 20, 40, 60, 80, 100].map((a) => naturalDeathPpb(a, human))).toEqual([
      75900, 2917, 14586, 32095, 195439, 1516791, 18889959,
    ]);
  });

  it('1 日ずつ引くと、平均の一生は元の表の平均余命（男 81.09・女 87.13）の間になる', () => {
    let alive = 1;
    let lived = 0;
    for (let day = 0; alive > 1e-9; day++) {
      alive *= 1 - naturalDeathPpb(ageOn({ age_at_creation: 0, created_day: 0 }, day, human), human) / 1e9;
      lived += alive;
    }
    const age = (lived * years) / DAYS_PER_YEAR;
    expect(age).toBeGreaterThan(83.5);
    expect(age).toBeLessThan(84.7);
  });

  it('大人の率は歳とともに上がり、105 歳から上は同じ', () => {
    for (let a = 30; a < 105; a++) expect(naturalDeathPpb(a + 1, human)).toBeGreaterThan(naturalDeathPpb(a, human));
    expect(naturalDeathPpb(140, human)).toBe(naturalDeathPpb(105, human));
    expect(() => naturalDeathPpb(-1, human)).toThrow();
  });
});
