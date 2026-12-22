// 勤務の先: 産出・種まき・世話・建設（経済 §5〜§6、time.md §5.1・§8・§9、human-model.md §4）。規則どおりの町で見る。
import './no-substitute.ts';
import { EXT, NAT, qtyToAmt } from '@ai-nation/ledger';
import { harvestYield } from '@ai-nation/rules';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { contractOf, endWork, shiftOf, skipShift } from '../src/flows/shared/labor.ts';
import { finishShift } from '../src/flows/shared/work.ts';
import { brokenInvariants, engineParts } from '../src/index.ts';
import { accept, defineCommand, type Ctx, type Flow } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import { cutShift, openJob } from '../src/state/labor.ts';
import { leaseParcel, sow } from '../src/state/land.ts';
import { orgs } from '../src/state/orgs.ts';
import { people } from '../src/state/people.ts';
import { addFacility, startConstruction } from '../src/state/production.ts';
import { advanceShapes, at, crashEverywhere, options, per, replayOnly, rules, run, Script, townBody, type Run } from './harness.ts';

const [FARM, BAKERY, QUARRY] = ['org_10001', 'org_20001', 'org_30001'] as const;
type Business = typeof FARM | typeof BAKERY | typeof QUARRY;
/** 経営者。選ぶ総会がまだ無いので、試験用の命令で置く。 */
const MANAGER = { [FARM]: 1, [BAKERY]: 2, [QUARRY]: 3 };
const { bake, quarry, granary, farm } = rules.economy.production;

/** 町の人数。 */
const PEOPLE = 30;

const accountOf = (ctx: Ctx, owner: string): string => ctx.ledger.accountOf(owner) as string;
const acts: Record<string, (ctx: Ctx, p: any) => void> = {
  managers: (ctx) => ctx.emit({ type: 'test.managers@1', visibility: 'admin', data: {} }),
  goods: (ctx, { to, goods }) => {
    const ledger = Object.entries(goods as Record<string, number>).flatMap(([asset, n]) =>
      (to as string[]).map((owner) => ({
        op: 'post' as const,
        asset,
        legs: [[EXT.produce, `-${qtyToAmt(n)}`], [accountOf(ctx, owner), `${qtyToAmt(n)}`]] as [string, string][],
      })),
    );
    ctx.emit({ type: 'test.noted@1', visibility: 'admin', data: {}, ledger });
  },
  facility: (ctx, { owner, kind }) => void addFacility(ctx, owner, kind),
  lease: (ctx, { parcels, holder }) => (parcels as string[]).forEach((p) => leaseParcel(ctx, p, holder)),
  sow: (ctx, { parcel, day }) => expect(sow(ctx, parcel, day)).toBe(true),
  build: (ctx, { owner, at: minute }) => void startConstruction(ctx, owner, 'granary', minute),
  leave: (ctx, { shift, worked }) => {
    const s = shiftOf(ctx, shift);
    finishShift(ctx, s, worked, { cancel: [s.no] });
  },
  cut: (ctx, { shift, slots }) => cutShift(ctx, shiftOf(ctx, shift), slots, 'hunger'),
  /** 計画（E3）が出す求人。 */
  planned: (ctx, { employer, work, step }) => {
    const job = { employer, payer: accountOf(ctx, employer), rule: 'lottery', public_works: false, place: employer, hourly_wage: 4n, slots: 16, openings: 1, start_day: 0, days: 2, start_minute: 540 } as const;
    openJob(ctx, { job, work, by: 'plan', origin: { owner: employer, step, day: 0 } }, null);
  },
  absent: (ctx, { shift }) => skipShift(ctx, shiftOf(ctx, shift), 'absent'),
  gone: (ctx, { contract }) => endWork(ctx, contractOf(ctx, contract), 'employer_gone'),
};
const tester: Flow = {
  name: 'tester',
  occurrences: {},
  commands: Object.fromEntries(
    Object.entries(acts).map(([name, act]) => [
      `test.${name}`,
      defineCommand(Type.Record(Type.String(), Type.Unknown()), {
        budget: 'action',
        check: () => accept(null),
        run: (ctx, _, cmd) => {
          act(ctx, cmd.payload);
        },
      }),
    ]),
  ),
};
const parts = engineParts();
const world = options({
  registry: buildRegistry({
    ...parts,
    modules: parts.modules.map((m) => {
      if (m === people) return { ...people, appliers: { ...people.appliers, 'test.noted@1': () => {} } };
      if (m !== orgs) return m;
      // 賃金がいくらでも、承認が要らないようにしておく（承認は authority.test.ts で見る）
      const approvals = [{ person: null, hourly_wage: 6000n, until_day: 9 }];
      const seat = (own: any): void => Object.entries(MANAGER).forEach(([org, n]) => Object.assign(own.orgs[org], { manager: per(n), approvals }));
      return { ...orgs, appliers: { ...orgs.appliers, 'test.managers@1': seat } };
    }) as typeof parts.modules,
    flows: [...parts.flows, tester],
  }),
});

