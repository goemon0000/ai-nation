import './no-substitute.ts';
import { tiebreakKey, type EventEnvelope } from '@ai-nation/core';
import { EXT, NAT, type LedgerOp } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { contractOf, endWork, settleShift, shiftOf, skipShift } from '../src/flows/shared/labor.ts';
import { brokenInvariants, createRuntime, engineParts } from '../src/index.ts';
import { accept, defineCommand, type Ctx, type Flow, type StateModule } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import { paidWork } from '../src/state/labor.ts';
import { changeHunger, people } from '../src/state/people.ts';
import { acc, advanceShapes, at, crashEverywhere, economyHash, options, per, reliefByHand, replayOnly, rules, run, Script, type Run } from './harness.ts';

/** 町と事業体は、ほかの担当の部品ができるまで試験用の物で置く。救済はその日の一覧だけを置く。 */
const holder = (slice: 'gov' | 'orgs' | 'relief', type: string, apply: (own: any, d: any) => void): StateModule =>
  ({ slice, appliers: { [type]: (own: any, e: EventEnvelope) => apply(own, structuredClone(e.data)) }, derive: () => null, refs: slice === 'gov' || slice === 'orgs' ? { [`${slice}.deadline`.replace('orgs', 'org')]: () => false } : {}, invariants: () => [] }) as any;
const TOWN = 'gov_10001';
const ORG = 'org_10001';
const PROGRAMME = 'law_10001';
const gov = holder('gov', 'test.gov@1', (own, d) => {
  if (d.town) own.town = d.town;
  own.offices.mayor = d.mayor && { person: d.mayor };
  own.values = { ...own.values, income_tax_bp: d.tax, minimum_hourly_wage: d.minimum === null ? null : BigInt(d.minimum) };
  if (d.programme) own.programmes[d.programme.id] = { ...d.programme, body: { ...d.programme.body, hourly_wage: BigInt(d.programme.body.hourly_wage) } };
});
const orgsHolder = holder('orgs', 'test.org@1', (own, d) => {
  own.orgs[d.id] = { ...d, manager_pay_cap: d.cap === null ? null : BigInt(d.cap), approvals: [], shares: { [per(1)]: 1 }, manager_seen_ms: 0 };
});
const noteSeen = (own: any, e: any): void => void (own.orgs[e.data.org_id].manager_seen_ms = e.data.uptime_ms);
const orgs: StateModule = { ...orgsHolder, appliers: { ...orgsHolder.appliers, 'org.manager_seen@1': noteSeen, 'org.day_closed@1': () => {} } } as any;
const relief = holder('relief', 'test.relief@1', (own, d) => {
  // 自分で買った人（`bought`）は、取り置きはあっても救済の対象ではない
  own.today = { day: d.day, eligible: d.who, kept: Object.fromEntries((d.bought ?? []).map((p: string) => [p, {}])), short: {} };
});

const id = (x: string) => x as ReturnType<Ctx['peek']>;
const note = (ctx: Ctx, more: object) => ctx.emit({ type: 'test.noted@1', visibility: 'admin', data: {}, ...more });
const acts: Record<string, (ctx: Ctx, p: any) => void> = {
  town: (ctx, { tax = 1000, minimum = null, mayor = null, wage, budget = '0', until = 9 }) => {
    const [a, h] = [ctx.peek('acc'), ctx.peek('hld')];
    const first = ctx.state.gov.town === null;
    const programme = wage && { id: PROGRAMME, body: { kind: 'public_works', work: 'road', hourly_wage: wage }, from_day: 0, until_day: until, hold: h };
    ctx.emit({
      type: 'test.gov@1',
      visibility: 'admin',
      data: { town: first ? { id: TOWN, name: 'T', acc: a } : null, tax, minimum, mayor, programme: programme ?? null },
      alloc: first ? [ctx.peek('gov'), a, ...(wage ? [h] : [])] : [],
      ledger: first
        ? [
            { op: 'open', acc: a, owner: TOWN, kind: 'entity' },
            ...(wage
              ? ([
                  { op: 'post', asset: NAT, legs: [[EXT.issue, `-${budget}`], [a, budget]] },
                  { op: 'hold', id: h, acc: a, asset: NAT, amt: budget, purpose: 'public_works' },
                ] satisfies LedgerOp[])
              : []),
          ]
        : [],
    });
  },
  org: (ctx, { manager = null, cap = null, nat = '1000', status = 'active' }) => {
    const known = ctx.state.orgs.orgs[ORG];
    const a = known?.acc ?? ctx.peek('acc');
    ctx.emit({
      type: 'test.org@1',
      visibility: 'admin',
      data: { id: ORG, name: 'O', kind: 'business', acc: a, status, manager, cap },
      alloc: known ? [] : [ctx.peek('org'), id(a)],
      ledger: known
        ? []
        : [{ op: 'open', acc: a, owner: ORG, kind: 'entity' }, { op: 'post', asset: NAT, legs: [[EXT.issue, `-${nat}`], [a, nat]] }],
    });
  },
  relief: (ctx, { who, day = 0, bought = [] }) => void ctx.emit({ type: 'test.relief@1', visibility: 'admin', data: { who, day, bought } }),
  hunger: (ctx, { who, hunger }) => changeHunger(ctx, [[who, hunger]]),
  money: (ctx, { to, amt }) => void note(ctx, { ledger: [{ op: 'post', asset: NAT, legs: [[EXT.issue, `${-BigInt(amt)}`], [to, amt]] }] }),
  leave_early: (ctx, { shift, worked }) => {
    const s = shiftOf(ctx, shift);
    settleShift(ctx, s, worked, { cancel: [s.no] }, () => {});
  },
  absent: (ctx, { shift }) => skipShift(ctx, shiftOf(ctx, shift), 'absent'),
  use_hold: (ctx, { hold, amt }) => void note(ctx, { ledger: [{ op: 'use', hold, legs: [[acc(1), amt]] }] }),
  gone: (ctx, { contract }) => endWork(ctx, contractOf(ctx, contract), 'employer_gone'),
};
const tester: Flow = {
  name: 'tester',
  occurrences: {},
  commands: Object.fromEntries(
    Object.entries(acts).map(([name, act]) => [
      `test.${name}`,
      defineCommand(Type.Record(Type.String(), Type.Unknown()), {
        budget: 'action',
        check: () => accept(null),
        run: (ctx, _, cmd) => act(ctx, cmd.payload),
      }),
    ]),
  ),
};
const parts = engineParts();
const world = options({
  registry: buildRegistry({
    ...parts,
    modules: [
      { ...people, appliers: { ...people.appliers, 'test.noted@1': () => {} } },
      ...parts.modules.filter((m) => m !== people && !['gov', 'orgs', 'relief'].includes(m.slice)),
      gov, orgs, relief,
    ],
    flows: [...reliefByHand(parts.flows, 'relief.assess'), tester],
    ownerless: parts.ownerless.filter((s) => !['gov', 'orgs', 'relief'].includes(s)),
  }),
});

