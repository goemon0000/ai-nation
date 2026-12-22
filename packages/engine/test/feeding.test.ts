// 救済と、パンと小麦の特別な市場（経済 §4.1）。町・パン屋・行商人のいる小さい世界で、日の流れを通して見る。
import './no-substitute.ts';
import { batchId, compareId, decodeState, encodeState, tiebreakKey } from '@ai-nation/core';
import { EXT, type LedgerOp } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { brokenInvariants, engineParts } from '../src/index.ts';
import { accept, defineCommand, type Ctx, type Flow } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import { foundTown } from '../src/state/gov.ts';
import { land, leaseParcel } from '../src/state/land.ts';
import { openPeddler, placeOrder } from '../src/state/market.ts';
import { endowOrg, foundOrg } from '../src/state/orgs.ts';
import { labor } from '../src/state/labor.ts';
import { changeHunger, people } from '../src/state/people.ts';
import { recordTransfer, repayAdvance } from '../src/state/relief.ts';
import { acc, at, crashEverywhere, DAY, economyHash, options, per, replayOnly, rules, run, Script, townBody, type PersonInput } from './harness.ts';

const post = (ctx: Ctx, asset: string, from: string, to: string, qty: number): void => {
  if (qty === 0) return;
  const ledger: LedgerOp[] = [{ op: 'post', asset, legs: [[from, `-${qty}`], [to, `${qty}`]] }];
  ctx.emit({ type: 'test.noted@1', visibility: 'admin', data: {}, ledger });
};
const DOES: Record<string, (ctx: Ctx, ...args: any[]) => unknown> = {
  post,
  /** 自由なお金を全部出す。 */
  drain: (ctx, from, to) => post(ctx, 'NAT', from, to, Number(ctx.ledger.available(from, 'NAT'))),
  hold: (ctx, account, asset, amt) => {
    const id = ctx.peek('hld');
    const ledger: LedgerOp[] = [{ op: 'hold', id, acc: account, asset, amt: `${amt}`, purpose: 'test' }];
    ctx.emit({ type: 'test.noted@1', visibility: 'admin', data: {}, alloc: [id], ledger });
  },
  transfer: (ctx, person, value) => recordTransfer(ctx, person, BigInt(value)),
  hunger: (ctx, person, value) => changeHunger(ctx, [[person, value]]),
  order: (ctx, o) => placeOrder(ctx, { by: 'plan', origin: null, accept_no: 1, ...o, limit: BigInt(o.limit) }),
  repay: (ctx, person, from, most) => repayAdvance(ctx, person, from, BigInt(most)),
  /** 事業体が払えなかった賃金。 */
  owe: (ctx, employer, amount) => ctx.emit({ type: 'test.owed@1', visibility: 'admin', data: { employer, amount } }),
  harvest: (ctx, day) => ctx.emit({ type: 'test.harvest@1', visibility: 'admin', data: { day } }),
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

interface World {
  people: PersonInput[];
  /** 町のお金・新人の積立・小麦・パン（最初の日の物）。 */
  nat?: number;
  fund?: number;
  wheat?: number;
  bread?: number;
  bakery?: Record<string, number>;
  /** 製パンの持分。書かなければ per(1) が全部。 */
  shares?: Record<string, number>;
  /** もう 1 つの事業体（採石）の在庫。持分は製パンと同じ。 */
  quarry?: Record<string, number>;
  /** 区画の持ち主。 */
  parcels?: (string | null)[];
  peddler?: number;
  town?: false;
  relief?: Partial<(typeof rules)['economy']['relief']>;
}
const parts = engineParts();
const { economy } = rules;
function worldOf(w: World) {
  const modules = [
    { ...people, appliers: { ...people.appliers, 'test.noted@1': () => {} } },
    {
      ...land,
      appliers: { ...land.appliers, 'test.harvest@1': (own: any, e: any) => void (own.last_harvest_day = e.data.day) },
    },
    {
      ...labor,
      appliers: {
        ...labor.appliers,
        'test.owed@1': (own: any, e: any) =>
          void (own.unpaid['ctr_990001:0'] = { contract_id: 'ctr_990001', person: per(1), employer: e.data.employer, day: 0, amount: BigInt(e.data.amount) }),
      },
    },
    ...parts.modules.filter((m) => m !== people && m !== land && m !== labor),
  ];
  return options({
    registry: buildRegistry({
      ...parts,
      modules,
      flows: [...parts.flows, tester],
      genesis: (ctx, body) => {
        parts.genesis(ctx, body);
        if (w.town === false) return;
        const at = ctx.peek('acc');
        foundTown(ctx, { name: 'Testville', nat: BigInt(w.nat ?? 0), fund: BigInt(w.fund ?? 0), wheat_kg: w.wheat ?? 0 });
        post(ctx, 'bread:0', EXT.produce, at, w.bread ?? 0);
        const bakery = foundOrg(ctx, 'bakery', 'Bakery');
        const shares = w.shares ?? { [per(1)]: 1 };
        const goodsOf = (stock: Record<string, number> = {}) => Object.entries(stock).map(([asset, n]) => ({ asset, amount: `${n}` }));
        endowOrg(ctx, bakery, { nat: '0', goods: goodsOf(w.bakery), shares });
        for (const holder of w.parcels ?? []) leaseParcel(ctx, null, holder);
        if (w.peddler !== 0) openPeddler(ctx, BigInt(w.peddler ?? 10_000));
        if (w.quarry) endowOrg(ctx, foundOrg(ctx, 'quarry', 'Quarry'), { nat: '0', goods: goodsOf(w.quarry), shares });
      },
    }),
    rules: {
      ...rules,
      economy: {
        ...economy,
        relief: { ...economy.relief, ...w.relief },
        // 行商人が毎日持ってくる 1 個は、数えるじゃまになるので止める
        merchant: { ...economy.merchant, import_cap_per_day: { ...economy.merchant.import_cap_per_day, bread: 0 } },
      },
    },
  });
}

/** 最後に、試験の手を使う人（お金持ちで、注文しない）を 1 人足す。 */
class Days extends Script {
  readonly opt: ReturnType<typeof worldOf>;
  readonly op: number;
  readonly town: string;
  readonly bakery: string;
  readonly peddler: string;
  constructor(w: World) {
    super([...w.people, { name: 'Op', nat: '10000000' }]);
    this.opt = worldOf(w);
    this.op = w.people.length + 1;
    [this.town, this.bakery, this.peddler] = [1, 2, 3].map((n) => acc(this.op + n)) as [string, string, string];
  }
  do(...steps: [string, ...unknown[]][]): this {
    return this.command(this.op, 'test.do', { steps });
  }
  /** 操作役が渡す。 */
  give(to: string, nat: number): this {
    return this.do(['post', 'NAT', acc(this.op), to, nat]);
  }
  place(n: number, side: 'buy' | 'sell', price: number, qty = 1, days = 1, market = 'bread'): this {
    return this.command(n, 'market.place', { orders: [{ market, side, price: `${price}`, qty, days }] });
  }
  buy(n: number, price: number, qty = 1, days = 1): this {
    return this.place(n, 'buy', price, qty, days);
  }
  sell(n: number, price: number, qty = 1, days = 1): this {
    return this.place(n, 'sell', price, qty, days);
  }
  run() {
    const r = run(this.inputs, this.opt);
    const state = r.rt.state;
    expect(brokenInvariants(r.rt)).toEqual([]);
    const of = (type: string): any[] => r.events.filter((e) => e.type === `${type}@1`).map((e) => ({ at: e.game_time, ...(e.data as object) }));
    return {
      ...r,
      state,
      relief: state.relief,
      of,
      codes: r.results.map((x: any) => x.error?.code ?? x.code ?? 'ok'),
      has: (account: string, asset = 'NAT'): number => Number(state.ledger.balances[account]?.[asset] ?? 0n),
      hunger: (n: number) => state.people.persons[per(n)]?.hunger,
      ate: () => of('person.ate').map((e) => [e.at, e.id ?? e.person_id]),
      /** 渡した先と出どころ。 */
      got: () => of('relief.allocated').map((e) => [e.at, e.person_id, e.source]),
    };
  }
}
const P = (nat: number, goods: Record<string, number> = {}, more: PersonInput = {}): PersonInput => ({ name: 'P', nat: `${nat}`, goods, ...more });
const lotOf = (seed: string, window: string, purpose: string, ids: string[]): string[] =>
  [...ids].sort((a, b) => (tiebreakKey(seed, window, purpose, a, 0) < tiebreakKey(seed, window, purpose, b, 0) ? -1 : 1));

describe('who is in need', () => {
  it('needs no bread and less than the line, with wheat and material at their price', () => {
    const r = new Days({
      people: [P(299), P(300), P(0, { bread: 1 }), P(149, { wheat: 1 }), P(150, { wheat: 1 }), P(50, { material: 1 }), P(49, { material: 1 })],
      bread: 5,
    })
      .advance(30)
      .run();
    const needy = [per(1), per(4), per(7)];
    expect(r.relief.today?.eligible).toEqual(needy);
    // 全員に渡せる時は ID の順
    expect(r.got()).toEqual(needy.map((id) => [0, id, 'town_stock']));
    expect(r.events.find((e) => e.type === 'relief.assessed@1')?.visibility).toBe('admin');
  });

  it('counts money and bread that are on hold for orders', () => {
    const w = new Days({ people: [P(450), P(0, { bread: 2 }), P(0)], peddler: 0 });
    w.advance(at(0, 5)).place(1, 'buy', 225, 2, 2, 'wheat').sell(2, 300, 2, 2);
    const r = w.advance(at(1, 0, 30)).run();
    expect(r.codes).toEqual(['ok', 'ok']);
    expect(r.relief.today?.eligible).toEqual([per(3)]);
  });

  it('adds back what was given away, up to the last day of the window', () => {
    const w = new Days({ people: [P(0)], bread: 1, relief: { addback_days: 2 } });
    w.advance(at(0, 5)).do(['transfer', per(1), 300]);
    const r = w.advance(at(2, 5)).run();
    expect(r.of('relief.assessed').map((e) => e.eligible)).toEqual([[per(1)], [], []]);
    expect(r.relief.transfers).toEqual({ [per(1)]: { 0: 300n } });
    const later = w.advance(at(3, 5)).run();
    expect(later.relief.today?.eligible).toEqual([per(1)]);
    expect(later.relief.transfers).toEqual({});
  });

  it('opens the day in a world without a town too', () => {
    const r = new Days({ people: [P(0)], town: false }).advance(at(1, 1)).run();
    expect(r.of('relief.assessed').map((e) => e.eligible)).toEqual([[], []]);
    expect(r.got()).toEqual([]);
    expect(r.of('relief.shortfall')).toEqual([]);
    expect(r.relief.yesterday?.unfilled).toEqual([]);
  });
});

describe('what the town gives', () => {
  const three = [P(0), P(0), P(0)];

  it('gives its own bread first, then buys from the peddler', () => {
    const w = new Days({ people: three, bread: 1, nat: 10_000 }).advance(30);
    const r = w.run();
    expect(r.got().map(([, , source]) => source)).toEqual(['town_stock', 'emergency_import', 'emergency_import']);
    expect(r.has(w.town)).toBe(9400);
    expect(r.has(w.peddler)).toBe(10_600);
    expect(r.relief.rations.imported).toBe(2);
    // 人には取り置きだけで、まだ渡っていない
    expect(Object.keys(r.relief.today?.kept ?? {})).toEqual([per(1), per(2), per(3)]);
  });

  it('says why there was nothing: money on hold cannot be used', () => {
    const w = new Days({ people: three, nat: 300, fund: 10_000 }).advance(30);
    const r = w.run();
    expect(r.got()).toHaveLength(1);
    expect(r.of('relief.shortfall').map((e) => e.reasons)).toEqual([['town_stock', 'town_funds'], ['town_stock', 'town_funds']]);
    expect(r.has(w.town)).toBe(10_000);
    expect(r.relief.today?.eligible).toHaveLength(3);
  });

  it('says why there was nothing: imports have a limit, and need a peddler', () => {
    const capped = new Days({ people: three, nat: 10_000, relief: { emergency_import_cap_per_day: 1 } }).advance(30).run();
    expect(capped.got()).toHaveLength(1);
    expect(capped.of('relief.shortfall').map((e) => e.reasons)).toEqual([['town_stock', 'import_cap'], ['town_stock', 'import_cap']]);
    const alone = new Days({ people: three, nat: 10_000, peddler: 0 }).advance(30).run();
    expect(alone.got()).toEqual([]);
    expect(alone.of('relief.shortfall')).toHaveLength(3);
  });

  it('serves who went short yesterday first, before who is hungrier', () => {
    // 1 は朝に町のパンをもらう。2 は昼にお金を失い、食事の時に町に何もない
    const w = new Days({ people: [P(0), P(300)], bread: 1 });
    w.advance(at(0, 12)).do(['drain', acc(2), acc(3)]);
    w.advance(at(0, 20)).do(['hunger', per(1), 5]).give(w.town, 300);
    const r = w.advance(at(1, 1)).run();
    expect([r.hunger(1), r.hunger(2)]).toEqual([4, 1]);
    expect(r.relief.yesterday?.short).toEqual({ [per(2)]: ['town_stock', 'town_funds'] });
    expect(r.got().slice(1)).toEqual([[DAY, per(2), 'emergency_import']]);
  });

  it('serves the hungrier first', () => {
    // 抽選なら最後になる人を、いちばん空腹にする
    const { seed } = new Days({ people: three }).advance(1).run().state.world;
    const last = lotOf(seed, `relief.assess:${DAY}`, 'relief_allocation', [1, 2, 3].map(per))[2] as string;
    const w = new Days({ people: three });
    w.advance(at(0, 20)).do(['hunger', last, 3]).give(w.town, 300);
    const r = w.advance(at(1, 1)).run();
    expect(r.got()).toEqual([[DAY, last, 'emergency_import']]);
  });

  it('draws lots among equals', () => {
    const w = new Days({ people: Array.from({ length: 6 }, () => P(0)), bread: 2 }).advance(30);
    const r = w.run();
    const ids = [1, 2, 3, 4, 5, 6].map(per);
    const drawn = lotOf(r.state.world.seed, 'relief.assess:0', 'relief_allocation', ids);
    expect(r.got().map(([, id]) => id)).toEqual(drawn.slice(0, 2));
    // ID の順とは違う場面であること
    expect([...drawn.slice(0, 2)].sort(compareId)).not.toEqual(ids.slice(0, 2));
  });
});

describe('bread for who owns a part of a business', () => {
  // per(1) は製パンの持分を全部持つ。per(2) は何も持たない
  const two = [P(0), P(0)];
  const town = (bakery: Record<string, number>, more: Partial<World> = {}) => new Days({ people: two, nat: 10_000, bakery, ...more });
  const lent = (d: Days) => d.run().relief.advances;

  it('is an advance: what the import cost, or the base price out of the stock', () => {
    const bought = town({ wheat: 10 }).advance(30);
    const r = bought.run();
    expect(r.got()).toHaveLength(2);
    expect(r.relief.advances).toEqual({ [per(1)]: 300n });
    expect(r.of('relief.allocated').map((e) => [e.person_id, e.advance]).sort()).toEqual([[per(1), '300'], [per(2), '0']]);
    expect(lent(town({ wheat: 10 }, { bread: 2 }).advance(30))).toEqual({ [per(1)]: 200n });
    replayOnly(r, bought.opt);
  });

  it('is never more than the shares are worth: money and stock at the base price, less the wages owed', () => {
    // 救済は日の初めに決まる。1 日目は何も持たず、その日のうちに渡した物を 2 日目の救済で見る
    const worth = (...steps: [string, ...unknown[]][]) => lent(town({}).advance(5).do(...steps).advance(at(1, 0, 30)))[per(1)] ?? 0n;
    const money = (d: number): [string, ...unknown[]] => ['post', 'NAT', acc(3), acc(5), d];
    const good = (asset: string): [string, ...unknown[]] => ['post', asset, EXT.produce, acc(5), 1];
    expect([worth(), worth(good('wheat')), worth(good('bread:0')), worth(good('material'))]).toEqual([0n, 150n, 200n, 250n]);
    expect(worth(money(120))).toBe(120n);
    // 予約した分も数える
    expect(worth(money(120), ['hold', acc(5), 'NAT', 100])).toBe(120n);
    expect(worth(good('wheat'), ['owe', 'org_10001', 40])).toBe(110n);
    expect(worth(good('wheat'), ['owe', 'org_10001', 150])).toBe(0n);
    expect(worth(good('wheat'), ['owe', 'org_990001', 40])).toBe(150n);
  });

  it('adds up from day to day, up to that worth', () => {
    const d = town({ wheat: 3 });
    const days = [0, 1, 2].map((day) => lent(d.advance(at(day, 0, 30))));
    expect(days).toEqual([300n, 450n, 450n].map((owed) => ({ [per(1)]: owed })));
  });

  it('stays owed when the shares lose their worth', () => {
    const d = town({ wheat: 3 }).advance(30).do(['post', 'wheat', acc(5), EXT.consume, 3]).advance(at(1, 0, 30));
    expect(lent(d)).toEqual({ [per(1)]: 300n });
    expect(d.run().got()).toHaveLength(4);
  });

  it('looks at the part that each person has, in all businesses together', () => {
    // 小麦 1 kg は 150、石材 1 個は 250（基準の価格）
    const both = (shares: Record<string, number>, quarry?: Record<string, number>) => lent(town({ wheat: 1 }, { shares, ...(quarry && { quarry }) }).advance(30));
    expect(both({ [per(1)]: 2, [per(2)]: 1 })).toEqual({ [per(1)]: 100n, [per(2)]: 50n });
    expect(both({ [per(1)]: 4, [per(2)]: 1 }, { material: 1 })).toEqual({ [per(1)]: 300n, [per(2)]: 80n });
  });

  it('is paid back to the town out of a payout, and no more than is owed', () => {
    const d = town({ wheat: 10 }).advance(30);
    const before = d.run();
    const pay = (...steps: [string, ...unknown[]][]) => {
      const more = town({ wheat: 10 }).advance(30);
      const r = more.do(...steps).run();
      return [r.relief.advances[per(1)] ?? 0n, r.has(d.town) - before.has(d.town), r.has(acc(3)) - before.has(acc(3))];
    };
    expect(pay(['repay', per(1), acc(3), 100])).toEqual([200n, 100, -100]);
    expect(pay(['repay', per(1), acc(3), 100], ['repay', per(1), acc(3), 500])).toEqual([0n, 300, -300]);
    expect(pay(['repay', per(2), acc(3), 100], ['repay', per(1), acc(3), 0])).toEqual([300n, 0, 0]);
    // 返した事は本人に見える
    const events = d.do(['repay', per(1), acc(3), 100]).run().events.filter((e) => e.type === 'relief.advance_repaid@1');
    expect(events.map((e) => e.visibility)).toEqual([`self:${per(1)}`]);
  });

  it('is found when the record is broken', () => {
    const { rt } = town({ wheat: 10 }).advance(30).run();
    const broken = (id: string, value: bigint): string[] => {
      const state = decodeState(encodeState(rt.state)) as any;
      state.relief.advances = { [id]: value };
      return brokenInvariants({ ...rt, state } as typeof rt);
    };
    expect(broken(per(1), 1n)).toEqual([]);
    expect(broken(per(1), 0n)).toEqual([`relief: ${per(1)} owes the town 0`]);
    expect(broken('per_990001', 5n)).toEqual(['relief: per_990001 owes the town 5']);
  });
});

describe('what counts for a plan', () => {
  const order = (owner: string, account: string, side: 'buy' | 'sell', market: string, limit: number, qty: number, planned = true, day = 0): [string, ...unknown[]] => [
    'order',
    { owner, acc: account, market, side, limit, qty, expires_at: at(30, 0), origin: planned ? { owner, step: `${side}:${market}`, day } : null },
  ];

  it('both sides of a trade, on the day the order was planned for', () => {
    const d = new Days({ people: [P(1000), P(0, { bread: 3 }), P(1000)] }).advance(5);
    d.do(order(per(1), acc(1), 'buy', 'bread', 250, 2), order(per(2), acc(2), 'sell', 'bread', 200, 3), order(per(3), acc(3), 'buy', 'bread', 250, 1, false));
    const r = d.advance(60).run();
    const [spent, earned] = [1000 - r.has(acc(1)), r.has(acc(2))];
    expect(spent).toBeGreaterThanOrEqual(400);
    // per(3) は手で出した注文なので数えない
    expect(r.state.plans.actual).toEqual({
      [per(1)]: { 'buy:bread': { 0: { qty: 2, amt: BigInt(spent) } } },
      [per(2)]: { 'sell:bread': { 0: { qty: 3, amt: BigInt(earned) } } },
    });
    const events = r.events.filter((e) => e.type === 'plan.actual_recorded@1');
    expect(events.map((e) => e.visibility).sort()).toEqual([`self:${per(1)}`, `self:${per(2)}`]);
  });

  it('adds up within a day, and keeps the days apart', () => {
    const d = new Days({ people: [P(2000), P(0, { bread: 3 })] }).advance(5);
    d.do(order(per(1), acc(1), 'buy', 'bread', 200, 1), order(per(1), acc(1), 'buy', 'bread', 200, 2)).sell(2, 200, 3);
    expect(d.advance(at(0, 2)).run().state.plans.actual).toEqual({ [per(1)]: { 'buy:bread': { 0: { qty: 3, amt: 600n } } } });
    d.advance(at(1, 0, 5)).do(['post', 'bread:1', EXT.produce, acc(2), 1], order(per(1), acc(1), 'buy', 'bread', 200, 1, true, 1)).sell(2, 200, 1);
    // 0 日目の分は、日が変わる時に消える
    expect(d.advance(at(1, 1)).run().state.plans.actual).toEqual({ [per(1)]: { 'buy:bread': { 1: { qty: 1, amt: 200n } } } });
  });

  it('bread from the emergency sale, at its price', () => {
    const d = new Days({ people: [P(1000), P(1000)] }).advance(5);
    const r = d.do(order(per(1), acc(1), 'buy', 'bread', 350, 1)).buy(2, 350).advance(60).run();
    expect(r.got()).toHaveLength(2);
    expect(r.state.plans.actual).toEqual({ [per(1)]: { 'buy:bread': { 0: { qty: 1, amt: 300n } } } });
  });

  it('wheat that the town sells to a bakery', () => {
    const d = new Days({ people: [P(0), P(0)], bread: 2, wheat: 300 }).advance(5);
    const bakery = 'org_10001';
    const r = d.give(d.bakery, 1000).do(order(bakery, d.bakery, 'buy', 'wheat', 200, 2)).advance(at(1, 12)).run();
    // 町から買った小麦は、パンにしか使えない
    expect(r.has(d.bakery, 'wheat:bake')).toBe(2);
    expect(r.state.plans.actual).toEqual({ [bakery]: { 'buy:wheat': { 0: { qty: 2, amt: BigInt(1000 - r.has(d.bakery)) } } } });
    expect(r.events.filter((e) => e.type === 'plan.actual_recorded@1').map((e) => e.visibility)).toEqual([`org:${bakery}`]);
  });

  it('wheat that the town buys after the harvest', () => {
    const d = new Days({ people: [P(1000, { wheat: 300 })], nat: 100_000, wheat: 250 }).advance(at(29, 20, 30));
    const r = d.do(['harvest', 29], order(per(1), acc(1), 'sell', 'wheat', 150, 140, true, 29)).advance(at(29, 21, 30)).run();
    expect(r.state.plans.actual).toEqual({ [per(1)]: { 'sell:wheat': { 29: { qty: 50, amt: 7500n } } } });
  });
});

describe('meals', () => {
  it('eats the bread kept for the person before their own', () => {
    const w = new Days({ people: [P(0)], bread: 1 });
    w.advance(at(0, 10)).do(['post', 'bread:0', EXT.produce, acc(1), 1]);
    const r = w.advance(at(0, 19, 30)).run();
    expect(r.ate()).toEqual([[at(0, 19), per(1)]]);
    expect(r.has(acc(1), 'bread:0')).toBe(1);
    expect(r.has(w.town, 'bread:0')).toBe(0);
    expect(r.relief.today?.kept).toEqual({});
  });

  it('eats bread that is for sale, from the order with the oldest', () => {
    const w = new Days({ people: [P(1000), P(1000)], peddler: 0 });
    w.advance(at(1, 5)).do(['post', 'bread:1', EXT.produce, acc(1), 1], ['post', 'bread:0', EXT.produce, acc(2), 2]).sell(1, 300).sell(2, 300, 2);
    w.advance(at(1, 6)).do(['post', 'bread:0', EXT.produce, acc(1), 1]).sell(1, 300);
    const before = Object.values(w.run().state.market.orders);
    const r = w.advance(at(1, 19, 30)).run();
    const orders = Object.values(r.state.market.orders).map((o) => [o.owner, o.left]);
    expect(before).toHaveLength(3);
    expect(orders).toEqual([[per(1), 1], [per(2), 1]]);
    expect([r.has(acc(1), 'bread:1'), r.has(acc(1), 'bread:0'), r.has(acc(2), 'bread:0')]).toEqual([1, 0, 1]);
    // 食べた事は本人だけが見る
    const used = r.events.filter((e) => e.type === 'market.order_used@1');
    expect(used.map((e) => e.visibility)).toEqual([`self:${per(1)}`, `self:${per(2)}`]);
  });

  it('eats nothing else that is for sale', () => {
    const w = new Days({ people: [P(1000, { wheat: 3 })] }).advance(5).place(1, 'sell', 150, 3, 1, 'wheat');
    const r = w.advance(at(0, 19, 30)).run();
    expect(r.codes).toEqual(['ok']);
    expect(r.ate()).toEqual([]);
    expect(r.has(acc(1), 'wheat')).toBe(3);
  });

  it('asks again at the meal: money lost since the morning', () => {
    const w = new Days({ people: [P(300)], nat: 1000 });
    w.advance(at(0, 12)).do(['drain', acc(1), acc(2)]);
    const r = w.advance(at(0, 19, 30)).run();
    expect(r.got()).toEqual([[at(0, 19), per(1), 'emergency_import']]);
    expect(r.ate()).toEqual([[at(0, 19), per(1)]]);
    expect(r.relief.today).toEqual({ day: 0, eligible: [per(1)], kept: {}, short: {}, unfilled: [], sold: [] });
    expect([r.has(w.town), r.has(w.town, 'bread:0')]).toEqual([700, 0]);
  });

  it('asks again at the meal: the town has money now, or still has none', () => {
    const w = new Days({ people: [P(0)] }).advance(at(0, 12));
    const poor = new Days({ people: [P(0)] }).advance(at(0, 19, 30)).run();
    const r = w.give(w.town, 300).advance(at(0, 19, 30)).run();
    expect(r.ate()).toEqual([[at(0, 19), per(1)]]);
    expect(r.relief.today?.short).toEqual({});
    expect(poor.ate()).toEqual([]);
    // 不足は 1 日に 1 度だけ書く
    expect(poor.of('relief.shortfall').map((e) => e.at)).toEqual([0]);
  });

  it('records who went short only at the meal, and does not ask for who is not in need', () => {
    const w = new Days({ people: [P(300), P(300)] });
    w.advance(at(0, 12)).do(['drain', acc(1), acc(3)]);
    const r = w.advance(at(1, 0, 30)).run();
    expect(r.of('relief.shortfall').slice(0, 1)).toMatchObject([{ at: at(0, 19), person_id: per(1) }]);
    expect(r.relief.yesterday?.short).toEqual({ [per(1)]: ['town_stock', 'town_funds'] });
    expect([r.hunger(1), r.hunger(2)]).toEqual([1, 1]);
  });

  it('eats by hand once a day, from the bread kept, and does not ask the town', () => {
    const w = new Days({ people: [P(0), P(300)], bread: 1, nat: 1000 });
    w.advance(at(0, 9)).do(['drain', acc(2), acc(3)]).advance(at(0, 10)).command(1, 'person.eat');
    const before = w.run();
    w.command(1, 'person.eat').command(2, 'person.eat');
    const refused = w.run();
    expect(before.ate()).toEqual([[at(0, 10), per(1)]]);
    expect(refused.codes).toEqual(['ok', 'ok', 'INVALID_STATE', 'INSUFFICIENT_STOCK']);
    expect(refused.txs.slice(-2).flatMap((t) => t.events).map((e) => e.type)).toEqual(['command.handled@1', 'command.handled@1']);
    // 行動の数だけは、断られても数える
    const hash = (x: typeof before) => economyHash({ ...x.rt.state, quota: {} });
    expect(hash(refused)).toBe(hash(before));
    const r = w.advance(at(0, 20)).run();
    expect(r.ate()).toEqual([[at(0, 10), per(1)], [at(0, 19), per(2)]]);
  });
});

describe('the emergency sale', () => {
  it('sells one piece to who offers the highest price, has no bread and has not eaten', () => {
    const w = new Days({ people: [P(300), P(1000), P(1000), P(1000), P(1000, { bread: 1 }), P(1000, { bread: 1 }), P(0)], bread: 1 });
    w.advance(5).give(acc(7), 1000).command(6, 'person.eat');
    w.buy(1, 300).buy(2, 350).buy(3, 300, 2).buy(4, 299).buy(5, 300).buy(6, 300).buy(7, 300);
    const r = w.advance(at(0, 2, 30)).run();
    expect(r.codes.every((c) => c === 'ok')).toBe(true);
    const buyers = [per(1), per(2), per(3)];
    expect(r.got().slice(1)).toEqual(buyers.map((id) => [60, id, 'emergency_import']));
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => r.has(acc(n)))).toEqual([0, 700, 700, 1000, 1000, 1000, 1000]);
    expect(r.has(w.peddler)).toBe(10_900);
    // 差額 50 は戻り、注文は残りの数だけになる
    expect(r.rt.state.ledger.balances[acc(2)]?.NAT).toBe(700n);
    const left = Object.values(r.state.market.orders).filter((o) => o.market === 'bread').map((o) => [o.owner, o.left]);
    expect(left).toEqual([[per(3), 1], [per(4), 1], [per(5), 1], [per(6), 1], [per(7), 1]]);
    const held = Object.values(r.state.ledger.holds).filter((h) => h.asset === 'NAT' && [acc(2), acc(3)].includes(h.acc));
    expect(held.map((h) => h.left)).toEqual([300n]);
    // 輸入で足りた分も、翌日の小麦の放出では品切れと数える
    expect(r.relief.today?.unfilled).toEqual(buyers);
    expect(r.relief.today?.eligible).toEqual([per(7)]);
    const evening = w.advance(at(0, 19, 30)).run();
    expect(evening.ate().slice(1).map(([, id]) => id)).toEqual([...buyers, per(5), per(7)]);
    expect(evening.relief.today?.unfilled).toEqual([...buyers, per(4)]);
  });

  it('stays closed while bread of the town is for sale, and without a peddler', () => {
    const w = new Days({ people: [P(1000), P(1000, { bread: 2 })] }).advance(5).buy(1, 300).sell(2, 400).advance(at(0, 1, 30));
    expect(w.run().codes).toEqual(['ok', 'ok']);
    expect(w.run().got()).toEqual([]);
    const alone = new Days({ people: [P(1000)], peddler: 0 }).advance(5).buy(1, 300).advance(at(0, 1, 30));
    expect(alone.run().got()).toEqual([]);
  });

  it('draws lots when the imports of the day do not suffice', () => {
    const w = new Days({ people: [P(1000), P(1000), P(1000), P(0)], nat: 1000, relief: { emergency_import_cap_per_day: 3 } }).advance(5);
    const r = w.buy(1, 300).buy(2, 300).buy(3, 300).advance(at(0, 2, 30)).run();
    const drawn = lotOf(r.state.world.seed, batchId('bread_emergency', 60), 'emergency_sale', [1, 2, 3].map(per));
    // 1 個は朝の救済が使った。残りは 2 個
    expect(r.got().slice(1).map(([, id]) => id)).toEqual(drawn.slice(0, 2).sort(compareId));
    expect(r.relief.rations.imported).toBe(3);
  });

  it('leaves the bread to its buyer when the day ends without a meal', () => {
    const w = new Days({ people: [P(1000)] }).advance(at(0, 19, 30)).buy(1, 300);
    const night = w.advance(at(0, 23)).run();
    expect(Object.keys(night.relief.today?.kept ?? {})).toEqual([per(1)]);
    const r = w.advance(at(1, 0, 30)).run();
    expect(r.has(acc(1), 'bread:0')).toBe(1);
    expect(Object.values(r.state.ledger.holds).filter((h) => h.acc === acc(1))).toEqual([]);
    expect(r.relief.today).toEqual({ day: 1, eligible: [], kept: {}, short: {}, unfilled: [], sold: [] });
    expect(r.relief.yesterday).toEqual({ day: 0, eligible: [], kept: {}, short: {}, unfilled: [per(1)], sold: [] });
    expect(r.hunger(1)).toBe(1);
    expect(r.ate()).toEqual([]);
  });
});

