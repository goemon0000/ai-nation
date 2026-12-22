// 雇用の照合と求人の分割（経済 §8、time.md §5.3・§8）。

import { MINUTES_PER_DAY, compareId, compareStr } from '@ai-nation/core';
import type { LotKey } from './allocate.ts';
import type { Rules } from './config.ts';
import { RuleInputError, assertMoney, assertNat, assertPos, idiv } from './int.ts';
import { shiftWage } from './payroll.ts';

/**
 * 応募者の並べ方。
 * - `lottery`: 経営者が自分で出した求人。抽選の順に、1 回の照合で 1 人 1 件。
 * - `spread`: 代行計画の求人と公共事業。割り当ての無い人 → 救済の対象者（公共事業だけ）→ 所得の少ない順 → 抽選。
 *   1 件決まるたびに並べ直し、1 人が複数の勤務を持てる。
 */
export type MatchRule = 'lottery' | 'spread';

export interface Job {
  readonly job_id: string;
  readonly employer: string;
  /** 賃金を予約する口座（予算の予約など）の ID。canReserve に渡るだけ。 */
  readonly payer: string;
  readonly rule: MatchRule;
  readonly public_works: boolean;
  /** 勤務地。違う勤務地の予定との間には移動の時間が要る。 */
  readonly place: string;
  readonly hourly_wage: bigint;
  /** 1 日の枠数。 */
  readonly slots: number;
  readonly openings: number;
  /** 前の照合までに埋まった人数。 */
  readonly filled: number;
  readonly start_day: number;
  readonly days: number;
  readonly start_minute: number;
}

/** 既にある予定 1 回分。絶対ゲーム分の [start, end)。移動は slots 0・place null。 */
export interface Commitment {
  readonly start: number;
  readonly end: number;
  readonly slots: number;
  readonly place: string | null;
}

export interface Applicant {
  readonly person_id: string;
  /** 志望順位の順（最大 3 つ）。1 つの条件に当てはまる求人 ID を全部並べる（順は問わない）。 */
  readonly applications: readonly (readonly string[])[];
  readonly previous_employer: string | null;
  /** その日の働ける枠（hunger で減った後）。 */
  readonly capacity_slots: number;
  readonly commitments: readonly Commitment[];
  /** その日の救済の対象者か。 */
  readonly relieved: boolean;
  /** その日に既に勤務の割り当てがあるか。 */
  readonly assigned_today: boolean;
  /** 直前 7 日の賃金所得（税引き前。すっぽかした分も含む）＋その日に割り当て済みの予定賃金。 */
  readonly income: bigint;
}

/** 初日の賃金を予約できるか。reserved はこの照合で同じ payer に割り当てた賃金の計。reserved が増えて false → true にならないこと。 */
export type CanReserve = (job: Job, wage: bigint, reserved: bigint) => boolean;

/** payer ごとの使える額から CanReserve を作る。 */
export function reserveFromFunds(funds: ReadonlyMap<string, bigint>): CanReserve {
  return (job, wage, reserved) => reserved + wage <= (funds.get(job.payer) ?? 0n);
}

export interface Assignment {
  readonly job_id: string;
  readonly person_id: string;
  /** 志望順位（0 が 1 番目）。 */
  readonly preference: number;
  readonly rule: MatchRule;
  /** 初日の賃金（予約する額）。 */
  readonly first_day_wage: bigint;
  /** 選ばれた時の順番の根拠。 */
  readonly basis: { readonly had_assignment: boolean; readonly relief_priority: boolean; readonly income: bigint };
  /** 同じ条件の中の求人選びが、埋まり具合・前の雇い主で決まらず抽選になったか。 */
  readonly job_by_lot: boolean;
}

export type NoMatchReason = 'unknown_job' | 'started' | 'full' | 'capacity' | 'time_conflict' | 'payer_funds';

