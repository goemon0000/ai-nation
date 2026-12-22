// 人物の数字（human-model.md）と町の中の移動（time.md §8）。
import { readFileSync } from 'node:fs';
import { encodeState, stateHash } from '@ai-nation/core';
import { addWork, bodyYears, createBody, parseHuman, type HumanRules } from '@ai-nation/rules';
import { describe, expect, it } from 'vitest';
import { createRegistry, createRuntime, engineParts, restoreRuntime, type DayFacts, type EngineInput, type Extras as Parts } from '../src/index.ts';
import { frozenCopy } from '../src/kernel/data.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import type { Human } from '../src/kernel/slices/people.ts';
import { people } from '../src/state/people.ts';
import { social, updateSocial } from '../src/state/social.ts';
import { at, bnd, crashEverywhere, DAY, economyHash, options, per, replayOnly, rules, run, Script, type Run } from './harness.ts';

const json = JSON.parse(readFileSync(new URL('../../../rules/first-town/human.json', import.meta.url), 'utf8'));
type Switch = 'body' | 'skills' | 'mortality';
const human = (...on: Switch[]): HumanRules => {
  const copy = structuredClone(json);
  for (const s of on) copy[s].enabled = true;
  return parseHuman(copy);
};
const OFF = human();
type Extras = Parts & { human?: HumanRules; economy?: typeof rules.economy };
const opt = ({ human = OFF, economy = rules.economy, ...parts }: Extras = {}) =>
  options({ rules: { ...rules, economy, human }, registry: createRegistry(parts) });
/** パンが腐らない町。長い間、毎日食べる人が要る試験で使う（手持ちのパンは 3 日しかもたない）。 */
const goods = { ...rules.economy.goods, bread: { ...rules.economy.goods.bread, spoil_days: null } };
const economy: typeof rules.economy = { ...rules.economy, goods };
/** `day.person` が何もしない町。 */
const without = () => {
  const parts = engineParts();
  const flows = parts.flows.filter((f) => f.name !== 'persons');
  return options({ registry: buildRegistry({ ...parts, flows, pending: [...parts.pending, 'day.person'] }) });
};
const go = (inputs: readonly EngineInput[], extras?: Extras): Run => run(inputs, opt(extras));

const person = (r: Run, n: number) => r.rt.state.people.persons[per(n)] ?? expect.fail(`no person ${n}`);
const human_ = (r: Run, n: number): Human => person(r, n).human ?? expect.fail(`no numbers of ${n}`);
const bread = (n: number) => ({ goods: { bread: n } });
const ofType = (r: Run, type: string) => r.events.filter((e) => e.type === type);
/** 何もしない読み手。スイッチが要る物だけを満たす。 */
const idle: DayFacts = { work: () => [] };
const noRisk = { accident_ppb: 0, sickness_ppb: 0, natural_ppb: 0 };

/** 全部の読み手が毎日何かを返す町。決まりは番号と日だけで決まる。 */
const busy: DayFacts = {
  work: (_c, id, day) => (id === per(1) ? [{ kind: 'farm', minutes: 480, used_slots: 32 }] : [{ kind: 'office', minutes: 60 + day, used_slots: 4 }]),
  moods: (_c, id) => (id === per(2) ? ['contract_made'] : []),
  needs: (_c, _id, day) => ({ own_slots: 0, worked_slots: 10, kept_contracts: day, due_contracts: day, partners: 3 }),
  life: (_c, id, day) => (id === per(3) && day === 1 ? [{ kind: 'marriage', day }] : []),
  experience: (_c, id, day) => (id === per(1) && day === 0 ? ['first_job'] : []),
  contacts: (_c, id) => (id === per(1) ? [{ other: per(2), minutes: 120, group: 1, kind: 'talk' }] : []),
  promises: (_c, id, day) => ({
    base: 100n,
    results: id === per(2) ? [{ other: per(1), contract_id: `con_${day}`, outcome: 'kept', amount: 100n, related: false }] : [],
  }),
  risk: () => noRisk,
};