describe('one piece per person and day', () => {
  it('holds for every mix of relief, a meal by hand, the emergency sale and asking again', () => {
    // 朝に対象か・手で食べるか・もらって注文するか・全部失うか・もう一度注文するか
    const all = Array.from({ length: 32 }, (_, i) => i + 1);
    const having = (bit: number): number[] => all.filter((n) => ((n - 1) >> bit) & 1);
    const w = new Days({ people: all.map((n) => P((n - 1) & 1 ? 0 : 3000)), bread: 8, nat: 2100 });
    const op = acc(w.op);
    for (const day of [0, 1]) {
      w.advance(at(day, 2));
      for (const n of having(1)) w.command(n, 'person.eat');
      w.advance(at(day, 3)).do(...having(2).map((n) => ['post', 'NAT', op, acc(n), 900] as [string, ...unknown[]]));
      for (const n of having(2)) w.buy(n, 300);
      w.advance(at(day, 10)).do(...having(3).map((n) => ['drain', acc(n), op] as [string, ...unknown[]]));
      // 2 日目は食事の後の注文
      w.advance(at(day, day === 0 ? 12 : 19, 30)).do(...having(4).map((n) => ['post', 'NAT', op, acc(n), 600] as [string, ...unknown[]]));
      for (const n of having(4)) w.buy(n, 300);
      w.advance(at(day, 21)).give(w.town, 3000);
      w.advance(at(day, 23, 30));
    }
    const r = w.advance(at(2, 1)).run();
    const twice = (list: any[]): string[] => {
      const keys = list.map((e) => `${Math.floor(e.at / DAY)} ${e.person_id ?? e.id}`);
      return keys.filter((k, i) => keys.indexOf(k) !== i);
    };
    const got = r.of('relief.allocated');
    const ate = r.of('person.ate');
    expect(twice(got)).toEqual([]);
    expect(twice(ate)).toEqual([]);
    // どの道も実際に通った
    const ways = got.map((e) => (e.relief ? (e.at % DAY === 0 ? e.source : `meal ${e.source}`) : 'sale'));
    expect([...new Set(ways)].sort()).toEqual(['emergency_import', 'meal emergency_import', 'sale', 'town_stock']);
    expect(ate.some((e) => e.at % DAY === 120)).toBe(true);
    expect(r.of('relief.shortfall').length).toBeGreaterThan(0);
    for (const day of [0, 1]) expect(got.filter((e) => e.source === 'emergency_import' && Math.floor(e.at / DAY) === day).length).toBeLessThanOrEqual(30);
    replayOnly(r, w.opt);
  });
});

