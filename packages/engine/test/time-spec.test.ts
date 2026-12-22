// time.md §10 の 14 件の置き場。1 件ずつの例は持ち主の試験にあり、名前に（§10-n）が付く。
// ここでは、本物の部品だけの町と人の世界で、手をでたらめに混ぜて何日も回す（7・8・9 と、3 の重なり）。
import { readdirSync, readFileSync } from 'node:fs';
import { EXT, goodOf, NAT } from '@ai-nation/ledger';
import { describe, expect, it } from 'vitest';
import { brokenInvariants, createRuntime, processNext, type EngineTransaction, type GenesisBody, type Runtime } from '../src/index.ts';
import { acc, at, crashEverywhere, DAY, options, per, replayOnly, rules, Script, townBody, type PersonInput, type Run } from './harness.ts';

/** 種から決まる 0 以上 n 未満の整数（mulberry32）。試験の台本を作るだけで、エンジンの抽選とは別。 */
const dice = (seed: number) => {
  let a = seed >>> 0;
  return (n: number): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
};

/** 入力を足すたびに処理して、今の状態を見ながら次の手を決められる台本。 */
class Live extends Script {
  readonly rt: Runtime;
  readonly txs: EngineTransaction[] = [];
  private done = 0;
  private readonly each: (rt: Runtime, tx: EngineTransaction) => void;
  constructor(start: PersonInput[] | GenesisBody, each: (rt: Runtime, tx: EngineTransaction) => void = () => {}) {
    super(start);
    this.rt = createRuntime(options());
    this.each = each;
    this.catchUp();
  }
  catchUp(): void {
    for (; this.done < this.inputs.length; this.done++) {
      for (let more = true; more; ) {
        const step = processNext(this.rt, this.inputs[this.done] as (typeof this.inputs)[number]);
        this.txs.push(step.tx);
        this.each(this.rt, step.tx);
        more = step.more;
      }
    }
  }
  go(to: number): this {
    this.advance(to).catchUp();
    return this;
  }
  /** 出した手の結果の符号。 */
  try(person: number, type: string, payload: object): string {
    this.command(person, type, payload).catchUp();
    return this.txs.at(-1)?.result?.error?.code ?? 'ok';
  }
  result(): Run {
    return { rt: this.rt, txs: this.txs, events: this.txs.flatMap((t) => t.events), results: [] };
  }
}

const GOODS = ['wheat', 'bread', 'material'] as const;
const BASE = { wheat: 150, bread: 200, material: 120 };
type Count = Record<string, number>;