const go = (s: Script): Run => run(s.inputs, world);
class Town extends Script {
  private jobs = 0;
  constructor() {
    super(townBody());
    this.advance(0).command(1, 'test.managers');
  }
  /** 今日の 9:00 から 4 時間を 1 日。`who` の人がこの求人だけに応募する。 */
  job(employer: Business, work: string, who: number[], more: object = {}): this {
    const offer = { employer, work, hourly_wage: '4', start_day: 0, start_minute: 540, slots: 16, days: 1, openings: who.length };
    this.command(MANAGER[employer], 'job.offer', { ...offer, ...more });
    const job_id = `job_${++this.jobs}0001`;
    for (const n of who) this.command(n, 'job.apply', { applications: [{ job_id }] });
    return this;
  }
  goods(owner: string, goods: object): this {
    return this.command(1, 'test.goods', { to: [owner], goods });
  }
  /** 毎日の 0:00 に、全員へその日のパンを 1 個ずつ配りながら進める。空腹で勤務が止まらないように。 */
  fed(from: number, until: number): this {
    const to = Array.from({ length: PEOPLE }, (_, i) => per(i + 1));
    for (let day = from; day <= until; day++) this.advance(at(day, 0)).command(1, 'test.goods', { to, goods: { [`bread:${day}`]: 1 } });
    return this;
  }
  leave(shift: string, worked: number): this {
    return this.command(1, 'test.leave', { shift, worked });
  }
}
const SHIFT = 'ctr_10001:0';
const stock = (r: Run, owner: string, asset: string): number => {
  const { accounts, balances } = r.rt.state.ledger;
  return Number(Object.keys(accounts).reduce((sum, id) => sum + (accounts[id]?.owner === owner ? (balances[id]?.[asset] ?? 0n) : 0n), 0n));
};
/** `owner` の、財の予約の残り。 */
const held = (r: Run, owner: string): [string, number][] =>
  Object.values(r.rt.state.ledger.holds)
    .filter((h) => h.asset !== NAT && r.rt.state.ledger.accounts[h.acc]?.owner === owner)
    .map((h) => [h.asset, Number(h.left)]);
const of = (r: Run, type: string): any[] => r.events.filter((e) => e.type === `${type}@1`).map((e) => e.data);
const own = (r: Run) => r.rt.state.production;
const facility = (r: Run, owner: string) => Object.values(own(r).facilities).filter((f) => f.owner === owner);
const crops = (r: Run) => Object.values(r.rt.state.land.parcels).map((p) => p.crop?.tended_slots ?? null);
const paid = (r: Run): string[] => of(r, 'wage.paid').map((d) => d.person);

