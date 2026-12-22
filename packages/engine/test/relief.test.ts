// 救済の状態（経済 §4.1、engine.md §3.2）。配る流れはまだ無いので、補助関数を試験用の命令で呼ぶ。
import './no-substitute.ts';
import { decodeState, encodeState, stateHash, type EventEnvelope } from '@ai-nation/core';
import { EXT, type LedgerOp } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { engineParts, type ShardState } from '../src/index.ts';
import { accept, defineCommand, type Ctx, type Flow, type StateModule } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import { land } from '../src/state/land.ts';
import { people } from '../src/state/people.ts';
import {
  closeReliefDay,
  dropTransfers,
  grantRation,
  openReliefDay,
  recordShortfall,
  recordTransfer,
  relief,
  returnRations,
  useRation,
} from '../src/state/relief.ts';
import { acc, advanceShapes, at, crashEverywhere, options, per, reliefByHand, replayOnly, rules, run, Script } from './harness.ts';

/** 口座は、4 人の次に町、その次に行商人。 */
const TOWN = acc(5);
const PEDDLER = acc(6);
const TOWN_ID = 'gov_10001';

/** 町。持ち主の部品がまだ無いので、状態に置くだけの物を使う。 */
const gov: StateModule<'gov'> = {
  slice: 'gov',
  refs: { 'gov.deadline': () => false },
  appliers: { 'test.town@1': (own) => void (own.town = { id: TOWN_ID, name: 'Testville', acc: TOWN, newcomer_hold: null }), 'gov.agenda_noted@1': () => {} },
  derive: () => null,
  invariants: () => [],
};
const post = (ctx: Ctx, asset: string, from: string, to: string, qty: number): void => {
  const ledger: LedgerOp[] = [{ op: 'post', asset, legs: [[from, `-${qty}`], [to, `${qty}`]] }];
  ctx.emit({ type: 'test.noted@1', visibility: 'admin', data: {}, ledger });
};
const open = (ctx: Ctx, type: string, owner: 'gov' | 'org'): void => {
  const [id, account] = [ctx.peek(owner), ctx.peek('acc')];
  ctx.emit({ type, visibility: 'admin', data: {}, alloc: [id, account], ledger: [{ op: 'open', acc: account, owner: id, kind: 'entity' }] });
};
const DOES: Record<string, (ctx: Ctx, ...args: any[]) => unknown> = {
  town: (ctx) => open(ctx, 'test.town@1', 'gov'),
  peddler: (ctx) => open(ctx, 'test.noted@1', 'org'),
  bread: (ctx, to, asset, qty) => post(ctx, asset, EXT.produce, to, qty),
  pay: (ctx, from, to, nat) => post(ctx, 'NAT', from, to, nat),
  reserve: (ctx, account, amt, asset = 'NAT') => {
    const id = ctx.peek('hld');
    const hold: LedgerOp = { op: 'hold', id, acc: account, asset, amt: `${amt}`, purpose: 'test' };
    ctx.emit({ type: 'test.noted@1', visibility: 'admin', data: {}, alloc: [id], ledger: [hold] });
  },
  open: openReliefDay,
  grant: grantRation,
  short: recordShortfall,
  use: useRation,
  return: returnRations,
  close: closeReliefDay,
  transfer: (ctx, person, value) => recordTransfer(ctx, person, BigInt(value)),
  drop: dropTransfers,
};
/** 補助関数が返した値（呼んだ順）。 */
let returned: unknown[] = [];
const tester: Flow = {
  name: 'tester',
  occurrences: {},
  commands: {
    'test.do': defineCommand(Type.Object({ steps: Type.Array(Type.Array(Type.Unknown())) }), {
      budget: 'action',
      check: () => accept(null),
      run: (ctx, _, cmd) => {
        for (const [name, ...args] of cmd.payload.steps) {
          const before = stateHash(ctx.state);
          const out = DOES[name as string]?.(ctx, ...args);
          // 断った時は、状態も台帳も番号も変えない
          if (out === false) expect(stateHash(ctx.state), `${name} refused`).toBe(before);
          if (out !== undefined) returned.push(out);
        }
      },
    }),
  },
};
const parts = engineParts();
const opt = options({
  registry: buildRegistry({
    ...parts,
    modules: [
      { ...people, appliers: { ...people.appliers, 'test.noted@1': () => {} } },
      ...parts.modules.filter((m) => m !== people && m.slice !== 'gov'),
      gov,
    ],
    flows: [...reliefByHand(parts.flows, 'relief.assess', 'day.close'), tester],
    ownerless: parts.ownerless.filter((s) => s !== 'gov'),
  }),
});
/** 緊急輸入の枠を 1 日 2 個にした規則。 */
const { economy } = rules;
const twoImports = { ...opt, rules: { ...rules, economy: { ...economy, relief: { ...economy.relief, emergency_import_cap_per_day: 2 } } } };

