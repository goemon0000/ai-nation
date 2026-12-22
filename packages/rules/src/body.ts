// 体: 食事・飢え・食べ直し・働きすぎ・年齢・死因・感染（human-model §3）。

import { DAYS_PER_YEAR } from '@ai-nation/core';
import type { HumanRules, WorkKind } from './human-config.ts';
import { RuleInputError, addNat, assertNat, idiv } from './int.ts';
import { assertInt, stepAt } from './smath.ts';
import type { IntSource } from './weather.ts';

export interface Refeed {
  /** 設定の `refeed` の何行目か（大きいほど重い）。 */
  readonly stage: number;
  /** 残りの日数。1 以上。 */
  readonly left: number;
}

/** 病気。欄だけ（動かすのは世帯と町の出入りができてから）。 */
export interface Sickness {
  readonly disease_id: string;
  readonly stage: number;
  readonly days_left: number;
}

export interface BodyState {
  readonly age_at_creation: number;
  readonly created_day: number;
  readonly energy_kcal: number;
  /** 前の日の確定した必要量。00:00 の救済の見積もりに使う。 */
  readonly last_need: number;
  /** 最初の体重からの減り。bp の 1/1000。 */
  readonly loss_milli_bp: number;
  readonly fast_days: number;
  readonly refeed: Refeed | null;
  /** 前の日までの 7 日に働いた分。最後が前の日。 */
  readonly work_min7: readonly number[];
  readonly today: {
    readonly work_min: number;
    /** Σ 仕事の分 ×（仕事の強さ − 置き換わる時間の強さ）。 */
    readonly met_min: number;
    readonly eaten: number;
  };
  /** 欄だけ（睡眠と事故は、夜の活動の記録がそろってから）。 */
  readonly sleep_debt: number;
  readonly sickness: Sickness | null;
}

const NO_WORK = { work_min: 0, met_min: 0, eaten: 0 } as const;

/** 体が 1 年進んだ回数。年齢と人格の年の変化は、同じこの数で進める。 */
export function bodyYears(createdDay: number, today: number, h: HumanRules): number {
  assertInt(createdDay, 'created_day');
  if (today < createdDay) throw new RuleInputError(`day ${today} is before creation ${createdDay}`);
  return idiv((today - createdDay) * h.mortality.body_years_per_game_year, DAYS_PER_YEAR);
}

export function ageOn(b: Pick<BodyState, 'age_at_creation' | 'created_day'>, today: number, h: HumanRules): number {
  return addNat(b.age_at_creation, bodyYears(b.created_day, today, h));
}

export function drawCreatedAge(rng: IntSource, h: HumanRules): number {
  const m = h.mortality;
  return m.created_age_min + rng.int(m.created_age_max - m.created_age_min + 1);
}

/** 1 日の必要量（kcal）。割るのは最後の 1 回だけ。 */
function needKcal(age: number, metMin: number, refeedBp: number, h: HumanRules): number {
  assertNat(metMin, 'met_min');
  const bmr = stepAt(h.body.bmr_by_age, age); // 1 歳未満は表に無いので例外
  return idiv(bmr * (h.body.idle_met_minutes + metMin) * refeedBp, 144000 * 10000);
}

function refeedBp(r: Refeed | null, h: HumanRules): number {
  if (r === null) return 10000;
  const row = h.body.refeed[r.stage]?.need_bp;
  const bp = row?.[row.length - r.left];
  if (bp === undefined) throw new RuleInputError(`bad refeed state: ${r.stage}/${r.left}`);
  return bp;
}

export function createBody(age: number, today: number, h: HumanRules): BodyState {
  return {
    age_at_creation: age,
    created_day: today,
    energy_kcal: 0,
    last_need: needKcal(age, 0, 10000, h),
    loss_milli_bp: 0,
    fast_days: 0,
    refeed: null,
    work_min7: [0, 0, 0, 0, 0, 0, 0],
    today: NO_WORK,
    sleep_debt: 0,
    sickness: null,
  };
}

export function workMetMin(minutes: number, kind: WorkKind, h: HumanRules): number {
  assertNat(minutes, 'minutes');
  return minutes * (h.body.work_met100[kind] - h.body.displaced_met100);
}