const JOB = 'job_10001';
const CTR = 'ctr_10001';
const shift = (day: number, contract = CTR): string => `${contract}:${day}`;
/** 時間給 100・4 時間・9:00 から、1 日だけの求人。1 日の賃金は 400。 */
const offer = (more: object = {}) => ({ work: 'bake', hourly_wage: '100', start_day: 0, start_minute: 540, slots: 16, days: 1, openings: 1, ...more });
const apply = (...job_ids: string[]) => ({ applications: job_ids.map((job_id) => ({ job_id })) });
const wish = (w: object = {}) => ({ applications: [{ wish: w }] });
const FED = { goods: { bread: 30 } };
const start = (n = 2): Script => new Script(Array.from({ length: n }, () => FED)).advance(0);
/** 1 が雇い、2 が応募して 1:30 の照合で決まる。 */
const hired = (more: object = {}, n = 2): Script =>
  start(n).command(1, 'job.offer', offer(more)).command(2, 'job.apply', apply(JOB)).advance(at(0, 1));
const go = (s: Script): Run => run(s.inputs, world);
const own = (r: Run) => r.rt.state.labor;
const nat = (r: Run, a: string): bigint => r.rt.state.ledger.balances[a]?.NAT ?? 0n;
const held = (r: Run): bigint[] => Object.values(r.rt.state.ledger.holds).map((h) => h.left);
const of = (r: Run, type: string): any[] => r.events.filter((e) => e.type === `${type}@1`).map((e) => e.data);
const seen = (r: Run, type: string): string[] => r.events.filter((e) => e.type === `${type}@1`).map((e) => e.visibility);
const codes = (r: Run): (string | undefined)[] => r.results.map((x) => x.error?.code);
/** 最後のコマンドが断られ、経済の状態が変わらない。 */
function refused(s: Script, person: number, type: string, payload: unknown, code: string): void {
  // 断られたコマンドも 1 日の回数には数えるので、回数だけは比べない
  const hash = (r: Run) => economyHash({ ...r.rt.state, quota: {} });
  const before = hash(go(s));
  s.command(person, type, payload);
  const after = go(s);
  expect(codes(after).at(-1), JSON.stringify(payload)).toBe(code);
  expect(hash(after)).toBe(before);
  s.inputs.pop();
}

describe('求人', () => {
  it('公開され、取り下げると応募も消える', () => {
    const s = start(3).command(1, 'job.offer', offer()).command(1, 'job.offer', offer({ slots: 4 }));
    s.command(2, 'job.apply', apply(JOB, 'job_20001')).command(3, 'job.apply', apply(JOB));
    const r = go(s);
    expect(own(r).jobs[JOB]).toMatchObject({ opened_at: 0, by: 'hand', job: { payer: acc(1), rule: 'lottery', hourly_wage: 100n, filled: 0 } });
    expect(seen(r, 'job.opened')).toEqual(['public', 'public']);
    expect(seen(r, 'job.applied')).toEqual([`self:${per(2)}`, `self:${per(3)}`]);
    const after = go(s.command(1, 'job.withdraw', { job_id: JOB }));
    expect(Object.keys(own(after).jobs)).toEqual(['job_20001']);
    expect(own(after).applications).toEqual({ [per(2)]: [{ job_id: 'job_20001' }] });
    refused(s, 2, 'job.withdraw', { job_id: 'job_20001' }, 'FORBIDDEN');
    refused(s, 1, 'job.withdraw', { job_id: JOB }, 'NOT_FOUND');
  });

  it('決まりに合わない物は断り、何も変えない', () => {
    const s = start().command(1, 'test.town', { minimum: '80' }).advance(at(0, 9));
    const bad = (more: object, code: string) => refused(s, 1, 'job.offer', offer({ start_day: 1, ...more }), code);
    bad({ hourly_wage: '79' }, 'RULE_VIOLATION');
    bad({ slots: 5 }, 'RULE_VIOLATION');
    bad({ start_minute: 541 }, 'RULE_VIOLATION');
    bad({ start_day: 15 }, 'RULE_VIOLATION');
    bad({ start_day: 0 }, 'DEADLINE_PASSED'); // 始まりがちょうど今
    bad({ hourly_wage: undefined }, 'SCHEMA_INVALID');
    bad({ days: 31 }, 'SCHEMA_INVALID');
    bad({ programme_id: TOWN }, 'RULE_VIOLATION');
    bad({ employer: per(2) }, 'NOT_FOUND');
    bad({ employer: TOWN }, 'FORBIDDEN');
    expect(codes(go(s.command(1, 'job.offer', offer({ start_day: 1, hourly_wage: '80' })).command(1, 'job.offer', offer({ start_day: 14 }))))).toEqual(
      [undefined, undefined, undefined],
    );
    const free = start();
    refused(free, 1, 'job.offer', offer({ hourly_wage: '0' }), 'RULE_VIOLATION');
    refused(free, 1, 'job.offer', offer({ hourly_wage: '-5' }), 'RULE_VIOLATION');
  });

  it('始まりを過ぎた物と、最低賃金を下回った物は照合の時に閉じる', () => {
    const s = start().command(1, 'job.offer', offer({ start_minute: 15 })).command(1, 'job.offer', offer({ start_minute: 30 }));
    s.command(1, 'job.offer', offer()).command(1, 'job.offer', offer({ hourly_wage: '101' }));
    s.command(1, 'test.town', { minimum: '101' }).advance(at(0, 1));
    const r = go(s);
    expect(of(r, 'job.closed').map((d) => [d.job_id, d.reason])).toEqual([
      [JOB, 'started'], ['job_20001', 'below_minimum_wage'], ['job_30001', 'below_minimum_wage'],
    ]);
  });

  it('事業体の求人は、営業中に経営者だけが出す', () => {
    const s = start(3).command(1, 'test.org', { manager: per(1) });
    refused(s, 2, 'job.offer', offer({ employer: ORG }), 'FORBIDDEN');
    s.command(1, 'job.offer', offer({ employer: ORG })).command(2, 'job.apply', apply(JOB));
    const r = go(s);
    expect(r.events.find((e) => e.type === 'job.opened@1')).toMatchObject({ actor: ORG, data: { by: per(1) } });
    const day = go(s.advance(at(0, 14)));
    expect(nat(day, r.rt.state.orgs.orgs[ORG]?.acc as string)).toBe(600n);
    expect(nat(day, acc(2))).toBe(1400n);
    expect(seen(day, 'wage.paid')).toEqual([`parties:${per(1)},${per(2)}`]);
    s.command(1, 'job.offer', offer({ employer: ORG, start_day: 1 })).command(1, 'test.org', { manager: null, status: 'liquidating' });
    refused(s, 1, 'job.offer', offer({ employer: ORG, start_day: 1 }), 'FORBIDDEN');
    expect(of(go(s.advance(at(0, 15))), 'job.closed').at(-1)).toMatchObject({ job_id: 'job_20001', reason: 'employer_gone' });
  });
});

