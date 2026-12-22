// 事業体の持ち主と経営者が決める事（organizations.md §2〜§8・§10〜§12）。
import './no-substitute.ts';
import { decodeState, encodeState, type EventEnvelope } from '@ai-nation/core';
import { NAT } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { createRuntime, engineParts, type EngineTransaction, type Runtime } from '../src/index.ts';
import { visibleTo } from '../src/kernel/commands.ts';
import { accept, defineCommand, type Flow } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import { orgs } from '../src/state/orgs.ts';
import { acc, at, crashEverywhere, options, per, replayOnly, rules, run, Script, townBody } from './harness.ts';

const [FARM, BAKERY, QUARRY, PEDDLER, TOWN] = ['org_10001', 'org_20001', 'org_30001', 'org_40001', 'gov_10001'];
const TOWN_ACC = acc(31);
const HOUR = 3_600_000;
const VOTING = 30 * HOUR;

/** 状態の一部を置く命令と、現金を動かす命令。ほかの担当の範囲（雇用・町長・立替）と、長くかかる経過の代わり。 */
type Slice = 'orgs' | 'labor' | 'gov' | 'relief' | 'market' | 'land';
const revive = (v: any): any => {
  if (typeof v === 'string' && /^\d+n$/.test(v)) return BigInt(v.slice(0, -1));
  if (Array.isArray(v)) return v.map(revive);
  return v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)])) : v;
};
const put = (own: any, { data }: any): void => {
  const { path, value } = data as { path: string[]; value: unknown };
  const last = path.at(-1) as string;
  path.slice(0, -1).reduce((o, k) => o[k], own)[last] = revive(value);
};
const Anything = Type.Record(Type.String(), Type.Unknown());
const tester: Flow = {
  name: 'tester',
  occurrences: {},
  commands: {
    'test.put': defineCommand(Anything, {
      budget: 'action',
      check: () => accept(null),
      run: (ctx, _, { payload }) => void ctx.emit({ type: `test.${payload['slice'] as string}@1`, visibility: 'admin', data: payload }),
    }),
    'test.pay': defineCommand(Anything, {
      budget: 'action',
      check: () => accept(null),
      run: (ctx, _, { payload: { from, to, amount, asset } }) =>
        void ctx.emit({
          type: 'test.pay@1',
          visibility: 'admin',
          data: {},
          ledger: [{ op: 'post', asset: asset as string, legs: [[from as string, `-${amount as number}`], [to as string, `${amount as number}`]] }],
        }),
    }),
  },
};
const parts = engineParts();
const modules = parts.modules.map((m) => {
  const more = ['orgs', 'labor', 'gov', 'relief', 'market', 'land'].includes(m.slice) ? { [`test.${m.slice}@1`]: put } : {};
  return { ...m, appliers: { ...m.appliers, ...more, ...(m === orgs ? { 'test.pay@1': () => {} } : {}) } };
}) as typeof parts.modules;
const registry = buildRegistry({ ...parts, modules, flows: [...parts.flows, tester] });

/** 総会の時間を 1 回の前進で過ごせる規則。 */
const longSteps = { ...rules, time: { ...rules.time, clock: { ...rules.time.clock, outage_gap_ms: 1000 * HOUR } } };
const world = options({ registry, rules: longSteps });
/** 運転資金の要らない規則。農場は種 150 kg の値（225 NAT）だけを残す。 */
const nothingKept = options({
  registry,
  rules: { ...longSteps, time: { ...longSteps.time, distribution: { ...longSteps.time.distribution, working_capital_days: 0 } } },
});

const range = (first: number, last: number): number[] => Array.from({ length: last - first + 1 }, (_, i) => first + i);
const all = range(1, 30);
const units = (roll: Record<string, number>): number => Object.values(roll).reduce((a, b) => a + b, 0);

/** 命令を 1 つずつ通し、その時の状態を見られる町。 */
class Town {
  readonly script = new Script(townBody());
  readonly rt: Runtime;
  readonly events: EventEnvelope[] = [];
  readonly txs: EngineTransaction[] = [];
  private done = 0;
  readonly opt;
  constructor(opt = world) {
    this.opt = opt;
    this.rt = createRuntime(opt);
    this.advance(0);
  }
  private flush() {
    const inputs = this.script.inputs.slice(this.done);
    this.done += inputs.length;
    const r = run(inputs, this.opt, this.rt);
    this.events.push(...r.events);
    this.txs.push(...r.txs);
    return r;
  }
  get own() {
    return this.rt.state.orgs;
  }
  get state() {
    return this.rt.state;
  }
  org(id = FARM) {
    const org = this.own.orgs[id as string];
    if (!org) throw new Error(`no ${id}`);
    return org;
  }
  cash(account: string): bigint {
    return this.state.ledger.balances[account]?.[NAT] ?? 0n;
  }
  /** 断られた命令の訳。通れば 'ok'。断られた時は事業体の状態が動かない。 */
  do(n: number, type: string, payload: unknown): string {
    const before = encodeState(this.own as never);
    this.script.command(n, type, payload);
    const error = this.flush().results[0]?.error as any;
    if (!error) return 'ok';
    expect(encodeState(this.own as never)).toBe(before);
    return error.rule ?? error.code;
  }
  ok(n: number, type: string, payload: unknown): this {
    expect(this.do(n, type, payload), type).toBe('ok');
    return this;
  }
  put(slice: Slice, path: (string | undefined)[], value: unknown): this {
    return this.ok(30, 'test.put', { slice, path, value });
  }
  pay(from: string, to: string, amount: number, asset: string = NAT): this {
    return this.ok(30, 'test.pay', { from, to, amount, asset });
  }
  /** 経過で起きた事を返す。 */
  advance(to: number, ms = 15_000): EventEnvelope[] {
    this.script.advance(to, ms);
    return this.flush().events;
  }
  /** 総会の締切まで。 */
  close(): EventEnvelope[] {
    return this.advance(this.script.now + 1, VOTING);
  }
  /** 創設の選任を、立つ人の無いまま終わらせる。 */
  quiet(): this {
    this.close();
    expect(this.own.meetings).toEqual({});
    return this;
  }
  seat(n: number, org = FARM): this {
    return this.put('orgs', ['orgs', org, 'manager'], per(n)).put('orgs', ['orgs', org, 'manager_seen_ms'], this.state.progress.uptime_ms);
  }
  meetings(org = FARM) {
    return Object.values(this.own.meetings).filter((m) => m.org_id === org);
  }
  meeting(topic: string, org = FARM) {
    const m = this.meetings(org).find((x) => x.motion.topic === topic);
    if (!m) throw new Error(`no meeting on ${topic}`);
    return m;
  }
  propose(n: number, motion: object, org = FARM): string {
    return this.do(n, 'org.propose', { org_id: org, motion });
  }
  /** 1 割の 3 人（1〜3）が総会にかける。 */
  call(motion: { topic: string; [k: string]: unknown }, org = FARM) {
    expect(this.propose(1, motion, org)).toBe('ok');
    const { id } = this.last('org.petition_opened@1');
    this.ok(2, 'org.support', { petition_id: id }).ok(3, 'org.support', { petition_id: id });
    return this.meeting(motion.topic, org);
  }
  vote(meeting_id: string, vote: string, voters: number[]): this {
    for (const n of voters) this.ok(n, 'org.vote', { meeting_id, vote });
    return this;
  }
  /** 経営者が持ち主に聞き、16 人（過半）の賛成で通す。 */
  ask(n: number, motion: { topic: string; [k: string]: unknown }, yes = range(5, 20)): this {
    expect(this.propose(n, motion)).toBe('ok');
    this.vote(this.meeting(motion.topic).id, 'yes', yes).close();
    return this;
  }
  /** `type` の最後のイベント。 */
  latest(type: string): EventEnvelope {
    const e = this.events.findLast((x) => x.type === type);
    if (!e) throw new Error(`no ${type}`);
    return e;
  }
  last(type: string): any {
    return this.latest(type).data;
  }
}
const types = (events: readonly EventEnvelope[]): string[] => events.map((e) => e.type);
const only = (events: readonly EventEnvelope[], type: string): any[] => events.filter((e) => e.type === type).map((e) => e.data);

describe('創設', () => {
  it('3 つの事業体の空席に、選任の総会が開いている。名簿は全員の 10 口ずつ', () => {
    const t = new Town();
    expect(Object.values(t.own.meetings).map((m) => [m.org_id, m.motion, m.reopened])).toEqual(
      [FARM, BAKERY, QUARRY].map((id) => [id, { topic: 'elect_manager', candidates: [] }, 0]),
    );
    for (const m of Object.values(t.own.meetings)) {
      expect(m.roll).toEqual(Object.fromEntries(all.map((n) => [per(n), 10])));
      expect(m.excluded).toEqual([]);
    }
  });
});

