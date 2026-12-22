// 市場: 注文・板寄せ・行商人（time.md §4、経済 §4.1・§6・§7）。
import './no-substitute.ts';
import { batchId, stateHash, tiebreakKey, type EventEnvelope } from '@ai-nation/core';
import { EXT, NAT } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import type { GenesisBody } from '../src/flows/genesis.ts';
import { buyBackWheat } from '../src/flows/market.ts';
import { brokenInvariants, engineParts } from '../src/index.ts';
import { accept, defineCommand, type Ctx, type Flow, type NewEvent, type StateModule } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import type { Order, OrderMarket } from '../src/kernel/slices/market.ts';
import type { Org } from '../src/kernel/slices/orgs.ts';
import { closeOrders, holdsOf, openPeddler, placeOrder, refillPeddler, setRelease, shrinkOrders } from '../src/state/market.ts';
import { people } from '../src/state/people.ts';
import { acc, at, crashEverywhere, DAY, options, per, replayOnly, run, rules, Script, type Run } from './harness.ts';

// ---- 試験用の部品: 町・パン屋・行商人を置き、流れから呼ぶ関数を直接呼ぶ ----

const town: StateModule<'gov'> = {
  slice: 'gov',
  refs: { 'gov.deadline': () => false },
  appliers: {
    'test.town@1': (own, e) => {
      own.town = { id: e.data.id as string, name: 'T', acc: e.data.acc as string, newcomer_hold: null };
    },
  },
  derive: () => null,
  invariants: () => [],
};
const bakery: StateModule<'orgs'> = {
  slice: 'orgs',
  appliers: {
    'test.org@1': (own, e) => {
      const id = e.data.id as string;
      own.orgs[id] = { id, acc: e.data.acc, kind: e.data.kind, manager: null, shares: {} as Org['shares'] } as Org;
    },
  },
  derive: () => null,
  refs: { 'org.deadline': () => false },
  invariants: () => [],
};
const Any = Type.Record(Type.String(), Type.Unknown());
const act = (go: (ctx: Ctx, payload: any) => void) =>
  defineCommand(Any, { budget: 'action', check: () => accept(null), run: (ctx, _, cmd) => go(ctx, cmd.payload) });
/** 口座つきの主体を作る。`goods` は資産 → 量。 */
function open(ctx: Ctx, type: string, kind: string, p: { nat: number; goods?: Record<string, number> }): void {
  const id = ctx.peek(type === 'test.town@1' ? 'gov' : 'org');
  const a = ctx.peek('acc');
  const give = Object.entries(p.goods ?? {}).map(([asset, n]) => ({
    op: 'post' as const,
    asset,
    legs: [[EXT.produce, `-${n}`], [a, `${n}`]] as [string, `${number}`][],
  }));
  ctx.emit({
    type,
    visibility: 'admin',
    data: { id, acc: a, kind },
    ledger: [
      { op: 'open', acc: a, owner: id, kind: 'entity' },
      { op: 'post', asset: NAT, legs: [[EXT.issue, `-${p.nat}`], [a, `${p.nat}`]] },
      ...give,
    ],
    alloc: [id, a],
  } as NewEvent);
}
const tester: Flow = {
  name: 'tester',
  occurrences: {},
  commands: {
    'test.town': act((ctx, p) => open(ctx, 'test.town@1', '', p)),
    'test.org': act((ctx, p) => open(ctx, 'test.org@1', p.kind, p)),
    'test.give': act((ctx, p) =>
      ctx.emit({
        type: 'test.gave@1',
        visibility: 'admin',
        data: {},
        ledger: [{ op: 'post', asset: p.asset, legs: [[EXT.produce, `-${p.qty}`], [p.acc, `${p.qty}`]] }],
      }),
    ),
    'test.order': act((ctx, p) => placeOrder(ctx, { by: 'plan', origin: null, accept_no: 1, ...p, limit: BigInt(p.limit) })),
    'test.release': act((ctx, p) => setRelease(ctx, p.day, p.left_kg)),
    'test.close': act((ctx, p) => closeOrders(ctx, p.ids ?? Object.keys(ctx.state.market.orders), p.reason)),
    'test.refill': act((ctx) => refillPeddler(ctx)),
    'test.shrink': act((ctx, p) => shrinkOrders(ctx, p.asset)),
    'test.buyback': act((ctx, p) => buyBackWheat(ctx, { ...p, funds: BigInt(p.funds) })),
  },
};
/** エンジンの全部の部品に、試験用の町・パン屋・行商人を足す。 */
const withMarket = (peddler: bigint | null = null) => {
  const parts = engineParts();
  return options({
    registry: buildRegistry({
      ...parts,
      modules: [
        { ...people, appliers: { ...people.appliers, 'test.gave@1': () => {} } },
        ...parts.modules.filter((m) => m !== people && m.slice !== 'gov' && m.slice !== 'orgs'),
        town,
        bakery,
      ],
      flows: [...parts.flows, tester],
      genesis: (ctx: Ctx, body: GenesisBody) => {
        parts.genesis(ctx, body);
        if (peddler !== null) openPeddler(ctx, peddler);
      },
      ownerless: parts.ownerless.filter((s) => s !== 'gov' && s !== 'orgs'),
    }),
  });
};

const play = (s: Script, opt = withMarket()): Run => run(s.inputs, opt);
const ord = (n: number): string => `ord_${n}0001`;
const o = (m: OrderMarket, side: 'buy' | 'sell', price: number, qty: number, days?: number) => ({
  market: m,
  side,
  price: `${price}`,
  qty,
  ...(days === undefined ? {} : { days }),
});
const place = (s: Script, n: number, ...orders: ReturnType<typeof o>[]): Script => s.command(n, 'market.place', { orders });
const own = (r: Run) => r.rt.state.market;
const orders = (r: Run): Record<string, Order> => own(r).orders;
const has = (r: Run, a: string, asset: string): number => Number(r.rt.state.ledger.balances[a]?.[asset] ?? 0n);
const nat = (r: Run, n: number): number => has(r, acc(n), NAT);
const held = (r: Run, a: string, asset: string = NAT): number =>
  Object.values(r.rt.state.ledger.holds).reduce((sum, h) => (h.acc === a && h.asset === asset ? sum + Number(h.left) : sum), 0);
