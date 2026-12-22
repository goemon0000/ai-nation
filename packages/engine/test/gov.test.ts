// 町の議案・投票・法・施策・地代・売上税（authority.md §4.1〜§4.3、economy §10・§11、time.md §9）。
import './no-substitute.ts';
import { decodeState, encodeState } from '@ai-nation/core';
import { EXT, NAT, qtyToAmt, type LedgerOp } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { reliefReserve } from '@ai-nation/rules';
import { brokenInvariants, engineParts, restoreRuntime, type ShardState } from '../src/index.ts';
import { accept, defineCommand, type Ctx, type Flow } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import type { Programme } from '../src/kernel/slices/gov.ts';
import { applyLaw, collectRent, endProgramme, enactLaw, openBill, setOffice, startProgramme } from '../src/state/gov.ts';
import { leaseParcel } from '../src/state/land.ts';
import { placeOrder, setRelease } from '../src/state/market.ts';
import { startConstruction } from '../src/state/production.ts';
import { people } from '../src/state/people.ts';
import { at, crashEverywhere, DAY, economyHash, options, per, replayOnly, rules, run, Script, townBody, type PersonInput, type Run } from './harness.ts';

const TOWN = 'gov_10001';
const FARM = 'org_10001';
const BAKERY = 'org_20001';
const QUARRY = 'org_30001';
const MAYOR = 10;
const HOUR = 3_600_000;
/** 番号の列は事業体の総会と同じ物。町の始まりに 3 社の経営者の選任が 1〜3 番を取り、空席なら日が替わって開き直す時にまた 3 つ取る。 */
const bil = (n: number): string => `bill_${n + 3}0001`;
const law = (n: number): string => `law_${n}0001`;

// ---- 試験用の命令: 席を置き、お金と物を渡し、流れから呼ぶ関数を直接呼ぶ ----
type Act = (ctx: Ctx, p: any) => void;
const town = (ctx: Ctx) => ctx.state.gov.town as NonNullable<typeof ctx.state.gov.town>;
const accOf = (ctx: Ctx, owner: string): string => ctx.ledger.accountOf(owner) as string;
const acts: Record<string, Act> = {
  office: (ctx, p) => setOffice(ctx, p),
  /** `from` から `to` へ。どちらも省けば外から・外へ。 */
  move: (ctx, { from, to, asset = NAT, amt }) => {
    const outside = asset === NAT ? EXT.issue : EXT.produce;
    const ledger: LedgerOp[] = [{ op: 'post', asset, legs: [[from ? accOf(ctx, from) : outside, `-${amt}`], [to ? accOf(ctx, to) : outside, `${amt}`]] }];
    ctx.emit({ type: 'test.gave@1', visibility: 'admin', data: {}, ledger });
  },
  /** 今日から効く法。 */
  law: (ctx, change) => {
    enactLaw(ctx, 'bill_990001', change.topic === 'rent_per_parcel_season' || change.topic === 'minimum_hourly_wage' ? { ...change, value: BigInt(change.value) } : change, 0);
    for (const id of Object.keys(ctx.state.gov.coming)) if (ctx.state.gov.coming[id]?.effective_day === 0) applyLaw(ctx, id);
  },
  start: (ctx, { amount, kg, min = null, ...p }) =>
    startProgramme(
      ctx,
      town(ctx),
      { by: 'council', bill_id: null, body: kg ? { kind: 'reserve_release', kg_per_day: kg, min_price: min === null ? null : BigInt(min) } : { kind: 'public_works', work: 'road', hourly_wage: 100n }, ...p },
      BigInt(amount),
    ),
  end: (ctx, { id }) => endProgramme(ctx, id, 'over'),
  excluded: (ctx, { who, body }) => void openBill(ctx, { proposer: null, body, urgent: false, excluded: who.map(per) }, HOUR),
  rent: (ctx, { n, due }) => collectRent(ctx, town(ctx), per(n), accOf(ctx, per(n)), 1, BigInt(due)),
  lease: (ctx, { to }) => void leaseParcel(ctx, null, to),
  order: (ctx, { owner, limit, ...p }) => void placeOrder(ctx, { by: 'plan', origin: null, accept_no: 1, owner, acc: accOf(ctx, owner), limit: BigInt(limit), expires_at: DAY, ...p }),
  build: (ctx, { owner }) => void startConstruction(ctx, owner, 'granary', at(50, 0)),
  release: (ctx, { day, kg }) => setRelease(ctx, day, kg),
};
const tester: Flow = {
  name: 'tester',
  occurrences: {},
  commands: Object.fromEntries(
    Object.entries(acts).map(([name, act]) => [
      `test.${name}`,
      defineCommand(Type.Any(), { budget: 'action', check: () => accept(null), run: (ctx, _, { payload }) => act(ctx, payload) }),
    ]),
  ),
};
const parts = engineParts();
const worldOf = (economy: typeof rules.economy) => options({
  // 36 時間の審議を 1 回の時計の入力で過ごす
  rules: { ...rules, economy, time: { ...rules.time, clock: { ...rules.time.clock, outage_gap_ms: 200 * HOUR } } },
  registry: buildRegistry({
    ...parts,
    modules: parts.modules.map((m) => (m === people ? { ...people, appliers: { ...people.appliers, 'test.gave@1': () => {} } } : m)) as typeof parts.modules,
    flows: [...parts.flows, tester],
  }),
});
const world = worldOf(rules.economy);

const SALES_TAX = (value = 500) => ({ kind: 'law', change: { topic: 'sales_tax_bp', value } });
const RELEASE_LAW = { kind: 'law', change: { topic: 'reserve_release', value: null } };
const RENT = (value: string) => ({ kind: 'law', change: { topic: 'rent_per_parcel_season', value } });
const WORKS = (amount: string, from_day = 3, until_day = 20, hourly_wage = '100') => ({
  kind: 'programme', body: { kind: 'public_works', work: 'road', hourly_wage }, from_day, until_day, amount,
});
const SELL = (kg_per_day = 7, from_day = 1, until_day = 20, min_price: string | null = null) => ({
  kind: 'programme', body: { kind: 'reserve_release', kg_per_day, min_price }, from_day, until_day, amount: '0',
});
const STOP = (n: number) => ({ kind: 'stop_programme', programme_id: law(n) });

/** 町議は 1 番から順、町長は 10 番。 */
class Hall extends Script {
  constructor(council = 5, who: PersonInput[] = []) {
    super(townBody(who as { name?: string }[]));
    this.advance(0);
    this.act('office', { office: 'mayor', person: per(MAYOR), until_day: 60 });
    for (let n = 1; n <= council; n++) this.act('office', { office: 'council', person: per(n), until_day: 60 });
  }
  act(name: keyof typeof acts, payload: object): this {
    return this.command(30, `test.${name}`, payload);
  }
  propose(n: number, body: object, urgent?: boolean): this {
    return this.command(n, 'gov.propose', { body, ...(urgent !== undefined && { urgent }) });
  }
  /** `votes` は 1 番の町議から順。`y`・`n`・`a`、`-` は入れない。 */
  vote(bill: number, votes: string): this {
    [...votes].forEach((v, i) => {
      if (v !== '-') this.command(i + 1, 'gov.vote', { bill_id: bil(bill), vote: { y: 'yes', n: 'no', a: 'abstain' }[v] });
    });
    return this;
  }
  /** ゲームの時計を 1 分だけ進め、稼働時間を `hours` 進める。 */
  wait(hours: number): this {
    return this.advance(this.now + 1, hours * HOUR);
  }
  /** 審議を終わらせ、投票して、締め切る。 */
  decide(bill: number, votes: string): this {
    return this.wait(36).vote(bill, votes).wait(30);
  }
}
/** 季節の最後の日の 20:00 の町。 */
const late = (): Hall => new Hall(5).advance(at(29, 20));