describe('what the town learns from the day', () => {
  it('counts who offered enough and found no bread at the meal', () => {
    const w = new Days({
      people: [P(1000), P(1000), P(1000, {}, { meal_minute: 1110 }), P(1000, { bread: 1 }), P(1000, {}, { meal_minute: 1125 }), P(0), P(1000), P(1000)],
    });
    // 4 は朝のうちに 7 へ売る
    w.advance(5).sell(4, 200).buy(7, 250).give(acc(6), 1000);
    w.advance(at(0, 5)).buy(1, 200).buy(2, 199).buy(3, 250).buy(4, 250).buy(6, 250);
    const cancel = Object.values(w.run().state.market.orders).find((o) => o.owner === per(3));
    w.advance(at(0, 18, 5)).command(3, 'market.cancel', { order_ids: [cancel?.id] }).advance(at(0, 18, 20)).buy(5, 250);
    const r = w.advance(at(0, 19, 30)).run();
    expect(r.codes.every((c) => c === 'ok')).toBe(true);
    expect(r.relief.today).toMatchObject({ unfilled: [per(1)], sold: [per(4)], eligible: [per(6)] });
    expect(r.ate()).toEqual([[at(0, 19), per(7)]]);
  });

  it('does not count when there was bread for sale, or when they sell bread later', () => {
    const local = new Days({ people: [P(1000), P(1000, { bread: 2 })] }).advance(5).buy(1, 250).sell(2, 290);
    // 売れ残った 2 も、売った人には入らない
    expect(local.advance(at(0, 19, 30)).run().relief.today).toMatchObject({ unfilled: [], sold: [] });

    const w = new Days({ people: [P(1000), P(1000)] }).advance(5).buy(1, 250).buy(2, 260).advance(at(0, 19, 30));
    expect(w.run().relief.today?.unfilled).toEqual([per(1), per(2)]);
    const own = Object.values(w.run().state.market.orders).find((o) => o.owner === per(1));
    w.command(1, 'market.cancel', { order_ids: [own?.id] }).advance(at(0, 20, 5));
    const r = w.do(['post', 'bread:0', EXT.produce, acc(1), 1]).sell(1, 200).advance(at(0, 21, 30)).run();
    expect(r.has(acc(2), 'bread:0')).toBe(1);
    // だれが買えず、だれが売ったかは、運営だけが見る
    const noted = r.events.filter((e) => /^relief\.(buyer_unfilled|bread_sold)@1$/.test(e.type));
    expect(noted.map((e) => [e.type.slice(7, -2), e.visibility])).toEqual([['buyer_unfilled', 'admin'], ['buyer_unfilled', 'admin'], ['bread_sold', 'admin']]);
    expect(r.relief.today).toMatchObject({ unfilled: [per(2)], sold: [per(1)] });
  });

  it('looks at the best offer for bread, and at nothing else that they buy', () => {
    const w = new Days({ people: [P(1000), P(1000)] }).advance(5).buy(1, 199).buy(1, 200);
    const r = w.buy(2, 199).place(2, 'buy', 300, 1, 1, 'material').advance(at(0, 19, 30)).run();
    expect(r.codes).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(r.relief.today?.unfilled).toEqual([per(1)]);
  });

  it('does not count who sold bread and then bought in the emergency sale', () => {
    const w = new Days({ people: [P(1000, { bread: 1 }), P(1000)] }).advance(5).sell(1, 200).buy(2, 250);
    const r = w.advance(at(0, 1, 30)).buy(1, 300).advance(at(0, 2, 30)).run();
    expect(r.got()).toEqual([[120, per(1), 'emergency_import']]);
    expect(r.relief.today).toMatchObject({ unfilled: [], sold: [per(1)] });
  });

  it('notes only people as sellers of bread', () => {
    const w = new Days({ people: [P(1000)], bakery: { 'bread:0': 1 } }).advance(5);
    w.do(['order', { owner: 'org_10001', acc: w.bakery, market: 'bread', side: 'sell', limit: 200, qty: 1, expires_at: DAY }]).buy(1, 250);
    const r = w.advance(at(0, 1, 30)).run();
    expect(r.has(acc(1), 'bread:0')).toBe(1);
    expect(r.relief.today?.sold).toEqual([]);
  });

  /** `needy` 人が救済を受け、`buyers` 人が買えなかった日の、翌日の放出。 */
  const release = (needy: number, buyers: number, w: Omit<World, 'people'>, more: (d: Days) => unknown = () => {}) => {
    const d = new Days({ people: [...Array.from({ length: needy }, () => P(0)), ...Array.from({ length: buyers }, () => P(1000))], bread: needy, wheat: 300, ...w });
    d.advance(5);
    for (let i = 1; i <= buyers; i++) d.buy(needy + i, 250);
    more(d);
    return d.advance(at(1, 0, 30)).run().state.market.release;
  };

  it('releases wheat for people in need and buyers without bread, less what the bakeries have', () => {
    expect(release(2, 1, {})).toEqual({ day: 1, left_kg: 3 });
    expect(release(2, 1, { bakery: { wheat: 1, 'bread:0': 1 } })).toEqual({ day: 1, left_kg: 1 });
    expect(release(2, 1, { bakery: { wheat: 3 } })).toBeNull();
    expect(release(2, 1, { bakery: { 'wheat:bake': 2 } })).toEqual({ day: 1, left_kg: 1 });
  });

  it('releases more by the law, up to the stocks that the bakeries want', () => {
    // 5 人の 3 日分 = 15 kg まで
    expect(release(3, 1, {})).toEqual({ day: 1, left_kg: 9 });
    expect(release(3, 1, { bakery: { wheat: 12 } })).toEqual({ day: 1, left_kg: 3 });
  });

  it('releases by the law when bread is dear', () => {
    const w = new Days({ people: [P(1000), P(1000, { bread: 2 })], wheat: 300 }).advance(5).buy(1, 300).sell(2, 300);
    const r = w.advance(at(1, 0, 30)).run();
    expect(r.state.market.release).toEqual({ day: 1, left_kg: 5 });
  });

  it('releases no more than the free wheat of the town', () => {
    expect(release(2, 1, { wheat: 2 })).toEqual({ day: 1, left_kg: 2 });
    expect(release(2, 1, { wheat: 2 }, (d) => d.do(['hold', d.town, 'wheat', 1]))).toEqual({ day: 1, left_kg: 1 });
  });

  it('keeps the count of the last seven days', () => {
    const r = new Days({ people: [P(0), P(3000)] }).advance(at(8, 1)).run();
    expect(r.relief.recent).toEqual([1, 1, 1, 1, 1, 1, 1]);
  });
});