const of = (r: Run, type: string): EventEnvelope[] => r.events.filter((e) => e.type === `market.${type}@1`);
const cleared = (r: Run, m: string, minute: number): any =>
  of(r, 'cleared').find((e) => e.data.market === m && e.data.minute === minute)?.data;
const code = (r: Run, i: number): string => r.results[i]?.error?.code ?? 'ok';
const RICH = { nat: '10000' };
const FARMER = { nat: '10000', goods: { wheat: 10 } };

describe('an auction', () => {
  const s = () => {
    const x = new Script([RICH, FARMER]).advance(10);
    place(x, 1, o('wheat', 'buy', 160, 3));
    return place(x, 2, o('wheat', 'sell', 140, 5)).advance(60);
  };

  it('puts money and goods on hold at once', () => {
    const x = new Script([RICH, FARMER]).advance(10);
    const r = play(place(place(x, 1, o('wheat', 'buy', 160, 3)), 2, o('wheat', 'sell', 140, 5)));
    expect([held(r, acc(1)), held(r, acc(2), 'wheat')]).toEqual([480, 5]);
    expect(r.results[0]).toMatchObject({ status: 'accepted', window_id: batchId('wheat', 60), holds: [{ account: acc(1), money: '480' }] });
    expect(r.results[1]).toMatchObject({ status: 'accepted', holds: [{ account: acc(2), item: 'wheat', qty: 5 }] });
    expect(orders(r)[ord(1)]).toMatchObject({ owner: per(1), acc: acc(1), limit: 160n, left: 3, accepted_at: 10, accept_no: 3, by: 'hand' });
  });

  it('trades at one price near the last one, and gives back the difference', () => {
    const r = play(s());
    expect(cleared(r, 'wheat', 60)).toMatchObject({ price: '150', volume: 3, demand: 3, supply: 5, unfilled: { buy: 0, sell: 2 } });
    expect([nat(r, 1), held(r, acc(1)), has(r, acc(1), 'wheat')]).toEqual([9550, 0, 3]);
    expect([nat(r, 2), held(r, acc(2), 'wheat'), has(r, acc(2), 'wheat')]).toEqual([10450, 2, 7]);
    expect(Object.values(orders(r)).map((x) => [x.id, x.left])).toEqual([[ord(2), 2]]);
  });

  it('gives back the difference of the part that was filled, and holds the rest at the limit', () => {
    const x = new Script([RICH, FARMER]).advance(10);
    place(x, 1, o('wheat', 'buy', 160, 9));
    const r = play(place(x, 2, o('wheat', 'sell', 140, 4)).advance(60));
    expect([nat(r, 1), held(r, acc(1))]).toEqual([9400, 800]);
    expect(cleared(r, 'wheat', 60).unfilled).toEqual({ buy: 5, sell: 0 });
  });

  it('tells everybody the price, and the owners alone about their orders', () => {
    const r = play(s());
    expect(new Set(of(r, 'cleared').map((e) => e.visibility))).toEqual(new Set(['public']));
    expect(of(r, 'order_placed').map((e) => e.visibility)).toEqual([`self:${per(1)}`, `self:${per(2)}`]);
    expect(of(r, 'filled').map((e) => [e.visibility, e.data.side, e.data.fills])).toEqual([
      [`self:${per(1)}`, 'buy', [{ order_id: ord(1), qty: 3, left: 0 }]],
      [`self:${per(2)}`, 'sell', [{ order_id: ord(2), qty: 3, left: 2 }]],
    ]);
    expect(of(r, 'settled').map((e) => e.visibility)).toEqual(['admin']);
    const open = JSON.stringify(r.events.filter((e) => e.type.startsWith('market.') && e.visibility === 'public'));
    expect(open).not.toMatch(/ord_|per_|acc_/);
  });

  it('is told every hour, with or without orders', () => {
    const r = play(new Script([{}]).advance(120));
    expect(of(r, 'cleared').map((e) => [e.data.market, e.data.minute])).toEqual(
      [0, 60, 120].flatMap((m) => ['wheat', 'bread', 'material'].map((g) => [g, m])),
    );
    expect(cleared(r, 'bread', 60)).toMatchObject({ price: null, volume: 0, prices: { last: '200', ref: { price: '200', carried: true } } });
  });

  it('settles many against many, each with several orders', () => {
    const x = new Script([RICH, RICH, FARMER, FARMER]).advance(10);
    place(x, 1, o('wheat', 'buy', 160, 2), o('wheat', 'buy', 155, 3));
    place(x, 2, o('wheat', 'buy', 158, 4));
    place(x, 3, o('wheat', 'sell', 140, 1), o('wheat', 'sell', 145, 4));
    const r = play(place(x, 4, o('wheat', 'sell', 141, 4)).advance(60));
    expect(cleared(r, 'wheat', 60)).toMatchObject({ price: '150', volume: 9 });
    expect([1, 2, 3, 4].map((n) => [nat(r, n), has(r, acc(n), 'wheat')])).toEqual([[9250, 5], [9400, 4], [10750, 5], [10600, 6]]);
    expect(r.rt.state.ledger.holds).toEqual({});
  });

  it('sells the oldest lots first', () => {
    const x = new Script([RICH, { nat: '0', goods: { bread: 2 } }]).advance(10);
    x.command(1, 'test.give', { acc: acc(2), asset: 'bread:3', qty: 5 }).command(1, 'test.give', { acc: acc(2), asset: 'bread:1', qty: 2 });
    place(x, 2, o('bread', 'sell', 190, 6));
    place(x, 1, o('bread', 'buy', 210, 3));
    const before = play(x);
    expect(before.results[2]?.holds?.map((h) => [h.item, h.qty])).toEqual([['bread:0', 2], ['bread:1', 2], ['bread:3', 2]]);
    const r = play(x.advance(60));
    expect([has(r, acc(1), 'bread:0'), has(r, acc(1), 'bread:1'), has(r, acc(1), 'bread:3')]).toEqual([2, 1, 0]);
    expect(orders(r)[ord(1)]).toMatchObject({ left: 3 });
    expect(holdsOf(orders(r)[ord(1)] as Order)).toHaveLength(2);
  });

  it('draws lots among equals with the key of this auction', () => {
    const x = new Script([RICH, RICH, RICH, FARMER]).advance(10);
    const hours = [1, 2, 3, 4, 5, 6, 7, 8];
    for (const n of [1, 2, 3]) place(x, n, o('wheat', 'buy', 150, 20));
    for (const h of hours) {
      if (h > 1) x.advance(h * 60 - 30);
      place(x, 4, o('wheat', 'sell', 150, 1));
    }
    const r = play(x.advance(8 * 60));
    const winners = of(r, 'filled').filter((e) => e.data.side === 'buy').map((e) => e.data.owner);
    // 3 人の余りは 1 回目だけ同じ。残りの量が変わった後は余りの大きい人が先になる。
    const key = (n: number) => tiebreakKey('engine-test', batchId('wheat', 60), 'market_tiebreak', per(n), 0);
    expect(winners[0]).toBe(per([1, 2, 3].sort((a, b) => (key(a) < key(b) ? -1 : 1))[0] as number));
    expect(winners).toHaveLength(8);
  });

  it.each(['wheat', 'bread', 'material'] as const)('uses a new key for each auction of %s', (good) => {
    // 毎回同じ 2 人が 1 個を取り合う。注文は毎回出し直すので余りはいつも同じ。
    const x = new Script([{ nat: '1000000' }, { nat: '1000000' }, { nat: '0', goods: { [good]: 50 } }]).advance(0);
    const hours = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const base = Number(rules.economy.prices.base[good]);
    hours.forEach((h) => {
      x.advance(h * 60 - 50);
      place(x, 1, o(good, 'buy', base, 1));
      place(x, 2, o(good, 'buy', base, 1));
      place(x, 3, o(good, 'sell', base, 1)).advance(h * 60);
      x.command(1, 'test.close', { ids: null, reason: 'guard' });
    });
    const opt = withMarket();
    const r = run(x.inputs, opt);
    const winners = of(r, 'filled').filter((e) => e.data.side === 'buy').map((e) => e.data.owner);
    const key = (n: number, h: number) => tiebreakKey('engine-test', batchId(good, h * 60), 'market_tiebreak', per(n), 0);
    expect(winners).toEqual(hours.map((h) => (key(1, h) < key(2, h) ? per(1) : per(2))));
  });
});

