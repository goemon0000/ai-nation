// 継続計画・歯止め・判断のタスク・日次の実績（time.md §5・§7・§9）。規則どおりの町で見る。
import './no-substitute.ts';
import { decodeState, encodeState } from '@ai-nation/core';
import { EXT, qtyToAmt, type LedgerOp } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { hearLaws, leftToMake, seatedOwners } from '../src/flows/shared/plans.ts';
import { brokenInvariants, engineParts } from '../src/index.ts';
import { visibleTo } from '../src/kernel/commands.ts';
import { accept, defineCommand, type Ctx, type Flow } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import { enactLaw, gov } from '../src/state/gov.ts';
import { dissolveOrg, orgs } from '../src/state/orgs.ts';
import { changeHunger, die, people } from '../src/state/people.ts';
import { openTask, recordActual } from '../src/state/plans.ts';
import { advanceShapes, at, crashEverywhere, options, per, replayOnly, rules, run, Script, townBody, type Run } from './harness.ts';

const [FARM, BAKERY, QUARRY] = ['org_10001', 'org_20001', 'org_30001'];
/** 製パンの経営者。計画を持つ個人は 2 番。 */
const [BOSS, P, Q, OP] = [1, 2, 3, 30];

const accountOf = (ctx: Ctx, owner: string): string => ctx.ledger.accountOf(owner) as string;
const DOES: Record<string, (ctx: Ctx, ...args: any[]) => unknown> = {
  /** 在庫やお金を足す（負なら減らす）。財は 1 個の単位で、パンは今日焼いた物。 */
  give: (ctx, owner, asset, n) => {
    const amt = asset === 'NAT' ? BigInt(n) : qtyToAmt(Math.abs(n)) * BigInt(Math.sign(n));
    const [from, to] = [asset === 'NAT' ? accountOf(ctx, 'gov_10001') : n > 0 ? EXT.produce : EXT.consume, accountOf(ctx, owner)];
    const lot = asset === 'bread' ? `bread:${Math.floor(ctx.now / 1440)}` : asset;
    const ledger: LedgerOp[] = [{ op: 'post', asset: lot, legs: [[from, `${-amt}`], [to, `${amt}`]] }];
    ctx.emit({ type: 'test.noted@1', visibility: 'admin', data: {}, ledger });
  },
  hunger: (ctx, n, value) => changeHunger(ctx, [[per(n), value]]),
  die: (ctx, n) => die(ctx, per(n), 'starvation'),
  /** その分に効いた事にする。本当は 00:00 だけ。 */
  law: (ctx, ...topics) => {
    ctx.emit({ type: 'test.laws@1', visibility: 'admin', data: { topics } });
    for (const owner of seatedOwners(ctx)) hearLaws(ctx, owner);
  },
  /** 議会が決めた法。`day` の 00:00 に効く。 */
  enact: (ctx, topic, day) => enactLaw(ctx, 'bill_990001', { topic, value: 100 }, day),
  org: (ctx, org, more) => ctx.emit({ type: 'test.org@1', visibility: 'admin', data: { org, more } }),
  dissolve: (ctx, org) => dissolveOrg(ctx, org),
  question: (ctx, n, owner) => openTask(ctx, { person: per(n), owner, kind: 'test', cause: 'test', plan: null, options: ['yes'], worst: null }, 'none'),
  did: (ctx, owner, step, day, qty) => recordActual(ctx, { owner, step, day }, qty, 0n),
};
const tester: Flow = {
  name: 'tester',
  occurrences: {},
  commands: {
    'test.do': defineCommand(Type.Object({ steps: Type.Array(Type.Array(Type.Unknown())) }), {
      budget: 'action',
      check: () => accept(null),
      run: (ctx, _, cmd) => {
        for (const [name, ...args] of cmd.payload.steps) DOES[name as string]?.(ctx, ...args);
      },
    }),
  },
};
const parts = engineParts();
const changed = (own: any, event: any): void => void Object.assign(own.orgs[event.data.org], structuredClone(event.data.more));
const inForce = (own: any, event: any): void => {
  for (const topic of event.data.topics) own.in_force[topic] = { id: 'law_990001', since_day: Math.floor(event.game_time / 1440) };
};
const world = options({
  registry: buildRegistry({
    ...parts,
    modules: parts.modules.map((m) => {
      if (m === orgs) return { ...orgs, appliers: { ...orgs.appliers, 'test.org@1': changed } };
      if (m === gov) return { ...gov, appliers: { ...gov.appliers, 'test.laws@1': inForce } };
      return m === people ? { ...people, appliers: { ...people.appliers, 'test.noted@1': () => {} } } : m;
    }) as typeof parts.modules,
    flows: [...parts.flows, tester],
  }),
});

interface PlanInput {
  owner?: string;
  steps?: object[];
  guards?: object[];
  /** 最後の日。 */
  until?: number;
  min_cash?: string;
  expected_version?: number;
}
const buy = (good: string, amount: number | object, limit_price = '200') => ({
  do: 'buy', good, amount: typeof amount === 'number' ? { qty_per_day: amount } : amount, limit_price,
});
const sell = (good: string, qty_per_day: number, keep = 0, limit_price = '200') => ({ do: 'sell', good, qty_per_day, keep, limit_price });
const guard = (when: object, then = 'notify') => ({ when, then });
const offer = (work: string, more: object = {}) => ({ do: 'offer_job', work, hourly_wage: '100', slots: 16, openings: 1, days: 1, start_minute: 540, ...more });

/** 1 番が製パンの経営者。2 番は麦を 40 kg 持っている。30 番は試験の手を使うだけの人。 */
class Town extends Script {
  constructor() {
    super(townBody());
    this.advance(0).do(['org', BAKERY, { manager: per(BOSS) }], ['give', per(P), 'wheat', 40]);
  }
  do(...steps: unknown[][]): this {
    return this.command(OP, 'test.do', { steps });
  }
  plan(n: number, { steps = [buy('material', 1)], guards = [], until = 7, min_cash = '0', ...more }: PlanInput = {}): this {
    return this.command(n, 'plan.set', { ...more, valid_until_day: until, min_cash, steps, guards });
  }
  give(owner: string, asset: string, n: number): this {
    return this.do(['give', owner, asset, n]);
  }
  order(n: number, side: 'buy' | 'sell', market: string, qty: number, price = '200'): this {
    return this.command(n, 'market.place', { orders: [{ market, side, price, qty }] });
  }
}
const go = (s: Script, opt = world): Run => {
  const r = run(s.inputs, opt);
  expect(brokenInvariants(r.rt)).toEqual([]);
  return r;
};
const of = (r: Run, type: string): any[] => r.events.filter((e) => e.type === `${type}@1`).map((e) => ({ at: e.game_time, ...(e.data as object) }));
const seat = (r: Run, owner = per(P)) => r.rt.state.plans.seats[owner];
/** 計画が出している注文: 手順・残りの数。 */
const open = (r: Run, owner = per(P)) =>
  Object.values(r.rt.state.market.orders).filter((o) => o.owner === owner && o.by === 'plan').map((o) => [o.origin?.step, o.left]);
const tasks = (r: Run) => Object.values(r.rt.state.plans.tasks);
/** 命令の結果。最初の `test.do` は除く。 */
const said = (r: Run): string[] => r.results.slice(1).map(({ error }) => error?.code ?? 'ok');
/** 口座。町・人・事業体。 */
const accOf = ({ rt: { state } }: Run, owner: string): string => (state.people.persons[owner] ?? state.orgs.orgs[owner])?.acc as string;
const has = (r: Run, asset: string, owner = per(P)): number => {
  const own = Object.entries(r.rt.state.ledger.balances[accOf(r, owner)] ?? {});
  const amt = own.reduce((sum, [name, n]) => (name.split(':')[0] === asset ? sum + n : sum), 0n);
  return Number(asset === 'NAT' ? amt : amt / qtyToAmt(1));
};
const heldBy = (r: Run, owner = per(P)) => Object.values(r.rt.state.ledger.holds).filter((h) => h.acc === accOf(r, owner));

/** 朝 5 時に計画を置いた 0 日目。働くのは 1 日目から。 */
const planned = (input: PlanInput = {}, n = P): Town => new Town().advance(at(0, 5)).plan(n, input);

/** `minute` まで進めた所の様子。 */
const goTo = (w: Script, minute: number): Run => go(w.advance(minute));