/** 走らせた列の終わり。30 日を試験ごとに走らせないよう、同じ始まりの列はここから続ける。 */
const kept: { w: typeof world; inputs: string[]; state: string; done: Run }[] = [];
const go = (s: Script, w = world): Run => {
  const inputs = s.inputs.map((i) => JSON.stringify(i));
  const from = kept
    .filter((k) => k.w === w && k.inputs.length <= inputs.length && k.inputs.every((x, i) => x === inputs[i]))
    .reduce<(typeof kept)[number] | null>((a, b) => (a && a.inputs.length >= b.inputs.length ? a : b), null);
  const start = from ? restoreRuntime(w, decodeState(from.state) as ShardState, []) : undefined;
  const r = run(s.inputs.slice(from?.inputs.length ?? 0), w, start);
  const join = <T>(a: readonly T[] | undefined, b: readonly T[]): T[] => [...(a ?? []), ...b];
  const done: Run = { rt: r.rt, txs: join(from?.done.txs, r.txs), events: join(from?.done.events, r.events), results: join(from?.done.results, r.results) };
  kept.push({ w, inputs, state: encodeState(r.rt.state), done });
  expect(brokenInvariants(r.rt)).toEqual([]);
  return done;
};
/** 出来事の中身。kernel が足す物と台帳の操作は除く。 */
const of = (r: Run, type: string): any[] =>
  r.events
    .filter((e) => e.type === `${type}@1`)
    .map(({ data }) => {
      const { alloc: _a, sched: _s, ledger: _l, ...own } = data as Record<string, unknown>;
      return own;
    });
const own = (r: Run) => r.rt.state.gov;
/** 投票と提出の結果（試験用の命令を除く）。 */
const said = (s: Script, r: Run): string[] => {
  const types = s.inputs.flatMap((i) => (i.kind === 'command' ? [i.envelope.type] : []));
  return r.results.flatMap(({ error }: any, i) => (types[i]?.startsWith('test.') ? (error ? [`TEST ${error.message}`] : []) : [error ? error.code : 'ok']));
};
const closed = (r: Run) => of(r, 'gov.bill_closed');
const outcomes = (r: Run): string[] => closed(r).map((d) => d.outcome);
/** だれも困っていない時の、救済の積立。 */
const RESERVE = reliefReserve(0, rules.economy.genesis.population, rules.economy);
const programmes = (r: Run): Programme[] => Object.values(own(r).programmes);
const acct = (r: Run, owner: string) => Object.entries(r.rt.state.ledger.accounts).find(([, a]) => a.owner === owner)?.[0] as string;
const cash = (r: Run, owner: string): bigint => r.rt.state.ledger.balances[acct(r, owner)]?.[NAT] ?? 0n;
const held = (r: Run, purpose: string): bigint[] =>
  Object.values(r.rt.state.ledger.holds).filter((h) => h.acc === acct(r, TOWN) && h.purpose === purpose).map((h) => h.amt);

describe('議案を出す', () => {
  it('町長と町議だけが出せる。緊急は町長だけ', () => {
    const s = new Hall(2).propose(1, SALES_TAX()).propose(MAYOR, RELEASE_LAW, true).propose(3, SALES_TAX()).propose(2, SALES_TAX(), true).propose(2, SALES_TAX(), false);
    const r = go(s);
    expect(said(s, r)).toEqual(['ok', 'ok', 'FORBIDDEN', 'FORBIDDEN', 'ok']);
    expect(Object.values(own(r).bills)).toMatchObject([
      { id: bil(1), proposer: per(1), status: 'debate', urgent: false, round: 1, body: SALES_TAX(), excluded: [], votes: {} },
      { id: bil(2), proposer: per(MAYOR), urgent: true, body: RELEASE_LAW },
      { id: bil(3), proposer: per(2), urgent: false },
    ]);
    expect(r.events.filter((e) => e.type === 'gov.bill_opened@1').every((e) => e.visibility === 'public')).toBe(true);
  });

  it.each<[string, object, string]>([
    ['無い種類', { kind: 'no_confidence', person: per(1) }, 'SCHEMA_INVALID'],
    ['自分で決めた除斥', { ...SALES_TAX(), excluded: [] }, 'SCHEMA_INVALID'],
    ['100% を超える税', SALES_TAX(10_001), 'SCHEMA_INVALID'],
    ['0 の最低賃金', { kind: 'law', change: { topic: 'minimum_hourly_wage', value: '0' } }, 'RULE_VIOLATION'],
    ['負の地代', RENT('-1'), 'RULE_VIOLATION'],
    ['今日からの施策', WORKS('100', 0), 'RULE_VIOLATION'],
    ['始まる前に終わる施策', WORKS('100', 5, 4), 'RULE_VIOLATION'],
    ['予算の無い公共事業', WORKS('0'), 'RULE_VIOLATION'],
    ['負の予算', WORKS('-5'), 'RULE_VIOLATION'],
    ['賃金 0', WORKS('100', 3, 9, '0'), 'RULE_VIOLATION'],
    ['予算つきの放出', { ...SELL(), amount: '1' }, 'RULE_VIOLATION'],
    ['放出の下限 0', SELL(7, 1, 9, '0'), 'RULE_VIOLATION'],
    ['買い入れの上限 0', { ...WORKS('100'), body: { kind: 'reserve_purchase', kg_per_day: 1, max_price: '0' } }, 'RULE_VIOLATION'],
    ['食料補助 0', { ...WORKS('100'), body: { kind: 'food_subsidy', min_hunger: 50, max_cash: null, per_person_day: '0' } }, 'RULE_VIOLATION'],
    ['食料補助の負の条件', { ...WORKS('100'), body: { kind: 'food_subsidy', min_hunger: 50, max_cash: '-1', per_person_day: '1' } }, 'RULE_VIOLATION'],
    ['無い施策の取りやめ', STOP(1), 'NOT_FOUND'],
  ])('断る: %s', (_, body, code) => {
    const before = go(new Hall(1));
    const s = new Hall(1).propose(1, body);
    const r = go(s);
    expect(said(s, r)).toEqual([code]);
    expect(own(r)).toEqual(own(before));
    expect(r.rt.state.ledger).toEqual(before.rt.state.ledger);
  });

  it('ちょうどの値は通る', () => {
    const ok = [
      { kind: 'law', change: { topic: 'minimum_hourly_wage', value: '1' } },
      { kind: 'law', change: { topic: 'minimum_hourly_wage', value: null } },
      RENT('0'),
      { ...WORKS('1', 1, 1), body: { kind: 'reserve_purchase', kg_per_day: 1, max_price: '1' } },
      { ...WORKS('1', 1, 1), body: { kind: 'food_subsidy', min_hunger: 0, max_cash: '0', per_person_day: '1' } },
      SELL(1, 1, 1, '1'),
      WORKS('1', 1, 1, '1'),
    ];
    const s = new Hall(5);
    ok.forEach((body, i) => s.propose((i % 5) + 1, body));
    expect(said(s, go(s))).toEqual(ok.map(() => 'ok'));
  });

  it('公共事業の賃金は、最低賃金より下げられない', () => {
    const s = new Hall(1).act('law', { topic: 'minimum_hourly_wage', value: '120' }).propose(1, WORKS('100', 3, 9, '119')).propose(1, WORKS('100', 3, 9, '120'));
    expect(said(s, go(s))).toEqual(['RULE_VIOLATION', 'ok']);
  });

  it('審議中は 1 人 2 件まで。投票に移れば次を出せる', () => {
    const s = new Hall(2).propose(1, SALES_TAX(1)).propose(1, SALES_TAX(2)).propose(1, SALES_TAX(3)).propose(2, SALES_TAX(4)).wait(36).propose(1, SALES_TAX(5));
    expect(said(s, go(s))).toEqual(['ok', 'ok', 'RULE_VIOLATION', 'ok', 'ok']);
  });

  it('否決から 10 ゲーム日は、値を変えても同じ物を出せない', () => {
    const s = new Hall(5).propose(1, SALES_TAX()).decide(1, 'nnn').propose(1, SALES_TAX(1)).propose(1, { kind: 'law', change: { topic: 'income_tax_bp', value: 1 } });
    // ほかの議案が前の日に終わっても、休みは縮まない
    s.advance(at(9, 1)).propose(3, RELEASE_LAW).decide(6, 'nnn');
    s.advance(at(9, 23)).propose(2, SALES_TAX(1)).advance(at(10, 0)).propose(2, SALES_TAX(1));
    const r = go(s);
    expect(said(s, r).slice(4)).toEqual(['RULE_VIOLATION', 'ok', 'ok', 'ok', 'ok', 'ok', 'RULE_VIOLATION', 'ok']);
    expect(closed(r).filter((d) => d.bill_id === bil(1))).toMatchObject([{ outcome: 'rejected', barred: { subject: 'law:sales_tax_bp', until_day: 10 } }]);
  });

  it('施策は種類ごと、取りやめは施策ごとに休む。過ぎた物は残らない', () => {
    const s = new Hall(5).act('start', { amount: 100, from_day: 1, until_day: 25 }).act('start', { amount: 100, from_day: 1, until_day: 25 });
    s.propose(1, STOP(1)).propose(1, WORKS('5')).wait(36).vote(1, 'nnn').vote(2, 'nnn').wait(30);
    s.propose(1, STOP(1)).propose(1, WORKS('6')).propose(1, STOP(2)).propose(1, SELL());
    const r = go(s);
    expect(said(s, r).slice(-4)).toEqual(['RULE_VIOLATION', 'RULE_VIOLATION', 'ok', 'ok']);
    expect(own(r).barred).toEqual({ [`stop:${law(1)}`]: 10, 'programme:public_works': 10 });
    s.advance(at(11, 0)).wait(36).vote(3, 'nnn').wait(30);
    // 4 番は票が足りず、もう一度開いている
    expect(own(go(s)).barred).toEqual({ [`stop:${law(2)}`]: 21 });
  });
});