describe('prices', () => {
  /** 1 から 2 へ、`price` で `qty` を売る。 */
  const trade = (x: Script, hour: number, price: number, qty: number): Script => {
    x.advance(hour * 60 - 10);
    place(x, 1, o('wheat', 'buy', price, qty));
    return place(x, 2, o('wheat', 'sell', price, qty)).advance(hour * 60);
  };
  const two = () => new Script([{ nat: '100000' }, { nat: '0', goods: { wheat: 100 } }]);

  it('stay near the last fill, not the base price', () => {
    const x = trade(two(), 1, 170, 1).advance(110);
    place(x, 1, o('wheat', 'buy', 180, 1));
    const r = play(place(x, 2, o('wheat', 'sell', 140, 1)).advance(180));
    expect(cleared(r, 'wheat', 120).price).toBe('170');
    // 約定の無い板寄せは前回の価格を変えない
    expect(cleared(r, 'wheat', 180)).toMatchObject({ price: null, prices: { last: '170' } });
    expect(own(r).goods.wheat?.last_price).toBe(170n);
  });

  it('give the reference price: the weighted median of seven days', () => {
    const x = trade(trade(trade(two(), 1, 100, 1), 2, 200, 3), 3, 120, 1);
    const r = play(x);
    expect(own(r).goods.wheat?.ref).toEqual({ price: 200n, volume: 5, carried: false });
    // 1:00 の分は 7 日後の 0:59 まで数え、1:00 には落ちる
    x.advance(7 * DAY);
    expect(own(play(x)).goods.wheat?.ref.volume).toBe(5);
    x.advance(7 * DAY + 60);
    expect(own(play(x)).goods.wheat?.ref).toMatchObject({ price: 200n, volume: 4 });
    x.advance(7 * DAY + 180);
    const end = own(play(x)).goods.wheat;
    expect(end).toMatchObject({ ref: { price: 120n, volume: 0, carried: true }, window: [], last_price: 120n });
  });

  it('are summed up per day, and start again at 00:00', () => {
    const x = trade(trade(trade(two(), 1, 100, 1), 2, 200, 3), 3, 120, 1).advance(200);
    place(x, 1, o('wheat', 'buy', 90, 4));
    const today = own(play(x.advance(1439))).goods.wheat?.today;
    expect(today).toEqual({ volume: 5, amount: 820n, high: 200n, low: 100n, wanted: 4 });
    const r = play(x.advance(DAY));
    const closed = of(r, 'day_closed');
    expect(closed.map((e) => [e.visibility, e.data.day, e.game_time])).toEqual([['public', 0, DAY]]);
    expect((closed[0]?.data.goods as any).wheat).toEqual({ volume: 5, amount: '820', high: '200', low: '100', wanted: 4 });
    expect(own(r).goods.wheat?.today).toEqual({ volume: 0, amount: 0n, high: null, low: null, wanted: 0 });
  });
});