describe('計画を置く', () => {
  it('次の日の 00:00 から働き、最初の約定は 01:00', () => {
    const w = planned({ steps: [buy('material', 2)] }).do(['give', per(Q), 'material', 5]).advance(at(1, 0) - 1);
    const before = go(w);
    expect([seat(before)?.current, seat(before)?.next?.version, open(before)]).toEqual([null, 1, []]);
    w.advance(at(1, 0)).order(Q, 'sell', 'material', 5);
    const opened = go(w);
    expect([seat(opened)?.next, seat(opened)?.current?.version, open(opened)]).toEqual([null, 1, [['buy:material', 2]]]);
    const r = go(w.advance(at(1, 1)));
    expect([has(r, 'material'), open(r), of(r, 'plan.actual_recorded').map((e) => [e.at, e.step, e.day, e.qty])]).toEqual([
      2,
      [],
      [[at(1, 1), 'buy:material', 1, 2]],
    ]);
  });

  it('その日に何度変えても最後の物だけが残り、次の日に入れ替わる。前の計画の注文は残らない', () => {
    const w = planned({ steps: [buy('material', 1)] }).plan(P, { steps: [buy('wheat', 2, '100')] });
    expect([seat(go(w))?.next?.version, seat(go(w))?.next?.steps.length]).toEqual([2, 1]);
    w.advance(at(1, 5)).plan(P, { steps: [buy('material', 3)] });
    const day1 = go(w.advance(at(1, 23, 50)));
    expect([open(day1), seat(day1)?.next?.version]).toEqual([[['buy:wheat', 2]], 3]);
    const day2 = go(w.advance(at(2, 0)));
    expect([open(day2), seat(day2)?.current?.version, seat(day2)?.next]).toEqual([[['buy:material', 3]], 3, null]);
    expect(new Set(of(day2, 'plan.set').map((e) => e.id)).size).toBe(1);
  });

  it('番号は、変えても同じ。ほかの人の計画が次の番号になる', () => {
    const r = go(planned().plan(P).plan(Q));
    expect(of(r, 'plan.set').map((e) => e.id)).toEqual(['plan_10001', 'plan_10001', 'plan_20001']);
  });

  it('待っている計画があれば、次の版はその次になる', () => {
    const r = go(planned().advance(at(1, 5)).plan(P).plan(P, { expected_version: 1 }).plan(P, { expected_version: 2 }));
    expect([said(r).slice(1), of(r, 'plan.set').map((e) => e.version)]).toEqual([['ok', 'VERSION_CONFLICT', 'ok'], [1, 2, 3]]);
  });

  it('置いた順ではなく、番号の順に始まる', () => {
    const r = goTo(planned({}, Q).plan(P).plan(BOSS), at(1, 0));
    expect(of(r, 'plan.started').map((e) => e.owner)).toEqual([BOSS, P, Q].map(per));
  });

  it('お金は、どの手順でも数として残る', () => {
    const steps = [seek({ min_hourly_wage: '120' }), buy('material', { target_stock: 5, max_qty_per_day: 2 }), offer('bake')];
    const plan = seat(go(planned({ steps, guards: [outside('100', '300'), guard(poor('50'))], min_cash: '70' })))?.next;
    expect(plan?.steps.map((s) => ('wish' in s ? s.wish.min_hourly_wage : 'limit_price' in s ? s.limit_price : 'hourly_wage' in s ? s.hourly_wage : null))).toEqual([120n, 200n, 100n]);
    expect([plan?.min_cash, ...(plan?.guards ?? []).flatMap(({ when }) => ('min' in when ? [when.min, when.max] : 'amount' in when ? [when.amount] : []))]).toEqual([70n, 100n, 300n, 50n]);
  });

  it('1 回の操作に数える。本人だけに見える', () => {
    const r = go(planned());
    expect(r.rt.state.quota[per(P)]?.action).toBe(1);
    const { visibility } = r.events.find((e) => e.type === 'plan.set@1') as { visibility: string };
    expect([P, Q].map((n) => visibleTo(r.rt.state, per(n), visibility as any))).toEqual([true, false]);
  });

  const plenty = (n: number): object[] => Array.from({ length: n }, () => guard({ if: 'law_changed' }));
  const jobs = (n: number): object[] => Array.from({ length: n }, (_, i) => offer('bake', { start_minute: i * 60 }));
  const looking = (n: number): object[] => Array.from({ length: n }, () => ({ do: 'apply_job', wish: { work: 'bake' } }));
  const outside = (min: string, max: string) => guard({ if: 'ref_price_outside', good: 'bread', min, max });
  const short = (step: string) => guard({ if: 'fill_shortfall', step, bp: 5000, days: 3 });
  it.each<[string, number, PlanInput, string]>([
    ['明日から 14 日', P, { until: 14 }, 'ok'],
    ['15 日', P, { until: 15 }, 'RULE_VIOLATION'],
    ['明日だけ', P, { until: 1 }, 'ok'],
    ['今日まで', P, { until: 0 }, 'RULE_VIOLATION'],
    ['歯止め 8 個', P, { guards: plenty(8) }, 'ok'],
    ['歯止め 9 個', P, { guards: plenty(9) }, 'RULE_VIOLATION'],
    ['手順 12 個', BOSS, { owner: BAKERY, steps: jobs(12) }, 'ok'],
    ['手順 13 個', BOSS, { owner: BAKERY, steps: jobs(13) }, 'RULE_VIOLATION'],
    ['手順なし', P, { steps: [] }, 'SCHEMA_INVALID'],
    ['同じ手順が 2 つ', P, { steps: [buy('wheat', 1), buy('wheat', 2)] }, 'RULE_VIOLATION'],
    ['同じ仕事が同じ時刻に 2 つ', BOSS, { owner: BAKERY, steps: [offer('bake'), offer('bake')] }, 'RULE_VIOLATION'],
    ['応募 3 つ', P, { steps: looking(3) }, 'ok'],
    ['応募 4 つ', P, { steps: looking(4) }, 'RULE_VIOLATION'],
    ['応募の時刻が逆', P, { steps: [{ do: 'apply_job', wish: { start_between: [600, 540] } }] }, 'RULE_VIOLATION'],
    ['事業体の応募', BOSS, { owner: BAKERY, steps: looking(1) }, 'RULE_VIOLATION'],
    ['無い長さの勤務', P, { steps: [offer('bake', { slots: 5 })] }, 'RULE_VIOLATION'],
    ['区切りに合わない始まり', P, { steps: [offer('bake', { start_minute: 541 })] }, 'RULE_VIOLATION'],
    ['個人の分配', P, { steps: [{ do: 'distribute', payout_bp: 5000 }] }, 'RULE_VIOLATION'],
    ['事業体の分配', BOSS, { owner: BAKERY, steps: [{ do: 'distribute', payout_bp: 5000 }] }, 'ok'],
    ['価格の幅が 1 点', P, { guards: [outside('200', '200')] }, 'ok'],
    ['価格の幅が逆', P, { guards: [outside('201', '200')] }, 'RULE_VIOLATION'],
    ['約定不足を見る手順がある', P, { guards: [short('buy:material')] }, 'ok'],
    ['約定不足を見る手順が無い', P, { guards: [short('buy:wheat')] }, 'RULE_VIOLATION'],
    ['日ごとに数えない手順の不足', BOSS, { owner: BAKERY, steps: [offer('bake')], guards: [short('offer_job')] }, 'RULE_VIOLATION'],
    ['事業体の空腹', BOSS, { owner: BAKERY, guards: [guard({ if: 'hunger', at_least: 1 })] }, 'RULE_VIOLATION'],
    ['事業体の失業', BOSS, { owner: BAKERY, guards: [guard({ if: 'job_lost' })] }, 'RULE_VIOLATION'],
    ['事業体の退職者', BOSS, { owner: BAKERY, guards: [guard({ if: 'worker_left' })] }, 'ok'],
    ['まだ無い計画の版', P, { expected_version: 1 }, 'VERSION_CONFLICT'],
    ['経営者でない人', P, { owner: BAKERY }, 'FORBIDDEN'],
    ['ほかの人の計画', P, { owner: per(Q) }, 'FORBIDDEN'],
  ])('%s', (_, n, input, code) => {
    const r = go(planned(input, n));
    expect(said(r)).toEqual([code]);
    expect(Object.keys(r.rt.state.plans.seats)).toEqual(code === 'ok' ? [input.owner ?? per(n)] : []);
  });

  it('見ていない間に変わっていたら、断って何も変えない', () => {
    const w = planned().plan(P, { expected_version: 1 }).plan(P, { expected_version: 1, until: 3 });
    const r = go(w);
    expect(said(r)).toEqual(['ok', 'ok', 'VERSION_CONFLICT']);
    expect([seat(r)?.next?.version, seat(r)?.next?.valid_until_day]).toEqual([2, 7]);
    expect(said(go(w.advance(at(1, 5)).plan(P, { expected_version: 2 })))[3]).toBe('ok');
  });

  it('経営者が置いた計画は事業体の物で、経営者が見に来たことになる', () => {
    const r = go(planned({ owner: BAKERY, steps: [buy('wheat', 1, '100')] }, BOSS));
    const org = r.rt.state.orgs.orgs[BAKERY];
    expect([seat(r, BAKERY)?.next?.owner, seat(r, per(BOSS)), org?.manager_seen_ms === r.rt.state.progress.uptime_ms]).toEqual([BAKERY, undefined, true]);
  });

  it('閉じる途中の事業体には、経営者だった人も置けない', () => {
    const w = new Town().do(['dissolve', BAKERY]).advance(at(0, 5)).plan(BOSS, { owner: BAKERY });
    expect(said(run(w.inputs, world))[1]).toBe('FORBIDDEN');
  });
});

describe('計画の終わり', () => {
  it('取り消しても今日は続き、次の日は何もしない', () => {
    const w = planned().advance(at(1, 5)).command(P, 'plan.cancel');
    const today = go(w.advance(at(1, 23)));
    expect([open(today), seat(today)?.current?.valid_until_day]).toEqual([[['buy:material', 1]], 1]);
    const r = go(w.advance(at(2, 1)));
    expect([open(r), seat(r), heldBy(r), of(r, 'plan.ended').map((e) => [e.at, e.reason])]).toEqual([[], undefined, [], [[at(2, 0), 'over']]]);
  });

  it('まだ働いていない計画だけなら、何も残らない', () => {
    const w = planned().command(P, 'plan.cancel').command(P, 'plan.cancel');
    const r = go(w);
    expect([said(r), seat(r)]).toEqual([['ok', 'ok', 'NOT_FOUND'], undefined]);
  });

  it('働いている計画の取り消しは、待っている計画も消す', () => {
    const r = go(planned().advance(at(1, 5)).plan(P).command(P, 'plan.cancel').advance(at(2, 1)));
    expect([seat(r), open(r)]).toEqual([undefined, []]);
  });

  it('取り消せるのは、決められる人だけ', () => {
    const w = planned({ owner: BAKERY }, BOSS).command(P, 'plan.cancel', { owner: BAKERY }).advance(at(0, 6)).command(BOSS, 'plan.cancel', { owner: BAKERY });
    const r = go(w);
    expect(said(r)).toEqual(['ok', 'FORBIDDEN', 'ok']);
    expect(r.rt.state.orgs.orgs[BAKERY]?.manager_seen_ms).toBe(r.rt.state.progress.uptime_ms);
  });

  it('最後の日まで働き、その次の 00:00 に終わる', () => {
    const w = planned({ until: 2 }).advance(at(2, 23));
    expect(open(go(w))).toEqual([['buy:material', 1]]);
    const r = go(w.advance(at(3, 0)));
    expect([open(r), seat(r)]).toEqual([[], undefined]);
  });

  it('終わりの 5 日前に知らせる。もっと短い計画は、始まる時に知らせる', () => {
    const told = (until: number, to: number) => of(go(planned({ until }).advance(at(to, 1))), 'plan.expiry_notice').map((e) => [e.at, e.valid_until_day]);
    expect([told(7, 1), told(7, 4), told(3, 2), told(6, 2)]).toEqual([[], [[at(2, 0), 7]], [[at(1, 0), 3]], [[at(1, 0), 6]]]);
  });

  it.each<[string, unknown[]]>([
    ['本人が亡くなった', ['die', P]],
    ['事業体が閉じ始めた', ['dissolve', BAKERY]],
  ])('%s 次の日に計画は無くなる', (_, step) => {
    const [n, more] = step[0] === 'die' ? [P, {}] : [BOSS, { owner: BAKERY }];
    const w = planned({ steps: [buy('wheat', 1, '100'), offer('bake')], guards: [guard({ if: 'cash_below', amount: '900000' })], ...more }, n);
    w.advance(at(1, 1)).do(step);
    const r = run(w.advance(at(2, 1)).inputs, world);
    const owner = step[0] === 'die' ? per(P) : BAKERY;
    expect([seat(r, owner), of(r, 'plan.ended').map((e) => [e.at, e.owner, e.reason])]).toEqual([undefined, [[at(2, 0), owner, 'owner_gone']]]);
    expect(Object.values(r.rt.state.labor.jobs).filter((o) => o.job.employer === owner)).toEqual([]);
  });

  it('閉じ始めた事業体の計画は、その時から何もしない', () => {
    const w = planned({ owner: BAKERY, steps: [sell('wheat', 9000)], guards: [guard(poor('25000'))] }, BOSS).advance(at(1, 1));
    w.do(['dissolve', BAKERY], ['give', BAKERY, 'wheat', 5], ['give', BAKERY, 'NAT', -2000]);
    const r = run(w.advance(at(1, 3)).inputs, world);
    const late = (type: string) => of(r, type).filter((e) => e.at > at(1, 1) && (e.order ?? e).owner === BAKERY);
    expect(['market.order_placed', 'plan.guard_tripped', 'plan.step_skipped'].map(late)).toEqual([[], [], []]);
  });
});