/** 確定した仕事を今日の分に足す。日をまたぐ勤務は、呼ぶ側が 00:00 で分ける。 */
export function addWork(b: BodyState, minutes: number, kind: WorkKind, h: HumanRules): BodyState {
  const work_min = addNat(b.today.work_min, minutes);
  if (work_min > 1440) throw new RuleInputError(`more than one day of work: ${work_min}`);
  return { ...b, today: { ...b.today, work_min, met_min: addNat(b.today.met_min, workMetMin(minutes, kind, h)) } };
}

function breadsFor(need: number, energy: number, h: HumanRules): number {
  const short = need > energy ? need - energy : 0;
  return idiv(short + h.body.kcal_per_bread - 1, h.body.kcal_per_bread);
}

const min = (...xs: number[]): number => xs.reduce((a, x) => (x < a ? x : a));

/** 絶食の日数で決まる食べ直し。前の食べ直しが残っていれば重い方。日数が足りなければ今のまま。 */
function refeedOnEating(b: BodyState, h: HumanRules): Refeed | null {
  let stage = -1;
  h.body.refeed.forEach((r, i) => {
    if (b.fast_days >= r.from_fast_days) stage = i;
  });
  if (stage < 0) return b.refeed;
  if (b.refeed !== null && b.refeed.stage > stage) stage = b.refeed.stage;
  return { stage, left: (h.body.refeed[stage] as { need_bp: readonly number[] }).need_bp.length };
}

/**
 * 食事 1 回。必要量に足りない分だけ食べ、残りのパンは手元に置く。
 * plannedMetMin は、この後に予定されている勤務の `workMetMin` の合計。
 */
export function eat(b: BodyState, breadHeld: number, plannedMetMin: number, today: number, h: HumanRules): { body: BodyState; eaten: number } {
  assertNat(breadHeld, 'bread');
  const refeed = refeedOnEating(b, h);
  const need = needKcal(ageOn(b, today, h), addNat(b.today.met_min, plannedMetMin), refeedBp(refeed, h), h);
  const room = h.body.breads_per_day_max - b.today.eaten;
  const eaten = min(breadHeld, room > 0 ? room : 0, breadsFor(need, b.energy_kcal, h));
  if (eaten === 0) return { body: b, eaten };
  return {
    body: {
      ...b,
      refeed,
      energy_kcal: b.energy_kcal + eaten * h.body.kcal_per_bread,
      today: { ...b.today, eaten: b.today.eaten + eaten },
    },
    eaten,
  };
}

/** 00:00 の救済の見積もり: 前の日の必要量に足りないパンの数（1 日の上限まで、手元の分を引く）。 */
export function breadShortage(b: BodyState, breadHeld: number, h: HumanRules): number {
  assertNat(breadHeld, 'bread');
  const want = min(h.body.breads_per_day_max, breadsFor(b.last_need, b.energy_kcal, h));
  return want > breadHeld ? want - breadHeld : 0;
}

export interface BodyDay {
  readonly body: BodyState;
  readonly need: number;
  readonly intake: number;
}

/** 日の締め。today は終わる日。 */
export function closeBodyDay(b: BodyState, today: number, h: HumanRules): BodyDay {
  const c = h.body;
  const need = needKcal(ageOn(b, today, h), b.today.met_min, refeedBp(b.refeed, h), h);
  const intake = min(b.energy_kcal, need);
  const rest = b.energy_kcal - intake;
  let loss = b.loss_milli_bp;
  if (intake < need) loss = addNat(loss, idiv(c.loss_milli_per_fast_day * (need - intake), need));
  else if (b.refeed === null) loss = loss > c.recovery_milli_per_day ? loss - c.recovery_milli_per_day : 0;
  if (!h.mortality.enabled) loss = min(loss, c.loss_milli_cap_without_death);
  let refeed = b.refeed;
  if (refeed !== null && intake > 0) refeed = refeed.left > 1 ? { ...refeed, left: refeed.left - 1 } : null;
  return {
    body: {
      ...b,
      energy_kcal: min(rest, c.energy_carry_max_kcal),
      last_need: need,
      loss_milli_bp: loss,
      fast_days: intake === 0 ? b.fast_days + 1 : 0,
      refeed,
      work_min7: [...b.work_min7.slice(1), b.today.work_min],
      today: NO_WORK,
    },
    need,
    intake,
  };
}

