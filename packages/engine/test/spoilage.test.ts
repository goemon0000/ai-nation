// 腐敗と、注文の期限（time.md §3・§4・§9、経済 §3、ADR-0014）。
import './no-substitute.ts';
import { EXT, goodOf, lotOf, NAT, TRANSIT, type LedgerOp } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import type { GenesisBody } from '../src/flows/genesis.ts';
import { takeMail } from '../src/flows/mail.ts';
import { brokenInvariants, createRuntime, engineParts, processNext } from '../src/index.ts';
import { accept, defineCommand, type Ctx, type Flow, type NewEvent, type StateModule } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import type { Org } from '../src/kernel/slices/orgs.ts';
import { acceptMail, sendMail, type MailKinds } from '../src/state/mail.ts';
import { openPeddler, placeOrder, refillPeddler } from '../src/state/market.ts';
import { people } from '../src/state/people.ts';
import { acc, at, crashEverywhere, DAY, options, per, replayOnly, run, Script, townBody, type PersonInput, type Run } from './harness.ts';

// ---- 試験用の部品: 食事をしない事業体 `org_10001` と、台帳・郵便・注文を直接動かすコマンド ----

const ORG = 'org_10001';
const ORG_ACC = acc(3);

const orgs: StateModule<'orgs'> = {
  slice: 'orgs',
  appliers: {
    'test.org@1': (own, e) => {
      const { id, acc: a } = e.data as { id: string; acc: string };
      own.orgs[id] = { id, acc: a, kind: 'bakery', manager: null, shares: {} } as unknown as Org;
    },
  },
  derive: () => null,
  refs: { 'org.deadline': () => false },
  invariants: () => [],
};
const noted = (ctx: Ctx, ledger: LedgerOp[], more: object = {}): void =>
  void ctx.emit({ type: 'test.noted@1', visibility: 'admin', data: {}, ledger, ...more } as NewEvent);