describe('パン焼きと採石', () => {
  const baking = (wheat: object, who = [11], more = {}) => new Town().goods(BAKERY, wheat).job(BAKERY, 'bake', who, more);

  it('始まりに投入と設備を取り、終わりに枠の分のパンができる', () => {
    const s = baking({ 'wheat:bake': 10, wheat: 40 }).advance(at(0, 9));
    const busy = go(s);
    expect(held(busy, BAKERY)).toEqual([['wheat:bake', 10], ['wheat', 6]]);
    expect(own(busy).runs[SHIFT]).toMatchObject({ owner: BAKERY, recipe: 'bake_bread', qty: 16, day: 0, origin: null });
    expect([facility(busy, BAKERY)[0]?.today_qty, stock(busy, BAKERY, 'bread:0')]).toEqual([16, 0]);
    // 賃金の予約の後に始める
    const begun = busy.txs.find((t) => t.kind === 'shift.start')?.events.map((e) => e.type);
    expect(begun?.slice(0, 2)).toEqual(['shift.started@1', 'run.started@1']);

    const r = go(s.advance(at(0, 13)));
    expect([stock(r, BAKERY, 'bread:0'), stock(r, BAKERY, 'wheat:bake'), stock(r, BAKERY, 'wheat')]).toEqual([16, 0, 34]);
    expect([held(r, BAKERY), own(r).runs, stock(r, per(11), 'bread:0')]).toEqual([[], {}, 3]); // できた物は雇い主の物
    // 産出は勤務の終わりと賃金の間
    const over = r.txs.find((t) => t.kind === 'shift.end')?.events.map((e) => e.type);
    expect(over).toEqual(['shift.ended@1', 'run.finished@1', 'wage.paid@1', 'contract.ended@1']);
    expect(r.events.find((e) => e.type === 'run.finished@1')?.visibility).toBe(`org:${BAKERY}`);
  });

  it('小麦が足りなければある分だけ。無ければ何もできないが、時間の分の賃金は出る', () => {
    const r = go(baking({ wheat: 20 }, [11, 12, 13]).advance(at(0, 14)));
    expect(of(r, 'run.started').map((d) => d.qty)).toEqual([16, 4]);
    expect([stock(r, BAKERY, 'bread:0'), stock(r, BAKERY, 'wheat')]).toEqual([20, 0]);
    expect(paid(r).sort()).toEqual([per(11), per(12), per(13)]);
    expect(brokenInvariants(r.rt)).toEqual([]);
  });

  it('設備の 1 日の上限までしか作らず、翌日はまた作れる', () => {
    const s = baking({ wheat: 400 }, [11, 12, 13, 14], { slots: 32, days: 2 });
    expect(of(go(s.advance(at(0, 9))), 'run.started').map((d) => d.qty)).toEqual([32, 32, 32, bake.cap_per_oven_day - 96]);
    const r = go(s.advance(at(1, 18)));
    expect([stock(r, BAKERY, 'bread:0'), stock(r, BAKERY, 'bread:1'), stock(r, BAKERY, 'wheat')]).toEqual([100, 100, 200]);
  });

  it('設備が 2 つあれば、全部作れる方で、無ければ一番多く作れる方で作る', () => {
    const s = new Town().goods(BAKERY, { wheat: 400 }).command(1, 'test.facility', { owner: BAKERY, kind: 'oven' });
    s.job(BAKERY, 'bake', [11, 12, 13, 14, 15, 16, 17], { slots: 32 }).advance(at(0, 9));
    const [first, second] = facility(go(s), BAKERY).map((f) => f.id);
    expect(of(go(s), 'run.started').map((d) => [d.facility_id, d.qty])).toEqual([
      ...Array(3).fill([first, 32]), ...Array(3).fill([second, 32]), [first, 4],
    ]);
  });

  it('夜をまたぐ勤務は始まった日の上限に数え、終わった日のパンになる', () => {
    const r = go(baking({ wheat: 40 }, [11], { start_minute: 1320 }).advance(at(1, 3)));
    expect([stock(r, BAKERY, 'bread:0'), stock(r, BAKERY, 'bread:1')]).toEqual([0, 16]);
    expect(facility(r, BAKERY)[0]).toMatchObject({ today: 0, today_qty: 16 });
  });

  it('石は 4 枠で 1 個。1 個に満たない仕事は次の勤務へ持ち越す', () => {
    const s = new Town().job(QUARRY, 'quarry', [11]).advance(at(0, 13));
    expect([stock(go(s), QUARRY, 'material'), quarry.slots]).toEqual([4, 4]);
    s.job(QUARRY, 'quarry', [12, 13, 14], { start_minute: 900 }).advance(at(0, 15));
    s.leave('ctr_20001:0', 3);
    const part = go(s);
    expect([stock(part, QUARRY, 'material'), facility(part, QUARRY)[0]?.work_acc]).toEqual([4, 3 * 10 ** 8]);
    s.leave('ctr_30001:0', 2); // 3 + 2 枠 = 1 個と、残り 1 枠
    const more = go(s);
    expect([stock(more, QUARRY, 'material'), facility(more, QUARRY)[0]?.work_acc]).toEqual([5, 10 ** 8]);
    expect(facility(more, QUARRY)[0]?.today_qty).toBe(4 + 1 + 4); // 終わった分は実際の数、働いている 1 人は予定
    s.leave('ctr_40001:0', 0);
    expect(facility(go(s), QUARRY)[0]).toMatchObject({ today_qty: 5, work_acc: 10 ** 8 });
  });

  it('設備の持ち主でない所や、設備を使わない名前の仕事では何も作らず、賃金は出る', () => {
    const s = new Town().goods(QUARRY, { wheat: 40 }).goods(BAKERY, { wheat: 40 });
    s.job(QUARRY, 'bake', [11]).job(BAKERY, 'quarry', [12]).job(BAKERY, 'constructor', [13]);
    s.command(1, 'test.facility', { owner: FARM, kind: 'granary' }).job(FARM, 'bake', [14]);
    const r = go(s.advance(at(0, 14)));
    expect([of(r, 'run.started'), paid(r).length]).toEqual([[], 4]);
    expect(of(r, 'shift.ended').map((d) => d.worked ?? d.slots)).toEqual([16, 16, 16, 16]);
  });

  it('枠が 4 で割れなくても、ほかの人の端数と合わせて 1 個になる分まで設備を取る', () => {
    const s = new Town().job(QUARRY, 'quarry', [11]).advance(at(0, 12)).leave('ctr_10001:0', 2);
    s.job(QUARRY, 'quarry', [12], { start_minute: 900 }).advance(at(0, 14)).command(1, 'test.cut', { shift: 'ctr_20001:0', slots: 6 }).advance(at(0, 15));
    expect(own(go(s)).runs['ctr_20001:0']?.qty).toBe(2);
    const r = go(s.advance(at(0, 18)));
    expect([stock(r, QUARRY, 'material'), facility(r, QUARRY)[0]?.work_acc, facility(r, QUARRY)[0]?.today_qty]).toEqual([2, 0, 2]);
  });

  it('計画の求人から始まった生産は、その日の計画の手順の物と分かる', () => {
    const s = new Town().goods(BAKERY, { wheat: 40 }).command(1, 'test.planned', { employer: BAKERY, work: 'bake', step: 'produce:bake_bread' });
    s.command(11, 'job.apply', { applications: [{ job_id: 'job_10001' }] }).advance(at(1, 14));
    const r = go(s);
    expect(of(r, 'run.started').map((d) => d.origin)).toEqual([0, 1].map((day) => ({ owner: BAKERY, step: 'produce:bake_bread', day })));
    expect(of(r, 'plan.actual_recorded').map((d) => [d.day, d.qty])).toEqual([[0, 16], [1, 16]]);
    // 前の日の分は、日が変わる時に消える
    expect(r.rt.state.plans.actual).toEqual({ [BAKERY]: { 'produce:bake_bread': { 1: { qty: 16, amt: 0n } } } });
  });

  it('賃金を払えない勤務は始まらず、小麦も設備も取らない', () => {
    const r = go(baking({ wheat: 40 }, [11], { hourly_wage: '6000', days: 2 }).advance(at(1, 9)));
    expect(of(r, 'shift.dropped').map((d) => d.reason)).toEqual(['no_funds']);
    expect([held(r, BAKERY), own(r).runs, facility(r, BAKERY)[0]?.today_qty]).toEqual([[], {}, 16]); // 前の日の分
    expect(facility(r, BAKERY)[0]?.today).toBe(0);
  });
});

