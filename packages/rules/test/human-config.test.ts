import { describe, expect, it } from 'vitest';
import { RulesConfigError, clamp, isqrt, lerpAt, parseHuman, sdiv, stepAt, type Table } from '../src/index.ts';
import { human, humanJson } from './helpers.ts';

const problems = (change: (j: any) => void): string => {
  const j = humanJson();
  change(j);
  try {
    parseHuman(j);
  } catch (e) {
    if (e instanceof RulesConfigError) return e.message;
    throw e;
  }
  return '';
};

describe('human.json', () => {
  it('starts with every switch off', () => {
    expect([human.body.enabled, human.mortality.enabled, human.skills.enabled]).toEqual([false, false, false]);
  });

  it('is frozen, and the input is left alone', () => {
    const j = humanJson();
    const h = parseHuman(j);
    expect(Object.isFrozen(h.body.bmr_by_age[0])).toBe(true);
    expect(Object.isFrozen(j.body)).toBe(false);
  });

  it('decay table is the rounded power of two', () => {
    human.relations.decay_table.forEach((x, r) => expect(x).toBe(Math.round(65536 * 2 ** (-r / 480))));
  });

  it('forgetting table goes from 1 to the floor', () => {
    const t = human.forget_keep_e9;
    expect(t[0]).toBe(1000000000);
    expect(t[1]).toBe(996000000);
    expect(t.at(-1)).toBe(500000000);
    expect(t.length).toBe(174);
  });

  it.each<[string, (j: any) => void, string]>([
    ['unknown key', (j) => (j.body.extra = 1), '/body/extra'],
    ['fraction', (j) => (j.body.kcal_per_bread = 1.5), '/body/kcal_per_bread'],
    ['x order', (j) => j.body.bmr_by_age.reverse(), 'body.bmr_by_age'],
    ['step table without 0', (j) => j.body.slots_by_loss_bp.shift(), 'body.slots_by_loss_bp'],
    ['slots go up', (j) => (j.body.slots_by_fast_days[1][1] = 33), 'body.slots_by_fast_days'],
    ['weak work', (j) => (j.body.work_met100.office = 129), 'body.work_met100'],
    ['refeed end', (j) => (j.body.refeed[0].need_bp[6] = 9999), 'body.refeed'],
    ['correlation row', (j) => (j.persona.factor_l.openness[4] = 9000), 'persona.factor_l.openness'],
    ['row length', (j) => j.persona.factor_l.agreeableness.push(0), 'persona.factor_l.agreeableness must have 3'],
    ['value row', (j) => (j.persona.values.power.rest = 1), 'persona.values.power'],
    ['spread', (j) => (j.persona.moving_sd = 100), 'fixed_sd and moving_sd'],
    ['event never ends', (j) => j.mood.events.birth.pop(), 'mood.events.birth'],
    ['decay order', (j) => (j.relations.decay_table[5] = 65536), 'relations.decay_table'],
    ['decay length', (j) => j.relations.decay_table.pop(), '/relations/decay_table'],
    ['half life', (j) => (j.promises.half_life_days = 100), 'half life of promises'],
    ['ageing changed, table not', (j) => (j.mortality.body_years_per_game_year = 10), 'gen-mortality.mjs'],
    ['an age missing', (j) => j.mortality.natural.ppb_by_age.pop(), '/mortality/natural/ppb_by_age'],
    ['starvation over 100%', (j) => (j.mortality.starvation_bp_by_loss_bp.at(-1)[1] = 10001), 'starvation_bp'],
  ])('rejects: %s', (_name, change, message) => {
    expect(problems(change)).toContain(message);
  });
});

describe('signed integer helpers', () => {
  it('sdiv cuts toward zero and never gives -0', () => {
    expect([sdiv(7, 2), sdiv(-7, 2), sdiv(-6, 2)]).toEqual([3, -3, -3]);
    expect(Object.is(sdiv(-1, 2), 0)).toBe(true);
    expect(() => sdiv(1, 0)).toThrow();
    expect(() => sdiv(0.5, 1)).toThrow();
  });

  it('isqrt is the exact floor', () => {
    for (const n of [0, 1, 2, 3, 4, 15, 16, 17, 99999999, 100000000, Number.MAX_SAFE_INTEGER]) {
      const x = BigInt(isqrt(n));
      expect(x * x <= BigInt(n) && (x + 1n) * (x + 1n) > BigInt(n)).toBe(true);
    }
  });

  it('tables: edges, inside, outside', () => {
    const t: Table = [
      [0, 100],
      [10, 0],
      [20, 50],
    ];
    expect([lerpAt(t, -5), lerpAt(t, 5), lerpAt(t, 10), lerpAt(t, 15), lerpAt(t, 99)]).toEqual([100, 50, 0, 25, 50]);
    expect([stepAt(t, 0), stepAt(t, 9), stepAt(t, 10), stepAt(t, 99)]).toEqual([100, 100, 0, 50]);
    expect(() => stepAt(t, -1)).toThrow();
    expect(clamp(5, 0, 3)).toBe(3);
  });
});
