// 入力の列・再開・再生・時計（time.md §10 の 1・2・3・11・13）。
import { canonicalJson, Prng, stateHash, type CommandEnvelope } from '@ai-nation/core';
import { EXT } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { brokenInvariants, createRuntime, engineParts, processNext, restoreRuntime, type EngineInput } from '../src/index.ts';
import { frozenCopy } from '../src/kernel/data.ts';
import { accept, defineCommand, type Ctx, type Flow, type NewEvent } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import { people } from '../src/state/people.ts';
import { plans } from '../src/state/plans.ts';
import { acc, advanceShapes, at, bnd, crashEverywhere, genesisBody, options, per, replayOnly, run, Script } from './harness.ts';

const TOWN = [
  { meal_minute: 0, goods: { bread: 2 } },
  { meal_minute: 1439, goods: { bread: 3 } },
  { goods: { bread: 5, wheat: 10 } },
  { goods: {} },
];
/** 食事・時刻の変更・拒否・停止を含む 3 日。 */
const mixed = (): Script =>
  new Script(TOWN)
    .command(3, 'person.eat') // 最初の advance の前
    .advance(0)
    .advance(at(0, 12, 30))
    .command(1, 'person.set_meal_time', { meal_minute: 700 })
    .command(3, 'person.eat')
    .command(4, 'person.eat')
    .clock('paused')
    .clock('resumed', 5_000_000)
    .advance(at(1, 7))
    .command(2, 'person.eat')
    .command(4, 'person.nothing')
    .command(4, 'person.eat', { much: 1 })
    .advance(at(1, 7))
    .advance(at(3, 1));

describe('determinism', () => {
  it('gives the same events and state for the same inputs (§10-1)', () => {
    const [a, b] = [run(mixed().inputs), run(mixed().inputs)];
    expect(a.txs).toEqual(b.txs);
    expect(stateHash(a.rt.state)).toBe(stateHash(b.rt.state));
    expect(a.events.map((e) => e.seq)).toEqual(a.events.map((_, i) => i + 1));
    expect(a.txs.map((t) => t.tx_no)).toEqual(a.txs.map((_, i) => i + 1));
  });

  it('does not depend on the steps of the clock (§10-2)', () => {
    const commands = [
      { at: 0, person: 1, type: 'person.eat' },
      { at: at(0, 12, 30), person: 3, type: 'person.eat' },
      { at: at(1, 5), person: 2, type: 'person.set_meal_time', payload: { meal_minute: 5 } },
      { at: at(1, 5), person: 4, type: 'person.eat' },
    ];
    advanceShapes(TOWN, at(3, 0), commands, [1, 7, 60, 100_000], options({ checks: 'daily' }));
  });

  it('goes on after a stop at every transaction (§10-3)', () => {
    const { inputs } = mixed();
    expect(crashEverywhere(inputs)).toBe(run(inputs).txs.length);
    replayOnly(run(inputs));
  });
});