export interface MatchResult {
  /** 決まった順。 */
  readonly assignments: readonly Assignment[];
  /** 残った空き。job_id の順。空きの無い求人は載せない。 */
  readonly open: readonly { readonly job_id: string; readonly openings_left: number }[];
  /** 1 件も決まらなかった人の、応募した求人ごとの理由（照合が終わった時点）。person_id の順。 */
  readonly unmatched: readonly {
    readonly person_id: string;
    readonly reasons: readonly { readonly preference: number; readonly job_id: string; readonly reason: NoMatchReason }[];
  }[];
}

export interface MatchInput {
  readonly jobs: readonly Job[];
  readonly applicants: readonly Applicant[];
  /** 照合の時刻（絶対ゲーム分）。これより前に始まる求人は照合しない。 */
  readonly now: number;
  readonly can_reserve: CanReserve;
  /** 用途 `job_match`。person は応募者の順、job は同じ条件の中の求人選び。 */
  readonly lots: { readonly person: LotKey; readonly job: (personId: string, jobId: string) => string };
}

interface JobState {
  readonly job: Job;
  readonly wage: bigint;
  filled: number;
  closed: NoMatchReason | null;
}

interface PersonState {
  readonly a: Applicant;
  /** 条件ごとの、まだ働ける見込みのある求人。checked が matched と違えば作り直す。 */
  prefs: JobState[][];
  checked: number;
  readonly lot: string;
  readonly busy: Commitment[];
  readonly used: Map<number, number>;
  income: bigint;
  assigned: boolean;
  matched: number;
  version: number;
}

interface Pick {
  readonly target: JobState;
  readonly preference: number;
  readonly relief: boolean;
  readonly by_lot: boolean;
}

/** 埋まった割合を掛け算で比べても安全整数に収まる上限。 */
const MAX_OPENINGS = 1_000_000;

const cmpId = (a: string, b: string): number => compareId(a, b) || compareStr(a, b);

function validate(input: MatchInput, r: Rules): void {
  assertNat(input.now, 'now');
  const jobs = new Set<string>();
  for (const j of input.jobs) {
    if (jobs.has(j.job_id)) throw new RuleInputError(`duplicate job: ${j.job_id}`);
    jobs.add(j.job_id);
    assertPos(j.slots, 'job slots');
    assertPos(j.days, 'job days');
    assertPos(j.openings, 'openings');
    assertNat(j.filled, 'filled');
    assertNat(j.start_day, 'start day');
    assertNat(j.start_minute, 'start minute');
    if (j.start_minute >= MINUTES_PER_DAY || j.filled > j.openings || j.openings > MAX_OPENINGS) throw new RuleInputError(`bad job: ${j.job_id}`);
    // 1 日の長さを超える勤務は自分の翌日の分と重なる。
    if (j.slots > r.economy.labor.slots_per_day) throw new RuleInputError(`too many slots: ${j.job_id}`);
  }
  const people = new Set<string>();
  for (const a of input.applicants) {
    if (people.has(a.person_id)) throw new RuleInputError(`duplicate applicant: ${a.person_id}`);
    people.add(a.person_id);
    if (a.applications.length > r.economy.labor.max_applications) throw new RuleInputError(`too many applications: ${a.person_id}`);
    assertNat(a.capacity_slots, 'capacity slots');
    assertMoney(a.income, 'income');
    for (const c of a.commitments) {
      assertNat(c.start, 'commitment start');
      assertNat(c.slots, 'commitment slots');
      assertPos(c.end - c.start, 'commitment length');
    }
  }
}

/** 求人の 1 回ごとの時間。 */
function shiftsOf(j: Job, slotMinutes: number): Commitment[] {
  return Array.from({ length: j.days }, (_, i) => {
    const start = (j.start_day + i) * MINUTES_PER_DAY + j.start_minute;
    return { start, end: start + j.slots * slotMinutes, slots: j.slots, place: j.place };
  });
}

