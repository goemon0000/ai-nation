import { describe, expect, it } from 'vitest';
import type { Prng } from '@ai-nation/core';
import { matchJobs, reserveFromFunds, splitProxyWork, type Applicant, type Commitment, type Job, type MatchInput, type MatchResult } from '../src/index.ts';
import { lotOf, rng, rules, sum } from './helpers.ts';

const TRAVEL = 15;
const DAY = 1440;

const job = (job_id: string, over: Partial<Job> = {}): Job => ({
  job_id,
  employer: 'org_1',
  payer: 'acc_1',
  rule: 'spread',
  public_works: false,
  place: 'town',
  hourly_wage: 100n,
  slots: 4,
  openings: 1,
  filled: 0,
  start_day: 1,
  days: 1,
  start_minute: 480,
  ...over,
});
const person = (person_id: string, applications: string[][], over: Partial<Applicant> = {}): Applicant => ({
  person_id,
  applications,
  previous_employer: null,
  capacity_slots: 32,
  commitments: [],
  relieved: false,
  assigned_today: false,
  income: 0n,
  ...over,
});
const run = (jobs: Job[], applicants: Applicant[], over: Partial<MatchInput> = {}): MatchResult =>
  matchJobs(
    {
      jobs,
      applicants,
      now: DAY,
      can_reserve: () => true,
      // 抽選のキーは ID そのまま = ID の小さい順
      lots: { person: (id) => id, job: (_, id) => id },
      ...over,
    },
    rules,
  );
const pairs = (r: MatchResult): string[] => r.assignments.map((a) => `${a.person_id}:${a.job_id}`);

describe('経営者の求人（lottery）', () => {
  const own = (id: string, over: Partial<Job> = {}): Job => job(id, { rule: 'lottery', ...over });
  it('抽選の順に、志望順位の高い求人へ 1 人 1 件', () => {
    const r = run([own('j1'), own('j2', { start_minute: 600 })], [person('p2', [['j1'], ['j2']]), person('p1', [['j1'], ['j2']]), person('p3', [['j1']])]);
    expect(pairs(r)).toEqual(['p1:j1', 'p2:j2']);
    expect(r.assignments[1]).toMatchObject({ preference: 1, first_day_wage: 100n, rule: 'lottery' });
    expect(r.unmatched).toEqual([{ person_id: 'p3', reasons: [{ preference: 0, job_id: 'j1', reason: 'full' }] }]);
    expect(r.open).toEqual([]);
  });
  it('決まらなかった理由と残った空き', () => {
    const at = (start: number, end: number, place: string | null = 'town'): Commitment => ({ start: DAY + start, end: DAY + end, slots: 4, place });
    const jobs = [own('early', { start_day: 0 }), own('long', { slots: 32 }), own('poor', { payer: 'acc_0' }), own('ok', { openings: 3, start_minute: 600 })];
    const r = run(jobs, [
      person('p1', [['early'], ['long'], ['poor', 'none']], { capacity_slots: 24 }),
      person('p2', [['ok']], { commitments: [at(540, 601)] }),
      person('p3', [['ok']], { commitments: [at(540, 590, 'field')] }),
      person('p4', [['ok']], { commitments: [at(540, 585, 'field')] }),
      person('p5', [['ok']], { commitments: [at(540, 600)] }),
    ], { can_reserve: reserveFromFunds(new Map([['acc_1', 99999n]])) });
    expect(pairs(r)).toEqual(['p4:ok', 'p5:ok']); // 移動 15 分が空く / 同じ勤務地は続けて働ける
    expect(r.unmatched.map((u) => [u.person_id, u.reasons.map((x) => x.reason)])).toEqual([
      ['p1', ['started', 'capacity', 'unknown_job', 'payer_funds']],
      ['p2', ['time_conflict']],
      ['p3', ['time_conflict']],
    ]);
    expect(r.open).toEqual([
      { job_id: 'early', openings_left: 1 },
      { job_id: 'long', openings_left: 1 },
      { job_id: 'ok', openings_left: 1 },
      { job_id: 'poor', openings_left: 1 },
    ]);
  });
  it('複数日の契約は、どの日の予定とも重ならない', () => {
    const busy: Commitment = { start: 3 * DAY + 500, end: 3 * DAY + 560, slots: 4, place: 'town' };
    const run3 = (days: number): string[] => pairs(run([own('j', { days })], [person('p', [['j']], { commitments: [busy] })]));
    expect(run3(2)).toEqual(['p:j']);
    expect(run3(3)).toEqual([]);
  });
});

