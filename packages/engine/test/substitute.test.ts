// 計画の無い日の代行: 個人の既定の暮らしと、事業体 3 種（time.md §5.3）。規則どおりの最初の町で見る。
import { EXT, qtyToAmt, type LedgerOp } from '@ai-nation/ledger';
import { splitProxyWork } from '@ai-nation/rules';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { appliesByDefault } from '../src/flows/shared/living.ts';
import { offerShifts, proxyLeftToMake, proxySellNew, runProxy } from '../src/flows/shared/proxy.ts';
import { brokenInvariants, engineParts } from '../src/index.ts';
import { visibleTo } from '../src/kernel/commands.ts';
import { accept, defineCommand, type Ctx, type Flow } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import { enactLaw } from '../src/state/gov.ts';
import { closeJob, labor } from '../src/state/labor.ts';
import { land } from '../src/state/land.ts';
import { closeOrders } from '../src/state/market.ts';
import { dissolveOrg, orgs } from '../src/state/orgs.ts';
import { die, people } from '../src/state/people.ts';
import { production } from '../src/state/production.ts';
import { advanceShapes, at, crashEverywhere, DAY, options, per, replayOnly, rules, run, Script, townBody, type Run } from './harness.ts';

const [FARM, BAKERY, QUARRY, TOWN] = ['org_10001', 'org_20001', 'org_30001', 'gov_10001'];
/** 経営者、見る人、もう 1 人、試験の手を使うだけの人。 */
const [BOSS, P, Q, OP] = [1, 2, 3, 30];