describe('投票', () => {
  const opens = (urgent: boolean, minutes: number): string | undefined => {
    const s = new Hall(3).propose(MAYOR, SALES_TAX(), urgent).advance(1, minutes * 60_000);
    return own(go(s)).bills[bil(1)]?.status;
  };
  it('審議は 36 時間、緊急は 24 時間', () => {
    expect([opens(false, 36 * 60 - 1), opens(false, 36 * 60), opens(true, 24 * 60 - 1), opens(true, 24 * 60)]).toEqual(['debate', 'voting', 'debate', 'voting']);
  });

  it('窓は 30 時間で、止まっていた時間は数えない', () => {
    const s = new Hall(5).propose(1, SALES_TAX()).wait(36).vote(1, 'yyy').advance(2, 30 * HOUR - 1).clock('paused').clock('resumed', 100 * HOUR);
    expect(own(go(s)).bills[bil(1)]?.status).toBe('voting');
    expect(outcomes(go(s.advance(3, 1)))).toEqual(['passed']);
  });

  it('投票するのは町議だけで、開いている間だけ', () => {
    const v = { bill_id: bil(1), vote: 'yes' };
    const s = new Hall(3).propose(1, SALES_TAX()).command(1, 'gov.vote', v).wait(36);
    s.command(MAYOR, 'gov.vote', v).command(8, 'gov.vote', v).command(1, 'gov.vote', { ...v, bill_id: bil(2) }).command(1, 'gov.vote', { ...v, vote: 'maybe' }).command(1, 'gov.vote', v);
    s.vote(1, '-yy').wait(30).command(1, 'gov.vote', v).command(1, 'gov.vote', { ...v, bill_id: bil(2) });
    expect(said(s, go(s))).toEqual(['ok', 'INVALID_STATE', 'FORBIDDEN', 'FORBIDDEN', 'NOT_FOUND', 'SCHEMA_INVALID', 'ok', 'ok', 'ok', 'DEADLINE_PASSED', 'NOT_FOUND']);
  });

  it('断った投票は何も変えない', () => {
    const base = () => new Hall(3).propose(1, SALES_TAX()).wait(36);
    const a = go(base());
    const b = go(base().command(8, 'gov.vote', { bill_id: bil(1), vote: 'yes' }));
    expect(own(b)).toEqual(own(a));
  });

  it('除斥された町議は投票できず、定足数の分母から外れる', () => {
    const body = { kind: 'law', change: { topic: 'reserve_release', value: null } };
    const s = new Hall(5).act('excluded', { who: [1], body }).wait(1).vote(1, 'yyy').wait(30);
    const r = go(s);
    expect(said(s, r)).toEqual(['FORBIDDEN', 'ok', 'ok']);
    // 5 − 1 = 4 の半分は 2
    expect(closed(r)).toMatchObject([{ outcome: 'passed', yes: 2, votes: { [per(2)]: 'yes', [per(3)]: 'yes' } }]);
  });

  it('締め切るまで、票は入れた本人にしか見えない', () => {
    const s = new Hall(5).propose(1, SALES_TAX()).wait(36).vote(1, 'yna');
    const r = go(s);
    const cast = r.events.filter((e) => e.type === 'gov.vote_cast@1');
    expect(cast.map((e) => [e.visibility, (e.data as any).vote])).toEqual([[`self:${per(1)}`, 'yes'], [`self:${per(2)}`, 'no'], [`self:${per(3)}`, 'abstain']]);
    // 席での動きも、だれが入れたかを教えてしまうので、公開しない
    const seen = r.events.filter((e) => e.type === 'gov.office_seen@1');
    expect(seen.every((e) => e.visibility === `self:${(e.data as any).person}`)).toBe(true);
    const elsewhere = (e: Run['events'][number]) => !e.visibility.startsWith('self:') && /vote_cast|:"(yes|no|abstain)"/.test(JSON.stringify([e.type, e.data]));
    expect(r.events.filter(elsewhere)).toEqual([]);
    const after = go(s.wait(30));
    expect(after.events.filter(elsewhere).map((e) => [e.type, e.visibility])).toEqual([['gov.bill_closed@1', 'public']]);
    expect(closed(after)).toMatchObject([{ bill_id: bil(1), proposer: per(1), body: SALES_TAX(), round: 1, votes: { [per(1)]: 'yes', [per(2)]: 'no', [per(3)]: 'abstain' } }]);
    expect(own(after).bills).toEqual({});
  });

  it('席での動きは稼働時間で残る', () => {
    const r = go(new Hall(2).propose(1, SALES_TAX()).wait(36).vote(1, '-y'));
    expect(own(r).offices.council.map((t) => [t.person, t.seen_ms])).toEqual([[per(1), 0], [per(2), 36 * HOUR]]);
    expect(own(go(new Hall(1).wait(5).propose(MAYOR, SALES_TAX()))).offices.mayor?.seen_ms).toBe(5 * HOUR);
  });

  it('同じ時刻の 2 つ目の動きは記録しない', () => {
    expect(of(go(new Hall(1).wait(5).propose(1, SALES_TAX()).propose(1, RELEASE_LAW)), 'gov.office_seen')).toEqual([{ person: per(1), seen_ms: 5 * HOUR }]);
  });

  it('同じ人が町議に就き直すと、議席は 1 つのまま任期が替わる。並びは ID の順', () => {
    const seat = (n: number, until_day: number) => ({ office: 'council', person: per(n), until_day });
    const r = go(new Hall(0).act('office', seat(1, 60)).act('office', seat(2, 60)).act('office', seat(1, 90)));
    expect(own(r).offices.council.map((t) => [t.person, t.until_day])).toEqual([[per(1), 90], [per(2), 60]]);
  });

  it('入れ直しは断り、最初の票が残る', () => {
    const s = new Hall(5).propose(1, SALES_TAX()).wait(36).vote(1, 'nyy').vote(1, 'y').vote(1, 'n').wait(30);
    const r = go(s);
    expect(said(s, r)).toEqual(['ok', 'ok', 'ok', 'ok', 'INVALID_STATE', 'INVALID_STATE']);
    expect(closed(r)).toMatchObject([{ outcome: 'rejected', yes: 2, no: 1 }]);
  });

  it('お金の議案は定数 5 の過半数、ほかは賛成 2 で通る', () => {
    const result = (body: object, votes: string, prepare = (s: Hall) => s) => outcomes(go(prepare(new Hall(5)).propose(1, body).decide(1, votes)))[0];
    const funded = (s: Hall) => s.act('start', { amount: 100, from_day: 1, until_day: 25 });
    const free = (s: Hall) => s.act('start', { amount: 0, kg: 3, from_day: 1, until_day: 25 });
    const min = { kind: 'law', change: { topic: 'minimum_hourly_wage', value: '50' } };
    const income = { kind: 'law', change: { topic: 'income_tax_bp', value: 5 } };
    for (const body of [SALES_TAX(), income, RENT('5'), min, WORKS('100')]) expect([body, result(body, 'yya'), result(body, 'yyy')]).toEqual([body, 'rejected', 'passed']);
    for (const body of [RELEASE_LAW, SELL()]) expect([body, result(body, 'yaa'), result(body, 'yya')]).toEqual([body, 'rejected', 'passed']);
    expect([result(STOP(1), 'yya', funded), result(STOP(1), 'yyy', funded), result(STOP(1), 'yya', free)]).toEqual(['rejected', 'passed', 'passed']);
  });

  it('空いた席も定数に数える', () => {
    const three = (votes: string) => outcomes(go(new Hall(3).propose(1, SALES_TAX()).decide(1, votes)));
    expect([three('yya'), three('yyy')]).toEqual([['rejected'], ['passed']]);
  });

  it('票が足りなければ 1 回だけ開き直す。前の票は公開して捨てる', () => {
    const s = new Hall(5).propose(1, RELEASE_LAW).decide(1, 'yy');
    const once = go(s);
    expect(own(once).bills[bil(1)]).toMatchObject({ status: 'voting', round: 2 });
    expect(own(once).bills[bil(1)]?.votes).toEqual({});
    expect(of(once, 'gov.vote_opened')).toMatchObject([{ round: 1, votes: {} }, { round: 2, votes: { [per(1)]: 'yes', [per(2)]: 'yes' } }]);
    s.vote(1, 'yy').wait(29.99);
    expect(closed(go(s))).toEqual([]);
    // 2 回目は定足数を問わない
    expect(closed(go(s.wait(0.01)))).toMatchObject([{ outcome: 'passed', round: 2, yes: 2 }]);
    expect(outcomes(go(new Hall(5).propose(1, RELEASE_LAW).wait(36).wait(30).wait(30)))).toEqual(['rejected']);
  });

  it('投票は行動の数に入れない。断った投票は 1 と数える', () => {
    const s = new Hall(5).propose(2, SALES_TAX()).propose(2, RELEASE_LAW).wait(36);
    const used = () => go(s).rt.state.quota[per(1)]?.action ?? 0;
    const before = used();
    s.vote(1, 'y').vote(2, 'n');
    expect(used()).toBe(before);
    s.vote(1, 'y');
    expect(used()).toBe(before + 1);
  });

  it('その日の行動を使い切っても、1 つの窓に 1 回は投票できる', () => {
    const s = new Hall(5).propose(2, SALES_TAX()).propose(2, RELEASE_LAW).wait(36);
    for (let i = 0; i < rules.time.quotas.actions_per_day; i++) s.command(1, 'gov.vote', { bill_id: bil(9), vote: 'yes' });
    s.vote(1, 'y').vote(1, 'n').vote(2, 'y').wait(30).vote(1, 'n');
    const r = go(s);
    expect(said(s, r).slice(-4)).toEqual(['ok', 'INVALID_STATE', 'ok', 'ok']);
    expect(own(r).bills[bil(1)]).toMatchObject({ round: 2, votes: { [per(1)]: 'no' } });
  });

  it('関わる事業体を持つか経営する人だけ、利害を記録する', () => {
    const touched = (body: object, prepare = (s: Hall) => s) => closed(go(prepare(new Hall(3)).propose(1, body).decide(1, 'yya')))[0].interests;
    const all = (...orgs: string[]) => ({ [per(1)]: orgs, [per(2)]: orgs, [per(3)]: orgs });
    expect(touched(SALES_TAX())).toEqual(all(FARM, BAKERY, QUARRY));
    expect(touched(RELEASE_LAW)).toEqual(all(BAKERY));
    expect(touched(SELL())).toEqual(all(BAKERY));
    expect(touched(WORKS('5'))).toEqual({});
    expect(touched({ ...WORKS('5'), body: { kind: 'reserve_purchase', kg_per_day: 1, max_price: '1' } })).toEqual(all(FARM));
    expect(touched({ ...WORKS('5'), body: { kind: 'food_subsidy', min_hunger: 5, max_cash: null, per_person_day: '1' } })).toEqual(all(BAKERY));
    // 取りやめは、始めた時と同じに見る
    expect(touched(STOP(1), (s) => s.act('start', { amount: 0, kg: 3, from_day: 1, until_day: 25 }))).toEqual(all(BAKERY));
  });

  it('経営者は出資していなくても利害がある。どちらでもない人には無い', () => {
    const s = new Hall(4).propose(1, RELEASE_LAW).wait(36).vote(1, 'yyyy');
    const state = decodeState(encodeState(go(s).rt.state)) as any;
    const bakery = state.orgs.orgs[BAKERY];
    for (const n of [3, 4]) {
      bakery.shares[per(5)] += bakery.shares[per(n)];
      delete bakery.shares[per(n)];
    }
    bakery.manager = per(4);
    const r = run(s.wait(30).inputs.slice(-1), world, restoreRuntime(world, state as ShardState, []));
    expect(closed(r)[0].interests).toEqual({ [per(1)]: [BAKERY], [per(2)]: [BAKERY], [per(4)]: [BAKERY] });
  });
});