describe('計画の注文', () => {
  it.each<[string, PlanInput, (string | number | undefined)[][]]>([
    ['最低の手元を残して買う', { steps: [buy('material', 10)], min_cash: '1400' }, [['buy:material', 3]]],
    ['1 NAT 足りなければ 1 個減る', { steps: [buy('material', 10)], min_cash: '1401' }, [['buy:material', 2]]],
    ['手元が最低より少なければ買わない', { steps: [buy('material', 10)], min_cash: '2001' }, []],
    ['先の手順が取ったお金は、後の手順に使えない', { steps: [buy('material', 9), buy('wheat', 9)] }, [['buy:material', 9], ['buy:wheat', 1]]],
    ['持ちたい数まで買う', { steps: [buy('wheat', { target_stock: 43, max_qty_per_day: 9 })] }, [['buy:wheat', 3]]],
    ['1 日の上限まで', { steps: [buy('wheat', { target_stock: 43, max_qty_per_day: 2 })] }, [['buy:wheat', 2]]],
    ['もう持っていれば買わない', { steps: [buy('wheat', { target_stock: 40, max_qty_per_day: 9 })] }, []],
    ['ほかの財の買いは、持ちたい数に数えない', { steps: [buy('material', 2), buy('wheat', { target_stock: 43, max_qty_per_day: 9 }, '100')] }, [['buy:material', 2], ['buy:wheat', 3]]],
    ['残す数だけ残して売る', { steps: [sell('wheat', 50, 10)] }, [['sell:wheat', 30]]],
    ['1 日の数まで売る', { steps: [sell('wheat', 5, 10)] }, [['sell:wheat', 5]]],
    ['残す数しか無ければ売らない', { steps: [sell('wheat', 5, 40)] }, []],
  ])('%s', (_, input, orders) => {
    expect(open(goTo(planned(input), at(1, 0)))).toEqual(orders);
  });

  it('1 時間ごとに足すが、約定した分と合わせて 1 日の数を超えない', () => {
    const w = planned({ steps: [buy('material', 4)], min_cash: '1600' }).give(per(Q), 'material', 9);
    w.advance(at(1, 0)).order(Q, 'sell', 'material', 9, '160');
    // 手元に残す分があるので 2 個。買えた後は、増えたお金の分だけ足す
    expect(open(goTo(w, at(1, 0, 50)))).toEqual([['buy:material', 2]]);
    const bought = goTo(w, at(1, 1, 10));
    expect([has(bought, 'material'), open(bought)]).toEqual([2, []]);
    expect(open(goTo(w.give(per(P), 'NAT', 900), at(1, 1, 50)))).toEqual([['buy:material', 2]]);
    const r = goTo(w, at(1, 5));
    expect([has(r, 'material'), open(r), heldBy(r)]).toEqual([4, [], []]);
    expect(goTo(w, at(2, 0)).rt.state.plans.past7[per(P)]).toEqual({ 'buy:material': { 1: { planned: 4, done: 4 } } });
  });

  it('届いた在庫を、残りの数だけ売りに足す', () => {
    const w = planned({ steps: [sell('wheat', 45)] }).advance(at(1, 5)).give(per(P), 'wheat', 20);
    expect(open(goTo(w, at(1, 5, 44)))).toEqual([['sell:wheat', 40]]);
    expect(open(goTo(w, at(1, 5, 45)))).toEqual([['sell:wheat', 40], ['sell:wheat', 5]]);
    expect(open(goTo(w, at(1, 9)))).toEqual([['sell:wheat', 40], ['sell:wheat', 5]]);
  });

  it('手で出した買いも、持ちたい数に数える。1 日に買う数の時は数えない', () => {
    const by = (amount: number | object) => goTo(planned({ steps: [buy('wheat', amount, '100')] }).command(P, 'market.place', { orders: [{ market: 'wheat', side: 'buy', price: '100', qty: 2, days: 2 }] }), at(1, 0));
    expect(open(by({ target_stock: 43, max_qty_per_day: 9 }))).toEqual([['buy:wheat', 1]]);
    expect(open(by(3))).toEqual([['buy:wheat', 3]]);
  });

  it('手の注文と売り買いが逆なら出さずに知らせ、手の注文が無くなれば出す', () => {
    const w = planned({ steps: [sell('wheat', 5)] }).command(P, 'market.place', { orders: [{ market: 'wheat', side: 'buy', price: '100', qty: 1, days: 2 }] });
    const before = goTo(w, at(1, 1));
    expect(open(before)).toEqual([]);
    expect(of(before, 'plan.step_skipped').map((e) => [e.at, e.owner, e.step, e.reason])).toEqual([0, 45].map((m) => [at(1, 0, m), per(P), 'sell:wheat', 'RULE_VIOLATION']));
    const id = Object.values(before.rt.state.market.orders).find((o) => o.owner === per(P))?.id;
    w.advance(at(1, 1, 10)).command(P, 'market.cancel', { order_ids: [id] });
    // 取り消しは 2 時の競りの前に働く
    expect(open(goTo(w, at(1, 2, 44)))).toEqual([]);
    expect(open(goTo(w, at(1, 2, 45)))).toEqual([['sell:wheat', 5]]);
  });

  it('手で取り消した計画の注文は、次の見回りで戻る', () => {
    const w = planned({ steps: [sell('wheat', 5)] });
    const id = Object.values(goTo(w, at(1, 1, 10)).rt.state.market.orders).find((o) => o.owner === per(P))?.id;
    w.command(P, 'market.cancel', { order_ids: [id] });
    expect(open(goTo(w, at(1, 2, 44)))).toEqual([]);
    expect(open(goTo(w, at(1, 2, 45)))).toEqual([['sell:wheat', 5]]);
  });

  it('その日の最後の競りに間に合わない時は出さない', () => {
    const w = planned({ steps: [sell('wheat', 45)] }).advance(at(1, 22, 1)).give(per(P), 'wheat', 2);
    expect(open(goTo(w, at(1, 22, 50)))).toEqual([['sell:wheat', 40], ['sell:wheat', 2]]);
    const late = goTo(w.advance(at(1, 23, 1)).give(per(P), 'wheat', 20), at(1, 23, 50));
    // 出せないのは時刻のせいなので、知らせもしない
    expect([open(late), of(late, 'plan.step_skipped')]).toEqual([[['sell:wheat', 40], ['sell:wheat', 2]], []]);
    const next = goTo(w, at(2, 0));
    expect(of(next, 'market.orders_closed').filter((e) => e.owner === per(P)).map((e) => [e.at, e.reason])).toEqual([[at(2, 0), 'expired']]);
    expect([open(next), heldBy(next).length]).toEqual([[['sell:wheat', 45]], 1]);
  });
});

/** 5 時に起こすこと、5:45 に見回った後。 */
const shaken = (w: Town, ...steps: unknown[][]): Run => goTo(w.advance(at(1, 5)).do(...steps), at(1, 5, 50));
const poor = (amount = '1000') => ({ if: 'cash_below', amount });
const LAW = { if: 'law_changed' };
const SELLS = [sell('wheat', 5), sell('bread', 1)];