describe('order of the inputs (§10-13)', () => {
  const started = () => run(new Script([{ goods: { bread: 1 } }]).advance(10).inputs).rt;
  const envelope: CommandEnvelope = { schema_version: '1', action_id: 'a1', type: 'person.eat', payload: {} };
  const eat = (input_no: number, game_time: number): EngineInput => ({ input_no, game_time, kind: 'command', binding_id: bnd(1), person_id: per(1), envelope });

  it('puts a command before the first advance at minute 0', () => {
    const r = run(new Script([{ goods: { bread: 1 } }]).command(1, 'person.eat').inputs);
    expect(r.results[0]?.status).toBe('committed');
    expect(r.events.at(-1)?.game_time).toBe(0);
  });

  it('records an advance to the same minute without moving', () => {
    const r = run(new Script([{}]).advance(10).advance(10, 7_000).inputs);
    const last = r.txs.at(-1);
    expect(last).toMatchObject({ kind: 'advance', events: [], game_time: 10 });
    expect(last?.progress.uptime_ms).toBe(7_000);
    expect(r.events.filter((e) => e.type === 'clock.advanced@1')).toHaveLength(1);
  });

  it('stops at an advance that goes back, a gap in the numbers and a wrong minute', () => {
    const adv = (input_no: number, to: number): EngineInput => ({ input_no, game_time: to, kind: 'advance', advance_no: 9, body: { to, real_time: 2_000_000 } });
    expect(() => processNext(started(), adv(3, 9))).toThrow('cannot go back');
    expect(() => processNext(started(), adv(4, 11))).toThrow('3 comes next');
    expect(() => processNext(started(), adv(2, 11))).toThrow('3 comes next');
    expect(() => processNext(started(), eat(3, 9))).toThrow('but it is 10');
    const rt = started();
    expect(() => processNext(rt, eat(4, 10))).toThrow();
    expect(() => processNext(rt, eat(3, 10)), 'broken').toThrow('restore it');
  });

  it('takes nothing between the parts of an advance', () => {
    const rt = started();
    const adv: EngineInput = { input_no: 3, game_time: 60, kind: 'advance', advance_no: 2, body: { to: 60, real_time: 2_000_000 } };
    expect(processNext(rt, adv).more).toBe(true);
    expect(() => processNext(rt, eat(4, 10))).toThrow('3 comes next');
  });

  it('wants one genesis, first, with its rules', () => {
    const g = (over: object, input_no = 1): EngineInput => ({ input_no, game_time: 0, kind: 'genesis', body: { ...genesisBody([{}]), ...over } });
    expect(() => processNext(createRuntime(options()), eat(1, 0))).toThrow('no world yet');
    expect(() => processNext(started(), g({}, 3))).toThrow('exists already');
    expect(() => processNext(createRuntime(options()), g({ rules_version: 'other@1.0.0' }))).toThrow('has the rules');
    expect(() => processNext(createRuntime(options()), g({ surprise: 1 }))).toThrow('bad genesis');
    expect(() => run(new Script([{ goods: { gold: 1 } }]).inputs)).toThrow('unknown goods');
  });

  it('refuses a history with a hole and a snapshot of other rules', () => {
    const { rt, txs } = run(new Script([{}]).advance(10).inputs);
    expect(() => restoreRuntime(options(), null, txs.slice(1))).toThrow('does not follow');
    expect(() => restoreRuntime(options({ rulesVersion: 'other@1.0.0' }), rt.state, [])).toThrow('has the rules');
  });
});

describe('clock', () => {
  it('counts uptime without pauses and outages', () => {
    const s = new Script([{}]).advance(1).advance(2, 15_000).advance(3, 60_000).advance(4, 60_001);
    s.clock('paused', 1_000).clock('paused', 1_000).clock('resumed', 2_000).advance(5, 3_000);
    const r = run(s.inputs);
    expect(r.rt.state.progress.uptime_ms).toBe(15_000 + 60_000 + 1_000 + 3_000);
    expect(r.events.filter((e) => /paused|resumed/.test(e.type)).map((e) => e.type)).toEqual(['clock.paused@1', 'clock.resumed@1']);
  });

  it('never lets the wall clock go back', () => {
    const r = run(new Script([{}]).advance(1).advance(2, -500_000).advance(3, 500_000).inputs);
    // 戻った分は無かった事になり、元の時刻に追いつくまで 0
    expect(r.rt.state.progress).toMatchObject({ uptime_ms: 0, real_time: 1_015_000 });
  });
});

/** 現実時間の期限と、わざと壊す命令だけを持つ試験用の部品。 */
const Any = Type.Record(Type.String(), Type.Unknown());
const note = (more: Partial<NewEvent> = {}): NewEvent => ({ type: 'test.noted@1', visibility: 'admin', data: {}, ...more });
const act = (run: (ctx: Ctx, payload: any) => void) =>
  defineCommand(Any, { budget: 'action', check: () => accept(null), run: (ctx, _, cmd) => run(ctx, cmd.payload) });
let handler: (ctx: Ctx, no: number) => void;
const plain = (ctx: Ctx, no: number): void => void ctx.emit(note({ sched: { done: no } }));
const tester: Flow = {
  name: 'tester',
  occurrences: { 'task.deadline': (ctx, occ) => handler(ctx, occ.key.no) },
  commands: {
    'test.wait': act((ctx, p) => ctx.emit(note({ sched: { wait: [{ due_ms: p.due_ms, kind: 'task.deadline', ref: 'x' }] } }))),
    'test.plan': act((ctx, p) => ctx.emit(note({ sched: { add: [{ at: p.at, kind: p.kind ?? 'task.deadline', ref: 'x' }] } }))),
    'test.emit': act((ctx, p) => ctx.emit(note(p))),
    'test.draw': act((ctx, p) => ctx.emit(note({ data: { drawn: ctx.rng(p.purpose, ...p.keys).nextU32() } }))),
    'test.peek': defineCommand(Any, {
      budget: 'action',
      check: (ctx) => accept((ctx as Ctx).emit(note())),
      run: () => {},
    }),
  },
};
const testOptions = () => {
  handler = plain;
  const parts = engineParts();
  // task.deadline を、本物の担当から試験の担当へ移す
  const others = parts.modules.filter((m) => m !== people).map((m) => (m === plans ? { ...plans, refs: {} } : m));
  const flows = parts.flows.map((f) => ({ ...f, occurrences: Object.fromEntries(Object.entries(f.occurrences).filter(([kind]) => kind !== 'task.deadline')) }));
  return options({
    registry: buildRegistry({
      ...parts,
      modules: [{ ...people, appliers: { ...people.appliers, 'test.noted@1': () => {} }, refs: { ...people.refs, 'task.deadline': () => true } }, ...others],
      flows: [...flows, tester],
    }),
  });
};
const deadlines = (s: Script) =>
  run(s.inputs, testOptions()).txs.filter((t) => t.kind === 'task.deadline').map((t) => [t.input_no, t.game_time]);