describe('the first numbers', () => {
  it('are drawn once, on the first day, and not touched by the rest of the town', () => {
    const r = go(new Script([bread(9), bread(9), {}]).advance(at(3, 1)).inputs);
    expect(ofType(r, 'person.numbers_drawn@1').map((e) => [e.game_time, e.visibility])).toEqual([[0, 'admin']]);
    for (const n of [1, 2, 3]) {
      const h = human_(r, n);
      expect(h.age_at_creation).toBeGreaterThanOrEqual(20);
      expect(h.age_at_creation).toBeLessThanOrEqual(45);
      expect(h).toMatchObject({ created_day: 0, years: 0, life: [] });
    }
    expect(human_(r, 1).persona).not.toEqual(human_(r, 2).persona);
    // 人数が違っても、同じ人物の数字は同じ
    const alone = go(new Script([bread(9)]).advance(at(3, 1)).inputs);
    expect(human_(alone, 1)).toEqual(human_(r, 1));
  });

  it('reach everybody in parts of 256', () => {
    const r = go(new Script(Array.from({ length: 300 }, () => ({}))).advance(at(1, 1)).inputs);
    expect(ofType(r, 'person.numbers_drawn@1').map((e) => (e.data['people'] as unknown[]).length)).toEqual([256, 44]);
    expect(ofType(r, 'person.day_passed@1').map((e) => (e.data['changes'] as unknown[]).length)).toEqual([256, 44]);
    const all = Object.values(r.rt.state.people.persons);
    expect(all.filter((p) => p.human?.mood === -1500)).toHaveLength(300);
  });

  it('are seen by nobody', () => {
    const r = go(new Script([bread(1), {}, {}]).advance(at(3, 1)).inputs, { human: human('body', 'skills'), facts: busy });
    const about = r.events.filter((e) => /numbers_drawn|day_passed|social\.updated/.test(e.type));
    expect(new Set(about.map((e) => e.type)).size).toBe(3);
    expect(new Set(about.map((e) => e.visibility))).toEqual(new Set(['admin']));
    const seen = JSON.stringify(r.events.filter((e) => e.visibility !== 'admin').map((e) => e.data));
    expect(seen).not.toMatch(/mood|persona|needs|skills|body|relations|promises/);
  });
});

describe('switches', () => {
  const town = () => new Script([bread(2), {}, { goods: { bread: 9 }, meal_minute: 0 }]).advance(at(1, 3)).command(3, 'person.eat').advance(at(30, 1)).inputs;

  it('leave everything as it was when nobody handles the day', () => {
    const r = run(town(), without());
    expect(Object.keys(person(r, 1)).sort()).toEqual(['acc', 'hunger', 'id', 'last_ate_day', 'meal_minute', 'meal_no', 'name']);
    expect(r.rt.state.social).toEqual({});
    expect(r.events.filter((e) => /numbers_drawn|day_passed|social|died|trip/.test(e.type))).toEqual([]);
    expect(r.txs.some((t) => t.kind === 'day.person')).toBe(true);
  });

  it('turned off, change nothing but the numbers: same meals, hunger, goods and plans', () => {
    const plain = run(town(), without());
    const r = go(town(), { human: OFF, facts: busy });
    const bare = structuredClone(r.rt.state);
    for (const p of Object.values(bare.people.persons)) delete p.human;
    expect(economyHash({ ...bare, social: {} })).toBe(economyHash(plain.rt.state));
    const rest = (x: Run) =>
      x.events.filter((e) => !/numbers_drawn|day_passed|social\.updated/.test(e.type)).map(({ type, game_time, data }) => ({ type, game_time, data }));
    expect(rest(r)).toEqual(rest(plain));
  });

  it('turned off, calculate no skill, no body and no death, whatever the risk', () => {
    const facts = { ...busy, risk: () => ({ accident_ppb: 1e9, sickness_ppb: 1e9, natural_ppb: 1e9 }) };
    const r = go(new Script([{}, {}, {}]).advance(at(90, 1)).inputs, { human: OFF, facts });
    for (const n of [1, 2, 3]) {
      expect(human_(r, n).skills).toBeUndefined();
      expect(human_(r, n).body).toBeUndefined();
      expect(person(r, n).died).toBeUndefined();
    }
    expect(ofType(r, 'person.died@1')).toEqual([]);
    // 体だけ入れても死なない
    const starving = go(new Script([{}, {}, {}]).advance(at(90, 1)).inputs, { human: human('body'), facts });
    expect(ofType(starving, 'person.died@1')).toEqual([]);
    expect(human_(starving, 1).body?.loss_milli_bp).toBe(3_000_000);
  });

  it('are refused without what they need', () => {
    const start = (extras: Extras) => () => createRuntime(opt(extras));
    expect(start({ human: human('skills') })).toThrow('skills.enabled needs the work');
    expect(start({ human: human('body') })).toThrow('body.enabled needs the work');
    expect(start({ human: human('body', 'mortality'), facts: idle })).toThrow('needs the risks');
    expect(start({ human: human('body', 'mortality'), facts: { ...idle, risk: () => noRisk } })).not.toThrow();
    expect(() => restoreRuntime(opt({ human: human('skills') }), null, [])).toThrow('skills.enabled needs the work');
  });
});

