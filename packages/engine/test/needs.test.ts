// 食事・空腹（time.md §8、§10-14）と行動の上限（§6）。
import { describe, expect, it } from 'vitest';
import { at, bnd, DAY, per, run, Script, type Run } from './harness.ts';

const person = (r: Run, n: number) => r.rt.state.people.persons[per(n)] ?? expect.fail(`no person ${n}`);
const bread = (r: Run, n: number): bigint => r.rt.state.ledger.balances[person(r, n).acc]?.['bread:0'] ?? 0n;
const meals = (r: Run, n: number) =>
  r.events
    .filter((e) => /^person\.(ate|meal_missed)@/.test(e.type) && e.data['person_id'] === per(n))
    .map((e) => [e.game_time, e.type.startsWith('person.ate') ? e.data['by'] : 'missed']);

describe('meals', () => {
  it('eats one bread a day at the usual time and misses it without bread', () => {
    const r = run(new Script([{ goods: { bread: 2 } }]).advance(at(3, 23)).inputs);
    expect(meals(r, 1)).toEqual([[at(0, 19), 'auto'], [at(1, 19), 'auto'], [at(2, 19), 'missed'], [at(3, 19), 'missed']]);
    expect(bread(r, 1)).toBe(0n);
    expect(person(r, 1)).toMatchObject({ hunger: 1, last_ate_day: 1 });
  });

  it('gives the same hunger whatever the time of the meal (§10-14)', () => {
    const goods = { bread: 2 };
    const r = run(new Script([{ meal_minute: 0, goods }, { meal_minute: 1439, goods }, { goods }]).advance(at(5, 0)).inputs);
    expect([1, 2, 3].map((n) => person(r, n).hunger)).toEqual([3, 3, 3]);
    const changes = r.events.filter((e) => e.type === 'person.hunger_changed@1');
    expect(changes.map((e) => [e.game_time, e.data['changes']])).toEqual(
      [3, 4, 5].map((day) => [day * DAY, [1, 2, 3].map((n) => [per(n), day - 2])]),
    );
  });

  it('recovers by eating', () => {
    const s = new Script([{ meal_minute: 60, goods: { bread: 1 } }]).advance(at(0, 2));
    const r = run(s.advance(at(4, 0)).inputs);
    expect(person(r, 1).hunger).toBe(3);
    // 1 日目だけ食べない人: 手の食事で 2 日目に戻る
    const late = run(new Script([{}, { goods: { bread: 1 } }]).advance(at(2, 0)).inputs);
    expect([person(late, 1).hunger, person(late, 2).hunger]).toEqual([2, 1]);
  });

  it('eats by hand once a day, instead of the planned meal (§10-14)', () => {
    const s = new Script([{ goods: { bread: 3 } }]).advance(at(0, 8)).command(1, 'person.eat').command(1, 'person.eat').advance(at(2, 0));
    const r = run(s.inputs);
    expect(meals(r, 1)).toEqual([[at(0, 8), 'hand'], [at(1, 19), 'auto']]);
    expect(r.results.map((x) => x.error?.code ?? x.status)).toEqual(['committed', 'INVALID_STATE']);
    expect(bread(r, 1)).toBe(1n);
  });

  it('does not eat a second time after the planned meal', () => {
    const r = run(new Script([{ goods: { bread: 3 } }]).advance(at(0, 19)).command(1, 'person.eat').inputs);
    expect(r.results[0]?.error?.code).toBe('INVALID_STATE');
    expect(bread(r, 1)).toBe(2n);
  });

  it('eats by hand after a missed meal is still refused without bread', () => {
    const r = run(new Script([{}]).advance(at(0, 20)).command(1, 'person.eat').inputs);
    expect(r.results[0]?.error?.code).toBe('INSUFFICIENT_STOCK');
  });

  it('moves the usual time from the next day on, never skipping or doubling a meal', () => {
    const goods = { bread: 9 };
    const early = run(new Script([{ goods }]).advance(at(0, 12)).command(1, 'person.set_meal_time', { meal_minute: 60 }).advance(at(2, 2)).inputs);
    expect(meals(early, 1)).toEqual([[at(0, 19), 'auto'], [at(1, 1), 'auto'], [at(2, 1), 'auto']]);
    const late = run(new Script([{ goods }]).advance(at(0, 20)).command(1, 'person.set_meal_time', { meal_minute: 60 }).advance(at(2, 2)).inputs);
    expect(meals(late, 1)).toEqual([[at(0, 19), 'auto'], [at(1, 1), 'auto'], [at(2, 1), 'auto']]);
  });

  it('tells nobody else when somebody eats', () => {
    const r = run(new Script([{ goods: { bread: 1 } }, {}]).advance(at(1, 0)).inputs);
    for (const e of r.events.filter((x) => /ate@|missed@|meal_time/.test(x.type))) expect(e.visibility).toBe(`self:${e.data['person_id']}`);
    expect(r.events.filter((x) => x.visibility === 'public').map((x) => JSON.stringify(x.data)).join()).not.toMatch(/meal/);
  });
});