describe('time', () => {
  it('leaves orders of the same minute for the next auction (§10-5)', () => {
    const x = new Script([RICH, FARMER]).advance(60);
    place(place(x, 1, o('wheat', 'buy', 150, 1)), 2, o('wheat', 'sell', 150, 1));
    const r = play(x.advance(120));
    expect(r.results[0]?.window_id).toBe(batchId('wheat', 120));
    expect([cleared(r, 'wheat', 60).volume, cleared(r, 'wheat', 120).volume]).toEqual([0, 1]);
  });

  it.each([
    [10, undefined, 1 * DAY],
    [10, 3, 3 * DAY],
    [1410, 1, 2 * DAY], // 次の板寄せは翌日の 0 時
    [1410, 7, 7 * DAY], // 7 日より先にはならない
  ])('ends orders of minute %i for %s days at %i', (minute, days, end) => {
    const x = new Script([RICH]).advance(minute);
    expect(orders(play(place(x, 1, o('wheat', 'buy', 100, 1, days))))[ord(1)]?.expires_at).toBe(end);
  });

  it('takes no order for more than seven days', () => {
    expect(code(play(place(new Script([RICH]).advance(10), 1, o('wheat', 'buy', 100, 1, 8))), 0)).toBe('RULE_VIOLATION');
  });

  it('does not trade orders that have ended', () => {
    const x = new Script([RICH, FARMER]).advance(10);
    place(x, 1, o('wheat', 'buy', 150, 1)).advance(1390);
    const r = play(place(x, 2, o('wheat', 'sell', 150, 1)).advance(DAY + 60));
    expect(cleared(r, 'wheat', DAY)).toMatchObject({ volume: 0, unfilled: { buy: 0, sell: 1 } });
    expect(cleared(r, 'wheat', DAY + 60).volume).toBe(0);
    // 日の途中で終わる注文は、00:00 に閉じるまで残っていても、板寄せには加わらない
    const y = new Script([RICH, FARMER]).advance(10).command(1, 'test.order', { owner: per(1), acc: acc(1), market: 'wheat', side: 'buy', limit: '200', qty: 1, expires_at: 120 });
    const early = play(place(y.advance(70), 2, o('wheat', 'sell', 150, 1)).advance(120));
    expect(cleared(early, 'wheat', 120)).toMatchObject({ volume: 0, unfilled: { buy: 0, sell: 1 } });
    expect(Object.keys(orders(early))).toHaveLength(2);
  });
});

describe('acts by hand', () => {
  it('are two per market before each auction', () => {
    const x = new Script([RICH]).advance(10);
    place(x, 1, o('wheat', 'buy', 100, 1));
    place(x, 1, o('wheat', 'buy', 100, 1));
    place(x, 1, o('wheat', 'buy', 100, 1));
    place(x, 1, o('bread', 'buy', 100, 1));
    x.command(1, 'market.cancel', { order_ids: [ord(1)] });
    x.command(1, 'market.replace', { orders: [{ order_id: ord(1), price: '90', qty: 1 }] });
    x.advance(60);
    x.command(1, 'market.cancel', { order_ids: [ord(1)] });
    place(x, 1, o('wheat', 'buy', 100, 1));
    place(x, 1, o('wheat', 'buy', 100, 1));
    const r = play(x);
    const over = 'MARKET_OPS_EXCEEDED';
    expect(r.results.map((_, i) => code(r, i))).toEqual(['ok', 'ok', over, 'ok', over, over, 'ok', 'ok', over]);
    expect(r.results[2]?.error).toMatchObject({ retryable: true });
    expect(own(r).hands).toEqual({ [`${per(1)}:wheat`]: 2 });
  });

  it('do not count orders of a plan', () => {
    const x = new Script([RICH]).advance(10);
    for (let i = 0; i < 3; i++) x.command(1, 'test.order', { owner: per(1), acc: acc(1), market: 'wheat', side: 'buy', limit: '10', qty: 1, expires_at: DAY });
    const r = play(x);
    expect(Object.keys(orders(r))).toHaveLength(3);
    expect(own(r).hands).toEqual({});
  });

  it('cost as many actions as they have parts', () => {
    const x = new Script([RICH]).advance(10);
    const r = play(place(x, 1, o('wheat', 'buy', 100, 1), o('bread', 'buy', 100, 1), o('material', 'buy', 100, 1)));
    expect(r.rt.state.quota[per(1)]?.action).toBe(3);
    // 市場の違う注文は 1 つの板寄せで言えない
    expect(r.results[0]).not.toHaveProperty('window_id');
  });
});

describe('refusals change nothing', () => {
  const full = { nat: '1000', goods: { wheat: 5, bread: 1 } };
  const start = () => {
    const x = new Script([full, RICH]).advance(10);
    return place(place(x, 1, o('wheat', 'sell', 200, 2)), 2, o('bread', 'buy', 100, 1));
  };
  const cases: [string, string, unknown, string][] = [
    ['too little money', 'market.place', { orders: [o('bread', 'buy', 1001, 1)] }, 'INSUFFICIENT_FUNDS'],
    ['too little money for two together', 'market.place', { orders: [o('bread', 'buy', 501, 1), o('material', 'buy', 500, 1)] }, 'INSUFFICIENT_FUNDS'],
    ['too few goods', 'market.place', { orders: [o('bread', 'sell', 100, 2)] }, 'INSUFFICIENT_STOCK'],
    ['goods on hold', 'market.place', { orders: [o('wheat', 'sell', 100, 4)] }, 'INSUFFICIENT_STOCK'],
    ['both sides', 'market.place', { orders: [o('wheat', 'buy', 100, 1)] }, 'RULE_VIOLATION'],
    ['both sides in one command', 'market.place', { orders: [o('bread', 'buy', 100, 1), o('bread', 'sell', 100, 1)] }, 'RULE_VIOLATION'],
    ['three acts in one command', 'market.place', { orders: [1, 2, 3].map(() => o('bread', 'buy', 1, 1)) }, 'MARKET_OPS_EXCEEDED'],
    ['a price of zero', 'market.place', { orders: [o('bread', 'buy', 0, 1)] }, 'SCHEMA_INVALID'],
    ['no quantity', 'market.place', { orders: [o('bread', 'buy', 1, 0)] }, 'SCHEMA_INVALID'],
    ['an unknown field', 'market.place', { orders: [{ ...o('bread', 'buy', 1, 1), owner: per(2) }] }, 'SCHEMA_INVALID'],
    ['cancel an order of somebody else', 'market.cancel', { order_ids: [ord(2)] }, 'NOT_FOUND'],
    ['cancel nothing', 'market.cancel', { order_ids: [ord(9)] }, 'NOT_FOUND'],
    ['replace an order of somebody else', 'market.replace', { orders: [{ order_id: ord(2), price: '1', qty: 1 }] }, 'NOT_FOUND'],
    ['more than the order has', 'market.replace', { orders: [{ order_id: ord(1), price: '1', qty: 3 }] }, 'RULE_VIOLATION'],
    ['one good and one bad', 'market.cancel', { order_ids: [ord(1), ord(2)] }, 'NOT_FOUND'],
  ];
  it.each(cases)('%s', (_, type, payload, expected) => {
    const before = play(start());
    const r = play(start().command(1, type, payload));
    expect(r.results.at(-1)).toMatchObject({ status: 'rejected', error: { code: expected } });
    const kept = ({ progress: _p, quota: _q, ...rest }: Run['rt']['state']) => stateHash(rest);
    expect(kept(r.rt.state)).toBe(kept(before.rt.state));
    expect(r.events.filter((e) => e.type.startsWith('market.'))).toHaveLength(before.events.filter((e) => e.type.startsWith('market.')).length);
  });

  it('but the other side is free once the order ends before the next auction', () => {
    const x = place(new Script([full]).advance(10), 1, o('wheat', 'sell', 200, 2)).advance(1410);
    const r = play(place(x, 1, o('wheat', 'buy', 100, 1)));
    expect(code(r, 1)).toBe('ok');
    expect(code(play(x.command(1, 'market.cancel', { order_ids: [ord(1)] })), 2)).toBe('INVALID_STATE');
  });
});

