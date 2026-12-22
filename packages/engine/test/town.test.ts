// 町の代行（経済 §4.1 の町の備え・§10 の施策、organizations.md §10 の暫定事業）。席にだれもいない町が、毎日ひとりでにする事。
import './no-substitute.ts';
import { EXT, qtyToAmt, type LedgerOp } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { brokenInvariants, engineParts } from '../src/index.ts';
import { accept, defineCommand, type Ctx, type Flow } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import type { ProgrammeBody } from '../src/kernel/slices/gov.ts';
import { applyLaw, enactLaw, setOffice, startProgramme } from '../src/state/gov.ts';
import { openJob } from '../src/state/labor.ts';
import { leaseParcel, sow, tend } from '../src/state/land.ts';
import { MarketDraft } from '../src/state/market.ts';
import { changeHunger, people } from '../src/state/people.ts';
import { moveFacility, startConstruction } from '../src/state/production.ts';
import { advanceShapes, at, crashEverywhere, options, per, replayOnly, rules, run, Script, townBody, type Run } from './harness.ts';

const [TOWN, FARM, BAKERY, QUARRY] = ['gov_10001', 'org_10001', 'org_20001', 'org_30001'];
const [MAYOR, OP] = [10, 30];

const accountOf = (ctx: Ctx, owner: string): string => ctx.ledger.accountOf(owner) as string;
const DOES: Record<string, (ctx: Ctx, ...args: any[]) => unknown> = {
  /** 外から足す（負なら外へ減らす）。財は 1 個の単位で、パンは今日焼いた物。 */
  give: (ctx, owner, asset, n) => {
    if (n === 0) return;
    const amt = asset === 'NAT' ? BigInt(n) : qtyToAmt(Math.abs(n)) * BigInt(Math.sign(n));
    const outside = asset === 'NAT' ? EXT.issue : n > 0 ? EXT.produce : EXT.consume;
    const lot = asset === 'bread' ? `bread:${Math.floor(ctx.now / 1440)}` : asset;
    const ledger: LedgerOp[] = [{ op: 'post', asset: lot, legs: [[outside, `${-amt}`], [accountOf(ctx, owner), `${amt}`]] }];
    ctx.emit({ type: 'test.noted@1', visibility: 'admin', data: {}, ledger });
  },
  /** 自由なお金をちょうど `n` にする。 */
  cash: (ctx, owner, n) => DOES['give']?.(ctx, owner, 'NAT', n - Number(ctx.ledger.available(accountOf(ctx, owner), 'NAT'))),
  mayor: (ctx, n) => setOffice(ctx, { office: 'mayor', person: per(n), until_day: 60 }),
  hunger: (ctx, n, value) => changeHunger(ctx, [[per(n), value]]),
  minimum: (ctx, wage) => {
    enactLaw(ctx, 'bill_990001', { topic: 'minimum_hourly_wage', value: BigInt(wage) }, 0);
    for (const id of Object.keys(ctx.state.gov.coming)) if (ctx.state.gov.coming[id]?.effective_day === 0) applyLaw(ctx, id);
  },
  start: (ctx, body, from_day, until_day, amount) =>
    startProgramme(ctx, ctx.state.gov.town as NonNullable<typeof ctx.state.gov.town>, { by: 'council', bill_id: null, from_day, until_day, body: money(body) }, BigInt(amount)),
  build: (ctx, owner) => startConstruction(ctx, owner, 'granary', ctx.now + 1),
  /** 町の名で小麦を売りに出す。町の手では出せないので、板へ直接。 */
  offerWheat: (ctx, qty) => {
    const draft = new MarketDraft(ctx);
    const o = { owner: TOWN, acc: accountOf(ctx, TOWN), market: 'wheat' as const, side: 'sell' as const, limit: 300n, qty, expires_at: at(3, 0), accept_no: ctx.state.progress.input_no, by: 'hand' as const, origin: null };
    if (!draft.place(o).ok) throw new Error('refused');
    draft.commit(ctx);
  },
  /** 求人を直接出す。払うのは雇い主の口座。1 時間 100、4 枠。 */
  job: (ctx, employer, start_day, openings) => {
    const job = { employer, payer: accountOf(ctx, employer), start_day, openings, slots: 4, days: 1, start_minute: 600, hourly_wage: 100n, place: employer, rule: 'spread' as const, public_works: false };
    openJob(ctx, { job, work: 'other', by: 'hand', origin: null }, null);
  },
  /** `holder` の最初の作物を `slots` 枠だけ世話する。まだなら種をまく。 */
  tend: (ctx, holder, slots) => {
    const [p] = Object.values(ctx.state.land.parcels).filter((x) => x.holder === holder);
    const day = Math.floor(ctx.now / 1440);
    if (!p?.crop) sow(ctx, p?.id as string, day);
    expect(tend(ctx, p?.id as string, day, slots)).toBe(slots);
  },
  /** 事業体の土地と設備を渡す。解散の時と同じ形。`keep` = 渡さない区画の数。 */
  hand: (ctx, from, to, keep = 0) => {
    for (const f of Object.values(ctx.state.production.facilities)) if (f.owner === from) moveFacility(ctx, f.id, to);
    for (const p of Object.values(ctx.state.land.parcels).filter((x) => x.holder === from).slice(keep)) leaseParcel(ctx, p.id, to);
  },
  /** 区画を `keep` 個だけ残して空ける。 */
  shrink: (ctx, holder, keep) => {
    const own = Object.values(ctx.state.land.parcels).filter((p) => p.holder === holder);
    for (const p of own.slice(keep)) leaseParcel(ctx, p.id, null);
  },
};
const money = ({ max_cash, ...body }: any): ProgrammeBody => {
  for (const key of ['per_person_day', 'max_price', 'min_price', 'hourly_wage']) if (typeof body[key] === 'string') body[key] = BigInt(body[key]);
  return { ...body, ...(max_cash !== undefined && { max_cash: max_cash === null ? null : BigInt(max_cash) }) };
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
/** 救済の積立（人口からの下限）。 */
const RESERVE = ((rules.economy.genesis.population * rules.economy.relief.reserve_population_bp) / 10_000) * rules.economy.relief.reserve_window_days * Number(rules.economy.relief.line);
const world = options({
  registry: buildRegistry({
    ...parts,
    modules: parts.modules.map((m) => (m === people ? { ...people, appliers: { ...people.appliers, 'test.noted@1': () => {} } } : m)) as typeof parts.modules,
    flows: [...parts.flows, tester],
  }),
});

/** 町の蔵が 60 kg、窯が 1 日 10 個の世界。 */
const small = {
  ...world,
  rules: {
    ...rules,
    economy: {
      ...rules.economy,
      genesis: { ...rules.economy.genesis, town_wheat_kg: 60, town_wheat_capacity_kg: 60 },
      production: { ...rules.economy.production, bake: { ...rules.economy.production.bake, cap_per_oven_day: 10 } },
    },
  } as typeof rules,
};

/** 30 番は試験の手を使うだけの人。 */
class Days extends Script {
  constructor() {
    super(townBody());
    this.advance(0);
  }
  do(...steps: unknown[][]): this {
    return this.command(OP, 'test.do', { steps });
  }
  sell(n: number, market: string, qty: number, price: string): this {
    return this.command(n, 'market.place', { orders: [{ market, side: 'sell', price, qty }] });
  }
  /** `n` 番までが、どの仕事にも応募しておく。 */
  seek(n: number): this {
    for (let i = 1; i <= n; i++) this.command(i, 'job.apply', { applications: [{ wish: {} }] });
    return this;
  }
}
const go = (s: Script, w = world): Run => {
  const r = run(s.inputs, w);
  expect(brokenInvariants(r.rt)).toEqual([]);
  expect(r.results.flatMap((x) => (x.error ? [x.error] : []))).toEqual([]);
  return r;
};
const of = (r: Run, type: string): any[] =>
  r.events.filter((e) => e.type === `${type}@1`).map((e) => ({ at: e.game_time, visibility: e.visibility, ...(e.data as object) }));
const town = (r: Run): string => r.rt.state.gov.town?.acc as string;
const has = (r: Run, asset = 'NAT', acc = town(r)): number =>
  Number(Object.entries(r.rt.state.ledger.balances[acc] ?? {}).reduce((sum, [name, n]) => (name.split(':')[0] === asset ? sum + n : sum), 0n)) / (asset === 'NAT' ? 1 : Number(qtyToAmt(1)));
const personAcc = (r: Run, n: number): string => r.rt.state.people.persons[per(n)]?.acc as string;
/** 町の出ている注文: 手順・残り・指値。 */
const orders = (r: Run) =>
  Object.values(r.rt.state.market.orders).filter((o) => o.owner === TOWN && o.by === 'substitute').map((o) => [o.origin?.step, o.left, Number(o.limit)]);
/** `day` 日の、町の代行の求人: 仕事・始まりの時・枠・人数。 */
const jobs = (r: Run, day = 1, step?: string) =>
  of(r, 'job.opened')
    .filter((j) => j.job.employer === TOWN && j.way === 'substitute' && j.job.start_day === day && (step === undefined || j.origin.step === step));
const shape = (r: Run, day = 1, step?: string) => jobs(r, day, step).map(({ work, job }) => [work, job.start_minute / 60, job.slots, job.openings]);
const slots = (r: Run, day = 1, step?: string): number => jobs(r, day, step).reduce((sum, { job }) => sum + job.slots * job.openings, 0);
const skipped = (r: Run) => of(r, 'plan.step_skipped').filter((e) => e.owner === TOWN || e.origin?.owner === TOWN);
const holds = (r: Run, purpose: string) => Object.entries(r.rt.state.ledger.holds).flatMap(([id, h]) => (h.acc === town(r) && h.purpose === purpose ? [{ ...h, id }] : []));

/** 1 番から `n` 番までを、お金もパンも無い人にする。 */
const poor = (n: number): unknown[][] => Array.from({ length: n }, (_, i) => [['cash', per(i + 1), 0], ['give', per(i + 1), 'bread', -3]]).flat();
const refBread = (r: Run) => Number(r.rt.state.market.goods.bread?.ref.price ?? rules.economy.prices.base.bread);

describe('救済用のパンの買い', () => {
  const two = (): Days => new Days().do(...poor(3)).advance(at(0, 23));

  it('前の日の救済の人数だけ、参考価格を上限に、その日のうちだけ出す', () => {
    const s = two();
    expect(orders(go(s))).toEqual([]);
    const r = go(s.advance(at(1, 0)));
    expect(r.rt.state.relief.yesterday?.eligible).toHaveLength(3);
    expect(orders(r)).toEqual([['relief:bread', 3, refBread(r)]]);
    const o = Object.values(r.rt.state.market.orders).find((x) => x.owner === TOWN);
    expect([o?.expires_at, o?.origin?.day]).toEqual([at(2, 0), 1]);
  });

  it('救済を受けた人がいなければ出さない', () => {
    expect(orders(go(new Days().advance(at(1, 0))))).toEqual([]);
  });

  it('その日の緊急輸入の分のお金は残す', () => {
    const { prices, relief } = rules.economy;
    const cap = Number(prices.cap.bread);
    const left = (more: number) => {
      const r = go(two().do(['cash', TOWN, cap * relief.emergency_import_cap_per_day + more]).advance(at(1, 0)));
      // 日替わりの救済 3 人の輸入の分は、枠もお金も減っている
      expect(of(r, 'relief.allocated').filter((e) => e.at === at(1, 0))).toHaveLength(3);
      return orders(r).map(([, n]) => n);
    };
    expect([left(400), left(399), left(199)]).toEqual([[2], [1], []]);
  });

  it('取り置いたパンの代金は、積立のうちに数える', () => {
    const { prices, relief } = rules.economy;
    const r = go(two().do(['hand', FARM, TOWN], ['cash', TOWN, Number(prices.cap.bread) * relief.emergency_import_cap_per_day + 600]).advance(at(1, 0)));
    expect(orders(r)).toEqual([['relief:bread', 3, 200]]);
    const held = Object.values(r.rt.state.ledger.holds).reduce((sum, h) => sum + (h.acc === town(r) && h.asset === 'NAT' ? Number(h.left) : 0), 0);
    const free = has(r) - held;
    expect(slots(r, 1, 'tend')).toBe(Math.floor((free - (RESERVE - 600)) / 100) * 4);
  });
});

describe('救済の不足の議題', () => {
  it('次の日替わりに、人数と理由だけを皆に見せる', () => {
    const s = new Days().do(['cash', TOWN, 0], ...poor(2)).advance(at(0, 23));
    const before = go(s);
    expect(of(before, 'relief.shortfall').length).toBeGreaterThanOrEqual(2);
    expect(of(before, 'gov.agenda_noted')).toEqual([]);
    const r = go(s.advance(at(1, 0)));
    const [note, ...more] = r.events.filter((e) => e.type === 'gov.agenda_noted@1');
    expect(more).toEqual([]);
    expect([note?.game_time, note?.visibility]).toEqual([at(1, 0), 'public']);
    expect(note?.data).toEqual({ topic: 'relief_shortfall', day: 0, persons: 2, reasons: ['town_funds', 'town_stock'] });
  });

  it('足りた日は何も出さない', () => {
    expect(of(go(new Days().do(...poor(2)).advance(at(3, 0))), 'gov.agenda_noted')).toEqual([]);
  });
});

describe('食料補助', () => {
  const FOOD = (more: object = {}) => ({ kind: 'food_subsidy', min_hunger: 1, max_cash: null, per_person_day: '50', ...more });
  const paid = (r: Run) => of(r, 'gov.subsidy_paid').map((e) => [e.at / 1440, e.person]);

  it('期間の毎日、空腹が線以上で現金が線より少ない人に、予算から払う', () => {
    const s = new Days().do(['hunger', 1, 3], ['hunger', 2, 3], ['cash', per(2), 1000], ['cash', per(1), 999], ['hunger', 3, 2], ['cash', per(3), 0]);
    s.do(['start', FOOD({ min_hunger: 2, max_cash: '1000' }), 1, 1, 500]).advance(at(1, 0));
    const r = go(s);
    expect(paid(r)).toEqual([[1, per(1)]]);
    expect(of(r, 'gov.subsidy_paid')[0]).toMatchObject({ visibility: `self:${per(1)}`, amount: '50', programme_id: 'law_10001' });
    expect(has(r, 'NAT', personAcc(r, 1))).toBe(1049);
    expect(holds(r, 'food_subsidy')).toMatchObject([{ amt: 500n, left: 450n }]);
    expect(paid(go(s.advance(at(3, 0))))).toEqual([[1, per(1)]]);
  });

  it('始まる前の日と、終わった次の日は払わない', () => {
    const s = new Days().do(['start', FOOD({ min_hunger: 0 }), 2, 3, 50 * 30 * 3]).advance(at(5, 0));
    const days = paid(go(s)).map(([d]) => d);
    expect([...new Set(days)]).toEqual([2, 3]);
    expect(days).toHaveLength(60);
  });

  it('足りない日は空腹の大きい人から、同じなら抽選で、1 人分に満たない残りは払わない', () => {
    const r = go(new Days().do(['hunger', 7, 3], ['hunger', 3, 2], ['hunger', 5, 2], ['hunger', 9, 2], ['start', FOOD(), 1, 5, 149]).advance(at(2, 0)));
    const got = paid(r);
    expect(got).toHaveLength(2);
    expect(got[0]).toEqual([1, per(7)]);
    expect([per(3), per(5), per(9)]).toContain(got[1]?.[1]);
    expect(holds(r, 'food_subsidy').map((h) => h.left)).toEqual([49n]);
    // 人の番号の順ではない
    const all = go(new Days().do(['start', FOOD({ min_hunger: 0 }), 1, 1, 5000]).advance(at(1, 0)));
    const order = paid(all).map(([, p]) => p as string);
    expect(order).toHaveLength(30);
    expect(order).not.toEqual([...order].sort((a, b) => Number(a.slice(4)) - Number(b.slice(4))));
  });
});

describe('備蓄の買い入れ', () => {
  const BUY = (more: object = {}) => ({ kind: 'reserve_purchase', kg_per_day: 6, max_price: '100', ...more });
  const start = (amount: number, wheat = -100, more: object = {}): Days => new Days().do(['give', TOWN, 'wheat', wheat], ['start', BUY(more), 1, 2, amount]).advance(at(1, 0));

  it('予算の予約からお金を取り置いて、期間の毎日、決めた量と上限で買う', () => {
    const before = go(new Days().advance(at(1, 0)));
    const s = start(5000);
    const r = go(s);
    expect(orders(r)).toEqual([['buy:wheat', 6, 100]]);
    expect(holds(r, 'reserve_purchase')).toMatchObject([{ left: 4400n }]);
    expect(holds(r, 'order')).toMatchObject([{ parent: holds(r, 'reserve_purchase')[0]?.id, left: 600n }]);
    // 町の口座の自由なお金は、予算を取り置いた時から変わらない
    const free = (x: Run) => has(x) - holds(x, 'reserve_purchase').concat(holds(x, 'order')).reduce((sum, h) => sum + Number(h.left), 0);
    expect(free(r)).toBe(has(before) - 5000);
    // 40 kg を安く売る人がいれば 6 kg だけ買い、代金は予算から出る
    const [wheat, done] = [has(r, 'wheat'), go(s.do(['give', per(1), 'wheat', 40]).sell(1, 'wheat', 40, '90').advance(at(1, 2)))];
    expect(has(done, 'wheat') - wheat).toBe(6);
    const spent = has(r) - has(done);
    expect([spent > 0 && spent <= 600, Number(holds(done, 'reserve_purchase')[0]?.left)]).toEqual([true, 5000 - spent]);
    expect(orders(done)).toEqual([]);
    expect(orders(go(s.advance(at(2, 0))))).toEqual([['buy:wheat', 6, 100]]);
    expect(orders(go(s.advance(at(3, 0))))).toEqual([]);
  });

  it('口座に自由なお金が無くても、予算の分は買う', () => {
    const s = new Days().do(['give', TOWN, 'wheat', -100], ['start', BUY(), 1, 2, 5000], ['cash', TOWN, 0]).advance(at(1, 0));
    expect(orders(go(s))).toEqual([['buy:wheat', 6, 100]]);
  });

  it('蔵の空きと予算の残りまで', () => {
    expect(orders(go(start(5000, -4)))).toEqual([['buy:wheat', 4, 100]]);
    expect(orders(go(start(5000, 0)))).toEqual([]);
    expect(orders(go(start(399)))).toEqual([['buy:wheat', 3, 100]]);
    expect(orders(go(start(99)))).toEqual([]);
  });

  it('板が断ったら、買わずに飛ばした事を残す', () => {
    // 同じ板へ、町の売りがもう出ている
    const s = new Days().do(['give', TOWN, 'wheat', -100], ['offerWheat', 1], ['start', BUY(), 1, 2, 5000]).advance(at(1, 0));
    const r = go(s);
    expect(orders(r)).toEqual([]);
    expect(skipped(r)).toMatchObject([{ owner: TOWN, step: 'buy:wheat', reason: 'RULE_VIOLATION' }]);
    expect(holds(r, 'reserve_purchase')).toMatchObject([{ left: 5000n }]);
  });

  it('2 つの施策は、同じ空きを 2 度数えない', () => {
    const s = new Days().do(['give', TOWN, 'wheat', -8], ['start', BUY(), 1, 2, 5000], ['start', BUY({ max_price: '110' }), 1, 2, 5000]).advance(at(1, 0));
    expect(orders(go(s))).toEqual([['buy:wheat', 6, 100], ['buy:wheat', 2, 110]]);
  });
});

describe('公共事業の求人', () => {
  const WORKS = (work = 'road', hourly_wage = '100') => ({ kind: 'public_works', work, hourly_wage });
  const works = (amount: number, body = WORKS(), until = 10): Days => new Days().do(['start', body, 1, until, amount]);

  it('1 日分の予算を、短い勤務に割って、予算の予約から払う求人にする', () => {
    // 10 日で 32,000: 1 日 3,200 = 128 枠 = 32 件を 12 の始まりへ
    const r = go(works(32_000).advance(at(1, 0)));
    expect(slots(r)).toBe(128);
    expect(shape(r)[0]).toEqual(['road', 7, 4, 3]);
    expect(new Set(shape(r).map(([, , n]) => n))).toEqual(new Set([4]));
    const [hold] = holds(r, 'public_works');
    for (const j of jobs(r)) {
      expect(j).toMatchObject({ origin: { owner: TOWN, step: 'offer_job', day: 1 }, job: { payer: hold?.id, public_works: true, rule: 'spread', hourly_wage: '100', days: 1, place: TOWN } });
    }
  });

  it('毎日、その日の分だけ。割り切れない分は早い日に付け、残りがそれより少なければ残りまで', () => {
    const r = go(works(1001, WORKS(), 2).advance(at(3, 0)));
    expect([0, 1, 2, 3].map((d) => slots(r, d))).toEqual([0, 20, 20, 0]);
    // 1 日目に 500 のうち全部を働く
    const s = works(1001, WORKS(), 2).seek(20).advance(at(2, 0));
    expect(of(go(s), 'wage.paid').filter((e) => e.employer === TOWN || e.gross === '100').length).toBe(5);
  });

  it('法の最低賃金が決めた賃金より高ければ、そちらで払う', () => {
    const r = go(works(8000).do(['minimum', 200]).advance(at(1, 0)));
    expect(jobs(r)[0]?.job.hourly_wage).toBe('200');
    expect(slots(r)).toBe(16);
    const low = go(works(8000).do(['minimum', 50]).advance(at(1, 0)));
    expect([jobs(low)[0]?.job.hourly_wage, slots(low)]).toEqual(['100', 32]);
  });

  it('町長がもう出した求人の分は足さない', () => {
    const s = works(8000).do(['mayor', MAYOR]);
    s.command(MAYOR, 'job.offer', { employer: TOWN, programme_id: 'law_10001', slots: 8, openings: 2, start_day: 1, days: 1, start_minute: 600 });
    expect(slots(go(s.advance(at(1, 0))))).toBe(32 - 16);
  });

  const offer = (s: Days, more: object): Days =>
    s.command(MAYOR, 'job.offer', { employer: TOWN, programme_id: 'law_10001', slots: 4, openings: 1, start_day: 1, days: 1, start_minute: 600, ...more });
  const take = (s: Days, from: number, to: number, job_id: string): Days => {
    for (let i = from; i <= to; i++) s.command(i, 'job.apply', { applications: [{ job_id }] });
    return s;
  };

  it('数えるのは、その予算が払う、その日の求人と勤務だけ', () => {
    // 1 日 32 枠。町長の 2 日続きの 8 枠に 1 人、2 日目だけの 4 枠に 1 人。農場の求人にも 1 人
    const s = works(8000).do(['mayor', MAYOR], ['job', FARM, 1, 1], ['job', FARM, 1, 3]);
    offer(offer(offer(s, { slots: 8, days: 2 }), { start_day: 2 }), { start_day: 2, openings: 2, start_minute: 900 });
    take(take(take(s, 1, 1, 'job_10001'), 2, 2, 'job_30001'), 3, 3, 'job_40001').advance(at(2, 0));
    const r = go(s);
    expect(of(r, 'shift.planned').filter((e) => e.at < at(1, 0)).map((e) => [e.person, e.day]).sort()).toEqual([[per(1), 1], [per(2), 1], [per(3), 2]]);
    expect([slots(r, 1), slots(r, 2)]).toEqual([32 - 8, 32 - 8 - 4 - 8]);
  });

  it('雇った人の賃金を 2 度引かず、まだ取り置いていない賃金は残しておく', () => {
    // 1 日だけの 500 = 20 枠。8 枠分の 200 はもう取り置いてある
    const day = take(offer(works(500, WORKS(), 1).do(['mayor', MAYOR]), { openings: 2 }), 1, 2, 'job_10001').advance(at(1, 0));
    expect(holds(go(day), 'public_works')).toMatchObject([{ left: 300n }]);
    expect(slots(go(day))).toBe(12);
    // 2 日で 1,000。2 日目の 8 人へ 800 を取り置き、残り 200 = 8 枠のうち 4 枠は、もう出ている求人の分
    const s = offer(offer(works(1000, WORKS(), 2).do(['mayor', MAYOR]), { start_day: 2, openings: 8 }), {});
    const r = go(take(s, 1, 8, 'job_10001').advance(at(1, 0)));
    expect(holds(r, 'public_works')).toMatchObject([{ left: 200n }]);
    expect(slots(r)).toBe(4);
    // 2 日続きの勤務の 2 日目は、始まるまで取り置きが無い
    const long = take(offer(works(1000, WORKS(), 2).do(['mayor', MAYOR]), { openings: 4, days: 2 }), 1, 4, 'job_10001');
    // 1 日目に 600 を使い、残り 400 は 2 日目の 4 人の賃金でちょうど無くなる
    offer(long, { openings: 2, start_minute: 900 });
    const last = go(take(long, 5, 6, 'job_20001').advance(at(2, 0)));
    expect(holds(last, 'public_works')).toMatchObject([{ left: 400n }]);
    expect([slots(last, 1), slots(last, 2)]).toEqual([0, 0]);
  });

  it('建てる物があれば残りの労働まで建て、無くなれば町有地の手入れ', () => {
    const material = rules.economy.production.granary.material;
    const s = (amount: number) => new Days().do(['give', TOWN, 'material', material], ['build', TOWN], ['start', WORKS('construct'), 1, 1, amount]).advance(at(1, 0));
    const r = go(s(4000));
    expect([slots(r, 1, 'construct'), new Set(jobs(r).map((j) => j.work))]).toEqual([160, new Set(['construct'])]);
    expect(slots(go(s(80_000)))).toBe(rules.economy.production.granary.slots);
    const none = go(works(4000, WORKS('construct'), 1).advance(at(1, 0)));
    expect([slots(none, 1, 'offer_job'), jobs(none)[0]?.work]).toEqual([160, 'land_care']);
  });

  it('建てるのは町の物だけで、建設でない仕事は建てる物があっても変わらない', () => {
    const { material } = rules.economy.production.granary;
    const r = go(new Days().do(['give', FARM, 'material', material], ['build', FARM], ['start', WORKS('construct'), 1, 1, 4000]).advance(at(1, 0)));
    expect([slots(r, 1, 'offer_job'), jobs(r)[0]?.work]).toEqual([160, 'land_care']);
    const road = go(new Days().do(['give', TOWN, 'material', material], ['build', TOWN], ['start', WORKS('road'), 1, 1, 60_000]).advance(at(1, 0)));
    expect([slots(road, 1, 'offer_job'), jobs(road)[0]?.work]).toEqual([2400, 'road']);
  });

  it('2 つの建設の予算は、同じ労働を 2 度頼まない', () => {
    const { material, slots: whole } = rules.economy.production.granary;
    const twice = [['start', WORKS('construct'), 1, 1, 30_000], ['start', WORKS('construct'), 1, 1, 30_000]];
    const r = go(new Days().do(['give', TOWN, 'material', material], ['build', TOWN], ...twice).advance(at(1, 0)));
    expect(slots(r, 1, 'construct')).toBe(whole);
  });

  it('既定の公共事業も同じ形で、次の季節の初日から出る', () => {
    const r = go(new Days().do(['give', TOWN, 'NAT', 200_000]).advance(at(30, 0)));
    const [p] = Object.values(r.rt.state.gov.programmes);
    expect(p).toMatchObject({ by: 'default', from_day: 30 });
    const amount = Number(holds(r, 'public_works')[0]?.amt);
    const wage = Number((p?.body as any).hourly_wage);
    expect(slots(r, 30, 'offer_job')).toBe(Math.floor((Math.ceil(amount / 30) * 4) / wage));
  });
});

describe('町に戻った事業の暫定運営', () => {
  const hand = (...from: string[]): Days => new Days().do(...from.map((o) => ['hand', o, TOWN]));

  it('製パン: 町民の 1 日分を焼き、小麦を目標まで買う', () => {
    const r = go(hand(BAKERY).advance(at(1, 0)));
    expect(slots(r, 1, 'produce:bake_bread')).toBe(30);
    expect(shape(r)[0]?.slice(0, 2)).toEqual(['bake', 4]);
    expect(jobs(r)[0]).toMatchObject({ job: { payer: town(r), public_works: false, rule: 'spread', hourly_wage: '100' } });
    expect(orders(r)).toEqual([]); // 小麦は目標より多く、蔵は一杯
    const less = go(hand(BAKERY).do(['give', TOWN, 'wheat', -280]).advance(at(1, 0)));
    expect(slots(less, 1, 'produce:bake_bread')).toBe(20);
    expect(orders(less)).toEqual([['buy:wheat', 70, 165]]);
    const none = go(hand(BAKERY).do(['give', TOWN, 'wheat', -300]).advance(at(1, 0)));
    expect(slots(none, 1)).toBe(0);
  });

  it('同じ設備を持つ事業体がほかにあれば、しない', () => {
    // 採石場は町へ、窯は製パン所のまま
    const r = go(hand(QUARRY).advance(at(1, 0)));
    expect(new Set(jobs(r).map((j) => j.work))).toEqual(new Set(['quarry']));
    expect(jobs(go(new Days().advance(at(1, 0))))).toEqual([]);
    // 1 区画でも農場に残っていれば、町の区画があっても
    expect(jobs(go(new Days().do(['hand', FARM, TOWN, 1]).advance(at(1, 0))))).toEqual([]);
  });

  it('設備の 1 日の上限と、蔵の空きまで', () => {
    const both = hand(BAKERY, QUARRY);
    expect(slots(go(both.advance(at(1, 0)), small), 1, 'produce:bake_bread')).toBe(10);
    const buys = hand(BAKERY).do(['give', TOWN, 'wheat', -10], ['start', { kind: 'reserve_purchase', kg_per_day: 6, max_price: '100' }, 1, 1, 600]).advance(at(1, 0));
    expect(orders(go(buys, small))).toEqual([['buy:wheat', 6, 100], ['buy:wheat', 4, 165]]);
  });

  it('買っている途中の小麦は、目標までの分から引く', () => {
    const s = hand(BAKERY).do(['give', TOWN, 'wheat', -250], ['start', { kind: 'reserve_purchase', kg_per_day: 6, max_price: '100' }, 1, 1, 600]).advance(at(1, 0));
    expect(orders(go(s))).toEqual([['buy:wheat', 6, 100], ['buy:wheat', 90 - 50 - 6, 165]]);
  });

  it('パンの売り値は、小麦と賃金の原価の 110% と参考価格の高い方', () => {
    const ask = (...more: unknown[][]) => orders(go(hand(BAKERY).do(['give', TOWN, 'bread', 5], ...more).advance(at(1, 0)))).filter(([step]) => step === 'sell:bread');
    expect(ask()).toEqual([['sell:bread', 5, 200]]);
    // 小麦 150 + 1 枠の賃金 100 = 250
    expect(ask(['minimum', 400])).toEqual([['sell:bread', 5, 275]]);
  });

  it('約束した賃金は、町が払う求人の、まだ決まっていない人の分だけ', () => {
    const s = hand(QUARRY).do(['job', FARM, 2, 10], ['job', TOWN, 2, 2]);
    s.command(1, 'job.apply', { applications: [{ job_id: 'job_20001' }] }).advance(at(0, 23)).do(['cash', TOWN, RESERVE + 200]).advance(at(1, 0));
    const r = go(s);
    expect(of(r, 'shift.planned').map((e) => e.person)).toEqual([per(1)]);
    expect(slots(r, 1, 'produce:quarry')).toBe(4);
  });

  it('救済の積立には手を付けない', () => {
    const at_ = (more: number) => go(hand(BAKERY).do(['give', TOWN, 'wheat', -280], ['cash', TOWN, RESERVE + more]).advance(at(1, 0)));
    expect([orders(at_(0)), slots(at_(0))]).toEqual([[], 0]);
    expect([orders(at_(330)), slots(at_(330))]).toEqual([[['buy:wheat', 2, 165]], 0]);
    // 小麦の注文に取り置いた残り 100 で、4 枠の 1 件
    const rich = at_(70 * 165 + 100);
    expect([orders(rich)[0]?.[1], slots(rich)]).toEqual([70, 4]);
  });

  it('ほかの事業に出した求人の賃金を、2 度使わない', () => {
    const r = go(hand(BAKERY, QUARRY).do(['give', TOWN, 'wheat', -100], ['cash', TOWN, RESERVE + 900]).advance(at(1, 0)));
    expect([slots(r, 1, 'produce:bake_bread'), slots(r, 1, 'produce:quarry')]).toEqual([30, 4]);
  });

  it('焼いた分・売れ残り・働いている人の分は、もう頼まない', () => {
    const r = go(hand(BAKERY).seek(20).advance(at(1, 23)));
    expect(of(r, 'job.opened').filter((e) => e.way === 'substitute' && e.job.start_day === 1 && e.job.employer === TOWN).length).toBeGreaterThan(0);
    expect(r.rt.state.plans.actual[TOWN]?.['produce:bake_bread']?.[1]?.qty).toBe(30);
    const kept = go(hand(BAKERY).do(['give', TOWN, 'bread', 12]).advance(at(1, 0)));
    expect(slots(kept, 1, 'produce:bake_bread')).toBe(18);
  });

  it('焼けたパンは、次の板寄せに原価から決めた値段で出す', () => {
    const r = go(hand(BAKERY).seek(20).advance(at(1, 8, 1)));
    const mine = of(r, 'market.order_placed').map((e) => e.order).filter((o) => o.owner === TOWN && o.side === 'sell');
    expect(mine[0]?.origin).toMatchObject({ step: 'sell:bread', day: 1 });
    expect(mine.reduce((sum, o) => sum + (o.left ?? o.qty), 0)).toBeGreaterThan(0);
    expect(skipped(r)).toEqual([]);
  });

  it('救済の人数分のパンは売らずに残し、買いは出さない', () => {
    const r = go(hand(BAKERY).do(...poor(3)).advance(at(1, 23)).do(['give', TOWN, 'bread', 10]).advance(at(2, 0)));
    // 3 個は今日の救済の人へもう取り置いてあり、同じ数をこれから要る人へ残す
    expect([has(r, 'bread'), holds(r, 'ration')]).toMatchObject([10, [{ left: 1n }, { left: 1n }, { left: 1n }]]);
    expect(orders(r).map(([step]) => step)).not.toContain('relief:bread');
    expect(orders(r).find(([step]) => step === 'sell:bread')?.[1]).toBe(10 - 3 - 3);
  });

  it('採石: 1 日の輸出の枠まで切り、下限の値段で売る', () => {
    const r = go(hand(QUARRY).do(['give', TOWN, 'material', 3]).advance(at(1, 0)));
    expect(slots(r, 1, 'produce:quarry')).toBe(4);
    expect(orders(r)).toEqual([['sell:material', 3, 150]]);
    const s = hand(QUARRY).seek(20).advance(at(1, 23));
    const done = go(s);
    expect(done.rt.state.plans.actual[TOWN]?.['produce:quarry']?.[1]?.qty).toBe(4);
    expect(of(done, 'market.order_placed').filter((e) => e.order.owner === TOWN && e.order.origin?.step === 'sell:material').length).toBeGreaterThan(0);
  });

  it('農地: 種のある区画と作物に、1 日の世話の枠だけ人を出す', () => {
    const farm = (wheat: number, keep = 3) => hand(FARM).do(['shrink', TOWN, keep], ['give', TOWN, 'wheat', wheat]);
    expect(slots(go(farm(0).advance(at(1, 0))), 1, 'tend')).toBe(48);
    expect(jobs(go(farm(0).advance(at(1, 0))))[0]?.work).toBe('farm');
    expect(slots(go(farm(-270).advance(at(1, 0))), 1, 'tend')).toBe(32); // 種は 2 区画分
    // 種まきの季節の始めの 5 日を過ぎた空き地には出さない
    const { sow_window_days } = rules.economy.production.farm;
    expect(slots(go(farm(0).advance(at(sow_window_days, 0))), sow_window_days, 'tend')).toBe(0);
    // 植えた区画は、その日の世話の残りだけ
    const grown = go(farm(0).seek(20).advance(at(sow_window_days, 0)));
    expect(Object.values(grown.rt.state.land.parcels).filter((p) => p.holder === TOWN && p.crop)).toHaveLength(3);
    expect(slots(grown, sow_window_days, 'tend')).toBe(48);
  });

  it('農地: 満作までの残りが少ない作物には、その分だけ', () => {
    const { tend_slots_max_per_day: most, tend_slots_per_day } = rules.economy.production.farm;
    const s = hand(FARM).do(['shrink', TOWN, 1]);
    const days = (tend_slots_per_day * 30) / most;
    for (let d = 0; d < days; d++) s.do(['tend', TOWN, d === days - 1 ? most - 8 : most]).advance(at(d + 1, 0));
    const r = go(s);
    expect([slots(r, days - 1, 'tend'), slots(r, days, 'tend')]).toEqual([16, 8]);
  });
});

describe('全部を合わせた 2 日', () => {
  const FIRST: unknown[][] = [
    ...poor(2),
    ['hand', BAKERY, TOWN],
    ['hand', QUARRY, TOWN],
    ['give', TOWN, 'wheat', -40],
    ['hunger', 4, 2],
    ['start', { kind: 'food_subsidy', min_hunger: 1, max_cash: null, per_person_day: '50' }, 1, 3, 400],
    ['start', { kind: 'reserve_purchase', kg_per_day: 2, max_price: '100' }, 1, 3, 900],
    ['start', { kind: 'public_works', work: 'road', hourly_wage: '100' }, 1, 3, 1200],
  ];

  it('どこで止めても同じに続き、記録だけからも作り直せる', () => {
    const s = new Days().do(...FIRST).seek(8).advance(at(1, 9)).advance(at(2, 5));
    const r = go(s);
    for (const type of ['gov.subsidy_paid', 'job.opened', 'market.order_placed']) expect(of(r, type).length).toBeGreaterThan(0);
    expect(crashEverywhere(s.inputs, world)).toBe(r.txs.length);
    replayOnly(r, world);
  });

  it('時計の刻みによらない', () => {
    const seek = Array.from({ length: 8 }, (_, i) => ({ at: 0, person: i + 1, type: 'job.apply', payload: { applications: [{ wish: {} }] } }));
    advanceShapes(townBody(), at(2, 5), [{ at: 0, person: OP, type: 'test.do', payload: { steps: FIRST } }, ...seek], [97, 1440], world);
  });
});