describe('可否同数と議長', () => {
  const tie = (body: object = RELEASE_LAW, votes = '-yn') => new Hall(5).act('office', { office: 'speaker', person: per(1) }).propose(2, body).decide(1, `${votes}a`);
  const chair = (s: Hall, vote: string) => s.command(1, 'gov.vote', { bill_id: bil(1), vote });

  it('議長は同数の時だけ、賛否のどちらかを決める', () => {
    const s = new Hall(5).act('office', { office: 'speaker', person: per(1) }).propose(2, RELEASE_LAW);
    chair(s, 'yes').wait(36);
    chair(s, 'yes').vote(1, '-yna').wait(30).command(2, 'gov.vote', { bill_id: bil(1), vote: 'yes' });
    const waiting = go(s);
    expect(own(waiting).bills[bil(1)]?.status).toBe('tie');
    expect(waiting.events.find((e) => e.type === 'gov.vote_tied@1')).toMatchObject({
      visibility: 'public', data: { yes: 1, no: 1, abstain: 1, votes: { [per(2)]: 'yes', [per(3)]: 'no', [per(4)]: 'abstain' } },
    });
    chair(chair(s, 'abstain'), 'yes');
    const r = go(s);
    expect(said(s, r)).toEqual(['ok', 'INVALID_STATE', 'FORBIDDEN', 'ok', 'ok', 'ok', 'DEADLINE_PASSED', 'RULE_VIOLATION', 'ok']);
    expect(closed(r)).toMatchObject([{ outcome: 'passed', yes: 2, no: 1, speaker: { person: per(1), vote: 'yes' }, interests: { [per(1)]: [BAKERY] } }]);
    expect(own(r).bills).toEqual({});
    // 期限の予定も消えている
    expect(outcomes(go(s.wait(24)))).toEqual(['passed']);
  });

  it('反対なら否決。24 時間決めなくても否決', () => {
    expect(closed(go(chair(tie(), 'no')))).toMatchObject([{ outcome: 'rejected', speaker: { vote: 'no' }, barred: { subject: 'law:reserve_release' } }]);
    expect(closed(go(tie().wait(23.99)))).toEqual([]);
    expect(closed(go(tie().wait(24)))).toMatchObject([{ outcome: 'rejected', speaker: null }]);
  });

  it('議長が賛成しても足りない同数は、待たずに否決', () => {
    expect(outcomes(go(tie(SALES_TAX())))).toEqual(['rejected']);
  });
});