describe('応募', () => {
  it('3 件まで、出し直すと入れ替わり、取り下げられる', () => {
    const s = start().command(1, 'job.offer', offer()).command(1, 'job.offer', offer({ slots: 4 }));
    refused(s, 2, 'job.apply', { applications: [{ wish: {} }, { wish: {} }, { wish: {} }, { wish: {} }] }, 'QUOTA_EXCEEDED');
    refused(s, 2, 'job.apply', { applications: [] }, 'SCHEMA_INVALID');
    refused(s, 2, 'job.apply', apply(JOB, JOB), 'RULE_VIOLATION');
    refused(s, 2, 'job.apply', apply('job_90001'), 'NOT_FOUND');
    refused(s, 1, 'job.apply', apply(JOB), 'FORBIDDEN'); // 自分の求人
    refused(s, 2, 'job.apply', wish({ start_between: [600, 540] }), 'RULE_VIOLATION');
    refused(s, 2, 'job.unapply', {}, 'INVALID_STATE');
    s.command(2, 'job.apply', apply(JOB)).command(2, 'job.apply', wish({ min_hourly_wage: '90' }));
    expect(own(go(s)).applications[per(2)]).toEqual([
      { wish: { work: null, employer: null, min_hourly_wage: 90n, start_between: null } },
    ]);
    expect(own(go(s.command(2, 'job.unapply'))).applications).toEqual({});
  });

  it('条件の応募は、全部の条件に合う求人だけに当てはまり、後から出た求人にも効く', () => {
    const w = { work: 'bake', employer: per(1), min_hourly_wage: '100', start_between: [540, 600] };
    const matched = (more: object, by = 1) => {
      const s = start(3).command(2, 'job.apply', wish(w)).advance(at(0, 1)).command(by, 'job.offer', offer(more)).advance(at(0, 2));
      return of(go(s), 'contract.made').length;
    };
    expect(matched({})).toBe(1);
    expect(matched({ start_minute: 600 })).toBe(1);
    expect(matched({ start_minute: 615 })).toBe(0);
    expect(matched({ start_minute: 525 })).toBe(0);
    expect(matched({ hourly_wage: '99' })).toBe(0);
    expect(matched({ work: 'farm' })).toBe(0);
    expect(matched({}, 3)).toBe(0);
  });

  it('自分の求人には条件の応募も当たらない。経営者は決めた上限までなら自分の事業体で働ける', () => {
    expect(of(go(start().command(1, 'job.apply', wish()).command(1, 'job.offer', offer()).advance(at(0, 1))), 'contract.made')).toEqual([]);
    const manager = (cap: string | null, hourly_wage = '100') =>
      of(
        go(
          start().command(1, 'test.org', { manager: per(1), cap }).command(1, 'job.apply', wish())
            .command(1, 'job.offer', offer({ employer: ORG, hourly_wage })).advance(at(0, 1)),
        ),
        'contract.made',
      ).length;
    expect([manager('100'), manager('99')]).toEqual([1, 0]);
    // 上限を決めていなければ町の中央値まで。払った勤務がまだ無いので、基準の時間給の 100
    expect([manager(null), manager(null, '101'), manager('101', '101')]).toEqual([1, 0, 1]);
  });

  it('上限の無い経営者の線は、払った勤務の中央値と一緒に動き、8 日目に基準へ戻る', () => {
    const wage = (hourly_wage: string, day: number) => {
      const s = start(3).command(1, 'job.offer', offer({ hourly_wage: '120' })).command(2, 'job.apply', apply(JOB)).advance(at(0, 14));
      // パンは 3 日目に腐る。空腹で働ける枠が減る分を除く（枠は 0:00 に決まる）
      s.advance(at(day - 1, 23)).command(3, 'test.hunger', { who: per(3), hunger: 0 });
      s.command(3, 'test.org', { manager: per(3) }).advance(at(day, 0));
      s.command(3, 'job.apply', wish()).command(3, 'job.offer', offer({ employer: ORG, hourly_wage, start_day: day })).advance(at(day, 1));
      return of(go(s), 'contract.made').filter((d) => d.contract.employer === ORG).length;
    };
    expect([wage('120', 1), wage('121', 1), wage('120', 6), wage('120', 7), wage('100', 7)]).toEqual([1, 0, 1, 0, 1]);
  });
});

