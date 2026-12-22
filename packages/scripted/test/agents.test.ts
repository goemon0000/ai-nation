import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { calendarOf, MINUTES_PER_DAY } from '@ai-nation/core';
import { look, player, players, type Business, type Command, type View } from '../src/index.ts';
import { cleanUp, found, lived, PEOPLE, rules } from './harness.ts';

afterEach(cleanUp);
const DAY = MINUTES_PER_DAY;

describe('a town that is played', () => {
  it.each(['town', 'mixed'] as const)('%s: feeds everybody for a season, and nothing is refused', (society) => {
    const { diary, refused, state } = lived(society, 30);
    expect(refused).toEqual([]);
    expect(diary.days.map((d) => d.ate)).toEqual(Array(30).fill(30));
    expect(diary.days.reduce((n, d) => n + d.short + d.unpaid_new, 0)).toBe(0);
    expect(Object.values(state.orgs.orgs).map((o) => [o.kind, o.manager])).toEqual([['farm', PEOPLE[0]], ['bakery', PEOPLE[1]], ['quarry', PEOPLE[2]]]);
    expect(diary.days.reduce((n, d) => n + d.harvest_kg, 0)).toBeGreaterThan(1000);
    // どの事業も、代行でなく自分の計画で動く
    for (const o of Object.values(state.orgs.orgs)) expect(state.plans.seats[o.id]).toMatchObject({ substitute: false, current: { owner: o.id } });
  });

  it('who comes: all of them, a quarter less, or nobody', () => {
    expect(players('none', PEOPLE)).toEqual([]);
    expect(players('town', PEOPLE).map((a) => a.every)).toEqual(Array(30).fill(360));
    const mixed = players('mixed', PEOPLE);
    expect(mixed.slice(0, 4).map((a) => [a.person_id, a.every])).toEqual([[PEOPLE[0], 360], [PEOPLE[1], 1440], [PEOPLE[2], 10080], [PEOPLE[4], 360]]);
    expect(mixed).toHaveLength(23);
    expect(new Set(mixed.map((a) => a.first)).size).toBe(23);
  });
});