describe('議題を出す', () => {
  const cap = { topic: 'pay_cap', amount: '5000' };

  it('持分の 1 割が集まるまでは賛同を待ち、集まると同じ番号の総会になる', () => {
    const t = new Town().quiet();
    expect(t.propose(1, cap)).toBe('ok');
    const { id } = t.last('org.petition_opened@1');
    expect(t.own.petitions[id]).toEqual({ id, org_id: FARM, motion: { topic: 'pay_cap', amount: 5000n }, backers: [per(1)], day: 0 });
    expect(t.do(1, 'org.support', { petition_id: id })).toBe('INVALID_STATE');
    t.ok(2, 'org.support', { petition_id: id });
    expect(t.own.petitions[id]?.backers).toEqual([per(1), per(2)]);
    expect(t.own.meetings).toEqual({});
    t.ok(3, 'org.support', { petition_id: id });
    expect(t.own.petitions).toEqual({});
    expect(Object.keys(t.own.meetings)).toEqual([id]);
    expect(t.do(4, 'org.support', { petition_id: id })).toBe('NOT_FOUND');
    // 賛同は票ではない
    expect(t.meeting('pay_cap').votes).toEqual({});
  });

  it('1 人で 1 割を持つ人は、そのまま総会にかける', () => {
    const t = new Town().quiet();
    for (const n of [2, 3]) {
      t.ok(n, 'org.offer_shares', { org_id: FARM, to: per(1), shares: 10, price: '0' });
      t.ok(1, 'org.accept_shares', { org_id: FARM, from: per(n), shares: 10, price: '0' });
    }
    expect(t.propose(1, cap)).toBe('ok');
    expect(t.meetings()).toHaveLength(1);
  });

  it('空席の選任だけは、持ち主 1 人で開ける', () => {
    const t = new Town().quiet();
    expect(t.propose(7, { topic: 'elect_manager' })).toBe('ok');
    expect(t.meeting('elect_manager').motion).toEqual({ topic: 'elect_manager', candidates: [] });
    t.seat(1, BAKERY);
    expect(t.propose(7, { topic: 'elect_manager' }, BAKERY)).toBe('ok');
    expect(t.meetings(BAKERY)).toEqual([]);
    expect(Object.values(t.own.petitions)).toHaveLength(1);
  });

  it('持ち主でない人、開いている議題、相手の無い解任は断る', () => {
    const t = new Town();
    expect(t.propose(1, cap, 'org_90001')).toBe('NOT_FOUND');
    expect(t.propose(1, { topic: 'elect_manager' })).toBe('INVALID_STATE');
    expect(t.propose(1, { topic: 'dismiss_manager' })).toBe('INVALID_STATE');
    expect(t.propose(1, { topic: 'pay_cap', amount: '-1' })).toBe('SCHEMA_INVALID');
    expect(t.propose(1, { topic: 'party' })).toBe('SCHEMA_INVALID');
    t.ok(1, 'org.offer_shares', { org_id: FARM, to: per(2), shares: 10, price: '0' });
    t.ok(2, 'org.accept_shares', { org_id: FARM, from: per(1), shares: 10, price: '0' });
    expect(t.propose(1, cap)).toBe('FORBIDDEN');
    expect(t.propose(3, cap)).toBe('ok');
    const { id } = t.last('org.petition_opened@1');
    expect(t.do(1, 'org.support', { petition_id: id })).toBe('NOT_FOUND');
    // 待っている議題は、出した人 1 人に 1 つ
    expect(t.propose(3, { topic: 'liquidate' })).toBe('INVALID_STATE');
    expect(t.propose(3, cap, BAKERY)).toBe('ok');
    expect(t.propose(4, { topic: 'liquidate' })).toBe('ok');
  });

  it('経営者だけが聞ける事と、持ち主だけが聞ける事がある', () => {
    const t = new Town().quiet().seat(1);
    const wage = { topic: 'approve_interest', person: null, hourly_wage: '200' };
    const issue = { topic: 'issue_shares', shares: 10, price: '100000', hours: 30 };
    for (const motion of [wage, issue]) expect(t.propose(2, motion)).toBe('FORBIDDEN');
    // 経営者は 1 割を持たなくてよい
    for (const motion of [wage, issue]) expect(t.propose(1, motion)).toBe('ok');
    expect(t.meetings()).toHaveLength(2);
    expect(t.propose(2, { topic: 'liquidate' })).toBe('org.max_meetings');
    expect(t.propose(1, wage)).toBe('INVALID_STATE');
    // 持分の無い経営者は、持ち主の議題を出せない
    const own = Object.fromEntries(range(2, 30).map((n) => [per(n), 10]));
    t.put('orgs', ['orgs', BAKERY, 'shares'], own).seat(1, BAKERY);
    expect(t.propose(1, { topic: 'liquidate' }, BAKERY)).toBe('FORBIDDEN');
  });

  it('総会は 1 つの事業体に 2 つまで。賛同が集まった時にも見る', () => {
    const t = new Town().quiet();
    for (const [n, topic] of [[1, 'pay_cap'], [4, 'liquidate']] as const) {
      expect(t.propose(n, topic === 'pay_cap' ? cap : { topic })).toBe('ok');
      t.ok(n + 1, 'org.support', { petition_id: t.last('org.petition_opened@1').id });
    }
    const waiting = Object.keys(t.own.petitions);
    t.seat(9);
    expect(t.propose(9, { topic: 'approve_interest', person: null, hourly_wage: '1' })).toBe('ok');
    t.ok(6, 'org.support', { petition_id: waiting[0] });
    expect(t.do(6, 'org.support', { petition_id: waiting[1] })).toBe('org.max_meetings');
    expect(t.propose(8, { topic: 'elect_manager' })).toBe('org.max_meetings');
    // ほかの事業体には数えない
    expect(t.propose(8, { topic: 'elect_manager' }, BAKERY)).toBe('ok');
  });

  it('賛同も申し出も、10 日を過ぎると忘れる', () => {
    const t = new Town().quiet();
    expect(t.propose(1, cap)).toBe('ok');
    t.ok(1, 'org.offer_shares', { org_id: FARM, to: per(2), shares: 1, price: '5' });
    t.advance(at(10, 23, 59));
    expect([Object.keys(t.own.petitions).length, Object.keys(t.own.offers).length]).toEqual([1, 1]);
    t.advance(at(11, 0));
    expect([t.own.petitions, t.own.offers]).toEqual([{}, {}]);
  });
});

describe('票', () => {
  it('締切まで本人にしか見えず、締切の後に持ち主へ、だれが何に何口かを知らせる', () => {
    const t = new Town().quiet().seat(9);
    const m = t.call({ topic: 'liquidate' });
    const from = t.events.length;
    t.ok(1, 'org.vote', { meeting_id: m.id, vote: 'yes' }).ok(2, 'org.vote', { meeting_id: m.id, vote: 'abstain' });
    t.advance(at(1, 1));
    const secret = t.events.slice(from).filter((e) => JSON.stringify(e.data).includes(m.id));
    expect(secret.map((e) => [e.type, e.visibility])).toEqual([1, 2].map((n) => ['org.vote_cast@1', `self:${per(n)}`]));
    const closed = t.close().filter((e) => e.type === 'org.meeting_closed@1' && (e.data as any).org_id === FARM);
    expect(closed.map((e) => e.visibility)).toEqual([`org:${FARM}`]);
    expect(closed[0]?.data).toMatchObject({
      meeting_id: m.id,
      topic: 'liquidate',
      outcome: 'no_quorum',
      counts: { yes: 10, no: 0, abstain: 10 },
      winner: null,
      votes: { [per(1)]: { vote: 'yes', shares: 10 }, [per(2)]: { vote: 'abstain', shares: 10 } },
    });
  });

  it('稼働 30 時間ちょうどで締め切る', () => {
    const t = new Town().quiet();
    t.call({ topic: 'liquidate' });
    t.advance(t.script.now + 1, VOTING - 1);
    expect(t.meetings()).toHaveLength(1);
    t.advance(t.script.now + 1, 1);
    expect(t.meetings()).toEqual([]);
  });

  it('1 人 1 回。名簿に無い人、代わりの人、無い答えは断る', () => {
    const t = new Town().quiet();
    const { id } = t.call({ topic: 'liquidate' });
    const vote = (n: number, answer: string, more: object = {}) => t.do(n, 'org.vote', { meeting_id: id, vote: answer, ...more });
    expect(vote(1, 'maybe')).toBe('INVALID_STATE');
    expect(vote(1, 'yes', { as: per(2) })).toBe('FORBIDDEN');
    expect(vote(1, 'yes', { as: TOWN })).toBe('FORBIDDEN');
    expect(t.do(1, 'org.vote', { meeting_id: 'bill_90001', vote: 'yes' })).toBe('NOT_FOUND');
    expect(vote(1, 'yes', { as: per(1) })).toBe('ok');
    expect(vote(1, 'no')).toBe('INVALID_STATE');
    expect(t.meeting('liquidate').votes).toEqual({ [per(1)]: 'yes' });
    t.close();
    expect(vote(2, 'yes')).toBe('DEADLINE_PASSED');
    // 賛同を待つ議題は、番号が在っても、まだ投票でない
    expect(t.propose(1, { topic: 'liquidate' })).toBe('ok');
    expect(t.do(1, 'org.vote', { meeting_id: t.last('org.petition_opened@1').id, vote: 'yes' })).toBe('NOT_FOUND');
  });

  it('票は行動の数に入らず、使い切った後も入れられる。断られた票は 1 引かれる', () => {
    const t = new Town().quiet();
    const [first, second] = [t.call({ topic: 'liquidate' }), t.call({ topic: 'pay_cap', amount: '5000' })];
    /** 使い切るまでに通った行動の数。 */
    const spend = (n: number): number => {
      for (let done = 0; ; done++) {
        const said = t.do(n, 'org.offer_shares', { org_id: FARM, to: per(9), shares: 1, price: '1' });
        if (said === 'ok') continue;
        expect(said).toBe('QUOTA_EXCEEDED');
        return done;
      }
    };
    const whole = spend(7);
    t.ok(8, 'org.vote', { meeting_id: first.id, vote: 'yes' });
    expect(t.do(8, 'org.vote', { meeting_id: first.id, vote: 'no' })).toBe('INVALID_STATE');
    expect(spend(8)).toBe(whole - 1);
    t.ok(8, 'org.vote', { meeting_id: second.id, vote: 'no' });
    expect([first, second].map((m) => t.own.meetings[m.id]?.votes)).toEqual([{ [per(8)]: 'yes' }, { [per(8)]: 'no' }]);
  });

  it('町の持分は町長が投じる', () => {
    const t = new Town().quiet();
    const roll = { ...Object.fromEntries(range(1, 29).map((n) => [per(n), 10])), [TOWN as string]: 10 };
    t.put('orgs', ['orgs', FARM, 'shares'], roll).put('gov', ['offices', 'acting_mayor'], per(5));
    const { id } = t.call({ topic: 'liquidate' });
    expect(t.do(6, 'org.vote', { meeting_id: id, vote: 'yes', as: TOWN })).toBe('FORBIDDEN');
    t.ok(5, 'org.vote', { meeting_id: id, vote: 'no', as: TOWN }).ok(5, 'org.vote', { meeting_id: id, vote: 'yes' });
    expect(t.latest('org.vote_cast@1').visibility).toBe(`self:${per(5)}`);
    expect(t.meeting('liquidate').votes).toEqual({ [TOWN as string]: 'no', [per(5)]: 'yes' });
  });

  it('開いた時の名簿で数える。票を入れた後に譲っても、受けた人は同じ口で 2 度投じられない', () => {
    const t = new Town().quiet();
    t.ok(29, 'org.offer_shares', { org_id: FARM, to: per(28), shares: 10, price: '0' });
    t.ok(28, 'org.accept_shares', { org_id: FARM, from: per(29), shares: 10, price: '0' });
    const { id } = t.call({ topic: 'liquidate' });
    t.put('orgs', ['orgs', FARM, 'shares', per(30)], 5);
    t.ok(1, 'org.vote', { meeting_id: id, vote: 'yes' });
    for (const [from, to] of [[1, 2], [2, 3]] as const) {
      const shares = t.org().shares[per(from)] ?? 0;
      t.ok(from, 'org.offer_shares', { org_id: FARM, to: per(to), shares, price: '0' });
      t.ok(to, 'org.accept_shares', { org_id: FARM, from: per(from), shares, price: '0' });
    }
    expect(t.org().shares[per(3)]).toBe(30);
    // もう口を持たない 2 も、開いた時の 10 口で投じる。開いた時に持っていなかった人は、後で受けても投じられない
    t.ok(3, 'org.offer_shares', { org_id: FARM, to: per(29), shares: 1, price: '0' });
    t.ok(29, 'org.accept_shares', { org_id: FARM, from: per(3), shares: 1, price: '0' });
    expect(t.do(29, 'org.vote', { meeting_id: id, vote: 'yes' })).toBe('FORBIDDEN');
    t.ok(2, 'org.vote', { meeting_id: id, vote: 'no' }).ok(3, 'org.vote', { meeting_id: id, vote: 'no' });
    t.close();
    expect(t.last('org.meeting_closed@1')).toMatchObject({ counts: { yes: 10, no: 20 } });
  });
});