describe('歯止め', () => {
  it('買いを止め、戻ったら残りの数だけ買う（§10-10）', () => {
    const w = planned({ steps: [buy('material', 5), sell('wheat', 5)], guards: [guard(poor(), 'pause_buys')] }).give(per(Q), 'material', 9);
    w.command(P, 'market.place', { orders: [{ market: 'material', side: 'buy', price: '155', qty: 1, days: 3 }] });
    w.advance(at(1, 0)).order(Q, 'sell', 'material', 2, '190');
    const all = [['buy:material', 3], ['sell:wheat', 5]];
    expect(open(goTo(w, at(1, 1, 10)))).toEqual(all);
    // 何度止めても、残りは同じ
    for (const hour of [5, 7, 9]) {
      w.advance(at(1, hour)).give(per(P), 'NAT', -700);
      expect(open(goTo(w, at(1, hour, 44))).sort()).toEqual(all);
      const off = goTo(w, at(1, hour, 45));
      expect([open(off), seat(off)?.tripped]).toEqual([[['sell:wheat', 5]], { 0: { since: at(1, hour, 45) } }]);
      // 手の注文と売りの分だけが取り置かれている
      expect(heldBy(off).map((h) => [h.asset, h.amt])).toEqual(expect.arrayContaining([['NAT', 155n]]));
      expect(heldBy(off)).toHaveLength(2);
      w.advance(at(1, hour + 1)).give(per(P), 'NAT', 700);
      const on = goTo(w, at(1, hour + 1, 45));
      expect([open(on).sort(), seat(on)?.tripped]).toEqual([all, {}]);
    }
    const r = go(w);
    expect(of(r, 'market.orders_closed').filter((e) => e.owner === per(P)).map((e) => [e.at, e.reason])).toEqual([5, 7, 9].map((h) => [at(1, h, 45), 'guard']));
    // 手の操作の回数には数えない
    expect(Object.keys(r.rt.state.market.hands).filter((k) => k.startsWith(per(P)))).toEqual([]);
    expect(goTo(w, at(2, 1)).rt.state.plans.past7[per(P)]?.['buy:material']).toEqual({ 1: { planned: 5, done: 2 } });
  });

  it('止めた後の競りには、もう出ていない', () => {
    const w = planned({ steps: [buy('material', 5)], guards: [guard(poor('1001'), 'pause_buys')] }).give(per(Q), 'material', 9);
    w.advance(at(1, 5)).give(per(P), 'NAT', -1000).advance(at(1, 5, 50)).order(Q, 'sell', 'material', 5, '190');
    const r = goTo(w, at(1, 7));
    expect([has(r, 'material'), open(r)]).toEqual([0, []]);
  });

  const mixed = [buy('material', 1), buy('bread', 1, '150'), sell('wheat', 5)];
  it.each<[string, string[], string[]]>([
    ['知らせるだけ', ['notify'], ['buy:material', 'buy:bread', 'sell:wheat']],
    ['買いを止めても、本人が食べる物は買う', ['pause_buys'], ['buy:bread', 'sell:wheat']],
    ['売りを止める', ['pause_sells'], ['buy:material', 'buy:bread']],
    ['生産を止めても、売り買いは続く', ['pause_production'], ['buy:material', 'buy:bread', 'sell:wheat']],
    ['代行に任せても、本人が食べる物は買う', ['fallback'], ['buy:bread']],
    ['止める物は足し合わせる', ['pause_buys', 'pause_sells'], ['buy:bread']],
  ])('%s', (_, thens, left) => {
    const r = shaken(planned({ steps: mixed, guards: thens.map((t) => guard(LAW, t)) }), ['law', 'income_tax_bp']);
    expect([open(r).map(([step]) => step), seat(r)?.substitute]).toEqual([left, thens.includes('fallback')]);
  });

  it('事業体が買うパンは止まる', () => {
    const w = planned({ owner: BAKERY, steps: [buy('bread', 1, '150')], guards: [guard(poor('25000'), 'pause_buys')] }, BOSS);
    expect(open(shaken(w, ['give', BAKERY, 'NAT', -1]), BAKERY)).toEqual([]);
  });

  it('代行は、任せた歯止めが全部やむまで続く', () => {
    const w = planned({ steps: SELLS, guards: [guard(poor(), 'fallback'), guard({ if: 'stock_below', good: 'wheat', qty: 40 }, 'fallback'), guard(poor('900000'))] });
    const both = shaken(w, ['give', per(P), 'NAT', -1500], ['give', per(P), 'wheat', -1]);
    expect([seat(both)?.substitute, open(both)]).toEqual([true, []]);
    w.give(per(P), 'NAT', 1500);
    const one = goTo(w, at(1, 6, 50));
    expect([seat(one)?.substitute, Object.keys(seat(one)?.tripped ?? {}), open(one)]).toEqual([true, ['1', '2'], []]);
    const none = goTo(w.give(per(P), 'wheat', 1), at(1, 7, 50));
    expect([seat(none)?.substitute, Object.keys(seat(none)?.tripped ?? {}), open(none)]).toEqual([false, ['2'], [['sell:wheat', 5], ['sell:bread', 1]]]);
    expect(of(none, 'plan.substitute_set').map((e) => [e.at, e.on])).toEqual([[at(1, 5, 45), true], [at(1, 7, 45), false]]);
  });

  const band = (min: string, max: string) => ({ if: 'ref_price_outside', good: 'wheat', min, max });
  const stock = { if: 'stock_below', good: 'wheat', qty: 40 };
  it.each<[string, object, unknown[][], bigint | null]>([
    ['在庫が線と同じ', stock, [], null],
    ['在庫が線より少ない', stock, [['give', per(P), 'wheat', -3]], 3n],
    ['ほかの財は在庫に数えない', { ...stock, good: 'material', qty: 3 }, [], 3n],
    ['手元が線と同じ', poor('2000'), [], null],
    ['手元が線より少ない', poor('2000'), [['give', per(P), 'NAT', -7]], 7n],
    ['参照価格が幅の中', band('150', '150'), [], null],
    ['参照価格が幅より下', band('152', '300'), [], 2n],
    ['参照価格が幅より上', band('100', '147'), [], 3n],
    ['空腹が線より軽い', { if: 'hunger', at_least: 2 }, [['hunger', P, 1]], null],
    ['空腹が線と同じ', { if: 'hunger', at_least: 2 }, [['hunger', P, 2]], 2n],
    ['仕事に就いたことが無い', { if: 'job_lost' }, [], null],
    ['人を雇ったことが無い', { if: 'worker_left' }, [], null],
    ['実績がまだ無い', { if: 'fill_shortfall', step: 'sell:wheat', bp: 10000, days: 7 }, [], null],
    ['法律が変わらない', LAW, [], null],
  ])('%s', (_, when, steps, worst) => {
    const w = planned({ steps: SELLS, guards: [guard(when)] });
    const r = steps.length ? shaken(w, ...steps) : goTo(w, at(1, 5, 50));
    expect(tasks(r).map((t) => [t.worst, t.status])).toEqual(worst === null ? [] : [[worst, 'open']]);
    expect(Object.keys(seat(r)?.tripped ?? {})).toEqual(worst === null ? [] : ['0']);
  });

  it.each<[number, number, boolean]>([
    // 1 日目は 4 個のうち 1 個、2 日目は 4 個のうち 3 個
    [1, 2500, false],
    [1, 2501, true],
    [2, 5000, false],
    [2, 5001, true],
  ])('約定の不足: %i 日で 1 万分の %i', (days, bp, trips) => {
    const w = planned({ steps: [buy('material', 4)], guards: [guard({ if: 'fill_shortfall', step: 'buy:material', bp, days })] }).give(per(Q), 'material', 9);
    w.advance(at(1, 0)).order(Q, 'sell', 'material', 1).advance(at(1, 23));
    if (days === 2) w.advance(at(2, 0)).order(Q, 'sell', 'material', 3).advance(at(2, 23));
    const r = goTo(w, at(days + 1, 0, 50));
    expect(Object.keys(seat(r)?.tripped ?? {})).toEqual(trips ? ['0'] : []);
    // 2 日目にはまだ 1 日目の分しか無く、そこが一番悪い
    expect(tasks(r).map((t) => t.worst)).toEqual(days === 2 ? [BigInt(bp - 2500)] : trips ? [1n] : []);
  });

  it('約定の不足は、決めた日数より前を見ない', () => {
    const w = planned({ steps: [buy('material', 4)], guards: [guard({ if: 'fill_shortfall', step: 'buy:material', bp: 7500, days: 1 })] }).give(per(Q), 'material', 9);
    w.advance(at(1, 0)).order(Q, 'sell', 'material', 1);
    expect(seat(goTo(w, at(2, 0, 50)))?.tripped).toEqual({ 0: { since: at(2, 0, 45) } });
    expect(seat(goTo(w.order(Q, 'sell', 'material', 3), at(3, 0, 50)))?.tripped).toEqual({});
  });

  it.each<[string, PlanInput, string, boolean]>([
    ['個人の所得税', { steps: SELLS }, 'income_tax_bp', true],
    ['売り買いする人の売上税', { steps: SELLS }, 'sales_tax_bp', true],
    ['応募だけの人の売上税', { steps: [{ do: 'apply_job', wish: {} }] }, 'sales_tax_bp', false],
    ['応募する人の最低賃金', { steps: [{ do: 'apply_job', wish: {} }] }, 'minimum_hourly_wage', true],
    ['求人する人の最低賃金', { steps: [offer('bake')] }, 'minimum_hourly_wage', true],
    ['売り買いだけの人の最低賃金', { steps: SELLS }, 'minimum_hourly_wage', false],
    ['区画の無い人の地代', { steps: SELLS }, 'rent_per_parcel_season', false],
    ['麦を売る人の備蓄の放出', { steps: SELLS }, 'reserve_release', true],
    ['パンだけの人の備蓄の放出', { steps: [buy('bread', 1)] }, 'reserve_release', true],
    ['資材だけの人の備蓄の放出', { steps: [buy('material', 1)] }, 'reserve_release', false],
  ])('法律の変更: %s', (_, input, topic, trips) => {
    const r = shaken(planned({ ...input, guards: [guard(LAW), guard(poor('1'))] }), ['law', topic]);
    expect(Object.keys(seat(r)?.tripped ?? {})).toEqual(trips ? ['0'] : []);
  });

  it('事業体に関わる法律: 所得税は関わらず、区画を持てば地代は関わる', () => {
    const w = new Town().do(['org', FARM, { manager: per(Q) }]).advance(at(0, 5)).plan(Q, { owner: FARM, guards: [guard(LAW)] });
    w.advance(at(1, 5)).do(['law', 'income_tax_bp']);
    expect(seat(go(w), FARM)?.tripped).toEqual({});
    expect(seat(go(w.do(['law', 'rent_per_parcel_season'])), FARM)?.tripped).toEqual({ 0: { since: at(1, 5) } });
  });

  it('議会の法は、効く日の 00:00 に鳴る。同じ 00:00 に始まる計画でも鳴り、注文は 1 つも出ない', () => {
    const input = { steps: [sell('wheat', 5)], guards: [guard(poor('1')), guard(LAW, 'pause_sells')] };
    // 1 日目に始まる計画。2 日目にも新しい計画と入れ替わる
    for (const again of [false, true]) {
      for (const day of [1, 2, 3]) {
        const w = planned(input).do(['enact', 'income_tax_bp', day], ['enact', 'sales_tax_bp', day]).advance(at(1, 5));
        if (again) w.plan(P, input);
        const r = goTo(w, at(2, 0, 50));
        const stops = [{ at: at(day, 0), guard: 1, since: at(day, 0) }];
        expect(of(r, 'plan.guard_tripped')).toMatchObject(day === 3 ? [] : stops);
        expect(tasks(r).map((t) => t.times)).toEqual(day === 3 ? [] : [1]);
        // 止まるのは、効いた日だけ
        expect([open(r).length, Object.keys(seat(r)?.tripped ?? {})]).toEqual(day === 2 ? [0, ['1']] : [1, []]);
        expect(of(r, 'market.orders_closed').filter((e) => e.reason === 'guard')).toEqual([]);
      }
    }
  });

  it('2 日続けて法が変われば、2 日とも止まる', () => {
    const w = planned({ steps: [sell('wheat', 5)], guards: [guard(LAW, 'pause_sells')] }).do(['enact', 'income_tax_bp', 1], ['enact', 'sales_tax_bp', 2]);
    const r = goTo(w, at(2, 23, 50));
    expect([open(r), seat(r)?.tripped]).toEqual([[], { 0: { since: at(2, 0) } }]);
    expect(open(goTo(w, at(3, 0, 50)))).toHaveLength(1);
  });

  it('法律の変更は、その日の終わりまで続く。同時に 2 つ変わっても 1 度だけ', () => {
    const w = planned({ steps: [sell('wheat', 5)], guards: [guard(LAW, 'pause_sells')] }).advance(at(1, 5)).do(['law', 'income_tax_bp', 'sales_tax_bp']);
    const day1 = goTo(w, at(1, 23, 50));
    expect([open(day1), tasks(day1).map((t) => [t.status, t.times])]).toEqual([[], [['open', 1]]]);
    const day2 = goTo(w, at(2, 0, 50));
    expect([open(day2).length, seat(day2)?.tripped, tasks(day2).map((t) => t.outcome)]).toEqual([1, {}, ['resolved']]);
  });
});

/** 2 番の計画の歯止めが、1 日目の 5 時の法律で鳴ったところ。 */
const alarm = (then = 'notify'): Town => planned({ steps: SELLS, guards: [guard(LAW, then)] }).advance(at(1, 5)).do(['law', 'income_tax_bp']);
const idOf = (w: Town): string => tasks(go(w)).at(-1)?.id as string;
/** 今までの最後のタスクに答える。 */
const reply = (w: Town, choice: string, n = P): Town => w.command(n, 'task.answer', { task_id: idOf(w), choice });
const quick = { ...world, rules: { ...rules, time: { ...rules.time, decision_task: { ...rules.time.decision_task, deadline_uptime_ms: 60_000 } } } };