describe('照合', () => {
  it('毎時 30 分に決まり、契約・勤務・初日の賃金の予約が同じ取引でできる', () => {
    const r = go(hired({ days: 3 }));
    const tx = r.txs.find((t) => t.kind === 'labor.batch' && t.events.length > 0);
    expect(tx?.game_time).toBe(30);
    expect(tx?.events.map((e) => e.type)).toEqual(['contract.made@1', 'shift.planned@1', 'job.closed@1']);
    expect(own(r).contracts[CTR]).toMatchObject({ person: per(2), employer: per(1), hourly_wage: 100n, first_day: 0, until_day: 3, ends_day: null });
    expect(own(r).shifts).toEqual({ [shift(0)]: expect.objectContaining({ start: 540, end: 780, slots: 16, status: 'planned' }) });
    expect(held(r)).toEqual([400n]);
    expect(seen(r, 'contract.made')).toEqual([`parties:${per(1)},${per(2)}`]);
    expect([own(r).jobs, own(r).applications]).toEqual([{}, {}]);
    expect(r.rt.derived.labor).toEqual({ shifts_of: { [per(2)]: [shift(0)] }, contracts_of: { [per(2)]: [CTR] }, staff_of: { [per(1)]: [CTR] } });
  });

  it('払える人数だけ雇い、残りの求人と応募は残る', () => {
    const s = start(5).command(1, 'job.offer', offer({ openings: 3 }));
    for (const n of [2, 3, 4, 5]) s.command(n, 'job.apply', apply(JOB));
    const r = go(s.advance(at(0, 1)));
    expect(Object.keys(own(r).contracts)).toHaveLength(2); // 1000 で 400 を 2 人
    expect(own(r).jobs[JOB]?.job.filled).toBe(2);
    expect(Object.keys(own(r).applications)).toHaveLength(2);
    // お金が入ると次の照合で決まり、満員になって閉じる
    const more = go(s.command(1, 'test.money', { to: acc(1), amt: '200' }).advance(at(0, 2)));
    expect(Object.keys(own(more).contracts)).toHaveLength(3);
    expect(of(more, 'job.closed')).toEqual([{ by: null, employer: per(1), job_id: JOB, reason: 'filled' }]);
    expect(own(more).applications).toEqual({});
  });

  it('今ある勤務・契約の残りの日・働ける枠とぶつかる求人には決まらない', () => {
    const second = (more: object, first: object = {}) => {
      const s = hired({ days: 3, ...first }, 3).command(3, 'job.offer', offer({ hourly_wage: '10', ...more })).command(2, 'job.apply', wish());
      return Object.keys(own(go(s.advance(at(0, 2)))).contracts).length - 1;
    };
    expect(second({ start_minute: 600 })).toBe(0); // 今日の勤務と重なる
    expect(second({ start_day: 2 })).toBe(0); // まだ勤務の無い日の契約と重なる
    expect(second({ start_day: 3 })).toBe(1); // 契約の後
    expect(second({ start_minute: 780 })).toBe(0); // 違う場所への移動が要る
    expect(second({ start_minute: 795 })).toBe(1); // 16 枠と 16 枠でちょうど 1 日分
    expect(second({ start_minute: 795, slots: 32 })).toBe(0);
    expect(second({ start_day: 2, start_minute: 795, slots: 32 })).toBe(0);
  });

  it('終わった勤務の枠も、その日の働ける枠から引く', () => {
    const later = (slots: number, day = 0) => {
      const s = hired({ start_minute: 60, slots: 16 }, 3).advance(at(0, 6));
      expect(own(go(s))).toMatchObject({ day: 0, worked: { [per(2)]: 16 }, shifts: {}, contracts: {} });
      s.command(3, 'job.offer', offer({ slots, start_day: day, hourly_wage: '10' })).command(2, 'job.apply', wish()).advance(at(0, 7));
      return Object.keys(own(go(s)).contracts).length;
    };
    expect([later(16), later(32), later(32, 1)]).toEqual([1, 0, 1]);
  });

  it('応募者の事情を rules に渡す: 前の雇い主・今日の割り当て・救済・7 日の所得', () => {
    const s = hired({ start_minute: 60, slots: 4 }, 3).advance(at(0, 3)).command(2, 'job.apply', wish());
    s.command(1, 'test.relief', { who: [per(2)] }).command(1, 'job.offer', offer({ slots: 4 })).advance(at(0, 4));
    s.command(1, 'job.offer', offer({ slots: 4, start_minute: 900 })).advance(at(0, 5));
    expect(of(go(s), 'contract.made').map((d) => d.basis)).toMatchObject([
      { had_assignment: false, relief_priority: false, income: '0', rule: 'lottery', preference: 0 },
      { income: '100' },
      { income: '200' },
    ]);
    expect(own(go(s)).previous_employer).toEqual({ [per(2)]: per(1) });
    // 明日の勤務の賃金はまだ所得に数えない
    const ahead = hired({ start_day: 1 }).command(1, 'job.offer', offer({ slots: 4 })).command(2, 'job.apply', wish()).advance(at(0, 2));
    expect(of(go(ahead), 'contract.made')[1].basis).toMatchObject({ income: '0', had_assignment: false });
  });

  it('同じ条件の人は、世界の種で決まる抽選で選ぶ', () => {
    const s = start(5).command(1, 'job.offer', offer());
    for (const n of [2, 3, 4, 5]) s.command(n, 'job.apply', apply(JOB));
    const back = start(5).command(1, 'job.offer', offer());
    for (const n of [5, 4, 3, 2]) back.command(n, 'job.apply', apply(JOB));
    const who = (x: Script) => of(go(x.advance(at(0, 1))), 'contract.made').map((d) => d.contract.person);
    expect(who(s)).toEqual(who(back)); // 応募の順では決まらない
    // 抽選の値は種と時刻と人だけで決まる
    const { seed } = go(s).rt.state.world;
    for (const hour of [0, 1, 2, 3]) {
      const x = start(5).advance(at(0, hour)).command(1, 'job.offer', offer());
      for (const n of [2, 3, 4, 5]) x.command(n, 'job.apply', apply(JOB));
      const made = of(go(x.advance(at(0, hour + 1))), 'contract.made').map((d) => d.contract.person);
      const lot = (n: number) => tiebreakKey(seed, `labor.batch:${at(0, hour) + 30}`, 'job_match', per(n), 0);
      expect(made).toEqual([per([2, 3, 4, 5].sort((a, b) => (lot(a) < lot(b) ? -1 : 1))[0] as number)]);
    }
  });
});