describe('changes', () => {
  const ask = (x: Script, n: number, id: number, price: number, qty: number): Script =>
    x.command(n, 'market.replace', { orders: [{ order_id: ord(id), price: `${price}`, qty }] });

  it('cancel just before the next auction; the money is not free until then', () => {
    const x = new Script([{ nat: '300' }, FARMER]).advance(10);
    place(x, 1, o('wheat', 'buy', 150, 2));
    place(x, 2, o('wheat', 'sell', 150, 2));
    x.command(1, 'market.cancel', { order_ids: [ord(1)] });
    place(x, 1, o('bread', 'buy', 100, 1));
    const now = play(x);
    expect(now.results.map((_, i) => code(now, i))).toEqual(['ok', 'ok', 'ok', 'INSUFFICIENT_FUNDS']);
    expect([held(now, acc(1)), Object.keys(orders(now)).length]).toEqual([300, 2]);
    const r = play(x.advance(60));
    expect(cleared(r, 'wheat', 60)).toMatchObject({ volume: 0, unfilled: { buy: 0, sell: 2 } });
    expect([held(r, acc(1)), Object.keys(orders(r)), own(r).changes]).toEqual([0, [ord(2)], {}]);
    expect(of(r, 'change_requested').concat(of(r, 'change_applied')).map((e) => e.visibility)).toEqual([`self:${per(1)}`, `self:${per(1)}`]);
  });

  it('of a buyer hold what is missing now, and give back what is too much at the auction', () => {
    const x = place(new Script([RICH]).advance(10), 1, o('wheat', 'buy', 100, 4));
    const up = play(ask(x, 1, 1, 130, 4));
    expect([held(up, acc(1)), orders(up)[ord(1)]?.limit]).toEqual([520, 100n]);
    expect(up.results[1]).toMatchObject({ holds: [{ account: acc(1), money: '120' }] });
    const r = play(x.advance(60));
    expect(orders(r)[ord(1)]).toMatchObject({ limit: 130n, left: 4, accept_no: 4, expires_at: DAY });
    expect(Object.keys(r.rt.state.ledger.holds)).toHaveLength(1);
    const down = ask(x, 1, 1, 90, 3);
    expect(held(play(down), acc(1))).toBe(520);
    expect(held(play(down.advance(120)), acc(1))).toBe(270);
  });

  it('count from the last one only', () => {
    const x = place(new Script([{ nat: '1000' }]).advance(10), 1, o('wheat', 'buy', 100, 4)).advance(60);
    ask(ask(x, 1, 1, 250, 4), 1, 1, 200, 4);
    expect(held(play(x), acc(1))).toBe(800);
    const r = play(x.advance(120));
    expect([held(r, acc(1)), orders(r)[ord(1)]?.limit]).toEqual([800, 200n]);
    // 取消の後の変更は取消を置き換える
    x.command(1, 'market.cancel', { order_ids: [ord(1)] });
    expect(orders(play(ask(x, 1, 1, 150, 1).advance(180)))[ord(1)]).toMatchObject({ limit: 150n, left: 1 });
  });

  it('refuse what the buyer cannot pay', () => {
    const x = place(new Script([{ nat: '1000' }]).advance(10), 1, o('wheat', 'buy', 100, 4)).advance(60);
    expect(code(play(ask(x, 1, 1, 251, 4)), 1)).toBe('INSUFFICIENT_FUNDS');
  });

  it('of a seller let the youngest lots go first', () => {
    const x = new Script([{ goods: { bread: 2 } }]).advance(10).command(1, 'test.give', { acc: acc(1), asset: 'bread:1', qty: 3 });
    ask(place(x, 1, o('bread', 'sell', 200, 5)), 1, 1, 210, 3);
    expect(held(play(x), acc(1), 'bread:1')).toBe(3);
    const r = play(x.advance(60));
    expect([held(r, acc(1), 'bread:0'), held(r, acc(1), 'bread:1')]).toEqual([2, 1]);
    const all = play(ask(x, 1, 1, 210, 1).advance(120));
    expect([held(all, acc(1), 'bread:0'), held(all, acc(1), 'bread:1')]).toEqual([1, 0]);
    expect(orders(all)[ord(1)]).toMatchObject({ limit: 210n, left: 1, more_holds: [] });
  });
});