/** [start, end) が重なるか、勤務地が違うのに移動の時間が空いていないか。 */
function clash(a: Commitment, b: Commitment, travel: number): boolean {
  const gap = a.place !== null && b.place !== null && a.place !== b.place ? travel : 0;
  return a.start < b.end + gap && b.start < a.end + gap;
}

/** 最小の物から取り出す二分ヒープ。 */
class Heap<T> {
  private readonly xs: T[] = [];
  private readonly cmp: (a: T, b: T) => number;
  constructor(cmp: (a: T, b: T) => number) {
    this.cmp = cmp;
  }
  push(x: T): void {
    const { xs, cmp } = this;
    let i = xs.push(x) - 1;
    while (i > 0) {
      const p = idiv(i - 1, 2);
      if (cmp(xs[p] as T, x) <= 0) break;
      xs[i] = xs[p] as T;
      i = p;
    }
    xs[i] = x;
  }
  pop(): T | undefined {
    const { xs, cmp } = this;
    const top = xs[0];
    const x = xs.pop();
    if (x === undefined || xs.length === 0) return top;
    let i = 0;
    for (;;) {
      let c = i * 2 + 1;
      if (c >= xs.length) break;
      if (c + 1 < xs.length && cmp(xs[c + 1] as T, xs[c] as T) < 0) c++;
      if (cmp(x, xs[c] as T) <= 0) break;
      xs[i] = xs[c] as T;
      i = c;
    }
    xs[i] = x;
    return top;
  }
}