describe('代行・公共事業（spread）', () => {
  it('割り当ての無い人 → 所得の少ない順 → 抽選。1 人複数件も可', () => {
    const jobs = ['j1', 'j2', 'j3', 'j4'].map((id, i) => job(id, { start_minute: 480 + 60 * i }));
    const all = [jobs.map((j) => j.job_id)];
    const r = run(jobs, [person('p1', all, { income: 50n }), person('p2', all, { assigned_today: true }), person('p3', all, { income: 50n })]);
    expect(r.assignments.map((a) => a.person_id)).toEqual(['p1', 'p3', 'p2', 'p2']);
    expect(r.assignments[3]?.basis).toEqual({ had_assignment: true, relief_priority: false, income: 100n });
  });
  it('救済の対象者の優先は公共事業だけ', () => {
    const rich = { relieved: true, income: 900n };
    const go = (public_works: boolean): string[] => pairs(run([job('j', { public_works })], [person('p1', [['j']]), person('p2', [['j']], rich)]));
    expect(go(true)).toEqual(['p2:j']);
    expect(go(false)).toEqual(['p1:j']);
  });
  it('割り当ての無い人は、救済の対象者より先', () => {
    const r = run([job('j', { public_works: true })], [person('p1', [['j']], { relieved: true, assigned_today: true }), person('p2', [['j']], { income: 900n })]);
    expect(pairs(r)).toEqual(['p2:j']);
  });
  it('1 つの条件の中は 埋まった割合 → 前の雇い主 → 抽選', () => {
    const j = (id: string, employer: string, filled: number, openings: number): Job => job(id, { employer, filled, openings });
    const one = (jobs: Job[]) => run(jobs, [person('p', [jobs.map((x) => x.job_id)], { previous_employer: 'org_2' })]).assignments[0];
    expect(one([j('a', 'org_1', 1, 3), j('b', 'org_2', 1, 2)])).toMatchObject({ job_id: 'a', job_by_lot: false });
    expect(one([j('a', 'org_1', 1, 2), j('b', 'org_2', 2, 4)])).toMatchObject({ job_id: 'b', job_by_lot: false });
    expect(one([j('b', 'org_1', 0, 2), j('a', 'org_1', 0, 4)])).toMatchObject({ job_id: 'a', job_by_lot: true });
  });
  it('経営者の求人を先に照合する', () => {
    const r = run([job('s'), job('own', { rule: 'lottery', start_minute: 600 })], [person('p', [['s'], ['own']])]);
    expect(pairs(r)).toEqual(['p:own', 'p:s']);
  });
  it('賃金を予約できる所まで', () => {
    const r = run([job('j', { openings: 5 })], ['p1', 'p2', 'p3'].map((p) => person(p, [['j']])), { can_reserve: reserveFromFunds(new Map([['acc_1', 299n]])) });
    expect(pairs(r)).toEqual(['p1:j', 'p2:j']);
    expect(r.unmatched[0]?.reasons[0]?.reason).toBe('payer_funds');
  });
  it('応募が 4 つ・重複・空きを超えた filled は例外', () => {
    expect(() => run([], [person('p', [[], [], [], []])])).toThrow();
    expect(() => run([job('j'), job('j')], [])).toThrow();
    expect(() => run([], [person('p', []), person('p', [])])).toThrow();
    expect(() => run([job('j', { filled: 2 })], [])).toThrow();
  });
});