/** 1 人が 1 つ、でたらめな手を出す。通る手も断られる手もある。 */
function anyMove(s: Live, roll: (n: number) => number, population: number, count: Count): void {
  const { market, labor, plans, gov, orgs } = s.rt.state;
  const n = roll(population) + 1;
  const me = per(n);
  const pick = <T>(all: readonly T[]): T | undefined => all[roll(Math.max(all.length, 1))];
  const mine = Object.values(market.orders).filter((o) => o.owner === me).map((o) => o.id);
  const good = GOODS[roll(3)] as (typeof GOODS)[number];
  const price = `${Math.floor((BASE[good] * (70 + roll(70))) / 100)}`;
  const day = Math.floor(s.now / DAY);
  const move = ((): [string, object] | null => {
    switch (roll(24)) {
      case 0:
      case 1:
      case 2:
        return ['market.place', { orders: [{ market: good, side: roll(2) ? 'buy' : 'sell', price, qty: 1 + roll(4), days: 1 + roll(3) }] }];
      case 3:
      case 4:
      case 5: {
        const id = pick(mine);
        return id === undefined ? null : ['market.replace', { orders: [{ order_id: id, price, qty: 1 + roll(5) }] }];
      }
      case 6: {
        const id = pick(mine);
        return id === undefined ? null : ['market.cancel', { order_ids: [id] }];
      }
      case 7:
        return ['person.eat', {}];
      case 8:
        return ['job.offer', { work: 'help', hourly_wage: `${40 + roll(60)}`, start_day: day + roll(2), start_minute: roll(23) * 60, slots: 1 + roll(16), days: 1 + roll(3), openings: 1 + roll(2) }];
      case 9: {
        const job = pick(Object.keys(labor.jobs));
        return ['job.apply', { applications: [...(job ? [{ job_id: job }] : []), { wish: {} }] }];
      }
      case 10: {
        const job = pick(Object.values(labor.jobs));
        return job ? ['job.withdraw', { job_id: job.id }] : null;
      }
      case 11:
      case 12: {
        const step = roll(3)
          ? { do: roll(2) ? 'buy' : 'sell', good, limit_price: price }
          : { do: 'offer_job', work: 'help', hourly_wage: `${40 + roll(60)}`, slots: 1 + roll(16), openings: 1, days: 1, start_minute: roll(23) * 60 };
        const amount = step.do === 'buy' ? { amount: { qty_per_day: 1 + roll(4) } } : step.do === 'sell' ? { qty_per_day: 1 + roll(4), keep: roll(3) } : {};
        const guards = [{ when: { if: 'cash_below', amount: `${1000 + roll(4000)}` }, then: ['notify', 'pause_buys', 'pause_sells', 'fallback'][roll(4)] }];
        return ['plan.set', { valid_until_day: day + 1 + roll(3), min_cash: '0', steps: [{ ...step, ...amount }], guards }];
      }
      case 13:
        return roll(3) ? null : ['plan.cancel', {}];
      case 14: {
        const task = pick(Object.values(plans.tasks).filter((t) => t.status === 'open' && t.person === me));
        return task ? ['task.answer', { task_id: task.id, choice: pick(task.options) }] : null;
      }
      case 15:
        return ['gov.propose', { body: { kind: 'law', change: { topic: 'sales_tax_bp', value: 100 * roll(6) } } }];
      case 16: {
        const bill = pick(Object.keys(gov.bills));
        return bill === undefined ? null : ['gov.vote', { bill_id: bill, vote: pick(['yes', 'no', 'abstain']) }];
      }
      case 17: {
        const org_id = pick(Object.keys(orgs.orgs));
        return roll(3) ? ['org.stand', { org_id }] : ['org.nominate', { org_id, person: per(roll(population) + 1) }];
      }
      case 18:
      case 19: {
        const m = pick(Object.values(orgs.meetings));
        if (!m) return null;
        const answers = m.motion.topic === 'elect_manager' ? m.motion.candidates : ['yes', 'yes', 'no'];
        return ['org.vote', { meeting_id: m.id, vote: pick([...answers, 'abstain']) }];
      }
      case 20: {
        const org = pick(Object.values(orgs.orgs));
        const motions = [
          { topic: 'dismiss_manager' },
          { topic: 'pay_cap', amount: `${50 + roll(200)}` },
          { topic: 'liquidate' },
          { topic: 'issue_shares', shares: 1 + roll(500), price: `${1 + roll(20_000)}`, hours: 30 + roll(30) },
        ];
        return ['org.propose', { org_id: org?.id, motion: pick(motions) }];
      }
      case 21: {
        const p = pick(Object.keys(orgs.petitions));
        const x = pick(Object.values(orgs.issues));
        if (x && roll(2)) return ['org.subscribe', { issue_id: x.id, shares: 1 + roll(3) }];
        return p === undefined ? null : ['org.support', { petition_id: p }];
      }
      case 22: {
        const o = pick(Object.values(orgs.offers).filter((x) => x.to === me));
        if (o) return ['org.accept_shares', { org_id: o.org_id, from: o.from, shares: o.shares, price: `${o.price}` }];
        return ['org.offer_shares', { org_id: pick(Object.keys(orgs.orgs)), to: per(roll(population) + 1), shares: 1 + roll(5), price: `${roll(3000)}` }];
      }
      default: {
        const c = pick(Object.values(labor.contracts).filter((x) => x.person === me || x.employer === me));
        return c ? [c.person === me ? 'job.quit' : 'job.dismiss', { contract_id: c.id }] : null;
      }
    }
  })();
  if (!move) return;
  const code = s.try(n, ...move);
  const key = code === 'ok' ? move[0] : 'refused';
  count[key] = (count[key] ?? 0) + 1;
}

/** `days` 日の間、板寄せの直前と直後に手を集めて出す。 */
function storm(s: Live, seed: number, days: number, population: number, moves: number): Count {
  const roll = dice(seed);
  const count: Count = {};
  s.go(0);
  for (let hour = 0; hour < days * 24; hour++) {
    for (const minute of [hour * 60 + 1 + roll(29), hour * 60 + 59]) {
      s.go(minute);
      for (let k = roll(moves + 1); k > 0; k--) anyMove(s, roll, population, count);
    }
  }
  return count;
}

const sumOf = (rt: Runtime, pass: (account: string) => boolean, good: string): bigint =>
  Object.entries(rt.state.ledger.balances).reduce(
    (n, [a, held]) => (pass(a) ? n + Object.entries(held).reduce((m, [asset, q]) => (goodOf(asset) === good ? m + q : m), 0n) : n),
    0n,
  );
const inside = (rt: Runtime) => (a: string): boolean => rt.state.ledger.accounts[a]?.kind !== 'external';

/** 取引ごとに見る: 1 日 2 個は食べない。お金は増えも減りもしない。小麦は、動くだけの世界では同じ量。 */
function watch(still: readonly string[]) {
  const ate = new Set<string>();
  const first: Record<string, bigint> = {};
  return (rt: Runtime, tx: EngineTransaction): void => {
    for (const e of tx.events) {
      if (e.type !== 'person.ate@1') continue;
      const who = `${(e.data as any).person_id} on day ${Math.floor(e.game_time / DAY)}`;
      expect(ate.has(who), `${who} eats twice`).toBe(false);
      ate.add(who);
    }
    if (tx.game_time === 0) return;
    for (const good of still) {
      const now = sumOf(rt, inside(rt), good);
      expect(now, `${good} at transaction ${tx.tx_no}`).toBe((first[good] ??= now));
    }
  };
}