describe('判断のタスク', () => {
  it('決める人だけに見え、答えない時にどうなるかも書いてある', () => {
    const w = planned({ owner: BAKERY, guards: [guard(LAW, 'pause_buys')] }, BOSS).advance(at(1, 5)).do(['law', 'sales_tax_bp']);
    const r = go(w);
    const { visibility, data } = r.events.find((e) => e.type === 'task.opened@1') as { visibility: any; data: any };
    expect([BOSS, P].map((n) => visibleTo(r.rt.state, per(n), visibility))).toEqual([true, false]);
    expect(data).toMatchObject({ person: per(BOSS), owner: BAKERY, kind: 'guard', cause: 'guard:0', options: ['continue', 'cancel', 'fallback'], without_answer: 'pause_buys', at: at(1, 5) });
  });

  it('続く間と同じ日の内は 1 つの問いで、悪くなった時だけ数える', () => {
    const w = planned({ guards: [guard(poor('2000'))] });
    const seen = (hour: number, nat: number) => {
      w.advance(at(1, hour));
      if (nat) w.give(per(P), 'NAT', nat);
      return tasks(goTo(w, at(1, hour, 50))).map((t) => [t.worst, t.times, t.outcome]);
    };
    expect(seen(3, -7)).toEqual([[7n, 1, null]]);
    expect(seen(5, 0)).toEqual([[7n, 1, null]]);
    expect(seen(7, -3)).toEqual([[10n, 2, null]]);
    expect(seen(9, 5)).toEqual([[10n, 2, null]]);
    expect(seen(11, 5)).toEqual([[10n, 2, 'resolved']]);
    // やんだ物がまた起きたら、同じ問いがまた開く
    expect(seen(13, -4)).toEqual([[10n, 3, null]]);
    expect(seen(15, 4)).toEqual([[10n, 3, 'resolved']]);
    w.advance(at(2, 5)).give(per(P), 'NAT', -1);
    expect(tasks(goTo(w, at(2, 6))).map((t) => [t.worst, t.times, t.outcome])).toEqual([[10n, 3, 'resolved'], [1n, 1, null]]);
  });

  it('答えの期限は、動いている時間で 30 時間', () => {
    const r = go(alarm());
    const [task] = tasks(r);
    const due = r.rt.state.schedule.uptime[task?.deadline_no as number]?.due_ms;
    expect(due).toBe(r.rt.state.progress.uptime_ms + 30 * 3_600_000);
  });

  it('期限を過ぎたら歯止めのまま続き、その日はもう聞かない', () => {
    const w = planned({ steps: SELLS, guards: [guard(poor('2000'), 'pause_sells')] }).advance(at(1, 5)).give(per(P), 'NAT', -1).advance(at(1, 5, 50));
    const id = idOf(w);
    for (const m of [51, 52, 53]) w.advance(at(1, 5, m));
    expect(tasks(go(w, quick))[0]?.status).toBe('open');
    w.advance(at(1, 5, 54)).command(P, 'task.answer', { task_id: id, choice: 'cancel' });
    const r = go(w.give(per(P), 'NAT', -1).advance(at(1, 6, 50)), quick);
    expect(said(r)).toEqual(['ok', 'ok', 'DEADLINE_PASSED', 'ok']);
    expect(tasks(r).map((t) => [t.status, t.outcome, t.times, t.closed_day])).toEqual([['closed', 'expired', 1, 1]]);
    expect([open(r), Object.keys(seat(r)?.tripped ?? {}), seat(r)?.current?.valid_until_day]).toEqual([[], ['0'], 7]);
  });

  it.each<[string, string, number, boolean, number]>([
    ['notify', 'continue', 7, false, 2],
    ['notify', 'cancel', 1, false, 2],
    ['notify', 'fallback', 7, true, 0],
    ['fallback', 'continue', 7, true, 0],
    ['fallback', 'resume', 7, false, 2],
  ])('歯止めが %s の時に %s と答える', (then, choice, until, substitute, orders) => {
    const r = go(reply(alarm(then).advance(at(1, 5, 50)), choice));
    expect(tasks(r).map((t) => [t.status, t.outcome])).toEqual([['closed', 'answered']]);
    expect(of(r, 'task.closed').map((e) => [e.choice, e.reason])).toEqual([[choice, null]]);
    expect(r.events.filter((e) => e.type.startsWith('task.')).map((e) => e.visibility)).toEqual([`self:${per(P)}`, `self:${per(P)}`]);
    // 答えたその場で変わる
    expect([seat(r)?.current?.valid_until_day, seat(r)?.substitute, open(r).length]).toEqual([until, substitute, orders]);
  });

  it('自分で選んだ代行は、歯止めがやんでも、次の計画まで続く', () => {
    const w = reply(alarm(), 'fallback').advance(at(2, 5));
    expect([seat(go(w))?.substitute, seat(go(w))?.tripped]).toEqual([true, {}]);
    const r = goTo(w.plan(P, { steps: SELLS }), at(3, 0));
    expect([seat(r)?.substitute, open(r)]).toEqual([false, [['sell:wheat', 5]]]);
  });

  it('答えられない時', () => {
    const w = alarm();
    const id = idOf(w);
    w.command(P, 'task.answer', { task_id: id, choice: 'resume' }).command(Q, 'task.answer', { task_id: id, choice: 'continue' });
    w.command(P, 'task.answer', { task_id: 'tsk_990001', choice: 'continue' });
    w.command(P, 'task.answer', { task_id: id, choice: 'continue' }).command(P, 'task.answer', { task_id: id, choice: 'cancel' });
    const r = go(w);
    expect(said(r).slice(2)).toEqual(['RULE_VIOLATION', 'NOT_FOUND', 'NOT_FOUND', 'ok', 'INVALID_STATE']);
    expect(seat(r)?.current?.valid_until_day).toBe(7);
  });

  it('新しい計画が待っている時の取り消しは、断って聞き直す', () => {
    const r = go(reply(alarm().plan(P, { until: 5 }), 'cancel'));
    expect(tasks(r).map((t) => [t.outcome, t.cause])).toEqual([['rejected', 'guard:0'], [null, 'guard:0']]);
    expect(of(r, 'task.closed')[0]).toMatchObject({ choice: 'cancel', reason: 'new_plan' });
    expect([seat(r)?.next?.valid_until_day, seat(r)?.current?.valid_until_day]).toEqual([5, 7]);
    // 続ける答えは、待っている計画があっても通る
    expect(tasks(go(reply(alarm().plan(P), 'continue')))[0]?.outcome).toBe('answered');
  });

  it('決める人が替わったら、前の人の答えは断り、今の人に聞く', () => {
    const w = planned({ owner: BAKERY, steps: [buy('material', 1)], guards: [guard(poor('25000'))] }, BOSS).advance(at(1, 5)).give(BAKERY, 'NAT', -1).advance(at(1, 6));
    const r = go(reply(w.do(['org', BAKERY, { manager: per(Q) }]), 'cancel', BOSS));
    expect(tasks(r).map((t) => [t.person, t.outcome, t.worst])).toEqual([[per(BOSS), 'rejected', 1n], [per(Q), null, 1n]]);
    expect(of(r, 'task.closed')[0]).toMatchObject({ reason: 'authority' });
    expect(seat(r, BAKERY)?.current?.valid_until_day).toBe(7);
    expect(seat(go(reply(w, 'cancel', Q)), BAKERY)?.current?.valid_until_day).toBe(1);
  });

  it('決める人が居なければ、歯止めだけが働く', () => {
    const w = planned({ owner: BAKERY, guards: [guard(poor('25000'), 'pause_buys')] }, BOSS).advance(at(1, 5)).do(['org', BAKERY, { manager: null }]);
    const r = goTo(w.give(BAKERY, 'NAT', -1), at(1, 5, 50));
    expect([tasks(r), Object.keys(seat(r, BAKERY)?.tripped ?? {}), open(r, BAKERY)]).toEqual([[], ['0'], []]);
  });

  it('答えた経営者は、見に来たことになる', () => {
    const w = planned({ owner: BAKERY, guards: [guard(LAW)] }, BOSS).advance(at(1, 5)).do(['law', 'sales_tax_bp']).advance(at(1, 6));
    const r = go(reply(w, 'continue', BOSS));
    expect(r.rt.state.orgs.orgs[BAKERY]?.manager_seen_ms).toBe(r.rt.state.progress.uptime_ms);
  });

  it('計画が入れ替わると、前の計画の問いは消える', () => {
    const w = planned({ guards: [guard(poor('2000'))] }).advance(at(1, 5)).give(per(P), 'NAT', -1).advance(at(1, 6)).plan(P);
    expect(tasks(goTo(w, at(2, 0))).map((t) => [t.outcome, t.closed_day])).toEqual([['resolved', 2]]);
  });

  it('やんだ歯止めの問いだけが消え、計画をやめると残りも消える', () => {
    const w = planned({ guards: [guard(poor('2000')), guard({ if: 'stock_below', good: 'wheat', qty: 40 })] }).advance(at(1, 5));
    w.do(['give', per(P), 'NAT', -1], ['give', per(P), 'wheat', -1]).advance(at(1, 6)).give(per(P), 'NAT', 1);
    const outcomes = (r: Run) => tasks(r).map((t) => [t.cause, t.outcome]);
    expect(outcomes(goTo(w, at(1, 7)))).toEqual([['guard:0', 'resolved'], ['guard:1', null]]);
    expect(outcomes(go(w.command(P, 'plan.cancel')))).toEqual([['guard:0', 'resolved'], ['guard:1', 'resolved']]);
  });

  it('2 人の同じ番号の歯止めは、別々に悪くなり、別々にやむ', () => {
    const w = planned({ guards: [guard(poor('2000'))] }).plan(BOSS, { owner: BAKERY, guards: [guard(poor('25000'))] });
    const after = (hour: number, mine: number, theirs: number) => {
      w.advance(at(1, hour)).do(['give', per(P), 'NAT', mine], ['give', BAKERY, 'NAT', theirs]);
      return Object.fromEntries(tasks(goTo(w, at(1, hour, 50))).map((t) => [t.owner, [t.worst, t.times, t.outcome]]));
    };
    expect(after(5, -1, -10)).toEqual({ [per(P)]: [1n, 1, null], [BAKERY]: [10n, 1, null] });
    expect(after(6, -4, -2)).toEqual({ [per(P)]: [5n, 2, null], [BAKERY]: [12n, 2, null] });
    expect(after(7, 5, 1)).toEqual({ [per(P)]: [5n, 2, 'resolved'], [BAKERY]: [12n, 2, null] });
    expect(after(8, -1, 11)).toEqual({ [per(P)]: [5n, 3, null], [BAKERY]: [12n, 2, 'resolved'] });
  });

  it('新しい版の計画の歯止めは、同じ日でも別の問い', () => {
    const input = { guards: [guard(poor('2000'))] };
    const w = planned(input).advance(at(1, 5)).give(per(P), 'NAT', -1).advance(at(1, 6)).plan(P, input);
    expect(tasks(goTo(w, at(2, 0, 50))).map((t) => [t.plan?.version, t.outcome, t.times])).toEqual([[1, 'resolved', 1], [2, null, 1]]);
  });

  it('答えた物が同じ日にまた起きたら、数えるだけで聞き直さない', () => {
    const w = planned({ guards: [guard(poor('2000'))] }).advance(at(1, 5)).give(per(P), 'NAT', -1).advance(at(1, 6));
    reply(w, 'continue').give(per(P), 'NAT', 1).advance(at(1, 8)).give(per(P), 'NAT', -1);
    expect(tasks(goTo(w, at(1, 9))).map((t) => [t.outcome, t.times])).toEqual([['answered', 2]]);
  });

  it('同じ問いでも、聞く人か、誰の事かが違えば別の問い', () => {
    const w = new Town().do(['question', P, per(P)], ['question', P, BAKERY], ['question', Q, BAKERY], ['question', P, per(P)]);
    expect(tasks(go(w)).map((t) => [t.person, t.owner, t.times])).toEqual([[per(P), per(P), 2], [per(P), BAKERY, 1], [per(Q), BAKERY, 1]]);
  });

  it('終わったタスクは 7 日残る', () => {
    const w = fed(reply(alarm(), 'continue'), 8);
    expect(tasks(goTo(w, at(8, 23)))).toHaveLength(1);
    expect(tasks(goTo(w, at(9, 0)))).toEqual([]);
  });
});

