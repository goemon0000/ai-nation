// だれが事業体の名で動けるか、経営者が 1 人で決められない事（organizations.md §4・§6、economy.md §7）。
import './no-substitute.ts';
import { decodeState, encodeState } from '@ai-nation/core';
import { NAT } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { brokenInvariants, engineParts } from '../src/index.ts';
import { visibleTo } from '../src/kernel/commands.ts';
import { accept, defineCommand, type Flow } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import { enactLaw } from '../src/state/gov.ts';
import { orgs } from '../src/state/orgs.ts';
import { at, crashEverywhere, options, per, replayOnly, run, Script, townBody, type Run } from './harness.ts';

const [FARM, BAKERY, TOWN] = ['org_10001', 'org_20001', 'gov_10001'];
/** 時間給の中央値。はじめは契約が無いので規則の基準の額。 */
const MEDIAN = 100;
const MANAGER = 1;

/** 経営者・上限・承認・持分の動きを置く。総会と持分の売買（E3）がまだ無いので、試験用の命令で置く。 */
interface Seat {
  org?: string;
  manager?: number | null;
  cap?: number | null;
  /** [人（null はだれでも）, 時間給, 最後の日] */
  approvals?: [number | null, number, number][];
  /** [出した人, 受けた人, 日] */
  transfers?: [number, number, number][];
}
const tester: Flow = {
  name: 'tester',
  occurrences: {},
  commands: {
    'test.seat': defineCommand(Type.Record(Type.String(), Type.Unknown()), {
      budget: 'action',
      check: () => accept(null),
      run: (ctx, _, cmd) => void ctx.emit({ type: 'test.seat@1', visibility: 'admin', data: cmd.payload }),
    }),
    /** 1 日目から効く最低賃金。 */
    'test.minimum': defineCommand(Type.Object({ wage: Type.Integer() }), {
      budget: 'action',
      check: () => accept(null),
      run: (ctx, _, cmd) => void enactLaw(ctx, 'bill_990001', { topic: 'minimum_hourly_wage', value: BigInt(cmd.payload.wage) }, 1),
    }),
  },
};
const parts = engineParts();
const placed = (own: any, event: any): void => {
  const { org = FARM, manager, cap, approvals, transfers } = structuredClone(event.data) as Seat;
  const o = own.orgs[org as string];
  if (manager !== undefined) o.manager = manager && per(manager);
  if (cap !== undefined) o.manager_pay_cap = cap && BigInt(cap);
  if (approvals) o.approvals = approvals.map(([n, wage, until_day]) => ({ person: n && per(n), hourly_wage: BigInt(wage), until_day }));
  for (const [from, to, day] of transfers ?? []) own.transfers.push({ org_id: org, from: per(from), to: per(to), day });
};
const world = options({
  registry: buildRegistry({
    ...parts,
    modules: parts.modules.map((m) => (m === orgs ? { ...orgs, appliers: { ...orgs.appliers, 'test.seat@1': placed } } : m)) as typeof parts.modules,
    flows: [...parts.flows, tester],
  }),
});

class Town extends Script {
  private jobs = 0;
  constructor(seat: Seat = {}) {
    super(townBody());
    this.advance(0).seat({ manager: MANAGER, ...seat });
  }
  seat(seat: Seat): this {
    return this.command(30, 'test.seat', seat);
  }
  /** `owner` の名での小麦の売り注文。 */
  sell(n: number, owner?: string, price = 150): this {
    return this.command(n, 'market.place', { ...(owner && { owner }), orders: [{ market: 'wheat', side: 'sell', price: `${price}`, qty: 10 }] });
  }
  /** 農場の求人。`more` で変える。 */
  offer(hourly_wage: number, more: object = {}): this {
    this.jobs++;
    const job = { employer: FARM, work: 'farm', hourly_wage: `${hourly_wage}`, start_day: 0, start_minute: 540, slots: 16, days: 1, openings: 1 };
    return this.command(MANAGER, 'job.offer', { ...job, ...more });
  }
  /** 最後の求人への応募。 */
  apply(...who: number[]): this {
    for (const n of who) this.command(n, 'job.apply', { applications: [{ job_id: `job_${this.jobs}0001` }] });
    return this;
  }
}
/** 命令の結果。断られた時は規則の名前（無ければ符号）。最初の `test.seat` は除く。 */
const said = (r: Run): string[] => r.results.slice(1).map(({ error }: any) => (error ? (error.details?.rule ?? error.rule ?? error.code) : 'ok'));
const go = (s: Script): Run => {
  const r = run(s.inputs, world);
  expect(brokenInvariants(r.rt)).toEqual([]);
  return r;
};
const ask = (s: Script): string[] => said(go(s));
const orders = (r: Run) => Object.values(r.rt.state.market.orders).filter((o) => o.market === 'wheat' && [FARM, per(1), per(2)].includes(o.owner));
const hired = (r: Run): string[] => Object.values(r.rt.state.labor.contracts).map((c) => c.person);