/** 仕様の文をそのままなぞる遅い実装。1 件ごとに全員を並べ直す。 */
function naive(input: MatchInput): string[] {
  const out: string[] = [];
  const filled = new Map(input.jobs.map((j) => [j.job_id, j.filled]));
  const paid = new Map<string, bigint>();
  const st = input.applicants.map((a) => ({ a, busy: [...a.commitments], income: a.income, assigned: a.assigned_today }));
  type S = (typeof st)[number];
  const wage = (j: Job): bigint => (j.hourly_wage * BigInt(j.slots)) / 4n;
  const times = (j: Job): Commitment[] =>
    Array.from({ length: j.days }, (_, i) => {
      const start = (j.start_day + i) * DAY + j.start_minute;
      return { start, end: start + j.slots * 15, slots: j.slots, place: j.place };
    });
  const can = (p: S, j: Job): boolean => {
    if (j.start_day * DAY + j.start_minute < input.now) return false;
    if ((filled.get(j.job_id) as number) >= j.openings) return false;
    if (!input.can_reserve(j, wage(j), paid.get(j.payer) ?? 0n)) return false;
    return times(j).every((t) => {
      const day = Math.floor(t.start / DAY);
      const used = sum(p.busy.filter((b) => Math.floor(b.start / DAY) === day).map((b) => b.slots));
      if (used + j.slots > p.a.capacity_slots) return false;
      return p.busy.every((b) => {
        const gap = b.place !== null && b.place !== t.place ? TRAVEL : 0;
        return b.end + gap <= t.start || t.end + gap <= b.start;
      });
    });
  };
  const choose = (p: S, rule: Job['rule']): Job | null => {
    for (const ids of p.a.applications) {
      let js = input.jobs.filter((j) => j.rule === rule && ids.includes(j.job_id) && can(p, j));
      if (p.a.relieved && rule === 'spread' && js.some((j) => j.public_works)) js = js.filter((j) => j.public_works);
      js.sort((x, y) => {
        const d = (filled.get(x.job_id) as number) * y.openings - (filled.get(y.job_id) as number) * x.openings;
        if (d !== 0) return d;
        const e = Number(y.employer === p.a.previous_employer) - Number(x.employer === p.a.previous_employer);
        if (e !== 0) return e;
        return input.lots.job(p.a.person_id, x.job_id) < input.lots.job(p.a.person_id, y.job_id) ? -1 : 1;
      });
      if (js[0]) return js[0];
    }
    return null;
  };
  const take = (p: S, j: Job): void => {
    out.push(`${p.a.person_id}:${j.job_id}`);
    filled.set(j.job_id, (filled.get(j.job_id) as number) + 1);
    paid.set(j.payer, (paid.get(j.payer) ?? 0n) + wage(j));
    p.busy.push(...times(j));
    p.income += wage(j);
    p.assigned = true;
  };
  const byLot = (x: S, y: S): number => (input.lots.person(x.a.person_id) < input.lots.person(y.a.person_id) ? -1 : 1);
  for (const p of [...st].sort(byLot)) {
    const j = choose(p, 'lottery');
    if (j) take(p, j);
  }
  for (;;) {
    const c = st.flatMap((p) => {
      const j = choose(p, 'spread');
      return j ? [{ p, j }] : [];
    });
    c.sort(
      (x, y) =>
        Number(x.p.assigned) - Number(y.p.assigned) ||
        Number(y.p.a.relieved && y.j.public_works) - Number(x.p.a.relieved && x.j.public_works) ||
        Number(x.p.income - y.p.income) ||
        byLot(x.p, y.p),
    );
    if (!c[0]) return out;
    take(c[0].p, c[0].j);
  }
}