describe('skills and body', () => {
  it('practise only with the slots that were used, one kind at a time', () => {
    const work: DayFacts['work'] = (_c, id, day) =>
      id !== per(1) || day > 1 ? [] : [
        { kind: 'farm', minutes: 300, used_slots: 20 },
        { kind: 'farm', minutes: 75, used_slots: 5 },
        { kind: 'office', minutes: 60, used_slots: 0 },
      ];
    const r = go(new Script([{}, {}]).advance(at(5, 1)).inputs, { human: human('skills'), facts: { work } });
    const { skills } = human_(r, 1);
    expect(Object.keys(skills ?? {})).toEqual(['farm']);
    expect(skills?.farm).toMatchObject({ practice: 50, day0: 1 });
    expect(human_(r, 2).skills).toEqual({});
  });

  it('close the day that has ended, with its work and its bread', () => {
    const h = human('body');
    const work: DayFacts['work'] = (_c, _id, day) => (day === 0 ? [{ kind: 'farm', minutes: 600, used_slots: 0 }] : []);
    const r = go(new Script([bread(1), {}, { ...bread(9), meal_minute: 0 }]).advance(at(1, 1)).inputs, { human: h, facts: { work } });
    const body = (n: number) => human_(r, n).body ?? expect.fail('no body');
    expect([1, 2, 3].map((n) => body(n).fast_days)).toEqual([0, 1, 0]);
    expect(body(2).loss_milli_bp).toBe(50_000);
    expect(body(1).loss_milli_bp).toBeLessThan(body(2).loss_milli_bp);
    expect(body(1).work_min7.at(-1)).toBe(600);
    expect(body(1).today).toEqual(createBody(30, 0, h).today);
    expect(addWork(createBody(30, 0, h), 600, 'farm', h).today).not.toEqual(body(1).today);
    // 畑の 1 日は、同じ人の休みの日より多く要る
    const idleDay = go(new Script([bread(1)]).advance(at(1, 1)).inputs, { human: h, facts: idle });
    expect(body(1).last_need).toBeGreaterThan(human_(idleDay, 1).body?.last_need ?? 0);
  });

  it('starve to death only with the switch, and leave no plans behind', () => {
    const facts = { ...idle, risk: () => noRisk };
    const s = new Script([bread(90), {}]).advance(at(80, 1)).command(2, 'person.eat').command(1, 'person.set_meal_time', { meal_minute: 5 });
    const r = go(s.inputs, { economy, human: human('body', 'mortality'), facts });
    const [died, ...more] = ofType(r, 'person.died@1');
    expect(more).toEqual([]);
    expect(died).toMatchObject({ visibility: 'admin', data: { person_id: per(2), cause: 'starvation' } });
    const day = died?.data['day'] as number;
    expect(died?.game_time).toBe(day * DAY);
    expect(day).toBeGreaterThan(40); // 20% 減るまでは死なない
    expect(person(r, 2)).toMatchObject({ died: { day, cause: 'starvation' }, meal_no: 0 });
    expect(r.rt.state.people.bindings[bnd(2)]?.active).toBe(false);
    expect(r.rt.derived.people.ids).toEqual([per(1)]);
    expect(r.results.map((x) => x.status)).toEqual(['rejected', 'committed']);
    // 死んだ後は何も起きない
    const after = r.events.filter((e) => e.game_time > day * DAY && JSON.stringify(e.data).includes(per(2)));
    expect(after.map((e) => e.type).filter((t) => !t.startsWith('command.'))).toEqual([]);
  });

  it('dies of the causes of the day', () => {
    const risk: DayFacts['risk'] = (_c, id, day) => ({ ...noRisk, ...(id === per(2) && day === 2 ? { accident_ppb: 1e9 } : {}) });
    const r = go(new Script([bread(9), bread(9)]).advance(at(5, 1)).inputs, { human: human('body', 'mortality'), facts: { ...idle, risk } });
    expect(ofType(r, 'person.died@1').map((e) => e.data)).toMatchObject([{ person_id: per(2), day: 3, cause: 'accident' }]);
  });
});