describe('経営者の選任', () => {
  const stand = (t: Town, ...ns: number[]): string => {
    for (const n of ns) t.ok(n, 'org.stand', { org_id: FARM });
    return t.meeting('elect_manager').id;
  };

  it('過半の票で決まる。就いた事は全員に知らせる', () => {
    const t = new Town();
    const id = stand(t, 1, 2);
    t.vote(id, per(2), range(1, 6)).vote(id, per(1), range(7, 10));
    const events = t.close();
    expect(t.last('org.manager_appointed@1')).toMatchObject({ org_id: FARM, manager: per(2), previous: null });
    expect(events.find((e) => e.type === 'org.manager_appointed@1')?.visibility).toBe('public');
    expect(t.org()).toMatchObject({ manager: per(2), leaves: false, away: false, manager_seen_ms: t.state.progress.uptime_ms });
    expect(t.meetings()).toEqual([]);
  });

  it('定足数に足りない 1 回目はやり直し、2 回目は持分の 1 割の賛成で決まる', () => {
    const t = new Town();
    const id = stand(t, 2, 1);
    t.vote(id, per(1), range(1, 9)).close();
    expect(t.last('org.meeting_opened@1')).toMatchObject({ org_id: FARM, reopened: 1, petition: null, by: null });
    const again = t.meeting('elect_manager');
    expect(again).toMatchObject({ motion: { candidates: [per(1), per(2)] }, votes: {}, reopened: 1 });
    // 2 回目に名乗り出ることはできない
    expect(t.do(3, 'org.stand', { org_id: FARM })).toBe('NOT_FOUND');
    expect(t.do(10, 'org.vote', { meeting_id: id, vote: per(1) })).toBe('DEADLINE_PASSED');
    t.vote(again.id, per(2), [1, 2, 3]).close();
    expect(t.org().manager).toBe(per(2));
  });

  it('2 回目に 1 割へ届かなければ空席のまま。次の日の変わり目に開き直す', () => {
    const t = new Town();
    stand(t, 1);
    t.close();
    t.vote(t.meeting('elect_manager').id, per(1), [1, 2]).close();
    expect(t.org().manager).toBeNull();
    expect(t.meetings()).toEqual([]);
    t.advance(at(1, 0));
    expect(t.meeting('elect_manager')).toMatchObject({ motion: { candidates: [] }, reopened: 0 });
    // 開いている間は、重ねて開かない
    t.advance(at(2, 0));
    expect(t.meetings()).toHaveLength(1);
  });

  it('過半の無い時は上位 2 人で決選。同じ数ならくじ', () => {
    const t = new Town();
    const id = stand(t, 1, 2, 3);
    t.vote(id, per(3), range(1, 5)).vote(id, per(2), range(6, 9)).vote(id, per(1), range(10, 12)).close();
    expect(t.events.filter((e) => e.type === 'org.meeting_closed@1').map((e: any) => e.data).find((d) => d.org_id === FARM)).toMatchObject({ outcome: 'runoff', winner: null });
    const second = t.meeting('elect_manager');
    expect(second.motion).toEqual({ topic: 'elect_manager', candidates: [per(3), per(2)] });
    expect(t.do(1, 'org.vote', { meeting_id: second.id, vote: per(1) })).toBe('INVALID_STATE');
    t.vote(second.id, per(2), range(1, 4)).vote(second.id, per(3), range(5, 8)).close();
    const done = t.last('org.meeting_closed@1');
    expect(done).toMatchObject({ outcome: 'elected', by_lot: true, counts: { [per(2)]: 40, [per(3)]: 40, abstain: 0 } });
    expect([per(2), per(3)]).toContain(done.winner);
    expect(t.org().manager).toBe(done.winner);
  });

  it('持ち主でない人も立てる。薦められた人は、本人が受けて初めて候補になる', () => {
    const t = new Town();
    const { [per(20)]: _, ...rest } = t.org().shares;
    t.put('orgs', ['orgs', FARM, 'shares'], rest);
    t.ok(1, 'org.nominate', { org_id: FARM, person: per(20) });
    expect(t.latest('org.candidate_nominated@1')).toMatchObject({ visibility: `self:${per(20)}`, data: { person: per(20), by: per(1) } });
    expect(t.meeting('elect_manager').motion).toMatchObject({ candidates: [] });
    expect(t.do(20, 'org.nominate', { org_id: FARM, person: per(1) })).toBe('FORBIDDEN');
    expect(t.do(1, 'org.nominate', { org_id: FARM, person: per(31) })).toBe('NOT_FOUND');
    t.ok(20, 'org.stand', { org_id: FARM });
    expect(t.do(20, 'org.stand', { org_id: FARM })).toBe('INVALID_STATE');
    expect(t.do(1, 'org.nominate', { org_id: FARM, person: per(20) })).toBe('INVALID_STATE');
    expect(t.do(1, 'org.stand', { org_id: PEDDLER })).toBe('NOT_FOUND');
  });

  it('経営できるのは 2 つまで。立った後に 2 つを得た人は外れ、その票は棄権になる', () => {
    const t = new Town();
    t.seat(1, BAKERY);
    const id = stand(t, 1, 2);
    t.seat(1, QUARRY);
    expect(new Town().seat(1, BAKERY).seat(1, QUARRY).do(1, 'org.stand', { org_id: FARM })).toBe('org.max_managed');
    // 選び直す事業体そのものは数えない
    expect(new Town().seat(1).seat(1, BAKERY).do(1, 'org.stand', { org_id: FARM })).toBe('ok');
    t.vote(id, per(1), range(1, 9)).vote(id, per(2), [10]).close();
    const closed = only(t.events, 'org.meeting_closed@1').find((d) => d.meeting_id === id);
    expect(closed).toMatchObject({ winner: per(2), counts: { [per(2)]: 10, abstain: 90 } });
  });

  it('候補が無ければ、やり直しをせずに終わる', () => {
    const t = new Town();
    const events = t.close();
    expect(only(events, 'org.meeting_closed@1').map((d) => d.outcome)).toEqual(['no_quorum', 'no_quorum', 'no_quorum']);
    expect(types(events)).not.toContain('org.meeting_opened@1');
  });
});

describe('解任', () => {
  const dismiss = { topic: 'dismiss_manager' };

  it('通ると去り、選任が開く', () => {
    const t = new Town().quiet().seat(9);
    const m = t.call(dismiss);
    expect(m.motion).toEqual({ topic: 'dismiss_manager', manager: per(9) });
    // 経営者も自分の解任には投じる
    t.vote(m.id, 'yes', range(1, 6)).vote(m.id, 'no', range(7, 10)).close();
    expect(t.last('org.manager_removed@1')).toEqual({ org_id: FARM, manager: per(9), reason: 'dismissed' });
    expect(t.org()).toMatchObject({ manager: null, dismissal_rest: null });
    expect(t.meeting('elect_manager').reopened).toBe(0);
  });

  it('定足数に足りなければ 1 度だけやり直し、2 回目は定足数を問わない', () => {
    const t = new Town().quiet().seat(9);
    const m = t.call(dismiss);
    t.vote(m.id, 'yes', range(1, 9));
    t.ok(29, 'org.offer_shares', { org_id: FARM, to: per(28), shares: 10, price: '0' });
    t.ok(28, 'org.accept_shares', { org_id: FARM, from: per(29), shares: 10, price: '0' }).close();
    expect(t.org().manager).toBe(per(9));
    // 名簿は 1 回目のまま
    const second = t.meeting('dismiss_manager');
    expect(second).toMatchObject({ reopened: 1, motion: { manager: per(9) }, roll: m.roll, votes: {} });
    t.vote(second.id, 'yes', [1, 2, 3]).vote(second.id, 'no', [4, 5]).close();
    expect(t.org().manager).toBeNull();
  });

  it('否決された相手は 10 日のあいだ問えない。別の経営者は問える', () => {
    const t = new Town().quiet().seat(9);
    t.vote(t.call(dismiss).id, 'no', range(1, 10)).close();
    expect(t.org()).toMatchObject({ manager: per(9), dismissal_rest: { manager: per(9), until_day: 10 } });
    expect(t.propose(1, dismiss)).toBe('org.dismissal_rest');
    t.advance(at(9, 23));
    expect(t.propose(1, dismiss)).toBe('org.dismissal_rest');
    t.seat(8);
    expect(t.propose(1, dismiss)).toBe('ok');
    t.seat(9).advance(at(10, 0));
    expect(t.propose(2, dismiss)).toBe('ok');
  });

  it('賛同を待つ間や投票の間に代わった経営者には及ばない', () => {
    const t = new Town().quiet().seat(9);
    expect(t.propose(1, dismiss)).toBe('ok');
    const { id } = t.last('org.petition_opened@1');
    t.ok(2, 'org.support', { petition_id: id }).seat(8);
    expect(t.do(3, 'org.support', { petition_id: id })).toBe('INVALID_STATE');
    t.seat(9).ok(3, 'org.support', { petition_id: id });
    t.seat(8).vote(id, 'yes', range(1, 10)).close();
    expect(t.last('org.meeting_closed@1')).toMatchObject({ outcome: 'passed' });
    expect(t.org().manager).toBe(per(8));
    expect(t.meetings()).toEqual([]);
  });
});