describe('the town buys wheat after the harvest', () => {
  const harvest = (w: World): Days => {
    const d = new Days(w).advance(at(29, 20, 30));
    return d.do(['harvest', 29]).place(1, 'sell', 150, 140, 1, 'wheat').advance(at(29, 21, 30));
  };
  const rich = P(1000, { wheat: 300 });

  it('up to the room in its granary', () => {
    const w = harvest({ people: [rich], nat: 100_000, wheat: 250 });
    const r = w.run();
    expect(r.has(w.town, 'wheat')).toBe(300);
    expect(r.has(acc(1), 'wheat')).toBe(250);
    expect([r.has(acc(1)), r.has(w.town)]).toEqual([1000 + 50 * 150, 100_000 - 50 * 150]);
    replayOnly(r, w.opt);
  });

  it('with the money that is not put aside for relief', () => {
    // 2 人が毎日 1 個ずつ: 30 日で 18,000 を使い、7 日の延べ 14 人分 4,200 を残す
    const w = harvest({ people: [rich, P(0), P(0)], nat: 23_700, fund: 10_000, peddler: 1 });
    const r = w.run();
    expect(r.relief.recent).toEqual([2, 2, 2, 2, 2, 2, 2]);
    expect(r.has(w.town, 'wheat')).toBe(10);
    expect(r.has(w.town)).toBe(10_000 + 4200);
  });

  it('and leaves what the people need until the next harvest', () => {
    // 2 人の 30 日 60 kg と、使っている区画 1 つの種 15 kg を残す。パン用の小麦と行商人の小麦は数えない
    const w = new Days({ people: [P(1000, { wheat: 100 })], nat: 100_000, wheat: 20, bakery: { wheat: 10, 'wheat:bake': 500 }, parcels: [per(1), null] });
    w.advance(at(29, 20, 30)).do(['harvest', 29], ['post', 'wheat', EXT.produce, w.peddler, 500]).place(1, 'sell', 150, 100, 1, 'wheat');
    const r = w.advance(at(29, 21, 30)).run();
    expect(r.has(acc(1), 'wheat')).toBe(100 - 35);
    expect(r.has(w.town, 'wheat')).toBe(55);
  });
});