describe('the mood, the needs and the persona', () => {
  it('lose 1500 for a hungry day and forget 70% a day', () => {
    const r = go(new Script([{ ...bread(2), meal_minute: 0 }, {}, { ...bread(1), meal_minute: 1439 }]).advance(at(3, 1)).inputs);
    const moods = ofType(r, 'person.day_passed@1').map((e) => e.data['changes']);
    expect(moods).toEqual([
      [[per(2), { mood: -1500 }]],
      [[per(2), { mood: -1950 }], [per(3), { mood: -1500 }]],
      [[per(1), { mood: -1500 }], [per(2), { mood: -2085 }], [per(3), { mood: -1950 }]],
    ]);
  });

  it('add what the readers tell', () => {
    const r = go(new Script([bread(9), bread(9), bread(9)]).advance(at(3, 1)).inputs, { human: OFF, facts: busy });
    expect([1, 2, 3].map((n) => human_(r, n).mood)).toEqual([0, 695, 0]);
    expect(human_(r, 1).needs).toMatchObject({ relatedness: 6500 });
    expect(human_(r, 3).life).toEqual([{ kind: 'marriage', day: 1 }]);
    expect(human_(r, 1).persona.seen).toEqual(['first_job']);
    expect(human_(r, 2).persona.seen).toEqual([]);
    // 読み手が無ければ、値を作らない
    expect(human_(go(new Script([{}]).advance(at(3, 1)).inputs), 1).needs).toBeUndefined();
  });

  it('keep one life event of a kind, the newest', () => {
    const life: DayFacts['life'] = (_c, _id, day) => (day < 2 ? [{ kind: 'unemployment', day: 0, ongoing: day === 0 }] : []);
    const r = go(new Script([bread(9)]).advance(at(4, 1)).inputs, { human: OFF, facts: { life } });
    expect(human_(r, 1).life).toEqual([{ kind: 'unemployment', day: 0, ongoing: false }]);
  });

  it('change the persona once for every year of the body, and only then', () => {
    const year = Array.from({ length: 200 }, (_, d) => d).find((d) => bodyYears(0, d, OFF) === 1) ?? expect.fail('no year');
    const until = (day: number) => go(new Script([bread(90)]).advance(at(day, 1)).inputs, { economy });
    const [first, before, on, second] = [until(0), until(year - 1), until(year), until(2 * year)];
    expect(human_(before, 1)).toEqual(human_(first, 1));
    expect(human_(on, 1).years).toBe(1);
    expect(human_(on, 1).persona.moving).not.toEqual(human_(first, 1).persona.moving);
    expect(human_(on, 1).persona).toEqual({ ...human_(first, 1).persona, moving: human_(on, 1).persona.moving });
    const grown = ofType(second, 'person.day_passed@1').map((e) => [e.game_time, (e.data['changes'] as any)[0][1].years]);
    expect(grown).toEqual([[year * DAY, 1], [2 * year * DAY, 2]]);
    expect(human_(second, 1).persona.moving).not.toEqual(human_(on, 1).persona.moving);
  });
});

