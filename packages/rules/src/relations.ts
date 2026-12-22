// 関係の一覧・親しさ・約束の記録・見る人ごとの評判（human-model §7）。
// この値を融資・役職・投票の条件に使わない（自作自演で上げられるため）。

import type { HumanRules } from './human-config.ts';
import { RuleInputError, addNat, assertMoney, assertNat, idiv } from './int.ts';
import { cmpId, stepAt } from './smath.ts';

/** 半減 halfLife 日で days 日ぶん薄れた値。halfLife は 480 の約数（parseHuman が確かめる）。 */
export function fade(value: number, days: number, halfLife: number, h: HumanRules): number {
  assertNat(value, 'value');
  assertNat(days, 'days');
  const u = days * idiv(480, halfLife);
  const q = idiv(u, 480);
  if (q >= 32) return 0;
  return idiv(value * (h.relations.decay_table[u % 480] as number), 65536 * 2 ** q);
}

export interface Relation {
  readonly other: string;
  /** `last_day` の時点の親しさ（0〜10,000）。今の値は `closeness` で読む。 */
  readonly s: number;
  readonly last_day: number;
}

/** 家族は別の一覧で、本数の上限に数えない。どちらも ID の順に並べて持つ。 */
export interface RelationBook {
  readonly friends: readonly Relation[];
  readonly family: readonly Relation[];
}

export type RelationKind = 'friend' | 'family';

export function closeness(r: Relation, kind: RelationKind, today: number, h: HumanRules): number {
  return fade(r.s, today - r.last_day, h.relations.half_life_days[kind], h);
}

/** 0 = 知り合い、1 = 気軽な友人、2 = 友人、3 = 親友。 */
export const closenessTier = (s: number, h: HumanRules): number => stepAt(h.relations.tiers, s);

export interface Contact {
  readonly other: string;
  readonly minutes: number;
  /** 同じ時間に一緒にいた相手の数（この相手を含む）。 */
  readonly group: number;
  /** 会話・共同作業の相手なら talk、仕事の同席だけなら copresence。 */
  readonly kind: 'talk' | 'copresence';
}

/** 交流の量の単位。1 分 = 3,360（人数 1〜8 と同席の 1/4 で割り切れる）。 */
export const CONTACT_UNITS_PER_MINUTE = 3360;

/** 1 日の交流を相手ごとにまとめ、1 組・組の数・1 日の合計の上限を掛ける。多い順、同じなら ID の順に取る。 */
export function dayContacts(contacts: readonly Contact[], h: HumanRules): { other: string; units: number }[] {
  const r = h.relations;
  const per = new Map<string, number>();
  for (const c of contacts) {
    assertNat(c.minutes, 'minutes');
    const units = idiv(c.minutes * CONTACT_UNITS_PER_MINUTE, c.group * (c.kind === 'copresence' ? r.copresence_divisor : 1));
    per.set(c.other, addNat(per.get(c.other) ?? 0, units));
  }
  const pairMax = r.pair_minutes_per_day * CONTACT_UNITS_PER_MINUTE;
  let left = r.total_minutes_per_day * CONTACT_UNITS_PER_MINUTE;
  const out: { other: string; units: number }[] = [];
  const sorted = [...per].sort((a, b) => b[1] - a[1] || cmpId(a[0], b[0]));
  for (const [other, all] of sorted.slice(0, r.pairs_per_day)) {
    const pair = all < pairMax ? all : pairMax;
    const units = pair < left ? pair : left;
    if (units === 0) break;
    left -= units;
    out.push({ other, units });
  }
  return out;
}