describe('orders that end early', () => {
  it('are closed with everything they hold', () => {
    const x = new Script([RICH, FARMER]).advance(10);
    place(place(x, 1, o('wheat', 'buy', 100, 2), o('bread', 'buy', 100, 1)), 2, o('wheat', 'sell', 300, 2));
    x.command(1, 'market.replace', { orders: [{ order_id: ord(1), price: '120', qty: 2 }] });
    const r = play(x.command(1, 'test.close', { ids: [ord(3), ord(1)], reason: 'expired' }).advance(60));
    expect(Object.keys(orders(r))).toEqual([ord(2)]);
    expect(own(r).changes).toEqual({});
    expect([held(r, acc(1)), held(r, acc(2), 'wheat')]).toEqual([100, 0]);
    expect(of(r, 'orders_closed').map((e) => [e.visibility, e.data.reason, e.data.orders])).toEqual([
      [`self:${per(1)}`, 'expired', [{ id: ord(1), market: 'wheat' }]],
      [`self:${per(2)}`, 'expired', [{ id: ord(3), market: 'wheat' }]],
    ]);
  });

  it('lose a lot that spoils, and are gone when nothing is left', () => {
    const x = new Script([{ goods: { bread: 2 } }, { goods: { bread: 1 } }]).advance(10);
    x.command(1, 'test.give', { acc: acc(1), asset: 'bread:1', qty: 3 });
    place(place(x, 1, o('bread', 'sell', 300, 4)), 2, o('bread', 'sell', 300, 1));
    const r = play(x.command(1, 'test.shrink', { asset: 'bread:0' }).advance(60));
    expect(orders(r)).toMatchObject({ [ord(1)]: { left: 2, more_holds: [] } });
    expect(Object.keys(orders(r))).toEqual([ord(1)]);
    expect([held(r, acc(1), 'bread:0'), held(r, acc(1), 'bread:1'), held(r, acc(2), 'bread:0')]).toEqual([0, 2, 0]);
  });
});

describe('the town and wheat', () => {
  const ORG = 'org_10001';
  /** 町（小麦 20）とパン屋 1 つ。口座は人の次から。 */
  const setup = (n: number) =>
    new Script(Array.from({ length: n }, () => FARMER))
      .advance(10)
      .command(1, 'test.town', { nat: 1000, goods: { wheat: 20 } })
      .command(1, 'test.org', { kind: 'bakery', nat: 5000, goods: { wheat: 3 } });
  const baker = (more: object) => ({ owner: ORG, acc: acc(3), market: 'wheat', side: 'buy', limit: '160', qty: 6, expires_at: DAY, ...more });

  it('is released to bakeries at the reference price, before the auction', () => {
    const x = setup(1).command(1, 'test.release', { day: 0, left_kg: 4 }).command(1, 'test.order', baker({}));
    place(x, 1, o('wheat', 'buy', 200, 1));
    const r = play(x.advance(60));
    expect(cleared(r, 'wheat_release', 60)).toMatchObject({ price: '150', volume: 4, demand: 6, supply: 4, prices: null, release_left: 0 });
    expect([has(r, acc(2), 'wheat'), has(r, acc(2), NAT)]).toEqual([16, 1600]);
    expect([has(r, acc(3), 'wheat:bake'), has(r, acc(3), NAT), held(r, acc(3))]).toEqual([4, 4400, 320]);
    expect(has(r, acc(1), 'wheat')).toBe(10);
    // 固定の価格は市場の価格にならない。残りの注文は次の板寄せへ
    expect(own(r).goods.wheat).toMatchObject({ window: [], today: { volume: 0, wanted: 3 } });
    expect(own(r).release).toEqual({ day: 0, left_kg: 0 });
    expect(cleared(play(x.advance(120)), 'wheat_release', 120)).toBeUndefined();
  });

  it('is released only as far as the town has it, and to nobody who offers less', () => {
    const x = setup(1).command(1, 'test.release', { day: 0, left_kg: 50 }).command(1, 'test.order', baker({ qty: 25 }));
    x.command(1, 'test.order', baker({ limit: '149', qty: 1 }));
    const r = play(x.advance(60));
    expect(cleared(r, 'wheat_release', 60)).toMatchObject({ volume: 20, demand: 25, supply: 20, release_left: 30 });
    const none = play(setup(1).command(1, 'test.release', { day: 0, left_kg: 5 }).advance(60));
    expect(cleared(none, 'wheat_release', 60)).toMatchObject({ price: null, volume: 0, release_left: 5 });
  });

  it('for baking is never for sale', () => {
    const x = setup(1).command(1, 'test.release', { day: 0, left_kg: 4 }).command(1, 'test.order', baker({ qty: 4 })).advance(60);
    const sell = (qty: number) => () => play(setup(1).command(1, 'test.release', { day: 0, left_kg: 4 }).command(1, 'test.order', baker({ qty: 4 })).advance(60).command(1, 'test.order', baker({ side: 'sell', qty })));
    expect(has(play(x), acc(3), 'wheat:bake')).toBe(4);
    expect(sell(3)).not.toThrow();
    expect(sell(4)).toThrow('INSUFFICIENT_STOCK');
  });

  it('is bought back at the base price, up to the limits of the town', () => {
    const terms = { town_acc: acc(3), capacity_room: 100, funds: '1000', private_wheat: 20, keep: 5 };
    const x = new Script([FARMER, FARMER]).advance(10).command(1, 'test.town', { nat: 1000 });
    place(place(x, 1, o('wheat', 'sell', 140, 4)), 2, o('wheat', 'sell', 151, 4)).advance(70);
    const r = play(x.command(1, 'test.buyback', terms));
    expect(cleared(r, 'wheat_buyback', 70)).toMatchObject({ price: '150', volume: 4, supply: 4, demand: 6, prices: null, release_left: null });
    expect([has(r, acc(3), 'wheat'), has(r, acc(3), NAT), nat(r, 1), nat(r, 2)]).toEqual([4, 400, 10600, 10000]);
    expect([Object.keys(orders(r)), own(r).goods.wheat?.last_price]).toEqual([[ord(2)], 150n]);
  });
});