/** 飢えないようにして `day` 日の 0:01 まで進める。 */
function fed(w: Town, day: number): Town {
  for (let d = Math.floor(w.now / 1440) + 1; d <= day; d++) w.advance(at(d, 0, 1)).do(['give', per(BOSS), 'bread', 2], ['give', per(P), 'bread', 2]);
  return w;
}

const seek = (more: object = {}) => ({ do: 'apply_job', wish: { work: 'bake', ...more } });
/** 製パン所の計画と、そこで働きたい 2 番の計画。 */
const bakery = (steps: object[] = [offer('bake')], more: PlanInput = {}): Town =>
  planned({ owner: BAKERY, steps, ...more }, BOSS).give(BAKERY, 'wheat', 100).plan(P, { steps: [seek()], guards: more.guards ? [guard({ if: 'job_lost' })] : [] });
const jobsOf = (r: Run, owner = BAKERY) =>
  Object.values(r.rt.state.labor.jobs).filter((o) => o.job.employer === owner).map(({ work, job: j }) => [work, j.openings - j.filled, j.start_day, j.days]);
const staff = (r: Run, owner = BAKERY) => Object.values(r.rt.state.labor.contracts).filter((c) => c.employer === owner).map((c) => c.person);

describe('計画の求人と応募', () => {
  it('00:00 に出し、00:30 に決まり、9 時から働いて焼く。契約から計画の実績になる', () => {
    const w = bakery();
    expect(jobsOf(goTo(w, at(1, 0)))).toEqual([['bake', 1, 1, 1]]);
    const hired = goTo(w, at(1, 0, 40));
    expect([jobsOf(hired), staff(hired)]).toEqual([[], [per(P)]]);
    const [bread, money] = [has(hired, 'bread', BAKERY), has(hired, 'NAT', BAKERY)];
    const r = goTo(w, at(1, 13, 10));
    expect([has(r, 'bread', BAKERY) - bread, has(r, 'NAT', BAKERY) - money]).toEqual([16, -400]);
    expect(of(r, 'plan.actual_recorded').map((e) => [e.owner, e.step, e.day, e.qty])).toEqual([[BAKERY, 'produce:bake_bread', 1, 16]]);
  });

  it('仕事が終わると、人は職を失い、事業体は人を失う。次が決まれば戻る', () => {
    const w = bakery([offer('bake')], { guards: [guard({ if: 'worker_left' })] });
    // 朝の内に応募をやめたので、次の日の仕事は、また応募した後に決まる
    w.advance(at(1, 6)).command(P, 'job.unapply', {}).advance(at(1, 14)).command(P, 'job.apply', { applications: [{ wish: {} }] });
    const r = goTo(w, at(1, 15));
    const at1 = (h: number) => [at(1, h, 45), at(1, h, 45)];
    expect([of(r, 'plan.guard_tripped'), of(r, 'plan.guard_cleared')].map((l) => l.map((e) => e.at))).toEqual([at1(13), at1(14)]);
    expect(of(r, 'plan.guard_tripped').map((e) => e.owner).sort()).toEqual([BAKERY, per(P)]);
    expect(tasks(r).map((t) => t.worst)).toEqual([0n, 0n]);
  });

  it('足りない人数だけを、次に間に合う日から探す', () => {
    const w = bakery([offer('bake', { openings: 3, days: 4 })]);
    expect(jobsOf(goTo(w, at(1, 0)))).toEqual([['bake', 3, 1, 4]]);
    expect(jobsOf(goTo(w, at(1, 8, 50)))).toEqual([['bake', 2, 1, 4]]);
    expect(jobsOf(goTo(w, at(1, 9, 50)))).toEqual([['bake', 2, 2, 4]]);
    expect(jobsOf(goTo(w, at(1, 20)))).toEqual([['bake', 2, 2, 4]]);
  });

  it('最後の日の勤務しか残っていない人の後は、もう探す', () => {
    const w = bakery([offer('bake', { days: 2 })]);
    expect(jobsOf(goTo(w, at(1, 23)))).toEqual([]);
    expect(jobsOf(goTo(w, at(2, 7, 50)))).toEqual([]);
    expect(jobsOf(goTo(w, at(2, 8, 50)))).toEqual([['bake', 1, 3, 2]]);
  });

  it('次の照合の時刻に始まる勤務にも、まだ間に合う', () => {
    const w = bakery([offer('bake', { start_minute: 30 })]);
    expect(jobsOf(goTo(w, at(1, 0)))).toEqual([['bake', 1, 1, 1]]);
    expect(has(goTo(w, at(1, 5)), 'bread', BAKERY)).toBeGreaterThan(0);
  });

  it('決まった人が始まる前に辞めたら、その 1 人だけを足して探す', () => {
    const w = bakery([offer('bake', { openings: 3, days: 4 })]);
    const [contract_id] = Object.keys(goTo(w, at(1, 0, 40)).rt.state.labor.contracts);
    const r = goTo(w.advance(at(1, 1)).command(P, 'job.quit', { contract_id }).command(P, 'job.unapply', {}), at(1, 2));
    expect([staff(r), jobsOf(r)]).toEqual([[], [['bake', 2, 1, 4], ['bake', 1, 1, 4]]]);
  });

  it('ほかの仕事や、ほかの時刻の人は、人数に入れない', () => {
    const w = planned({ owner: BAKERY, steps: [offer('bake', { days: 4 }), offer('bake', { days: 3, start_minute: 600 }), offer('quarry', { days: 2 })] }, BOSS);
    w.plan(P, { steps: [seek({ start_between: [540, 540] })] });
    const r = goTo(w, at(1, 11));
    expect([staff(r), jobsOf(r)]).toEqual([[per(P)], [['quarry', 1, 2, 2], ['bake', 1, 2, 3]]]);
  });

  it('手で雇った人は、計画の人数に入れない', () => {
    const body = { employer: BAKERY, work: 'bake', hourly_wage: '100', slots: 16, start_day: 1, start_minute: 540, days: 5, openings: 1 };
    const w = planned({ steps: [seek()] }).command(BOSS, 'job.offer', body).command(P, 'job.apply', { applications: [{ wish: {} }] });
    w.advance(at(0, 6)).plan(BOSS, { owner: BAKERY, steps: [offer('bake')] });
    const r = goTo(w, at(1, 1));
    expect([staff(r), jobsOf(r)]).toEqual([[per(P)], [['bake', 1, 1, 1]]]);
  });

  it.each<[string, (w: Town) => Town, unknown[]]>([
    ['何も無ければ残る', (w) => w, [['bake', 2, 2, 1]]],
    ['計画が替わる', (w) => w.plan(BOSS, { owner: BAKERY, steps: [offer('quarry', { start_minute: 600 })] }), [['quarry', 1, 2, 1]]],
    ['計画が終わる', (w) => w.command(BOSS, 'plan.cancel', { owner: BAKERY }), []],
    ['代行に任せる', (w) => w.give(BAKERY, 'NAT', -1), []],
  ])('まだ決まらない求人: %s', (_, change, jobs) => {
    const w = planned({ owner: BAKERY, steps: [offer('bake', { openings: 2 })], guards: [guard(poor('25000'), 'fallback')] }, BOSS).advance(at(1, 10));
    expect(jobsOf(goTo(change(w), at(2, 0)))).toEqual(jobs);
  });

  it('手で出した求人は、計画が替わっても残る', () => {
    const w = planned({ owner: BAKERY, steps: [buy('material', 1)] }, BOSS).advance(at(1, 5));
    w.command(BOSS, 'job.offer', { employer: BAKERY, work: 'bake', hourly_wage: '100', slots: 16, start_day: 3, start_minute: 540, days: 5, openings: 1 }).command(BOSS, 'plan.cancel', { owner: BAKERY });
    expect(jobsOf(goTo(w, at(2, 1)))).toEqual([['bake', 1, 3, 5]]);
  });

  it('許しの要る高い賃金の求人は出さずに知らせ、ほかの手順は続ける', () => {
    const r = goTo(bakery([offer('bake', { hourly_wage: '151' }), offer('bake', { hourly_wage: '150', start_minute: 600 })]), at(1, 0));
    expect(jobsOf(r)).toEqual([['bake', 1, 1, 1]]);
    expect(of(r, 'plan.step_skipped').map((e) => [e.owner, e.step, e.reason])).toEqual([[BAKERY, 'offer_job', 'RULE_VIOLATION']]);
  });

  it('季節の最後の日の、収穫の後まで掛かる畑仕事は頼まない', () => {
    const w = fed(new Town(), 26);
    w.plan(BOSS, { owner: BAKERY, until: 35, steps: [offer('farm', { start_minute: 1080, days: 3 }), offer('farm', { start_minute: 960, days: 3 }), offer('bake', { start_minute: 1080, days: 3 })] });
    const wanted = (day: number) => jobsOf(goTo(fed(w, day), at(day, 23))).map((j) => j.slice(0, 1).concat(j.slice(2)).join(' ')).sort();
    expect(wanted(27)).toEqual(['bake 28 3', 'farm 28 1', 'farm 28 3']);
    expect(wanted(28)).toEqual(['bake 29 3', 'farm 29 3']);
    expect(wanted(29)).toEqual(['bake 30 3', 'farm 30 3', 'farm 30 3']);
  });

  const applied = (r: Run, n = P) => r.rt.state.labor.applications[per(n)] ?? [];
  it('応募は計画と一緒に始まり、替わり、終わる', () => {
    const wish = (work: string) => ({ wish: { work, employer: null, min_hourly_wage: null, start_between: null } });
    const w = planned({ steps: [seek(), buy('wheat', 1, '100'), seek({ work: 'quarry' })] });
    expect(applied(go(w))).toEqual([]);
    expect(applied(goTo(w, at(1, 0)))).toEqual([wish('bake'), wish('quarry')]);
    w.advance(at(1, 5)).plan(P, { steps: [seek({ work: 'farm' })] });
    expect(applied(goTo(w, at(2, 0)))).toEqual([wish('farm')]);
    const r = goTo(w.command(P, 'plan.cancel'), at(3, 0));
    expect(applied(r)).toEqual([]);
  });

  it('手の応募はその日だけ計画に勝つ。計画に応募が無ければ残る', () => {
    const w = planned({ steps: [seek()], until: 2 }).advance(at(1, 5)).command(P, 'job.apply', { applications: [{ wish: { work: 'farm' } }] });
    const works = (r: Run) => applied(r).map((a) => ('wish' in a ? a.wish.work : null));
    expect(works(goTo(w, at(1, 23)))).toEqual(['farm']);
    expect(works(goTo(w, at(2, 0)))).toEqual(['bake']);
    w.command(P, 'job.apply', { applications: [{ wish: { work: 'farm' } }] });
    expect(works(goTo(w, at(3, 0)))).toEqual(['farm']);
  });

  it('計画の応募は 1 度だけ出し、同じ物を毎日は出し直さない', () => {
    const r = goTo(planned({ steps: [seek(), seek({ start_between: [540, 600] })] }), at(4, 0));
    expect(of(r, 'job.applied').map((e) => e.at)).toEqual([at(1, 0)]);
  });

  it('決まらなかった理由は、求人ごとに 1 度だけ、応募した本人に知らせる', () => {
    const w = planned({ owner: BAKERY, steps: [offer('bake')] }, BOSS).plan(P, { steps: [seek()] }).plan(Q, { steps: [seek()] });
    const r = goTo(w, at(1, 8, 40));
    const told = r.events.filter((e) => e.type === 'job.not_matched@1');
    const [winner] = staff(r);
    const loser = [per(P), per(Q)].find((id) => id !== winner);
    expect(told.map((e) => [e.game_time, e.visibility, e.data['person_id'], (e.data['jobs'] as unknown[]).length])).toEqual([[at(1, 0, 30), `self:${loser}`, loser, 1]]);
  });

  it('まだ機会のある求人の理由は言わず、最後の照合の時に言う', () => {
    const w = planned({ owner: BAKERY, steps: [offer('bake')] }, BOSS).plan(P, { steps: [seek()] }).give(BAKERY, 'NAT', -24_900);
    const r = goTo(w, at(1, 8, 40));
    expect(of(r, 'job.not_matched').map((e) => [e.at, e.jobs.length])).toEqual([[at(1, 8, 30), 1]]);
    expect(staff(r)).toEqual([]);
  });
});