describe('事業体の名での売買', () => {
  it('経営者は事業体の口座で注文し、取り替え、取り消す', () => {
    const s = new Town().sell(1, FARM);
    const placed = go(s);
    const [order] = orders(placed);
    const farm = placed.rt.state.orgs.orgs[FARM as string];
    expect(order).toMatchObject({ owner: FARM, acc: farm?.acc, left: 10 });
    expect(Object.values(placed.rt.state.ledger.holds).filter((h) => h.acc === farm?.acc && h.asset !== NAT)).toHaveLength(1);
    const order_id = order?.id;
    s.command(1, 'market.replace', { owner: FARM, orders: [{ order_id, price: '160', qty: 5 }] }).advance(at(0, 2));
    const changed = go(s);
    expect(orders(changed).map((o) => [o.owner, o.limit, o.left])).toEqual([[FARM, 160n, 5]]);
    s.command(1, 'market.cancel', { owner: FARM, order_ids: [order_id] }).advance(at(0, 4));
    const r = go(s);
    expect([said(r), orders(r)]).toEqual([['ok', 'ok', 'ok'], []]);
    // 記録には、事業体と、決めた人の両方が残る
    const events = r.events.filter((e) => ['market.order_placed@1', 'market.change_requested@1'].includes(e.type) && e.actor === FARM);
    expect(events.map((e) => (e.data as { person?: string }).person)).toEqual([per(1), per(1), per(1)]);
    crashEverywhere(s.inputs, world);
    replayOnly(r, world);
  });

  it('自分の注文は、名を書いても書かなくても自分の物', () => {
    const r = go(new Town().sell(1).sell(1, per(1)));
    // 小麦を持っていないので断られる。事業体の小麦は使わない
    expect(said(r).every((x) => x !== 'ok' && x !== 'FORBIDDEN')).toBe(true);
    const buy = (owner?: string) => ({ ...(owner && { owner }), orders: [{ market: 'wheat', side: 'buy', price: '1', qty: 1 }] });
    const own = go(new Town().command(1, 'market.place', buy()).command(1, 'market.place', buy(per(1))));
    expect([said(own), orders(own).map((o) => o.owner)]).toEqual([['ok', 'ok'], [per(1), per(1)]]);
    const events = own.events.filter((e) => e.type === 'market.order_placed@1' && e.actor === per(1));
    expect(events.map((e) => 'person' in (e.data as object))).toEqual([false, false]);
  });

  it('経営者のほかは、その名で動けない。町と、知らない相手の名でも動けない', () => {
    expect(ask(new Town().sell(2, FARM).sell(1, BAKERY).sell(1, TOWN).sell(1, per(2)).sell(1, 'org_990001'))).toEqual(Array(5).fill('FORBIDDEN'));
    expect(ask(new Town({ manager: null }).sell(1, FARM))).toEqual(['FORBIDDEN']);
  });

  it('自分の名では、事業体の注文を変えられない', () => {
    const s = new Town().sell(1, FARM);
    const order_id = orders(go(s))[0]?.id;
    s.command(1, 'market.cancel', { order_ids: [order_id] }).command(1, 'market.replace', { orders: [{ order_id, price: '160', qty: 5 }] });
    s.command(2, 'market.cancel', { owner: FARM, order_ids: [order_id] });
    const r = go(s.advance(at(0, 2)));
    expect(said(r).map((x) => x === 'ok')).toEqual([true, false, false, false]);
    expect(orders(r).map((o) => [o.limit, o.left])).toEqual([[150n, 10]]);
  });
});