describe('報酬の上限と賃金の承認', () => {
  it('経営者と近い人は投じられず、総数からも外れる', () => {
    const t = new Town().quiet().seat(1);
    t.put('orgs', ['transfers'], [{ org_id: FARM, from: per(1), to: per(4), day: 0 }]);
    const m = t.call({ topic: 'pay_cap', amount: '5000' });
    expect(m.excluded).toEqual([per(1), per(4)]);
    for (const n of [1, 4]) expect(t.do(n, 'org.vote', { meeting_id: m.id, vote: 'yes' })).toBe('FORBIDDEN');
    t.vote(m.id, 'yes', range(5, 14)).close();
    expect(t.org().manager_pay_cap).toBe(5000n);
    // 上限を置く議題のほかは、経営者も投じる
    expect(t.call({ topic: 'liquidate' }).excluded).toEqual([]);
  });

  it('近い人と見るのは、90 日前までの譲渡', () => {
    const t = new Town().quiet().seat(1);
    const given = (n: number, day: number) => ({ org_id: FARM, from: per(1), to: per(n), day });
    t.put('orgs', ['transfers'], [given(4, -89), given(5, -90)]);
    t.advance(at(1, 1));
    expect(t.call({ topic: 'pay_cap', amount: '5000' }).excluded).toEqual([per(1), per(4)]);
    // 古い物は、日の変わり目に忘れる
    expect(t.own.transfers).toEqual([given(4, -89)]);
  });

  it('3 人（1 割）の票だけでは、上限も解散も増資も成立せず、やり直しもない', () => {
    const t = new Town().quiet().seat(9);
    for (const motion of [{ topic: 'pay_cap', amount: '1' }, { topic: 'liquidate' }]) {
      t.vote(t.call(motion).id, 'yes', [1, 2, 3]).close();
      expect(t.last('org.meeting_closed@1')).toMatchObject({ topic: motion.topic, outcome: 'no_quorum' });
    }
    t.ask(9, { topic: 'issue_shares', shares: 10, price: '100000', hours: 30 }, [1, 2, 3]);
    expect(t.last('org.meeting_closed@1')).toMatchObject({ topic: 'issue_shares', outcome: 'no_quorum' });
    expect(t.meetings()).toEqual([]);
    expect(t.org()).toMatchObject({ manager_pay_cap: null, status: 'active' });
    expect(t.own.issues).toEqual({});
  });

  it('承認した賃金は、その日から 30 日のあいだ出せる', () => {
    const t = new Town().quiet().seat(1);
    const offer = (hourly_wage: string, start_day: number) =>
      t.do(1, 'job.offer', { employer: FARM, work: 'farm', hourly_wage, start_day, start_minute: 540, slots: 16, days: 1, openings: 1 });
    expect(offer('200', 1)).toBe('org.self_dealing');
    t.ask(1, { topic: 'approve_interest', person: null, hourly_wage: '200' });
    expect(t.org().approvals).toEqual([{ person: null, hourly_wage: 200n, until_day: 29 }]);
    expect([offer('201', 1), offer('200', 1)]).toEqual(['org.self_dealing', 'ok']);
    t.advance(at(29, 0));
    expect(t.org().approvals).toHaveLength(1);
    t.advance(at(30, 0));
    expect(t.org().approvals).toEqual([]);
  });

  it('名指しされた人は投じられない。経営者自身と、居ない人は聞けない', () => {
    const t = new Town().quiet().seat(1);
    const wage = (person: string | null, hourly_wage = '200') => ({ topic: 'approve_interest', person, hourly_wage });
    expect(t.propose(1, wage(per(1)))).toBe('org.manager_pay');
    expect(t.propose(1, wage(per(31)))).toBe('NOT_FOUND');
    expect(t.propose(1, wage(null, '0'))).toBe('SCHEMA_INVALID');
    expect(t.propose(1, wage(per(6)))).toBe('ok');
    expect(t.meeting('approve_interest')).toMatchObject({ excluded: [per(1), per(6)], motion: { person: per(6), hourly_wage: 200n } });
  });
});

describe('経営者の不在と辞任', () => {
  it('稼働 72 時間で代行になり、自分で動くと戻る', () => {
    const t = new Town().quiet().seat(1);
    t.advance(at(1, 0), 72 * HOUR - 1);
    expect(t.org().away).toBe(false);
    const events = t.advance(at(2, 0), 1);
    expect(t.org()).toMatchObject({ away: true, manager: per(1) });
    expect(events.find((e) => e.type === 'org.manager_absent@1')).toMatchObject({ visibility: 'public', data: { org_id: FARM, manager: per(1) } });
    expect(types(t.advance(at(3, 0)))).not.toContain('org.manager_absent@1');
    t.ok(1, 'org.set_payout', { org_id: FARM, payout_bp: 4000 });
    expect(t.org()).toMatchObject({ away: false, manager_seen_ms: t.state.progress.uptime_ms });
    expect(t.events.find((e) => e.type === 'org.manager_seen@1')?.visibility).toBe('public');
  });

  it('稼働 7 日で選任が開く。それまでの経営者も選び直せる', () => {
    const t = new Town().quiet().seat(1);
    t.advance(at(1, 0), 168 * HOUR - 1);
    expect(t.meetings()).toEqual([]);
    t.advance(at(2, 0), 1);
    const { id } = t.meeting('elect_manager');
    t.ok(1, 'org.stand', { org_id: FARM }).vote(id, per(1), range(1, 10));
    t.close();
    expect(t.org()).toMatchObject({ manager: per(1), away: false, manager_seen_ms: t.state.progress.uptime_ms });
  });

  it('不在の経営者も解任できる。選任の間に戻って辞めた人の辞任は、次の経営者に残らない', () => {
    const away = new Town().quiet().seat(1);
    away.advance(at(1, 0), 72 * HOUR);
    away.vote(away.call({ topic: 'dismiss_manager' }).id, 'yes', range(5, 20)).close();
    expect(away.org()).toMatchObject({ manager: null, away: false });

    const t = new Town().quiet().seat(1);
    t.advance(at(1, 0), 168 * HOUR);
    t.ok(5, 'org.stand', { org_id: FARM }).vote(t.meeting('elect_manager').id, per(5), range(5, 20));
    t.ok(1, 'org.resign', { org_id: FARM }).close();
    expect(t.org()).toMatchObject({ manager: per(5), leaves: false });
    t.advance(at(2, 0));
    expect(t.org().manager).toBe(per(5));
  });

  it('経営者の議題と辞任も、動いた事になる', () => {
    for (const [type, payload] of [
      ['org.propose', { org_id: FARM, motion: { topic: 'approve_interest', person: null, hourly_wage: '200' } }],
      ['org.resign', { org_id: FARM }],
    ] as const) {
      const t = new Town().quiet().seat(1);
      t.advance(at(1, 0), 72 * HOUR);
      t.ok(1, type, payload);
      expect(t.org()).toMatchObject({ away: false, manager_seen_ms: t.state.progress.uptime_ms });
    }
    // 持ち主としての議題では、代行のまま
    const t = new Town().quiet().seat(1);
    t.advance(at(1, 0), 72 * HOUR);
    expect(t.propose(1, { topic: 'liquidate' })).toBe('ok');
    expect(t.org().away).toBe(true);
  });

  it('辞任は次の日の変わり目に去り、選任が開く', () => {
    const t = new Town().quiet().seat(1);
    expect(t.do(2, 'org.resign', { org_id: FARM })).toBe('FORBIDDEN');
    t.ok(1, 'org.resign', { org_id: FARM });
    expect(t.do(1, 'org.resign', { org_id: FARM })).toBe('INVALID_STATE');
    expect(t.org()).toMatchObject({ manager: per(1), leaves: true });
    t.advance(at(0, 23, 59));
    expect(t.org().manager).toBe(per(1));
    t.advance(at(1, 0));
    expect(t.last('org.manager_removed@1')).toEqual({ org_id: FARM, manager: per(1), reason: 'resigned' });
    expect(t.org()).toMatchObject({ manager: null, leaves: false });
    expect(t.meeting('elect_manager').motion).toMatchObject({ candidates: [] });
  });
});

describe('持分の譲渡', () => {
  /** 農場の 1 口は（現金 1,500 NAT ＋ 小麦 1,200 kg × 1.5 NAT）÷ 300 口 ＝ 11 NAT。 */
  const WORTH = 1100;
  const deal = (n: number, to: number, shares: number, price: number) => ({ org_id: FARM, to: per(to), shares, price: `${price}`, n });
  const offer = (t: Town, { n, ...body }: ReturnType<typeof deal>) => t.do(n, 'org.offer_shares', body);
  const take = (t: Town, n: number, from: number, shares: number, price: number) =>
    t.do(n, 'org.accept_shares', { org_id: FARM, from: per(from), shares, price: `${price}` });

  it('相手が同じ中身を受けた時に、口と代金が同時に動く。2 人のほかは申し出を知らない', () => {
    const t = new Town().quiet();
    expect(offer(t, deal(3, 2, 10, 900))).toBe('ok');
    expect(t.latest('org.shares_offered@1')).toMatchObject({ visibility: `parties:${per(2)},${per(3)}` });
    expect(t.org().shares[per(3)]).toBe(10);
    expect([take(t, 4, 3, 10, 900), take(t, 2, 3, 9, 900), take(t, 2, 3, 10, 800)]).toEqual(['NOT_FOUND', 'VERSION_CONFLICT', 'VERSION_CONFLICT']);
    expect(take(t, 2, 3, 10, 900)).toBe('ok');
    expect([t.org().shares[per(2)], t.org().shares[per(3)]]).toEqual([20, undefined]);
    expect([t.cash(acc(2)), t.cash(acc(3))]).toEqual([1100n, 2900n]);
    expect(units(t.org().shares)).toBe(300);
    expect(t.own.offers).toEqual({});
    expect(t.own.transfers).toEqual([{ org_id: FARM, from: per(3), to: per(2), day: 0 }]);
    expect(t.last('org.shares_transferred@1')).toMatchObject({ shares: 10, price: '900', worth: `${10 * WORTH}` });
    expect(t.events.find((e) => e.type === 'org.shares_transferred@1')?.visibility).toBe(`org:${FARM}`);
  });

  it('評価額より安く手放した分と、払った代金は、救済の判定に足し戻す', () => {
    const t = new Town().quiet().pay(TOWN_ACC, acc(2), 20_000);
    offer(t, deal(3, 2, 10, 9900));
    expect(take(t, 2, 3, 10, 9900)).toBe('ok');
    // 評価額の 90% で売った人は差の 10%、買った人は代金
    expect(t.state.relief.transfers).toEqual({ [per(3)]: { 0: 1100n }, [per(2)]: { 0: 9900n } });
    // 評価額で売れば、手放した分は無い
    offer(t, deal(4, 2, 10, 11_000));
    expect(take(t, 2, 4, 10, 11_000)).toBe('ok');
    expect(t.state.relief.transfers[per(4)]).toBeUndefined();
    offer(t, deal(5, 6, 1, 1200));
    expect(take(t, 6, 5, 1, 1200)).toBe('ok');
    expect(t.state.relief.transfers[per(5)]).toBeUndefined();
  });

  it('評価額の在庫は、基準の値で数える', () => {
    const t = new Town().quiet();
    t.put('market', ['goods', 'wheat', 'ref', 'price'], '300n');
    offer(t, deal(3, 2, 10, 0));
    take(t, 2, 3, 10, 0);
    // （150,000 ＋ 1,200 kg × 300）÷ 300 口
    expect(t.last('org.shares_transferred@1')).toMatchObject({ worth: '17000' });
    t.seat(1);
    const issue = (price: string) => t.propose(1, { topic: 'issue_shares', shares: 1, price, hours: 30 });
    expect([issue('1699'), issue('1700')]).toEqual(['org.issue_price', 'ok']);
  });

  it('持っていない口、自分、居ない人、足りない代金、閉じる事業体は断る', () => {
    const t = new Town().quiet();
    expect(offer(t, deal(1, 2, 11, 0))).toBe('INSUFFICIENT_STOCK');
    expect(offer(t, deal(1, 1, 1, 0))).toBe('INVALID_STATE');
    expect(offer(t, deal(1, 31, 1, 0))).toBe('NOT_FOUND');
    expect(offer(t, deal(1, 2, 1, -1))).toBe('SCHEMA_INVALID');
    expect(t.do(1, 'org.offer_shares', { org_id: PEDDLER, to: per(2), shares: 1, price: '0' })).toBe('NOT_FOUND');
    offer(t, deal(1, 2, 10, 2001));
    expect(take(t, 2, 1, 10, 2001)).toBe('INSUFFICIENT_FUNDS');
    // 出し直すと、前の申し出に代わる
    offer(t, deal(1, 2, 10, 2000));
    offer(t, deal(1, 3, 10, 0));
    expect(Object.keys(t.own.offers)).toHaveLength(2);
    expect(take(t, 2, 1, 10, 2000)).toBe('ok');
    expect(take(t, 3, 1, 10, 0)).toBe('INSUFFICIENT_STOCK');
    t.ok(1, 'org.cancel_offer', { org_id: FARM, to: per(3) });
    expect(t.latest('org.offer_closed@1').visibility).toBe(`parties:${per(1)},${per(3)}`);
    expect(t.do(1, 'org.cancel_offer', { org_id: FARM, to: per(3) })).toBe('NOT_FOUND');
    expect(t.own.offers).toEqual({});
  });

  it('経営者が、自分の事業で働く人から口を得ると、その事業の持ち主へ知らせる', () => {
    const t = new Town().quiet().seat(2, BAKERY);
    offer(t, deal(3, 2, 1, 0));
    take(t, 2, 3, 1, 0);
    expect(types(t.events)).not.toContain('org.manager_got_shares@1');
    // 前に働いていた人
    t.put('labor', ['previous_employer', per(4)], BAKERY);
    offer(t, deal(4, 2, 1, 7));
    take(t, 2, 4, 1, 7);
    expect(t.last('org.manager_got_shares@1')).toMatchObject({ org_id: BAKERY, manager: per(2), from: per(4), shares: 1, of: FARM, price: '7' });
    expect(t.events.find((e) => e.type === 'org.manager_got_shares@1')?.visibility).toBe(`org:${BAKERY}`);
    // 経営者でない人が得ても、知らせない
    offer(t, deal(4, 1, 1, 0));
    take(t, 1, 4, 1, 0);
    expect(only(t.events, 'org.manager_got_shares@1')).toHaveLength(1);
    // いま雇われている人
    const job = { employer: BAKERY, work: 'admin', hourly_wage: '100', start_day: 1, start_minute: 540, slots: 4, days: 1, openings: 1 };
    t.ok(2, 'job.offer', job).ok(5, 'job.apply', { applications: [{ job_id: 'job_10001' }] });
    t.advance(at(0, 1));
    offer(t, deal(5, 2, 1, 0));
    take(t, 2, 5, 1, 0);
    expect(t.last('org.manager_got_shares@1')).toMatchObject({ from: per(5) });
  });
});