describe('bread runs short', () => {
  const buyer = (goods = {}) => {
    const x = new Script([{ ...RICH, goods: {} }, { goods: { bread: 3, ...goods } }]).advance(10);
    return place(x, 1, o('bread', 'buy', 210, 2));
  };
  it('when buyers are left and nobody sells any more', () => {
    const r = play(buyer().advance(60));
    expect([own(r).bread_short_at, cleared(r, 'bread', 60).short]).toEqual([60, true]);
    // 緊急の売りは第 2 波まで何もしない
    expect(cleared(r, 'bread_emergency', 60)).toBeUndefined();
  });
  it('but not while somebody still offers bread, or when all was sold', () => {
    const dear = play(place(buyer(), 2, o('bread', 'sell', 290, 1)).advance(60));
    expect(own(dear).bread_short_at).toBeNull();
    const x = place(buyer().advance(60), 2, o('bread', 'sell', 200, 2));
    expect(own(play(x.advance(120))).bread_short_at).toBeNull();
  });
});

describe('the peddler', () => {
  const ORG = 'org_10001';
  const shop = (n = 1) => new Script(Array.from({ length: n }, () => ({ nat: '100000', goods: { wheat: 50 } })));
  const opt = () => withMarket(200_000n);
  const his = (r: Run) => Object.values(orders(r)).filter((x) => x.owner === ORG).map((x) => [x.market, x.side, x.limit, x.left, x.expires_at]);

  it('has nothing to do in a world without him', () => {
    expect(orders(play(shop().advance(10)))).toEqual({});
  });

  it('offers a quarter of the day every six hours, the odd ones early', () => {
    const at0 = play(shop().advance(0), opt());
    expect(his(at0)).toEqual([
      ['wheat', 'sell', 225n, 1, DAY],
      ['bread', 'sell', 300n, 1, DAY],
      ['material', 'sell', 375n, 1, DAY],
      ['wheat', 'buy', 90n, 2, DAY],
      ['material', 'buy', 150n, 1, DAY],
    ]);
    const sum = (r: Run, m: string, side: string) => his(r).reduce((n, x) => (x[0] === m && x[1] === side ? n + (x[3] as number) : n), 0);
    const later = [at(0, 6), at(0, 12), at(0, 18), at(0, 23)].map((t) => play(shop().advance(t), opt()));
    expect(later.map((r) => sum(r, 'wheat', 'buy'))).toEqual([3, 4, 5, 5]);
    expect(later.map((r) => sum(r, 'wheat', 'sell'))).toEqual([2, 3, 4, 4]);
    expect(later.map((r) => sum(r, 'bread', 'sell'))).toEqual([1, 1, 1, 1]);
    expect(own(later[3] as Run).hands).toEqual({});
  });

  it('never trades more in a day than the limit, and starts again the next day', () => {
    const x = shop(2).advance(10);
    place(x, 1, o('wheat', 'buy', 230, 20, 3));
    const day0 = play(x.advance(1439), opt());
    expect(own(day0).peddler.wheat).toEqual({ sold: 4, bought: 0 });
    // 翌日の 1 回目。0 時に出した注文は 0 時の板寄せに間に合わない
    const r = play(x.advance(DAY), opt());
    expect(own(r).peddler).toEqual({});
    expect(cleared(r, 'wheat', DAY).volume).toBe(0);
    expect(own(play(x.advance(DAY + 60), opt())).peddler.wheat).toEqual({ sold: 1, bought: 0 });
  });

  it('stays within the limit of the day however often he refills', () => {
    const often = (x: Script): Script => {
      for (let i = 0; i < 6; i++) x.command(1, 'test.refill', {});
      return x;
    };
    const total = (r: Run) => {
      const open = his(r).filter((x) => x[0] === 'wheat');
      const sum = (side: string) => open.reduce((n, x) => (x[1] === side ? n + (x[3] as number) : n), 0);
      return [own(r).peddler.wheat?.sold ?? 0, sum('sell'), own(r).peddler.wheat?.bought ?? 0, sum('buy')];
    };
    const x = often(shop(2).advance(10));
    expect(total(play(x, opt()))).toEqual([0, 4, 0, 5]);
    place(x, 1, o('wheat', 'buy', 230, 3));
    often(x.advance(70));
    expect(total(play(x, opt()))).toEqual([3, 1, 0, 5]);
    place(x, 2, o('wheat', 'sell', 80, 4));
    expect(total(play(often(x.advance(130)), opt()))).toEqual([3, 1, 4, 1]);
  });

  it('may buy and sell the same good, and lets go of what he bought', () => {
    const x = place(shop(1).advance(10), 1, o('wheat', 'sell', 80, 9));
    const noon = play(x.advance(60), opt());
    expect(own(noon).peddler.wheat).toEqual({ sold: 0, bought: 2 });
    expect(cleared(noon, 'wheat', 60)).toMatchObject({ price: '90', unfilled: { buy: 0, sell: 8 } });
    expect(has(noon, acc(2), 'wheat')).toBe(3);
    const r = play(x.advance(360), opt());
    // 売りに出ている 1 と新しい 1 だけ。買った 2 は町の外へ
    expect(has(r, acc(2), 'wheat')).toBe(2);
    expect(of(r, 'peddler_refilled').map((e) => e.visibility)).toEqual(['admin', 'admin']);
  });

  it('buys no more than he can pay', () => {
    const poor = play(shop().advance(0), withMarket(100n));
    expect(his(poor).filter((x) => x[1] === 'buy').map((x) => [x[0], x[3]])).toEqual([['wheat', 1]]);
  });

  it('does not count as somebody of the town who still has bread', () => {
    const x = place(shop().advance(10), 1, o('bread', 'buy', 250, 1));
    const r = play(x.advance(60), opt());
    expect(cleared(r, 'bread', 60).unfilled).toEqual({ buy: 1, sell: 1 });
    expect(own(r).bread_short_at).toBe(60);
  });
});