describe('事業体の中の出来事', () => {
  it('出資者と経営者だけに見える', () => {
    const { rt } = go(new Town({ manager: 5 }));
    const state = decodeState(encodeState(rt.state)) as any;
    for (const n of [5, 6]) delete state.orgs.orgs[FARM as string].shares[per(n)];
    const seenBy = (scope: string) => [1, 5, 6].map((n) => visibleTo(state, per(n), scope));
    expect(seenBy(`org:${FARM}`)).toEqual([true, true, false]);
    expect(seenBy(`org:${BAKERY}`)).toEqual([true, true, true]);
    expect(seenBy('org:org_990001')).toEqual([false, false, false]);
  });

  it('町の範囲は町長・職務代理・町議だけに見える', () => {
    const { rt } = go(new Town());
    const state = decodeState(encodeState(rt.state)) as any;
    const seenBy = (scope: string) => [1, 2, 3, 4].map((n) => visibleTo(state, per(n), scope));
    expect(seenBy(`gov:${TOWN}`)).toEqual([false, false, false, false]);
    const term = (n: number) => ({ person: per(n), from_day: 0, until_day: 9, seen_ms: 0, missed: 0 });
    Object.assign(state.gov.offices, { mayor: term(1), acting_mayor: per(2), council: [term(3)] });
    expect(seenBy(`gov:${TOWN}`)).toEqual([true, true, true, false]);
    expect(seenBy('gov:gov_990001')).toEqual([false, false, false, false]);
  });

  it('命令の返事に、事業体の注文の記録が入る', () => {
    const r = go(new Town().sell(1, FARM));
    const types = r.results[1]?.events?.map((seq) => r.events.find((e) => e.seq === seq)?.type);
    expect(types).toEqual(['market.order_placed@1', 'command.handled@1']);
  });

  it('経営者と事業体が同じ板寄せで約定したら、出資者に知らせる。数は出さない', () => {
    const buy = (s: Script, n: number) => s.command(n, 'market.place', { orders: [{ market: 'wheat', side: 'buy', price: '150', qty: 1 }] });
    const told = (s: Script) => {
      const r = go(s.advance(at(0, 2)));
      expect(r.events.filter((e) => e.type === 'market.settled@1' && (e.data as any).market === 'wheat')).toHaveLength(1);
      return r.events.filter((e) => e.type === 'org.manager_traded@1').map((e) => [e.visibility, e.data]);
    };
    const minute = expect.any(Number);
    expect(told(buy(new Town().sell(1, FARM), 1))).toEqual([[`org:${FARM}`, { org_id: FARM, manager: per(1), market: 'wheat', minute }]]);
    // ほかの人だけが買った時と、経営者の注文が約定しなかった時
    expect(told(buy(new Town().sell(1, FARM), 2))).toEqual([]);
    const low = new Town().sell(1, FARM).command(1, 'market.place', { orders: [{ market: 'wheat', side: 'buy', price: '140', qty: 1 }] });
    expect(told(buy(low, 2))).toEqual([]);
  });
});

describe('経営者がいつ動いたか', () => {
  const seen = (r: Run) => r.events.filter((e) => e.type === 'org.manager_seen@1').map((e) => [e.game_time, (e.data as { org_id: string }).org_id]);

  it('注文・求人・取り下げ・解雇で新しくなり、自分だけの事では変わらない', () => {
    const s = new Town().advance(10).sell(1, FARM).sell(1, FARM);
    const order = { orders: [{ market: 'wheat', side: 'buy', price: '1', qty: 1 }] };
    s.advance(20).command(1, 'market.place', order).command(1, 'job.offer', { employer: per(1), work: 'help', hourly_wage: '4', start_day: 0, start_minute: 540, slots: 16, days: 1, openings: 1 });
    s.advance(30).command(MANAGER, 'job.offer', { employer: FARM, work: 'farm', hourly_wage: '4', start_day: 0, start_minute: 540, slots: 16, days: 3, openings: 1 });
    s.command(5, 'job.apply', { applications: [{ job_id: 'job_20001' }] });
    s.advance(40).command(MANAGER, 'job.offer', { employer: FARM, work: 'farm', hourly_wage: '4', start_day: 2, start_minute: 540, slots: 16, days: 1, openings: 1 });
    s.advance(50).command(MANAGER, 'job.withdraw', { job_id: 'job_30001' });
    s.advance(at(0, 15)).command(MANAGER, 'job.dismiss', { contract_id: 'ctr_10001' });
    const before = go(s);
    expect(said(before)).toEqual(Array(9).fill('ok'));
    // 同じ時に 2 度動いても、記録は 1 つ
    expect(seen(before)).toEqual([10, 30, 40, 50, at(0, 15)].map((minute) => [minute, FARM]));
    const farm = (r: Run) => r.rt.state.orgs.orgs[FARM as string]?.manager_seen_ms;
    expect(farm(before)).toBe(before.rt.state.progress.uptime_ms);
    const later = go(s.advance(at(0, 16)));
    expect(farm(later)).toBe(farm(before));
    expect(later.rt.state.progress.uptime_ms).toBeGreaterThan(farm(later) ?? 0);
    replayOnly(later, world);
    // 持ち主だけに見える
    expect(new Set(before.events.filter((e) => e.type === 'org.manager_seen@1').map((e) => e.visibility))).toEqual(new Set([`org:${FARM}`]));
  });

  it('経営者でない人の動きは、記録にならない', () => {
    const { rt } = go(new Town());
    const state = decodeState(encodeState(rt.state)) as any;
    const own = state.orgs;
    const note = (n: number) => orgs.appliers['org.manager_seen@1']?.(own, { data: { org_id: FARM, manager: per(n), uptime_ms: 7 } } as any, state);
    expect(() => note(5)).toThrow(`${per(5)} does not manage ${FARM}`);
    note(MANAGER);
    expect(own.orgs[FARM as string]?.manager_seen_ms).toBe(7);
  });
});