describe('deadlines in uptime (§10-11)', () => {
  const waiting = (due_ms = 30_000) => new Script([{}]).advance(1).command(1, 'test.wait', { due_ms });

  it('come with the first advance that reaches them, at its minute', () => {
    expect(deadlines(waiting().advance(2).advance(3).advance(4))).toEqual([[5, 3]]);
    expect(deadlines(waiting().advance(2).advance(3, 14_999).advance(4))).toEqual([[6, 4]]);
    expect(deadlines(waiting().advance(500, 30_000))).toEqual([[4, 500]]);
  });

  it('come a minute later when the clock does not move', () => {
    expect(deadlines(waiting().advance(1, 30_000).advance(2))).toEqual([[5, 2]]);
  });

  it('wait longer by a pause and an outage', () => {
    expect(deadlines(waiting().advance(2, 60_000))).toEqual([[4, 2]]);
    expect(deadlines(waiting().advance(2, 60_001).advance(3).advance(4))).toEqual([[6, 4]]);
    expect(deadlines(waiting().advance(2).clock('paused').clock('resumed', 40_000).advance(3).advance(4))).toEqual([[7, 3]]);
  });

  it('come before the commands that follow the advance, after those before it', () => {
    const r = run(waiting().command(1, 'test.emit').advance(2, 30_000).command(1, 'test.emit').inputs, testOptions());
    const kinds = r.txs.filter((t) => t.kind === 'command' || t.kind === 'task.deadline').map((t) => t.kind);
    expect(kinds).toEqual(['command', 'command', 'task.deadline', 'command']);
  });

  it('survive a stop anywhere', () => {
    const s = waiting().command(1, 'test.wait', { due_ms: 20_000 }).advance(1).advance(1).advance(2).advance(90);
    expect(deadlines(s)).toHaveLength(2);
    crashEverywhere(s.inputs, testOptions());
  });
});

describe('mistakes of a flow', () => {
  const doing = (type: string, payload: unknown = {}) => () => run(new Script([{}]).advance(100).command(1, type, payload).inputs, testOptions());

  it('cannot plan the past or what nobody handles', () => {
    expect(doing('test.plan', { at: 101 })).not.toThrow();
    expect(doing('test.plan', { at: 100 })).toThrow('in the past');
    expect(doing('test.plan', { at: 200, kind: 'travel.start' })).toThrow('nobody handles it yet');
    expect(doing('test.plan', { at: 200, kind: 'day.close' })).toThrow('not a planned kind');
    expect(doing('test.wait', { due_ms: 0 })).toThrow('has passed already');
  });

  it('cannot write what the kernel writes, or an unknown event', () => {
    expect(doing('test.emit', { data: { sched: {} } })).toThrow('written by the kernel');
    expect(doing('test.emit', { type: 'test.other@1' })).toThrow('unknown event type');
    expect(doing('test.emit', { visibility: 'everybody' })).toThrow('bad envelope');
  });

  it('cannot change anything while checking', () => {
    expect(doing('test.peek')).toThrow('while checking a command');
  });

  it('must mark a planned occurrence as done, in the first event', () => {
    const s = new Script([{}]).advance(1).command(1, 'test.plan', { at: 5 }).advance(6);
    const opt = testOptions();
    expect(() => run(s.inputs, opt)).not.toThrow();
    handler = () => {};
    expect(() => run(s.inputs, opt)).toThrow('must mark it as done');
    handler = (ctx, no) => {
      ctx.emit(note());
      plain(ctx, no);
    };
    expect(() => run(s.inputs, opt)).toThrow('must mark it as done');
  });
});