const randomInput = (g: Prng, seed: string): MatchInput => {
  const jobs = Array.from({ length: g.range(1, 9) }, (_, i) => {
    const openings = g.range(1, 4);
    const pay = g.range(1, 3);
    return job(`job_${i}`, {
      rule: g.int(3) === 0 ? 'lottery' : 'spread',
      public_works: g.int(3) === 0,
      employer: `org_${g.range(1, 3)}`,
      payer: `acc_${pay}`,
      place: ['town', 'field'][g.int(2)] as string,
      hourly_wage: BigInt(g.range(50, 130)),
      slots: g.range(1, 12),
      openings,
      filled: g.int(openings + 1),
      start_day: g.range(0, 2),
      days: g.range(1, 3),
      start_minute: g.range(0, 90) * 15,
    });
  });
  const applicants = Array.from({ length: g.range(1, 9) }, (_, i) =>
    person(`per_${i}`, Array.from({ length: g.int(4) }, () => jobs.filter(() => g.int(2) === 0).map((j) => j.job_id)), {
      previous_employer: g.int(2) ? `org_${g.range(1, 3)}` : null,
      capacity_slots: [8, 16, 24, 32][g.int(4)] as number,
      commitments: g.int(2) ? [{ start: DAY + g.range(0, 60) * 15, end: DAY + 1000, slots: g.int(9), place: [null, 'town', 'field'][g.int(3)] as string | null }] : [],
      relieved: g.int(3) === 0,
      assigned_today: g.int(3) === 0,
      income: BigInt(g.int(4) * 100),
    }),
  );
  const lot = lotOf(seed, 'job_match');
  return {
    jobs,
    applicants,
    now: DAY,
    can_reserve: reserveFromFunds(new Map([1, 2, 3].map((k) => [`acc_${k}`, BigInt(g.int(900))]))),
    lots: { person: lot, job: (p, j) => lot(`${p}/${j}`) },
  };
};

describe('照合の性質（無作為 2,000 回）', () => {
  it('素朴な実装と、決まる順まで一致する。入力の順に依らない', () => {
    const g = rng('match');
    let total = 0;
    let multi = 0;
    for (let i = 0; i < 2000; i++) {
      const input = randomInput(g, `s${i}`);
      const r = matchJobs(input, rules);
      expect(pairs(r)).toEqual(naive(input));
      expect(matchJobs({ ...input, jobs: g.shuffle(input.jobs), applicants: g.shuffle(input.applicants) }, rules)).toEqual(r);
      total += r.assignments.length;
      if (new Set(r.assignments.map((a) => a.person_id)).size < r.assignments.length) multi++;
    }
    // 空の照合ばかりを比べていないこと
    expect(total).toBeGreaterThan(3000);
    expect(multi).toBeGreaterThan(100);
  });
  it('救済の優先が途中で変わる人が多くても、素朴な実装と一致する', () => {
    const g = rng('match-relief');
    for (let i = 0; i < 150; i++) {
      const jobs = Array.from({ length: g.range(10, 24) }, (_, k) =>
        job(`job_${k}`, { public_works: g.int(2) === 0, openings: g.range(1, 2), start_minute: 420 + 60 * g.int(12) }),
      );
      const applicants = Array.from({ length: g.range(10, 24) }, (_, k) =>
        person(`per_${k}`, [0, 1, 2].map(() => jobs.filter(() => g.int(3) === 0).map((j) => j.job_id)), {
          relieved: g.int(3) > 0,
          assigned_today: g.int(4) === 0,
          income: BigInt(g.int(5) * 50),
        }),
      );
      const lot = lotOf(`r${i}`, 'job_match');
      const input: MatchInput = { jobs, applicants, now: DAY, can_reserve: () => true, lots: { person: lot, job: (p, j) => lot(`${p}/${j}`) } };
      expect(pairs(matchJobs(input, rules))).toEqual(naive(input));
    }
  });
  it('枠・時間・空き・資金を破らない', () => {
    const g = rng('match-limits');
    for (let i = 0; i < 2000; i++) {
      const input = randomInput(g, `t${i}`);
      const r = matchJobs(input, rules);
      const jobs = new Map(input.jobs.map((j) => [j.job_id, j]));
      for (const j of input.jobs) {
        const n = r.assignments.filter((a) => a.job_id === j.job_id).length;
        expect(j.filled + n).toBeLessThanOrEqual(j.openings);
        expect(r.open.find((o) => o.job_id === j.job_id)?.openings_left ?? 0).toBe(j.openings - j.filled - n);
      }
      const paid = new Map<string, bigint>();
      for (const a of r.assignments) {
        const j = jobs.get(a.job_id) as Job;
        expect(input.can_reserve(j, a.first_day_wage, paid.get(j.payer) ?? 0n)).toBe(true);
        paid.set(j.payer, (paid.get(j.payer) ?? 0n) + a.first_day_wage);
      }
      for (const a of input.applicants) {
        const mine = r.assignments.filter((x) => x.person_id === a.person_id);
        const added = mine.flatMap((x) => {
          const j = jobs.get(x.job_id) as Job;
          expect(a.applications[x.preference]).toContain(x.job_id);
          return Array.from({ length: j.days }, (_, d) => {
            const start = (j.start_day + d) * DAY + j.start_minute;
            return { start, end: start + j.slots * 15, slots: j.slots, place: j.place as string | null };
          });
        });
        const all = [...a.commitments, ...added];
        for (const x of added) {
          const same = all.filter((c) => Math.floor(c.start / DAY) === Math.floor(x.start / DAY));
          expect(sum(same.map((c) => c.slots))).toBeLessThanOrEqual(a.capacity_slots);
          for (const y of all) if (y !== x) {
            const gap = y.place !== null && y.place !== x.place ? TRAVEL : 0;
            expect(x.end + gap <= y.start || y.end + gap <= x.start).toBe(true);
          }
        }
      }
    }
  });
  it('1,000 人・1,000 勤務でも数秒で終わる', () => {
    const jobs = Array.from({ length: 1000 }, (_, i) => job(`job_${i}`, { employer: `org_${i % 40}`, start_minute: 420 + 60 * (i % 12), public_works: i % 5 === 0 }));
    const third = (k: number): string[] => jobs.filter((_, i) => i % 3 === k).map((j) => j.job_id);
    const people = Array.from({ length: 1000 }, (_, i) => person(`per_${i}`, [third(0), third(1), third(2)], { relieved: i % 9 === 0, income: BigInt(i % 7) }));
    const t = performance.now();
    const r = run(jobs, people);
    const ms = performance.now() - t;
    console.log(`match 1000x1000: ${ms.toFixed(0)} ms`);
    expect(r.assignments).toHaveLength(1000);
    expect(new Set(r.assignments.map((a) => a.person_id)).size).toBe(1000);
    expect(ms).toBeLessThan(20000);
  });
});