describe('法の施行', () => {
  it('成立の次の 00:00 に変わる。後から効いた物が残る', () => {
    const s = new Hall(5).propose(1, SALES_TAX(300)).decide(1, 'yyy');
    const voted = go(s);
    expect(own(voted).values?.sales_tax_bp).toBe(0);
    expect(own(voted).coming).toEqual({ [law(1)]: { id: law(1), change: SALES_TAX(300).change, effective_day: 1 } });
    expect(of(voted, 'gov.law_enacted')).toMatchObject([{ bill_id: bil(1), law: { id: law(1) } }]);
    s.advance(at(0, 23, 59));
    expect(own(go(s)).values?.sales_tax_bp).toBe(0);
    const r = go(s.advance(at(1, 0)));
    expect(own(r)).toMatchObject({ values: { sales_tax_bp: 300, income_tax_bp: 2000 }, in_force: { sales_tax_bp: { id: law(1), since_day: 1 } } });
    expect(own(r).coming).toEqual({});
    s.propose(1, SALES_TAX(400)).propose(2, SALES_TAX(500)).wait(36).vote(5, 'yyy').vote(6, 'yyy').wait(30).advance(at(2, 0));
    expect(own(go(s))).toMatchObject({ values: { sales_tax_bp: 500 }, in_force: { sales_tax_bp: { id: law(3), since_day: 2 } }, coming: {} });
  });

  it('お金の値も、放出の条件も、書いたとおりに入る', () => {
    const value = { relief_count_at_least: 1, bread_ref_at_least_bp: 9000, wheat_kg_per_day: 12 };
    const s = new Hall(5).propose(1, { kind: 'law', change: { topic: 'minimum_hourly_wage', value: '80' } }).propose(1, { kind: 'law', change: { topic: 'reserve_release', value } });
    s.wait(36).vote(1, 'yyy').vote(2, 'yyy').wait(30).advance(at(1, 0));
    expect(own(go(s)).values).toMatchObject({ minimum_hourly_wage: 80n, reserve_release: value });
  });

  it('地代は、次の季節の最初の日から', () => {
    const s = new Hall(5).propose(1, RENT('100')).decide(1, 'yyy');
    expect(own(go(s)).coming[law(1)]?.effective_day).toBe(30);
    const soon = own(go(s.advance(at(1, 0))));
    expect([soon.values?.rent_per_parcel_season, Object.keys(soon.coming)]).toEqual([0n, [law(1)]]);
    // 季節の最初の日に決まっても、その季節には間に合わない
    go(late());
    const next = late().advance(at(30, 1)).propose(1, RENT('100')).decide(1, 'yyy');
    expect(own(go(next)).coming[law(1)]?.effective_day).toBe(60);
  });
});

