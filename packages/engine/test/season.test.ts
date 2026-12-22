// だれも何もしない町の 1 季節（time.md §5.3）。暮らし・事業・町の代行を全部つないで回す。
// 見るのは、お金と予約がずれない事と、代行がその日の分だけ動く事。食べられた人の数は記録するだけで、
// 合格の線は決めない（0.10 の測り直しで決める）。
import { calendarOf, DAYS_PER_SEASON } from '@ai-nation/core';
import { EXT, NAT, qtyToAmt } from '@ai-nation/ledger';
import { expect, it } from 'vitest';
import { brokenInvariants, createRuntime, processNext, type Runtime } from '../src/index.ts';
import { at, DAY, options, rules, Script, townBody } from './harness.ts';

/** 日が替わった後に、前の日までの物が残っていれば名を返す。 */
const leftovers = ({ state }: Runtime, day: number): string[] => {
  const { market, labor, ledger } = state;
  const orders = Object.values(market.orders);
  const held = new Set(orders.flatMap((o) => [o.hold, ...o.more_holds]));
  return [
    ...orders.filter((o) => o.by !== 'hand' && (o.accepted_at < day * DAY || (o.origin && o.origin.day !== day))).map((o) => `order ${o.id}`),
    ...Object.values(labor.jobs).filter((o) => o.by !== 'hand' && o.job.start_day < day).map((o) => `job ${o.id}`),
    ...Object.entries(ledger.holds).filter(([id, h]) => h.purpose === 'order' && !held.has(id)).map(([id]) => `hold ${id}`),
  ];
};

it('だれも何もしない町が、1 季節を回る', () => {
  const s = new Script(townBody());
  const rt = createRuntime(options());
  const count: Record<string, number> = {};
  const byDay: string[] = [];
  let done = 0;
  const goTo = (minute: number): Record<string, number> => {
    const now: Record<string, number> = {};
    for (s.advance(minute); done < s.inputs.length; done++) {
      for (let more = true; more; ) {
        const step = processNext(rt, s.inputs[done] as (typeof s.inputs)[number]);
        for (const { type } of step.tx.events) now[type] = (now[type] ?? 0) + 1;
        more = step.more;
      }
    }
    for (const [type, n] of Object.entries(now)) count[type] = (count[type] ?? 0) + n;
    return now;
  };
  goTo(0);
  for (let day = 1; day <= DAYS_PER_SEASON; day++) {
    const now = goTo(at(day, 0));
    expect([day, brokenInvariants(rt)]).toEqual([day, []]);
    expect([day, leftovers(rt, day)]).toEqual([day, []]);
    expect(-(rt.state.ledger.balances[EXT.issue]?.[NAT] ?? 0n)).toBe(rules.economy.genesis.total_issue);
    const people = Object.values(rt.state.people.persons);
    const goods = (asset: string) => Object.entries(rt.state.ledger.balances).filter(([a]) => !a.startsWith('ext:')).flatMap(([, own]) => Object.entries(own)).reduce((n, [a, amt]) => (a.split(':')[0] === asset ? n + amt : n), 0n) / qtyToAmt(1);
    byDay.push([day - 1, people.length, now['person.ate@1'] ?? 0, now['person.meal_missed@1'] ?? 0, now['person.died@1'] ?? 0, Math.max(...people.map((p) => p.hunger)), now['contract.made@1'] ?? 0, now['wage.paid@1'] ?? 0, now['crop.harvested@1'] ?? 0, now['market.settled@1'] ?? 0, goods('wheat'), goods('bread'), goods('material')].join('\t'));
  }
  expect(calendarOf(DAYS_PER_SEASON).day_of_season).toBe(1);
  console.log(['day\talive\tate\tmissed\tdied\thunger\thired\twages\tharvest\tsettled\twheat\tbread\tmaterial', ...byDay].join('\n'));
  console.log(JSON.stringify(count));
}, 600_000);