type Step = [string, ...unknown[]];
class Days extends Script {
  do(...steps: Step[]): this {
    return this.command(1, 'test.do', { steps });
  }
  run(o = opt) {
    returned = [];
    const r = run(this.inputs, o);
    const state = r.rt.state;
    return { ...r, returned, state, relief: state.relief, has: (account: string, asset: string) => state.ledger.balances[account]?.[asset] ?? 0n };
  }
}
const of = (events: readonly EventEnvelope[], type: string) => events.filter((e) => e.type === type);
const PEOPLE = [{ nat: '100000' }, { nat: '500' }, { nat: '299' }, {}];
/** 4 人・町（現金 1000）・行商人。 */
const world = (): Days => new Days(PEOPLE).advance(0).do(['town'], ['peddler'], ['pay', acc(1), TOWN, 1_000]);
const byTown = { seller: PEDDLER, payer: 'town' };
const byPerson = { seller: PEDDLER, payer: 'person' };
const IMPORT = 'emergency_import';

describe('the day of relief', () => {
  it('opens with the people in need, in order, for the operator only', () => {
    const r = world().do(['open', [per(3), per(1)]]).run();
    expect(r.relief.today).toEqual({ day: 0, eligible: [per(1), per(3)], kept: {}, short: {}, unfilled: [], sold: [] });
    expect(of(r.events, 'relief.assessed@1').map((e) => e.visibility)).toEqual(['admin']);
  });

  it('must be open for anybody to get bread, and opens once', () => {
    const doing = (s: Days) => () => s.run();
    const grant: Step = ['grant', per(2), 'town_stock'];
    expect(doing(world().do(grant))).toThrow('relief of day 0 is not open');
    expect(doing(world().do(['open', []]).advance(at(1, 1)).do(grant))).toThrow('relief of day 1 is not open');
    expect(doing(world().do(['open', []], ['open', []]))).toThrow('still open');
    expect(doing(world().do(['open', []], ['grant', per(9), 'town_stock']))).toThrow('no person');
  });

  it('becomes yesterday, and the rations start again', () => {
    // 19:00 の食事の後（取り置きは食事で食べる）
    const s = world().advance(at(0, 20)).do(['bread', TOWN, 'bread:0', 2], ['open', [per(2), per(3)]], ['grant', per(2), 'town_stock'], ['grant', per(4), IMPORT, byTown]);
    s.do(['short', per(3), ['town_stock']], ['use', per(2)]).advance(at(1, 0));
    expect(() => new Days(PEOPLE).advance(0).do(['town'], ['bread', TOWN, 'bread:0', 1], ['open', []], ['grant', per(2), 'town_stock'], ['close']).run()).toThrow('bread of day 0 is still kept');
    const r = s.do(['return'], ['close'], ['open', [per(2)]], ['grant', per(2), 'town_stock']).run();
    expect(r.returned).toEqual([true, true, true, true]);
    expect(r.relief.yesterday).toEqual({ day: 0, eligible: [per(2), per(3), per(4)], kept: {}, short: { [per(3)]: ['town_stock'] }, unfilled: [], sold: [] });
    expect(r.relief.today?.day).toBe(1);
    expect(r.relief.rations).toEqual({ day: 1, imported: 0, got: { [per(2)]: 'town_stock' } });
  });

  it('tells the public numbers, not names', () => {
    // 19:00 の食事の後（取り置きは食事で食べる）
    const s = world().advance(at(0, 20)).do(['bread', TOWN, 'bread:0', 1], ['open', [per(2), per(3)]], ['grant', per(2), 'town_stock'], ['short', per(3), ['town_stock']]);
    const r = s.do(['grant', per(4), IMPORT, byTown], ['use', per(2)], ['transfer', per(2), 5]).advance(at(1, 0)).do(['return'], ['close'], ['drop']).run();
    const mine = r.events.filter((e) => e.type.startsWith('relief.'));
    expect(mine.filter((e) => e.visibility === 'public').map((e) => [e.type, e.data])).toEqual([
      ['relief.day_closed@1', { day: 0, next_day: 1, eligible: 3, short: 1, imported: 1 }],
    ]);
    // 名前のある物は、本人か運営だけ
    for (const e of mine) if ('person_id' in e.data) expect(e.visibility).toBe(`self:${e.data['person_id'] as string}`);
    expect(mine.filter((e) => e.visibility === 'admin').map((e) => e.type)).toEqual(['relief.assessed@1', 'relief.returned@1']);
  });

  it('does nothing when there is nothing to return or close', () => {
    const r = world().do(['return'], ['close'], ['drop'], ['open', []], ['return']).run();
    expect(r.events.filter((e) => e.type.startsWith('relief.')).map((e) => e.type)).toEqual(['relief.assessed@1']);
  });
});