describe('勤務の中断', () => {
  const busy = () => new Town().goods(BAKERY, { 'wheat:bake': 10, wheat: 40 }).job(BAKERY, 'bake', [11], { days: 3 }).advance(at(0, 9));

  it('早く帰ると働いた枠の分だけできて、残りの小麦と設備が空く', () => {
    const r = go(busy().leave(SHIFT, 7));
    expect([stock(r, BAKERY, 'bread:0'), stock(r, BAKERY, 'wheat:bake'), stock(r, BAKERY, 'wheat')]).toEqual([7, 3, 40]);
    expect([held(r, BAKERY), own(r).runs, facility(r, BAKERY)[0]?.today_qty]).toEqual([[], {}, 7]);
    expect(of(r, 'wage.paid')).toHaveLength(1);
    const none = go(busy().leave(SHIFT, 0));
    expect([stock(none, BAKERY, 'bread:0'), stock(none, BAKERY, 'wheat:bake'), held(none, BAKERY)]).toEqual([0, 10, []]);
    // 予定されていた終わりは来ない。翌日の勤務は来る
    const next = go(busy().leave(SHIFT, 7).advance(at(1, 14)));
    expect(of(next, 'run.finished').map((d) => [d.day, d.made])).toEqual([[0, 7], [1, 16]]);
    expect(brokenInvariants(next.rt)).toEqual([]);
  });

  it('雇い主が居なくなっても、始まっている勤務は最後まで作る。欠勤は何も取らない', () => {
    const gone = go(busy().command(1, 'test.gone', { contract: 'ctr_10001' }).advance(at(2, 0)));
    expect([of(gone, 'run.finished').map((d) => d.made), held(gone, BAKERY)]).toEqual([[16], []]);
    const absent = go(busy().advance(at(0, 14)).command(1, 'test.absent', { shift: 'ctr_10001:1' }).advance(at(1, 14)));
    expect([of(absent, 'run.started').map((d) => d.day), held(absent, BAKERY)]).toEqual([[0], []]);
  });

  it('農業と建設も、0 枠なら何も進めず、種もまかない', () => {
    const s = new Town().goods(QUARRY, { material: 200 }).command(1, 'test.build', { owner: QUARRY, at: at(0, 8) });
    s.job(FARM, 'farm', [11]).job(QUARRY, 'construct', [12]).advance(at(0, 9)).leave('ctr_10001:0', 0).leave('ctr_20001:0', 0);
    const r = go(s);
    expect([of(r, 'crop.sown'), Object.values(own(r).constructions)[0]?.slots_done]).toEqual([[], 0]);
  });
});