describe('relations and promises', () => {
  const town = (day: number, facts = busy) => go(new Script([bread(9), bread(9), bread(9)]).advance(at(day, 1)).inputs, { human: OFF, facts });

  it('grow with every meeting, on the side that the reader told', () => {
    const r = town(4);
    const { friends, family } = r.rt.state.social[per(1)]?.relations ?? expect.fail('no book');
    expect(family).toEqual([]);
    expect(friends).toMatchObject([{ other: per(2), last_day: 3 }]);
    const closeness = ofType(r, 'social.updated@1').map((e) => (e.data['people'] as any)[0].friends.set[0].s as number);
    expect(closeness).toHaveLength(4);
    expect(closeness).toEqual([...closeness].sort((a, b) => a - b));
    expect(new Set(closeness).size).toBe(4);
  });

  it('write only the rows that differ', () => {
    const contacts: DayFacts['contacts'] = (_c, id, day) =>
      id === per(1) ? [{ other: per(day === 0 ? 3 : 2), minutes: 120, group: 1, kind: 'talk' }] : [];
    const r = town(2, { contacts });
    const rows = ofType(r, 'social.updated@1').map((e) => (e.data['people'] as any)[0].friends.set.map((x: any) => x.other));
    expect(rows).toEqual([[per(3)], [per(2)]]);
    expect(r.rt.state.social[per(1)]?.relations.friends.map((x) => x.other)).toEqual([per(2), per(3)]);
  });

  it('count the promises of each party', () => {
    const r = town(4);
    const { promises } = r.rt.state.social[per(2)] ?? expect.fail('no promises');
    expect(Object.keys(promises)).toEqual([per(1)]);
    expect(promises[per(1)]?.kept_milli).toBeGreaterThan(0);
    expect(promises[per(1)]?.broken_milli).toBe(0);
    expect(r.rt.state.social[per(3)]).toBeUndefined();
    // 日ごとに積み重なり、同じ日の 2 件は 2 件に数える
    const kept = (x: Run) => x.rt.state.social[per(2)]?.promises[per(1)]?.kept_milli ?? 0;
    expect(kept(r)).toBeGreaterThan(kept(town(1)));
    const twice: DayFacts['promises'] = (c, id, day) => {
      const p = busy.promises?.(c, id, day) ?? expect.fail('no reader');
      return { ...p, results: p.results.flatMap((x) => [x, { ...x, contract_id: `${x.contract_id}b` }]) };
    };
    expect(kept(town(1, { promises: twice }))).toBeGreaterThan(kept(town(1)));
  });

  it('write nothing on a day without meetings', () => {
    const contacts: DayFacts['contacts'] = (c, id, day) => (day === 1 ? (busy.contacts?.(c, id, day) ?? []) : []);
    const quiet = go(new Script([bread(9), bread(9)]).advance(at(5, 1)).inputs, { human: OFF, facts: { contacts } });
    expect(ofType(quiet, 'social.updated@1').map((e) => [e.game_time, e.data['day']])).toEqual([[2 * DAY, 1]]);
  });

  it('tell which rows are gone from the book', () => {
    const row = (n: number) => ({ other: per(n), s: 100, last_day: 1 });
    const sent: unknown[] = [];
    const state = { social: { [per(9)]: { relations: { friends: [row(1), row(2)], family: [row(3)] }, promises: {} } } };
    const ctx = { state, emit: (e: { data: unknown }) => sent.push(e.data) } as never;
    updateSocial(ctx, 5, [{ person_id: per(9), relations: { friends: [row(2)], family: [row(3)] } }]);
    updateSocial(ctx, 6, [{ person_id: per(9), relations: { friends: [row(1), row(2)], family: [row(3)] } }]);
    expect(sent).toEqual([{ day: 5, people: [{ person_id: per(9), friends: { drop: [per(1)] } }] }]);
  });

  it('keep the rows in order of the IDs and drop those that are gone', () => {
    const own = {};
    const update = (friends: unknown) =>
      social.appliers['social.updated@1']?.(own, { type: 'social.updated@1', data: frozenCopy({ day: 1, people: [{ person_id: per(9), friends }] }) } as never, {} as never);
    const row = (n: number, s = 100) => ({ other: per(n), s, last_day: 1 });
    const book = (...friends: unknown[]) => ({ [per(9)]: { relations: { friends, family: [] }, promises: {} } });
    update({ set: [row(3), row(1)] });
    expect(own).toEqual(book(row(1), row(3)));
    update({ set: [row(2), row(1, 200)] });
    expect(own).toEqual(book(row(1, 200), row(2), row(3)));
    update({ drop: [per(1)] });
    expect(own).toEqual(book(row(2), row(3)));
  });
});