describe('公共事業', () => {
  const works = (more: object = {}) => start(4).command(1, 'test.town', { mayor: per(1), wage: '100', budget: '1000', ...more });
  const body = (more: object = {}) => ({ employer: TOWN, programme_id: PROGRAMME, start_day: 0, start_minute: 540, slots: 16, days: 1, openings: 1, ...more });

  it('町長だけが、計画の仕事・賃金・期間で出す', () => {
    const s = works({ until: 2 });
    refused(s, 2, 'job.offer', body(), 'FORBIDDEN');
    refused(s, 1, 'job.offer', body({ programme_id: undefined }), 'NOT_FOUND');
    refused(s, 1, 'job.offer', body({ programme_id: 'law_20001' }), 'NOT_FOUND');
    refused(s, 1, 'job.offer', body({ hourly_wage: '500' }), 'RULE_VIOLATION');
    refused(s, 1, 'job.offer', body({ start_day: 1, days: 3 }), 'RULE_VIOLATION');
    expect(own(go(s.command(1, 'job.offer', body({ start_day: 1, days: 2 })))).jobs[JOB]).toMatchObject({
      work: 'road', job: { hourly_wage: 100n, payer: 'hld_10001', rule: 'spread' },
    });
  });

  it('賃金は計画の予約から払い、税は町に入る。使わない分は計画の予約に戻る', () => {
    const s = works().command(1, 'job.offer', body({ openings: 3 }));
    for (const n of [2, 3, 4]) s.command(n, 'job.apply', apply(JOB));
    s.advance(at(0, 10));
    const r = go(s);
    expect(Object.keys(own(r).contracts)).toHaveLength(2); // 1000 で 400 を 2 人
    expect(held(r)).toEqual([200n, 400n, 400n]);
    const town = r.rt.state.gov.town?.acc as string;
    expect(nat(r, town)).toBe(1000n);
    const early = Object.keys(own(r).shifts)[0] as string;
    const after = go(s.command(2, 'test.leave_early', { shift: early, worked: 8 }).advance(at(0, 14)));
    // 早退の 200 と全日の 400。税 10% は町へ戻るが、計画の予約には足さない
    expect(of(after, 'wage.paid')).toMatchObject([{ gross: '200', tax: '20' }, { gross: '400', tax: '40' }]);
    expect([held(after), nat(after, town)]).toEqual([[400n], 460n]);
  });

  it('救済の対象の人、割り当ての無い人、所得の少ない人の順に配る', () => {
    const s = works().command(1, 'job.offer', body({ start_minute: 60, slots: 4 })).command(3, 'job.apply', apply(JOB));
    s.advance(at(0, 1)).command(1, 'test.relief', { who: [per(4)] }).command(1, 'job.offer', body({ openings: 3 }));
    for (const n of [2, 3, 4]) s.command(n, 'job.apply', wish());
    const order = (x: Script) => of(go(x.advance(at(0, 2))), 'contract.made').slice(1).map((d) => d.contract.person);
    expect(order(s)).toEqual([per(4), per(2)]); // 3 は今日もう割り当てがあり、予算は 2 人分
  });

  it('救済は今日の分だけ、割り当ては所得より先に見る', () => {
    // 2 と 3 が 1 人分の求人に応募する。`one` だけに事情があるとき、だれに決まるか
    const pick = (one: number, day: number, before: (s: Script, other: number) => void) => {
      // 町が自分で出す求人が混ざらないように、予算の 1 日分を 1 枠に足りなくする
      const s = works({ budget: '10000', until: 999 });
      before(s, 5 - one);
      s.command(1, 'job.offer', body({ start_day: day })).command(2, 'job.apply', wish()).command(3, 'job.apply', wish());
      return of(go(s.advance(at(day, 3))), 'contract.made').at(-1).contract.person;
    };
    const both = (day: number, before: (s: Script, one: number, other: number) => void) =>
      [2, 3].map((one) => pick(one, day, (s, other) => before(s, one, other)));
    expect(both(0, (s, one) => s.command(1, 'test.relief', { who: [per(one)] }))).toEqual([per(2), per(3)]);
    const [a, b] = both(0, (s, one) => s.command(1, 'test.relief', { who: [per(one)], day: 1 }));
    expect(a).toBe(b); // 今日の救済でなければ抽選のまま
    const [c, d] = both(0, (s, one) => s.command(1, 'test.relief', { who: [], bought: [per(one)] }));
    expect(c).toBe(d); // 緊急の売りで自分で買った人も
    // 昨日 200 を得た人は、今日 100 の割り当てがある人より先
    const worked = both(1, (s, one, other) => {
      s.command(1, 'job.offer', body({ start_minute: 120, slots: 8 })).command(other, 'job.apply', apply(JOB)).advance(at(0, 5));
      s.command(1, 'job.offer', body({ start_day: 1, start_minute: 960, slots: 4 })).command(one, 'job.apply', apply('job_20001')).advance(at(1, 1));
    });
    expect(worked).toEqual([per(3), per(2)]);
  });
});