describe('農業', () => {
  const EMPTY = [null, null];

  it('空いた区画へ種をまき、1 日 16 枠ずつ、余りは 32 枠まで世話する', () => {
    const s = new Town().job(FARM, 'farm', [11, 12]).advance(at(0, 14));
    const r = go(s);
    expect(crops(r)).toEqual([16, 16, ...Array(8).fill(0), ...EMPTY]); // 借りていない 2 区画はそのまま
    expect(stock(r, FARM, 'wheat')).toBe(1200 - 10 * farm.seed_kg_per_parcel);
    const two = (n: number): string[] => ['par_10001', 'par_20001', 'par_30001'].slice(0, n);
    const few = go(new Town().command(1, 'test.lease', { parcels: Array.from({ length: 8 }, (_, i) => `par_${i + 3}0001`), holder: null })
      .job(FARM, 'farm', [11, 12, 13, 14, 15]).advance(at(0, 14)));
    expect(two(2).map((p) => few.rt.state.land.parcels[p]?.crop?.tended_slots)).toEqual([32, 32]); // 80 枠のうち 16 枠は余る
    expect(paid(few)).toHaveLength(5);
  });

  it('余りの枠は、全部の区画が 16 枠になってから配る', () => {
    const lease = { parcels: Array.from({ length: 8 }, (_, i) => `par_${i + 3}0001`), holder: null };
    const r = go(new Town().command(1, 'test.lease', lease).job(FARM, 'farm', [11], { slots: 32 }).job(FARM, 'farm', [12], { slots: 8 }).advance(at(0, 18)));
    expect(crops(r).slice(0, 2)).toEqual([24, 16]);
  });

  it('種の足りる区画だけにまき、時期を過ぎたらまかない', () => {
    // パン用の小麦は種にできない
    const poor = new Town().goods(QUARRY, { wheat: 31, 'wheat:bake': 100 });
    poor.command(1, 'test.lease', { parcels: ['par_110001', 'par_120001'], holder: QUARRY }).command(1, 'test.lease', { parcels: ['par_10001'], holder: QUARRY });
    expect(crops(go(poor.job(QUARRY, 'farm', [11]).advance(at(0, 14)))).filter((x) => x !== null)).toHaveLength(2);
    const late = (day: number) => of(go(new Town().job(FARM, 'farm', [11], { start_day: day, start_minute: 1320 }).advance(at(day + 1, 6))), 'crop.sown');
    expect(late(4).map((d) => d.day)).toEqual(Array(10).fill(4)); // 始まった日で見る
    expect(late(5)).toEqual([]);
  });

  it('日をまたぐ勤務は始まった日の世話に数える。まく前に始まった勤務は、その作物の世話にならない', () => {
    const night = go(new Town().job(FARM, 'farm', [11], { start_minute: 1320 }).advance(at(1, 6)));
    expect(night.rt.state.land.parcels.par_10001?.crop).toMatchObject({ sown_day: 0, today: 0, today_slots: 16 });
    const over = new Town().job(FARM, 'farm', [11], { start_day: 0, start_minute: 1320 }).advance(at(1, 0));
    over.command(1, 'test.sow', { parcel: 'par_10001', day: 1 }).advance(at(1, 6));
    expect(go(over).rt.state.land.parcels.par_10001?.crop).toMatchObject({ sown_day: 1, tended_slots: 0 });
    expect(go(over).rt.state.land.parcels.par_20001?.crop).toMatchObject({ sown_day: 0, tended_slots: 16 });
  });

  it('収穫をまたいだ勤務は、畑が空でも止まらない', () => {
    // 収穫は 29 日の 20:00。世話はその前の日まで
    const s = new Town().job(FARM, 'farm', [11]).fed(1, 29).job(FARM, 'farm', [14], { start_day: 29, start_minute: 1080 });
    const r = go(s.advance(at(30, 1)));
    expect(of(r, 'crop.harvested').map((d) => d.tended_slots)).toEqual([16, ...Array(9).fill(0)]);
    expect([crops(r).every((x) => x === null), paid(r)]).toEqual([true, [per(11), per(14)]]);
  });
});

