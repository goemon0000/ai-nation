// 人物の数字の設定（docs/spec/human-model-impl.md）。経済・時間の設定とは別に読む。

import { Type, type Static } from '@sinclair/typebox';
import { RulesConfigError } from './config.ts';
import { idiv } from './int.ts';
import { Bp, MAX_SAFE, Nat, Pos, deepFreeze, obj, schemaProblems, type DeepReadonly } from './schema.ts';
import type { Table } from './smath.ts';

const Int = Type.Integer({ minimum: -MAX_SAFE, maximum: MAX_SAFE });
/** 0 か、名前どおり負の点もある小さな数。 */
const Points = Type.Integer({ minimum: -10000, maximum: 10000 });
const Rows = Type.Array(Type.Tuple([Int, Int]), { minItems: 1 });

/** 因子の順。相関の行列の行の順で、乱数を引く順でもある。 */
export const TRAITS = ['stability', 'conscientiousness', 'agreeableness', 'extraversion', 'openness'] as const;
export type Trait = (typeof TRAITS)[number];
const TraitName = Type.Union(TRAITS.map((t) => Type.Literal(t)));
const perTrait = <T extends typeof Rows | ReturnType<typeof Type.Array<typeof Int>>>(t: T) =>
  obj({ stability: t, conscientiousness: t, agreeableness: t, extraversion: t, openness: t });

/** 価値観の順（乱数を引く順）。 */
export const VALUES = [
  'benevolence',
  'self_direction',
  'power',
  'universalism',
  'security',
  'stimulation',
  'achievement',
  'tradition',
  'conformity',
  'hedonism',
] as const;
export type ValueName = (typeof VALUES)[number];
const ValueRow = obj({ trait: TraitName, rho: Points, rest: Points });

export const HumanJson = obj({
  ruleset: Type.Literal('first-town/human'),
  spec_version: Type.String({ minLength: 1 }),
  body: obj({
    enabled: Type.Boolean(),
    kcal_per_bread: Pos,
    breads_per_day_max: Pos,
    energy_carry_max_kcal: Nat,
    bmr_by_age: Rows,
    idle_met_minutes: Pos,
    displaced_met100: Nat,
    work_met100: obj({ farm: Pos, farm_heavy: Pos, mill_bake: Pos, build: Pos, carpentry: Pos, office: Pos }),
    loss_milli_per_fast_day: Pos,
    recovery_milli_per_day: Pos,
    loss_milli_cap_without_death: Pos,
    slots_by_fast_days: Rows,
    slots_by_loss_bp: Rows,
    refeed: Type.Array(
      obj({ from_fast_days: Pos, need_bp: Type.Array(Type.Integer({ minimum: 1, maximum: 10000 }), { minItems: 1 }) }),
      { minItems: 1 },
    ),
    overwork: obj({ slot_minutes: Pos, knee_slots: Pos, divisor: Pos }),
  }),
  mortality: obj({
    enabled: Type.Boolean(),
    body_years_per_game_year: Pos,
    created_age_min: Pos,
    created_age_max: Pos,
    starvation_bp_by_loss_bp: Rows,
    /** 老病の 1 日の率（ppb）。位置が歳で、最後は 105 歳以上。scripts/gen-mortality.mjs が作る。 */
    natural: obj({
      body_years_per_game_year: Pos,
      ppb_by_age: Type.Array(Type.Integer({ minimum: 1, maximum: 1000000000 }), { minItems: 106, maxItems: 106 }),
    }),
  }),
  skills: obj({
    enabled: Type.Boolean(),
    speed_bp_by_practice: Rows,
    forget_grace_days: Nat,
    forget_keep_bp_per_day: Type.Integer({ minimum: 1, maximum: 9999 }),
    forget_floor_bp: Type.Integer({ minimum: 1, maximum: 10000 }),
  }),
  persona: obj({
    mean: Nat,
    sd: Pos,
    min: Nat,
    max: Nat,
    factor_l: perTrait(Type.Array(Int, { minItems: 1, maxItems: 5 })),
    fixed_sd: Pos,
    moving_sd: Pos,
    moving_keep_bp: Bp,
    moving_noise_sd: Nat,
    age_curve: perTrait(Rows),
    choice_bounds: Type.Array(Nat, { minItems: 6, maxItems: 6 }),
    experience: obj({
      first_job: obj({ trait: TraitName, delta: Points }),
      unemployment: obj({ trait: TraitName, delta: Points }),
    }),
    experience_cap: Nat,
    values: obj({
      benevolence: ValueRow,
      self_direction: ValueRow,
      power: ValueRow,
      universalism: ValueRow,
      security: ValueRow,
      stimulation: ValueRow,
      achievement: ValueRow,
      tradition: ValueRow,
      conformity: ValueRow,
      hedonism: ValueRow,
    }),
  }),
  mood: obj({
    base_mean: Nat,
    base_sd: Nat,
    event_sd: Nat,
    events: obj({ unemployment: Rows, bereavement: Rows, marriage: Rows, birth: Rows }),
    unemployment_ongoing_max: Points,
    living_per_doubling: Nat,
    living_cap: Nat,
    need_weights: obj({ autonomy: Nat, competence: Nat, relatedness: Nat }),
    need_divisor: Pos,
    need_cap: Nat,
    relatedness_by_partners: Rows,
    mood_keep_bp: Type.Integer({ minimum: 0, maximum: 9999 }),
    mood_points: obj({
      contract_made: Points,
      promise_kept_to_me: Points,
      promise_broken_to_me: Points,
      hungry: Points,
      job_got: Points,
      job_lost: Points,
      bereavement: Points,
      marriage: Points,
      birth: Points,
    }),
  }),
  relations: obj({
    half_life_days: obj({ friend: Pos, family: Pos }),
    gain_minutes: Pos,
    tiers: Rows,
    max_friends: Pos,
    pair_minutes_per_day: Pos,
    pairs_per_day: Pos,
    total_minutes_per_day: Pos,
    copresence_divisor: Pos,
    decay_table: Type.Array(Type.Integer({ minimum: 1, maximum: 65536 }), { minItems: 480, maxItems: 480 }),
  }),
  promises: obj({
    half_life_days: Pos,
    max_weight: Pos,
    bucket_days: Pos,
    buckets: Pos,
    window_weight_max: Pos,
    prior_kept_milli: Nat,
    prior_total_milli: Pos,
    reputation_people: Nat,
    reputation_cap_milli: Nat,
  }),
  memory: obj({
    slots: Pos,
    same_pair_kind_max: Pos,
    old_days: Nat,
    old_importance_min: Nat,
    amount_points_max: Nat,
    relevance: obj({ person: Nat, contract_or_org: Nat, good: Nat, place: Nat }),
    kind_points: obj({
      death: Nat,
      marriage: Nat,
      birth: Nat,
      bankruptcy: Nat,
      convicted: Nat,
      elected: Nat,
      contract_breach: Nat,
      dismissal: Nat,
      first_job: Nat,
      contract_made: Nat,
      large_trade: Nat,
      daily_trade: Nat,
    }),
  }),
});
export type HumanJson = Static<typeof HumanJson>;

