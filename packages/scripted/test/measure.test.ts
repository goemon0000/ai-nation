import { afterEach, describe, expect, it } from 'vitest';
import type { EventEnvelope } from '@ai-nation/core';
import type { ShardHost } from '@ai-nation/host';
import type { ShardState } from '@ai-nation/engine';
import { assetsOf, Diary, springNeed } from '../src/index.ts';
import { cleanUp, found, lived, PEOPLE, rules } from './harness.ts';

afterEach(cleanUp);
const [me = '', other = ''] = PEOPLE;

/** 町の状態に、好きな出来事だけを見せる。日が変わると 1 行になる。 */
const book = (change: (state: ShardState) => void = () => {}) => {
  const state = structuredClone(found().shard.state) as ShardState;
  change(state);
  const diary = new Diary(rules);
  let seq = 0;
  const show = (now: number, events: [type: string, data: object][] = []) => {
    const list = events.map(([type, data]) => ({ seq: ++seq, type, data, game_time: now })) as unknown as EventEnvelope[];
    diary.observe({ state, now, history: (after: number) => list.filter((e) => e.seq > after) } as unknown as ShardHost);
  };
  show(4);
  /** 1 日目に `events` が起きた時の行。 */
  const day = (events: [string, object][]) => {
    show(8, events);
    show(1440);
    const [row] = diary.days;
    if (!row) throw new Error('no day');
    return row;
  };
  return { state, diary, show, day };
};
const org = (kind: string, state: ShardState) => {
  const found = Object.values(state.orgs.orgs).find((o) => o.kind === kind);
  if (!found) throw new Error(`no ${kind}`);
  return found;
};