describe('bread from the stock of the town', () => {
  it('goes out oldest first and stays held for the person', () => {
    const s = world().advance(at(1, 0)).do(['bread', TOWN, 'bread:1', 1], ['bread', TOWN, 'bread:0', 1], ['open', [per(2), per(3), per(4)]]);
    const r = s.do(['grant', per(2), 'town_stock'], ['grant', per(3), 'town_stock'], ['grant', per(4), 'town_stock']).run();
    expect(r.returned).toEqual([true, true, false]);
    const holds = [per(2), per(3)].map((p) => r.state.ledger.holds[r.relief.today?.kept[p]?.hold as string]);
    expect(holds).toMatchObject([
      { acc: TOWN, asset: 'bread:0', purpose: 'ration', ref: per(2), left: 1n },
      { acc: TOWN, asset: 'bread:1', purpose: 'ration', ref: per(3), left: 1n },
    ]);
    // 町の在庫は輸入に数えず、お金も動かない
    expect([r.relief.rations.imported, r.has(TOWN, 'NAT'), r.has(PEDDLER, 'NAT')]).toEqual([0, 1_000n, 0n]);
  });

  it('is one piece per person and day, whatever the source', () => {
    const s = world().do(['bread', TOWN, 'bread:0', 5], ['open', [per(2)]], ['grant', per(2), 'town_stock'], ['grant', per(2), 'town_stock']);
    s.do(['grant', per(2), IMPORT, byTown], ['use', per(2)], ['grant', per(2), 'town_stock'], ['grant', per(2), IMPORT, byPerson]);
    s.do(['grant', per(4), IMPORT, byPerson], ['grant', per(4), 'town_stock']);
    expect(s.run().returned).toEqual([true, false, false, true, false, false, true, false]);
  });

  it('does not exist without a town', () => {
    const s = new Days(PEOPLE).advance(0).do(['peddler'], ['open', [per(2)]], ['grant', per(2), 'town_stock'], ['grant', per(2), IMPORT, { seller: acc(5), payer: 'town' }]);
    expect(s.run().returned).toEqual([false, false]);
  });
});