export type HumanRules = DeepReadonly<HumanJson> & {
  /** 忘れた日数 → 残る割合（÷10^9）。最後の行で下限の割合に届く。 */
  readonly forget_keep_e9: readonly number[];
};

export type WorkKind = keyof HumanJson['body']['work_met100'];
export type ExperienceKind = keyof HumanJson['persona']['experience'];

/** 二乗の和が 10^8（÷10000 の単位ベクトル）に近いか。ずれは 0.1% まで。 */
function nearUnit(xs: readonly number[], target = 100000000): boolean {
  const d = xs.reduce((a, x) => a + x * x, 0) - target;
  return (d < 0 ? -d : d) <= idiv(target, 1000);
}

function crossCheck(h: HumanJson): string[] {
  const bad: string[] = [];
  const check = (ok: boolean, msg: string): void => {
    if (!ok) bad.push(msg);
  };
  const ascending = (t: Table, name: string): void => {
    check(t.every((p, i) => i === 0 || p[0] > (t[i - 1] as readonly [number, number])[0]), `${name}: x must strictly increase`);
  };
  const monotone = (t: Table, dir: 1 | -1, name: string): void => {
    check(t.every((p, i) => i === 0 || (p[1] - (t[i - 1] as readonly [number, number])[1]) * dir >= 0), `${name}: y must be monotone`);
  };
  const fromZero = (t: Table, name: string): void => check(t[0]?.[0] === 0, `${name}: must start at 0`);

  const b = h.body;
  ascending(b.bmr_by_age, 'body.bmr_by_age');
  check(b.bmr_by_age.every((r) => r[1] > 0), 'body.bmr_by_age must be positive');
  check(Object.values(b.work_met100).every((m) => m >= b.displaced_met100), 'body.work_met100 must not be below displaced_met100');
  for (const k of ['slots_by_fast_days', 'slots_by_loss_bp'] as const) {
    ascending(b[k], `body.${k}`);
    fromZero(b[k], `body.${k}`);
    monotone(b[k], -1, `body.${k}`);
    check(b[k].every((r) => r[1] >= 0), `body.${k} must not be negative`);
  }
  check(b.refeed.every((r, i) => i === 0 || r.from_fast_days > (b.refeed[i - 1] as typeof r).from_fast_days), 'body.refeed must be in ascending order');
  check(b.refeed.every((r) => r.need_bp.length === b.refeed[0]?.need_bp.length), 'body.refeed stages must have the same length');
  check(b.refeed.every((r) => r.need_bp.at(-1) === 10000), 'body.refeed must end at 10000');

  const m = h.mortality;
  check(m.created_age_min <= m.created_age_max, 'mortality.created_age_min > created_age_max');
  check(m.created_age_min >= (b.bmr_by_age[0]?.[0] ?? 0), 'mortality.created_age_min is below body.bmr_by_age');
  ascending(m.starvation_bp_by_loss_bp, 'mortality.starvation_bp_by_loss_bp');
  fromZero(m.starvation_bp_by_loss_bp, 'mortality.starvation_bp_by_loss_bp');
  monotone(m.starvation_bp_by_loss_bp, 1, 'mortality.starvation_bp_by_loss_bp');
  check(m.starvation_bp_by_loss_bp.every((r) => r[1] >= 0 && r[1] <= 10000), 'mortality.starvation_bp_by_loss_bp must be 0..10000');
  check(
    m.natural.body_years_per_game_year === m.body_years_per_game_year,
    'mortality.natural was made for another body_years_per_game_year: node scripts/gen-mortality.mjs',
  );

  const sp = h.skills.speed_bp_by_practice;
  ascending(sp, 'skills.speed_bp_by_practice');
  monotone(sp, 1, 'skills.speed_bp_by_practice');
  check(sp[0]?.[0] === 0 && sp[0][1] === 10000, 'skills.speed_bp_by_practice must start at [0, 10000]');

  const p = h.persona;
  check(p.min < p.mean && p.mean < p.max, 'persona: min < mean < max');
  TRAITS.forEach((t, i) => {
    check(p.factor_l[t].length === i + 1, `persona.factor_l.${t} must have ${i + 1} numbers`);
    check(nearUnit(p.factor_l[t]), `persona.factor_l.${t} must be a unit vector`);
    ascending(p.age_curve[t], `persona.age_curve.${t}`);
  });
  check(nearUnit([p.fixed_sd, p.moving_sd], p.sd * p.sd), 'persona: fixed_sd and moving_sd must add up to sd');
  check(p.choice_bounds.every((x, i) => i === 0 || x > (p.choice_bounds[i - 1] as number)), 'persona.choice_bounds must increase');
  check((p.choice_bounds[0] as number) >= p.min && (p.choice_bounds[5] as number) <= p.max, 'persona.choice_bounds must stay inside min..max');
  for (const v of VALUES) check(nearUnit([p.values[v].rho, p.values[v].rest]), `persona.values.${v} must be a unit vector`);

  const o = h.mood;
  for (const [k, t] of Object.entries(o.events)) {
    ascending(t, `mood.events.${k}`);
    check(t.at(-1)?.[1] === 0, `mood.events.${k} must end at 0`);
  }
  ascending(o.relatedness_by_partners, 'mood.relatedness_by_partners');
  monotone(o.relatedness_by_partners, 1, 'mood.relatedness_by_partners');
  check(o.relatedness_by_partners[0]?.[0] === 0 && o.relatedness_by_partners[0][1] === 5000, 'mood.relatedness_by_partners must start at [0, 5000]');
  check((o.relatedness_by_partners.at(-1)?.[1] ?? 0) <= 10000, 'mood.relatedness_by_partners must not exceed 10000');

  const r = h.relations;
  const T = r.decay_table;
  check(T[0] === 65536, 'relations.decay_table must start at 65536');
  check(T.every((x, i) => i === 0 || x < (T[i - 1] as number)), 'relations.decay_table must strictly decrease');
  check((T.at(-1) as number) > 32768, 'relations.decay_table must stay above one half');
  for (const [k, d] of [...Object.entries(r.half_life_days), ['promises', h.promises.half_life_days] as const]) {
    check(480 % d === 0, `half life of ${k} must divide 480`);
  }
  ascending(r.tiers, 'relations.tiers');
  fromZero(r.tiers, 'relations.tiers');
  check(h.promises.prior_kept_milli <= h.promises.prior_total_milli, 'promises.prior_kept_milli > prior_total_milli');
  return bad;
}

/** 忘却の表。1 日ごとに切り捨てながら掛け、下限の割合に届いた所で終える。 */
function forgetTable(keepBp: number, floorBp: number): number[] {
  const floor = floorBp * 100000;
  const t = [1000000000];
  for (let x = 1000000000; x > floor; ) {
    x = idiv(x * keepBp, 10000);
    t.push(x > floor ? x : floor);
  }
  return t;
}

/** human.json（JSON.parse 済みの値）を検査し、凍結済みの設定を返す。 */
export function parseHuman(json: unknown): HumanRules {
  const bad = schemaProblems(HumanJson, json, 'human');
  if (bad.length > 0) throw new RulesConfigError(bad);
  const h = structuredClone(json) as HumanJson;
  const cross = crossCheck(h);
  if (cross.length > 0) throw new RulesConfigError(cross);
  return deepFreeze({ ...h, forget_keep_e9: forgetTable(h.skills.forget_keep_bp_per_day, h.skills.forget_floor_bp) });
}