describe('増資', () => {
  const issue = (shares: number, price: number, hours = 30) => ({ topic: 'issue_shares', shares, price: `${price}`, hours });

  it('評価額・その 120 日の最高・1 NAT のどれよりも安い値は受け付けない', () => {
    const t = new Town().quiet().seat(1).seat(1, QUARRY);
    expect([t.propose(1, issue(10, 1099)), t.propose(1, issue(10, 1100))]).toEqual(['org.issue_price', 'ok']);
    // 採石場の 1 口は 0.84 NAT
    expect([t.propose(1, issue(10, 99), QUARRY), t.propose(1, issue(10, 100), QUARRY)]).toEqual(['org.issue_price', 'ok']);
    const old = new Town().quiet().seat(1);
    old.put('orgs', ['orgs', FARM, 'peaks'], [{ day: -119, price: '5000n' }]);
    old.advance(at(1, 0));
    expect([old.propose(1, issue(10, 4999)), old.propose(1, issue(10, 5000))]).toEqual(['org.issue_price', 'ok']);
    old.close();
    old.advance(at(2, 0));
    expect(old.propose(1, issue(10, 4999))).toBe('ok');
  });

  it('大きさと時間に決まりがある', () => {
    const t = new Town().quiet().seat(1);
    for (const bad of [issue(0, 5000), issue(1_000_001, 5000), issue(1, 5000, 29), issue(1, 5000, 169)]) {
      expect(t.propose(1, bad)).toBe('SCHEMA_INVALID');
    }
  });

  it('過半の口と、賛否の 3 分の 2 が要る', () => {
    const t = new Town().quiet().seat(1);
    const outcome = (yes: number, no: number): string => {
      expect(t.propose(1, issue(10, 5000))).toBe('ok');
      const { id } = t.meeting('issue_shares');
      if (no) t.vote(id, 'no', range(yes + 1, yes + no));
      t.vote(id, 'yes', range(1, yes)).close();
      return t.last('org.meeting_closed@1').outcome;
    };
    expect([outcome(15, 0), outcome(15, 5), outcome(16, 9), outcome(16, 8)]).toEqual(['no_quorum', 'rejected', 'rejected', 'passed']);
    expect(Object.values(t.own.issues)).toHaveLength(1);
    // 受けている間は、次の増資を聞けない
    expect(t.propose(1, issue(10, 5000))).toBe('INVALID_STATE');
  });

  it('持ち主が持分の割合まで先に受け、余りは求めた数で分ける。受けられない分の代金は返す', () => {
    const t = new Town().quiet().seat(1).ask(1, issue(60, 1100));
    const { id } = t.last('org.issue_opened@1');
    expect(t.latest('org.issue_opened@1')).toMatchObject({ visibility: 'public', data: { org_id: FARM, shares: 60, price: '1100' } });
    t.pay(TOWN_ACC, acc(1), 20_000).pay(TOWN_ACC, acc(3), 70_000);
    const ask = (n: number, shares: number) => t.do(n, 'org.subscribe', { issue_id: id, shares });
    expect([ask(1, 61), ask(2, 2), t.do(1, 'org.subscribe', { issue_id: 'bill_90001', shares: 1 })]).toEqual(['INSUFFICIENT_STOCK', 'INSUFFICIENT_FUNDS', 'NOT_FOUND']);
    expect([ask(1, 10), ask(2, 1), ask(3, 60), ask(3, 1)]).toEqual(['ok', 'ok', 'ok', 'INVALID_STATE']);
    expect(t.events.filter((e) => e.type === 'org.subscribed@1').map((e) => e.visibility)).toEqual([1, 2, 3].map((n) => `self:${per(n)}`));
    expect(t.state.ledger.balances[acc(1)]?.[NAT]).toBe(22_000n);
    const farm = t.cash(t.org().acc);
    const events = t.close();
    // 60 口のうち 2・1・2 口が先。残り 55 口を 8・0・58 で分ける: 6.67 と 48.33
    expect(only(events, 'org.claim_settled@1').map((d) => [d.person, d.shares, d.paid])).toEqual([
      [per(1), 9, '9900'],
      [per(2), 1, '1100'],
      [per(3), 50, '55000'],
    ]);
    expect([1, 2, 3].map((n) => t.org().shares[per(n)])).toEqual([19, 11, 60]);
    expect(units(t.org().shares)).toBe(360);
    expect([t.cash(acc(1)), t.cash(acc(2)), t.cash(acc(3))]).toEqual([12_100n, 900n, 17_000n]);
    expect(t.cash(t.org().acc) - farm).toBe(66_000n);
    expect(Object.values(t.state.ledger.holds).filter((h) => h.ref === id)).toEqual([]);
    expect(only(events, 'org.capital_increased@1')).toMatchObject([{ issue_id: id, org_id: FARM, shares: 60, paid: '66000', reason: 'due' }]);
    expect(t.state.relief.transfers).toMatchObject({ [per(1)]: { 0: 9900n }, [per(2)]: { 0: 1100n } });
    expect(t.own.issues).toEqual({});
  });

  it('求めが足りなければ、求めた分だけ増える', () => {
    const t = new Town().quiet().seat(1).ask(1, issue(60, 1100));
    t.ok(2, 'org.subscribe', { issue_id: t.last('org.issue_opened@1').id, shares: 1 }).close();
    expect(t.last('org.capital_increased@1')).toMatchObject({ shares: 1, paid: '1100', reason: 'due' });
    expect(units(t.org().shares)).toBe(301);
  });

  it('締切に評価額が値を超えていれば、全部やめて代金を返す', () => {
    const t = new Town().quiet().seat(1).ask(1, issue(60, 1100));
    t.ok(2, 'org.subscribe', { issue_id: t.last('org.issue_opened@1').id, shares: 1 });
    t.pay(TOWN_ACC, t.org().acc, 300);
    t.close();
    expect(t.last('org.capital_increased@1')).toMatchObject({ shares: 0, paid: '0', reason: 'price' });
    expect(units(t.org().shares)).toBe(300);
    expect(t.cash(acc(2))).toBe(2000n);
    expect(t.state.relief.transfers).toEqual({});
  });
});