/** 会った日の終わりに 1 回。先に薄れさせてから足す。会っていない相手の行は触らない。 */
export function updateBook(book: RelationBook, contacts: readonly Contact[], today: number, h: HumanRules): RelationBook {
  const units = new Map(dayContacts(contacts, h).map((c) => [c.other, c.units]));
  const full = h.relations.gain_minutes * CONTACT_UNITS_PER_MINUTE;
  const meet = (s: number, u: number): number => {
    const next = s + idiv((10000 - s) * u, full);
    return next < 10000 ? next : 10000;
  };
  const touch = (list: readonly Relation[], kind: RelationKind): Relation[] =>
    list.map((r) => {
      const u = units.get(r.other);
      if (u === undefined) return r;
      units.delete(r.other);
      return { other: r.other, s: meet(closeness(r, kind, today, h), u), last_day: today };
    });
  const family = touch(book.family, 'family');
  const friends = touch(book.friends, 'friend');
  for (const [other, u] of units) {
    const s = meet(0, u);
    if (s > 0) friends.push({ other, s, last_day: today });
  }
  return { family, friends: trimFriends(friends, today, h) };
}

function trimFriends(friends: Relation[], today: number, h: HumanRules): Relation[] {
  const over = friends.length - h.relations.max_friends;
  if (over > 0) {
    const weakest = friends
      .map((r) => ({ r, now: closeness(r, 'friend', today, h) }))
      .sort((a, b) => a.now - b.now || a.r.last_day - b.r.last_day || cmpId(b.r.other, a.r.other))
      .slice(0, over);
    const gone = new Set(weakest.map((x) => x.r.other));
    friends = friends.filter((r) => !gone.has(r.other));
  }
  return friends.sort((a, b) => cmpId(a.other, b.other));
}

/** 親しい順の知り合い（家族を含む）。評判に使う。 */
export function closestPeople(book: RelationBook, count: number, today: number, h: HumanRules): { other: string; s: number }[] {
  return [
    ...book.family.map((r) => ({ other: r.other, s: closeness(r, 'family', today, h) })),
    ...book.friends.map((r) => ({ other: r.other, s: closeness(r, 'friend', today, h) })),
  ]
    .sort((a, b) => b.s - a.s || cmpId(a.other, b.other))
    .slice(0, count);
}

// ---- 約束 ----

export type PromiseOutcome = 'kept' | 'broken' | 'force_majeure';

export interface PromiseResult {
  readonly contract_id: string;
  readonly outcome: PromiseOutcome;
  readonly amount: bigint;
  /** 自分の事業体など、経営の関係者との契約か。 */
  readonly related: boolean;
}

interface Bucket {
  readonly index: number;
  readonly weight: number;
}

/** 1 人の相手に対する、守った・破ったの記録。 */
export interface PromiseRecord {
  /** `last_day` の時点の値（重み × 1000）。 */
  readonly kept_milli: number;
  readonly broken_milli: number;
  readonly last_day: number;
  /** 不可抗力で果たせなかった件数。守った・破ったのどちらにも入れない。 */
  readonly force_majeure: number;
  /** 30 日ごとの升に数えた重み。守った分で枠を埋めて破った分を隠せないよう、別々に持つ。 */
  readonly kept_buckets: readonly Bucket[];
  readonly broken_buckets: readonly Bucket[];
}

export const newPromiseRecord = (today: number): PromiseRecord => ({
  kept_milli: 0,
  broken_milli: 0,
  last_day: today,
  force_majeure: 0,
  kept_buckets: [],
  broken_buckets: [],
});

/** 額で決まる重み（0〜4）。base は 1 日分の生活費。 */
export function promiseWeight(amount: bigint, base: bigint, h: HumanRules): number {
  assertMoney(amount, 'amount');
  assertMoney(base, 'base');
  if (base === 0n) throw new RuleInputError('promise base must be positive');
  if (amount < base) return 0;
  const w = (amount / base).toString(2).length; // 1 + floor(log2)
  return w < h.promises.max_weight ? w : h.promises.max_weight;
}

function countInWindow(buckets: readonly Bucket[], weight: number, day: number, h: HumanRules): { counted: number; buckets: readonly Bucket[] } {
  const p = h.promises;
  const index = idiv(day, p.bucket_days);
  const live = buckets.filter((b) => b.index > index - p.buckets);
  const room = p.window_weight_max - live.reduce((a, b) => a + b.weight, 0);
  const counted = weight < room ? weight : room;
  if (counted <= 0) return { counted: 0, buckets: live };
  const here = live.find((b) => b.index === index);
  return {
    counted,
    buckets: [...live.filter((b) => b.index !== index), { index, weight: (here?.weight ?? 0) + counted }],
  };
}