describe('地代', () => {
  it('季節の最初の日に、借りている区画の数だけ払う', () => {
    go(late());
    const s = late().propose(1, RENT('100')).decide(1, 'yyy').advance(at(29, 23));
    const before = go(s);
    expect(of(before, 'gov.rent_paid')).toEqual([]);
    const r = go(s.advance(at(30, 0)));
    const n = rules.economy.parcels.leased_to_farm;
    expect(of(r, 'gov.rent_paid')).toEqual([{ holder: FARM, parcels: n, due: `${n * 100}`, paid: `${n * 100}` }]);
    expect(r.events.find((e) => e.type === 'gov.rent_paid@1')?.visibility).toBe(`org:${FARM}`);
    expect(cash(r, FARM)).toBe(cash(before, FARM) - BigInt(n * 100));
    expect(of(go(s.advance(at(31, 0))), 'gov.rent_paid')).toHaveLength(1);
  });

  it('足りなければ有るだけ払い、借りにはしない', () => {
    const start = go(new Hall(0));
    const r = go(new Hall(0).act('rent', { n: 1, due: 5000 }).act('rent', { n: 1, due: 5000 }));
    expect(of(r, 'gov.rent_paid')).toMatchObject([{ due: '5000', paid: '2000' }, { due: '5000', paid: '0' }]);
    expect([cash(r, per(1)), cash(r, TOWN) - cash(start, TOWN)]).toEqual([0n, 2000n]);
    // 買い注文で押さえた分には触れない
    const ordered = new Hall(0).act('order', { market: 'wheat', side: 'buy', owner: per(1), limit: 100, qty: 5 }).act('rent', { n: 1, due: 5000 });
    expect(of(go(ordered), 'gov.rent_paid')).toMatchObject([{ paid: '1500' }]);
  });

  it('町が自分で使う区画と、空いた区画からは取らない。地代 0 なら何も起きない', () => {
    go(late());
    expect(of(go(late().advance(at(30, 0))), 'gov.rent_paid')).toEqual([]);
    const r = go(late().act('law', { topic: 'rent_per_parcel_season', value: '7' }).act('lease', { to: TOWN }).act('lease', { to: per(4) }).advance(at(30, 0)));
    expect(Object.values(r.rt.state.land.parcels).filter((p) => p.holder === TOWN)).toHaveLength(1);
    expect(of(r, 'gov.rent_paid').map((d) => [d.holder, d.due])).toEqual([[FARM, '70'], [per(4), '7']]);
  });
});

describe('施策と予算', () => {
  /** 救済の積立と新規参加の基金を除いた、使える額。 */
  const spare = (() => {
    const s = go(new Hall(0));
    return cash(s, TOWN) - held(s, 'newcomer_fund').reduce((a, b) => a + b, 0n) - RESERVE;
  })();

  it('通ると、同じ取引で予算を予約する', () => {
    const s = new Hall(5).act('move', { to: TOWN, amt: 50_000 }).propose(1, WORKS('40000')).decide(1, 'yyy');
    const r = go(s);
    const [p] = programmes(r);
    expect(p).toEqual({ id: law(1), body: { kind: 'public_works', work: 'road', hourly_wage: 100n }, by: 'council', bill_id: bil(1), from_day: 3, until_day: 20, hold: p?.hold });
    expect(r.rt.state.ledger.holds[p?.hold as string]).toMatchObject({ acc: acct(r, TOWN), amt: 40_000n, purpose: 'public_works', ref: law(1) });
    const tx = r.txs.find((t) => t.events.some((e) => e.type === 'gov.bill_closed@1'));
    expect(tx?.events.map((e) => e.type)).toContain('gov.programme_started@1');
    // 終わりの日の次の 00:00 に、残りが戻る
    expect(programmes(go(s.advance(at(20, 23, 59))))).toHaveLength(1);
    const end = go(s.advance(at(21, 0)));
    expect([programmes(end), held(end, 'public_works'), of(end, 'gov.programme_ended')]).toEqual([[], [], [{ programme_id: law(1), reason: 'over', left: '40000' }]]);
  });

  it('予算をちょうど使い切っても、終わりの日まで続いて終わる', () => {
    const s = new Hall(5).act('start', { amount: 400, from_day: 0, until_day: 3 });
    s.command(MAYOR, 'job.offer', { employer: TOWN, programme_id: law(1), start_day: 1, start_minute: 540, slots: 16, days: 1, openings: 1 });
    s.command(8, 'job.apply', { applications: [{ job_id: 'job_10001' }] }).advance(at(2, 0));
    const r = go(s);
    expect(said(s, r)).toEqual(['ok', 'ok']);
    expect(of(r, 'wage.paid')).toMatchObject([{ gross: '400' }]);
    expect([programmes(r).length, held(r, 'public_works')]).toEqual([1, []]);
    const end = go(s.advance(at(4, 0)));
    expect([programmes(end), of(end, 'gov.programme_ended')]).toEqual([[], [{ programme_id: law(1), reason: 'over', left: '0' }]]);
  });

  it('救済の積立には触れない。1 だけ足りなくても不成立で、否決には数えない', () => {
    const result = (amount: bigint) => {
      const s = new Hall(5).act('move', { to: TOWN, amt: 50_000 }).propose(1, WORKS(`${amount}`)).decide(1, 'yyy');
      return go(s);
    };
    const most = spare + 50_000n;
    expect(outcomes(result(most))).toEqual(['passed']);
    const short = result(most + 1n);
    expect(closed(short)).toMatchObject([{ outcome: 'no_funds', yes: 3, barred: null }]);
    expect([programmes(short), held(short, 'public_works'), own(short).barred]).toEqual([[], [], {}]);
  });

  it('議会の公共事業どうしは、期間が重なっても並ぶ', () => {
    const r = go(new Hall(5).act('start', { amount: 10, from_day: 1, until_day: 25 }).propose(1, WORKS('5')).decide(1, 'yyy'));
    expect(programmes(r).map((p) => p.id)).toEqual([law(1), law(2)]);
  });

  it('遅れて決まれば明日から、終わりを過ぎていれば何もしない', () => {
    const late = (until: number) => new Hall(5).act('move', { to: TOWN, amt: 50_000 }).propose(1, WORKS('100', 1, until)).wait(36).vote(1, 'yyy').advance(at(4, 0), 30 * HOUR);
    expect(programmes(go(late(5)))).toMatchObject([{ from_day: 5, until_day: 5 }]);
    const r = go(late(4));
    expect([programmes(r), closed(r)]).toMatchObject([[], [{ outcome: 'lapsed', barred: null }]]);
  });

  it('取りやめは、通った時に終わる。先に終わっていれば何もしない', () => {
    const start = { amount: 5000, from_day: 1, until_day: 25 };
    const s = new Hall(5).act('move', { to: TOWN, amt: 50_000 }).act('start', start).act('start', start).propose(1, STOP(1)).propose(1, STOP(2)).wait(36).vote(1, 'yyy').vote(2, 'yyy').act('end', { id: law(2) }).wait(30);
    const r = go(s);
    expect(outcomes(r)).toEqual(['passed', 'lapsed']);
    expect(of(r, 'gov.programme_ended')).toEqual([{ programme_id: law(2), reason: 'over', left: '5000' }, { programme_id: law(1), reason: 'stopped', left: '5000' }]);
    expect([programmes(r), held(r, 'public_works')]).toEqual([[], []]);
  });
});

