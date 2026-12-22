// 満足・気分・欲求（human-model §6）。本人への知らせと観戦・統計のための物で、枠・生産・価格には使わない。

import type { HumanJson, HumanRules } from './human-config.ts';
import { assertMoney, assertNat, idiv } from './int.ts';
import { drawZ } from './persona.ts';
import { clamp, lerpAt, sdiv } from './smath.ts';
import type { IntSource } from './weather.ts';

export type LifeEventKind = keyof HumanJson['mood']['events'];
export type MoodEventKind = keyof HumanJson['mood']['mood_points'];

export interface LifeEvent {
  readonly kind: LifeEventKind;
  readonly day: number;
  /** 失業が今も続いているか。ほかの種類では見ない。 */
  readonly ongoing?: boolean;
}

/** 個人の満足の基準。作る時に 1 回だけ引く。 */
export function drawBase(rng: IntSource, h: HumanRules): number {
  return clamp(h.mood.base_mean + sdiv(drawZ(rng) * h.mood.base_sd, 10000), 0, 10000);
}

/** 出来事の効きの合計。同じ種類は最も新しい 1 件だけ。 */
export function eventEffect(events: readonly LifeEvent[], today: number, h: HumanRules): number {
  const latest = new Map<LifeEventKind, LifeEvent>();
  for (const e of events) {
    assertNat(today - e.day, 'days since the event');
    const p = latest.get(e.kind);
    if (p === undefined || e.day > p.day || (e.day === p.day && e.ongoing === true)) latest.set(e.kind, e);
  }
  let sum = 0;
  for (const e of latest.values()) {
    const v = lerpAt(h.mood.events[e.kind], today - e.day);
    const max = h.mood.unemployment_ongoing_max;
    sum += e.kind === 'unemployment' && e.ongoing === true && v > max ? max : v;
  }
  return sdiv(sum * h.mood.event_sd, 10000);
}

/** 100 × log2(a / b) を 0 の方へ切り捨てる。a^100 の桁数で出すので、誤差が無い。 */
function centiLog2(a: bigint, b: bigint): number {
  if (a < b) return 0 - centiLog2(b, a);
  return (a ** 100n / b ** 100n).toString(2).length - 1;
}

/** 暮らし向き。本人が最後に使った財とサービスだけを、町の中央値と比べる。 */
export function livingEffect(consumption: bigint, median: bigint, h: HumanRules): number {
  assertMoney(consumption, 'consumption');
  assertMoney(median, 'median');
  const cap = h.mood.living_cap;
  if (median === 0n) return 0;
  if (consumption === 0n) return 0 - cap;
  return clamp(sdiv(centiLog2(consumption, median) * h.mood.living_per_doubling, 100), -cap, cap);
}

export interface NeedFacts {
  /** 直近 30 日の、本人の計画で決めた枠 / 働いた枠。頭脳が不在の日は両方に入れない。 */
  readonly own_slots: number;
  readonly worked_slots: number;
  /** 期限内に終えた契約 / 受けた契約（約束の条件を満たす物だけ）。 */
  readonly kept_contracts: number;
  readonly due_contracts: number;
  /** 直近 30 日に双方が発言・作業した相手の数。 */
  readonly partners: number;
}

export interface Needs {
  readonly autonomy: number;
  readonly competence: number;
  readonly relatedness: number;
}

function share(part: number, whole: number, what: string): number {
  assertNat(part, what);
  assertNat(whole, what);
  if (whole === 0) return 5000;
  assertNat(whole - part, `${what}: remainder`);
  return idiv(part * 10000, whole);
}

export function needsOf(f: NeedFacts, h: HumanRules): Needs {
  assertNat(f.partners, 'partners');
  return {
    autonomy: share(f.own_slots, f.worked_slots, 'worked slots'),
    competence: share(f.kept_contracts, f.due_contracts, 'contracts'),
    relatedness: lerpAt(h.mood.relatedness_by_partners, f.partners),
  };
}

/** 欲求のまとめ（仕事の満足）。5,000 が中央。 */
export function needScore(n: Needs, h: HumanRules): number {
  const w = h.mood.need_weights;
  const s = w.autonomy * (n.autonomy - 5000) + w.competence * (n.competence - 5000) + w.relatedness * (n.relatedness - 5000);
  return 5000 + sdiv(s, 10000);
}

export interface SatisfactionInput {
  readonly base: number;
  readonly events: readonly LifeEvent[];
  readonly consumption: bigint;
  readonly median: bigint;
  readonly needs: Needs;
}

/** 満足（0〜10,000）。読む時に計算し、保存しない。 */
export function satisfaction(x: SatisfactionInput, today: number, h: HumanRules): number {
  const cap = h.mood.need_cap;
  const need = clamp(sdiv(needScore(x.needs, h) - 5000, h.mood.need_divisor), -cap, cap);
  return clamp(x.base + eventEffect(x.events, today, h) + livingEffect(x.consumption, x.median, h) + need, 0, 10000);
}

/** 1 日 1 回の気分。同じ種類の出来事は 1 日 1 回だけ点に入れる。 */
export function nextMood(mood: number, todayEvents: Iterable<MoodEventKind>, h: HumanRules): number {
  let points = 0;
  for (const k of new Set(todayEvents)) points += h.mood.mood_points[k];
  return clamp(sdiv(mood * h.mood.mood_keep_bp, 10000) + points, -10000, 10000);
}