describe('emergency imports', () => {
  it('are bought by the town from the peddler at the highest price', () => {
    const r = world().advance(at(2, 5)).do(['open', [per(2)]], ['grant', per(2), IMPORT, byTown]).run();
    expect([r.has(TOWN, 'NAT'), r.has(PEDDLER, 'NAT'), r.has(TOWN, 'bread:2')]).toEqual([700n, 300n, 1n]);
    expect(r.relief.rations).toEqual({ day: 2, imported: 1, got: { [per(2)]: IMPORT } });
    expect(of(r.events, 'relief.allocated@1')[0]).toMatchObject({ visibility: `self:${per(2)}`, data: { source: IMPORT, relief: true, price: '300' } });
  });

  it('stop at the limit of the day, for relief and sale together', () => {
    const steps: Step[] = [['open', []], ['grant', per(2), IMPORT, byTown], ['grant', per(1), IMPORT, byPerson], ['grant', per(3), IMPORT, byTown]];
    expect(world().do(...steps).run(twoImports).returned).toEqual([true, true, false]);
    expect(world().do(...steps).run().returned).toEqual([true, true, true]);
    // 町の在庫は枠を使わない。次の日は枠が戻る
    const s = world().do(['bread', TOWN, 'bread:0', 1], ...steps, ['grant', per(3), 'town_stock']).advance(at(1, 0));
    s.do(['return'], ['close'], ['open', []], ['grant', per(3), IMPORT, byTown]);
    expect(s.run(twoImports).returned).toEqual([true, true, false, true, true]);
  });

  it('use the money set aside first, then free money', () => {
    const buy = { ...byTown, hold: 'hld_10001' };
    const s = world().do(['reserve', TOWN, 400], ['open', []], ['grant', per(2), IMPORT, buy]);
    const first = s.run();
    expect([first.has(TOWN, 'NAT'), first.state.ledger.holds['hld_10001']?.left]).toEqual([700n, 100n]);
    const second = s.do(['grant', per(3), IMPORT, buy]).run();
    expect([second.has(TOWN, 'NAT'), second.has(PEDDLER, 'NAT')]).toEqual([400n, 600n]);
    expect(second.state.ledger.holds['hld_10001']?.left ?? 0n).toBe(0n);
  });

  it('are refused without the money, held money of others included', () => {
    const left = (free: number) => world().do(['reserve', TOWN, 200], ['reserve', TOWN, 800 - free], ['open', []], ['grant', per(2), IMPORT, { ...byTown, hold: 'hld_10001' }]).run();
    expect(left(100).returned).toEqual([true]);
    expect(left(99).returned).toEqual([false]);
    expect(world().do(['reserve', TOWN, 701], ['open', []], ['grant', per(2), IMPORT, byTown]).run().returned).toEqual([false]);
  });

  it('can be paid by the person, who then has the bread to eat', () => {
    const r = world().do(['open', []], ['grant', per(2), IMPORT, byPerson], ['grant', per(3), IMPORT, byPerson]).run();
    expect(r.returned).toEqual([true, false]);
    expect([r.has(acc(2), 'NAT'), r.has(TOWN, 'NAT'), r.has(PEDDLER, 'NAT'), r.has(acc(2), 'bread:0')]).toEqual([200n, 1_000n, 300n, 1n]);
    expect(r.state.ledger.holds[r.relief.today?.kept[per(2)]?.hold as string]).toMatchObject({ acc: acc(2), asset: 'bread:0', purpose: 'ration' });
    // 自分で買った人は、救済を受けた人に数えない
    expect(r.relief.today?.eligible).toEqual([]);
    expect(of(r.events, 'relief.allocated@1')[0]?.data).toMatchObject({ relief: false, price: '300' });
  });

  it('need a seller, and money that belongs to the payer', () => {
    const doing = (...steps: Step[]) => () => world().do(['reserve', acc(1), 400], ['bread', TOWN, 'bread:0', 400], ['reserve', TOWN, 400, 'bread:0'], ['open', []], ...steps).run();
    expect(doing(['grant', per(2), IMPORT])).toThrow('has a seller');
    expect(doing(['grant', per(2), IMPORT, { ...byTown, hold: 'hld_10001' }])).toThrow('is not money of');
    expect(doing(['grant', per(2), IMPORT, { ...byTown, hold: 'hld_20001' }])).toThrow('is not money of');
    expect(doing(['grant', per(2), IMPORT, { ...byTown, hold: 'hld_10009' }])).toThrow('is not money of');
  });
});

describe('those who get nothing', () => {
  it('are noted with the reasons, until there is bread after all', () => {
    const s = world().do(['open', [per(3)]], ['short', per(3), ['town_stock', 'town_funds']], ['short', per(2), ['town_stock']]);
    const r = s.run();
    expect(r.relief.today).toMatchObject({ eligible: [per(2), per(3)], short: { [per(3)]: ['town_stock', 'town_funds'], [per(2)]: ['town_stock'] } });
    const later = s.do(['bread', TOWN, 'bread:0', 1], ['grant', per(3), 'town_stock']).run();
    expect(later.relief.today).toMatchObject({ eligible: [per(2), per(3)], short: { [per(2)]: ['town_stock'] } });
    expect(Object.keys(later.relief.today?.short ?? {})).toEqual([per(2)]);
  });
});