describe('建設', () => {
  const site = () => new Town().goods(QUARRY, { material: 450 }).command(1, 'test.build', { owner: QUARRY, at: at(0, 8) });

  it('雇い主の進行中の建設へ枠を順に入れ、そろった分に建つ', () => {
    const s = site().command(1, 'test.build', { owner: QUARRY, at: at(0, 8) });
    s.job(QUARRY, 'construct', Array.from({ length: 27 }, (_, i) => i + 4), { slots: 32, days: 2 }).advance(at(0, 18));
    const [a, b] = Object.values(own(go(s)).constructions);
    expect([a?.slots_done, b?.slots_done, granary.slots]).toEqual([27 * 32, 0, 1600]);
    const r = go(s.advance(at(1, 18)));
    // 1,600 枠を超えた分は次の建物へ
    expect(Object.values(own(r).constructions).map((c) => c.slots_done)).toEqual([2 * 27 * 32 - 1600]);
    expect(facility(r, QUARRY).map((f) => f.kind)).toEqual(['quarry', 'granary']);
    expect(r.txs.find((t) => t.kind === 'construct.end')?.game_time).toBe(at(1, 17));
    expect([stock(r, QUARRY, 'material'), held(r, QUARRY)]).toEqual([250, [['material', 200]]]);
  });

  it('ほかの持ち主の建設と、まだ始まらない建設には入れない', () => {
    const other = go(site().job(BAKERY, 'construct', [11]).advance(at(0, 14)));
    expect([Object.values(own(other).constructions)[0]?.slots_done, paid(other).length]).toEqual([0, 1]);
    const early = go(site().job(QUARRY, 'construct', [11], { start_minute: 60, slots: 4 }).advance(at(0, 7)));
    expect([Object.values(own(early).constructions)[0]?.slots_done, paid(early).length]).toEqual([0, 1]);
  });
});

