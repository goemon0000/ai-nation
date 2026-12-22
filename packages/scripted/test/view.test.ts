import { afterEach, describe, expect, it } from 'vitest';
import { look } from '../src/index.ts';
import type { ShardState } from '@ai-nation/engine';
import { cleanUp, found, lived, PEOPLE, rules } from './harness.ts';

afterEach(cleanUp);
const [first = '', second = '', third = '', fourth = ''] = PEOPLE;

/** 5 日暮らした町。事業には経営者がいて、注文も出ている。 */
const town = () => {
  const { state } = lived('town', 5);
  return structuredClone(state) as ShardState;
};

describe('what a person sees', () => {
  it('is their own things, and the business they manage', () => {
    const state = town();
    const view = look(state, rules, second);
    const acc = state.people.persons[second]?.acc ?? '';
    expect(view.me).toMatchObject({ id: second, hunger: 0, money: state.ledger.balances[acc]?.NAT, plan: { substitute: false } });
    expect(view.businesses.map((b) => [b.id, b.kind, b.parcels])).toEqual([['org_20001', 'bakery', 0]]);
    expect(view.businesses[0]?.stock.wheat).toBeGreaterThan(0);
    expect(look(state, rules, first).businesses).toMatchObject([{ kind: 'farm', parcels: 10, crops: 10 }]);
    expect(look(state, rules, fourth).businesses).toEqual([]);
  });

  it('tells the substitute from a plan of their own, and bare land from a crop', () => {
    const state = town();
    Object.assign(state.plans.seats[second] ?? {}, { substitute: true });
    expect(look(state, rules, second).me.plan.substitute).toBe(true);
    const field = Object.values(state.land.parcels).find((p) => p.holder === 'org_10001' && p.crop);
    Object.assign(field ?? {}, { crop: null });
    expect(look(state, rules, first).businesses).toMatchObject([{ parcels: 10, crops: 9 }]);
  });

  it('is public for the rest', () => {
    const state = town();
    const view = look(state, rules, fourth);
    expect(view).toMatchObject({ day: 5, now: 7200, tomorrow: { day_of_season: 7 }, population: 30, minimum_wage: 0n });
    Object.assign(state.gov.values ?? {}, { minimum_hourly_wage: 120n });
    expect(look(state, rules, fourth).minimum_wage).toBe(120n);
    expect(view.orgs).toEqual([
      { id: 'org_10001', kind: 'farm', manager: first },
      { id: 'org_20001', kind: 'bakery', manager: second },
      { id: 'org_30001', kind: 'quarry', manager: third },
    ]);
    expect(view.price).toEqual({ wheat: state.market.goods.wheat?.ref.price, bread: state.market.goods.bread?.ref.price, material: state.market.goods.material?.ref.price });
  });

  it('does not change with what others have, want, plan or suffer', () => {
    const state = town();
    const before = look(state, rules, fourth);
    const mine = state.people.persons[fourth]?.acc;
    for (const [acc, balance] of Object.entries(state.ledger.balances)) if (acc !== mine) for (const asset of Object.keys(balance)) balance[asset] = 7n;
    for (const h of Object.values(state.ledger.holds)) if (h.acc !== mine) Object.assign(h, { left: 1n });
    for (const o of Object.values(state.market.orders)) if (o.owner !== fourth) Object.assign(o, { left: 99, limit: 1n });
    for (const p of Object.values(state.people.persons)) if (p.id !== fourth) p.hunger = 5;
    for (const id of Object.keys(state.plans.seats)) if (id !== fourth) delete state.plans.seats[id];
    expect(look(state, rules, fourth)).toEqual(before);
    expect(look(state, rules, fourth).me.orders.every((o) => o.owner === fourth)).toBe(true);
    expect(look(state, rules, second).businesses).not.toEqual([]);
  });

  it('leaves out what is held from what is free', () => {
    const refused: string[] = [];
    const play = found({
      refused: (_, { type }, code, message) => refused.push(`${type} ${code} ${message}`),
      agents: [{ person_id: first, every: 9999, first: 4, act: () => [{ type: 'market.place', payload: { orders: [{ market: 'wheat', side: 'buy', price: '200', qty: 3 }, { market: 'bread', side: 'sell', price: '210', qty: 1 }] } }] }],
    });
    play.next();
    expect(refused).toEqual([]);
    const { me } = look(play.shard.state, rules, first);
    expect(me.money - me.free_money).toBe(600n);
    expect(me.stock.bread - me.free_stock.bread).toBe(1);
    expect(me.free_stock.wheat).toBe(me.stock.wheat);
    expect(me.orders).toHaveLength(2);
  });

  it('shows an election: who stands, and whether my vote is still to come', () => {
    const play = found();
    play.next();
    const seen = () => look(play.shard.state, rules, fourth).elections;
    while (seen().length === 0 && play.now < 5 * 1440) play.next();
    const elections = seen();
    expect(elections.map((e) => e.org_id)).toEqual(['org_10001', 'org_20001', 'org_30001']);
    expect(elections.every((e) => e.may_vote && !e.runoff)).toBe(true);
    const state = structuredClone(play.shard.state) as ShardState;
    const meeting = state.orgs.meetings[elections[0]?.meeting_id ?? ''];
    if (meeting?.motion.topic !== 'elect_manager') throw new Error('no election');
    const change = (more: object) => look({ ...state, orgs: { ...state.orgs, meetings: { m: { ...meeting, ...more } } } }, rules, fourth).elections[0];
    expect(change({ votes: { [fourth]: second } })?.may_vote).toBe(false);
    expect(change({ votes: { [first]: second } })?.may_vote).toBe(true);
    expect(change({ excluded: [fourth] })?.may_vote).toBe(false);
    expect(change({ roll: {} })?.may_vote).toBe(false);
    expect(change({ reopened: 1 })?.runoff).toBe(true);
    expect(change({ motion: { ...meeting.motion, candidates: ['per_100001', 'per_20001'] } })?.candidates).toEqual(['per_20001', 'per_100001']);
    expect(change({ motion: { topic: 'payout' } })).toBeUndefined();
  });

  it('is nothing for somebody who is not there', () => {
    expect(() => look(found().shard.state, rules, 'per_990001')).toThrow('there is no per_990001');
  });

  it('knows who plans a plan that begins tomorrow, and does not count the dead', () => {
    const state = town();
    const seat = state.plans.seats[fourth];
    if (!seat?.current) throw new Error('no plan');
    Object.assign(seat, { next: { ...seat.current, valid_until_day: 77 } });
    expect(look(state, rules, fourth).me.plan.until_day).toBe(77);
    Object.assign(state.people.persons[first] ?? {}, { died: { day: 3, cause: 'old_age' } });
    expect(look(state, rules, fourth).population).toBe(29);
  });
});