describe('勤務と賃金', () => {
  it('始まりに働き始め、終わりに予約から払い、所得税を町へ、契約は最後の支払いの後に終わる', () => {
    const s = hired().command(1, 'test.town', { tax: 1000 }).advance(at(0, 9));
    const working = go(s);
    expect(own(working).shifts[shift(0)]).toMatchObject({ status: 'working' });
    expect([nat(working, acc(1)), held(working)]).toEqual([1000n, [400n]]);
    const r = go(s.advance(at(0, 13)));
    expect(of(r, 'wage.paid')).toMatchObject([{ gross: '400', tax: '40', net: '360', unpaid: '0', counted: '400' }]);
    const town = r.rt.state.gov.town?.acc as string;
    expect([nat(r, acc(1)), nat(r, acc(2)), nat(r, town), held(r)]).toEqual([600n, 1360n, 40n, []]);
    expect(own(r)).toMatchObject({ contracts: {}, shifts: {}, unpaid: {}, wages7: { [per(2)]: { 0: 400n } }, previous_employer: { [per(2)]: per(1) } });
    expect(r.txs.find((t) => t.kind === 'shift.end')?.events.map((e) => e.type)).toEqual(['shift.ended@1', 'wage.paid@1', 'contract.ended@1']);
    expect(r.rt.derived.labor).toEqual({ shifts_of: {}, contracts_of: {}, staff_of: {} });
  });

  it('翌日の勤務は始まりに作り、賃金はその日の始まりに予約する', () => {
    const s = hired({ days: 3 }).advance(at(0, 9));
    expect(Object.values(own(go(s)).shifts).map((x) => [x.day, x.status, x.wage_hold !== null])).toEqual([
      [0, 'working', true], [1, 'planned', false],
    ]);
    const r = go(s.advance(at(2, 14)));
    expect(of(r, 'wage.paid').map((d) => d.day)).toEqual([0, 1]);
    // 3 日目は 200 しか残らず予約できないので勤務は無い
    expect(of(r, 'shift.dropped')).toMatchObject([{ day: 2, reason: 'no_funds', forgone: '0' }]);
    expect(of(r, 'contract.ended')).toMatchObject([{ reason: 'term' }]);
    expect([nat(r, acc(1)), nat(r, acc(2))]).toEqual([200n, 1800n]);
  });

  it('予約できない日は休みになり、お金が戻れば翌日から続く', () => {
    const s = hired({ days: 4 }).advance(at(1, 14)).command(1, 'test.money', { to: acc(1), amt: '199' }).advance(at(2, 14));
    s.command(1, 'test.money', { to: acc(1), amt: '1' }).advance(at(3, 14));
    const r = go(s);
    expect(of(r, 'shift.dropped').map((d) => d.day)).toEqual([2]);
    expect(of(r, 'wage.paid').map((d) => d.day)).toEqual([0, 1, 3]);
    expect(nat(r, acc(1))).toBe(0n);
  });

  it('早く上がると働いた枠だけ払い、残りを雇い主に返す。所得には勤務の分を数える', () => {
    const s = hired().advance(at(0, 10)).command(2, 'test.leave_early', { shift: shift(0), worked: 4 }).advance(at(0, 20));
    const r = go(s);
    expect(of(r, 'wage.paid')).toMatchObject([{ gross: '100', counted: '400' }]);
    expect([nat(r, acc(1)), nat(r, acc(2)), held(r)]).toEqual([900n, 1100n, []]);
    expect(own(r)).toMatchObject({ worked: { [per(2)]: 4 }, contracts: {} });
    const none = go(hired().advance(at(0, 9)).command(2, 'test.leave_early', { shift: shift(0), worked: 0 }));
    expect([nat(none, acc(1)), held(none), own(none).worked]).toEqual([1000n, [], {}]);
  });

  it('来なかった勤務は予約を返し、所得には数える', () => {
    const r = go(hired().command(1, 'test.absent', { shift: shift(0) }));
    expect(own(r)).toMatchObject({ shifts: {}, contracts: {}, wages7: { [per(2)]: { 0: 400n } }, worked: {} });
    expect(held(r)).toEqual([]);
  });

  it('予約が足りない分は未払いとして残る', () => {
    const s = hired().advance(at(0, 10)).command(1, 'test.use_hold', { hold: 'hld_10001', amt: '150' }).advance(at(0, 13));
    const r = go(s);
    expect(of(r, 'wage.paid')).toMatchObject([{ gross: '250', unpaid: '150' }]);
    expect(own(r).unpaid).toEqual({ [shift(0)]: { contract_id: CTR, person: per(2), employer: per(1), day: 0, amount: 150n } });
  });

  it('日をまたぐ勤務は始まった日の物で、翌日の枠を使わない', () => {
    const r = go(hired({ start_minute: 1320, slots: 32 }).advance(at(1, 6)));
    expect(of(r, 'wage.paid')).toMatchObject([{ day: 0, gross: '800' }]);
    expect(own(r)).toMatchObject({ worked: {}, wages7: { [per(2)]: { 0: 800n } } });
    // その朝にほかの人が終えた勤務の枠も消えない
    const s = hired({ start_minute: 1320, slots: 32 }, 3).command(1, 'job.offer', offer({ start_day: 1, start_minute: 60, slots: 4 }));
    const both = go(s.command(3, 'job.apply', wish()).advance(at(1, 7)));
    expect(own(both)).toMatchObject({ day: 1, shifts: {} });
    expect(own(both).worked).toEqual({ [per(3)]: 4 });
  });

  it('覚えている日数より長い所得を求める設定では始められない', () => {
    const start = (income_window_days: number) => () => createRuntime({
      ...world,
      rules: { ...rules, time: { ...rules.time, proxy: { ...rules.time.proxy, income_window_days: income_window_days as typeof rules.time.proxy.income_window_days } } },
    });
    expect(start(7)).not.toThrow();
    expect(start(8)).toThrow('income of 8 days');
  });

  it('払った勤務の時間給と枠を、勤務の日ごとに数える。払いの無い勤務は数えない', () => {
    // 2 は 16 枠、3 は 4 枠で早退、4 は来ない
    const s = start(5).command(1, 'job.offer', offer()).command(5, 'job.offer', offer({ hourly_wage: '80', openings: 2 }));
    s.command(2, 'job.apply', apply(JOB)).command(3, 'job.apply', apply('job_20001')).command(4, 'job.apply', apply('job_20001')).advance(at(0, 1));
    const planned = Object.values(own(go(s)).shifts);
    const of4 = planned.find((x) => x.person === per(4))?.id;
    const of3 = planned.find((x) => x.person === per(3))?.id;
    s.command(4, 'test.absent', { shift: of4 }).advance(at(0, 10)).command(3, 'test.leave_early', { shift: of3, worked: 4 }).advance(at(0, 14));
    const r = go(s);
    expect(own(r).paid7).toEqual({ 0: { 100: 16, 80: 4 } });
    expect(paidWork(r.rt.state)).toEqual(expect.arrayContaining([{ hourly: 100n, slots: 16 }, { hourly: 80n, slots: 4 }]));
    const twice = go(hired({ openings: 2 }, 3).command(3, 'job.apply', apply(JOB)).advance(at(0, 14)));
    expect(own(twice).paid7).toEqual({ 0: { 100: 32 } });
    const none = go(hired().advance(at(0, 9)).command(2, 'test.leave_early', { shift: shift(0), worked: 0 }));
    expect(own(none).paid7).toEqual({});
    // 日をまたぐ勤務は始まった日の物
    expect(own(go(hired({ start_minute: 1320, slots: 32 }).advance(at(1, 6)))).paid7).toEqual({ 0: { 100: 32 } });
  });

  it('所得は今日を含む 7 日分だけ残す', () => {
    const s = hired().advance(at(6, 23));
    expect(own(go(s)).wages7).toEqual({ [per(2)]: { 0: 400n } });
    expect(own(go(s)).paid7).toEqual({ 0: { 100: 16 } });
    const { wages7, paid7 } = own(go(s.advance(at(7, 0))));
    expect({ wages7, paid7 }).toEqual({ wages7: {}, paid7: {} });
  });
});