describe('travel', () => {
  const isPlace = (_c: unknown, to: string) => ['field', 'market'].includes(to);
  const T = rules.time.daily.town_travel_minutes;
  const start = () => new Script([bread(9), bread(9)]).advance(at(0, 8));

  it('leaves a minute later and arrives after the time of the town', () => {
    const r = go(start().command(1, 'person.travel', { to: 'field' }).advance(at(1, 0)).inputs, { isPlace });
    const trip = r.events.filter((e) => /trip_planned|departed|arrived/.test(e.type));
    expect(trip.map((e) => [e.type, e.game_time])).toEqual([
      ['person.trip_planned@1', at(0, 8)],
      ['person.departed@1', at(0, 8) + 1],
      ['person.arrived@1', at(0, 8) + 1 + T],
    ]);
    expect(new Set(trip.map((e) => e.visibility))).toEqual(new Set([`self:${per(1)}`]));
    expect(person(r, 1)).toMatchObject({ place: 'field' });
    expect(person(r, 1).trip).toBeUndefined();
    expect(person(r, 2).place).toBeUndefined();
  });

  it('refuses unknown places, a second trip and the place where one is, changing nothing', () => {
    const s = start().command(1, 'person.travel', { to: 'moon' }).command(1, 'person.travel', { to: 'field' });
    s.command(1, 'person.travel', { to: 'market' }).advance(at(0, 8, 5)).command(1, 'person.travel', { to: 'market' });
    s.advance(at(0, 9)).command(1, 'person.travel', { to: 'field' }).command(1, 'person.travel', {}).command(1, 'person.travel', { to: 'market' });
    const r = go(s.inputs, { isPlace });
    expect(r.results.map((x) => x.error?.code ?? x.status)).toEqual([
      'NOT_FOUND', 'committed', 'INVALID_STATE', 'INVALID_STATE', 'INVALID_STATE', 'SCHEMA_INVALID', 'committed',
    ]);
    // 断られた前後で、人物と予定が同じ
    const half = s.inputs.slice(0, 2);
    const refused = go(s.inputs.slice(0, 3), { isPlace }).rt.state;
    const before = go(half, { isPlace }).rt.state;
    expect(stateHash({ ...refused.people })).toBe(stateHash({ ...before.people }));
    expect(stateHash({ ...refused.schedule })).toBe(stateHash({ ...before.schedule }));
    expect(stateHash({ ...refused.ledger })).toBe(stateHash({ ...before.ledger }));
  });

  it('is not there without the list of places', () => {
    const r = run(start().command(1, 'person.travel', { to: 'field' }).inputs);
    expect(r.results[0]?.status).toBe('rejected');
    expect(ofType(r, 'person.trip_planned@1')).toEqual([]);
  });

  it('ends with the death of the traveller', () => {
    const risk: DayFacts['risk'] = (_c, id) => ({ ...noRisk, accident_ppb: id === per(1) ? 1e9 : 0 });
    const extras = { human: human('body', 'mortality'), facts: { ...idle, risk }, isPlace };
    const s = new Script([bread(9), bread(9)]).advance(at(0, 23, 50)).command(1, 'person.travel', { to: 'field' });
    const r = go(s.advance(at(1, 12)).inputs, extras);
    expect(person(r, 1)).toMatchObject({ died: { cause: 'accident' }, meal_no: 0 });
    expect(person(r, 1).trip).toBeUndefined();
    expect(ofType(r, 'person.arrived@1')).toEqual([]);
    expect(Object.values(r.rt.state.schedule.entries).filter((e) => e.ref === per(1))).toEqual([]);
    crashEverywhere(s.inputs, opt(extras));
  });
});