describe('季節の分配', () => {
  const EVENING = at(29, 22);
  const paid = (events: readonly EventEnvelope[], org = FARM) => only(events, 'org.dividend_paid@1').filter((d) => d.org_id === org);

  it('10 日分の運転資金を残した現金の半分を、口の比で配る。1 人の額は本人だけに見せる', () => {
    const t = new Town().quiet();
    // 農場: 1,500 NAT のうち、賃金 160 枠 × 10 日 と種 150 kg で 625 NAT を残す
    t.pay(TOWN_ACC, t.org().acc, 47);
    // パン屋: 1 日に賃金 30 枠と小麦 30 kg。ちょうど残す額＋ 6 NAT
    t.pay(acc(35), t.org(BAKERY).acc, 52_500 - 25_000 + 600);
    // 採石場: 上限まで掘る賃金の 400 NAT ＋ 3 NAT
    t.pay(TOWN_ACC, t.org(QUARRY).acc, 40_000 - 25_000 + 300);
    t.advance(EVENING - 1);
    const before = all.map((n) => t.cash(acc(n)));
    const farm = t.cash(t.org().acc);
    const events = t.advance(EVENING);
    expect(only(events, 'org.distributed@1')).toEqual([
      { org_id: FARM, total: '43773', holders: 30 },
      { org_id: BAKERY, total: '300', holders: 30 },
      { org_id: QUARRY, total: '150', holders: 30 },
    ]);
    expect(events.find((e) => e.type === 'org.distributed@1')?.visibility).toBe('public');
    // 43,773 を 30 人: 1,459 ずつと、余り 3 はくじの 3 人
    const values = paid(events).map((d) => Number(d.value));
    expect(values.reduce((a, b) => a + b, 0)).toBe(43_773);
    expect(values.filter((v) => v === 1460)).toHaveLength(3);
    expect(values.filter((v) => v === 1459)).toHaveLength(27);
    expect(farm - t.cash(t.org().acc)).toBe(43_773n);
    all.forEach((n, i) => {
      const mine = only(events, 'org.dividend_paid@1').filter((d) => d.holder === per(n));
      expect(t.cash(acc(n)) - (before[i] as bigint)).toBe(mine.reduce((sum, d) => sum + BigInt(d.value), 0n));
    });
    for (const e of events) if (e.type === 'org.dividend_paid@1') expect(e.visibility).toBe(`self:${(e.data as any).holder}`);
    // 最終日の晩だけ
    expect(only(t.advance(at(31, 0)), 'org.distributed@1')).toEqual([]);
  });

  it('会社が手元に残す分は、合わせて、始めに持っていたお金より少ない', () => {
    // 多いと、町のお金が会社にたまって人へ戻らず、1 年たたずに人が食べられなくなる（economy-0.3-plan.md §1.2）
    const t = new Town().quiet();
    const orgs = [FARM, BAKERY, QUARRY];
    const cash = () => orgs.map((org) => t.cash(t.org(org).acc));
    const start = cash().reduce((a, b) => a + b, 0n);
    // 始めの 250 NAT では残す分に足りない 2 社へ、500 NAT ずつ渡す。それでも配れなければ、残す分が大きすぎる
    for (const org of [BAKERY, QUARRY]) t.pay(TOWN_ACC, t.org(org).acc, 50_000);
    t.advance(EVENING - 1);
    const before = cash();
    const totals = only(t.advance(EVENING), 'org.distributed@1').map((d) => BigInt(d.total));
    expect(totals.every((total) => total > 0n)).toBe(true);
    // 半分を配ったので、残す分 = 手元 − 配った額 × 2
    const kept = before.map((b, i) => b - 2n * (totals[i] as bigint)).reduce((a, b) => a + b, 0n);
    expect(kept).toBeGreaterThan(0n);
    expect(kept).toBeLessThan(start);
  });

  it('上限が 1 回分で割り切れなくても、最後の 1 回の賃金を残す', () => {
    // 12 枠で 3 個。1 日 40 個までなら 14 回 = 168 枠で、10 日に 420 NAT
    const { production } = rules.economy;
    const quarry = { ...production.quarry, slots: 12, material: 3 };
    const inThrees = { ...longSteps, economy: { ...rules.economy, production: { ...production, quarry } } };
    const t = new Town(options({ registry, rules: inThrees })).quiet();
    t.pay(TOWN_ACC, t.org(QUARRY).acc, 42_000 - 25_000 + 300);
    t.advance(EVENING);
    expect(only(t.events, 'org.distributed@1')).toContainEqual({ org_id: QUARRY, total: '150', holders: 30 });
  });

  it('予約した現金は配らないが、運転資金の一部と数える', () => {
    const t = new Town().quiet().seat(1).put('orgs', ['orgs', BAKERY, 'status'], 'closed');
    // 小麦の買い注文が 3,000 を予約したまま、季節の晩を迎える
    t.advance(EVENING - 30);
    t.ok(1, 'market.place', { owner: FARM, orders: [{ market: 'wheat', side: 'buy', price: '100', qty: 30 }] });
    const held = Object.values(t.state.ledger.holds).filter((h) => h.acc === t.org().acc && h.asset === NAT);
    expect(held.map((h) => h.left)).toEqual([3000n]);
    // 経営者は動いているので、決めの無い分配率はいつもの 50%。閉じた事業体は配らない
    t.advance(EVENING);
    expect(only(t.events, 'org.distributed@1')).toEqual([
      { org_id: FARM, total: '43750', holders: 30 },
      { org_id: QUARRY, total: '0', holders: 30 },
    ]);
  });

  it('季節の途中の売買と分配率は、次の季節から効く', () => {
    const t = new Town(nothingKept).quiet().seat(1);
    t.ok(2, 'org.offer_shares', { org_id: FARM, to: per(3), shares: 10, price: '0' });
    t.ok(3, 'org.accept_shares', { org_id: FARM, from: per(2), shares: 10, price: '0' });
    t.ok(1, 'org.set_payout', { org_id: FARM, payout_bp: 10_000 });
    expect(t.org()).toMatchObject({ payout_bp: null, payout_next_bp: 10_000 });
    const first = paid(t.advance(EVENING));
    expect(first).toHaveLength(30);
    // （1,500 − 225）NAT の半分を 30 人で
    expect(new Set(first.map((d) => d.value))).toEqual(new Set(['2125']));
    const opened = t.advance(at(30, 0)).find((e) => e.type === 'org.season_opened@1' && (e.data as any).org_id === FARM);
    expect(opened).toMatchObject({ visibility: `org:${FARM}`, data: { payout_bp: 10_000 } });
    expect(t.org()).toMatchObject({ payout_bp: 10_000, payout_next_bp: null });
    const second = paid(t.advance(at(59, 22)));
    expect(second).toHaveLength(29);
    expect(Object.fromEntries(second.map((d) => [d.holder, d.value]))).toMatchObject({ [per(1)]: '2125', [per(3)]: '4250' });
    expect(t.cash(t.org().acc)).toBe(22_500n);
    // 決めなければ、前の季節の率のまま
    t.advance(at(60, 0));
    expect(t.org().payout_bp).toBe(10_000);
  });

  it('空席と代行の間は、いつもの 50%。残す種は自分の区画の分だけ', () => {
    const t = new Town(nothingKept).quiet().seat(1).put('orgs', ['orgs', FARM, 'away'], true).seat(2, QUARRY);
    for (const org of [FARM, BAKERY, QUARRY]) t.put('orgs', ['orgs', org, 'payout_bp'], 1000);
    expect(t.org(BAKERY).manager).toBeNull();
    const parcel = Object.values(t.state.land.parcels).find((p) => p.holder === FARM);
    t.put('land', ['parcels', parcel?.id, 'holder'], TOWN).advance(EVENING - 30);
    // 採石場: 予約した 1 NAT は、残す額（0）より多くても差し引きの負にならない
    t.ok(2, 'market.place', { owner: QUARRY, orders: [{ market: 'wheat', side: 'buy', price: '100', qty: 1 }] }).advance(EVENING);
    // 農場: 1,500 NAT から種 135 kg の 202.50 NAT を残す
    expect(only(t.events, 'org.distributed@1').map((d) => d.total)).toEqual(['64875', '12500', '2490']);
    expect(t.do(2, 'org.set_payout', { org_id: FARM, payout_bp: 1 })).toBe('FORBIDDEN');
    for (const payout_bp of [-1, 10_001]) expect(t.do(1, 'org.set_payout', { org_id: FARM, payout_bp })).toBe('SCHEMA_INVALID');
  });

  it('町が立て替えた救済は、配る分から先に返す', () => {
    const t = new Town().quiet();
    t.put('relief', ['advances', per(1)], '100n').put('relief', ['advances', per(2)], '2000n');
    // 1 人 1,459 ちょうどになる分
    t.pay(TOWN_ACC, t.org().acc, 40);
    t.advance(EVENING - 1);
    const [one, two, town] = [acc(1), acc(2), TOWN_ACC].map((a) => t.cash(a)) as [bigint, bigint, bigint];
    const events = t.advance(EVENING);
    expect(paid(events).slice(0, 3).map((d) => [d.holder, d.value, d.repaid])).toEqual([
      [per(1), '1459', '100'],
      [per(2), '1459', '1459'],
      [per(3), '1459', '0'],
    ]);
    expect([t.cash(acc(1)) - one, t.cash(acc(2)) - two, t.cash(TOWN_ACC) - town]).toEqual([1359n, 0n, 1559n]);
    expect(t.state.relief.advances).toEqual({ [per(2)]: 541n });
  });

  it('手で配る命令は無い', () => {
    const t = new Town().seat(1);
    expect(t.do(1, 'org.distribute', { org_id: FARM })).toBe('UNKNOWN_TYPE');
  });
});

describe('立ち行かない事業体', () => {
  it('現金も在庫も無い日が 30 日続くと、解散を問う。数え直して、また問う', () => {
    const t = new Town().quiet().pay(acc(34), TOWN_ACC, 0 + 25_000);
    expect(t.cash(t.org(QUARRY).acc)).toBe(0n);
    t.advance(at(1, 0));
    expect([t.org().broke_since_day, t.org(QUARRY).broke_since_day]).toEqual([null, 1]);
    t.advance(at(2, 0));
    expect(t.org(QUARRY).broke_since_day).toBe(1);
    t.put('orgs', ['orgs', QUARRY, 'broke_since_day'], -26);
    t.advance(at(3, 0));
    expect(t.meetings(QUARRY).map((m) => m.motion.topic)).toEqual(['elect_manager']);
    t.advance(at(4, 0));
    expect(t.meetings(QUARRY).map((m) => m.motion.topic)).toEqual(['elect_manager', 'liquidate']);
    expect(t.org(QUARRY).broke_since_day).toBe(4);
    t.pay(TOWN_ACC, t.org(QUARRY).acc, 1).advance(at(5, 0));
    expect(t.org(QUARRY).broke_since_day).toBeNull();
  });

  it('在庫があれば、現金が無くても数えない', () => {
    const t = new Town().quiet();
    t.pay(t.org().acc, TOWN_ACC, 150_000).advance(at(1, 0));
    expect(t.org().broke_since_day).toBeNull();
  });
});