describe('でたらめな手が何日も続く', () => {
  const crowd: PersonInput[] = Array.from({ length: 8 }, (_, i) => ({
    nat: `${2000 + 500 * i}`,
    goods: { wheat: 5 + i, bread: i % 3 === 0 ? 0 : 4, material: 3 },
    meal_minute: 180 * i,
  }));

  it.each([1, 2, 3])('人だけの世界: 手が止まって期限が過ぎると、予約は 1 つも残らない（§10-7・§10-8・§10-9、種 %i）', (seed) => {
    const s = new Live(crowd, watch([NAT, 'wheat', 'material']));
    const count = storm(s, seed, 4, crowd.length, 5);
    // 場面が空振りしていないこと
    for (const type of ['market.place', 'market.replace', 'market.cancel', 'person.eat', 'job.offer', 'job.apply', 'plan.set', 'plan.cancel', 'task.answer', 'refused']) {
      expect(count[type], type).toBeGreaterThan(0);
    }
    const { events } = s.result();
    const seen = new Set(events.map((e) => e.type));
    for (const type of ['market.filled@1', 'market.change_applied@1', 'goods.spoiled@1']) expect(seen.has(type), type).toBe(true);
    // 求人は 3 日、注文は 7 日より先まで続かない
    s.go(at(12, 1));
    const { state } = s.rt;
    expect([state.market.changes, state.labor.contracts, state.labor.shifts, state.labor.jobs]).toEqual([{}, {}, {}, {}]);
    // 残るのは、計画の無い人が今日出したパンの買いと、その予約だけ
    const orders = Object.values(state.market.orders);
    expect(orders.filter((o) => o.by !== 'substitute' || o.origin?.step !== 'buy:bread' || o.expires_at !== at(13, 0))).toEqual([]);
    expect(Object.keys(state.ledger.holds)).toHaveLength(orders.length);
    expect(brokenInvariants(s.rt)).toEqual([]);
    // パン: 持っていた物 = 食べた + 腐った + 残り
    const had = crowd.reduce((n, p) => n + BigInt(p.goods?.bread ?? 0), 0n);
    const out = (a: string) => sumOf(s.rt, (x) => x === a, 'bread');
    expect(out(EXT.consume) + out(EXT.spoil) + sumOf(s.rt, inside(s.rt), 'bread')).toBe(had);
    replayOnly(s.result());
  }, 120_000);

  it.each([11, 12])('規則どおりの町: お金は発行した額のまま、不変条件が毎取引で成り立つ（§10-7・§10-9、種 %i）', (seed) => {
    const s = new Live(townBody(), watch([]));
    const issued = sumOf(s.rt, (a) => a === EXT.issue, NAT);
    const count = storm(s, seed, 3, rules.economy.genesis.population, 6);
    expect(count['market.place']).toBeGreaterThan(20);
    s.go(at(4, 0));
    expect(sumOf(s.rt, (a) => a === EXT.issue, NAT)).toBe(issued);
    expect(sumOf(s.rt, () => true, NAT)).toBe(0n);
    replayOnly(s.result());
  }, 120_000);

  it('全部の取引の後で止めても、続きは同じ（§10-3）', () => {
    const s = new Live(crowd.slice(0, 4));
    storm(s, 5, 1, 4, 4);
    s.go(at(1, 1));
    expect(crashEverywhere(s.inputs)).toBe(s.txs.length);
  }, 120_000);
});

describe('一覧', () => {
  /** まだ無い物と、置く段。 */
  const LATER: Record<number, string> = {
    4: '0.10: 全員が答えない 360 日。1 季節の試験（season.test.ts）はその手前',
    6: 'E4: 同じ action_id の再送は store が止める。エンジンとつないだ試験は host と一緒に',
    12: '0.10: 接続の頻度だけを変える（観察）',
  };
  it('14 件のどれも、試験の名前に番号があるか、後の段に入っている', () => {
    const here = new URL('.', import.meta.url);
    const found = new Set<number>();
    for (const file of readdirSync(here).filter((f) => f.endsWith('.test.ts'))) {
      for (const line of readFileSync(new URL(file, here), 'utf8').split('\n')) {
        if (!/^\s*(it|describe)(\.each)?[.(<[]/.test(line) && !/^\s*\]\)\(/.test(line)) continue;
        for (const [, n] of line.matchAll(/§10-(\d+)/g)) found.add(Number(n));
      }
    }
    const missing = Array.from({ length: 14 }, (_, i) => i + 1).filter((n) => !found.has(n));
    expect(missing).toEqual(Object.keys(LATER).map(Number));
  });
});