describe('代行の求人の分割', () => {
  it('例: 世話の 30 枠', () => {
    const p = splitProxyWork(30, 'other', rules);
    expect(sum(p.map((x) => x.openings))).toBe(8);
    expect(p[0]).toEqual({ start_minute: 420, slots: 4, openings: 1 });
    expect(p[p.length - 1]?.slots).toBe(2);
    // パン焼きは開始時刻が 6 つしか無いので、重なる時刻がある
    expect(splitProxyWork(30, 'bake', rules)[0]).toEqual({ start_minute: 240, slots: 4, openings: 2 });
    expect(splitProxyWork(0, 'bake', rules)).toEqual([]);
    expect(splitProxyWork(3, 'bake', rules)).toEqual([{ start_minute: 240, slots: 3, openings: 1 }]);
  });
  it('枠の計が変わらず、時間帯に収まり、人数の差は 1 時刻あたり 1 人まで', () => {
    for (const kind of ['bake', 'other'] as const) {
      const [first, last] = kind === 'bake' ? [240, 540] : [420, 1080];
      const starts = (last - first) / 60 + 1;
      for (let total = 1; total <= 400; total++) {
        const p = splitProxyWork(total, kind, rules);
        expect(sum(p.map((x) => x.slots * x.openings))).toBe(total);
        const at = new Map<number, number>();
        for (const x of p) {
          expect(x.start_minute >= first && x.start_minute <= last && (x.start_minute - first) % 60 === 0).toBe(true);
          expect(x.slots).toBeLessThanOrEqual(4);
          at.set(x.start_minute, (at.get(x.start_minute) ?? 0) + x.openings);
        }
        const shifts = Math.ceil(total / 4);
        expect(at.size).toBe(Math.min(starts, shifts));
        expect(Math.max(...at.values()) - Math.min(...at.values())).toBeLessThanOrEqual(1);
      }
    }
  });
});