/** 1 回の雇用の照合。先に `lottery` の求人、残った枠と時間で `spread` の求人。 */
export function matchJobs(input: MatchInput, r: Rules): MatchResult {
  validate(input, r);
  const { slot_minutes, slots_per_hour } = r.economy.labor;
  const travel = r.time.daily.town_travel_minutes;
  const states = new Map<string, JobState>();
  const byPayer = new Map<string, JobState[]>();
  const reserved = new Map<string, bigint>();
  const shifts = new Map<string, Commitment[]>();

  /** 空き・賃金の予約を見直す。閉じた物は開き直さない。 */
  const recheck = (s: JobState): boolean => {
    if (s.closed !== null) return false;
    if (s.filled >= s.job.openings) s.closed = 'full';
    else if (!input.can_reserve(s.job, s.wage, reserved.get(s.job.payer) ?? 0n)) s.closed = 'payer_funds';
    return s.closed !== null;
  };
  for (const job of input.jobs) {
    const started = job.start_day * MINUTES_PER_DAY + job.start_minute < input.now;
    const wage = shiftWage(job.hourly_wage, job.slots, slots_per_hour).wage;
    const s: JobState = { job, wage, filled: job.filled, closed: started ? 'started' : null };
    recheck(s);
    states.set(job.job_id, s);
    shifts.set(job.job_id, shiftsOf(job, slot_minutes));
    const list = byPayer.get(job.payer);
    if (list) list.push(s);
    else byPayer.set(job.payer, [s]);
  }

  const people: PersonState[] = input.applicants.map((a) => {
    const used = new Map<number, number>();
    for (const c of a.commitments) {
      const d = idiv(c.start, MINUTES_PER_DAY);
      used.set(d, (used.get(d) ?? 0) + c.slots);
    }
    const prefs: JobState[][] = a.applications.map((ids) =>
      [...new Set(ids)].flatMap((id) => {
        const s = states.get(id);
        return s ? [s] : [];
      }),
    );
    return { a, prefs, lot: input.lots.person(a.person_id), busy: [...a.commitments], used, income: a.income, assigned: a.assigned_today, matched: 0, version: 0, checked: -1 };
  });

  /** 本人の都合で働けない理由。勤務は始まった日の枠で数える（どの日も、その日の働ける枠を上限とみなす）。 */
  const personBlock = (p: PersonState, s: JobState): NoMatchReason | null => {
    for (let d = s.job.start_day; d < s.job.start_day + s.job.days; d++) {
      if ((p.used.get(d) ?? 0) + s.job.slots > p.a.capacity_slots) return 'capacity';
    }
    const mine = shifts.get(s.job.job_id) as Commitment[];
    return p.busy.some((b) => mine.some((m) => clash(b, m, travel))) ? 'time_conflict' : null;
  };

  /** 志望順位の最も高い、働ける求人のある条件から 1 つ選ぶ。 */
  const pick = (p: PersonState, rule: MatchRule): Pick | null => {
    // 閉じた求人は開き直さず、本人の予定は増えるだけなので、一度働けなくなった求人は候補から外してよい。
    if (p.checked !== p.matched) {
      p.prefs = p.prefs.map((list) => list.filter((s) => s.closed === null && personBlock(p, s) === null));
      p.checked = p.matched;
    }
    for (let preference = 0; preference < p.prefs.length; preference++) {
      let ok = (p.prefs[preference] as readonly JobState[]).filter((s) => s.job.rule === rule && s.closed === null);
      if (ok.length === 0) continue;
      // 救済の優先は公共事業だけに効くので、優先を使う人は公共事業から選ぶ。
      const works = rule === 'spread' && p.a.relieved ? ok.filter((s) => s.job.public_works) : [];
      if (works.length > 0) ok = works;
      const prev = p.a.previous_employer;
      const rank = (x: JobState, y: JobState): number => {
        const d = x.filled * y.job.openings - y.filled * x.job.openings;
        if (d !== 0) return d;
        return Number(y.job.employer === prev) - Number(x.job.employer === prev);
      };
      let best: JobState[] = [];
      for (const s of ok) {
        const c = best.length === 0 ? -1 : rank(s, best[0] as JobState);
        if (c < 0) best = [s];
        else if (c === 0) best.push(s);
      }
      const by_lot = best.length > 1;
      if (by_lot) {
        const keys = new Map(best.map((s) => [s, input.lots.job(p.a.person_id, s.job.job_id)]));
        best.sort((x, y) => compareStr(keys.get(x) as string, keys.get(y) as string) || cmpId(x.job.job_id, y.job.job_id));
      }
      return { target: best[0] as JobState, preference, relief: works.length > 0, by_lot };
    }
    return null;
  };

  const assignments: Assignment[] = [];
  /** 割り当てを確定し、これで閉じた求人があれば true。 */
  const assign = (p: PersonState, k: Pick): boolean => {
    const { job, wage } = k.target;
    assignments.push({
      job_id: job.job_id,
      person_id: p.a.person_id,
      preference: k.preference,
      rule: job.rule,
      first_day_wage: wage,
      basis: { had_assignment: p.assigned, relief_priority: k.relief, income: p.income },
      job_by_lot: k.by_lot,
    });
    k.target.filled++;
    p.matched++;
    p.assigned = true;
    p.income += wage;
    for (const s of shifts.get(job.job_id) as Commitment[]) {
      p.busy.push(s);
      const d = idiv(s.start, MINUTES_PER_DAY);
      p.used.set(d, (p.used.get(d) ?? 0) + s.slots);
    }
    reserved.set(job.payer, (reserved.get(job.payer) ?? 0n) + wage);
    let any = false;
    for (const s of byPayer.get(job.payer) as JobState[]) if (recheck(s)) any = true;
    return any;
  };

  const lotOrder = (x: PersonState, y: PersonState): number => compareStr(x.lot, y.lot) || cmpId(x.a.person_id, y.a.person_id);
  for (const p of people.slice().sort(lotOrder)) {
    const k = pick(p, 'lottery');
    if (k) assign(p, k);
  }

  // `spread`: 順番の鍵が変わるのは、本人に割り当てた時と、求人が閉じて救済の優先の有無が変わる時だけ。
  // 鍵は入れた時の値を写しておく（後から変わる値で比べると、ヒープに残った古い項目が並びを壊す）。
  interface Entry {
    readonly p: PersonState;
    readonly version: number;
    readonly relief: boolean;
    readonly assigned: boolean;
    readonly income: bigint;
  }
  const heap = new Heap<Entry>(
    (x, y) =>
      Number(x.assigned) - Number(y.assigned) ||
      Number(y.relief) - Number(x.relief) ||
      (x.income < y.income ? -1 : x.income > y.income ? 1 : 0) ||
      lotOrder(x.p, y.p),
  );
  const live = new Map<PersonState, boolean>();
  const enqueue = (p: PersonState): void => {
    const k = pick(p, 'spread');
    if (k === null) {
      p.version++;
      live.delete(p); // 一度働ける求人が無くなった人に、後から出てくることは無い
    } else if (live.get(p) !== k.relief) {
      live.set(p, k.relief);
      heap.push({ p, version: ++p.version, relief: k.relief, assigned: p.assigned, income: p.income });
    }
  };
  for (const p of people) enqueue(p);
  for (let e = heap.pop(); e; e = heap.pop()) {
    const { p } = e;
    if (e.version !== p.version) continue;
    live.delete(p);
    const k = pick(p, 'spread');
    if (k === null) continue;
    const closed = assign(p, k);
    enqueue(p);
    if (closed) for (const q of [...live.keys()]) if (q.a.relieved) enqueue(q);
  }

  const reasonOf = (p: PersonState, id: string): NoMatchReason => {
    const s = states.get(id);
    if (!s) return 'unknown_job';
    const why = s.closed ?? personBlock(p, s);
    if (why === null) throw new RuleInputError(`unreachable: ${p.a.person_id} could still take ${id}`);
    return why;
  };
  return {
    assignments,
    open: [...states.values()]
      .filter((s) => s.filled < s.job.openings)
      .map((s) => ({ job_id: s.job.job_id, openings_left: s.job.openings - s.filled }))
      .sort((a, b) => cmpId(a.job_id, b.job_id)),
    unmatched: people
      .filter((p) => p.matched === 0)
      .map((p) => ({
        person_id: p.a.person_id,
        reasons: p.a.applications.flatMap((ids, preference) =>
          [...new Set(ids)].sort(cmpId).map((job_id) => ({ preference, job_id, reason: reasonOf(p, job_id) })),
        ),
      }))
      .sort((a, b) => cmpId(a.person_id, b.person_id)),
  };
}