export const lossBp = (b: Pick<BodyState, 'loss_milli_bp'>): number => idiv(b.loss_milli_bp, 1000);

/** 今日働ける枠。病気の枠は呼ぶ側が渡す（病気でなければ省く）。 */
export function bodySlots(b: BodyState, h: HumanRules, sicknessSlots?: number): number {
  const s = min(stepAt(h.body.slots_by_fast_days, b.fast_days), stepAt(h.body.slots_by_loss_bp, lossBp(b)));
  return sicknessSlots === undefined ? s : min(s, sicknessSlots);
}

/** その日の能率（bp）。前の日までの 7 日で決まり、1 日の全部の勤務に同じ値を使う。 */
export function efficiencyBp(b: Pick<BodyState, 'work_min7'>, h: HumanRules): number {
  const o = h.body.overwork;
  const w = idiv(b.work_min7.reduce(addNat, 0), o.slot_minutes);
  if (w <= o.knee_slots) return 10000;
  const over = w - o.knee_slots;
  const cut = idiv(over * over, o.divisor);
  return cut >= w ? 0 : idiv((w - cut) * 10000, w);
}

// ---- 死 ----

export const DEATH_CAUSES = ['accident', 'starvation', 'sickness', 'natural'] as const;
export type DeathCause = (typeof DEATH_CAUSES)[number];
const PPB = 1000000000;

export interface DeathRisk {
  readonly accident_ppb: number;
  readonly sickness_ppb: number;
  /** 老病の率。`naturalDeathPpb` で引く。 */
  readonly natural_ppb: number;
}

/** その歳の人が 1 日に老病で亡くなる率。表の最後の歳より上は、最後の値のまま。 */
export function naturalDeathPpb(age: number, h: HumanRules): number {
  assertNat(age, 'age');
  const t = h.mortality.natural.ppb_by_age;
  return t[age] ?? (t.at(-1) as number);
}

/**
 * 1 日の死の判定。事故 → 飢え → 病気 → 老病 の順に見て、最初に当たった 1 つを返す。
 * 乱数は原因ごとに 1 回ずつ、スイッチや結果によらず必ず引く。closed は締めた後の体。
 */
export function mortalityCause(
  closed: BodyDay,
  risk: DeathRisk,
  rng: Readonly<Record<DeathCause, IntSource>>,
  h: HumanRules,
): DeathCause | null {
  const fed = closed.intake >= closed.need;
  const ppb: Record<DeathCause, number> = {
    accident: risk.accident_ppb,
    starvation: fed ? 0 : stepAt(h.mortality.starvation_bp_by_loss_bp, lossBp(closed.body)) * 100000,
    sickness: risk.sickness_ppb,
    natural: risk.natural_ppb,
  };
  let cause: DeathCause | null = null;
  for (const c of DEATH_CAUSES) {
    assertNat(ppb[c], `${c}_ppb`);
    if (rng[c].int(PPB) < ppb[c] && cause === null) cause = c;
  }
  return h.mortality.enabled ? cause : null;
}

// ---- 感染 ----

/** 1 − Π(1 − p)^n を ppb で。場所ごとの人数は、その日の始まりの状態で数えた物を渡す。 */
export function infectionPpb(exposures: readonly { readonly p_bp: number; readonly infected: number }[]): number {
  const ONE = 10n ** 27n;
  let safe = ONE;
  for (const { p_bp, infected } of exposures) {
    assertNat(p_bp, 'p_bp');
    assertNat(infected, 'infected');
    if (p_bp > 10000) throw new RuleInputError(`p_bp over 10000: ${p_bp}`);
    let base = (BigInt(10000 - p_bp) * ONE) / 10000n;
    for (let n = infected; n > 0; n = idiv(n, 2)) {
      if (n % 2 === 1) safe = (safe * base) / ONE;
      base = (base * base) / ONE;
    }
  }
  return Number((ONE - safe) / 10n ** 18n);
}