/** 全部の種類の勤務がある町。`days` 日の契約。 */
function busyTown(days: number): Town {
  const s = new Town().goods(BAKERY, { wheat: 32 * days }).goods(QUARRY, { material: 200 }).command(1, 'test.build', { owner: QUARRY, at: at(0, 8) });
  const shift = { slots: 32, days, start_minute: 480 };
  return s.job(FARM, 'farm', [11, 12, 13, 14, 15], shift).job(BAKERY, 'bake', [16], shift)
    .job(QUARRY, 'quarry', [17, 18], shift).job(QUARRY, 'construct', [19, 20], shift);
}

describe('計画の実績', () => {
  const planned = (s: Town, employer: Business, work: string, step: string) =>
    s.command(1, 'test.planned', { employer, work, step }).command(11, 'job.apply', { applications: [{ job_id: 'job_10001' }] });
  const actual = (s: Script) => go(s).rt.state.plans.actual;

  it('農作業と建設は、使った枠を数える。使わなかった枠と、手で出した求人は数えない', () => {
    expect(actual(planned(new Town(), FARM, 'farm', 'work:farm').advance(at(0, 14)))).toEqual({ [FARM]: { 'work:farm': { 0: { qty: 16, amt: 0n } } } });
    const bare = new Town().command(1, 'test.lease', { parcels: Array.from({ length: 10 }, (_, i) => `par_${i + 1}0001`), holder: null });
    expect(actual(planned(bare, FARM, 'farm', 'work:farm').advance(at(0, 14)))).toEqual({});
    const site = new Town().goods(QUARRY, { material: 450 }).command(1, 'test.build', { owner: QUARRY, at: at(0, 8) });
    expect(actual(planned(site, QUARRY, 'construct', 'work:construct').advance(at(0, 14)))).toEqual({ [QUARRY]: { 'work:construct': { 0: { qty: 16, amt: 0n } } } });
    expect(actual(planned(new Town(), QUARRY, 'construct', 'work:construct').advance(at(0, 14)))).toEqual({});
    expect(actual(new Town().job(FARM, 'farm', [11]).advance(at(0, 14)))).toEqual({});
  });

  it('生産は、働いた枠でなく、できた数を数える', () => {
    expect(actual(planned(new Town(), QUARRY, 'quarry', 'produce:quarry').advance(at(0, 14)))).toEqual({ [QUARRY]: { 'produce:quarry': { 0: { qty: 4, amt: 0n } } } });
  });

  it('早く帰った日は、できた分だけ', () => {
    const s = planned(new Town().goods(BAKERY, { wheat: 40 }), BAKERY, 'bake', 'produce:bake_bread').advance(at(0, 11)).leave(SHIFT, 8);
    expect(actual(s)).toEqual({ [BAKERY]: { 'produce:bake_bread': { 0: { qty: 8, amt: 0n } } } });
  });
});