describe('what a script decides', () => {
  let base: View;
  beforeAll(() => {
    const play = found();
    play.next();
    base = look(play.shard.state, rules, PEOPLE[4] ?? '');
  });
  const at = (day: number): Partial<View> => ({ day, now: day * DAY + 600, tomorrow: calendarOf(day + 1) });
  const act = (more: Partial<View>, every = DAY, kind?: 'farm' | 'bakery' | 'quarry'): readonly Command[] => player(base.me.id, every, 0, kind).act({ ...base, elections: [], ...more });
  const planned = { until_day: 99, substitute: false };
  const me = (more: Partial<View['me']>): View['me'] => ({ ...base.me, plan: planned, ...more });
  const business = (kind: Business['kind'], more: Partial<Business> = {}): Business =>
    ({ ...base.me, id: 'org_1', kind, parcels: 10, crops: 0, plan: { until_day: null, substitute: true }, ...more });
  const stepsOf = (command: Command | undefined) => (command?.payload as { steps: Record<string, unknown>[] }).steps;
  const planOf = (b: Business, more: Partial<View> = {}, every = DAY) => {
    const commands = act({ me: me({}), businesses: [b], ...more }, every);
    expect(commands.length).toBeLessThanOrEqual(1);
    return commands[0];
  };

  it('makes a plan again before it is too late, and not earlier', () => {
    const until = (until_day: number | null, every: number) => act({ ...at(10), me: me({ plan: { until_day, substitute: false } }) }, every).map((c) => (c.payload as { valid_until_day: number }).valid_until_day);
    expect(until(null, DAY)).toEqual([24]);
    // 次に来るのは 11 日。11 日に作る計画は 12 日から働くので、11 日まである物では足りる
    expect(until(12, DAY)).toEqual([]);
    expect(until(11, DAY)).toEqual([24]);
    expect(until(17, 7 * DAY)).toEqual([24]);
    expect(until(18, 7 * DAY)).toEqual([]);
  });

  it('a household buys the bread it needs and asks for each trade', () => {
    const steps = stepsOf(act({ me: me({ plan: { until_day: null, substitute: false } }) })[0]);
    expect(steps[0]).toEqual({ do: 'buy', good: 'bread', amount: { target_stock: 2, max_qty_per_day: 2 }, limit_price: '240' });
    expect(steps.slice(1)).toEqual([{ do: 'apply_job', wish: { work: 'quarry' } }, { do: 'apply_job', wish: { work: 'farm' } }, { do: 'apply_job', wish: {} }]);
    const dear = act({ price: { ...base.price, bread: 290n }, me: me({ plan: { until_day: null, substitute: false } }) });
    expect(stepsOf(dear[0])[0]).toMatchObject({ limit_price: '300' });
  });

  it('a hungry person without bread buys one at any price, once', () => {
    const none = { wheat: 0, bread: 0, material: 0 };
    const hungry = { hunger: 1, stock: none, free_money: 300n, orders: [] };
    const order = { type: 'market.place', payload: { orders: [{ market: 'bread', side: 'buy', price: '300', qty: 1 }] } };
    expect(act({ me: me(hungry) })).toEqual([order]);
    expect(act({ me: me({ ...hungry, hunger: 0 }) })).toEqual([]);
    expect(act({ me: me({ ...hungry, stock: { ...none, bread: 1 } }) })).toEqual([]);
    expect(act({ me: me({ ...hungry, free_money: 299n }) })).toEqual([]);
    expect(act({ me: me({ ...hungry, orders: [{ by: 'hand', market: 'bread' }] as never }) })).toEqual([]);
    expect(act({ me: me({ ...hungry, orders: [{ by: 'plan', market: 'bread' }] as never }) })).toEqual([order]);
    expect(act({ me: me({ ...hungry, orders: [{ by: 'hand', market: 'wheat' }] as never }) })).toEqual([order]);
  });

  it('votes once, and stands for the business it wants', () => {
    const open = { meeting_id: 'mtg_1', org_id: 'org_10001', candidates: ['per_7', 'per_9'], runoff: false, may_vote: true };
    const run = (more: object, orgs: View['orgs'] = base.orgs.map((o) => ({ ...o, manager: null }))) => act({ me: me({}), orgs, elections: [{ ...open, ...more }] }, DAY, 'farm');
    const vote = { type: 'org.vote', payload: { meeting_id: 'mtg_1', vote: 'per_7' } };
    const stand = { type: 'org.stand', payload: { org_id: 'org_10001' } };
    expect(run({})).toEqual([stand, vote]);
    expect(run({ may_vote: false })).toEqual([stand]);
    expect(run({ runoff: true })).toEqual([vote]);
    expect(run({ candidates: [] })).toEqual([stand]);
    expect(run({ candidates: ['per_7', base.me.id] })).toEqual([vote]);
    expect(run({ org_id: 'org_20001' })).toEqual([vote]);
    expect(run({}, base.orgs.map((o) => ({ ...o, manager: 'per_7' })))).toEqual([vote]);
    expect(act({ me: me({}), orgs: base.orgs.map((o) => ({ ...o, manager: null })), elections: [open] })).toEqual([vote]);
  });

  it('a farm sows in its window, tends what grows, and keeps the seed', () => {
    const farm = (day: number, crops: number) => stepsOf(planOf(business('farm', { crops }), at(day)));
    const dos = (steps: Record<string, unknown>[]) => steps.map((s) => s.do);
    const teams = Array(4).fill('offer_job');
    expect(dos(farm(3, 10))).toEqual(['sow', 'tend', ...teams, 'sell', 'distribute']);
    expect(dos(farm(10, 10))).toEqual(['tend', ...teams, 'sell', 'distribute']);
    expect(dos(farm(10, 0))).toEqual(['sell', 'distribute']);
    expect(dos(farm(91, 0))).toEqual(['sell', 'distribute']); // 冬
    expect(farm(3, 0)[1]).toEqual({ do: 'tend', slots_per_day: 160 });
    const jobs = farm(3, 0).filter((s) => s.do === 'offer_job');
    expect(jobs.map((s) => s.openings)).toEqual([5, 5, 5, 5]);
    expect(jobs.map((s) => s.start_minute)).toEqual([420, 540, 660, 780]);
    expect(jobs[0]).toMatchObject({ work: 'farm', hourly_wage: '100', slots: 8, days: 7 });
    expect(farm(10, 0)[0]).toMatchObject({ qty_per_day: 50, keep: 150 });
    // 畑が無くても、残った小麦は売る
    expect(stepsOf(planOf(business('farm', { parcels: 0 }), at(10)))[0]).toMatchObject({ do: 'sell', qty_per_day: 1, keep: 0 });
  });

  it('only the plan of a farm ends with the season, and a bakery plans until the next visit', () => {
    const until = (kind: Business['kind'], day: number, until_day: number | null = null, every = DAY) =>
      (planOf(business(kind, { plan: { until_day, substitute: false } }), at(day), every)?.payload as { valid_until_day: number } | undefined)?.valid_until_day;
    expect(until('farm', 5)).toBe(19);
    expect(until('farm', 20)).toBe(29);
    expect(until('farm', 28)).toBe(29);
    expect(until('farm', 29)).toBe(43); // 明日から次の季節
    expect(until('farm', 28, 29)).toBeUndefined(); // これより先へは延びない
    expect(until('bakery', 5)).toBe(7);
    expect(until('bakery', 5, 7)).toBeUndefined();
    expect(until('bakery', 6, 7)).toBe(8);
    expect(until('bakery', 5, null, 7 * DAY)).toBe(13);
    expect(until('bakery', 28)).toBe(30);
    expect(until('quarry', 28)).toBe(42);
  });

  it('a bakery bakes less when bread is left', () => {
    const steps = (bread: number, more: Partial<View> = {}) => stepsOf(planOf(business('bakery', { stock: { wheat: 0, bread, material: 0 } }), { ...at(5), ...more }));
    const baked = (bread: number) => steps(bread).find((s) => s.do === 'produce')?.qty_per_day;
    expect([0, 30, 40, 59].map(baked)).toEqual([30, 30, 20, 1]);
    for (const much of [60, 75]) expect(steps(much).map((s) => s.do)).toEqual(['buy', 'sell', 'distribute']);
    expect(steps(0).filter((s) => s.do === 'offer_job').map((s) => [s.work, s.start_minute, s.openings])).toEqual([['bake', 240, 2], ['bake', 360, 2]]);
    expect(steps(50).filter((s) => s.do === 'offer_job').map((s) => s.openings)).toEqual([1, 1]);
    expect(steps(40).filter((s) => s.do === 'offer_job').map((s) => s.openings)).toEqual([2, 1]);
    expect(steps(59).filter((s) => s.do === 'offer_job').map((s) => s.openings)).toEqual([1]);
    expect(steps(0)[0]).toMatchObject({ good: 'wheat', amount: { target_stock: 90, max_qty_per_day: 90 }, limit_price: '165' });
    expect(steps(0).find((s) => s.do === 'sell')).toMatchObject({ good: 'bread', qty_per_day: 60, keep: 0, limit_price: '200' });
    expect(steps(0, { price: { ...base.price, wheat: 200n } }).find((s) => s.do === 'sell')).toMatchObject({ limit_price: '248' }); // 原価 225 の 1 割増し
  });

  it('a manager of two businesses plans both', () => {
    const plans = act({ ...at(5), me: me({}), businesses: [business('quarry'), business('farm', { id: 'org_2' })] });
    expect(plans.map((c) => (c.payload as { owner: string }).owner)).toEqual(['org_1', 'org_2']);
  });

  it('a quarry makes what the merchant takes', () => {
    expect(stepsOf(planOf(business('quarry'), { ...at(5), minimum_wage: 120n }))).toEqual([
      { do: 'produce', recipe: 'quarry', qty_per_day: 4 },
      { do: 'offer_job', work: 'quarry', hourly_wage: '120', slots: 8, openings: 2, days: 7, start_minute: 540 },
      { do: 'sell', good: 'material', qty_per_day: 4, keep: 0, limit_price: '150' },
      { do: 'distribute', payout_bp: rules.time.proxy.payout_bp },
    ]);
  });
});