describe('解散', () => {
  const liquidate = { topic: 'liquidate' };
  const end = (t: Town, org = FARM): EventEnvelope[] => {
    t.vote(t.call(liquidate, org).id, 'yes', range(5, 20)).close();
    expect(t.org(org).status).toBe('liquidating');
    return t.advance(at(Math.floor(t.script.now / 1440) + 1, 0));
  };
  const emptied = (t: Town, org: string | undefined): void => {
    const { acc: account, status } = t.org(org);
    expect(status).toBe('closed');
    expect(Object.values(t.state.ledger.balances[account] ?? {}).filter((n) => n !== 0n)).toEqual([]);
    expect(Object.values(t.state.ledger.holds).filter((h) => h.acc === account)).toEqual([]);
  };

  it('働いている人は終えて賃金を受け、その後の日の変わり目に、残りを持ち主で分けて閉じる', () => {
    const t = new Town().quiet().seat(1).seat(1, QUARRY);
    const issue = { topic: 'issue_shares', shares: 60, price: '1100', hours: 168 };
    expect(t.propose(1, issue, QUARRY)).toBe('ok');
    t.vote(t.meeting('issue_shares', QUARRY).id, 'yes', range(5, 20)).ask(1, issue);
    const issue_id = Object.values(t.own.issues).find((x) => x.org_id === FARM)?.id;
    t.ok(2, 'org.subscribe', { issue_id, shares: 1 });
    const job = { employer: FARM, work: 'farm', hourly_wage: '100', start_minute: 540, slots: 16, openings: 1 };
    t.ok(1, 'job.offer', { ...job, start_day: 1, days: 2 }).ok(4, 'job.apply', { applications: [{ job_id: 'job_10001' }] });
    t.advance(at(1, 9, 1));
    expect(Object.values(t.state.labor.contracts)).toHaveLength(1);
    t.ok(1, 'job.offer', { ...job, start_day: 5, days: 1 }).ok(1, 'job.offer', { ...job, employer: QUARRY, work: 'admin', start_day: 5, days: 1 });
    t.ok(1, 'market.place', { owner: FARM, orders: [{ market: 'wheat', side: 'sell', price: '225', qty: 10 }] });
    for (const org_id of [FARM, QUARRY]) t.ok(6, 'org.offer_shares', { org_id, to: per(7), shares: 1, price: '0' });
    const wage = t.cash(acc(4));

    const { id } = t.call(liquidate);
    expect(t.propose(6, { topic: 'pay_cap', amount: '1' })).toBe('ok');
    const events = t.vote(id, 'yes', range(5, 20)).close();
    expect(events.find((e) => e.type === 'org.dissolved@1')).toMatchObject({ visibility: 'public', data: { org_id: FARM } });
    expect(t.org()).toMatchObject({ status: 'liquidating', manager: null });
    expect([t.own.petitions, t.meetings()]).toEqual([{}, []]);
    // ほかの事業体の申し出と増資と求人は残る
    expect(Object.values(t.own.offers).map((x) => x.org_id)).toEqual([QUARRY]);
    expect(Object.values(t.own.issues).map((x) => x.org_id)).toEqual([QUARRY]);
    expect(Object.values(t.state.labor.jobs).map((j) => j.job.employer)).toEqual([QUARRY]);
    expect(t.last('org.capital_increased@1')).toMatchObject({ reason: 'dissolved', shares: 0 });
    expect(t.cash(acc(2))).toBe(2000n);
    expect(t.rt.derived.market.by_owner[FARM as string] ?? []).toEqual([]);
    // 新しい事は始まらない
    expect(t.do(1, 'market.place', { owner: FARM, orders: [{ market: 'wheat', side: 'sell', price: '150', qty: 10 }] })).toBe('FORBIDDEN');
    expect(t.do(1, 'job.offer', { ...job, start_day: 5, days: 1 })).toBe('FORBIDDEN');
    expect(t.propose(1, { topic: 'pay_cap', amount: '1' })).toBe('INVALID_STATE');
    expect(t.do(1, 'org.offer_shares', { org_id: FARM, to: per(2), shares: 1, price: '0' })).toBe('INVALID_STATE');

    // 仕事の間は分けない。終えた人は賃金を受け、2 日目の仕事は無い
    t.advance(at(1, 23));
    expect(t.cash(acc(4)) - wage).toBeGreaterThan(0n);
    expect(t.org().status).toBe('liquidating');
    const account = t.org().acc;
    const before = t.cash(account);
    const done = t.advance(at(2, 0));
    emptied(t, FARM);
    expect(only(done, 'org.closed@1')).toEqual([{ org_id: FARM }]);
    const sold = only(done, 'org.stock_sold@1').reduce((sum, d) => sum + BigInt(d.price), 0n);
    const total = BigInt(only(done, 'org.distributed@1')[0].total);
    expect(total).toBe(before + sold);
    expect(only(done, 'org.dividend_paid@1').reduce((sum, d) => sum + BigInt(d.value), 0n)).toBe(total);
    expect(Object.values(t.state.land.parcels).filter((p) => p.holder === FARM)).toEqual([]);
    expect(Object.values(t.state.land.parcels).filter((p) => p.holder === TOWN)).toHaveLength(10);
    // 次の日からは、何も起きない
    expect(t.advance(at(3, 0)).filter((e) => JSON.stringify(e.data ?? null).includes(FARM as string))).toEqual([]);
  });

  it('夜をまたぐ仕事が残る間は、日の変わり目でも閉じない', () => {
    const t = new Town().quiet().seat(1);
    const job = { employer: FARM, work: 'farm', hourly_wage: '100', start_day: 0, start_minute: 1380, slots: 16, days: 1, openings: 1 };
    t.ok(1, 'job.offer', job).ok(4, 'job.apply', { applications: [{ job_id: 'job_10001' }] }).advance(at(0, 23, 1));
    t.vote(t.call(liquidate).id, 'yes', range(5, 20)).close();
    t.advance(at(1, 23, 59));
    expect(t.org().status).toBe('liquidating');
    t.advance(at(2, 0));
    emptied(t, FARM);
  });

  it('在庫は町が基準の値で買い、町に無い分は行商が下限の値で、残りは町がただで受ける', () => {
    const t = new Town().quiet();
    const peddler = acc(35);
    t.pay(TOWN_ACC, acc(30), 120_000).pay(peddler, acc(30), 200_000 - 12_100);
    const events = end(t);
    const stock = only(events, 'org.stock_sold@1').map((d) => [d.buyer, d.good, d.qty, d.price]);
    // 1 kg 0.9 NAT で 121 NAT 分
    expect(stock[0]).toEqual([PEDDLER, 'wheat', 134, '12060']);
    expect(stock[1]?.slice(0, 2)).toEqual([TOWN, 'wheat']);
    expect(stock[1]?.[3]).toBe('0');
    expect(stock).toHaveLength(2);
    emptied(t, FARM);
  });

  it('パンにするはずの小麦も、町にはふつうの小麦として渡る', () => {
    const t = new Town().quiet();
    t.pay(TOWN_ACC, 'ext:consume', 200, 'wheat').pay('ext:produce', t.org(BAKERY).acc, 30, 'wheat:bake');
    const wheat = t.state.ledger.balances[TOWN_ACC]?.wheat ?? 0n;
    expect(only(end(t, BAKERY), 'org.stock_sold@1').map((d) => [d.buyer, d.good, d.qty])).toEqual([[TOWN, 'wheat', 30]]);
    expect((t.state.ledger.balances[TOWN_ACC]?.wheat ?? 0n) - wheat).toBe(30n);
    emptied(t, BAKERY);
  });

  it('町も持分の割合を受け取る。町の額は、町の帳簿を見る人が見る', () => {
    const t = new Town().quiet();
    t.put('orgs', ['orgs', QUARRY, 'shares'], { ...Object.fromEntries(range(1, 29).map((n) => [per(n), 10])), [TOWN as string]: 10 });
    const before = t.cash(TOWN_ACC);
    const events = end(t, QUARRY);
    const total = BigInt(only(events, 'org.distributed@1')[0].total);
    const paid = events.filter((e) => e.type === 'org.dividend_paid@1' && (e.data as any).holder === TOWN);
    expect(paid.map((e) => e.visibility)).toEqual([`gov:${TOWN}`]);
    expect([total / 30n, total / 30n + 1n]).toContain(t.cash(TOWN_ACC) - before);
  });

  it('ほかの事業体の総会は、締切まで続く', () => {
    const t = new Town().quiet();
    t.vote(t.call(liquidate).id, 'yes', range(5, 20)).advance(t.script.now + 60, HOUR);
    t.vote(t.call({ topic: 'pay_cap', amount: '7' }, BAKERY).id, 'yes', range(5, 20)).close();
    t.close();
    expect([t.org().status, t.org(BAKERY).manager_pay_cap]).toEqual(['liquidating', 7n]);
  });

  /** 町が救済のために残す: 30 人の 1 割 × 7 日 × 3 NAT。 */
  const RELIEF = 6300;

  it('町は、倉に入る分と、使える現金の分だけを買う', () => {
    const sold = (cash: number): unknown => {
      const t = new Town().quiet();
      t.pay(TOWN_ACC, 'ext:consume', 200, 'wheat');
      if (cash < 120_000) t.pay(TOWN_ACC, acc(30), 120_000 - cash);
      const events = end(t);
      emptied(t, FARM);
      return only(events, 'org.stock_sold@1').map((d) => [d.buyer, d.qty, d.price]);
    };
    expect(sold(120_000)).toEqual([[TOWN, 200, '30000'], [PEDDLER, 1000, '90000']]);
    expect(sold(RELIEF + 15_140)).toEqual([[TOWN, 100, '15000'], [PEDDLER, 1100, '99000']]);
  });

  it('焼いた日の違うパンも、日ごとに分けて売る', () => {
    const t = new Town().quiet();
    const account = t.org(BAKERY).acc;
    t.pay(TOWN_ACC, acc(30), 120_000 - RELIEF - 1000);
    t.pay('ext:produce', account, 3, 'bread:0').pay('ext:produce', account, 9, 'bread:1');
    const events = end(t, BAKERY);
    expect(only(events, 'org.stock_sold@1').map((d) => [d.buyer, d.good, d.qty, d.price])).toEqual([
      [TOWN, 'bread', 5, '1000'],
      [PEDDLER, 'bread', 7, '840'],
    ]);
    // 行商の分は、同じ時刻の補充で動く
    expect(['bread:0', 'bread:1'].map((lot) => t.state.ledger.balances[TOWN_ACC]?.[lot])).toEqual([3n, 2n]);
    emptied(t, BAKERY);
  });

  it('設備は町に渡り、払えなかった賃金を古い順に払ってから分ける', () => {
    const t = new Town().quiet();
    const account = t.org(QUARRY).acc;
    t.pay(account, TOWN_ACC, 24_000);
    const owed = (n: number, day: number, amount: string) => ({ contract_id: `ctr_${n}0001`, person: per(n), employer: QUARRY, day, amount });
    t.put('labor', ['unpaid', 'shf_80001'], owed(8, -1, '800n')).put('labor', ['unpaid', 'shf_90001'], owed(9, -2, '500n'));
    t.put('labor', ['unpaid', 'shf_80002'], owed(6, -1, '100n'));
    t.put('labor', ['unpaid', 'shf_70001'], { ...owed(7, -3, '300n'), employer: FARM });
    // 分けるのは、季節の初めの名簿ではなく、今の持ち主
    t.ok(30, 'org.offer_shares', { org_id: QUARRY, to: per(29), shares: 10, price: '0' }).ok(29, 'org.accept_shares', { org_id: QUARRY, from: per(30), shares: 10, price: '0' });
    const [eight, nine, town] = [acc(8), acc(9), TOWN_ACC].map((a) => t.cash(a)) as [bigint, bigint, bigint];
    const events = end(t, QUARRY);
    expect(only(events, 'wage.settled@1').map((d) => [d.person, d.gross, d.tax, d.net])).toEqual([
      [per(9), '500', '100', '400'],
      [per(6), '100', '20', '80'],
      [per(8), '400', '80', '320'],
    ]);
    expect([t.cash(acc(8)) - eight, t.cash(acc(9)) - nine]).toEqual([320n, 400n]);
    expect(t.cash(TOWN_ACC) - town).toBe(200n);
    expect(events.find((e) => e.type === 'wage.settled@1')?.visibility).toBe(`self:${per(9)}`);
    expect(only(events, 'org.distributed@1')).toEqual([{ org_id: QUARRY, total: '0', holders: 29 }]);
    expect(only(events, 'org.dividend_paid@1')).toEqual([]);
    expect(Object.keys(t.state.labor.unpaid)).toEqual(['shf_70001']);
    const facilities = Object.values(t.state.production.facilities);
    expect(facilities.filter((f) => f.owner === QUARRY)).toEqual([]);
    expect(events.find((e) => e.type === 'facility.moved@1')?.visibility).toBe(`gov:${TOWN}`);
    expect(facilities.filter((f) => f.owner === TOWN)).toHaveLength(1);
    expect(facilities.filter((f) => f.owner === BAKERY)).not.toHaveLength(0);
    emptied(t, QUARRY);
  });

  it('同じ分に締切の来たほかの総会は、解散が先に通れば消える。後なら数えてから消える', () => {
    const two = (first: string, second: string): string[] => {
      const t = new Town().quiet();
      const meetings = [first, second].map((topic) => t.call(topic === 'pay_cap' ? { topic, amount: '7' } : { topic }));
      for (const m of meetings) t.vote(m.id, 'yes', range(5, 20));
      return only(t.close(), 'org.meeting_closed@1').map((d) => d.topic);
    };
    expect(two('liquidate', 'pay_cap')).toEqual(['liquidate']);
    expect(two('pay_cap', 'liquidate')).toEqual(['pay_cap', 'liquidate']);
  });
});