describe('invariants', () => {
  const r = () => {
    const x = new Script([RICH, FARMER]).advance(10);
    place(place(x, 1, o('wheat', 'buy', 100, 2)), 2, o('wheat', 'sell', 300, 2));
    return play(x.command(1, 'market.replace', { orders: [{ order_id: ord(1), price: '120', qty: 2 }] }));
  };
  const first = (x: Run): Order => orders(x)[ord(1)] as Order;
  const breaks: [string, (x: Run) => void, string][] = [
    ['quantity and hold differ', (x) => void first(x).left++, `${ord(1)} holds 200`],
    ['a hold of somebody else', (x) => void (first(x).hold = (orders(x)[ord(2)] as Order).hold), 'does not fit'],
    ['a hold twice', (x) => void first(x).more_holds.push(first(x).hold), 'is used twice'],
    ['no hold', (x) => void (first(x).hold = 'hld_990001'), 'has no hold'],
    ['a hold without an order', (x) => void delete own(x).changes[ord(1)], 'belongs to no order'],
    ['a change without an order', (x) => void (own(x).changes[ord(9)] = { order_id: ord(9), to: null, extra_hold: null, accept_no: 1, by: 'hand' }), 'without its order'],
    ['the account of another', (x) => void (first(x).acc = acc(2)), 'is not of'],
    ['an empty count of acts', (x) => void (own(x).hands[`${per(1)}:wheat`] = 0), 'hands'],
    ['a peddler without an account', (x) => void (own(x).merchant = { id: 'org_10001', acc: acc(1) }), 'the peddler has no account'],
    ['both sides', (x) => void Object.assign(orders(x)[ord(2)] as Order, { owner: per(1) }), 'buys and sells'],
  ];
  it.each(breaks)('notice %s', (_, spoil, words) => {
    const x = r();
    expect(brokenInvariants(x.rt)).toEqual([]);
    spoil(x);
    expect(brokenInvariants(x.rt).join('\n')).toContain(words);
  });
});

describe('a stop anywhere, and a replay', () => {
  const full = (): Script => {
    const x = new Script([RICH, { nat: '10000', goods: { wheat: 20, bread: 4 } }, { nat: '500', goods: { material: 3 } }]).advance(0).advance(10);
    x.command(1, 'test.town', { nat: 9000, goods: { wheat: 9 } }).command(1, 'test.org', { kind: 'bakery', nat: 5000 });
    x.command(1, 'test.release', { day: 0, left_kg: 3 });
    x.command(1, 'test.order', { owner: 'org_20001', acc: acc(6), market: 'wheat', side: 'buy', limit: '170', qty: 5, expires_at: DAY });
    place(x, 1, o('wheat', 'buy', 230, 6, 2), o('bread', 'buy', 210, 3));
    place(x, 2, o('wheat', 'sell', 80, 12), o('bread', 'sell', 190, 4));
    place(x, 3, o('material', 'sell', 100, 2), o('wheat', 'buy', 9999, 1));
    x.advance(70).command(1, 'market.replace', { orders: [{ order_id: ord(7), price: '220', qty: 1 }] });
    x.command(2, 'market.cancel', { order_ids: [ord(10)] });
    place(x, 3, o('material', 'sell', 140, 2)).advance(125);
    x.command(2, 'test.shrink', { asset: 'bread:0' });
    x.command(1, 'test.buyback', { town_acc: acc(5), capacity_room: 3, funds: '9000', private_wheat: 30, keep: 1 });
    return x.advance(at(1, 1, 5));
  };
  const opt = () => withMarket(200_000n);

  it('give the same state', () => {
    const r = play(full(), opt());
    // 場面が空振りしていないこと
    for (const t of ['order_placed', 'change_requested', 'change_applied', 'orders_shrunk', 'settled', 'filled', 'day_closed', 'peddler_refilled']) {
      expect(of(r, t).length, t).toBeGreaterThan(0);
    }
    expect(of(r, 'settled').map((e) => e.data.market)).toEqual(expect.arrayContaining(['wheat', 'wheat_release', 'wheat_buyback', 'bread']));
    replayOnly(r, opt());
    expect(crashEverywhere(full().inputs, opt())).toBe(r.txs.length);
  }, 60_000);

  it('do not depend on how the clock moves', () => {
    // 受付番号は入力の列の番号なので、時計の入力が増えると値は変わる。
    // 番号は主体の中の順にだけ使う。その順と、番号のほかの全部が同じになること。
    const plain = (value: unknown): unknown =>
      JSON.parse(JSON.stringify(value, (k, v) => (k === 'accept_no' ? undefined : typeof v === 'bigint' ? `${v}n` : v)));
    const queue = (r: Run): string[] =>
      of(r, 'order_placed')
        .map((e) => (e.data as any).order)
        .sort((a, b) => a.owner.localeCompare(b.owner) || a.accept_no - b.accept_no || a.id.length - b.id.length || (a.id < b.id ? -1 : 1))
        .map((x) => x.id);
    const one = (step: number) => {
      const x = new Script([RICH, FARMER]).advance(0);
      const to = (minute: number) => {
        while (x.now < minute) x.advance(Math.min(x.now + step, minute));
      };
      to(10);
      place(x, 1, o('wheat', 'buy', 230, 6, 2));
      to(15);
      place(x, 2, o('wheat', 'sell', 80, 9));
      x.command(1, 'market.replace', { orders: [{ order_id: ord(1), price: '220', qty: 5 }] });
      to(700);
      place(x, 2, o('wheat', 'sell', 300, 2));
      to(at(1, 2));
      const r = run(x.inputs, opt());
      const events = r.events.filter((e) => !e.type.startsWith('clock.')).map(({ seq: _, ...rest }) => rest);
      return { inputs: x.inputs.length, seen: { queue: queue(r), rest: plain({ events, state: { ...r.rt.state, progress: null } }) } };
    };
    const [day, hour, seven] = [one(DAY), one(60), one(7)];
    expect(new Set([day.inputs, hour.inputs, seven.inputs]).size).toBe(3);
    expect(day.seen.queue.length).toBeGreaterThan(20);
    expect(hour.seen).toEqual(day.seen);
    expect(seven.seen).toEqual(day.seen);
  }, 60_000);
});