describe('既定の公共事業', () => {
  const free = (r: Run): bigint =>
    cash(r, TOWN) - Object.values(r.rt.state.ledger.holds).filter((h) => h.acc === acct(r, TOWN) && h.asset === NAT).reduce((a, h) => a + h.left, 0n);
  const FLOOR = rules.economy.public_works.town_cash_floor;
  /** 季節の最後の日。町の使える現金は、残す額より `extra` だけ多い。 */
  const rich = (extra = 60_001n) => {
    const more = FLOOR + extra - free(go(late()));
    if (more === 0n) return late();
    return late().act('move', { ...(more > 0n ? { to: TOWN } : { from: TOWN }), amt: `${more > 0n ? more : -more}` });
  };
  const spreads = (r: Run) => of(r, 'gov.programme_started').map((d) => [d.programme.by, d.programme.from_day, d.programme.until_day, d.amount]);

  it('季節の最後の 22:00 に、次の季節の分を予約する。残す額より多い分だけ', () => {
    const s = rich().advance(at(29, 21, 59));
    const before = go(s);
    expect(of(before, 'gov.programme_started')).toEqual([]);
    const extra = free(before) - FLOOR;
    const r = go(s.advance(at(29, 22)));
    expect(spreads(r)).toEqual([['default', 30, 59, `${extra}`]]);
    expect(programmes(r)).toMatchObject([{ body: { kind: 'public_works', work: 'land_care', hourly_wage: 100n }, bill_id: null }]);
    expect(held(r, 'public_works')).toEqual([extra]);
    // 次の季節の終わりに閉じ、また 1 つ始まる
    const next = go(s.advance(at(59, 22)));
    expect(of(next, 'gov.programme_ended')).toMatchObject([{ programme_id: law(1), reason: 'over' }]);
    expect(spreads(next)).toHaveLength(2);
  });

  it('余りが無ければ始めない', () => {
    const until = (extra: bigint) => rich(extra).advance(at(29, 21, 59));
    // 20:00 からの出入りの分を合わせる
    const moved = free(go(until(0n))) - FLOOR;
    const amounts = (extra: bigint) => spreads(go(until(extra - moved).advance(at(29, 22)))).map((x) => x[3]);
    expect([amounts(0n), amounts(1n)]).toEqual([[], ['1']]);
  });

  it('救済の積立の方が大きければ、そちらを残す', () => {
    const low = worldOf({ ...rules.economy, public_works: { ...rules.economy.public_works, town_cash_floor: 1n } });
    const s = rich().advance(at(29, 21, 59));
    const before = go(s, low);
    const count = before.rt.state.relief.recent.slice(-rules.economy.relief.reserve_window_days).reduce((a, b) => a + b, 0);
    const reserve = reliefReserve(count, Object.keys(before.rt.state.people.persons).length, rules.economy);
    expect(spreads(go(s.advance(at(29, 22)), low)).map((x) => x[3])).toEqual([`${free(before) - reserve}`]);
  });

  it('町が建てている物があれば、その建設の仕事にする', () => {
    const work = (owner: string) => {
      const s = rich().act('move', { to: owner, asset: 'material', amt: `${qtyToAmt(rules.economy.production.granary.material)}` }).act('build', { owner });
      return programmes(go(s.advance(at(29, 22)))).map((p) => (p.body as { work: string }).work);
    };
    expect([work(TOWN), work(FARM)]).toEqual([['construct'], ['land_care']]);
  });

  it('賃金は、最低賃金が高ければそちら', () => {
    const r = go(rich().act('law', { topic: 'minimum_hourly_wage', value: '130' }).advance(at(29, 22)));
    expect(programmes(r)).toMatchObject([{ body: { hourly_wage: 130n } }]);
  });

  it('次の季節に掛かる公共事業が議決されていれば始めない。掛からなければ始める', () => {
    const with_ = (from_day: number, until_day: number, more: object = {}) =>
      of(go(rich().act('start', { amount: 10, from_day, until_day, ...more }).advance(at(29, 22))), 'gov.programme_started').length;
    expect([with_(1, 29), with_(1, 30), with_(59, 70), with_(60, 70), with_(1, 40, { amount: 0, kg: 1 })]).toEqual([2, 1, 1, 2, 2]);
  });

  it('季節の終わりの 22:00 に閉じるのは、その日までの公共事業だけ', () => {
    const s = rich().act('start', { amount: 10, from_day: 1, until_day: 29 }).act('start', { amount: 20, from_day: 1, until_day: 30 }).act('start', { amount: 0, kg: 1, from_day: 1, until_day: 29 });
    expect(of(go(s.advance(at(29, 21, 59))), 'gov.programme_ended')).toEqual([]);
    expect(of(go(s.advance(at(29, 22))), 'gov.programme_ended')).toEqual([{ programme_id: law(1), reason: 'over', left: '10' }]);
  });

  it('議会の公共事業が後から通ると、期間の重なる既定の物と入れ替わる', () => {
    const later = (body: object) => rich().advance(at(29, 22)).propose(1, body).decide(1, 'yyy');
    const plain = go(later(WORKS('1', 60, 61)));
    expect(programmes(plain).map((p) => p.by)).toEqual(['default', 'council']);
    const all = held(plain, 'public_works')[0] as bigint;
    // 既定の物が押さえていた分も使える
    const spare = free(plain) + 1n - RESERVE;
    const r = go(later(WORKS(`${spare + all}`, 40, 50)));
    expect([outcomes(r), programmes(r).map((p) => p.by), held(r, 'public_works')]).toEqual([['passed'], ['council'], [spare + all]]);
    expect(of(r, 'gov.programme_ended')).toMatchObject([{ programme_id: law(1), reason: 'replaced' }]);
    // それでも足りなければ、既定の物は残る
    const short = go(later(WORKS(`${spare + all + 1n}`, 40, 50)));
    expect([outcomes(short), programmes(short).map((p) => p.by)]).toEqual([['no_funds'], ['default']]);
    // ほかの種類の施策は入れ替えない
    expect(programmes(go(later(SELL(1, 40, 50)))).map((p) => p.by)).toEqual(['default', 'council']);
  });
});

describe('議会の追加の放出', () => {
  /** 5 日目までの、日ごとの放出の量。 */
  const released = (...bodies: object[]) => {
    const s = new Hall(0);
    for (const b of bodies) s.act('start', { amount: 0, ...b });
    const sets = of(go(s.advance(at(5, 1))), 'market.release_set');
    return sets.map((d) => [d.day, d.left_kg]);
  };
  const kgOn = (list: number[][], day: number) => list.find(([d]) => d === day)?.[1] ?? 0;
  const base = released();

  it('期間の間だけ、量を足す', () => {
    const more = released({ kg: 7, from_day: 2, until_day: 3 }, { kg: 2, from_day: 3, until_day: 3 });
    expect([1, 2, 3, 4].map((d) => kgOn(more, d) - kgOn(base, d))).toEqual([0, 7, 9, 0]);
  });

  it('参考価格が下限より低い日は出さない。ほかの施策は数えない', () => {
    const price = Number(rules.economy.prices.base.wheat);
    const sold = (more: object) => kgOn(released({ from_day: 2, until_day: 2, ...more }), 2) - kgOn(base, 2);
    expect([price - 1, price, price + 1].map((min) => sold({ kg: 7, min }))).toEqual([7, 7, 0]);
    expect(sold({ amount: 10 })).toBe(0);
  });
});