describe('bread that is kept', () => {
  const kept = () => world().do(['bread', TOWN, 'bread:0', 1], ['open', [per(2)]], ['grant', per(2), 'town_stock'], ['grant', per(1), IMPORT, byPerson]);

  it('is eaten once', () => {
    const r = kept().do(['use', per(2)], ['use', per(2)], ['use', per(3)]).run();
    expect(r.returned.slice(2)).toEqual([true, false, false]);
    expect([r.has(TOWN, 'bread:0'), r.has(EXT.consume, 'bread:0')]).toEqual([0n, 1n]);
    expect(Object.keys(r.relief.today?.kept ?? {})).toEqual([per(1)]);
    expect(Object.keys(r.state.ledger.holds)).toHaveLength(1);
  });

  it('is free again for its owner when nobody ate it', () => {
    const r = kept().do(['return']).run();
    expect(r.state.ledger.holds).toEqual({});
    expect(r.relief.today?.kept).toEqual({});
    expect([r.has(TOWN, 'bread:0'), r.has(acc(1), 'bread:0')]).toEqual([1n, 1n]);
    expect(of(r.events, 'relief.returned@1')[0]?.data).toMatchObject({ day: 0, persons: [per(1), per(2)] });
    // 返した後でも、その日はもう受け取れない
    expect(kept().do(['return'], ['grant', per(2), 'town_stock']).run().returned.at(-1)).toBe(false);
  });
});

describe('what people gave away', () => {
  it('is added up per person and day', () => {
    const s = world().do(['transfer', per(2), 300], ['transfer', per(2), 50], ['transfer', per(3), 7], ['transfer', per(4), 0]).advance(at(1, 3)).do(['transfer', per(2), 1]);
    const r = s.run();
    expect(r.relief.transfers).toEqual({ [per(2)]: { 0: 350n, 1: 1n }, [per(3)]: { 0: 7n } });
    expect(of(r.events, 'relief.transfer_recorded@1').map((e) => [e.visibility, e.data['value']])).toEqual([
      [`self:${per(2)}`, '300'],
      [`self:${per(2)}`, '50'],
      [`self:${per(3)}`, '7'],
      [`self:${per(2)}`, '1'],
    ]);
    expect(() => world().do(['transfer', per(2), -1]).run()).toThrow('gave away -1');
  });

  it('is forgotten after 90 days', () => {
    const s = world().do(['transfer', per(2), 5], ['transfer', per(3), 6]).advance(at(1, 0)).do(['transfer', per(2), 7]).advance(at(90, 0)).do(['drop']);
    expect(s.run().relief.transfers).toEqual({ [per(2)]: { 0: 5n, 1: 7n }, [per(3)]: { 0: 6n } });
    const r = s.advance(at(91, 0)).do(['drop'], ['drop']).run();
    expect(r.relief.transfers).toEqual({ [per(2)]: { 1: 7n } });
    expect(of(r.events, 'relief.transfers_dropped@1').map((e) => e.data['before'])).toEqual([1]);
  });
});

describe('three days of relief', () => {
  const day = (n: number): Step[] => [['return'], ['close'], ['drop'], ['bread', TOWN, `bread:${n}`, 1], ['open', [per(2), per(3), per(4)]]];
  const give: Step[] = [['grant', per(2), 'town_stock'], ['grant', per(3), 'town_stock'], ['grant', per(3), IMPORT, byTown], ['short', per(4), ['town_funds']]];
  const steps = [
    { at: 0, steps: [['town'], ['peddler'], ['pay', acc(1), TOWN, 2_000], ...day(0), ...give, ['transfer', per(3), 40]] },
    { at: at(0, 12, 5), steps: [['use', per(3)], ['grant', per(1), IMPORT, byPerson]] },
    { at: at(1, 0), steps: [...day(1), ...give, ['use', per(2)]] },
    { at: at(2, 0), steps: [...day(2), ...give] },
  ].map((c) => ({ at: c.at, person: 1, type: 'test.do', payload: { steps: c.steps } }));

  it('go on after a stop at every transaction', () => {
    const s = new Days(PEOPLE).advance(0);
    for (const c of steps) (c.at > 0 ? s.advance(c.at) : s).command(1, c.type, c.payload);
    s.advance(at(2, 13));
    const done = run(s.inputs, opt);
    expect(of(done.events, 'relief.allocated@1')).toHaveLength(7);
    expect(crashEverywhere(s.inputs, opt)).toBe(done.txs.length);
    replayOnly(done, opt);
  });

  it('do not depend on the steps of the clock', () => {
    advanceShapes(PEOPLE, at(2, 13), steps, [7, 600, 100_000], opt);
  });
});

/** 初めて使う時に 1 回だけ流す。読み込みの時に流すと、エンジンが壊れた時に試験の数まで減る。 */
const once = <T>(make: () => T): (() => T) => {
  let made: T | undefined;
  return () => (made ??= make());
};