describe('働ける枠（空腹）', () => {
  /** 2 日目に 1: 4 枠、2: 16 枠の勤務（朝・昼）。空腹で働ける枠が減る。 */
  const day1 = (hunger: number) => {
    const s = start(3).command(1, 'job.offer', offer({ slots: 16, start_day: 1 })).command(2, 'job.apply', wish()).advance(at(0, 1));
    s.command(3, 'job.offer', offer({ slots: 16, start_day: 1, start_minute: 840, days: 2 })).advance(at(0, 20));
    return go(s.command(1, 'test.hunger', { who: per(2), hunger }).advance(at(1, 0)));
  };
  const slots = (r: Run) => Object.values(own(r).shifts).map((s) => [s.id, s.slots, s.end - s.start]);

  it('始まりの早い順に残し、遅い物を短くするか取りやめ、差額の予約を放す', () => {
    // 前の日に食べているので 0:00 に 1 戻る: 1 → 0、2 → 1、3 → 2
    expect(slots(day1(1))).toEqual([[shift(1), 16, 240], [shift(1, 'ctr_20001'), 16, 240]]);
    const cut = day1(2);
    expect(own(cut).capacity).toEqual({ [per(2)]: 24 });
    expect(slots(cut)).toEqual([[shift(1), 16, 240], [shift(1, 'ctr_20001'), 8, 120]]);
    expect(held(cut)).toEqual([400n, 200n]);
    expect(of(cut, 'shift.cut')).toMatchObject([{ slots: 8, reason: 'hunger' }]);
    const dropped = day1(3);
    expect(own(dropped).capacity).toEqual({ [per(2)]: 16 });
    // 取りやめた契約は翌日の勤務に続く
    expect(slots(dropped)).toEqual([[shift(1), 16, 240], [shift(2, 'ctr_20001'), 16, 240]]);
    expect(held(dropped)).toEqual([400n]);
    expect(of(dropped, 'shift.dropped')).toMatchObject([{ reason: 'hunger', forgone: '0' }]);
    // 減るのは今日の勤務だけ
    const later = hired({ start_day: 2, slots: 32 }).command(1, 'test.hunger', { who: per(2), hunger: 2 }).advance(at(1, 0));
    expect(own(go(later)).capacity).toEqual({ [per(2)]: 24 });
    expect(slots(go(later))).toEqual([[shift(2), 32, 480]]);
  });

  it('短くした勤務は早く終わり、その分だけ払う。戻れば枠も戻る', () => {
    const s = start(2).command(1, 'job.offer', offer({ slots: 32, start_day: 1 })).command(2, 'job.apply', wish()).advance(at(0, 20));
    s.command(1, 'test.hunger', { who: per(2), hunger: 2 }).advance(at(1, 15));
    const r = go(s);
    expect(of(r, 'wage.paid')).toMatchObject([{ gross: '600', counted: '600' }]);
    expect(own(r)).toMatchObject({ capacity: { [per(2)]: 24 }, worked: { [per(2)]: 24 } });
    const next = own(go(s.advance(at(2, 0))));
    expect([next.day, next.capacity, next.worked]).toEqual([2, {}, {}]);
  });

  it('減った枠を超える求人には決まらない', () => {
    const match = (n: number) => {
      const s = start().command(1, 'test.hunger', { who: per(2), hunger: 2 }).advance(at(1, 0));
      s.command(1, 'job.offer', offer({ start_day: 1, slots: n, hourly_wage: '10' })).command(2, 'job.apply', wish()).advance(at(1, 1));
      return Object.keys(own(go(s)).contracts).length;
    };
    expect([match(16), match(32)]).toEqual([1, 0]);
  });
});

describe('解約', () => {
  it('始まっていない勤務は取りやめて予約を放し、契約はすぐ終わる', () => {
    for (const [person, type, reason] of [[2, 'job.quit', 'quit'], [1, 'job.dismiss', 'dismissed']] as const) {
      const r = go(hired({ days: 3 }).command(person, type, { contract_id: CTR }).advance(at(1, 0)));
      expect(own(r)).toMatchObject({ contracts: {}, shifts: {}, wages7: {} });
      expect(held(r)).toEqual([]);
      expect(of(r, 'shift.dropped')).toMatchObject([{ reason }]);
      expect(of(r, 'contract.ended')).toMatchObject([{ reason }]);
    }
  });

  it('勤務中なら、その勤務を終えて払ってから終わる', () => {
    const s = hired({ days: 3 }).advance(at(0, 10)).command(2, 'job.quit', { contract_id: CTR });
    const r = go(s);
    expect(own(r).contracts[CTR]?.ends_day).toBe(1);
    expect(Object.keys(own(r).shifts)).toEqual([shift(0)]);
    refused(s, 2, 'job.quit', { contract_id: CTR }, 'INVALID_STATE');
    const after = go(s.advance(at(2, 0)));
    expect(of(after, 'wage.paid')).toHaveLength(1);
    expect(of(after, 'contract.notice')).toMatchObject([{ by: 'person', ends_day: 1 }]);
    expect(of(after, 'contract.ended')).toMatchObject([{ reason: 'notice' }]);
  });

  it('当事者だけができる。外の人には契約が見えない', () => {
    const s = hired({}, 3);
    refused(s, 3, 'job.quit', { contract_id: CTR }, 'NOT_FOUND');
    refused(s, 1, 'job.quit', { contract_id: CTR }, 'NOT_FOUND');
    refused(s, 2, 'job.dismiss', { contract_id: CTR }, 'NOT_FOUND');
  });

  it('雇い主が無くなった時も同じ手順を使える', () => {
    const r = go(hired({ days: 2 }).advance(at(0, 10)).command(1, 'test.gone', { contract: CTR }).advance(at(0, 14)));
    expect(of(r, 'shift.dropped')).toMatchObject([{ day: 1, reason: 'employer_gone' }]);
    expect(own(r).contracts).toEqual({});
    expect(nat(r, acc(2))).toBe(1400n);
  });
});