describe('the diary of a town', () => {
  it('has a row for every day, in which everybody ate or did not', () => {
    const { diary, state } = lived('none', 30);
    expect(diary.days.map((d) => d.day)).toEqual(Array.from({ length: 30 }, (_, i) => i));
    expect(diary.days.every((d) => d.alive === 30 && d.ate + d.missed === 30)).toBe(true);
    const sum = (of: (d: (typeof diary.days)[number]) => number) => diary.days.reduce((n, d) => n + of(d), 0);
    // economy-0.3-plan.md §1.1: 最初の季節は全員が毎日食べる。
    expect([sum((d) => d.ate), sum((d) => d.unpaid_new), sum((d) => d.died)]).toEqual([900, 0, 0]);
    expect(sum((d) => d.wages)).toBeGreaterThan(0);
    expect([...diary.people.values()].reduce((n, p) => n + p.days_worked, 0)).toBe(sum((d) => d.worked));
    const last = diary.days.at(-1);
    const acc = state.gov.town?.acc ?? '';
    expect(last?.town_money).toBe(Number(state.ledger.balances[acc]?.NAT));
    expect(last?.business_money).toEqual(Object.fromEntries(Object.values(state.orgs.orgs).map((o) => [o.kind, Number(state.ledger.balances[o.acc]?.NAT ?? 0n)])));
  });

  it('counts meals, and hunger in a row only until the next meal', () => {
    const { diary, show } = book();
    const missed = (person_id: string): [string, object] => ['person.meal_missed@1', { person_id }];
    show(8, [missed(me), missed(other)]);
    show(1440, [missed(me)]);
    show(2880, [['person.ate@1', { person_id: me }], missed(other)]);
    show(4320, [missed(me)]);
    expect(diary.days.map((d) => [d.ate, d.missed])).toEqual([[0, 3], [1, 1], [0, 1]]);
    expect(diary.people.get(me)).toMatchObject({ missed: 3, longest: 2 });
    expect(diary.people.get(other)).toMatchObject({ missed: 2, longest: 2 });
  });

  it('counts relief, and as an import only what came from outside', () => {
    const relief = (source: string, price: string | null): [string, object] => ['relief.allocated@1', { source, price }];
    expect(book().day([relief('emergency_import', '300'), relief('emergency_import', '310'), relief('town_stock', null), ['relief.shortfall@1', {}]]))
      .toMatchObject({ imported: 2, import_cost: 610, short: 1 });
  });

  it('counts wages, and a worker once a day', () => {
    const { diary, day } = book((state) => Object.assign(state.labor.unpaid, { a: { amount: 40n }, b: { amount: 2n } }));
    const paid = (person: string, gross: string, unpaid: string): [string, object] => ['wage.paid@1', { person, gross, unpaid }];
    expect(day([paid(me, '100', '0'), paid(me, '200', '30'), paid(other, '100', '0')])).toMatchObject({ wages: 370, unpaid_new: 30, unpaid_left: 42, worked: 2 });
    expect(diary.people.get(me)?.days_worked).toBe(1);
  });

  it('begins every day without workers', () => {
    const { diary, show } = book();
    show(8, [['wage.paid@1', { person: me, gross: '100', unpaid: '0' }]]);
    show(1440);
    show(2880);
    expect(diary.days.map((d) => d.worked)).toEqual([1, 0]);
    expect(diary.people.get(me)?.days_worked).toBe(1);
  });

  it('knows what everybody had at the start', () => {
    const { state, diary, show } = book();
    const acc = state.people.persons[me]?.acc ?? '';
    const before = assetsOf(state, rules, acc);
    expect(before).toBeGreaterThan(0);
    Object.assign(state.ledger.balances[acc] ?? {}, { NAT: 1_000_000n });
    show(1440);
    expect(diary.people.get(me)?.assets_start).toBe(before);
    expect(diary.people.get(me)?.assets).toBeGreaterThan(before);
  });

  it('counts the places nobody took when the work began, and which of them had no money', () => {
    const { state, day } = book();
    const farm = org('farm', state);
    const quarry = org('quarry', state);
    const money = Number(state.ledger.balances[farm.acc]?.NAT);
    // 4 コマで 1 時間。賃金は切り上げ。
    const opened = (id: string, employer: { id: string; acc: string }, wage: number, slots: number, openings: number): [string, object] =>
      ['job.opened@1', { id, job: { employer: employer.id, payer: employer.acc, hourly_wage: String(wage), slots, openings } }];
    const closed = (job_id: string, reason = 'started'): [string, object] => ['job.closed@1', { job_id, reason }];
    const made = (job_id: string): [string, object] => ['contract.made@1', { contract: { job_id } }];
    expect(day([
      opened('paid', farm, money, 4, 3), made('paid'), closed('paid'),
      opened('dear', farm, money, 5, 4), made('dear'), closed('dear'),
      opened('stone', quarry, 10 ** 9, 4, 7), closed('stone'),
      opened('gone', farm, 10 ** 9, 4, 9), closed('gone', 'withdrawn'), closed('gone'),
    ])).toMatchObject({ unfilled: 2 + 3 + 7, unfunded: 3 + 7, unfunded_food: 3 });
  });

  it('rounds the wage of a part of an hour up, and pays the work of a programme from what is set aside for it', () => {
    const { state, day } = book();
    const farm = org('farm', state);
    const money = Number(state.ledger.balances[farm.acc]?.NAT);
    Object.assign(state.ledger.holds, { programme: { acc: 'gov_10001', left: 100n } });
    const one = (id: string, payer: string, hourly: number, slots: number): [string, object][] => [
      ['job.opened@1', { id, job: { employer: farm.id, payer, hourly_wage: String(hourly), slots, openings: 1 } }],
      ['job.closed@1', { job_id: id, reason: 'started' }],
    ];
    // 1 コマ = 1/4 時間で、持ち金より 1/4 だけ高い。組んだ事業の残りは 100。
    expect(day([...one('a', farm.acc, money * 4 + 1, 1), ...one('b', 'programme', 100, 4)])).toMatchObject({ unfilled: 2, unfunded: 1 });
  });

  it('counts shifts that fell for want of money, and no others', () => {
    const { state, day } = book();
    const dropped = (reason: string, kind: string): [string, object] => ['shift.dropped@1', { reason, employer: org(kind, state).id }];
    expect(day([dropped('no_funds', 'bakery'), dropped('no_funds', 'quarry'), dropped('late', 'bakery')])).toMatchObject({ dropped_no_funds: 2, unfunded_food: 1 });
  });

  it('follows the orders of people to what they got, and the trade of the town and the merchant', () => {
    const { state, diary, day } = book();
    const merchant = state.market.merchant?.id ?? '';
    expect(merchant).not.toBe('');
    const placed = (id: string, owner: string, side: string, market: string, left: number): [string, object] => ['market.order_placed@1', { order: { id, owner, side, market, left } }];
    const fill = (order_id: string, owner: string, side: string, qty: number) => ({ order_id, owner, side, qty });
    const row = day([
      placed('o1', me, 'buy', 'bread', 5),
      placed('o2', 'gov_10001', 'buy', 'bread', 8),
      placed('o3', 'gov_10001', 'sell', 'bread', 80),
      placed('o4', 'gov_10001', 'buy', 'wheat', 90),
      ['market.settled@1', { good: 'bread', fills: [fill('o1', me, 'buy', 3), fill('o2', 'gov_10001', 'buy', 6), fill('o3', 'gov_10001', 'sell', 2), fill('m1', merchant, 'sell', 7)] }],
      ['market.settled@1', { good: 'wheat', fills: [fill('o4', 'gov_10001', 'buy', 50), fill('m2', merchant, 'sell', 50)] }],
    ]);
    expect(row).toMatchObject({ volume: { bread: 9, wheat: 50, material: 0 }, merchant: { bread: 7, wheat: 50, material: 0 }, town_bread_ordered: 8, town_bread_bought: 6 });
    expect(diary.people.get(me)).toMatchObject({ ordered: 5, filled: 3 });
    expect(diary.people.has('gov_10001')).toBe(false);
  });

  it('weighs the harvest without its seed, and counts old bread, held or not', () => {
    const lots = [{ asset: 'bread:1', free: '3', held: [{ amt: '2' }, { amt: '1' }] }, { asset: 'wheat', free: '50', held: [] }];
    expect(book().day([
      ['crop.harvested@1', { ledger: [{ op: 'post', asset: 'wheat', legs: [['ext:produce', '-150'], ['acc_1', '150']] }, { op: 'hold', asset: 'wheat', amt: '15' }, { op: 'post', asset: 'NAT', legs: [['a', '-7'], ['b', '7']] }] }],
      ['goods.spoiled@1', { owner: org('bakery', found().shard.state as ShardState).id, lots }],
      ['goods.spoiled@1', { owner: 'gov_10001', lots }],
    ])).toMatchObject({ harvest_kg: 150, spoiled_bread: 12, town_bread_spoiled: 6 });
  });

  it('writes down who died, and leaves them out of the living', () => {
    const { state, diary, show } = book();
    show(8, [['person.died@1', { person_id: me, day: 0 }]]);
    Object.assign(state.people.persons[me] ?? {}, { died: { day: 0, cause: 'old_age' } });
    show(1440);
    expect(diary.days[0]).toMatchObject({ died: 1, alive: 29 });
    expect(diary.people.get(me)?.died).toBe(0);
  });

  it('sees at 0:00 how much wheat the bakery wanted and could not pay for', () => {
    const { state, diary, show } = book((s) => delete s.plans.seats[org('bakery', s).id]);
    const bakery = org('bakery', state);
    for (const asset of Object.keys(state.ledger.balances[bakery.acc] ?? {})) if (asset.startsWith('wheat')) Object.assign(state.ledger.balances[bakery.acc] ?? {}, { [asset]: 0n });
    show(1440, [['market.order_placed@1', { order: { id: 'o', owner: bakery.id, side: 'buy', market: 'wheat', left: 10 } }]]);
    show(2880, [['market.order_placed@1', { order: { id: 'p', owner: bakery.id, side: 'buy', market: 'wheat', left: 10_000 } }]]);
    Object.assign(state.ledger.balances[bakery.acc] ?? {}, { wheat: 5n });
    show(4320, [['market.settled@1', { good: 'wheat', fills: [{ order_id: 'p', owner: bakery.id, side: 'buy', qty: 5 }] }]]);
    show(5760);
    const all = diary.days[3]?.wheat_unaffordable ?? 0;
    expect(all).toBeGreaterThan(10);
    // 1 日目の分は 0 時に頼んだ 10 kg だけ足りる。2 日目は全部。3 日目の 0 時に届いた 5 kg は、頼む時にはまだ無かった。
    expect(diary.days.map((d) => d.wheat_unaffordable)).toEqual([0, all - 10, 0, all]);
  });

  it('does not judge the wheat of a bakery that has a plan', () => {
    const { state, diary, show } = book();
    const bakery = org('bakery', state);
    for (const asset of Object.keys(state.ledger.balances[bakery.acc] ?? {})) if (asset.startsWith('wheat')) Object.assign(state.ledger.balances[bakery.acc] ?? {}, { [asset]: 0n });
    const wanted = (current: object | null) => Object.assign(state.plans.seats, { [bakery.id]: { current } });
    wanted({});
    show(1440);
    wanted(null);
    show(2880);
    show(4320);
    expect(diary.days.map((d) => d.wheat_unaffordable > 0)).toEqual([false, false, true]);
  });

  it('must not skip a day', () => {
    const { show } = book();
    expect(() => show(2880)).toThrow('the diary was not kept between day 0 and day 2');
  });
});

describe('what somebody has', () => {
  it('is their money and their goods at the reference prices', () => {
    const { state } = book();
    const acc = state.people.persons[me]?.acc ?? '';
    state.ledger.balances[acc] = { NAT: 1000n, 'wheat': 2n };
    state.market.goods.wheat = { ...state.market.goods.wheat, ref: { ...state.market.goods.wheat?.ref, price: 170n } } as never;
    expect(assetsOf(state, rules, acc)).toBe(1340);
  });
});

it('the need of a spring is bread for all and seed', () => {
  // 30 人 × 1 個 × 1 kg × 30 日 ＋ 10 枚 × 15 kg
  expect(springNeed(rules, 30, 10)).toBe(1050);
  expect(springNeed(rules, 0, 2)).toBe(30);
});