describe('invariants', () => {
  const start = (): Days => world().do(['bread', TOWN, 'bread:0', 1], ['open', [per(2), per(3)]], ['grant', per(2), 'town_stock'], ['grant', per(1), IMPORT, byPerson], ['short', per(3), ['town_stock']], ['transfer', per(2), 5]);
  const open = once(() => start().run().state);
  const closed = once(() => start().advance(at(1, 0)).do(['return'], ['close']).run().state);
  const broken = (from: () => ShardState, damage: (state: any, relief: any) => void): string => {
    const state = decodeState(encodeState(from())) as any;
    expect(relief.invariants(state)).toEqual([]);
    damage(state, state.relief);
    return relief.invariants(state).join('\n');
  };
  const hold = (s: any) => s.ledger.holds[s.relief.today.kept[per(2)].hold];

  it('notice rations that do not add up', () => {
    expect(broken(open, (_, r) => (r.rations.imported = 0))).toContain('0 imported, but 1 people');
    expect(broken(open, (_, r) => (r.rations.day = 1))).toContain('rations of day 1 on day 0');
    expect(broken(closed, (_, r) => (r.rations.got[per(2)] = 'town_stock'))).toContain('without an open day');
    expect(broken(open, (_, r) => delete r.rations.got[per(2)])).toContain('did not get it');
  });

  it('notice bread that is not kept as it says', () => {
    expect(broken(open, (s) => (hold(s).purpose = 'order'))).toContain('is not bread for');
    expect(broken(open, (s) => (hold(s).ref = per(4)))).toContain('is not bread for');
    expect(broken(open, (s) => (hold(s).asset = 'wheat'))).toContain('is not bread for');
    expect(broken(open, (s) => (hold(s).acc = acc(4)))).toContain(`belongs to ${per(4)}`);
    expect(broken(open, (_, r) => delete r.today.kept[per(2)])).toContain('is bread for nobody');
    expect(broken(closed, (_, r) => (r.yesterday.kept[per(2)] = { source: 'town_stock', hold: 'hld_10001' }))).toContain('is still kept');
  });

  it('notice bad lists of people', () => {
    expect(broken(open, (_, r) => r.today.eligible.reverse())).toContain('bad list eligible');
    expect(broken(open, (_, r) => r.today.eligible.push(per(3)))).toContain('bad list eligible');
    expect(broken(closed, (_, r) => r.yesterday.eligible.push(per(9)))).toContain('bad list eligible');
    expect(broken(closed, (_, r) => r.yesterday.unfilled.push(per(9)))).toContain('bad list unfilled');
    expect(broken(open, (_, r) => r.today.sold.push(per(4), per(3)))).toContain('bad list sold');
    expect(broken(open, (_, r) => r.today.unfilled.push(per(2)))).toContain('counts twice');
    expect(broken(open, (_, r) => (r.today.sold.push(per(4)), r.today.unfilled.push(per(4))))).toContain('or sold bread');
    expect(broken(closed, (_, r) => r.recent.push(9))).toContain('bad count of the last days');
    expect(broken(closed, (_, r) => r.recent.unshift(...Array(7).fill(0)))).toContain('bad count of the last days');
    expect(broken(closed, (_, r) => (r.yesterday.short[per(4)] = ['town_stock']))).toContain('without need or reason');
    expect(broken(open, (_, r) => (r.today.short[per(3)] = []))).toContain('without need or reason');
    expect(broken(open, (_, r) => (r.today.short[per(2)] = ['town_stock']))).toContain('went short with bread');
  });

  it('notice bad transfers', () => {
    expect(broken(open, (_, r) => (r.transfers[per(9)] = { 0: 1n }))).toContain('transfers of');
    expect(broken(open, (_, r) => (r.transfers[per(2)] = {}))).toContain('on 0 days');
    expect(broken(open, (_, r) => (r.transfers[per(2)] = { 1: 1n }))).toContain('a bad transfer');
    expect(broken(open, (_, r) => (r.transfers[per(2)] = { 0: 0n }))).toContain('a bad transfer');
    const days = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i, 1n]));
    const late = (n: number) => broken(open, (s, r) => ((s.progress.now = at(200, 0)), (r.transfers[per(2)] = days(n))));
    // 状態は規則を見られないので、上限の日数を規則と突き合わせておく
    expect(late(economy.relief.addback_days + 1)).toBe('');
    expect(late(economy.relief.addback_days + 2)).toContain('on 92 days');
  });
});