describe('commands', () => {
  it('are refused with the wrong binding, type or payload', () => {
    const s = new Script([{ goods: { bread: 1 } }, {}]).advance(1);
    s.command(1, 'person.eat', {}, 2).command(1, 'person.nothing').command(1, 'person.eat', { much: 1 });
    const r = run(s.inputs);
    expect(r.results.map((x) => [x.status, x.error?.code])).toEqual([
      ['rejected', 'BINDING_STALE'],
      ['rejected', 'UNKNOWN_TYPE'],
      ['rejected', 'SCHEMA_INVALID'],
    ]);
    // 他人の接続からの物は本人の予算を使わず、本人にも見えない
    expect(r.rt.state.quota).toEqual({ [per(1)]: { action: 2, speech: 0, once: [] } });
    const stale = r.events.find((e) => e.type === 'command.handled@1');
    expect(stale).toMatchObject({ visibility: 'admin', actor: null, data: { binding_id: bnd(2) } });
    expect(r.results[0]?.events).toEqual([]);
  });

  it('answer with the events that the person may see', () => {
    const r = run(new Script([{ goods: { bread: 1 } }]).advance(1).command(1, 'person.eat').inputs);
    const types = (r.results[0]?.events ?? []).map((seq) => r.events[seq - 1]?.type);
    expect(types).toEqual(['person.ate@1', 'command.handled@1']);
  });

  it('stop at 48 a day, but one meal is still allowed', () => {
    const s = new Script([{ goods: { bread: 3 } }, {}]).advance(at(0, 5));
    for (let i = 0; i < 48; i++) s.command(1, 'person.set_meal_time', { meal_minute: 1200 });
    s.command(1, 'person.set_meal_time', { meal_minute: 1 }).command(2, 'person.set_meal_time', { meal_minute: 1 });
    s.command(1, 'person.eat').command(1, 'person.eat').command(1, 'person.nothing');
    s.advance(at(1, 0)).command(1, 'person.set_meal_time', { meal_minute: 2 });
    const r = run(s.inputs);
    expect(r.results.slice(47).map((x) => x.error?.code ?? x.status)).toEqual([
      'committed', 'QUOTA_EXCEEDED', 'committed', 'committed', 'QUOTA_EXCEEDED', 'QUOTA_EXCEEDED', 'committed',
    ]);
    expect(r.results[48]?.error).toMatchObject({ retryable: true, retry_after: DAY });
    expect(r.rt.state.quota[per(1)]).toEqual({ action: 1, speech: 0, once: [] });
    expect(person(r, 1).meal_minute).toBe(2);
  });

  it('counts refused commands, and keeps the meal after the limit when it was refused', () => {
    const s = new Script([{}]).advance(1);
    for (let i = 0; i < 48; i++) s.command(1, 'person.nothing');
    s.command(1, 'person.eat').command(1, 'person.eat');
    const r = run(s.inputs);
    expect(r.results.slice(46).map((x) => x.error?.code)).toEqual(['UNKNOWN_TYPE', 'UNKNOWN_TYPE', 'INSUFFICIENT_STOCK', 'INSUFFICIENT_STOCK']);
    expect(r.rt.state.quota[per(1)]).toEqual({ action: 48, speech: 0, once: [] });
  });
});