describe('stops and replay', () => {
  const extras = { human: human('body', 'skills', 'mortality'), facts: busy, isPlace: () => true };
  const inputs = (end: number) =>
    new Script([bread(3), {}, bread(9)])
      .advance(at(1, 8)).command(1, 'person.travel', { to: 'a' }).command(1, 'person.travel', { to: 'b' })
      .advance(at(1, 8, 4)).command(3, 'person.eat').advance(at(end, 1)).inputs;

  it('give the same after a stop at any transaction', () => {
    expect(crashEverywhere(inputs(4), opt(extras))).toBeGreaterThan(50);
  });

  it('give the same from the record alone', () => {
    const done = go(inputs(26), extras);
    expect(ofType(done, 'person.day_passed@1')).toHaveLength(26);
    replayOnly(done, opt(extras));
    replayOnly(go(inputs(4)), opt());
  });
});

describe('invariants', () => {
  const extras = { human: OFF, facts: busy, isPlace: () => true };
  const good = () => go(new Script([bread(9), bread(9), {}]).advance(at(2, 8)).command(1, 'person.travel', { to: 'a' }).inputs, extras).rt.state;
  let state: ReturnType<typeof good>;
  const broken = (change: (s: any) => void): string => {
    const s = structuredClone(state);
    change(s);
    return [...people.invariants(s), ...social.invariants(s)].join('; ');
  };

  it('hold, and name what is wrong', () => {
    state = good();
    expect(broken(() => {})).toBe('');
    const p = (s: any) => s.people.persons[per(1)];
    const cases: [string, (s: any) => void][] = [
      ['has the mood', (s) => (p(s).human.mood = 10001)],
      ['has the base', (s) => (p(s).human.base = -1)],
      ['needs out of bounds', (s) => (p(s).human.needs.autonomy = 10001)],
      ['has aged', (s) => (p(s).human.years = -1)],
      ['two life events', (s) => (p(s).human.life = [{ kind: 'birth', day: 1 }, { kind: 'birth', day: 2 }])],
      ['not of the same age', (s) => (p(s).human.body = { ...createBody(20, 7, OFF) })],
      ['trip of', (s) => (p(s).trip.no += 1)],
      ['trip of', (s) => (p(s).trip.arrives = 5)],
      ['dead and has plans', (s) => (p(s).died = { day: 1, cause: 'natural' })],
      ['who is dead', (s) => (p(s).died = { day: 1, cause: 'natural' })],
      ['is nobody', (s) => (s.social['per_x'] = s.social[per(1)])],
      ['out of order', (s) => s.social[per(1)].relations.friends.push({ other: per(0), s: 1, last_day: 0 })],
      ['second row', (s) => s.social[per(1)].relations.family.push({ other: per(2), s: 1, last_day: 0 })],
      ['close to', (s) => (s.social[per(1)].relations.friends[0].s = 10001)],
      ['promises to itself', (s) => (s.social[per(2)].promises[per(2)] = s.social[per(2)].promises[per(1)])],
      ['bad promises', (s) => (s.social[per(2)].promises[per(1)].kept_milli = -1)],
    ];
    for (const [text, change] of cases) expect(broken(change)).toContain(text);
  });
});

it('keeps a person small', () => {
  const size = (extras: Extras) => {
    const r = go(new Script([bread(90), bread(90), bread(90)]).advance(at(50, 1)).inputs, { economy, ...extras });
    return Math.max(...Object.values(r.rt.state.people.persons).map((p) => encodeState(p).length));
  };
  const sizes = { off: size({ human: OFF, facts: busy }), on: size({ human: human('body', 'skills'), facts: busy }) };
  expect(sizes.off).toBeLessThan(1000);
  expect(sizes.on).toBeLessThan(1600);
});