describe('止めても同じ・記録だけで同じ', () => {
  it('全部の種類の勤務と早退', () => {
    const s = busyTown(2).advance(at(0, 9)).leave('ctr_60001:0', 5).leave('ctr_70001:0', 6).advance(at(1, 20));
    const done = go(s);
    for (const type of ['run.started', 'run.finished', 'crop.sown', 'crop.tended', 'construction.advanced']) expect(of(done, type), type).not.toEqual([]);
    expect(crashEverywhere(s.inputs, world)).toBeGreaterThan(0);
    replayOnly(done, world);
  });

  it('時計の進め方を変えても同じ', () => {
    const s = busyTown(1);
    const steps = s.inputs.flatMap((i) =>
      i.kind === 'command' ? [{ at: i.game_time, person: Number(i.person_id.slice(4, -4)), type: i.envelope.type, payload: i.envelope.payload }] : [],
    );
    advanceShapes(townBody(), at(1, 0), steps, [97, 1_440], world);
  });
});

describe('町の 1 季節', () => {
  it('不変条件が保たれ、財とお金の合計が合い、季節の終わりに満作になる', () => {
    const s = busyTown(30);
    s.fed(1, 29).advance(at(30, 0));

    // 一続きの世界を 5 日ごとに見る
    let r = run([], world);
    for (let from = 0; from < s.inputs.length; ) {
      const day = Math.floor((s.inputs[from] as { game_time: number }).game_time / 1440);
      let to = from;
      while (to < s.inputs.length && (s.inputs[to] as { game_time: number }).game_time < at(day + 5, 0)) to++;
      const next = run(s.inputs.slice(from, to), world, r.rt);
      r = { ...next, txs: [...r.txs, ...next.txs], events: [...r.events, ...next.events] };
      expect(brokenInvariants(r.rt), `day ${day}`).toEqual([]);
      from = to;
    }
    const { state } = r.rt;
    const sum = (asset: string): bigint => Object.values(state.ledger.balances).reduce((n, b) => n + (b[asset] ?? 0n), 0n);
    const assets = new Set(Object.values(state.ledger.balances).flatMap((b) => Object.keys(b)));
    for (const asset of assets) expect(sum(asset), asset).toBe(0n);

    // 行商人が持ってきた分と、売れ残りや買い取りを町の外へ持ち出した分
    const peddler = (good: string, outside: string): number =>
      of(r, 'market.peddler_refilled').flatMap((d) => d.ledger).filter((op) => op.asset.split(':')[0] === good)
        .flatMap((op) => op.legs as [string, string][]).reduce((n, [a, amt]) => (a === outside ? n + Math.abs(Number(amt)) : n), 0);
    // 使った小麦 = 焼いたパン + まいた種 + 行商人が持ち出した分
    const made = (recipe: string): number => of(r, 'run.finished').filter((d) => d.recipe === recipe).reduce((n, d) => n + d.made, 0);
    expect([made('bake_bread'), made('quarry')]).toEqual([32 * 30, 16 * 30]);
    const baked = made('bake_bread') + 10 * farm.seed_kg_per_parcel;
    expect(Number(state.ledger.balances[EXT.consume]?.wheat)).toBe(baked + peddler('wheat', EXT.consume));
    // 古いロットは畳まれて 'bread' の行に入る
    const bread = [...assets].filter((a) => a.split(':')[0] === 'bread').reduce((n, a) => n - Number(state.ledger.balances[EXT.produce]?.[a] ?? 0n), 0);
    // 創設の 3 個ずつ、試験が配った 29 日分、焼いた分
    expect(bread - peddler('bread', EXT.produce)).toBe(3 * PEOPLE + 29 * PEOPLE + made('bake_bread'));

    // 160 枠/日を 30 日 = どの区画も満作
    const harvested = of(r, 'crop.harvested');
    expect(harvested.map((d) => d.tended_slots)).toEqual(Array(10).fill(480));
    const coef = state.land.weather?.coef_bp.spring as number;
    expect(harvested.map((d) => d.kg)).toEqual(Array(10).fill(harvestYield(coef, 480, rules.economy).kg));
    expect(facility(r, QUARRY).map((f) => f.kind)).toEqual(['quarry', 'granary']);
    expect(own(r).runs).toEqual({});
    replayOnly(r, world);
  });
});