describe('計画の生産', () => {
  const made = (r: Run) => of(r, 'plan.actual_recorded').filter((e) => e.step === 'produce:bake_bread').map((e) => e.qty);
  const produceStep = (qty_per_day: number) => ({ do: 'produce', recipe: 'bake_bread', qty_per_day });

  it.each<[string, object[], number[]]>([
    ['1 日の数で止まる', [offer('bake'), produceStep(10)], [10]],
    ['数が多ければ、働いた分', [offer('bake'), produceStep(17)], [16]],
  ])('%s', (_, steps, qty) => {
    expect(made(goTo(bakery(steps), at(1, 14)))).toEqual(qty);
  });

  it('同じ日の 2 人は、合わせて 1 日の数まで', () => {
    // 2 人目は 1 人目の途中に始まり、3 人目は 1 人目の後に始まる
    const steps = [540, 600, 840].map((start_minute) => offer('bake', { start_minute, slots: 8 }));
    const w = planned({ owner: BAKERY, steps: [...steps, produceStep(13)] }, BOSS).give(BAKERY, 'wheat', 100);
    for (const n of [P, Q, 4]) w.plan(n, { steps: [seek()] });
    const r = goTo(w, at(1, 20));
    expect(made(r)).toEqual([8, 5]);
    expect(goTo(w, at(2, 0)).rt.state.plans.past7[BAKERY]).toEqual({ 'produce:bake_bread': { 1: { planned: 13, done: 13 } } });
  });

  it('ほかの事業体の炉の分は引かない', () => {
    const w = bakery([offer('bake'), produceStep(10)]).do(['org', QUARRY, { manager: per(Q) }]).plan(Q, { owner: QUARRY, steps: [produceStep(20)] });
    const ctx = { state: goTo(w, at(1, 11)).rt.state } as Ctx;
    expect([BAKERY, QUARRY].map((org) => leftToMake(ctx, org, 'bake_bread', 1))).toEqual([0, 20]);
  });

  it('手で雇った人が焼いた分も、計画の生産に数える', () => {
    const w = planned({ steps: [seek()] }).give(BAKERY, 'wheat', 100).plan(BOSS, { owner: BAKERY, steps: [produceStep(10)] });
    w.advance(at(1, 0, 10)).command(BOSS, 'job.offer', { employer: BAKERY, work: 'bake', hourly_wage: '100', slots: 16, start_day: 1, start_minute: 540, days: 1, openings: 1 });
    expect(made(goTo(w, at(1, 14)))).toEqual([10]);
  });

  it('生産を止めている間は焼かないが、賃金は払う', () => {
    const w = bakery([offer('bake'), produceStep(10)], { guards: [guard(poor('25000'), 'pause_production')] }).give(BAKERY, 'NAT', -1);
    const before = goTo(w, at(1, 1));
    const r = goTo(w, at(1, 14));
    expect([made(r), has(r, 'NAT', BAKERY) - has(before, 'NAT', BAKERY)]).toEqual([[], -400]);
    expect(goTo(w, at(2, 0)).rt.state.plans.past7[BAKERY]).toEqual({ 'produce:bake_bread': { 1: { planned: 10, done: 0 } } });
  });

  it('代行に任せた後は、計画の生産の数に縛られず、雇ってある人が働いた分だけ焼く', () => {
    const w = bakery([offer('bake'), produceStep(10)], { guards: [guard(poor('25000'), 'fallback')] }).advance(at(1, 5)).give(BAKERY, 'NAT', -1);
    const r = goTo(w, at(1, 14));
    expect([seat(r, BAKERY)?.substitute, made(r)]).toEqual([true, [16]]);
  });

  it('出来た物は、その場で売りに出る', () => {
    const w = bakery([offer('bake'), sell('bread', 90)]).give(BAKERY, 'bread', 10);
    const before = goTo(w, at(1, 12, 59));
    const r = goTo(w, at(1, 13));
    expect(open(r, BAKERY).slice(open(before, BAKERY).length)).toEqual([['sell:bread', 16]]);
  });

  it('石切りで出来た物は、石の売りに出る', () => {
    const w = new Town().do(['org', QUARRY, { manager: per(Q) }], ['give', QUARRY, 'NAT', 5000]).advance(at(0, 5));
    w.plan(Q, { owner: QUARRY, steps: [offer('quarry'), sell('material', 9000), sell('bread', 90)] }).plan(P, { steps: [seek({ work: 'quarry' })] });
    const r = goTo(w, at(1, 13));
    const placed = of(r, 'market.order_placed').filter((e) => e.at === at(1, 13)).map((e) => [e.order.origin.step, e.order.left]);
    expect(placed).toEqual([['sell:material', Math.floor(16 / rules.economy.production.quarry.slots)]]);
  });

  it.each<[string, object[], PlanInput, [string, number], string[]]>([
    ['ほかの財の売りは', [sell('bread', 90), sell('material', 9000)], {}, ['material', 5], ['sell:bread']],
    ['ほかの財の買いは', [sell('bread', 90), buy('material', 5)], { min_cash: '25000' }, ['NAT', 3000], ['sell:bread']],
    ['同じ財の買いも', [buy('bread', 5)], { min_cash: '25000' }, ['NAT', 3000], []],
  ])('出来た時に出すのは、その財の売りだけ。%s次の見回りを待つ', (_, steps, more, [asset, n], now) => {
    const w = bakery([offer('bake'), ...steps], more).advance(at(1, 12, 50)).give(BAKERY, asset, n);
    const r = goTo(w, at(1, 13, 50));
    const placed = (minute: number) => of(r, 'market.order_placed').filter((e) => e.at === minute && e.order.owner === BAKERY).map((e) => e.order.origin.step);
    expect([made(r), placed(at(1, 13)), placed(at(1, 13, 45)).length]).toEqual([[16], now, 1]);
  });

  it('畑: 計画の区画の数だけ種をまき、世話を数える', () => {
    const w = new Town().do(['org', FARM, { manager: per(Q) }]);
    w.plan(Q, { owner: FARM, steps: [offer('farm'), { do: 'sow', parcels: 2 }, { do: 'tend', slots_per_day: 4 }] }).plan(P, { steps: [seek({ work: 'farm' })] });
    const r = goTo(w, at(2, 0));
    const mine = Object.values(r.rt.state.land.parcels).filter((p) => p.holder === FARM);
    expect([mine.length > 2, mine.filter((p) => p.crop).length]).toEqual([true, 2]);
    const past = r.rt.state.plans.past7[FARM];
    expect(past?.['sow']).toEqual({ 1: { planned: 2, done: 2 } });
    expect(past?.['tend']?.[1]).toEqual({ planned: 4, done: of(r, 'plan.actual_recorded').find((e) => e.step === 'tend')?.qty });
    expect(goTo(w, at(3, 0)).rt.state.plans.past7[FARM]?.['sow']).toEqual({ 1: { planned: 2, done: 2 } });
  });
});

