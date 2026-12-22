import { describe, expect, it } from 'vitest';
import {
  CONTACT_UNITS_PER_MINUTE,
  closeness,
  closenessTier,
  closestPeople,
  dayContacts,
  fade,
  newPromiseRecord,
  promiseScore,
  promiseView,
  promiseWeight,
  reputation,
  settlePromises,
  updateBook,
  type Contact,
  type PromiseResult,
  type RelationBook,
} from '../src/index.ts';
import { human, sum } from './helpers.ts';

const empty: RelationBook = { friends: [], family: [] };
const talk = (other: string, minutes: number, group = 1): Contact => ({ other, minutes, group, kind: 'talk' });
const id = (n: number): string => `p${String(n).padStart(4, '0')}`;

/** 毎日 minutes 分話した時の、日の終わりの親しさ。 */
function daily(minutes: number, days: number): number[] {
  let book = empty;
  return Array.from({ length: days }, (_, d) => {
    book = updateBook(book, [talk('a', minutes)], d, human);
    return book.friends[0]?.s ?? 0;
  });
}
const firstDay = (xs: number[], s: number): number => xs.findIndex((x) => x >= s) + 1;

describe('closeness', () => {
  it('60 minutes a day: tiers on days 34, 68, 114; 30 minutes: day 256; 15 minutes stops', () => {
    const hour = daily(60, 200);
    expect([3400, 5200, 6300].map((s) => firstDay(hour, s))).toEqual([34, 68, 114]);
    expect(firstDay(daily(30, 400), 5200)).toBe(256);
    expect(Math.max(...daily(15, 5000))).toBe(3651);
    expect([0, 3399, 3400, 5200, 6300, 10000].map((s) => closenessTier(s, human))).toEqual([0, 0, 1, 2, 3, 3]);
  });

  it('fades by half in 120 days for friends, 480 for family', () => {
    const r = { other: 'a', s: 6300, last_day: 0 };
    expect([closeness(r, 'friend', 120, human), closeness(r, 'family', 120, human)]).toEqual([3150, 5297]);
    expect(fade(10000, 120 * 32, 120, human)).toBe(0);
    expect(fade(10000, 0, 120, human)).toBe(10000);
    for (let d = 1; d < 2000; d++) expect(fade(10000, d, 120, human)).toBeLessThanOrEqual(fade(10000, d - 1, 120, human));
    // 小さい値も急には消えない: 1 が 0 になるのは次の日、100 が 0 になるのは半減 6 回の後。
    expect(fade(100, 720, 120, human)).toBe(1);
  });

  it('only people met today are touched', () => {
    const book = updateBook(empty, [talk('a', 60), talk('b', 60)], 0, human);
    const next = updateBook(book, [talk('b', 60)], 50, human);
    expect(next.friends[0]).toBe(book.friends[0]);
    expect(next.friends[1]?.last_day).toBe(50);
  });

  it('family stays in its own list', () => {
    const book: RelationBook = { friends: [], family: [{ other: 'm', s: 5000, last_day: 0 }] };
    const next = updateBook(book, [talk('m', 60)], 1, human);
    expect(next.friends).toEqual([]);
    expect(next.family[0]?.s).toBeGreaterThan(5000);
  });
});

describe('contacts of a day', () => {
  const minutes = (cs: Contact[]): number => sum(dayContacts(cs, human).map((c) => c.units)) / CONTACT_UNITS_PER_MINUTE;

  it('talking to 8 people at once is not more than talking to one', () => {
    expect(minutes(Array.from({ length: 8 }, (_, i) => talk(id(i), 80, 8)))).toBe(80);
    expect(minutes([talk('a', 80)])).toBe(80);
  });

  it('limits: 120 minutes a pair, 8 pairs, 480 minutes', () => {
    expect(minutes([talk('a', 500)])).toBe(120);
    expect(minutes(Array.from({ length: 20 }, (_, i) => talk(id(i), 10)))).toBe(80);
    expect(minutes(Array.from({ length: 8 }, (_, i) => talk(id(i), 120)))).toBe(480);
    expect(minutes([{ ...talk('a', 120), kind: 'copresence' }])).toBe(30);
  });

  it('splitting and order change nothing', () => {
    const many = Array.from({ length: 6 }, () => talk('a', 10));
    expect(dayContacts(many, human)).toEqual(dayContacts([talk('a', 60)], human));
    const cs = Array.from({ length: 12 }, (_, i) => talk(id(i), 30));
    expect(dayContacts([...cs].reverse(), human)).toEqual(dayContacts(cs, human));
  });
});