export function promiseView(r: PromiseRecord, today: number, h: HumanRules): { kept_milli: number; broken_milli: number } {
  const f = (v: number): number => fade(v, today - r.last_day, h.promises.half_life_days, h);
  return { kept_milli: f(r.kept_milli), broken_milli: f(r.broken_milli) };
}

/**
 * 同じ相手との、その日に確定した約束をまとめて足す（1 日 1 回）。
 * 細かく割った契約で重みを増やせないよう、額を合わせてから重みを決める。
 * 契約ごとに 1 回だけ確定させるのは呼ぶ側の仕事。同じ日の重複だけはここで断る。
 */
export function settlePromises(r: PromiseRecord, results: readonly PromiseResult[], base: bigint, today: number, h: HumanRules): PromiseRecord {
  if (new Set(results.map((x) => x.contract_id)).size !== results.length) throw new RuleInputError('the same contract is settled twice');
  const counted = results.filter((x) => !x.related);
  const total = (o: PromiseOutcome): bigint => counted.reduce((a, x) => (x.outcome === o ? a + x.amount : a), 0n);
  const kept = countInWindow(r.kept_buckets, promiseWeight(total('kept'), base, h), today, h);
  const broken = countInWindow(r.broken_buckets, promiseWeight(total('broken'), base, h), today, h);
  const force_majeure = r.force_majeure + counted.filter((x) => x.outcome === 'force_majeure').length;
  // 数える物が無い日は、薄れを確定させない（切り捨てを重ねない）。
  if (kept.counted === 0 && broken.counted === 0) return force_majeure === r.force_majeure ? r : { ...r, force_majeure };
  const now = promiseView(r, today, h);
  return {
    kept_milli: now.kept_milli + kept.counted * 1000,
    broken_milli: now.broken_milli + broken.counted * 1000,
    last_day: today,
    force_majeure,
    kept_buckets: kept.buckets,
    broken_buckets: broken.buckets,
  };
}

/** 表示の値（0〜10,000）。記録が無ければ 5,000。必ず守った・破ったの数と並べて見せる。 */
export function promiseScore(keptMilli: number, brokenMilli: number, h: HumanRules): number {
  const p = h.promises;
  assertNat(keptMilli, 'kept');
  assertNat(brokenMilli, 'broken');
  return idiv(10000 * (p.prior_kept_milli + keptMilli), p.prior_total_milli + keptMilli + brokenMilli);
}

export interface Witness {
  /** 見る人から、この知り合いへの親しさ。 */
  readonly s: number;
  readonly kept_milli: number;
  readonly broken_milli: number;
}

export interface Reputation {
  readonly kept_milli: number;
  readonly broken_milli: number;
  readonly score: number;
  /** 記録を持っていた知り合いの数。 */
  readonly witnesses: number;
}

/** 見る人ごとの評判。本人の記録と、`closestPeople` の知り合いの記録を親しさで割り引いて合わせる。 */
export function reputation(
  own: { readonly kept_milli: number; readonly broken_milli: number },
  witnesses: readonly Witness[],
  h: HumanRules,
): Reputation {
  const p = h.promises;
  if (witnesses.length > p.reputation_people) throw new RuleInputError(`too many witnesses: ${witnesses.length}`);
  const cut = (v: number, s: number): number => {
    const x = idiv(v * s, 10000);
    return x < p.reputation_cap_milli ? x : p.reputation_cap_milli;
  };
  let kept = own.kept_milli;
  let broken = own.broken_milli;
  let n = 0;
  for (const w of witnesses) {
    kept += cut(w.kept_milli, w.s);
    broken += cut(w.broken_milli, w.s);
    if (w.kept_milli > 0 || w.broken_milli > 0) n++;
  }
  return { kept_milli: kept, broken_milli: broken, score: promiseScore(kept, broken, h), witnesses: n };
}