const accountOf = (ctx: Ctx, owner: string): string => ctx.ledger.accountOf(owner) as string;
let leftToMake: number | undefined;
const DOES: Record<string, (ctx: Ctx, ...args: any[]) => unknown> = {
  /** 在庫やお金をちょうど `n` にする（予約の無い分）。パンは今日焼いた物。 */
  set: (ctx, owner, asset, n) => {
    const acc = accountOf(ctx, owner);
    const lot = asset === 'bread' ? `bread:${Math.floor(ctx.now / DAY)}` : asset;
    const amt = (asset === 'NAT' ? BigInt(n) : qtyToAmt(n)) - ctx.ledger.available(acc, lot);
    if (amt === 0n) return;
    const from = asset === 'NAT' ? accountOf(ctx, TOWN) : amt > 0n ? EXT.produce : EXT.consume;
    const ledger: LedgerOp[] = [{ op: 'post', asset: lot, legs: [[from, `${-amt}`], [acc, `${amt}`]] }];
    ctx.emit({ type: 'test.noted@1', visibility: 'admin', data: {}, ledger });
  },
  /** 出ている注文と求人を全部片付ける。 */
  clear: (ctx) => {
    closeOrders(ctx, Object.keys(ctx.state.market.orders), 'expired');
    for (const id of Object.keys(ctx.state.labor.jobs)) closeJob(ctx, id, 'withdrawn');
  },
  die: (ctx, ...ns) => ns.forEach((n) => die(ctx, per(n), 'starvation')),
  enact: (ctx, topic, value, day) => enactLaw(ctx, 'bill_990001', { topic, value }, day),
  org: (ctx, org, more) => ctx.emit({ type: 'test.org@1', visibility: 'admin', data: { org, more } }),
  /** 前の日までに、この時給でたくさん払った事にする（町の中央値になる）。 */
  paid: (ctx, wage) => ctx.emit({ type: 'test.paid@1', visibility: 'admin', data: { wage } }),
  dissolve: (ctx, org) => dissolveOrg(ctx, org),
  proxy: (ctx, owner) => runProxy(ctx, owner),
  sellNew: (ctx, owner, good) => proxySellNew(ctx, owner, good),
  /** 何も植えていない区画を持たせる。 */
  field: (ctx, id, holder) => ctx.emit({ type: 'land.leased@1', visibility: 'public', data: { parcel_id: id, holder } }),
  /** 区画の種を取り分けておく。 */
  seed: (ctx, id, holder) => {
    const hold = ctx.peek('hld');
    const ledger: LedgerOp[] = [{ op: 'hold', id: hold, acc: accountOf(ctx, holder), asset: 'wheat', amt: `${qtyToAmt(15)}`, purpose: 'seed', ref: id }];
    ctx.emit({ type: 'test.seed@1', visibility: 'admin', data: { id, hold }, ledger, alloc: [hold] });
  },
  /** 設備が 1 日に作れる数を変える。 */
  cap: (ctx, owner, cap) => ctx.emit({ type: 'test.cap@1', visibility: 'admin', data: { owner, cap } }),
  /** 求人を 1 つ取り下げる。 */
  withdraw: (ctx, org) => {
    const o = Object.values(ctx.state.labor.jobs).find((x) => x.job.employer === org);
    if (o) closeJob(ctx, o.id, 'withdrawn');
  },
  /** `org` に雇われていない人を、町に `n` 人が残るまで減らす。 */
  leave: (ctx, org, n) => {
    const hired = new Set(Object.values(ctx.state.labor.contracts).filter((c) => c.employer === org).map((c) => c.person));
    const alive = [...ctx.derived.people.ids];
    for (const id of alive.filter((x) => !hired.has(x) && x !== per(OP)).slice(0, alive.length - n)) die(ctx, id, 'starvation');
  },
  /** 窯に入っているのが `runs`（持ち主・作る物・数）だけなら、パン屋の代行はあといくつ焼くか。 */
  left: (ctx, runs: unknown[][]) => {
    const made = Object.fromEntries(runs.map(([owner, recipe, qty], i) => [`run_${i}`, { owner, recipe, qty }]));
    const production = { ...ctx.state.production, runs: made };
    leftToMake = proxyLeftToMake({ ...ctx, state: { ...ctx.state, production } } as any, BAKERY, 'bake_bread', Math.floor(ctx.now / DAY));
  },
  /** 代行の求人を、賃金 100・雇い主の口座からで出す。 */
  shifts: (ctx, work, n) => offerShifts(ctx, { payer: accountOf(ctx, work.employer), hourly_wage: 100n, step: 'x', public_works: false, ...work }, n),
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
const changed = (own: any, { data: { org, more } }: any): void => {
  const approvals = more.approvals?.map((a: any) => ({ ...a, hourly_wage: BigInt(a.hourly_wage) }));
  Object.assign(own.orgs[org], structuredClone(more), approvals && { approvals });
};
const capped = (own: any, { data }: any): void => {
  for (const f of Object.values<any>(own.facilities)) if (f.owner === data.owner) f.cap_per_day = data.cap;
};
const world = options({
  registry: buildRegistry({
    ...parts,
    modules: parts.modules.map((m) => {
      if (m === orgs) return { ...orgs, appliers: { ...orgs.appliers, 'test.org@1': changed } };
      if (m === labor) return { ...labor, appliers: { ...labor.appliers, 'test.paid@1': (own: any, e: any) => (own.paid7[0] = { [e.data.wage]: 1_000_000 }) } };
      if (m === land) return { ...land, appliers: { ...land.appliers, 'test.seed@1': (own: any, e: any) => (own.parcels[e.data.id].seed_hold = e.data.hold) } };
      if (m === production) return { ...production, appliers: { ...production.appliers, 'test.cap@1': capped } };
      return m === people ? { ...people, appliers: { ...people.appliers, 'test.noted@1': () => {} } } : m;
    }) as typeof parts.modules,
    flows: [...parts.flows, tester],
  }),
});

interface PlanInput {
  owner?: string;
  steps: object[];
  guards?: object[];
  until?: number;
}
const buy = (good: string, qty_per_day: number, limit_price = '200') => ({ do: 'buy', good, amount: { qty_per_day }, limit_price });
const sell = (good: string, qty_per_day: number, limit_price = '200') => ({ do: 'sell', good, qty_per_day, keep: 0, limit_price });
const offer = (work: string, more: object = {}) => ({ do: 'offer_job', work, hourly_wage: '100', slots: 8, openings: 1, days: 1, start_minute: 540, ...more });
const hire = (employer: string, work: string, day: number, more: object = {}) => ({ employer, work, hourly_wage: '100', start_day: day, start_minute: 540, slots: 8, days: 1, openings: 1, ...more });
const POOR = (amount: string) => ({ when: { if: 'cash_below', amount }, then: 'fallback' });

/** 1 番が製パンの経営者。計画は無い。 */
class Town extends Script {
  constructor(...first: unknown[][]) {
    super(townBody());
    this.advance(0);
    if (first.length) this.do(...first);
  }
  do(...steps: unknown[][]): this {
    return this.command(OP, 'test.do', { steps });
  }
  plan(n: number, { guards = [], until = 7, ...more }: PlanInput): this {
    return this.command(n, 'plan.set', { ...more, valid_until_day: until, min_cash: '0', guards });
  }
  order(n: number, side: 'buy' | 'sell', market: string, qty: number, price: string, owner = per(n)): this {
    return this.command(n, 'market.place', { owner, orders: [{ market, side, price, qty }] });
  }
}
const boss = (org = BAKERY): unknown[] => ['org', org, { manager: per(BOSS) }];
const go = (s: Script, to?: number): Run => {
  const r = run((to === undefined ? s : s.advance(to)).inputs, world);
  expect(brokenInvariants(r.rt)).toEqual([]);
  return r;
};
/** 命令が全部通った事も見る。 */
const ok = (r: Run): Run => {
  expect(r.results.map((x) => x.error?.message ?? 'ok').filter((x) => x !== 'ok')).toEqual([]);
  return r;
};
const of = (r: Run, type: string): any[] => r.events.filter((e) => e.type === `${type}@1`).map((e) => ({ at: e.game_time, visibility: e.visibility, ...(e.data as object) }));
type Row = readonly unknown[];
/** 出ている注文: 出した物・手順・指値・残り。 */
const open = (r: Run, owner: string): Row[] =>
  Object.values(r.rt.state.market.orders).filter((o) => o.owner === owner).map((o) => [o.by, `${o.side}:${o.market}`, Number(o.limit), o.left]);
const jobs = (r: Run, owner: string) => Object.values(r.rt.state.labor.jobs).filter((o) => o.job.employer === owner);
/** 出ている求人の残りの枠。 */
const slots = (r: Run, owner: string, by = 'substitute'): number =>
  jobs(r, owner).filter((o) => o.by === by).reduce((n, { job }) => n + job.slots * (job.openings - job.filled), 0);
const accOf = ({ rt: { state } }: Run, owner: string): string => (state.people.persons[owner] ?? state.orgs.orgs[owner])?.acc as string;
const has = (r: Run, asset: string, owner: string): number => {
  const own = Object.entries(r.rt.state.ledger.balances[accOf(r, owner)] ?? {});
  const amt = own.reduce((sum, [name, n]) => (name.split(':')[0] === asset ? sum + n : sum), 0n);
  return Number(asset === 'NAT' ? amt : amt / qtyToAmt(1));
};
/** その日にした数。 */
const did = (r: Run, owner: string, step: string, day: number): number =>
  of(r, 'plan.actual_recorded').filter((e) => e.owner === owner && e.step === step && e.day === day).reduce((n, e) => n + e.qty, 0);
const PEOPLE = rules.economy.genesis.population;
const everybody = Array.from({ length: PEOPLE }, (_, i) => i + 1);
const noBread = everybody.map((n) => ['set', per(n), 'bread', 0]);

describe('事業体の求人', () => {
  it('町の最初の日の 00:00 に、農業と建材の 1 日分を短い勤務に割って出す', () => {
    const r = go(new Town());
    const shape = (org: string) => jobs(r, org).map(({ job: j }) => ({ start_minute: j.start_minute, slots: j.slots, openings: j.openings }));
    const parcels = Object.values(r.rt.state.land.parcels).filter((p) => p.holder === FARM).length;
    expect(shape(FARM)).toEqual(splitProxyWork(parcels * 16, 'other', rules));
    expect(shape(QUARRY)).toEqual(splitProxyWork(16, 'other', rules));
    // 小麦がまだ無いパン屋は出さない
    expect(shape(BAKERY)).toEqual([]);
    for (const [org, work, step] of [[FARM, 'farm', 'tend'], [QUARRY, 'quarry', 'produce:quarry']]) {
      for (const o of jobs(r, org as string)) {
        expect(o).toMatchObject({ work, by: 'substitute', origin: { owner: org, step, day: 0 } });
        expect(o.job).toMatchObject({ rule: 'spread', payer: accOf(r, org as string), public_works: false, hourly_wage: 100n, start_day: 0, days: 1 });
      }
    }
  });

  it('パン屋は、町の 1 日分を 04:00〜09:00 の開始で', () => {
    const r = go(new Town(['set', BAKERY, 'wheat', 100]), at(1, 0));
    expect(jobs(r, BAKERY).map(({ job: j }) => ({ start_minute: j.start_minute, slots: j.slots, openings: j.openings }))).toEqual(splitProxyWork(PEOPLE, 'bake', rules));
    expect(jobs(r, BAKERY)[0]).toMatchObject({ work: 'bake', origin: { step: 'produce:bake_bread', day: 1 } });
  });

  it('小麦の分・設備の分・生きている人の分より多くは焼かない', () => {
    const at1 = (...steps: unknown[][]) => slots(go(new Town(['clear'], ['set', BAKERY, 'wheat', 100], ...steps), at(1, 0)), BAKERY);
    expect(at1(['set', BAKERY, 'wheat', 7])).toBe(7);
    expect(at1(['die', 11, 12, 13])).toBe(PEOPLE - 3);
    expect(at1(['cap', BAKERY, 20])).toBe(20);
  });

  it('売れ残りがあれば、今夜 1 日分が残る所までしか焼かない', () => {
    const at1 = (bread: number) => slots(go(new Town(['clear']).advance(at(0, 23)).do(['set', BAKERY, 'wheat', 100], ['set', BAKERY, 'bread', bread]), at(1, 0)), BAKERY);
    expect([0, PEOPLE, PEOPLE + 1, 2 * PEOPLE - 1, 2 * PEOPLE, 3 * PEOPLE].map(at1)).toEqual([PEOPLE, PEOPLE, PEOPLE - 1, 1, 0, 0]);
  });

  it('自分の窯で焼いている途中のパンも、もうある分に数える', () => {
    // 売れ残りが 1 日分あるので、あと 1 日分まで
    const left = (...runs: unknown[][]) => {
      go(new Town(['clear'], ['set', BAKERY, 'bread', PEOPLE], ['left', runs]));
      return leftToMake;
    };
    expect(left()).toBe(PEOPLE);
    expect(left([BAKERY, 'bake_bread', 4], [BAKERY, 'bake_bread', 3])).toBe(PEOPLE - 7);
    expect(left([TOWN, 'bake_bread', 4])).toBe(PEOPLE);
    expect(left([BAKERY, 'quarry', 4])).toBe(PEOPLE);
  });

  it('焼いている間も、売れた後も、その日に焼く数は変わらない', () => {
    for (const extra of [0, 10]) {
      const w = new Town().advance(at(0, 23)).do(['set', BAKERY, 'wheat', 100], ['set', BAKERY, 'bread', PEOPLE + extra], ...noBread);
      for (let minute = at(1, 0, 20); minute < at(1, 12); minute += 30) w.advance(minute).do(['proxy', BAKERY]);
      const r = go(w, at(1, 23));
      expect(did(r, BAKERY, 'sell:bread', 1)).toBeGreaterThan(0);
      expect([extra, did(r, BAKERY, 'produce:bake_bread', 1)]).toEqual([extra, PEOPLE - extra]);
    }
  }, 60_000);

  it('最低賃金が高ければ、それを払う', () => {
    const r = go(new Town(['enact', 'minimum_hourly_wage', '120', 1]), at(1, 0));
    expect(new Set(jobs(r, QUARRY).map((o) => o.job.hourly_wage))).toEqual(new Set([120n]));
    const low = go(new Town(['enact', 'minimum_hourly_wage', '80', 1]), at(1, 0));
    expect(new Set(jobs(low, QUARRY).map((o) => o.job.hourly_wage))).toEqual(new Set([100n]));
  });

  it('総会の承認が要る高さの賃金になれば、求人は出さずに知らせる', () => {
    // 代行の払う 100 が、中央値の 150% まで
    const at1 = (median: number, more: object = {}, minimum = '1') =>
      go(new Town(['clear'], ['paid', median], ['org', QUARRY, more], ['enact', 'minimum_hourly_wage', minimum, 1]), at(1, 0));
    const told = (r: Run) => of(r, 'plan.step_skipped').filter((e) => e.owner === QUARRY && e.at === DAY).map((e) => [e.step, e.reason]);
    const seen = (r: Run) => [slots(r, QUARRY), told(r)];
    expect(seen(at1(67))).toEqual([16, []]);
    expect(seen(at1(66))).toEqual([0, [['produce:quarry', 'RULE_VIOLATION']]]);
    expect(seen(at1(66, { approvals: [{ person: null, hourly_wage: '100', until_day: 9 }] }))).toEqual([16, []]);
    // 法の最低賃金なら、承認は要らない
    expect(seen(at1(66, {}, '99'))).toEqual([0, [['produce:quarry', 'RULE_VIOLATION']]]);
    expect(seen(at1(66, {}, '400'))).toEqual([16, []]);
  });

  it('一部だけの計画があっても、残りの代行は 00:00 に 1 度だけ', () => {
    const w = new Town(['clear'], boss(QUARRY), ['paid', 66]).advance(at(0, 5));
    const r = ok(go(w.plan(BOSS, { owner: QUARRY, steps: [sell('material', 1)] }), at(1, 0)));
    expect(r.rt.state.plans.seats[QUARRY]?.current).toBeTruthy();
    expect(of(r, 'plan.step_skipped').filter((e) => e.owner === QUARRY && e.at === DAY && e.step === 'produce:quarry').length).toBe(1);
  });

  it('もう出ている分・決まった分・済んだ分は、もう出さない', () => {
    const w = new Town(['set', BAKERY, 'wheat', 200], ['set', QUARRY, 'material', 0]);
    for (const [day, hour, minute] of [[1, 0, 1], [1, 5, 10], [1, 6, 10], [1, 8, 40], [1, 13, 10], [1, 18, 0]] as const) {
      w.advance(at(day, hour, minute));
      const before = go(w);
      const again = go(w.do(['proxy', FARM], ['proxy', BAKERY], ['proxy', QUARRY]));
      for (const org of [FARM, BAKERY, QUARRY]) expect([hour, org, jobs(again, org).length]).toEqual([hour, org, jobs(before, org).length]);
    }
  }, 60_000);

  it('空いた区画は、まける日に、種のある分だけ数える', () => {
    const FIELDS = ['par_990001', 'par_990002', 'par_990003'];
    const on = (day: number, ...more: unknown[][]) => {
      const w = new Town().advance(at(day, 0, 10)).do(...FIELDS.map((id) => ['field', id, FARM]), ['clear'], ['set', FARM, 'wheat', 100]);
      return go(w.do(...more, ['proxy', FARM]));
    };
    const base = slots(on(1, ['set', FARM, 'wheat', 0]), FARM);
    const sown = (r: Run) => Object.values(r.rt.state.land.parcels).filter((p) => p.holder === FARM && p.crop).length;
    const none = on(1);
    expect(sown(none)).toBeGreaterThan(0);
    expect(slots(none, FARM)).toBe(base + 3 * 16);
    expect(open(none, FARM)).toEqual([['substitute', 'sell:wheat', 150, 55]]);
    expect(slots(on(1, ['set', FARM, 'wheat', 29]), FARM)).toBe(base + 16);
    // 種を取り分けてある区画
    const ready = on(1, ['seed', FIELDS[0], FARM], ['set', FARM, 'wheat', 29]);
    expect(slots(ready, FARM)).toBe(base + 2 * 16);
    expect(open(on(1, ['seed', FIELDS[0], FARM]), FARM)).toEqual([['substitute', 'sell:wheat', 150, 55]]);
    // まける日が過ぎた後
    const late = on(rules.economy.production.farm.sow_window_days);
    expect(slots(late, FARM)).toBe(sown(late) * 16);
  }, 60_000);

  it('一部だけ決まった求人は残りの枠で数え、ほかの雇い主の仕事は数えない', () => {
    // 6 人だけの町: 農業の求人の多くは空いたまま
    const more = Array.from({ length: 12 }, (_, i) => ['field', `par_99${i + 1000}`, FARM]);
    const few = new Town(['leave', TOWN, 6], ['clear'], ...more, ['set', FARM, 'wheat', 400], ['proxy', FARM]).advance(at(0, 1));
    const before = go(few);
    expect(jobs(before, FARM).some(({ job }) => job.filled > 0)).toBe(true);
    expect(slots(go(few.do(['withdraw', FARM])), FARM)).toBeLessThan(slots(before, FARM));
    const after = go(few.do(['proxy', FARM]));
    expect(jobs(after, FARM).some(({ job }) => job.filled > 0)).toBe(true);
    expect(slots(after, FARM)).toBe(slots(before, FARM));

    const w = new Town(['clear'], ['shifts', { employer: TOWN, work: 'farm' }, 8]).advance(at(0, 1));
    expect(Object.values(go(w).rt.state.labor.contracts).filter((c) => c.employer === TOWN).length).toBe(2);
    const r = go(w.do(['proxy', FARM]));
    expect(slots(r, FARM)).toBe(Object.values(r.rt.state.land.parcels).filter((p) => p.holder === FARM).length * 16);
  });

  it('過ぎた時刻の分は、次の照合の後に始まる勤務で出し、間に合わなければ出さない', () => {
    const starts = (work: string, hour: number, minute: number) => {
      const w = new Town().advance(at(1, hour, minute)).do(['shifts', { employer: TOWN, work }, 12]);
      return jobs(go(w), TOWN).map(({ job }) => [job.start_minute / 60, job.slots * job.openings]);
    };
    expect(starts('build', 1, 0)).toEqual([[7, 4], [11, 4], [15, 4]]);
    // 照合は毎時 30 分
    expect(starts('build', 11, 10)).toEqual([[12, 4], [12, 4], [15, 4]]);
    expect(starts('build', 11, 40)).toEqual([[13, 4], [13, 4], [15, 4]]);
    expect(starts('build', 17, 10)).toEqual([[18, 4], [18, 4], [18, 4]]);
    expect(starts('build', 17, 40)).toEqual([]);
    expect(starts('bake', 8, 10)).toEqual([[9, 4], [9, 4], [9, 4]]);
    expect(starts('bake', 8, 40)).toEqual([]);
  });
});

describe('事業体の売り買い', () => {
  it('焼き上がるたびに、町の 1 日分まで売る。売値は原価＋10% と参考価格の高い方', () => {
    const r = go(new Town(['set', BAKERY, 'wheat', 90]), at(1, 4, 0) + 90);
    const first = (x: Run) => of(x, 'market.order_placed').find((e) => e.order.owner === BAKERY && e.order.market === 'bread');
    expect(first(r)).toMatchObject({ at: at(1, 5), order: { by: 'substitute', side: 'sell', limit: '200' } });
    // 時給 148 なら 1 個に 150 + 37、その 10% 増し（端数は切り捨て）
    const dear = go(new Town(['set', BAKERY, 'wheat', 90], ['enact', 'minimum_hourly_wage', '148', 1]), at(1, 10));
    expect(first(dear)?.order.limit).toBe('205');
  });

  it('朝に残っていた在庫も売るが、1 日の分は超えない', () => {
    const r = go(new Town().advance(at(0, 23)).do(['set', BAKERY, 'bread', 50], ['set', QUARRY, 'material', 9]), at(1, 0));
    expect(open(r, BAKERY)).toContainEqual(['substitute', 'sell:bread', 200, PEOPLE]);
    expect(open(r, QUARRY)).toEqual([['substitute', 'sell:material', 150, 4]]);
    // その日の売れた分と出ている分の和
    const later = go(new Town().advance(at(0, 23)).do(['set', BAKERY, 'bread', 50], ['set', QUARRY, 'material', 9], ...noBread).advance(at(1, 23)));
    const out = (org: string, step: string) => open(later, org).filter(([, s]) => s === step).reduce((n, [, , , left]) => n + (left as number), 0);
    expect(did(later, BAKERY, 'sell:bread', 1)).toBeGreaterThan(0);
    expect(did(later, BAKERY, 'sell:bread', 1) + out(BAKERY, 'sell:bread')).toBe(PEOPLE);
    expect(did(later, QUARRY, 'sell:material', 1) + out(QUARRY, 'sell:material')).toBe(4);
  });

  it('農業は、まく分の種を残して小麦を参考価格で売る', () => {
    const r = go(new Town().advance(at(0, 23)).do(['clear'], ['set', FARM, 'wheat', 40]), at(1, 0));
    expect(open(r, FARM)).toEqual([['substitute', 'sell:wheat', 150, 40]]);
    // 0 日目の朝は、まだまいていない区画の種を数えない（別に取ってある）
    const first = go(new Town());
    const empty = Object.values(first.rt.state.land.parcels).filter((p) => p.holder === FARM && !p.crop);
    const needed = empty.filter((p) => p.seed_hold === null).length * 15;
    expect(open(first, FARM)).toEqual([['substitute', 'sell:wheat', 150, has(first, 'wheat', FARM) - needed - (empty.length * 15 - needed)]]);
  });

  it('パン屋は 3 日分まで小麦を買い、焼く人の賃金は残す', () => {
    const wheat = (nat: number, stock: number) =>
      open(go(new Town().advance(at(0, 23)).do(['set', BAKERY, 'NAT', nat], ['set', BAKERY, 'wheat', stock]), at(1, 0)), BAKERY).filter(([, step]) => step === 'buy:wheat');
    expect(wheat(50_000, 30)).toEqual([['substitute', 'buy:wheat', 165, 60]]);
    expect(wheat(50_000, 90)).toEqual([]);
    // 30 枠 = 750。残りの 1650 で 10 kg
    expect(wheat(2_400, 30)).toEqual([['substitute', 'buy:wheat', 165, 10]]);
    expect(wheat(750, 30)).toEqual([]);
    // もう出ている買いの分は、重ねて買わない
    const twice = new Town().advance(at(0, 23)).do(['set', BAKERY, 'NAT', 50_000], ['set', BAKERY, 'wheat', 30]).advance(at(1, 0)).do(['proxy', BAKERY]);
    expect(open(go(twice), BAKERY).filter(([, step]) => step === 'buy:wheat')).toEqual([['substitute', 'buy:wheat', 165, 60]]);
  });

  it('反対の側の手の注文は妨げにせず、断られたら知らせる', () => {
    const w = new Town(boss()).advance(at(0, 23)).do(['clear'], ['set', BAKERY, 'wheat', 30]);
    w.command(BOSS, 'market.place', { owner: BAKERY, orders: [{ market: 'wheat', side: 'sell', price: '290', qty: 1, days: 3 }] });
    const r = ok(go(w, at(1, 0)));
    expect(open(r, BAKERY).filter(([, step]) => String(step).endsWith('wheat'))).toEqual([['hand', 'sell:wheat', 290, 1]]);
    expect(of(r, 'plan.step_skipped').filter((e) => e.owner === BAKERY).map((e) => [e.step, e.reason])).toEqual([['buy:wheat', 'RULE_VIOLATION']]);
  });

  it('その日の競売がもう無ければ、注文は出さず、知らせもしない', () => {
    const late = (hour: number) => go(new Town().advance(at(1, hour, 10)).do(['clear'], ['set', FARM, 'wheat', 100], ['proxy', FARM]));
    const told = (r: Run) => of(r, 'plan.step_skipped').filter((e) => e.owner === FARM);
    expect([open(late(22), FARM).length, told(late(22))]).toEqual([1, []]);
    expect([open(late(23), FARM), told(late(23))]).toEqual([[], []]);
  });

  it('できた時に売るのは自分の品だけで、売りの計画があれば任せる', () => {
    const w = (...more: unknown[][]) => new Town(['clear'], ['set', BAKERY, 'wheat', 40], ['set', BAKERY, 'bread', 40], ...more);
    expect(open(go(w(['sellNew', BAKERY, 'bread'])), BAKERY)).toEqual([['substitute', 'sell:bread', 200, PEOPLE]]);
    expect(open(go(w(['sellNew', BAKERY, 'wheat'])), BAKERY)).toEqual([]);
    const planned = new Town(boss()).advance(at(0, 5)).plan(BOSS, { owner: BAKERY, steps: [sell('bread', 2)] });
    const r = ok(go(planned.advance(at(1, 0, 10)).do(['set', BAKERY, 'bread', 40], ['sellNew', BAKERY, 'bread'])));
    expect(open(r, BAKERY).filter(([by, step]) => by === 'substitute' && step === 'sell:bread')).toEqual([]);
  });

  it('在庫 0・お金 0 でも、断られた注文も壊れた物も残らない', () => {
    const none = [FARM, BAKERY, QUARRY].flatMap((org) => ['NAT', 'wheat', 'bread', 'material'].map((asset) => ['set', org, asset, 0]));
    const r = go(new Town().advance(at(0, 23, 59)).do(['clear'], ...none), at(1, 0));
    for (const org of [FARM, BAKERY, QUARRY]) expect(open(r, org)).toEqual([]);
    expect(slots(r, BAKERY)).toBe(0);
    expect(slots(r, QUARRY)).toBe(16);
    const end = go(new Town().advance(at(0, 23, 59)).do(['clear'], ...none), at(3, 0));
    for (const org of [FARM, BAKERY, QUARRY]) expect(has(end, 'NAT', org)).toBeGreaterThanOrEqual(0);
    expect(of(end, 'plan.step_skipped').filter((e) => e.owner.startsWith('org_'))).toEqual([]);
  });
});

describe('計画と代行', () => {
  const WHOLE = [offer('bake', { openings: 2, start_minute: 300 }), { do: 'produce', recipe: 'bake_bread', qty_per_day: 12 }, sell('bread', 12), buy('wheat', 5)];

  it('計画のある日と無い日が交互に来ても、その日の物だけが働く', () => {
    const w = new Town(boss(), ['set', BAKERY, 'wheat', 300]).advance(at(0, 5)).plan(BOSS, { owner: BAKERY, steps: WHOLE, until: 1 });
    w.advance(at(1, 0));
    const one = ok(go(w));
    expect([slots(one, BAKERY), slots(one, BAKERY, 'plan')]).toEqual([0, 16]);
    const two = go(w, at(2, 0));
    // 前の計画が今日の分に 16 枠を雇っている
    expect([slots(two, BAKERY), slots(two, BAKERY, 'plan')]).toEqual([PEOPLE - 16, 0]);
    expect(open(two, BAKERY).every(([by]) => by === 'substitute')).toBe(true);
    w.advance(at(2, 5)).plan(BOSS, { owner: BAKERY, steps: WHOLE, until: 3 });
    const three = ok(go(w, at(3, 0)));
    expect([slots(three, BAKERY), slots(three, BAKERY, 'plan')]).toEqual([0, 16]);
    expect(open(three, BAKERY).every(([by]) => by === 'plan')).toBe(true);
    const end = go(w, at(4, 0));
    const made = (day: number) => of(end, 'plan.actual_recorded').filter((e) => e.owner === BAKERY && e.step === 'produce:bake_bread' && e.day === day).reduce((n, e) => n + e.qty, 0);
    expect(made(1)).toBeLessThanOrEqual(12);
    expect(made(3)).toBeLessThanOrEqual(12);
    expect(made(2)).toBe(PEOPLE);
    expect(did(end, BAKERY, 'sell:bread', 1)).toBeLessThanOrEqual(12);
    expect(did(end, BAKERY, 'sell:bread', 2)).toBeLessThanOrEqual(PEOPLE);
  }, 60_000);

  it.each<[string, object[], boolean[]]>([
    ['売りだけの計画なら、作るのと買うのは代行', [sell('bread', 2)], [true, true, false]],
    ['買いだけの計画なら、作るのと売るのは代行', [buy('wheat', 2)], [true, false, true]],
    ['求人だけの計画でも、作るのは計画', [offer('help')], [false, true, true]],
  ])('%s', (_, steps, [make, purchase, sale]) => {
    const w = new Town(boss()).advance(at(0, 5)).plan(BOSS, { owner: BAKERY, steps }).advance(at(0, 23, 59)).do(['set', BAKERY, 'wheat', 40], ['set', BAKERY, 'bread', 40]);
    const r = ok(go(w, at(1, 0)));
    const mine = open(r, BAKERY).filter(([by]) => by === 'substitute').map(([, step]) => step);
    expect([slots(r, BAKERY) > 0, mine.includes('buy:wheat'), mine.includes('sell:bread')]).toEqual([make, purchase, sale]);
  });

  /** 1 日目の 05:30 にお金が減って代行へ、`back` の時に戻る。 */
  const paused = (): Town =>
    new Town(boss(), ['set', BAKERY, 'wheat', 300])
      .advance(at(0, 5))
      .plan(BOSS, { owner: BAKERY, steps: [...WHOLE, offer('bake', { start_minute: 1200 })], guards: [POOR('9000')] })
      .advance(at(0, 23, 59))
      .do(['set', BAKERY, 'NAT', 25_000], ['set', BAKERY, 'bread', PEOPLE], ...noBread)
      .advance(at(1, 5, 30))
      .do(['set', BAKERY, 'NAT', 6_000]);

  it('fallback に入ると、その日の実績から先を代行が続け、戻ると計画が残りを続ける', () => {
    const w = paused();
    const before = ok(go(w));
    expect(open(before, BAKERY).every(([by]) => by === 'plan')).toBe(true);
    const sold = did(before, BAKERY, 'sell:bread', 1);
    expect(sold).toBeGreaterThan(0);
    const on = go(w, at(1, 5, 45));
    expect(on.rt.state.plans.seats[BAKERY]?.substitute).toBe(true);
    const out = (r: Run) => open(r, BAKERY).filter(([, step]) => step === 'sell:bread').reduce((n, [, , , left]) => n + (left as number), 0);
    expect(open(on, BAKERY).every(([by]) => by === 'substitute')).toBe(true);
    expect(did(on, BAKERY, 'sell:bread', 1) + out(on)).toBe(PEOPLE);
    expect(slots(on, BAKERY, 'plan')).toBe(0);
    // 求人は、次の照合（06:30）の後に始まる物だけ
    expect(slots(on, BAKERY)).toBeGreaterThan(0);
    for (const { job } of jobs(on, BAKERY)) expect(job.start_minute).toBeGreaterThanOrEqual(420);
    const off = go(w.advance(at(1, 6, 10)).do(['set', BAKERY, 'NAT', 25_000]), at(1, 6, 45));
    expect(off.rt.state.plans.seats[BAKERY]?.substitute).toBe(false);
    expect(open(off, BAKERY).filter(([by]) => by === 'substitute')).toEqual([]);
    expect(slots(off, BAKERY)).toBe(0);
    expect(did(off, BAKERY, 'sell:bread', 1) + out(off)).toBe(Math.max(12, did(off, BAKERY, 'sell:bread', 1)));
    const end = go(w, at(2, 0));
    expect(did(end, BAKERY, 'sell:bread', 1)).toBeLessThanOrEqual(PEOPLE);
  }, 60_000);

  it('計画に戻ると、代行の求人は取り下げ、手の注文は残す', () => {
    const w = new Town(boss(QUARRY));
    // 誰も応募しない
    for (const n of everybody) w.command(n, 'job.apply', { applications: [{ wish: { work: 'nothing' } }] });
    w.advance(at(0, 5)).plan(BOSS, { owner: QUARRY, steps: [offer('quarry', { start_minute: 1200 }), sell('material', 1)], guards: [POOR('9000')] });
    w.advance(at(0, 23)).do(['set', QUARRY, 'material', 9], ['set', QUARRY, 'NAT', 25_000]);
    w.command(BOSS, 'market.place', { owner: QUARRY, orders: [{ market: 'material', side: 'sell', price: '290', qty: 1, days: 3 }] });
    const hand = (r: Run) => open(r, QUARRY).filter(([by]) => by === 'hand').length;
    w.advance(at(1, 5, 30)).do(['set', QUARRY, 'NAT', 6_000]);
    const on = ok(go(w, at(1, 5, 45)));
    expect([slots(on, QUARRY), slots(on, QUARRY, 'plan'), hand(on)]).toEqual([16, 0, 1]);
    const off = ok(go(w.advance(at(1, 6)).do(['set', QUARRY, 'NAT', 25_000]), at(1, 6, 45)));
    expect([slots(off, QUARRY), slots(off, QUARRY, 'plan'), hand(off)]).toEqual([0, 8, 1]);
  });

  it('計画の雇った人も、代行の内は町の 1 日分までしか焼かない', () => {
    const w = new Town(boss(), ['set', BAKERY, 'wheat', 300]).advance(at(0, 5)).plan(BOSS, { owner: BAKERY, steps: WHOLE, guards: [POOR('9000')] });
    w.advance(at(1, 0)).do(['set', BAKERY, 'NAT', 25_000]).advance(at(1, 4, 30)).do(['leave', BAKERY, 8], ['set', BAKERY, 'NAT', 6_000]);
    const r = ok(go(w, at(1, 12)));
    expect(r.rt.state.plans.seats[BAKERY]?.substitute).toBe(true);
    expect(r.rt.derived.people.ids.length).toBe(8);
    expect(did(r, BAKERY, 'produce:bake_bread', 1)).toBe(8);
  });

  it('代行の内に焼くのは、町の 1 日分まで', () => {
    const w = new Town(['set', BAKERY, 'wheat', 300]).advance(at(1, 5, 10));
    w.do(['die', ...everybody.slice(9, 29)]);
    const r = go(w, at(2, 0));
    expect(did(r, BAKERY, 'produce:bake_bread', 1)).toBeLessThan(PEOPLE - 10);
    const all = go(new Town(['set', BAKERY, 'wheat', 300]), at(2, 0));
    expect(did(all, BAKERY, 'produce:bake_bread', 1)).toBe(PEOPLE);
  }, 60_000);

  it('経営者の手の注文と求人があれば、その種類には手を出さない', () => {
    const w = new Town(boss(), ['set', BAKERY, 'wheat', 40]).advance(at(0, 23)).do(['set', BAKERY, 'bread', 40], ['set', BAKERY, 'wheat', 40]);
    w.command(BOSS, 'market.place', { owner: BAKERY, orders: [{ market: 'bread', side: 'sell', price: '290', qty: 1, days: 3 }, { market: 'wheat', side: 'buy', price: '91', qty: 1, days: 3 }] });
    w.command(BOSS, 'job.offer', hire(BAKERY, 'bake', 1));
    const r = ok(go(w, at(1, 0)));
    expect(open(r, BAKERY).map(([by]) => by)).toEqual(['hand', 'hand']);
    expect(slots(r, BAKERY)).toBe(0);
    // まだ誰も決まっていない、最後の照合の後に出した求人も同じ
    const last = (day: number) => {
      const t = new Town(boss()).advance(at(0, 23, 40)).do(['set', BAKERY, 'wheat', 40]);
      return slots(ok(go(t.command(BOSS, 'job.offer', hire(BAKERY, 'bake', day)), at(1, 0))), BAKERY);
    };
    expect([last(1), last(2)]).toEqual([0, PEOPLE]);
    // ほかの仕事やほかの日の求人は関係ない
    const other = new Town(boss(), ['set', BAKERY, 'wheat', 40]).advance(at(0, 23)).do(['set', BAKERY, 'wheat', 40]);
    other.command(BOSS, 'job.offer', hire(BAKERY, 'help', 1)).command(BOSS, 'job.offer', hire(BAKERY, 'bake', 2));
    expect(slots(ok(go(other, at(1, 0))), BAKERY)).toBe(PEOPLE);
  });

  it('経営者のいない事業体も、片付けに入った事業体には何もしない', () => {
    const w = new Town(['set', BAKERY, 'wheat', 90]).advance(at(0, 23));
    expect(slots(go(w, at(1, 0)), BAKERY)).toBe(PEOPLE);
    const gone = new Town(['set', BAKERY, 'wheat', 90]).advance(at(0, 23)).do(...[FARM, BAKERY, QUARRY].map((org) => ['dissolve', org]));
    const r = go(gone, at(1, 0));
    for (const org of [FARM, BAKERY, QUARRY]) expect([org, slots(r, org), of(r, 'market.order_placed').filter((e) => e.at === at(1, 0) && e.order.owner === org)]).toEqual([org, 0, []]);
    const asked = go(new Town(['clear'], ['dissolve', QUARRY], ['set', QUARRY, 'material', 9], ['proxy', QUARRY], ['sellNew', QUARRY, 'material']));
    expect([jobs(asked, QUARRY), open(asked, QUARRY)]).toEqual([[], []]);
  });
});

describe('個人の既定の暮らし', () => {
  const morning = (bread: number, nat = 2000, more: (w: Town) => void = () => {}): Run => {
    const w = new Town().advance(at(0, 22, 30));
    more(w);
    w.advance(at(0, 23, 59)).do(['set', per(P), 'bread', bread], ['set', per(P), 'NAT', nat]);
    return ok(go(w, at(1, 0)));
  };

  it.each<[string, number, number, Row[]]>([
    ['2 個あれば買わない', 2, 2000, []],
    ['1 個なら、参考価格の 120% まで', 1, 2000, [['substitute', 'buy:bread', 240, 1]]],
    ['0 個なら、上限の値段まで', 0, 2000, [['substitute', 'buy:bread', 300, 1]]],
    ['お金が足りなければ、持っている分まで', 0, 210, [['substitute', 'buy:bread', 210, 1]]],
    ['お金が無ければ出さない', 0, 0, []],
  ])('%s', (_, bread, nat, orders) => {
    const r = morning(bread, nat);
    expect(open(r, per(P))).toEqual(orders);
    expect(of(r, 'plan.step_skipped').filter((e) => e.owner === per(P))).toEqual([]);
  });

  it('その日の終わりに消え、手順の名は計画と同じ', () => {
    const [o] = Object.values(morning(1).rt.state.market.orders).filter((x) => x.owner === per(P));
    expect(o).toMatchObject({ expires_at: at(2, 0), origin: { owner: per(P), step: 'buy:bread', day: 1 } });
  });

  it('手で出したパンの注文があれば出さない', () => {
    const r = morning(1, 2000, (w) => w.command(P, 'market.place', { orders: [{ market: 'bread', side: 'buy', price: '121', qty: 1, days: 3 }] }));
    expect(open(r, per(P))).toEqual([['hand', 'buy:bread', 121, 1]]);
  });

  it('パンを買う計画があれば計画から、無ければ既定で買う', () => {
    const plan = (...steps: object[]) => open(morning(1, 2000, (w) => w.plan(P, { steps })), per(P));
    expect(plan(buy('bread', 1, '150'))).toEqual([['plan', 'buy:bread', 150, 1]]);
    expect(plan(buy('material', 1, '100')).filter(([, step]) => step === 'buy:bread')).toEqual([['substitute', 'buy:bread', 240, 1]]);
  });

  it('代行に替わっても戻っても、パンは 1 日 1 個', () => {
    const story = (steps: object[]) => {
      const w = new Town().advance(at(0, 5)).plan(P, { steps, guards: [POOR('1500')] }).advance(at(0, 23, 59)).do(['set', per(P), 'bread', 0], ['set', BAKERY, 'bread', 40], ['set', per(P), 'NAT', 2000]);
      w.advance(at(1, 5)).do(['set', per(P), 'NAT', 1000]).advance(at(1, 7)).do(['set', per(P), 'bread', 0], ['set', per(P), 'NAT', 2000]);
      return ok(go(w, at(2, 0) - 1));
    };
    for (const steps of [[buy('bread', 1, '250')], [buy('material', 1, '100')]]) {
      const r = story(steps);
      expect(of(r, 'plan.substitute_set').filter((e) => e.owner === per(P)).map((e) => e.on)).toEqual([true, false]);
      expect(did(r, per(P), 'buy:bread', 1)).toBe(1);
    }
  });

  it('亡くなった人は、もう買わない', () => {
    expect(open(go(new Town().advance(at(0, 23, 59)).do(['set', per(P), 'bread', 0], ['die', P]), at(1, 0)), per(P))).toEqual([]);
  });
});

describe('既定の応募', () => {
  const hired = (r: Run, day: number) => of(r, 'contract.made').filter((e) => Math.floor(e.at / DAY) === day);

  it('計画も応募も無い人は、代行の求人で働く', () => {
    const r = go(new Town(), at(0, 1));
    expect(hired(r, 0).length).toBeGreaterThan(20);
    expect(r.rt.state.labor.applications).toEqual({});
  });

  it('農業とパンから先に、次に公共事業、それから代行のほかの仕事', () => {
    const work = (name: string, employer: string, public_works = false) => ['shifts', { employer, work: name, public_works }, 4];
    // 1 人だけが探していて、どれも 08:00 に始まるので 1 つしか選べない
    const shape = (...offers: unknown[][]) => {
      const w = new Town(['clear'], ['die', ...everybody.filter((n) => n !== P && n !== OP)]);
      return go(w.command(OP, 'job.apply', { applications: [{ wish: { work: 'nothing' } }] }).advance(at(0, 6, 40)).do(...offers), at(0, 7, 31));
    };
    const got = (r: Run) => Object.values(r.rt.state.labor.contracts).filter((c) => c.person === per(P)).map((c) => c.work);
    const [quarry, works, bake] = [work('quarry', QUARRY), work('build', TOWN, true), work('bake', BAKERY)];
    expect(got(shape(quarry, works, bake))).toEqual(['bake']);
    expect(got(shape(quarry, works))).toEqual(['build']);
    expect(got(shape(quarry))).toEqual(['quarry']);
    expect(got(shape(work('farm', TOWN), works))).toEqual(['farm']);
  });

  it('自分で応募した人と、効いている計画のある人は、既定では応募しない', () => {
    const who = (r: Run) => [P, Q].map((n) => appliesByDefault({ state: r.rt.state } as Ctx, per(n)));
    const w = new Town().command(P, 'job.apply', { applications: [{ wish: { work: 'help' } }] });
    expect(who(ok(go(w)))).toEqual([false, true]);
    const wish = { do: 'apply_job', wish: { work: 'help' } };
    const planned = (steps: object[], ...more: unknown[][]) => {
      const p = new Town().advance(at(0, 5)).plan(P, { steps, guards: [POOR('1500')] }).advance(at(1, 1)).do(['set', per(P), 'NAT', 9000], ...more);
      return ok(go(p, at(1, 1, 50)));
    };
    expect(who(planned([buy('material', 1, '100')]))).toEqual([false, true]);
    expect(who(planned([wish]))).toEqual([false, true]);
    // 代行の間は、計画の応募に替えて既定で探す
    expect(who(planned([wish], ['set', per(P), 'NAT', 0]))).toEqual([true, true]);
    expect(who(planned([buy('material', 1, '100')], ['set', per(P), 'NAT', 0]))).toEqual([true, true]);
    const hand = new Town().advance(at(0, 5)).plan(P, { steps: [wish], guards: [POOR('1500')] }).advance(at(1, 1)).command(P, 'job.apply', { applications: [{ wish: { work: 'other' } }] });
    expect(who(ok(go(hand.do(['set', per(P), 'NAT', 0]), at(1, 1, 50))))).toEqual([false, true]);
  });

  it('農業・パン・公共事業のほかは、代行の求人だけに応募する', () => {
    const r = ok(go(new Town(['clear'], boss(QUARRY)).command(BOSS, 'job.offer', hire(QUARRY, 'quarry', 0)), at(0, 3)));
    expect(jobs(r, QUARRY).map((o) => [o.by, o.job.filled])).toEqual([['hand', 0]]);
    const food = ok(go(new Town(['clear'], boss()).command(BOSS, 'job.offer', hire(BAKERY, 'bake', 0)), at(0, 3)));
    expect(hired(food, 0).length).toBe(1);
  });

  it('仕事が決まらなくても、頼んでいない人には知らせない', () => {
    // 1 人分の求人に、手で応募した 3 人と、既定のほかの全員
    const asked = [P, Q, 4];
    const w = new Town(['clear'], ['shifts', { employer: QUARRY, work: 'quarry' }, 4]);
    for (const n of asked) w.command(n, 'job.apply', { applications: [{ wish: { work: 'quarry' } }] });
    const r = ok(go(w, at(0, 3)));
    const got = Object.values(r.rt.state.labor.contracts).map((c) => c.person);
    expect(got.length).toBe(1);
    expect(of(r, 'job.not_matched').map((e) => e.person_id).sort()).toEqual(asked.map(per).filter((id) => !got.includes(id)));
  });
});

describe('町の全体', () => {
  it('パンが 1 度売れ残っても、数日で 1 日分だけの店に戻る', () => {
    const w = new Town().advance(at(0, 23)).do(['set', BAKERY, 'bread', 2 * PEOPLE]);
    for (let day = 1; day <= 8; day++) w.advance(at(day, 0, 5)).do(['set', BAKERY, 'wheat', 100], ...everybody.map((n) => ['set', per(n), 'NAT', 2000]));
    const r = go(w, at(9, 0, 5));
    // 古い物から売るので、もう 1 日分が残ったままだと、買うパンはいつも前の日の物で、その夜に傷む（残りは 60 のまま動かない）
    expect(has(r, 'bread', BAKERY)).toBeGreaterThanOrEqual(PEOPLE);
    expect(has(r, 'bread', BAKERY)).toBeLessThan(PEOPLE + 5);
  }, 60_000);

  it('1 つの季節: 農作業は収穫の前に終わり、収穫の後に小麦が売りに出る', () => {
    const w = new Town();
    for (let day = 1; day <= 30; day++) w.advance(at(day, 0));
    const r = go(w);
    const harvests = of(r, 'crop.harvested');
    const last = harvests[0]?.at as number;
    expect([harvests.length > 0, last % DAY]).toEqual([true, 1200]);
    const day = Math.floor(last / DAY);
    // その日の世話が、どの区画にも 1 日分ずつ入っている
    const tended = of(r, 'crop.tended').filter((e) => Math.floor(e.at / DAY) === day);
    expect(tended.length).toBeGreaterThan(0);
    expect(Math.max(...tended.map((e) => e.at))).toBeLessThanOrEqual(last - 60);
    const sold = of(r, 'market.order_placed').map((e) => ({ at: e.at, ...e.order })).filter((o) => o.owner === FARM && o.at === last);
    expect(sold.length).toBeGreaterThan(0);
    // 同じ品の売りは、在庫と種を超えない
    expect(of(r, 'plan.step_skipped').filter((e) => e.owner.startsWith('org_'))).toEqual([]);
    for (const e of of(r, 'run.finished')) expect(e.at % DAY).toBeLessThanOrEqual(1140);
  }, 120_000);

  it('事業体の注文と人の買い物は、ほかの人には見えない', () => {
    const r = go(new Town(), at(1, 6));
    const mine = r.events.filter((e) => e.type === 'market.order_placed@1' && [per(P), BAKERY].includes((e.data as any).order.owner));
    expect(mine.length).toBeGreaterThan(0);
    const stranger = everybody.map(per).find((id) => id !== per(P) && !r.rt.state.orgs.orgs[BAKERY]?.shares[id]) as string;
    for (const e of mine) expect(visibleTo(r.rt.state, stranger, e.visibility)).toBe(false);
  });

  it('断られた手は、代行の町でも何も変えない', () => {
    const w = new Town().advance(at(1, 5));
    const before = go(w);
    const refused = go(w.command(P, 'market.place', { owner: BAKERY, orders: [{ market: 'bread', side: 'sell', price: '200', qty: 1 }] }));
    expect(refused.results.at(-1)?.error?.code).toBe('FORBIDDEN');
    for (const key of ['market', 'labor', 'plans', 'ledger'] as const) expect(refused.rt.state[key]).toEqual(before.rt.state[key]);
  });

  const TIMES: [number, number, string, object][] = [
    [at(0, 0, 1), OP, 'test.do', { steps: [boss(), ['set', BAKERY, 'wheat', 90], ['set', BAKERY, 'NAT', 9000]] }],
    [at(0, 5), BOSS, 'plan.set', { owner: BAKERY, valid_until_day: 1, min_cash: '0', steps: [offer('bake'), sell('bread', 5)], guards: [POOR('6000')] }],
    [at(1, 6), OP, 'test.do', { steps: [['set', BAKERY, 'NAT', 3000]] }],
    [at(1, 9), OP, 'test.do', { steps: [['set', BAKERY, 'NAT', 9000]] }],
  ];
  it('どこで止めても、記録だけからでも、同じになる', () => {
    const w = new Script(townBody()).advance(0);
    for (const [minute, n, type, payload] of TIMES) w.advance(minute).command(n, type, payload);
    w.advance(at(1, 12));
    expect(crashEverywhere(w.inputs, world)).toBeGreaterThan(20);
    replayOnly(go(w), world);
  }, 300_000);

  // 刻みは毎時 30 分の処理に揃える。通知の `at` は今の処理でなく 1 つ前の処理の時刻なので、半端な刻みではそこが違う
  it('時計の刻みを変えても同じ', () => {
    advanceShapes(townBody(), at(2, 2), TIMES.map(([minute, person, type, payload]) => ({ at: minute, person, type, payload })), [DAY, 60, 15], world);
  }, 300_000);
});