describe('止めても同じ・記録だけで同じ', () => {
  /** 求人・条件の応募・複数日の契約・空腹・早退・解約・資金切れを通る 1 本。 */
  const long = (): Script => {
    const s = start(4).command(1, 'test.town', { tax: 1000 }).command(1, 'test.money', { to: acc(1), amt: '900' }).command(1, 'job.offer', offer({ days: 3, openings: 2 }));
    s.command(2, 'job.apply', apply(JOB)).advance(at(0, 1)).command(3, 'job.apply', wish({ min_hourly_wage: '50' })).advance(at(0, 10));
    s.command(4, 'job.offer', offer({ start_day: 1, start_minute: 840, hourly_wage: '60', slots: 16, days: 2 })).advance(at(0, 20));
    s.command(1, 'test.hunger', { who: per(3), hunger: 3 }).command(1, 'test.hunger', { who: per(2), hunger: 2 }).advance(at(1, 10));
    s.command(2, 'job.quit', { contract_id: CTR }).advance(at(1, 15));
    return s.advance(at(3, 1));
  };
  it('全部の取引の後で止めて作り直しても同じ', () => {
    const s = long();
    const r = go(s);
    for (const type of ['wage.paid', 'shift.dropped', 'contract.ended', 'contract.notice', 'labor.capacity_set']) expect(of(r, type), type).not.toEqual([]);
    expect(crashEverywhere(s.inputs, world)).toBe(r.txs.length);
    replayOnly(r, world);
  });
  it('予約の無い契約・早退・未払いも同じ', () => {
    const s = hired({ days: 2 }).advance(at(0, 10)).command(1, 'test.use_hold', { hold: 'hld_10001', amt: '350' });
    s.command(2, 'test.leave_early', { shift: shift(0), worked: 8 }).advance(at(1, 1)).command(1, 'test.absent', { shift: shift(1) });
    expect(crashEverywhere(s.advance(at(2, 1)).inputs, world)).toBeGreaterThan(0);
    replayOnly(go(s), world);
  });
  it('進め方を変えても同じ', () => {
    advanceShapes(
      [FED, FED, FED],
      at(3, 0),
      [
        { at: 0, person: 1, type: 'job.offer', payload: offer({ days: 2, openings: 2 }) },
        { at: 5, person: 2, type: 'job.apply', payload: apply(JOB) },
        { at: 40, person: 3, type: 'job.apply', payload: wish() },
        { at: at(1, 10), person: 3, type: 'job.quit', payload: { contract_id: 'ctr_20001' } },
      ],
      [7, 60, 1440],
      world,
    );
  });
});

describe('不変条件', () => {
  const broken = (damage: (state: any) => void): string => {
    const { rt } = go(hired({ days: 2 }, 3).command(3, 'job.offer', offer({ start_day: 1, start_minute: 600 })).command(2, 'job.apply', apply('job_20001')).advance(at(0, 9)));
    expect(brokenInvariants(rt)).toEqual([]);
    damage(rt.state);
    return brokenInvariants(rt).join('\n');
  };
  const two = (s: any) => s.labor.shifts[shift(1)];
  it('壊れを見つける', () => {
    expect(broken((s) => (s.labor.jobs.job_20001.job = { ...s.labor.jobs.job_20001.job, filled: 1 }))).toContain('full and still open');
    expect(broken((s) => delete s.labor.jobs.job_20001)).toContain('which is closed');
    expect(broken((s) => (s.labor.applications[per(2)] = []))).toContain('has 0 applications');
    expect(broken((s) => (s.labor.applications[per(9)] = s.labor.applications[per(2)]))).toContain('who does not exist');
    expect(broken((s) => (s.labor.shifts = {}))).toContain('has no shift left');
    expect(broken((s) => (s.labor.contracts = {}))).toContain('has no contract');
    expect(broken((s) => (s.labor.contracts[CTR].until_day = 1))).toContain('outside of its contract');
    expect(broken((s) => (two(s).day = 0))).toContain('is not the shift of');
    expect(broken((s) => (two(s).start = 600))).toContain('overlap');
    expect(broken((s) => (s.labor.shifts[shift(0)].status = 'ended'))).toContain('over and not paid');
    expect(broken((s) => (two(s).no = 1))).toContain('is not planned');
    expect(broken((s) => delete s.ledger.holds.hld_10001)).toContain('does not hold the wage');
    expect(broken((s) => (s.ledger.holds.hld_10001.ref = shift(1)))).toContain('does not hold the wage');
    expect(broken((s) => (s.ledger.holds.hld_10001.acc = acc(3)))).toContain('does not hold the wage');
    expect(broken((s) => (two(s).slots = 33))).toContain('works 33 slots');
    expect(broken((s) => (s.labor.capacity[per(2)] = 15))).toContain('can do 15');
    expect(broken((s) => (s.labor.worked[per(2)] = 17))).toContain('can do 32');
    expect(broken((s) => (s.labor.wages7[per(2)] = {}))).toContain('wages of 0 days');
    expect(broken((s) => (s.labor.paid7 = { 0: { 100: 0 } }))).toContain('0 slots paid at 100');
    expect(broken((s) => (s.labor.paid7 = Object.fromEntries(Array.from({ length: 8 }, (_, d) => [d, {}]))))).toContain('paid work of 8 days');
    expect(broken((s) => (s.labor.unpaid.x = { amount: 0n }))).toContain('is owed 0');
  });
});