describe('日ごとの実績', () => {
  const past = (r: Run, owner = per(P)) => r.rt.state.plans.past7[owner] ?? {};
  it.each<[string, object, object | undefined]>([
    ['買う数', buy('material', 3), { planned: 3, done: 0 }],
    ['持ちたい数との差', buy('wheat', { target_stock: 44, max_qty_per_day: 9 }, '100'), { planned: 4, done: 0 }],
    ['1 日の上限', buy('wheat', { target_stock: 60, max_qty_per_day: 9 }, '100'), { planned: 9, done: 0 }],
    ['もう持っている', buy('wheat', { target_stock: 30, max_qty_per_day: 9 }, '100'), undefined],
    ['売る数', sell('material', 2), { planned: 2, done: 0 }],
    ['区画が無い人の種まき', { do: 'sow', parcels: 2 }, undefined],
    ['作物が無い人の世話', { do: 'tend', slots_per_day: 2 }, undefined],
    ['応募', seek(), undefined],
  ])('%s', (_, step, figures) => {
    const r = goTo(planned({ steps: [step] }), at(2, 0));
    expect(Object.values(past(r))[0]).toEqual(figures && { 1: figures });
    expect(of(r, 'plan.day_closed').length).toBe(figures ? 1 : 0);
  });

  it('買えた分は、持ちたい数の計画にも入る', () => {
    const w = planned({ steps: [buy('material', { target_stock: 5, max_qty_per_day: 9 })] }).give(per(Q), 'material', 2);
    w.advance(at(1, 0)).order(Q, 'sell', 'material', 2);
    expect(past(goTo(w, at(2, 0)))).toEqual({ 'buy:material': { 1: { planned: 5, done: 2 } } });
  });

  it('買えた後に、ほかから届いて余っても、買えた分は計画どおり', () => {
    const w = planned({ steps: [buy('material', { target_stock: 5, max_qty_per_day: 9 })] }).give(per(Q), 'material', 2);
    w.advance(at(1, 0)).order(Q, 'sell', 'material', 2).advance(at(1, 5)).give(per(P), 'material', 10);
    expect(past(goTo(w, at(2, 0)))).toEqual({ 'buy:material': { 1: { planned: 2, done: 2 } } });
  });

  it('種まきは、まける日だけ数える', () => {
    const w = new Town().do(['org', FARM, { manager: per(Q) }]).plan(Q, { owner: FARM, steps: [{ do: 'sow', parcels: 2 }] });
    expect(Object.keys(past(goTo(w, at(7, 0)), FARM)['sow'] ?? {})).toEqual(['1', '2', '3', '4']);
  });

  it('後から来た分は、計画のあった日に足す', () => {
    const w = planned({ steps: [buy('material', 4)] }).advance(at(1, 5)).do(['did', per(P), 'buy:material', 1, 1]).advance(at(2, 5));
    w.do(['did', per(P), 'buy:material', 1, 2], ['did', per(P), 'buy:wheat', 1, 3], ['did', per(P), 'buy:material', 2, 1]);
    const r = goTo(w, at(3, 0));
    expect(past(r)).toEqual({ 'buy:material': { 1: { planned: 4, done: 3 }, 2: { planned: 4, done: 1 } } });
    expect(r.rt.state.plans.actual).toEqual({});
  });

  it('代行が働いた日と、亡くなった日は数えない', () => {
    const w = alarm('fallback');
    expect(past(goTo(w, at(2, 0)))).toEqual({});
    expect(past(goTo(planned().advance(at(1, 5)).do(['die', P]), at(2, 0)))).toEqual({});
  });

  it('7 日だけ残る', () => {
    const w = fed(planned({ until: 14 }), 9);
    expect(Object.keys(past(go(w))['buy:material'] ?? {})).toEqual(['2', '3', '4', '5', '6', '7', '8']);
    expect(Object.keys(past(go(fed(w.command(P, 'plan.cancel'), 17))))).toEqual([]);
  });
});

describe('止めても、刻みを変えても同じ', () => {
  const TIMES: [number, number, string, object][] = [
    [at(0, 0, 1), OP, 'test.do', { steps: [['org', BAKERY, { manager: per(BOSS) }], ['give', per(P), 'wheat', 40], ['give', per(Q), 'material', 9], ['give', BAKERY, 'wheat', 100]] }],
    [at(0, 5), BOSS, 'plan.set', { owner: BAKERY, valid_until_day: 2, min_cash: '0', steps: [offer('bake', { openings: 2 }), { do: 'produce', recipe: 'bake_bread', qty_per_day: 20 }, sell('bread', 9)], guards: [guard({ if: 'worker_left' }), guard(poor('24700'), 'pause_production')] }],
    [at(0, 5), P, 'plan.set', { valid_until_day: 7, min_cash: '100', steps: [seek(), buy('material', 5), sell('wheat', 5)], guards: [guard(poor(), 'fallback'), guard({ if: 'job_lost' }), guard(LAW)] }],
    [at(1, 0, 10), Q, 'market.place', { orders: [{ market: 'material', side: 'sell', price: '190', qty: 3 }] }],
    [at(1, 5), OP, 'test.do', { steps: [['law', 'income_tax_bp'], ['give', per(P), 'NAT', -700]] }],
    [at(1, 6), P, 'task.answer', { task_id: 'tsk_10001', choice: 'continue' }],
    [at(1, 10), OP, 'test.do', { steps: [['give', per(P), 'NAT', 700]] }],
    [at(1, 12), P, 'plan.set', { valid_until_day: 5, min_cash: '0', steps: [buy('material', 2)], guards: [] }],
    [at(1, 13), BOSS, 'plan.cancel', { owner: BAKERY }],
  ];
  const scene = (): Script => {
    const s = new Script(townBody());
    for (const [minute, person, type, payload] of TIMES) s.advance(minute).command(person, type, payload);
    return s;
  };

  it('どこで止めても、記録から同じ所に戻る', () => {
    const s = scene();
    const r = goTo(s, at(2, 1, 50));
    expect(r.results.map((x) => x.error?.code ?? 'ok')).toEqual(TIMES.map(() => 'ok'));
    const seen = new Set(r.events.map((e) => e.type).filter((t) => /^(plan|task)\./.test(t)));
    expect([...seen].sort()).toEqual(
      ['plan.actual_recorded', 'plan.cancelled', 'plan.day_closed', 'plan.ended', 'plan.expiry_notice', 'plan.guard_cleared', 'plan.guard_tripped', 'plan.set', 'plan.started', 'plan.substitute_set', 'task.closed', 'task.opened'].map((t) => `${t}@1`),
    );
    expect(crashEverywhere(s.inputs, world)).toBe(r.txs.length);
    replayOnly(r, world);
  });

  it('時計の刻みが違っても同じ', () => {
    advanceShapes(townBody(), at(2, 1, 50), TIMES.map(([minute, person, type, payload]) => ({ at: minute, person, type, payload })), [37, 97, 1440], world);
  });
});

describe('壊れた記録を見つける', () => {
  const { rt } = run(new Script([{ name: 'P' }]).advance(0).inputs);
  const broken = (actual: object): string[] => {
    const state = decodeState(encodeState(rt.state)) as any;
    state.plans.actual = actual;
    return brokenInvariants({ ...rt, state } as typeof rt);
  };
  const one = (qty: number, amt: bigint, day = 0, step = 'buy:bread', owner = per(1)) => broken({ [owner]: { [step]: { [day]: { qty, amt } } } });

  it('正しい記録には何も言わない', () => {
    expect([one(1, 0n), one(2, 400n, -3, 'eat')]).toEqual([[], []]);
  });

  it('事業体と町も、実績の持ち主になれる', () => {
    const { rt: town } = run(new Script(townBody()).advance(0).inputs);
    const state = decodeState(encodeState(town.state)) as any;
    const did = { 'buy:wheat': { 0: { qty: 1, amt: 150n } } };
    state.plans.actual = { org_10001: did, [state.gov.town.id]: did };
    expect(brokenInvariants({ ...town, state } as typeof town)).toEqual([]);
  });

  it.each<[string, string[], string]>([
    ['居ない持ち主', one(1, 0n, 0, 'buy:bread', 'per_990001'), 'plans: per_990001 did something, but does not exist'],
    ['手順でない名前', one(1, 0n, 0, 'Buy bread'), 'plans: Buy bread is not the name of a step'],
    ['先の日', one(1, 0n, 1), `plans: ${per(1)} did 1 for 0 on day 1`],
    ['0 個', one(0, 5n), `plans: ${per(1)} did 0 for 5 on day 0`],
    ['負の額', one(1, -5n), `plans: ${per(1)} did 1 for -5 on day 0`],
    ['数えられない数', one(2 ** 53, 5n), `plans: ${per(1)} did ${2 ** 53} for 5 on day 0`],
  ])('%s', (_, found, message) => {
    expect(found).toEqual([message]);
  });

  // 法律の歯止めで聞いている計画と、答えの済んだタスク
  const asked = () => go(reply(planned({ guards: [guard(LAW), guard(LAW, 'pause_buys')] }).advance(at(1, 5)).do(['law', 'sales_tax_bp']), 'continue')).rt;
  const [first, second] = ['tsk_10001', 'tsk_20001'] as const;
  const [me, today] = [per(P), 1];
  it.each<[string, (own: any, state: any) => void, string]>([
    ['何も言わない席', (own) => (own.seats[per(Q)] = { current: null, next: null, substitute: false, tripped: {} }), `plans: the seat of ${per(Q)} says nothing`],
    ['ほかの人の計画', (own) => (own.seats[me].next = { ...own.seats[me].current, id: 'plan_990001', owner: per(Q) }), `plans: plan_990001 of ${per(Q)} is stored as of ${me}`],
    ['無い歯止め', (own) => (own.seats[me].tripped[2] = { since: 0 }), `plans: ${me} has no guard 2`],
    ['名前の違うタスク', (own) => (own.tasks[second].id = 'tsk_990001'), `plans: tsk_990001 is stored as ${second}`],
    ['結果の無い終わり', (own) => (own.tasks[second].outcome = null), `plans: ${second} is closed with the outcome null`],
    ['日の無い終わり', (own) => (own.tasks[second].closed_day = null), `plans: ${second} is closed with the outcome answered`],
    ['開いたままの結果', (own) => (own.tasks[first].outcome = 'answered'), `plans: ${first} is open with the outcome answered`],
    ['期限の無いタスク', (own) => (own.tasks[first].deadline_no = 990_001), `plans: ${first} has no deadline`],
    ['ほかの期限', (own, state) => (state.schedule.uptime[own.tasks[first].deadline_no].ref = second), `plans: ${first} has no deadline`],
    ['終わったタスクの期限', (own) => Object.assign(own.tasks[first], { status: 'closed', outcome: 'answered', closed_day: today }), `is about ${first}, which does not expect it`],
    ['前の版の計画のタスク', (own) => (own.tasks[first].plan.version = 9), `plans: ${first} is about a plan that is over`],
    ['ほかの計画のタスク', (own) => (own.tasks[first].plan.id = 'plan_990001'), `plans: ${first} is about a plan that is over`],
    ['終わらない日の実績', (own) => (own.past7 = { [me]: { sow: { [today]: { planned: 1, done: 0 } } } }), `plans: ${me} did 0 of 1 of sow on day ${today}`],
    ['計画の無い実績', (own) => (own.past7 = { [me]: { sow: { 0: { planned: 0, done: 0 } } } }), `plans: ${me} did 0 of 0 of sow on day 0`],
    ['負の実績', (own) => (own.past7 = { [me]: { sow: { 0: { planned: 1, done: -1 } } } }), `plans: ${me} did -1 of 1 of sow on day 0`],
  ])('%s', (_, harm, message) => {
    const rt = asked();
    const state = decodeState(encodeState(rt.state)) as any;
    harm(state.plans, state);
    expect(brokenInvariants({ ...rt, state } as typeof rt).join('\n')).toContain(message);
  });
});