export interface ShiftPost {
  readonly start_minute: number;
  readonly slots: number;
  readonly openings: number;
}

/**
 * 代行計画の仕事を 1 人 4 枠ずつの勤務に分け、開始時刻を均等に散らす（time.md §5.3）。
 * 端数の勤務（1〜3 枠）は最後の開始時刻に置く。同じ時刻・同じ枠数は 1 つの求人にまとめる。
 */
export function splitProxyWork(totalSlots: number, activity: 'bake' | 'other', r: Rules): ShiftPost[] {
  assertNat(totalSlots, 'total slots');
  const p = r.time.proxy;
  const range = p.shift_starts[activity];
  const starts = idiv(range.last_minute - range.first_minute, p.shift_start_step_minutes) + 1;
  const full = idiv(totalSlots, p.shift_slots);
  const rest = totalSlots % p.shift_slots;
  const shifts = full + (rest > 0 ? 1 : 0);
  const posts: { start_minute: number; slots: number; openings: number }[] = [];
  for (let i = 0; i < shifts; i++) {
    const start_minute = range.first_minute + idiv(i * starts, shifts) * p.shift_start_step_minutes;
    const slots = i < full ? p.shift_slots : rest;
    const last = posts[posts.length - 1];
    if (last && last.start_minute === start_minute && last.slots === slots) last.openings++;
    else posts.push({ start_minute, slots, openings: 1 });
  }
  return posts;
}
