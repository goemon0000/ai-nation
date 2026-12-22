import type { EventEnvelope } from '@ai-nation/core';
import { EXT, ledgerView, NAT, qtyToAmt } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { labor as laborFlow } from '../src/flows/labor.ts';
import { settleShift, shiftOf } from '../src/flows/shared/labor.ts';
import { brokenInvariants, engineParts } from '../src/index.ts';
import { accept, defineCommand, type Ctx, type Flow, type ReadCtx, type StateModule } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import { people } from '../src/state/people.ts';
import {
  addFacility, advanceConstruction, bakingWheat, finishRun, production, roomOf, slotsWanted, spoil, startConstruction, startRun,
} from '../src/state/production.ts';
import { acc, at, crashEverywhere, options, per, replayOnly, run, Script, type Run } from './harness.ts';

const amt = (qty: number): string => `${qtyToAmt(qty)}`;
/** 試験用の町。設備の可視範囲を見るだけに使う。 */
const TOWN = 'gov_10001';
const gov = {
  slice: 'gov',
  appliers: { 'test.gov@1': (own: any, e: EventEnvelope) => (own.town = structuredClone(e.data).town) },
  derive: () => null,
  invariants: () => [],
} as unknown as StateModule;

const acts: Record<string, (ctx: Ctx, p: any) => void> = {
  goods: (ctx, { to = 1, goods }) =>
    ctx.emit({
      type: 'test.noted@1',
      visibility: 'admin',
      data: {},
      ledger: Object.entries(goods as Record<string, number>).map(([asset, n]) => ({
        op: 'post', asset, legs: [[EXT.produce, `-${amt(n)}`], [acc(to), amt(n)]],
      })),
    }),
  town: (ctx) => {
    const a = ctx.peek('acc');
    ctx.emit({
      type: 'test.gov@1', visibility: 'admin', data: { town: { id: TOWN, name: 'T', acc: a } },
      alloc: [ctx.peek('gov'), a], ledger: [{ op: 'open', acc: a, owner: TOWN, kind: 'entity' }],
    });
    addFacility(ctx, TOWN, 'granary');
  },
  facility: (ctx, { kind }) => void addFacility(ctx, per(1), kind),
  start: (ctx, { shift, facility = 'bld_10001', qty }) => startRun(ctx, shiftOf(ctx, shift), facility, qty, null),
  end: (ctx, { shift, worked, made }) => {
    const s = shiftOf(ctx, shift);
    settleShift(ctx, s, worked, { cancel: [s.no] }, () => finishRun(ctx, shift, made));
  },
  build: (ctx, { at: minute }) => void startConstruction(ctx, per(1), 'granary', minute),
  work: (ctx, { slots }) => advanceConstruction(ctx, 'bld_10001', slots),
  spoil: (ctx, { reason, lots }) => spoil(ctx, per(1), reason, lots),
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
/** 第 2 波の代わり: 建設の勤務は、終わる時に全部の枠を済ませる。 */
const building: Flow = {
  ...laborFlow,
  occurrences: {
    ...laborFlow.occurrences,
    'shift.end': (ctx, occ) => {
      const { work } = ctx.state.labor.contracts[(occ.ref as string).split(':')[0] as string] as { work: string };
      laborFlow.occurrences['shift.end']?.(ctx, occ);
      if (work === 'construct') advanceConstruction(ctx, 'bld_10001', 1600);
    },
  },
};
const parts = engineParts();
const world = options({
  registry: buildRegistry({
    ...parts,
    modules: [
      { ...people, appliers: { ...people.appliers, 'test.noted@1': () => {} } },
      ...parts.modules.filter((m) => m !== people && m.slice !== 'gov'),
      gov,
    ],
    flows: [...parts.flows.filter((f) => f !== laborFlow), building, tester],
    ownerless: parts.ownerless.filter((s) => s !== 'gov'),
  }),
});

const SHIFT = 'ctr_10001:0';
const go = (s: Script): Run => run(s.inputs, world);
const own = (r: Run) => r.rt.state.production;
const stock = (r: Run, asset: string): bigint => r.rt.state.ledger.balances[acc(1)]?.[asset] ?? 0n;
const holds = (r: Run) => Object.values(r.rt.state.ledger.holds).filter((h) => h.asset !== NAT).map((h) => [h.asset, h.left]);
const of = (r: Run, type: string): any[] => r.events.filter((e) => e.type === `${type}@1`).map((e) => e.data);
const view = (r: Run) => ({ state: r.rt.state, ledger: ledgerView(r.rt.state.ledger, r.rt.derived.ledger) }) as ReadCtx;

/** 1 の設備で 2 が働いている所。 */
const working = (kind: string, goods: object, more: object = {}, now = at(0, 9)): Script =>
  new Script([{}, {}]).advance(0).command(1, 'test.goods', { goods }).command(1, 'test.facility', { kind })
    .command(1, 'job.offer', { work: 'bake', hourly_wage: '10', start_day: 0, start_minute: 540, slots: 16, days: 1, openings: 1, ...more })
    .command(2, 'job.apply', { applications: [{ job_id: 'job_10001' }] }).advance(now);

describe('設備', () => {
  it('1 日の上限は rules の値。中を見られる人だけに知らせる', () => {
    const s = new Script([{}]).advance(0).command(1, 'test.town');
    for (const kind of ['oven', 'quarry', 'granary']) s.command(1, 'test.facility', { kind });
    const r = go(s);
    expect(Object.values(own(r).facilities).map((f) => [f.owner, f.kind, f.cap_per_day])).toEqual([
      [TOWN, 'granary', 0], [per(1), 'oven', 100], [per(1), 'quarry', 40], [per(1), 'granary', 0],
    ]);
    expect(r.events.filter((e) => e.type === 'facility.added@1').map((e) => e.visibility)).toEqual([
      `gov:${TOWN}`, ...Array(3).fill(`self:${per(1)}`),
    ]);
  });
});

describe('パンを焼く', () => {
  const start = () => working('oven', { 'wheat:bake': 10, wheat: 40 }).command(2, 'test.start', { shift: SHIFT, qty: 30 });

  it('焼く用の小麦から先に予約し、上限に数える', () => {
    const r = go(start());
    expect(holds(r)).toEqual([['wheat:bake', qtyToAmt(10)], ['wheat', qtyToAmt(20)]]);
    expect(own(r).runs[SHIFT]).toMatchObject({ owner: per(1), recipe: 'bake_bread', qty: 30, day: 0 });
    const oven = own(r).facilities.bld_10001 as Parameters<typeof roomOf>[0];
    expect([roomOf(oven, 0), roomOf(oven, 1)]).toEqual([70, 100]);
    expect(bakingWheat(view(r), per(1))).toBe(qtyToAmt(20)); // 予約した分は数えない
  });

  it('終わるとパンになり、小麦が減る', () => {
    const r = go(start().command(2, 'test.end', { shift: SHIFT, worked: 16, made: 30 }));
    expect([stock(r, 'bread:0'), stock(r, 'wheat:bake'), stock(r, 'wheat')]).toEqual([qtyToAmt(30), 0n, qtyToAmt(20)]);
    expect([holds(r), own(r).runs]).toEqual([[], {}]);
    // 産出は勤務の終わりと賃金の間
    const types = r.txs.at(-1)?.events.map((e) => e.type.replace('@1', ''));
    expect(types?.filter((t) => /^(shift|run|wage|contract)/.test(t))).toEqual(['shift.ended', 'run.finished', 'wage.paid', 'contract.ended']);
  });

  it('できなかった分の小麦と、その日の上限が戻る', () => {
    const r = go(start().command(2, 'test.end', { shift: SHIFT, worked: 8, made: 12 }));
    expect([stock(r, 'bread:0'), stock(r, 'wheat:bake'), stock(r, 'wheat')]).toEqual([qtyToAmt(12), 0n, qtyToAmt(38)]);
    expect(own(r).facilities.bld_10001).toMatchObject({ today: 0, today_qty: 12 });
    expect(holds(r)).toEqual([]);
    const none = go(start().command(2, 'test.end', { shift: SHIFT, worked: 0, made: 0 }));
    expect([stock(none, 'wheat:bake'), stock(none, 'wheat'), own(none).facilities.bld_10001?.today_qty]).toEqual([qtyToAmt(10), qtyToAmt(40), 0]);
  });

  it('夜をまたぐと、始まった日の上限に数え、終わった日のパンになる', () => {
    const s = working('oven', { wheat: 100 }, { start_minute: 1320 }, at(0, 22)).command(2, 'test.start', { shift: SHIFT, qty: 60 });
    const r = go(s.advance(at(1, 1)).command(2, 'test.end', { shift: SHIFT, worked: 12, made: 45 }));
    expect([stock(r, 'bread:0'), stock(r, 'bread:1')]).toEqual([0n, qtyToAmt(45)]);
    expect(own(r).facilities.bld_10001).toMatchObject({ today: 0, today_qty: 45 });
  });

  it('翌日に別の勤務が始まった後で前日の分が終わっても、翌日の数は変わらない', () => {
    const s = new Script([{}, {}, {}]).advance(0).command(1, 'test.goods', { goods: { wheat: 200 } }).command(1, 'test.facility', { kind: 'oven' });
    const offer = { work: 'bake', hourly_wage: '10', slots: 16, days: 1, openings: 1 };
    s.command(1, 'job.offer', { ...offer, start_day: 0, start_minute: 1320 }).command(2, 'job.apply', { applications: [{ wish: {} }] });
    s.advance(at(0, 1)).command(1, 'job.offer', { ...offer, start_day: 1, start_minute: 60 }).command(3, 'job.apply', { applications: [{ wish: {} }] });
    s.advance(at(0, 22)).command(2, 'test.start', { shift: SHIFT, qty: 90 }).advance(at(1, 1)).command(3, 'test.start', { shift: 'ctr_20001:1', qty: 80 });
    expect(own(go(s)).facilities.bld_10001).toMatchObject({ today: 1, today_qty: 80 });
    s.command(2, 'test.end', { shift: SHIFT, worked: 12, made: 50 });
    expect(own(go(s)).facilities.bld_10001).toMatchObject({ today: 1, today_qty: 80 });
  });

  it('上限・小麦・設備の種類・できた数が合わない呼び方は例外で止まる', () => {
    const bad = (goods: object, kind: string, payload: object) => () => go(working(kind, goods).command(2, 'test.start', { shift: SHIFT, ...payload }));
    expect(bad({ wheat: 200 }, 'oven', { qty: 101 })).toThrow('cannot make 101');
    expect(bad({ wheat: 200 }, 'oven', { qty: 100 })).not.toThrow();
    // 上限は 1 日の合計: 30 を始めた後は 70 まで
    expect(() => go(start().command(2, 'test.start', { shift: SHIFT, qty: 71 }))).toThrow('cannot make 71');
    expect(bad({ wheat: 200 }, 'oven', { qty: 0 })).toThrow('cannot make 0');
    expect(bad({ 'wheat:bake': 10, wheat: 19 }, 'oven', { qty: 30 })).toThrow('not enough wheat');
    expect(bad({ wheat: 200 }, 'granary', { qty: 1 })).toThrow('nothing is made');
    expect(() => go(start().command(2, 'test.end', { shift: SHIFT, worked: 16, made: 31 }))).toThrow('cannot make 31');
  });
});

describe('石を切る', () => {
  it('材料は要らず、資材ができる', () => {
    const s = working('quarry', { wheat: 5 }).command(2, 'test.start', { shift: SHIFT, qty: 4 });
    expect(holds(go(s))).toEqual([]);
    const r = go(s.command(2, 'test.end', { shift: SHIFT, worked: 16, made: 4 }));
    expect([stock(r, 'material'), stock(r, 'wheat')]).toEqual([qtyToAmt(4), qtyToAmt(5)]);
  });
});

describe('建設', () => {
  const begun = (people = [{}]) => new Script(people).advance(0).command(1, 'test.goods', { goods: { material: 250 } }).command(1, 'test.build', { at: at(0, 8) });

  it('資材を予約し、始まってから枠を受け、全部そろうと建つ', () => {
    const s = begun();
    const waiting = go(s);
    expect(holds(waiting)).toEqual([['material', qtyToAmt(200)]]);
    const c = own(waiting).constructions.bld_10001 as Parameters<typeof slotsWanted>[0];
    expect([c.slots_needed, slotsWanted(c)]).toEqual([1600, 0]); // まだ始まっていない
    expect(() => go(begun().command(1, 'test.work', { slots: 1 }))).toThrow('does not take 1 slots');

    s.advance(at(0, 8));
    const open = own(go(s)).constructions.bld_10001 as typeof c;
    expect([open.no, slotsWanted(open)]).toEqual([null, 1600]);
    s.command(1, 'test.work', { slots: 1590 });
    expect(slotsWanted(own(go(s)).constructions.bld_10001 as typeof c)).toBe(10);
    expect(() => go(s)).not.toThrow();
    s.command(1, 'test.work', { slots: 11 });
    expect(() => go(s)).toThrow('does not take 11 slots');
    s.inputs.pop();

    const built = go(s.command(1, 'test.work', { slots: 10 }));
    expect(slotsWanted(own(built).constructions.bld_10001 as typeof c)).toBe(0);
    const r = go(s.advance(at(0, 9)));
    expect(own(r)).toMatchObject({ constructions: {}, facilities: { bld_10001: { owner: per(1), kind: 'granary', cap_per_day: 0 } } });
    expect([stock(r, 'material'), holds(r)]).toEqual([qtyToAmt(50), []]);
    expect(r.txs.filter((t) => t.kind.startsWith('construct')).map((t) => t.game_time)).toEqual([at(0, 8), at(0, 8) + 1]); // コマンドは同じ分の予定より後なので次の分
  });

  it('勤務の終わりで枠がそろえば、同じ分に建つ', () => {
    const s = begun([{}, {}]).command(1, 'job.offer', { work: 'construct', hourly_wage: '10', start_day: 0, start_minute: 540, slots: 4, days: 1, openings: 1 });
    const r = go(s.command(2, 'job.apply', { applications: [{ wish: {} }] }).advance(at(0, 11)));
    expect(r.txs.filter((t) => ['shift.end', 'construct.end'].includes(t.kind)).map((t) => [t.kind, t.game_time])).toEqual([
      ['shift.end', at(0, 10)], ['construct.end', at(0, 10)],
    ]);
  });
});

describe('失われる物', () => {
  it('空いている分も予約した分も減り、予約は残りだけになる', () => {
    const s = working('oven', { wheat: 40, 'wheat:bake': 3 }).command(2, 'test.start', { shift: SHIFT, qty: 20 });
    const hold = Object.entries(go(s).rt.state.ledger.holds).find(([, h]) => h.asset === 'wheat')?.[0];
    s.command(1, 'test.spoil', { reason: 'overflow', lots: [{ asset: 'wheat', free: amt(5), held: [{ hold, amt: amt(7) }] }] });
    s.command(1, 'test.spoil', { reason: 'old', lots: [{ asset: 'wheat', free: '0', held: [{ hold, amt: amt(1) }] }] });
    const r = go(s);
    expect(stock(r, 'wheat')).toBe(qtyToAmt(27));
    expect(holds(r)).toEqual([['wheat:bake', qtyToAmt(3)], ['wheat', qtyToAmt(9)]]);
    expect(r.rt.state.ledger.balances[EXT.spoil]?.wheat).toBe(qtyToAmt(13));
    expect(of(r, 'goods.spoiled').map((d) => d.reason)).toEqual(['overflow', 'old']);
  });
});

describe('止めても同じ・記録だけで同じ', () => {
  it('生産と建設', () => {
    const s = working('oven', { 'wheat:bake': 10, wheat: 40, material: 200 }).command(2, 'test.start', { shift: SHIFT, qty: 30 });
    s.command(2, 'test.end', { shift: SHIFT, worked: 8, made: 12 });
    s.advance(at(0, 20));
    expect(crashEverywhere(s.inputs, world)).toBeGreaterThan(0);
    replayOnly(go(s), world);
    const b = new Script([{}]).advance(0).command(1, 'test.goods', { goods: { material: 250 } }).command(1, 'test.build', { at: at(0, 8) });
    b.advance(at(0, 8)).command(1, 'test.work', { slots: 1600 }).advance(at(1, 0));
    expect(of(go(b), 'construction.finished')).toHaveLength(1);
    expect(crashEverywhere(b.inputs, world)).toBeGreaterThan(0);
    replayOnly(go(b), world);
  });
});

describe('不変条件', () => {
  const broken = (damage: (state: any) => void): string => {
    const s = working('oven', { wheat: 40, material: 200 }).command(2, 'test.start', { shift: SHIFT, qty: 30 }).command(1, 'test.build', { at: at(0, 12) });
    const { rt } = go(s);
    expect(brokenInvariants(rt)).toEqual([]);
    damage(rt.state);
    return brokenInvariants(rt).join('\n');
  };
  it('壊れを見つける', () => {
    const p = (f: (own: any) => void) => broken((s) => f(s.production));
    expect(broken((s) => (s.labor.shifts[SHIFT].status = 'planned'))).toContain('nobody works on');
    expect(p((o) => (o.runs[SHIFT].day = 1))).toContain('nobody works on');
    expect(p((o) => (o.facilities.bld_10001.owner = per(2)))).toContain('does not have');
    expect(p((o) => (o.runs[SHIFT].input_holds = ['hld_90001']))).toContain('does not hold the inputs');
    expect(broken((s) => (s.ledger.holds[s.production.runs[SHIFT].input_holds[0]].ref = 'x'))).toContain('does not hold the inputs');
    expect(broken((s) => (s.ledger.holds[s.production.constructions.bld_20001.hold].ref = 'x'))).toContain('does not hold the material');
    expect(p((o) => (o.facilities.bld_10001.today_qty = 29))).toContain('makes 29');
    expect(p((o) => (o.facilities.bld_10001.today_qty = 101))).toContain('makes 101');
    expect(p((o) => (o.constructions.bld_20001.hold = 'hld_90001'))).toContain('does not hold the material');
    expect(p((o) => (o.constructions.bld_20001.slots_done = 1601))).toContain('1601 of 1600');
    expect(p((o) => Object.assign(o.constructions.bld_20001, { slots_done: 1600, no: null }))).toContain('does not end');
    expect(p((o) => (o.constructions.bld_20001.slots_done = 1600))).toContain('is not planned');
    expect(p((o) => (o.constructions.bld_20001.no = 1))).toContain('is not planned');
    expect(p((o) => (o.facilities.bld_20001 = o.facilities.bld_10001))).toContain('built already');
  });
});