const acts: Record<string, (ctx: Ctx, p: any) => void> = {
  org: (ctx) => {
    const [id, a] = [ctx.peek('org'), ctx.peek('acc')];
    const ledger = [{ op: 'open', acc: a, owner: id, kind: 'entity' }];
    ctx.emit({ type: 'test.org@1', visibility: 'admin', data: { id, acc: a }, ledger, alloc: [id, a] } as NewEvent);
  },
  /** 外部口座と町の口座の間。`ext:produce` から、または `ext:consume` へ。 */
  post: (ctx, { asset, from, to, amt }) => noted(ctx, [{ op: 'post', asset, legs: [[from, `-${amt}`], [to, `${amt}`]] }]),
  hold: (ctx, p) => {
    const id = ctx.peek('hld');
    noted(ctx, [{ op: 'hold', id, ref: 'test', purpose: 'test', ...p }], { alloc: [id] });
  },
  order: (ctx, p) => void placeOrder(ctx, { by: 'plan', origin: null, accept_no: 1, ...p, limit: BigInt(p.limit) }),
  refill: (ctx) => refillPeddler(ctx),
  send: (ctx, p) => void sendMail(ctx, p),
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
/** 事業体の口座へ届く便。 */
const KINDS: MailKinds = { gift: { check: () => null, run: (ctx, letter) => acceptMail(ctx, letter, ORG_ACC) } };
const make = (real: boolean, peddler: bigint | null = null) => {
  const parts = engineParts();
  const testing = { ...people, appliers: { ...people.appliers, 'test.noted@1': () => {} } };
  return options({
    registry: buildRegistry({
      ...parts,
      modules: [testing, ...parts.modules.filter((m) => m !== people && (real || m.slice !== 'orgs')), ...(real ? [] : [orgs])],
      flows: [...parts.flows, tester],
      genesis: (ctx: Ctx, body: GenesisBody) => {
        parts.genesis(ctx, body);
        if (peddler !== null) openPeddler(ctx, peddler);
      },
      mail: (ctx, input) => takeMail(ctx, input, KINDS),
    }),
  });
};

// ---- 書くための略記 ----

const world = make(false);
/** 人 2 人（食べ物なし。コマンドを送る役）と事業体 1 つ。 */
class Town extends Script {
  constructor(start: PersonInput[] = [{}, {}]) {
    super(start);
    this.advance(5).act('org');
  }
  act(name: string, p: object = {}, person = 1): this {
    return this.command(person, `test.${name}`, p);
  }
  /** `asset` を外から事業体へ入れる。 */
  make(asset: string, amt: number, to = ORG_ACC): this {
    return this.act('post', { asset, amt, from: EXT.produce, to });
  }
  /** 使い切る・食べ切る。 */
  use(asset: string, amt: number): this {
    return this.act('post', { asset, amt, from: ORG_ACC, to: EXT.consume });
  }
  sell(market: string, qty: number, expires_at: number, more: object = {}): this {
    return this.act('order', { owner: ORG, acc: ORG_ACC, market, side: 'sell', limit: '1000', qty, expires_at, ...more });
  }
  mail(no: number, body: unknown): this {
    this.inputs.push({ input_no: this.inputs.length + 1, game_time: this.now, kind: 'mail', mail_id: `shd_2:shd_1:${no}`, body });
    return this;
  }
  run(opt = world): Run {
    return run(this.inputs, opt);
  }
}
const town = (start?: PersonInput[]): Town => new Town(start);
const balance = (r: Run, a: string, asset: string): number => Number(r.rt.state.ledger.balances[a]?.[asset] ?? 0n);
/** その口座にある財（お金のほか）。 */
const goodsOf = (r: Run, a: string): Record<string, number> =>
  Object.fromEntries(Object.entries(r.rt.state.ledger.balances[a] ?? {}).filter(([k]) => k !== NAT).map(([k, n]) => [k, Number(n)]));
const holds = (r: Run): [string, number][] => Object.values(r.rt.state.ledger.holds).map((h) => [h.asset, Number(h.left)]);
const of = (r: Run, type: string) => r.events.filter((e) => e.type === `${type}@1`);
const bodies = (r: Run, type: string): any[] => of(r, type).map((e) => e.data);
const orders = (r: Run) => r.rt.state.market.orders;

describe('goods get old', () => {
  it('on the third midnight after the day they were made, not earlier', () => {
    const s = town().make('bread:0', 5).advance(at(1, 1)).make('bread:1', 7);
    expect(goodsOf(s.advance(at(2, 23, 59)).run(), ORG_ACC)).toEqual({ 'bread:0': 5, 'bread:1': 7 });
    const r = s.advance(at(3, 0)).run();
    expect(goodsOf(r, ORG_ACC)).toEqual({ 'bread:1': 7 });
    expect(balance(r, EXT.spoil, 'bread')).toBe(5);
    expect(of(r, 'goods.spoiled')).toMatchObject([
      { game_time: at(3, 0), visibility: `org:${ORG}`, data: { owner: ORG, acc: ORG_ACC, reason: 'old', lots: [{ asset: 'bread:0', free: '5', held: [] }] } },
    ]);
    expect(goodsOf(s.advance(at(4, 0)).run(), ORG_ACC)).toEqual({});
  });

  it('in the pockets of people as well, for their eyes only', () => {
    const r = town([{ goods: { bread: 9 } }, { goods: { bread: 1 } }]).advance(at(3, 1)).run();
    // 1 日 1 食。3 日で食べ切れない分だけが腐り、食べ切った人には何も起きない
    const eaten = -balance(r, EXT.produce, 'bread') - balance(r, EXT.spoil, 'bread');
    expect(eaten).toBeGreaterThan(1);
    expect(balance(r, EXT.consume, 'bread')).toBe(eaten);
    expect(goodsOf(r, acc(1))).toEqual({});
    expect(of(r, 'goods.spoiled').map((e) => [e.visibility, e.data['lots']])).toEqual([
      [`self:${per(1)}`, [{ asset: 'bread:0', free: `${9 - (eaten - 1)}`, held: [] }]],
    ]);
  });

  it('in the order of the accounts, also after a restart', () => {
    // 口座 10 は、読み直した状態では文字の順で 2 の前に来る
    const { inputs } = new Script(Array.from({ length: 11 }, () => ({ goods: { bread: 9 } }))).advance(at(3, 0));
    const r = run(inputs, world);
    expect(bodies(r, 'goods.spoiled').map((d) => d.owner)).toEqual(Array.from({ length: 11 }, (_, i) => per(i + 1)));
    expect(crashEverywhere(inputs, world)).toBe(r.txs.length);
  });

  it('but wheat, wheat for baking and material last', () => {
    const all = { wheat: 3, 'wheat:bake': 4, material: 5 };
    const s = town();
    for (const [asset, n] of Object.entries(all)) s.make(asset, n);
    const r = s.advance(at(9, 0)).run();
    expect(goodsOf(r, ORG_ACC)).toEqual(all);
    expect([of(r, 'goods.spoiled'), of(r, 'goods.lots_retired')]).toEqual([[], []]);
  });

  it('and nothing happens at minute 0', () => {
    const { txs } = town().run();
    const first = txs.find((t) => t.kind === 'day.spoil');
    expect(first).toMatchObject({ game_time: 0, events: [] });
  });

  it('and bread without a day is a defect', () => {
    const s = town().act('post', { asset: 'bread', amt: 1, from: EXT.produce, to: ORG_ACC });
    expect(() => s.advance(at(1, 0)).run()).toThrow();
  });
});

describe('what is promised', () => {
  /** 事業体が 1 日目に、古い 5 個と新しい 4 個のうち 7 個を売りに出す。3 日目の後も有効。 */
  const selling = (qty = 7): Town => town().make('bread:0', 5).advance(at(1, 1)).make('bread:1', 4).sell('bread', qty, at(6, 0));

  it('orders lose the old lot in the same transaction and keep the young one', () => {
    const r = selling().advance(at(3, 0)).run();
    expect(Object.values(orders(r))).toMatchObject([{ left: 2, more_holds: [] }]);
    expect([goodsOf(r, ORG_ACC), holds(r)]).toEqual([{ 'bread:1': 4 }, [['bread:1', 2]]]);
    expect(bodies(r, 'market.orders_shrunk')).toMatchObject([{ asset: 'bread:0', orders: [{ qty: 5, left: 2 }] }]);
    const tx = r.txs.find((t) => t.game_time === at(3, 0) && t.kind === 'day.spoil');
    expect(tx?.events.map((e) => e.type)).toEqual(['market.orders_shrunk@1', 'goods.spoiled@1', 'goods.lots_retired@1']);
    // 縮めるのは手の操作の回数に数えない
    expect(r.rt.state.market.hands).toEqual({});
  });

  it('orders with nothing else are gone, for each owner', () => {
    const s = selling(5).act('order', { owner: per(2), acc: acc(2), market: 'bread', side: 'buy', limit: '1', qty: 2, expires_at: at(6, 0) });
    const r = s.advance(at(3, 0)).run();
    // 買い注文はお金の予約なので残る
    expect(Object.values(orders(r)).map((o) => [o.owner, o.side, o.left])).toEqual([[per(2), 'buy', 2]]);
    expect(holds(r)).toEqual([[NAT, 2]]);
    const both = town([{ goods: { bread: 20 } }, {}]).make('bread:0', 5).sell('bread', 5, at(6, 0)).sell('bread', 9, at(6, 0), { owner: per(1), acc: acc(1) });
    const gone = both.advance(at(3, 0)).run();
    expect([orders(gone), holds(gone)]).toEqual([{}, []]);
    expect(of(gone, 'market.orders_shrunk').map((e) => e.visibility)).toEqual([`org:${ORG}`, `self:${per(1)}`]);
    expect(of(gone, 'goods.spoiled').map((e) => e.visibility)).toEqual([`self:${per(1)}`, `org:${ORG}`]);
  });

  it('a change that waits for its order goes with it', () => {
    const s = new Script([{ goods: { bread: 20 } }]).advance(at(1, 1)).command(1, 'market.place', { orders: [{ market: 'bread', side: 'sell', price: '9000', qty: 5, days: 5 }] });
    s.advance(at(2, 23, 30)).command(1, 'market.replace', { orders: [{ order_id: 'ord_10001', price: '8000', qty: 3 }] });
    expect(Object.keys(run(s.inputs, world).rt.state.market.changes)).toEqual(['ord_10001']);
    const r = run(s.advance(at(3, 0)).inputs, world);
    expect([orders(r), r.rt.state.market.changes, holds(r)]).toEqual([{}, {}, []]);
  });

  it('other holds lose it as well, children before their parents', () => {
    // ほかの人の同じロットの予約と、自分の若いロットの予約は巻き込まない
    const s = town([{}, { goods: { bread: 9 } }]).make('bread:0', 9).make('bread:2', 3);
    s.act('hold', { acc: ORG_ACC, asset: 'bread:0', amt: '6', purpose: 'food_subsidy' });
    s.act('hold', { acc: ORG_ACC, asset: 'bread:0', amt: '2', parent: 'hld_10001' });
    s.act('hold', { acc: acc(2), asset: 'bread:0', amt: '1' }).act('hold', { acc: ORG_ACC, asset: 'bread:2', amt: '3' });
    const before = s.advance(at(2, 23)).run();
    expect(holds(before)).toEqual([['bread:0', 4], ['bread:0', 2], ['bread:0', 1], ['bread:2', 3]]);
    const r = s.advance(at(3, 0)).run();
    const lost = balance(before, acc(2), 'bread:0');
    expect([goodsOf(r, ORG_ACC), holds(r), balance(r, EXT.spoil, 'bread')]).toEqual([{ 'bread:2': 3 }, [['bread:2', 3]], 9 + lost]);
    const [mine, theirs] = [bodies(r, 'goods.spoiled')[1], bodies(r, 'goods.spoiled')[0]];
    expect([theirs.acc, theirs.lots]).toEqual([acc(2), [{ asset: 'bread:0', free: `${lost - 1}`, held: [{ hold: 'hld_30001', amt: '1' }] }]]);
    expect(mine.lots).toEqual([
      { asset: 'bread:0', free: '3', held: [{ hold: 'hld_20001', amt: '2' }, { hold: 'hld_10001', amt: '4' }] },
    ]);
  });
});

describe('on the way to another shard', () => {
  const parcel = { asset: 'bread:0', amount: '3', from_acc: ORG_ACC, to: 'org_9' };
  const sent = (): Town => town().make('bread:0', 5).act('send', { to_shard: 'shd_2', kind: 'gift', body: null, parcel }).advance(at(4, 1));
  const answer = (result: object) => ({ kind: 'receipt', body: { mail_id: 'shd_1:shd_2:1', asset: 'bread:0', amount: '3', ...result } });

  it('nothing is taken out of a parcel, and its lot stays known', () => {
    const r = sent().run();
    expect([goodsOf(r, ORG_ACC), goodsOf(r, TRANSIT)]).toEqual([{}, { 'bread:0': 3 }]);
    expect([balance(r, EXT.spoil, 'bread:0'), bodies(r, 'goods.lots_retired')]).toEqual([2, []]);
  });

  it('what comes back is thrown away at the next midnight', () => {
    const s = sent().mail(1, answer({ result: 'rejected', reason: 'nobody' }));
    expect(goodsOf(s.run(), ORG_ACC)).toEqual({ 'bread:0': 3 });
    const r = s.advance(at(5, 0)).run();
    expect([goodsOf(r, ORG_ACC), goodsOf(r, TRANSIT), balance(r, EXT.spoil, 'bread')]).toEqual([{}, {}, 5]);
    expect(bodies(r, 'goods.lots_retired')).toEqual([{ assets: ['bread:0'], ledger: expect.anything() }]);
  });

  it('what has arrived there is forgotten here', () => {
    const r = sent().mail(1, answer({ result: 'delivered' })).advance(at(5, 0)).run();
    expect([balance(r, EXT.clearing, 'bread'), balance(r, EXT.spoil, 'bread'), balance(r, EXT.produce, 'bread')]).toEqual([3, 2, -5]);
  });

  it('and so is what came from there and is used up', () => {
    const s = town().mail(1, { kind: 'gift', body: null, parcel: { ...parcel, from_acc: 'acc_9' } });
    expect(balance(s.run(), EXT.clearing, 'bread:0')).toBe(-3);
    const r = s.use('bread:0', 3).advance(at(1, 0)).run();
    expect([balance(r, EXT.clearing, 'bread'), balance(r, EXT.consume, 'bread')]).toEqual([-3, 3]);
    expect(bodies(r, 'goods.lots_retired')).toMatchObject([{ assets: ['bread:0'] }]);
  });
});

describe('lots that nobody has', () => {
  it('are forgotten at midnight, and the sums of the good stay', () => {
    const s = town().make('bread:0', 5).make('wheat:bake', 2).use('bread:0', 5).use('wheat:bake', 2).advance(at(1, 1)).make('bread:1', 4).use('bread:1', 1);
    const r = s.advance(at(2, 0)).run();
    expect(goodsOf(r, EXT.produce)).toEqual({ bread: -5, 'bread:1': -4, 'wheat:bake': -2 });
    expect(goodsOf(r, EXT.consume)).toEqual({ bread: 5, 'bread:1': 1, 'wheat:bake': 2 });
    expect(of(r, 'goods.lots_retired')).toMatchObject([{ game_time: DAY, visibility: 'admin', data: { assets: ['bread:0'] } }]);
  });

  it('go in the order of their days', () => {
    const s = town().advance(at(10, 1));
    for (const day of [10, 9, 8]) s.make(`bread:${day}`, 1).use(`bread:${day}`, 1);
    expect(bodies(s.advance(at(11, 0)).run(), 'goods.lots_retired')[0].assets).toEqual(['bread:8', 'bread:9', 'bread:10']);
  });
});

describe('orders end with their day', () => {
  it('and let go of what they hold, before anything else happens at midnight', () => {
    const s = town().make('wheat', 5).sell('wheat', 2, DAY).sell('wheat', 1, 2 * DAY).sell('wheat', 1, DAY);
    expect(Object.keys(orders(s.advance(DAY - 1).run()))).toHaveLength(3);
    const r = s.advance(DAY).run();
    expect(Object.values(orders(r))).toMatchObject([{ left: 1, expires_at: 2 * DAY }]);
    expect([holds(r), goodsOf(r, ORG_ACC)]).toEqual([[['wheat', 1]], { wheat: 5 }]);
    expect(of(r, 'market.orders_closed')).toMatchObject([
      { game_time: DAY, visibility: `org:${ORG}`, data: { reason: 'expired', orders: [{ id: 'ord_10001' }, { id: 'ord_30001' }] } },
    ]);
    const midnight = r.txs.filter((t) => t.key?.minute === DAY).map((t) => t.kind);
    expect(midnight[0]).toBe('day.expire');
    expect(orders(s.advance(2 * DAY).run())).toEqual({});
  });

  it('also those of the peddler, whose old bread never spoils', () => {
    const opt = make(false, 100_000n);
    const s = new Script([{}]).advance(at(0, 23));
    const merchant = (r: Run) => Object.values(orders(r)).filter((o) => o.owner === r.rt.state.market.merchant?.id);
    const day0 = merchant(run(s.inputs, opt)).map((o) => o.id);
    expect(day0.length).toBeGreaterThan(0);
    const r = run(s.advance(at(4, 0)).inputs, opt);
    expect(merchant(r).filter((o) => o.expires_at <= at(4, 0) || day0.includes(o.id))).toEqual([]);
    expect(of(r, 'goods.spoiled')).toEqual([]);
    // 前の日のロットは、行商人が捨てた次の 00:00 に畳まれる
    expect(bodies(r, 'goods.lots_retired').map((d) => d.assets)).toEqual([['bread:0'], ['bread:1'], ['bread:2']]);
  });
});

describe('a town', () => {
  /** 毎日、焼いた分を売りに出し、住民が買う。売れ残り・食べ残しは腐る。 */
  const trading = (days: number, step = 97) => {
    const s = new Script(townBody()).advance(1);
    for (let day = 0; day < days; day++) {
      s.advance(at(day, 4, 10));
      const seller = (day % 3) + 1;
      const goods = { asset: `bread:${day}`, amt: 40, from: EXT.produce, to: acc(seller) };
      s.command(seller, 'test.post', goods);
      s.command(seller, 'market.place', { orders: [{ market: 'bread', side: 'sell', price: '200', qty: 30, days: 5 }] });
      for (const n of [5, 6, 7]) s.command(n, 'market.place', { orders: [{ market: 'bread', side: 'buy', price: '210', qty: day % 2 ? 2 : 5, days: 1 }] });
      while (s.now < at(day, 23, 50)) s.advance(Math.min(s.now + step, at(day, 23, 50)));
    }
    return s.advance(at(days, 1));
  };

  it('never promises more than there is, loses no loaf, and forgets old lots for a season', () => {
    const rt = createRuntime(make(true));
    const season = 28;
    let spoiled = 0n;
    let sold = 0;
    let nights = 0;
    for (const input of trading(season).inputs) {
      for (let more = true; more; ) {
        const step = processNext(rt, input);
        more = step.more;
        const { accounts, balances, holds: open } = rt.state.ledger;
        const held: Record<string, bigint> = {};
        for (const h of Object.values(open)) held[`${h.acc} ${h.asset}`] = (held[`${h.acc} ${h.asset}`] ?? 0n) + h.left;
        for (const [key, n] of Object.entries(held)) {
          const [a, asset] = key.split(' ') as [string, string];
          if (n > (balances[a]?.[asset] ?? 0n)) throw new Error(`${key}: ${n} held at transaction ${step.tx.tx_no}`);
        }
        for (const e of step.tx.events) {
          if (e.type === 'market.settled@1') sold++;
          if (e.type !== 'goods.spoiled@1') continue;
          for (const l of (e.data as any).lots) spoiled += BigInt(l.free) + l.held.reduce((sum: bigint, h: any) => sum + BigInt(h.amt), 0n);
        }
        if (step.tx.kind !== 'day.spoil') continue;
        nights++;
        const today = step.tx.game_time / DAY;
        for (const [a, b] of Object.entries(balances)) {
          const days = Object.keys(b).filter((x) => goodOf(x) === 'bread').map((x) => Number(lotOf(x) ?? today));
          if (accounts[a]?.kind === 'entity') expect(days.every((d) => today - d < 3), `${a} on day ${today}`).toBe(true);
          // 外部口座の行も、町にある日の分だけ
          else expect(days.length, `${a} on day ${today}`).toBeLessThanOrEqual(4);
        }
      }
    }
    expect(nights).toBe(season + 1);
    expect(brokenInvariants(rt)).toEqual([]);
    const sum = (a: (id: string, kind: string) => boolean): bigint =>
      Object.entries(rt.state.ledger.balances).reduce(
        (n, [id, b]) => (a(id, rt.state.ledger.accounts[id]?.kind ?? '') ? n + Object.entries(b).reduce((m, [x, q]) => (goodOf(x) === 'bread' ? m + q : m), 0n) : n),
        0n,
      );
    const [made, eaten, lost, there] = [sum((id) => id === EXT.produce), sum((id) => id === EXT.consume), sum((id) => id === EXT.spoil), sum((_, k) => k === 'entity')];
    expect(-made).toBe(eaten + lost + there);
    expect(lost).toBe(spoiled);
    expect([spoiled > 0n, eaten > 0n, there > 0n, sold > 0]).toEqual([true, true, true, true]);
  });

  it('goes on after a stop at every transaction', () => {
    const opt = make(true);
    const { inputs } = trading(4, 700);
    const done = run(inputs, opt);
    expect(of(done, 'goods.spoiled').length).toBeGreaterThan(0);
    expect(of(done, 'market.orders_shrunk').length).toBeGreaterThan(0);
    expect(of(done, 'market.orders_closed').length).toBeGreaterThan(0);
    expect(crashEverywhere(inputs, opt)).toBe(done.txs.length);
    replayOnly(done, opt);
  });
});