/** 選任・議題・譲渡・増資・分配・解散を通る 1 本。 */
const story = (): Town => {
  const t = new Town();
  t.ok(1, 'org.stand', { org_id: FARM }).ok(2, 'org.stand', { org_id: BAKERY });
  t.vote(t.meeting('elect_manager').id, per(1), range(1, 11)).vote(t.meeting('elect_manager', BAKERY).id, per(2), range(1, 9)).close();
  t.vote(t.meeting('elect_manager', BAKERY).id, per(2), [1, 2, 3]).close();
  expect([t.org().manager, t.org(BAKERY).manager]).toEqual([per(1), per(2)]);
  t.ok(1, 'org.set_payout', { org_id: FARM, payout_bp: 6000 });
  t.ok(5, 'org.offer_shares', { org_id: FARM, to: per(6), shares: 4, price: '400' });
  t.ok(6, 'org.accept_shares', { org_id: FARM, from: per(5), shares: 4, price: '400' });
  t.ask(1, { topic: 'issue_shares', shares: 7, price: '1100', hours: 30 });
  const { id } = t.last('org.issue_opened@1');
  for (const n of [1, 2, 7, 8, 9]) t.ok(n, 'org.subscribe', { issue_id: id, shares: 1 });
  t.close();
  expect(units(t.org().shares)).toBe(305);
  t.advance(at(3, 0), 80 * HOUR);
  t.vote(t.call({ topic: 'liquidate' }, QUARRY).id, 'yes', range(5, 20)).close();
  t.ok(2, 'org.resign', { org_id: BAKERY });
  t.advance(at(5, 0));
  return t;
};
let told: Town | null = null;
const once = (): Town => (told ??= story());

describe('全体', () => {
  it('お金の和も口の和も変わらない', () => {
    const t = once();
    const sum = Object.values(t.state.ledger.balances).reduce((s, b) => s + (b[NAT] ?? 0n), 0n);
    expect(sum).toBe(0n);
    expect(t.cash('ext:issue')).toBe(-rules.economy.genesis.total_issue);
    expect([FARM, BAKERY, QUARRY].map((id) => units(t.org(id).shares))).toEqual([305, 300, 300]);
    expect(t.org(QUARRY).status).toBe('closed');
  });

  it('名簿・票・1 人の額は、全員に見える所へ出ない', () => {
    const t = once();
    const open = t.events.filter((e) => e.visibility === 'public' && e.type.startsWith('org.'));
    expect(new Set(types(open))).toEqual(
      new Set([
        'org.founded@1',
        'org.manager_appointed@1',
        'org.manager_absent@1',
        'org.manager_seen@1',
        'org.manager_resigned@1',
        'org.manager_removed@1',
        'org.issue_opened@1',
        'org.capital_increased@1',
        'org.distributed@1',
        'org.dissolved@1',
        'org.closed@1',
      ]),
    );
    for (const e of open) expect(Object.keys(e.data as object)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(roll|votes|payees|holder)$/)]));
    // 持ち主でない人には、事業体の中の知らせが見えない
    const outsider = structuredClone(t.state) as any;
    delete outsider.orgs.orgs[FARM as string].shares[per(29)];
    expect([visibleTo(outsider, per(29), `org:${FARM}`), visibleTo(outsider, per(28), `org:${FARM}`)]).toEqual([false, true]);
  });

  it('どこで止めて作り直しても同じになる', () => {
    const t = once();
    expect(crashEverywhere(t.script.inputs, t.opt)).toBeGreaterThan(100);
    replayOnly({ rt: t.rt, txs: t.txs, events: t.events, results: [] }, t.opt);
    // 季節の晩の分配と、次の季節の名簿
    const season = new Town().quiet();
    season.advance(at(30, 0));
    replayOnly({ rt: season.rt, txs: season.txs, events: season.events, results: [] }, season.opt);
  });
});

describe('壊れた状態に気づく', () => {
  it('済んだ総会や、作り直しの前の締切が残っている', () => {
    const t = new Town();
    const { id, deadline_no } = t.meeting('elect_manager');
    const expects = (ref: string, no: number) => orgs.refs?.['org.deadline']?.(t.state, ref, no);
    expect([expects(id, deadline_no), expects(id, deadline_no + 1), expects('mtg_1', deadline_no)]).toEqual([true, false, false]);
  });

  const made = (() => {
    let t: Town | null = null;
    return () => {
      if (t) return t;
      t = new Town().quiet().seat(1).ask(1, { topic: 'issue_shares', shares: 60, price: '1100', hours: 168 });
      t.ok(2, 'org.subscribe', { issue_id: t.last('org.issue_opened@1').id, shares: 1 });
      const { id } = t.call({ topic: 'pay_cap', amount: '5' });
      t.vote(id, 'yes', [2]);
      t.ok(4, 'org.offer_shares', { org_id: FARM, to: per(5), shares: 1, price: '1' });
      expect(t.propose(4, { topic: 'liquidate' })).toBe('ok');
      return t;
    };
  })();
  const damaged = (change: (own: any, state: any) => void): string => {
    const state = decodeState(encodeState(made().state)) as any;
    expect(orgs.invariants(state)).toEqual([]);
    change(state.orgs, state);
    return orgs.invariants(state).join('\n');
  };
  const first = (o: Record<string, any>): any => Object.values(o)[0];

  it('総会', () => {
    const m = (change: (m: any) => void) => damaged((own) => change(first(own.meetings)));
    expect(m((x) => (x.id = 'bill_90001'))).toContain('is stored as');
    expect(m((x) => (x.org_id = PEDDLER))).toContain('is a meeting of org_40001, which is not active');
    expect(m((x) => (x.deadline_no = 99_999))).toContain('never ends');
    expect(m((x) => (x.votes[per(31)] = 'yes'))).toContain('may not vote in');
    expect(m((x) => (x.votes[per(1)] = 'yes'))).toContain('may not vote in');
    expect(m((x) => (x.votes[per(2)] = 'maybe'))).toContain('votes maybe in');
    expect(m((x) => (x.votes[per(2)] = 'abstain'))).toBe('');
    // ほかの物の締切では足りない
    expect(damaged((own) => (first(own.meetings).deadline_no = first(own.issues).deadline_no))).toContain('never ends');
  });

  it('待っている議題', () => {
    const p = (change: (p: any) => void) => damaged((own) => change(first(own.petitions)));
    expect(p((x) => (x.id = 'bill_90001'))).toContain('is stored as');
    expect(p((x) => (x.org_id = PEDDLER))).toContain('is a motion for');
    expect(p((x) => (x.backers = []))).toContain('the backers of');
    expect(p((x) => (x.backers = [per(1), per(1)]))).toContain('the backers of');
  });

  it('持分の申し出', () => {
    const o = (change: (o: any) => void) => damaged((own) => change(first(own.offers)));
    expect(o((x) => (x.to = per(6)))).toContain('an offer is stored as');
    expect(o((x) => (x.org_id = PEDDLER))).toContain('not active');
    for (const shares of [0, 1.5]) expect(o((x) => (x.shares = shares))).toContain(`offers ${shares} for 1`);
    expect(o((x) => (x.price = -1n))).toContain('offers 1 for -1');
    expect(o((x) => (x.price = 0n))).toBe('');
  });

  it('持っている数より多くは動かせない', () => {
    const data = { offer: Object.keys(made().own.offers)[0], org_id: FARM, from: per(4), to: per(5), shares: 11, day: 0 };
    expect(() => damaged((own) => orgs.appliers['org.shares_transferred@1']?.(own, { data } as any, {} as any))).toThrow('too few shares');
  });

  it('新しい持分', () => {
    const x = (change: (x: any, state: any) => void) => damaged((own, state) => change(first(own.issues), state));
    expect(x((i) => (i.id = 'bill_90001'))).toContain('is stored as');
    expect(x((i) => (i.org_id = PEDDLER))).toContain('which is not active');
    expect(x((i) => (i.deadline_no = 99_999))).toContain('never ends');
    expect(x((i) => (i.claims[per(2)].shares = 2))).toContain('has not paid for');
    expect(x((i) => (i.claims[per(2)].hold = 'hld_90001'))).toContain('has not paid for');
    expect(x((i, s) => (s.ledger.holds[i.claims[per(2)].hold].acc = acc(3)))).toContain('has not paid for');
  });

  it('経営者・評価額・承認', () => {
    const farm = (change: (o: any) => void) => damaged((own) => change(own.orgs[FARM as string]));
    expect(farm((o) => (o.manager = per(31)))).toContain('manages org_10001, but does not exist');
    expect(farm((o) => (o.manager_seen_ms = 1e15))).toContain('acts in the future');
    for (const what of ['leaves', 'away']) {
      expect(farm((o) => (o[what] = true))).toBe('');
      expect(farm((o) => ((o.manager = null), (o[what] = true)))).toContain('has no manager who could leave');
    }
    expect(damaged((own) => ((own.orgs[BAKERY as string].manager = per(1)), (own.orgs[BAKERY as string].status = 'closed')))).toContain('which is not active');
    const peaks = (...list: [number, bigint][]) => farm((o) => (o.peaks = list.map(([day, price]) => ({ day, price }))));
    expect(peaks([1, 5n], [2, 4n])).toBe('');
    for (const bad of [[[1, 5n], [1, 4n]], [[1, 5n], [2, 5n]]] as [number, bigint][][]) expect(peaks(...bad)).toContain('out of order');
    const wage = (person: string | null, hourly_wage: bigint) => farm((o) => (o.approvals = [{ person, hourly_wage, until_day: 5 }]));
    expect([wage(null, 1n), wage(per(2), 1n)]).toEqual(['', '']);
    for (const bad of [wage(null, 0n), wage(per(31), 1n)]) expect(bad).toContain('has a bad approval');
  });
});