describe('list limits', () => {
  it('keeps 150 friends: weakest, then oldest, then largest id goes', () => {
    const friends = Array.from({ length: 150 }, (_, i) => ({ other: id(i), s: 5000, last_day: 10 }));
    friends[7] = { other: id(7), s: 0, last_day: 10 };
    const next = updateBook({ friends, family: [] }, [talk('z', 60)], 10, human);
    expect(next.friends.length).toBe(150);
    expect(next.friends.some((r) => r.other === id(7))).toBe(false);
    const tied = friends.map((r) => ({ ...r, s: 5000 }));
    const after = updateBook({ friends: tied, family: [] }, [talk('z', 120)], 10, human);
    // 新しい相手がいちばん弱い時は、その人が載らない。
    expect(after.friends.some((r) => r.other === 'z')).toBe(false);
    const more = updateBook({ friends: [...tied, { other: 'y', s: 5000, last_day: 10 }], family: [] }, [], 10, human);
    expect(more.friends.some((r) => r.other === 'y')).toBe(false);
  });

  it('closest people come from both lists in a fixed order', () => {
    const book: RelationBook = {
      friends: [
        { other: 'b', s: 4000, last_day: 0 },
        { other: 'c', s: 6000, last_day: 0 },
      ],
      family: [{ other: 'a', s: 4000, last_day: 0 }],
    };
    expect(closestPeople(book, 2, 0, human).map((x) => x.other)).toEqual(['c', 'a']);
  });
});

describe('promises', () => {
  const base = 100n;
  const p = (contract_id: string, amount: number, outcome: PromiseResult['outcome'] = 'kept', related = false): PromiseResult => ({
    contract_id,
    amount: BigInt(amount),
    outcome,
    related,
  });

  it('weight grows with the amount, up to 4', () => {
    expect([99, 100, 199, 200, 400, 799, 800, 1000000].map((a) => promiseWeight(BigInt(a), base, human))).toEqual([0, 1, 1, 2, 3, 3, 4, 4]);
    expect(() => promiseWeight(1n, 0n, human)).toThrow();
  });

  it('100 pieces weigh the same as one contract', () => {
    const one = settlePromises(newPromiseRecord(0), [p('c', 400)], base, 0, human);
    const many = settlePromises(newPromiseRecord(0), Array.from({ length: 100 }, (_, i) => p(`c${i}`, 4)), base, 0, human);
    expect(many).toEqual(one);
    expect(one.kept_milli).toBe(3000);
    expect(() => settlePromises(newPromiseRecord(0), [p('c', 1), p('c', 1)], base, 0, human)).toThrow();
  });

  it('at most 4 in 120 days, kept and broken apart; related ones do not count', () => {
    let r = newPromiseRecord(0);
    for (let d = 0; d < 90; d++) r = settlePromises(r, [p(`c${d}`, 800)], base, d, human);
    expect(r.kept_milli).toBe(4000);
    r = settlePromises(r, [p('x', 800, 'broken')], base, 90, human);
    expect(r.broken_milli).toBe(4000);
    const later = settlePromises(r, [p('y', 800)], base, 120, human);
    expect(later.kept_milli).toBe(fade(fade(4000, 90, 120, human), 30, 120, human) + 4000);
    expect(settlePromises(r, [p('z', 800, 'kept', true)], base, 200, human)).toBe(r);
    const act = settlePromises(r, [p('q', 800, 'force_majeure')], base, 200, human);
    expect(act).toEqual({ ...r, force_majeure: 1 });
  });

  it('score: 5,000 without a record; ten kept and four broken give 6,666', () => {
    expect(promiseScore(0, 0, human)).toBe(5000);
    expect(promiseScore(10000, 4000, human)).toBe(6666);
    const r = settlePromises(newPromiseRecord(0), [p('c', 800)], base, 0, human);
    expect(promiseView(r, 120, human)).toEqual({ kept_milli: 2000, broken_milli: 0 });
  });

  it('reputation: a stranger tells nothing, one friend is capped', () => {
    const own = { kept_milli: 0, broken_milli: 0 };
    expect(reputation(own, [], human).score).toBe(5000);
    const loud = { s: 10000, kept_milli: 0, broken_milli: 90000 };
    expect(reputation(own, [loud], human)).toEqual({ kept_milli: 0, broken_milli: 4000, score: 2500, witnesses: 1 });
    expect(reputation(own, [{ ...loud, s: 0 }], human).score).toBe(5000);
    expect(() => reputation(own, Array(16).fill(loud), human)).toThrow();
  });
});