describe('高い賃金の求人', () => {
  const HIGH = 'org.self_dealing';
  const offers = (seat: Seat, ...wages: number[]): string[] => ask(wages.reduce((s, w) => s.offer(w), new Town(seat)));

  it('中央値の 150% を超える求人は、総会が認めた額まで', () => {
    expect(offers({}, (MEDIAN * 3) / 2, (MEDIAN * 3) / 2 + 1)).toEqual(['ok', HIGH]);
    expect(offers({ approvals: [[null, 200, 0]] }, 200, 201)).toEqual(['ok', HIGH]);
    expect(offers({ approvals: [[5, 200, 0], [null, 180, 0]] }, 200, 201)).toEqual(['ok', HIGH]);
    expect(offers({ cap: 300 }, 300, 301)).toEqual(['ok', HIGH]);
  });

  it('法の最低賃金ちょうどなら、いくら高くても承認は要らない。経営者と近い人には要る', () => {
    const paid = (minimum: number, wage: number, seat: Seat = {}) => new Town(seat).command(30, 'test.minimum', { wage: minimum }).advance(at(1, 0)).offer(wage, { start_day: 1 });
    expect([200, 201].map((wage) => ask(paid(200, wage)))).toEqual([['ok', 'ok'], ['ok', HIGH]]);
    expect(ask(paid(120, 151))).toEqual(['ok', HIGH]);
    expect(ask(paid(200, 200, { transfers: [[MANAGER, 5, 0]] }).apply(5, 6))).toEqual(['ok', 'ok', HIGH, 'ok']);
  });

  it('経営者だけへの承認では、求人を出せない。だれも雇えないため', () => {
    expect(offers({ approvals: [[MANAGER, 200, 0]] }, 200)).toEqual([HIGH]);
    expect(offers({ approvals: [[MANAGER, 200, 0], [5, 180, 0]] }, 180, 181)).toEqual(['ok', HIGH]);
  });

  it('期限の過ぎた承認は使えない', () => {
    const later = (until: number) => ask(new Town({ approvals: [[null, 200, until]] }).advance(at(1, 0)).offer(200, { start_day: 1 }));
    expect([later(1), later(0)]).toEqual([['ok'], [HIGH]]);
  });

  it('人が自分で雇う時は、いくらでもよい', () => {
    expect(ask(new Town().offer(MEDIAN * 4, { employer: per(1) }))).toEqual(['ok']);
  });
});