describe('what a flow sees and writes', () => {
  it('draws from the seed, the day, the occurrence or command, and the purpose', () => {
    const s = new Script([{}]).advance(at(2, 5)).command(1, 'test.draw', { purpose: 'luck', keys: ['a'] });
    s.command(1, 'test.plan', { at: at(3, 1) }).advance(at(3, 1));
    const opt = testOptions();
    handler = (ctx, no) => void ctx.emit(note({ sched: { done: no }, data: { drawn: ctx.rng('luck', 'a').nextU32() } }));
    const drawn = run(s.inputs, opt).events.flatMap((e) => ('drawn' in e.data ? [e.data['drawn']] : []));
    const draw = (gameDay: number, phase: string) =>
      Prng.stream({ worldSeed: 'engine-test', gameDay, phase, purpose: canonicalJson(['luck', 'a']) }).nextU32();
    // 予定の番号 1 は食事、2・3 は翌日と翌々日の食事
    expect(drawn).toEqual([draw(2, 'command:3'), draw(3, `task.deadline:${at(3, 1)}:4`)]);
  });

  it('tells a person only the events that the person may see', () => {
    const s = new Script([{}, {}]).advance(1);
    for (const visibility of ['public', `self:${per(1)}`, `self:${per(2)}`, `parties:${per(1)},${per(2)}`, `parties:${per(2)},${per(3)}`, 'admin']) {
      s.command(1, 'test.emit', { visibility });
    }
    // 自分宛の command.handled は必ず入る
    expect(run(s.inputs, testOptions()).results.map((r) => r.events?.length)).toEqual([2, 2, 1, 2, 1, 1]);
  });

  it('refuses the commands of a binding that has ended', () => {
    const { rt } = run(new Script([{ goods: { bread: 1 } }]).inputs);
    (rt.state.people.bindings[bnd(1)] as { active: boolean }).active = false;
    const s = new Script([{}]).command(1, 'person.eat');
    expect(run(s.inputs.slice(1), options(), rt).results[0]?.error?.code).toBe('BINDING_STALE');
  });

  it('writes only plain data that nobody can change afterwards', () => {
    for (const bad of [0.5, -0, NaN, 2 ** 53, 1n, undefined, new Date(0), { a: undefined }, { $x: 1 }]) {
      expect(() => frozenCopy({ list: [bad] }), String(bad)).toThrow('data.list[0]');
    }
    const mine = { list: [{ n: 1 }] };
    const copy = frozenCopy(mine) as typeof mine;
    mine.list.push({ n: 2 });
    expect(copy).toEqual({ list: [{ n: 1 }] });
    for (const x of [copy, copy.list, copy.list[0]]) expect(Object.isFrozen(x)).toBe(true);
  });

  it('eats the oldest bread that is not held', () => {
    const give = (asset: string) => ({ op: 'post', asset, legs: [[EXT.produce, '-2'], [acc(1), '2']] });
    const hold = { op: 'hold', id: 'hld_10001', acc: acc(1), asset: 'bread:0', amt: '1', purpose: 'test' };
    const s = new Script([{ goods: { bread: 2 } }]).advance(1);
    s.command(1, 'test.emit', { alloc: ['hld_10001'], ledger: [give('bread:1'), hold] }).advance(at(1, 20));
    const left = run(s.inputs, testOptions()).rt.state.ledger.balances[acc(1)];
    expect([left?.['bread:0'], left?.['bread:1']]).toEqual([1n, 1n]);
  });
});

describe('invariants', () => {
  const broken = (damage: (state: any) => void) => {
    const { rt } = run(new Script(TOWN).advance(at(0, 5)).inputs);
    expect(brokenInvariants(rt)).toEqual([]);
    damage(rt.state);
    return brokenInvariants(rt).join('\n');
  };
  it('notice damage', () => {
    expect(broken((s) => delete s.schedule.entries[s.people.persons[per(1)].meal_no])).toContain('has no planned meal');
    expect(broken((s) => (s.people.persons[per(1)].hunger = -1))).toContain('hunger -1');
    expect(broken((s) => (s.schedule.entries[s.people.persons[per(1)].meal_no].at = 3))).toContain('passed over');
    expect(broken((s) => (s.schedule.next_no = 1))).toContain('next is 1');
    expect(broken((s) => (s.people.bindings[bnd(1)].person_id = per(9)))).toContain('is a binding of');
    expect(broken((s) => (s.ledger.balances[s.people.persons[per(1)].acc].NAT = 5n))).not.toBe('');
  });
  it('stop the engine when they are checked', () => {
    const { rt } = run(new Script([{}]).advance(5).inputs);
    (rt.state.people.persons[per(1)] as { hunger: number }).hunger = -1;
    const next: EngineInput = { input_no: 3, game_time: 6, kind: 'advance', advance_no: 2, body: { to: 6, real_time: 1_020_000 } };
    expect(() => processNext(rt, next)).toThrow('broken after transaction');
  });
});
