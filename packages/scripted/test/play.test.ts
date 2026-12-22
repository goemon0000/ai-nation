import { afterEach, describe, expect, it } from 'vitest';
import { MINUTES_PER_DAY, stateHash } from '@ai-nation/core';
import { players, type Agent, type View } from '../src/index.ts';
import { cleanUp, found, lived, loaded, PEOPLE, resume, tempDir } from './harness.ts';

afterEach(cleanUp);

const agents = players('mixed', PEOPLE);
const visitor = (more: Partial<Agent>, act: Agent['act'] = () => []): Agent => ({ person_id: PEOPLE[0] ?? '', every: MINUTES_PER_DAY, first: 4, act, ...more });

describe('a play', () => {
  it('gives the same world twice, and another one with another seed', () => {
    const run = (seed: string) => lived('town', 5, { seed }).play.stop();
    const first = run('x');
    expect(run('x')).toBe(first);
    expect(run('y')).not.toBe(first);
  });

  it('goes on from its file as if it had never stopped', () => {
    const through = found({ agents });
    through.until(6);
    const dir = tempDir();
    const parts = found({ agents, dir });
    parts.until(2);
    for (let i = 0; i < 100; i++) parts.next(); // 日の途中
    const { now } = parts;
    parts.stop();
    const second = resume({ agents, dir });
    expect(second.now).toBe(now);
    second.until(4);
    for (let i = 0; i < 50; i++) second.next();
    second.world.close(); // 記録せずに落ちた
    const third = resume({ agents, dir });
    third.until(6);
    expect(stateHash(third.shard.state)).toBe(stateHash(through.shard.state));
  });

  it('is the same town at any step of the clock', () => {
    const at = (step_minutes: number) => {
      const { diary } = lived('town', 8, { step_minutes });
      return { days: diary.days, people: [...diary.people.values()] };
    };
    const usual = at(4);
    expect(usual.days).toHaveLength(8);
    expect(at(1)).toEqual(usual);
    expect(at(2)).toEqual(usual);
  });

  it('refuses a step that is an outage, or that does not end the day', () => {
    for (const step_minutes of [0, -4, 1.5, 5, 8, Number.NaN]) {
      expect(() => found({ step_minutes }), String(step_minutes)).toThrow('it must divide the day and have at most 4');
    }
    expect(found().step).toBe(4);
    expect(found({ step_minutes: 3 }).step).toBe(3);
    // 途切れとみなすまでが長い規則でも、日の終わりをまたぐ刻みは断る
    const patient = structuredClone(loaded);
    Object.assign(patient.rules.time.clock, { outage_gap_ms: 10 * patient.rules.time.clock.outage_gap_ms });
    expect(() => found({ rules: patient, step_minutes: 7 })).toThrow('it must divide the day and have at most 4');
    expect(found({ rules: patient, step_minutes: 8 }).step).toBe(8);
  });

  it('ends a day at its midnight', () => {
    const play = found();
    play.until(2);
    expect(play.now).toBe(2 * MINUTES_PER_DAY);
    play.until(2);
    expect(play.now).toBe(2 * MINUTES_PER_DAY);
  });

  it('sends everybody in at their own minutes, once', () => {
    const seen: number[] = [];
    const play = found({ agents: [visitor({ every: 10, first: 6 }, (view) => (seen.push(view.now), []))] });
    while (play.now < 48) play.next();
    // 6, 16, 26, 36, 46 分に来る約束の人を、その分を含む刻みの終わりに呼ぶ
    expect(seen).toEqual([8, 16, 28, 36, 48]);
  });

  it('visits only once when it comes more often than the clock moves', () => {
    let visits = 0;
    const play = found({ agents: [visitor({ every: 1, first: 1 }, () => (visits++, []))] });
    for (let i = 0; i < 5; i++) play.next();
    expect(visits).toBe(5);
  });

  it('shows the later visitor what the earlier one has done', () => {
    const seen: View[] = [];
    const buy = { type: 'market.place', payload: { orders: [{ market: 'bread', side: 'buy', price: '200', qty: 1 }] } };
    const play = found({ agents: [visitor({}, () => [buy]), visitor({}, (view) => (seen.push(view), []))] });
    play.next();
    expect(seen[0]?.me.orders).toMatchObject([{ owner: PEOPLE[0], market: 'bread', side: 'buy', left: 1 }]);
  });

  it('tells what the rules refused, and nothing else', () => {
    const refused: string[] = [];
    const orders = (qty: number) => ({ type: 'market.place', payload: { orders: [{ market: 'bread', side: 'buy', price: '200', qty }] } });
    const play = found({
      agents: [visitor({}, () => [orders(1), orders(100), { type: 'no.such', payload: {} }])],
      refused: (agent, command, code, message) => refused.push(`${agent.person_id} ${command.type} ${code} ${message.length > 0}`),
    });
    play.next();
    expect(refused).toEqual(['per_10001 market.place INSUFFICIENT_FUNDS true', 'per_10001 no.such UNKNOWN_TYPE true']);
  });

  it('tells of a command that did not get past the door', () => {
    const refused: string[] = [];
    const play = found({
      agents: [{ person_id: 'per_10001', every: 9999, first: 4, act: () => [{ type: 'market.place', payload: { text: '\ud800' } }] }],
      refused: (_agent, command, code) => refused.push(`${command.type} ${code}`),
    });
    play.next();
    expect(refused).toEqual(['market.place SCHEMA_INVALID']);
  });

  it('is watched after every step and every visitor who did something', () => {
    let watched = 0;
    const eat = { type: 'person.eat', payload: {} };
    const play = found({ watch: () => watched++, agents: [visitor({ every: 4 }, () => []), visitor({}, () => [eat])] });
    expect(watched).toBe(1); // 創設
    play.next();
    expect(watched).toBe(3);
    play.next();
    expect(watched).toBe(4);
  });

  it('nobody comes before their first minute, however often they come later', () => {
    const seen: number[] = [];
    const play = found({ agents: [visitor({ every: 4, first: 20 }, (view) => (seen.push(view.now), []))] });
    while (play.now < 28) play.next();
    expect(seen).toEqual([20, 24, 28]);
  });

  it('ends with the reason when the world stops', () => {
    const rules = structuredClone(loaded);
    const stopped: unknown[] = [];
    const play = found({ rules, watch: (shard) => stopped.push(shard.stopped) });
    Object.assign(rules.rules, { economy: undefined });
    expect(() => play.until(2)).toThrow('shd_1 has stopped');
    expect(new Set(stopped)).toEqual(new Set([null]));
  });

  it('leaves the dead alone, and plays by the binding that is in force', () => {
    const refused: string[] = [];
    let visits = 0;
    const play = found({
      agents: [visitor({ every: 4 }, () => (visits++, [{ type: 'person.eat', payload: {} }]))],
      refused: (_agent, command, code) => refused.push(`${command.type} ${code}`),
    });
    const { people } = play.shard.state;
    const mine = Object.values(people.bindings).find((b) => b.person_id === PEOPLE[0]);
    if (!mine) throw new Error('no binding');
    (people as { bindings: object }).bindings = { bnd_old: { ...mine, id: 'bnd_old', active: false }, ...people.bindings };
    play.next();
    expect([visits, refused]).toEqual([1, []]);
    Object.assign(people.persons[PEOPLE[0] ?? ''] ?? {}, { died: { day: 0, cause: 'age' } });
    play.next();
    expect(visits).toBe(1);
  });

  it('does not play somebody who is not there', () => {
    expect(() => found({ agents: [visitor({ person_id: 'per_990001' })] }).next()).toThrow('nobody can play per_990001');
  });
});