describe('だれが働けるか', () => {
  const [HIGH, PAY] = ['org.self_dealing', 'org.manager_pay'];
  /** 時間給 `wage` の求人へ、`who` が応募した時の返事。 */
  const applying = (seat: Seat, wage: number, ...who: number[]): string[] => {
    const all = ask(new Town(seat).offer(wage).apply(...who));
    expect(all[0]).toBe('ok');
    return all.slice(1);
  };

  it('自分の求人では働けない', () => {
    expect(ask(new Town().offer(4, { employer: per(1) }).apply(1, 2))).toEqual(['ok', 'FORBIDDEN', 'ok']);
  });

  it('経営者は、総会の決めた上限まで。無ければ中央値まで', () => {
    expect([applying({}, 100, 1), applying({}, 101, 1)]).toEqual([['ok'], [PAY]]);
    expect([applying({ cap: 50 }, 50, 1), applying({ cap: 50 }, 51, 1)]).toEqual([['ok'], [PAY]]);
    // 経営者の上限も、だれでもよいという承認も、ほかの人の賃金とは別の事
    expect(applying({ cap: 300 }, 300, 1, 2)).toEqual(['ok', HIGH]);
    expect(applying({ approvals: [[null, 200, 0], [1, 200, 0]] }, 200, 1, 2)).toEqual([PAY, 'ok']);
  });

  it('150% を超える賃金は、名指しか、だれでもよいという承認のある人だけ', () => {
    expect(applying({ approvals: [[5, 200, 0]] }, 200, 5, 6)).toEqual(['ok', HIGH]);
    expect(applying({ approvals: [[null, 200, 0]] }, 200, 5, 6)).toEqual(['ok', 'ok']);
    expect(applying({ approvals: [[5, 200, 0], [6, 199, 0]] }, 200, 5, 6)).toEqual(['ok', HIGH]);
  });

  it('90 日のうちに経営者と持分をやり取りした人は、中央値を超えると名指しの承認が要る', () => {
    const transfers: Seat['transfers'] = [[MANAGER, 5, -90], [6, MANAGER, -90], [MANAGER, 7, -91], [8, 9, 0]];
    const all = [5, 6, 7, 8, 9];
    expect(applying({ transfers }, 100, ...all)).toEqual(Array(5).fill('ok'));
    expect(applying({ transfers }, 101, ...all)).toEqual([HIGH, HIGH, 'ok', 'ok', 'ok']);
    expect(applying({ transfers, approvals: [[null, 200, 0], [5, 101, 0]] }, 101, ...all)).toEqual(['ok', HIGH, 'ok', 'ok', 'ok']);
    // ほかの事業体の持分のやり取りでも、経営者と近い
    const elsewhere = new Town().seat({ org: BAKERY as string, transfers: [[MANAGER, 5, 0]] }).offer(101).apply(5);
    expect(ask(elsewhere).slice(1)).toEqual(['ok', HIGH]);
  });

  it('雇う時にもう一度見る', () => {
    const s = new Town().offer(120).apply(5);
    const hour = at(0, 8);
    expect(hired(go(new Town().offer(120).apply(5).advance(hour)))).toEqual([per(5)]);
    expect(hired(go(s.seat({ transfers: [[MANAGER, 5, 0]] }).advance(hour)))).toEqual([]);
    // 応募の後で経営者が代わる
    const swapped = (cap: number | null) => go(new Town().offer(120).apply(5).seat({ manager: 5, cap }).advance(hour));
    expect([hired(swapped(null)), hired(swapped(120))]).toEqual([[], [per(5)]]);
  });

  it('中央値は、支払った勤務の賃金から決まる', () => {
    const s = new Town();
    for (const n of [5, 6, 7]) s.offer(40).apply(n);
    const next = { start_day: 1 };
    // 払う前は基準の 100、払った後は 40
    expect(ask(s.advance(at(0, 12)).offer(150, next)).slice(-1)).toEqual(['ok']);
    s.advance(at(0, 14)).offer(60, next).offer(41, next).apply(MANAGER).offer(61, next);
    expect(ask(s).slice(-4)).toEqual(['ok', 'ok', PAY, HIGH]);
  });
});

describe('壊れた状態を見つける', () => {
  const broken = (edit: (farm: any, state: any) => void): string[] => {
    const { rt } = go(new Town({ approvals: [[5, 200, 0], [null, 200, 0]] }));
    const state = decodeState(encodeState(rt.state)) as any;
    edit(state.orgs.orgs[FARM as string], state);
    return brokenInvariants({ ...rt, state } as typeof rt).filter((x) => x.startsWith('orgs:'));
  };
  it.each<[string, (farm: any, state: any) => void, string]>([
    ['居ない経営者', (o) => (o.manager = 'per_990001'), `orgs: per_990001 manages ${FARM}, but does not exist`],
    ['先の時に動いた経営者', (o, s) => (o.manager_seen_ms = s.progress.uptime_ms + 1), `orgs: the manager of ${FARM} acts in the future`],
    ['居ない人への承認', (o) => (o.approvals[0].person = 'per_990001'), `orgs: ${FARM} has a bad approval of 200`],
    ['0 の承認', (o) => (o.approvals[1].hourly_wage = 0n), `orgs: ${FARM} has a bad approval of 0`],
  ])('%s', (_, edit, message) => {
    expect(broken(() => {})).toEqual([]);
    expect(broken(edit)).toEqual([message]);
  });
});
