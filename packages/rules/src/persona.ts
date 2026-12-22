// 人格・価値観・好み（human-model §5）。国籍・性別・モデル名は入力に持たない。

import { TRAITS, VALUES, type ExperienceKind, type HumanRules, type Trait, type ValueName } from './human-config.ts';
import { RuleInputError, idiv } from './int.ts';
import { clamp, lerpAt, sdiv } from './smath.ts';
import type { IntSource } from './weather.ts';

export type PerTrait = Readonly<Record<Trait, number>>;

/** 好みの順（乱数を引く順）。 */
export const PREFERENCES = ['patience', 'risk', 'positive_reciprocity', 'negative_reciprocity', 'altruism', 'trust'] as const;
export type Preference = (typeof PREFERENCES)[number];

export interface PersonaState {
  /** 動かない部分。人間が選んだ値との差もここに入る。 */
  readonly fixed: PerTrait;
  /** 体の 1 年ごとに入れ替わる部分。 */
  readonly moving: PerTrait;
  readonly experience: PerTrait;
  /** 一度でも受けた経験の種類。同じ種類は 2 度数えない。 */
  readonly seen: readonly ExperienceKind[];
  /** 次の年の変化で足す経験。 */
  readonly pending: readonly ExperienceKind[];
  readonly values: Readonly<Record<ValueName, number>>;
  readonly preferences: Readonly<Record<Preference, number>>;
}

const record = <K extends string>(keys: readonly K[], f: (k: K, i: number) => number): Record<K, number> => {
  const out = {} as Record<K, number>;
  keys.forEach((k, i) => (out[k] = f(k, i)));
  return out;
};

/** 平均 0・SD 10,000 の、正規分布に近い整数。必ず 12 回引く。 */
export function drawZ(rng: IntSource): number {
  let s = 0;
  for (let i = 0; i < 12; i++) s += rng.int(10000);
  return s - 59994;
}

/** 相関つきの 5 因子（SD 10,000）。 */
function drawTraits(rng: IntSource, h: HumanRules): Record<Trait, number> {
  const z = TRAITS.map(() => drawZ(rng));
  return record(TRAITS, (t) => sdiv(h.persona.factor_l[t].reduce((a, l, j) => a + l * (z[j] as number), 0), 10000));
}

const ageShift = (t: Trait, age: number, h: HumanRules): number => lerpAt(h.persona.age_curve[t], age);

export function traitsOn(p: PersonaState, age: number, h: HumanRules): PerTrait {
  const c = h.persona;
  return record(TRAITS, (t) => clamp(c.mean + p.fixed[t] + p.moving[t] + ageShift(t, age, h) + p.experience[t], c.min, c.max));
}

export type TraitStage = 1 | 2 | 3 | 4 | 5;

/** 表示の段。3 が中央。 */
export function traitStage(value: number, h: HumanRules): TraitStage {
  const inner = h.persona.choice_bounds.slice(1, 5);
  return (1 + inner.filter((x) => value >= x).length) as TraitStage;
}

/**
 * 人物を作る。人間は 5 因子のうち好きな数だけ段を選べる。
 * 乱数を引く回数は、選んだ数によらず同じ（因子 120 + 段の中 5 + 価値観 120 + 好み 72）。
 */
export function createPersona(rng: IntSource, age: number, choice: Readonly<Partial<Record<Trait, TraitStage>>>, h: HumanRules): PersonaState {
  const c = h.persona;
  const v1 = drawTraits(rng, h);
  const v2 = drawTraits(rng, h);
  const spot = record(TRAITS, () => rng.int(10000));
  const moving = record(TRAITS, (t) => sdiv(v2[t] * c.moving_sd, 10000));
  const fixed = record(TRAITS, (t) => {
    const stage = choice[t];
    if (stage === undefined) return sdiv(v1[t] * c.fixed_sd, 10000);
    const lo = c.choice_bounds[stage - 1];
    const hi = c.choice_bounds[stage];
    if (lo === undefined || hi === undefined) throw new RuleInputError(`bad trait stage: ${stage}`);
    // 見える値が選んだ段に入るように、入れ替わる部分と年齢の分を除いて動かない部分に入れる。
    return lo + idiv(spot[t] * (hi - lo), 10000) - c.mean - moving[t] - ageShift(t, age, h);
  });
  const values = record(VALUES, (k) => {
    const r = c.values[k];
    const zTrait = sdiv((fixed[r.trait] + moving[r.trait]) * 10000, c.sd);
    return clamp(c.mean + sdiv((r.rho * zTrait + r.rest * drawZ(rng)) * c.sd, 100000000), c.min, c.max);
  });
  const preferences = record(PREFERENCES, () => clamp(c.mean + sdiv(drawZ(rng) * c.sd, 10000), c.min, c.max));
  return { fixed, moving, experience: record(TRAITS, () => 0), seen: [], pending: [], values, preferences };
}

/** 確定した出来事による経験。値に効くのは次の年の変化から。 */
export function recordExperience(p: PersonaState, kind: ExperienceKind): PersonaState {
  if (p.seen.includes(kind)) return p;
  return { ...p, seen: [...p.seen, kind], pending: [...p.pending, kind] };
}

/** 体の 1 年ごとの変化。`bodyYears` が増えた回数だけ呼ぶ。必ず 60 回引く。 */
export function yearlyChange(p: PersonaState, rng: IntSource, h: HumanRules): PersonaState {
  const c = h.persona;
  const v = drawTraits(rng, h);
  const add = record(TRAITS, (t) => p.pending.reduce((a, k) => a + (c.experience[k].trait === t ? c.experience[k].delta : 0), 0));
  return {
    ...p,
    moving: record(TRAITS, (t) => sdiv(p.moving[t] * c.moving_keep_bp, 10000) + sdiv(v[t] * c.moving_noise_sd, 10000)),
    experience: record(TRAITS, (t) => clamp(p.experience[t] + add[t], -c.experience_cap, c.experience_cap)),
    pending: [],
  };
}