describe('売上税', () => {
  const wheat = (n: number, qty: number) => ({ to: per(n), asset: 'wheat', amt: `${qtyToAmt(qty)}` });
  const trade = (bp: number, more = (s: Hall) => s) => {
    const s = new Hall(0).act('move', wheat(1, 40)).act('move', wheat(2, 40));
    if (bp) s.act('law', { topic: 'sales_tax_bp', value: bp });
    s.act('order', { market: 'wheat', side: 'sell', owner: per(1), limit: 100, qty: 5 });
    s.act('order', { market: 'wheat', side: 'sell', owner: per(1), limit: 100, qty: 2 });
    s.act('order', { market: 'wheat', side: 'sell', owner: per(2), limit: 100, qty: 3 });
    s.act('order', { market: 'wheat', side: 'buy', owner: per(3), limit: 180, qty: 10 });
    return go(more(s).advance(at(0, 1)));
  };
  const own_ = (r: Run, owner: string) => r.events.filter((e) => e.type === 'market.filled@1' && e.visibility === `self:${owner}`).map((e) => e.data as any);

  it('売り手が 1 回の板寄せで受け取る額から取り、端数は納税者に残す', () => {
    const free = trade(0);
    const r = trade(333);
    const [sale] = of(r, 'market.settled');
    const price = BigInt(sale.price);
    const tax = (qty: bigint) => (price * qty * 333n) / 10_000n;
    expect(sale.tax).toEqual({ [per(1)]: `${tax(7n)}`, [per(2)]: `${tax(3n)}` });
    // 注文ごとに切り捨てた時とは違う額
    expect(tax(7n)).not.toBe(tax(5n) + tax(2n));
    expect(cash(free, per(1)) - cash(r, per(1))).toBe(tax(7n));
    expect(cash(free, per(2)) - cash(r, per(2))).toBe(tax(3n));
    expect(cash(r, TOWN) - cash(free, TOWN)).toBe(tax(7n) + tax(3n));
    // 買い手の払う額は変わらない
    expect(cash(r, per(3))).toBe(cash(free, per(3)));
    expect([own_(r, per(1))[0].tax, own_(r, per(3))[0].tax]).toEqual([`${tax(7n)}`, undefined]);
  });

  it('税率 0 と、切り捨てて 0 の時は、出来事の形も変わらない', () => {
    expect(of(trade(0), 'market.settled').every((d) => !('tax' in d))).toBe(true);
    const tiny = trade(1);
    expect(of(tiny, 'market.settled').every((d) => !('tax' in d))).toBe(true);
    expect(own_(tiny, per(1)).every((d) => !('tax' in d))).toBe(true);
  });

  it('外から来る行商人からは取らない', () => {
    const s = new Hall(0).act('law', { topic: 'sales_tax_bp', value: 5000 }).advance(at(0, 7));
    s.act('order', { market: 'wheat', side: 'buy', owner: per(3), limit: 225, qty: 1 }).advance(at(0, 13));
    const r = go(s);
    const merchant = r.rt.state.market.merchant?.id;
    const sold = of(r, 'market.settled').filter((d) => d.fills.some((f: any) => f.owner === merchant && f.side === 'sell'));
    expect(sold.length).toBeGreaterThan(0);
    expect(sold.every((d) => !('tax' in d))).toBe(true);
  });

  it('町が売る小麦からは取らない', () => {
    const s = new Hall(0).act('law', { topic: 'sales_tax_bp', value: 5000 }).act('release', { day: 0, kg: 5 });
    s.act('order', { market: 'wheat', side: 'buy', owner: BAKERY, limit: 225, qty: 5 }).advance(at(0, 1));
    const before = go(new Hall(0));
    const r = go(s);
    const sold = of(r, 'market.settled').filter((d) => d.market === 'wheat_release');
    expect(sold).toHaveLength(1);
    expect(sold[0]).not.toHaveProperty('tax');
    expect(cash(r, TOWN) - cash(before, TOWN)).toBe(BigInt(sold[0].price) * 5n);
  });
});

describe('壊れた状態を見つける', () => {
  const broken = (edit: (gov: any, state: any) => void, about = 'gov:'): string[] => {
    const s = new Hall(3).act('start', { amount: 10, from_day: 1, until_day: 9 }).act('office', { office: 'speaker', person: per(1) }).propose(1, SALES_TAX()).propose(1, SALES_TAX(3), false).wait(36).propose(2, RELEASE_LAW).vote(1, '-y');
    const { rt } = go(s);
    const state = decodeState(encodeState(rt.state)) as any;
    edit(state.gov, state);
    return brokenInvariants({ ...rt, state } as typeof rt).filter((x) => x.startsWith(about));
  };
  it.each<[string, (gov: any, state: any) => void, string]>([
    ['2 つの議席', (g) => g.offices.council.push(g.offices.council[0]), 'gov: somebody has two seats in the council'],
    ['兼職', (g) => (g.offices.mayor.person = per(3)), `gov: ${per(3)} is mayor and in the council`],
    ['町議でない議長', (g) => (g.offices.speaker = per(9)), `gov: the speaker ${per(9)} is not in the council`],
    ['町議でない人の票', (g) => (g.bills[bil(1)].votes[per(9)] = 'yes'), `gov: ${per(9)} has no vote on ${bil(1)}`],
    ['除斥された人の票', (g) => (g.bills[bil(1)].excluded = [per(2)]), `gov: ${per(2)} has no vote on ${bil(1)}`],
    ['審議中の票', (g) => (g.bills[bil(3)].votes[per(2)] = 'yes'), `gov: votes on ${bil(3)} before it was opened`],
    ['ほかの用途の予約', (g) => (g.programmes[law(1)].hold = g.town.newcomer_hold), `gov: the money of ${law(1)} is on hold for something else`],
    ['用途だけが違う予約', (g, s) => (s.ledger.holds[g.programmes[law(1)].hold].purpose = 'newcomer_fund'), `gov: the money of ${law(1)} is on hold for something else`],
    ['ほかの口座の予約', (g, s) => (s.ledger.holds[g.programmes[law(1)].hold].acc = 'acc_990001'), `gov: the money of ${law(1)} is on hold for something else`],
    ['ほかの施策の予約', (g, s) => (s.ledger.holds[g.programmes[law(1)].hold].ref = law(2)), `gov: the money of ${law(1)} is on hold for something else`],
  ])('%s', (_, edit, message) => {
    expect(broken(() => {})).toEqual([]);
    expect(broken(edit)).toEqual([message]);
  });

  it('議案が待っていない期限', () => {
    const about = 'schedule: gov.deadline';
    expect(broken(() => {}, about)).toEqual([]);
    expect(broken((g) => (g.bills[bil(1)].deadline_no += 1000), about)).toEqual([expect.stringContaining(bil(1))]);
  });
});

describe('止めても同じ', () => {
  it('どの取引で止めても、記録だけからでも、同じ状態になる', () => {
    const s = new Hall(5).act('office', { office: 'speaker', person: per(1) }).act('move', { to: TOWN, amt: 50_000 });
    s.propose(2, WORKS('5000', 1, 2)).propose(2, RELEASE_LAW).propose(3, SALES_TAX()).propose(MAYOR, SELL(), true).propose(4, RENT('7')).wait(24).wait(12);
    s.vote(1, '-yyy').vote(2, '-yna').vote(3, '-nnn').vote(5, '-yyy').vote(4, '-y').wait(18).wait(12);
    s.command(1, 'gov.vote', { bill_id: bil(2), vote: 'yes' }).vote(4, '-yy').wait(24).wait(6).advance(at(1, 0)).advance(at(3, 0));
    const r = go(s);
    expect(outcomes(r).sort()).toEqual(['passed', 'passed', 'passed', 'passed', 'rejected']);
    expect(crashEverywhere(s.inputs, world)).toBe(r.txs.length);
    expect(economyHash(replayOnly(r, world).state)).toBe(economyHash(r.rt.state));
  });
});