describe('the whole town', () => {
  it('goes on from any point, and from the record alone', () => {
    const w = new Days({ people: [P(0), P(300), P(1000), P(1000), P(0, { bread: 1 }), P(0)], bread: 1, nat: 600, wheat: 20 });
    w.advance(5).buy(3, 300).buy(4, 250).sell(5, 300, 1, 2);
    w.advance(at(0, 9)).command(1, 'person.eat').command(1, 'person.eat').do(['drain', acc(2), acc(7)], ['transfer', per(6), 100]);
    w.advance(at(0, 20)).buy(4, 300).give(w.town, 300);
    w.advance(at(1, 4)).buy(3, 300).advance(at(1, 9));
    const r = w.run();
    expect(r.of('relief.returned')).toHaveLength(1);
    expect(r.of('market.order_used').length).toBeGreaterThan(0);
    expect(crashEverywhere(w.inputs, w.opt)).toBeGreaterThan(100);
    replayOnly(r, w.opt);
  });

  it('feeds itself with the rules of the first town until the money is gone', () => {
    const s = new Script(townBody());
    const everybody = Array.from({ length: 30 }, (_, i) => i + 1);
    for (let day = 0; day < 30; day++) {
      s.advance(at(day, 8));
      // 最初の 3 日は手持ちのパンがある
      if (day > 2) for (const n of everybody) s.command(n, 'market.place', { orders: [{ market: 'bread', side: 'buy', price: '300', qty: 1 }] });
      s.advance(at(day, 23, 30));
    }
    const r = run(s.advance(at(30, 1)).inputs);
    const { state } = r.rt;
    expect(brokenInvariants(r.rt)).toEqual([]);
    const of = (type: string): any[] => r.events.filter((e) => e.type === `${type}@1`).map((e) => e.data);
    const total = (account: string): bigint =>
      Object.entries(state.ledger.balances[account] ?? {}).reduce((sum, [asset, n]) => (asset.split(':')[0] === 'bread' ? sum + n : sum), 0n); // 古いロットは 'bread' に畳まれる
    expect(state.ledger.balances[EXT.issue]?.NAT).toBe(-610_000n);
    // 食べた数だけパンが消え、入った数は最初の 90 個と輸入
    const ate = of('person.ate').length;
    const imported = of('relief.allocated').filter((e) => e.source === 'emergency_import').length;
    // 行商人が毎日の補充で持ち出した売れ残り
    const peddler = of('market.peddler_refilled').flatMap((d) => d.ledger).filter((op) => op.asset.split(':')[0] === 'bread')
      .flatMap((op) => op.legs as [string, string][]).reduce((n, [a, amt]) => (a === EXT.consume ? n + Number(amt) : n), 0);
    expect(total(EXT.consume)).toBe(BigInt(ate + peddler));
    expect(ate).toBeGreaterThan(500);
    expect(imported).toBeGreaterThan(400);
    expect(-total(EXT.produce)).toBeGreaterThanOrEqual(BigInt(90 + imported));
    // 買えた日・救済の日・何も無い日の全部を通る
    const kinds = new Set(of('relief.allocated').map((e) => e.relief));
    expect(kinds).toEqual(new Set([true, false]));
    expect(of('relief.shortfall').length).toBeGreaterThan(0);
    expect(of('market.release_set').length).toBeGreaterThan(0);
    // 公開の出来事に、受けた人・買えなかった人の名は出ない
    const open = r.events.filter((e) => e.visibility === 'public' && /^(relief|market)\./.test(e.type));
    expect(open.some((e) => e.type === 'relief.day_closed@1')).toBe(true);
    expect(open.filter((e) => JSON.stringify(e.data).includes('per_'))).toEqual([]);
    replayOnly(r);
  });
});
