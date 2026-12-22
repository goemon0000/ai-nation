// 天候・作付け・世話・収穫（経済 §5・§12、time.md §8）。種まきと世話は、勤務の代わりに試験用の命令で呼ぶ。
import './no-substitute.ts';
import { decodeState, encodeState, stateHash, type EventEnvelope } from '@ai-nation/core';
import { EXT, type LedgerOp } from '@ai-nation/ledger';
import { harvestYield, type YearWeather } from '@ai-nation/rules';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { engineParts, type ShardState } from '../src/index.ts';
import { accept, defineCommand, type Ctx, type Flow, type StateModule } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import { land, leaseParcel, rollWeather, sow, tend } from '../src/state/land.ts';
import { openPeddler } from '../src/state/market.ts';
import { people } from '../src/state/people.ts';
import { addFacility } from '../src/state/production.ts';
import { relief } from '../src/state/relief.ts';
import { acc, advanceShapes, at, crashEverywhere, options, per, replayOnly, rules, run, Script } from './harness.ts';

const par = (n: number): string => `par_${n}0001`;
const TOWN_ID = 'gov_10001';

/** 町。持ち主の部品がまだ無いので、状態に置くだけの物を使う。 */
const gov: StateModule<'gov'> = {
  slice: 'gov',
  refs: { 'gov.deadline': () => false },
  appliers: { 'test.town@1': (own, e) => void (own.town = { id: TOWN_ID, name: 'Testville', acc: e.data['acc'] as string, newcomer_hold: null }) },
  derive: () => null,
  invariants: () => [],
};

const give = (ctx: Ctx, to: string, asset: string, qty: number): void => {
  const ledger: LedgerOp[] = [{ op: 'post', asset, legs: [[EXT.produce, `-${qty}`], [to, `${qty}`]] }];
  ctx.emit({ type: 'test.noted@1', visibility: 'admin', data: {}, ledger });
};
const open = (ctx: Ctx, type: string, owner: 'gov' | 'org'): void => {
  const [id, account] = [ctx.peek(owner), ctx.peek('acc')];
  ctx.emit({ type, visibility: 'admin', data: { acc: account }, alloc: [id, account], ledger: [{ op: 'open', acc: account, owner: id, kind: 'entity' }] });
};
const weather = (spring: number, summer = 10_000, autumn = 10_000): YearWeather => ({
  bad_year: spring < 8_000,
  bad_season: spring < 8_000 ? 'spring' : null,
  coef_bp: { spring, summer, autumn },
});

const DOES: Record<string, (ctx: Ctx, ...args: any[]) => unknown> = {
  town: (ctx) => open(ctx, 'test.town@1', 'gov'),
  org: (ctx) => open(ctx, 'test.noted@1', 'org'),
  facility: (ctx, owner, kind = 'granary') => void addFacility(ctx, owner, kind),
  peddler: (ctx) => void openPeddler(ctx, 1_000n),
  give,
  weather: (ctx, ...coef) => rollWeather(ctx, weather(...(coef as [number]))),
  lease: leaseParcel,
  sow,
  tend,
};
/** 補助関数が返した値（呼んだ順）。 */
let returned: unknown[] = [];
const tester: Flow = {
  name: 'tester',
  occurrences: {},
  commands: {
    'test.do': defineCommand(Type.Object({ steps: Type.Array(Type.Array(Type.Unknown())) }), {
      budget: 'action',
      check: () => accept(null),
      run: (ctx, _, cmd) => {
        for (const [name, ...args] of cmd.payload.steps) {
          const before = stateHash(ctx.state);
          const out = DOES[name as string]?.(ctx, ...args);
          // 断った時は、状態も台帳も番号も変えない
          if (out === false || out === 0) expect(stateHash(ctx.state), `${name} refused`).toBe(before);
          if (out !== undefined) returned.push(out);
        }
      },
    }),
  },
};
const parts = engineParts();
const opt = options({
  registry: buildRegistry({
    ...parts,
    modules: [
      { ...people, appliers: { ...people.appliers, 'test.noted@1': () => {} } },
      ...parts.modules.filter((m) => m !== people && m.slice !== 'gov'),
      gov,
    ],
    flows: [...parts.flows, tester],
    ownerless: parts.ownerless.filter((s) => s !== 'gov'),
  }),
});

type Step = [string, ...unknown[]];
class Farm extends Script {
  do(...steps: Step[]): this {
    return this.command(1, 'test.do', { steps });
  }
  run() {
    returned = [];
    const r = run(this.inputs, opt);
    return { ...r, returned, state: r.rt.state, wheat: (n: number) => wheatOf(r.rt.state, acc(n)) };
  }
}
const wheatOf = (state: ShardState, account: string): number => Number(state.ledger.balances[account]?.['wheat'] ?? 0n);
const of = (events: readonly EventEnvelope[], type: string) => events.filter((e) => e.type === type);
/** 満作の世話。1 日 32 枠で 15 日。 */
const tendFully = (n: number, first = 0): Step[] => Array.from({ length: 15 }, (_, i) => ['tend', par(n), first + i, 32]);
/** 1 人目が種 15 kg を持って最初の区画を借りる。 */
const farm = (wheat = 15, others: { goods: Record<string, number> }[] = []): Farm =>
  new Farm([{ goods: { wheat } }, ...others]).advance(0).do(['lease', null, per(1)]);

/** 初めて使う時に 1 回だけ流す。読み込みの時に流すと、エンジンが壊れた時に試験の数まで減る。 */
const once = <T>(make: () => T): (() => T) => {
  let made: T | undefined;
  return () => (made ??= make());
};

describe('weather', () => {
  const twoSprings = once(() => {
    const year = run(new Script([{}]).advance(at(121, 0)).inputs);
    return { year, rolled: of(year.events, 'weather.rolled@1'), forecasts: of(year.events, 'weather.forecast@1') };
  });

  it('is drawn once a year, in spring, and only the operator sees it', () => {
    const { year, rolled } = twoSprings();
    expect(rolled.map((e) => [e.game_time, e.visibility, e.data['year']])).toEqual([
      [0, 'admin', rolled[0]?.data['year']],
      [at(120, 0), 'admin', (rolled[0]?.data['year'] as number) + 1],
    ]);
    expect(year.rt.state.land.weather).toEqual(rolled[1]?.data['weather']);
    expect(rolled[1]?.data['weather']).not.toEqual(rolled[0]?.data['weather']);
  });

  it('is forecast at the start of each season but winter, as a range of two classes', () => {
    const { rolled, forecasts } = twoSprings();
    expect(forecasts.map((e) => [e.game_time, e.visibility, e.data['season']])).toEqual([
      [0, 'public', 'spring'],
      [at(30, 0), 'public', 'summer'],
      [at(60, 0), 'public', 'autumn'],
      [at(120, 0), 'public', 'spring'],
    ]);
    const classes = rules.economy.weather.forecast_classes.map((c) => c.id);
    for (const [i, e] of forecasts.entries()) {
      const { coef_bp } = rolled[i < 3 ? 0 : 1]?.data['weather'] as YearWeather;
      const f = e.data['forecast'] as { from: string; to: string; min_coef_bp: number; max_coef_bp: number };
      const coef = coef_bp[e.data['season'] as 'spring'];
      expect(coef >= f.min_coef_bp && coef <= f.max_coef_bp, `${coef} in ${f.from}..${f.to}`).toBe(true);
      expect(classes.indexOf(f.to as 'poor') - classes.indexOf(f.from as 'poor')).toBe(1);
      expect(Object.keys(f).sort()).toEqual(['from', 'max_coef_bp', 'min_coef_bp', 'to']);
    }
  });

  it('is forecast from the season that begins', () => {
    const r = farm().do(['weather', 6_500, 12_000, 6_500]).advance(at(60, 0)).run();
    const [summer, autumn] = of(r.events, 'weather.forecast@1').slice(-2).map((e) => e.data['forecast'] as { min_coef_bp: number; max_coef_bp: number });
    expect(summer?.min_coef_bp).toBeGreaterThan(6_500);
    expect(summer?.max_coef_bp).toBeGreaterThanOrEqual(12_000);
    expect(autumn?.min_coef_bp).toBeLessThanOrEqual(6_500);
    expect(autumn?.max_coef_bp).toBeLessThan(12_000);
  });

  it('does not leak before the harvest', () => {
    const s = farm(30).do(['weather', 6_500, 9_501, 10_502], ['town'], ['lease', null, TOWN_ID], ['give', acc(2), 'wheat', 15]);
    s.do(['sow', par(1), 0], ['sow', par(2), 0], ['tend', par(1), 0, 32], ['tend', par(2), 0, 32]).command(1, 'person.eat').advance(at(30, 0));
    const r = s.run();
    const secret = (e: EventEnvelope): boolean => /bad_year|bad_season|"coef_bp"|\b(6500|9501|10502)\b/.test(JSON.stringify(e.data));
    const leaks = r.events.filter((e) => e.visibility !== 'admin' && secret(e));
    // 分かるのは収穫の時に、借り手だけ。次の季節の係数はまだ誰にも見えない
    expect(leaks.map((e) => [e.type, e.game_time, e.visibility, e.data['coef_bp']])).toEqual([
      ['crop.harvested@1', at(29, 20), `self:${per(1)}`, 6_500],
      ['crop.harvested@1', at(29, 20), `gov:${TOWN_ID}`, 6_500],
    ]);
    expect(r.events.filter(secret).some((e) => e.type === 'weather.rolled@1')).toBe(true);
    // 命令への返事に載るイベントにも無い
    expect(JSON.stringify(r.results)).not.toMatch(/\b(6500|9501|10502)\b/);
  });
});

describe('land', () => {
  it('goes from holder to holder, with the seed back to the one who kept it', () => {
    const s = farm(30, [{ goods: {} }]).do(['lease', null, null], ['lease', par(1), per(1)], ['sow', par(1), 0], ...tendFully(1)).advance(at(29, 21));
    const kept = s.run();
    expect(kept.returned.slice(0, 3)).toEqual([par(1), par(2), par(1)]);
    expect(of(kept.events, 'land.leased@1').map((e) => [e.visibility, e.data['parcel_id'], e.data['holder']])).toEqual([
      ['public', par(1), per(1)],
      ['public', par(2), null],
    ]);
    const hold = kept.state.land.parcels[par(1)]?.seed_hold as string;
    expect(kept.state.ledger.holds[hold]).toMatchObject({ acc: acc(1), asset: 'wheat', purpose: 'seed', ref: par(1), amt: 15n });

    const moved = s.do(['lease', par(1), per(2)]).run();
    expect(moved.state.land.parcels[par(1)]).toEqual({ id: par(1), holder: per(2), crop: null, seed_hold: null });
    expect(moved.state.ledger.holds).toEqual({});
    expect(moved.wheat(1)).toBe(kept.wheat(1));
    expect(s.do(['lease', par(1), null]).run().state.land.parcels[par(1)]?.holder).toBeNull();
  });

  it('takes its crop to the next holder, who gets the harvest', () => {
    const r = farm(15, [{ goods: {} }]).do(['sow', par(1), 0], ['lease', par(1), per(2)]).advance(at(29, 20)).run();
    expect(of(r.events, 'crop.harvested@1').map((e) => e.visibility)).toEqual([`self:${per(2)}`]);
    expect(r.state.land.parcels[par(1)]?.holder).toBe(per(2));
  });

  it('needs a holder while it has a crop, and a holder with an account', () => {
    const doing = (...steps: Step[]) => () => farm().do(...steps).run();
    expect(doing(['sow', par(1), 0], ['lease', par(1), null])).toThrow('has a crop');
    expect(doing(['lease', null, 'org_90001'])).toThrow('has no account');
    expect(doing(['lease', null, par(1)])).toThrow('cannot have land');
    expect(doing(['lease', par(7), per(1)])).toThrow('no parcel');
  });

  it('shows the work only to the holder', () => {
    const s = farm().do(['org'], ['lease', null, 'org_10001'], ['give', acc(2), 'wheat', 15]);
    const r = s.do(['sow', par(1), 0], ['sow', par(2), 0], ['tend', par(1), 0, 1], ['tend', par(2), 0, 1]).advance(at(29, 20)).run();
    const seen = r.events.filter((e) => e.type.startsWith('crop.')).map((e) => [e.type, e.visibility]);
    expect(seen).toEqual(['crop.sown@1', 'crop.tended@1', 'crop.harvested@1'].flatMap((t) => [[t, `self:${per(1)}`], [t, 'org:org_10001']]));
  });
});

describe('sowing', () => {
  it('takes 15 kg and plans the harvest for 20:00 on the last day of the season', () => {
    const r = farm(20).do(['sow', par(1), 0]).run();
    expect(r.returned.at(-1)).toBe(true);
    expect(r.wheat(1)).toBe(5);
    const crop = r.state.land.parcels[par(1)]?.crop;
    expect(crop).toMatchObject({ sown_day: 0, tended_slots: 0, today: 0, today_slots: 0, day_before_slots: 0 });
    expect(r.state.schedule.entries[crop?.harvest_no as number]).toMatchObject({ at: at(29, 20), kind: 'crop.harvest', ref: par(1) });
  });

  it('is refused on a sown parcel, on one that nobody rents, and without seed', () => {
    const s = farm(44).do(['lease', null, per(1)], ['lease', null, per(1)], ['lease', null, null]);
    const r = s.do(['sow', par(1), 0], ['sow', par(1), 0], ['sow', par(4), 0], ['sow', par(2), 0], ['sow', par(3), 0]).run();
    expect(r.returned.slice(-5)).toEqual([true, false, false, true, false]);
    expect(r.wheat(1)).toBe(14);
  });

  it('never takes wheat that is for baking', () => {
    const r = farm(14).do(['give', acc(1), 'wheat:bake', 50], ['sow', par(1), 0], ['give', acc(1), 'wheat', 1], ['sow', par(1), 0]).run();
    expect(r.returned.slice(-2)).toEqual([false, true]);
    expect(r.state.ledger.balances[acc(1)]?.['wheat:bake']).toBe(50n);
  });

  it('is possible on the first five days of spring, summer and autumn', () => {
    const days = [0, 4, 5, 29, 30, 34, 35, 60, 64, 65, 90, 91, 94, 119];
    const ok = days.filter((day) => farm().do(['sow', par(1), day]).run().returned.at(-1));
    expect(ok).toEqual([0, 4, 30, 34, 60, 64]);
  });

  it('counts for the day the shift began', () => {
    const r = farm().advance(at(5, 2)).do(['sow', par(1), 5], ['sow', par(1), 4]).run();
    expect(r.returned.slice(-2)).toEqual([false, true]);
    expect(r.state.land.parcels[par(1)]?.crop).toMatchObject({ sown_day: 4, today: 4 });
  });
});

describe('tending', () => {
  const tended = (...calls: [number, number][]) => {
    const r = farm().do(['sow', par(1), 0], ...calls.map(([day, slots]): Step => ['tend', par(1), day, slots])).run();
    return { slots: r.returned.slice(2), crop: r.state.land.parcels[par(1)]?.crop, events: of(r.events, 'crop.tended@1').length };
  };

  it('helps for 32 slots a day', () => {
    const r = tended([0, 20], [0, 20], [0, 1], [1, 10], [1, 30], [2, 0]);
    expect(r.slots).toEqual([20, 12, 0, 10, 22, 0]);
    expect(r.crop).toMatchObject({ tended_slots: 64, today: 1, today_slots: 32, day_before_slots: 32 });
    expect(r.events).toBe(4);
  });

  it('counts a night shift for the day it began, also after work of the next day', () => {
    // 1 日目の夜勤が、2 日目の仕事より後に終わる
    const r = tended([0, 20], [1, 5], [0, 20], [0, 1], [1, 40]);
    expect(r.slots).toEqual([20, 5, 12, 0, 27]);
    // 1 日あいた時は、前の日の分は 0 から
    const gap = tended([0, 32], [2, 5], [1, 40]);
    expect(gap.slots).toEqual([32, 5, 32]);
    expect(gap.crop).toMatchObject({ tended_slots: 69, today: 2, today_slots: 5, day_before_slots: 32 });
    expect(() => tended([2, 1], [0, 1])).toThrow('comes after work of day 2');
  });

  it('helps for 480 slots in all', () => {
    const days = Array.from({ length: 15 }, (_, i): [number, number] => [i, i === 0 ? 30 : 32]);
    expect(tended(...days, [15, 32], [16, 32]).slots.slice(-3)).toEqual([32, 2, 0]);
  });

  it('does nothing without a crop', () => {
    expect(farm().do(['tend', par(1), 0, 5]).run().returned.at(-1)).toBe(0);
  });
});

describe('harvest', () => {
  it('gives wheat for the weather and the work, and keeps the seed', () => {
    const s = farm().do(['weather', 9_500], ['sow', par(1), 0], ...tendFully(1).slice(0, 7), ['tend', par(1), 7, 16]).advance(at(29, 20) - 1);
    expect(s.run().wheat(1)).toBe(0);
    const r = s.advance(at(29, 20)).run();
    // 150 × 0.95 × 240/480 = 71.25 → 71
    expect(harvestYield(9_500, 240, rules.economy).kg).toBe(71);
    expect(r.wheat(1)).toBe(71);
    const [event] = of(r.events, 'crop.harvested@1');
    expect(event).toMatchObject({ game_time: at(29, 20), data: { parcel_id: par(1), day: 29, coef_bp: 9_500, tended_slots: 240, kg: 71, lost_kg: 0, seed_kg: 15 } });
    expect(r.state.land.last_harvest_day).toBe(29);
    expect(r.state.land.parcels[par(1)]?.crop).toBeNull();
  });

  it('sows the next season with the seed that was kept, and uses the weather of that season', () => {
    const s = farm().do(['weather', 10_000, 6_000, 12_000], ['sow', par(1), 0], ...tendFully(1)).advance(at(30, 6));
    // 自由な小麦を先に使わない: 予約が無くなり、残りの 135 がそのまま
    const sown = s.do(['sow', par(1), 30], ...tendFully(1, 30)).run();
    expect([sown.wheat(1), Object.keys(sown.state.ledger.holds)]).toEqual([135, []]);
    const r = s.advance(at(60, 6)).do(['sow', par(1), 60], ...tendFully(1, 60)).advance(at(89, 20)).run();
    expect(of(r.events, 'crop.harvested@1').map((e) => [e.data['day'], e.data['coef_bp'], e.data['kg']])).toEqual([
      [29, 10_000, 150],
      [59, 6_000, 90],
      [89, 12_000, 180],
    ]);
    expect(r.wheat(1)).toBe(135 + 90 - 15 + 180);
  });

  it('keeps no seed when there are less than 15 kg', () => {
    // 45 枠 = 14.06 → 14 kg。手持ちが 1 kg あれば足りる
    const steps: Step[] = [['weather', 10_000], ['sow', par(1), 0], ['tend', par(1), 0, 32], ['tend', par(1), 1, 13]];
    const [poor, enough] = [15, 16].map((wheat) => farm(wheat).do(...steps).advance(at(29, 20)).run());
    expect([poor?.wheat(1), poor?.state.ledger.holds, poor?.state.land.parcels[par(1)]?.seed_hold]).toEqual([14, {}, null]);
    expect(poor?.returned.length).toBe(4);
    expect(enough?.wheat(1)).toBe(15);
    expect(Object.values(enough?.state.ledger.holds ?? {})).toMatchObject([{ purpose: 'seed', left: 15n }]);
  });

  it('comes also when nobody worked', () => {
    const r = farm(35).do(['sow', par(1), 0]).advance(at(29, 20)).run();
    expect(of(r.events, 'crop.harvested@1')[0]?.data).toMatchObject({ kg: 0, lost_kg: 0, seed_kg: 15 });
    expect(r.wheat(1)).toBe(20);
  });
});

describe('stores', () => {
  const lost = (s: Farm) => of(s.advance(at(29, 20)).run().events, 'crop.harvested@1').map((e) => [e.data['kg'], e.data['lost_kg']]);
  const grow = (n: number): Step[] => [['sow', par(n), 0], ...tendFully(n)];

  it('hold 3,000 kg for everybody but the town; the rest is lost', () => {
    const s = farm(15, [{ goods: { wheat: 2_900 } }]).do(['weather', 10_000], ...grow(1));
    expect(lost(s)).toEqual([[150, 50]]);
    expect(s.run().wheat(1)).toBe(100);
    // 製パン用の小麦も場所を取る
    expect(lost(farm(15, [{ goods: { wheat: 2_800 } }]).do(['weather', 10_000], ['give', acc(2), 'wheat:bake', 100], ...grow(1)))).toEqual([[150, 50]]);
  });

  it('do not hold the wheat of the peddler', () => {
    // 空いた在庫は 1 日 4 回の補充で町の外へ出るので、最後の補充の後に渡す
    const s = farm(15, [{ goods: { wheat: 2_800 } }]).do(['weather', 10_000], ['peddler'], ...grow(1)).advance(at(29, 19)) as Farm;
    s.do(['give', acc(3), 'wheat', 500]);
    expect(lost(s)).toEqual([[150, 0]]);
    expect(s.run().wheat(3)).toBeGreaterThanOrEqual(500);
  });

  it('fill up in the order of sowing', () => {
    const s = farm(30, [{ goods: { wheat: 2_800 } }]).do(['weather', 10_000], ['lease', null, per(1)], ...grow(2), ...grow(1));
    const r = s.advance(at(29, 20)).run();
    expect(of(r.events, 'crop.harvested@1').map((e) => [e.data['parcel_id'], e.data['lost_kg']])).toEqual([[par(2), 0], [par(1), 100]]);
  });

  it('take nothing when they are too full already', () => {
    expect(lost(farm(15, [{ goods: { wheat: 3_500 } }]).do(['weather', 10_000], ...grow(1)))).toEqual([[150, 150]]);
  });

  it('grow by 1,200 kg with a granary, on the side of its owner', () => {
    const full = () => farm(15, [{ goods: { wheat: 4_100 } }]).do(['weather', 10_000], ['town'], ...grow(1));
    expect(lost(full().do(['facility', per(2)]))).toEqual([[150, 50]]);
    expect(lost(full().do(['facility', per(2)], ['facility', per(1)]))).toEqual([[150, 0]]);
    expect(lost(full().do(['facility', per(2), 'oven'], ['facility', TOWN_ID]))).toEqual([[150, 150]]);
  });

  it('of both sides take what the town harvests', () => {
    const both = (theirs: number, own: number) =>
      farm(15, [{ goods: { wheat: theirs } }]).do(['weather', 10_000], ['town'], ['give', acc(3), 'wheat', own], ['lease', null, TOWN_ID]);
    // 種の 15 kg はまいた時に無くなる。1 人目の 15 kg は民間に残る
    const town = (theirs: number, own: number) => lost(both(theirs - 15, own + 15).do(...grow(2)));
    const others = (theirs: number, own: number) => lost(both(theirs, own).do(...grow(1)));
    expect(town(1_000, 300)).toEqual([[150, 0]]);
    expect(town(2_900, 300)).toEqual([[150, 50]]);
    expect(town(2_800, 350)).toEqual([[150, 0]]);
    expect(town(2_800, 400)).toEqual([[150, 50]]);
    // 民間の蔵があふれていても、町の蔵の空きは使える
    expect(town(3_500, 200)).toEqual([[150, 50]]);
    // 町があふれた分は民間の場所を取る。町の蔵に収まる分は取らない
    expect(others(2_800, 400)).toEqual([[150, 50]]);
    expect(others(2_800, 300)).toEqual([[150, 0]]);
  });

  it('of the town are apart', () => {
    // 町の蔵は 300 kg。民間がいっぱいなら、入るのはそこだけ
    const town = () =>
      farm(15, [{ goods: { wheat: 5_000 } }]).do(['weather', 10_000], ['town'], ['lease', null, TOWN_ID], ['give', acc(3), 'wheat', 215], ...grow(2));
    expect(lost(town())).toEqual([[150, 50]]);
    expect(lost(town().do(['facility', TOWN_ID]))).toEqual([[150, 0]]);
    expect(lost(town().do(['facility', per(1)]))).toEqual([[150, 50]]);
  });
});

describe('a season with two farmers', () => {
  const PEOPLE = [{ goods: { wheat: 40, bread: 3 } }, { goods: { wheat: 15 }, meal_minute: 1_200 }];
  const steps = [
    { at: 0, steps: [['town'], ['lease', null, per(1)], ['lease', null, per(2)], ['lease', null, TOWN_ID]] },
    { at: at(2, 9), steps: [['sow', par(1), 2], ['sow', par(2), 2], ['sow', par(3), 2], ['tend', par(1), 2, 16]] },
    { at: at(3, 1), steps: [['tend', par(2), 2, 30], ['tend', par(1), 3, 32], ['tend', par(2), 3, 9]] },
    { at: at(12, 9), steps: [...tendFully(1, 12), ...tendFully(2, 12)] },
    { at: at(31, 9), steps: [['sow', par(1), 31], ['lease', par(2), per(1)], ['sow', par(2), 31]] },
  ].map((c) => ({ at: c.at, person: 1, type: 'test.do', payload: { steps: c.steps } }));
  const season = (): Farm => {
    const s = new Farm(PEOPLE).advance(0);
    for (const c of steps) (c.at > 0 ? s.advance(c.at) : s).command(1, c.type, c.payload);
    return s.advance(at(33, 0)) as Farm;
  };

  it('goes on after a stop at every transaction', () => {
    const { inputs } = season();
    const done = run(inputs, opt);
    expect(of(done.events, 'crop.harvested@1')).toHaveLength(2);
    expect(crashEverywhere(inputs, opt)).toBe(done.txs.length);
    replayOnly(done, opt);
  });

  it('does not depend on the steps of the clock', () => {
    advanceShapes(PEOPLE, at(33, 0), steps, [97, 1_440, 100_000], opt);
  });
});

describe('invariants', () => {
  const sown = once(() => farm(30).do(['sow', par(1), 0], ['tend', par(1), 0, 9]).run().state);
  const kept = once(() => farm(30).do(['sow', par(1), 0]).advance(at(29, 20)).run().state);
  const broken = (from: () => ShardState, damage: (state: any, parcel: any) => void): string => {
    const state = decodeState(encodeState(from())) as any;
    expect(land.invariants(state)).toEqual([]);
    damage(state, state.land.parcels[par(1)]);
    return land.invariants(state).join('\n');
  };
  const seed = (s: any) => s.ledger.holds[s.land.parcels[par(1)].seed_hold];

  it('notice a damaged parcel', () => {
    expect(broken(sown, (_, p) => (p.id = par(2)))).toContain('is stored as');
    expect(broken(sown, (_, p) => (p.holder = per(9)))).toContain('but no account');
    expect(broken(sown, (_, p) => (p.holder = null))).toContain('belongs to nobody');
    expect(broken(sown, (_, p) => (p.crop.tended_slots = 8))).toContain('was tended for 8 slots');
    expect(broken(sown, (_, p) => (p.seed_hold = 'hld_10001'))).toContain('still has seed');
  });

  it('notice a harvest that will not come', () => {
    expect(broken(sown, (s, p) => delete s.schedule.entries[p.crop.harvest_no])).toContain('is not planned');
    expect(broken(sown, (s, p) => (s.schedule.entries[p.crop.harvest_no].ref = par(2)))).toContain('is not planned');
    expect(broken(sown, (s, p) => (s.schedule.entries[p.crop.harvest_no].kind = 'person.meal'))).toContain('is not planned');
  });

  it('notice seed that is not what it says', () => {
    expect(broken(kept, (s) => (seed(s).purpose = 'order'))).toContain('is not the seed');
    expect(broken(kept, (s) => (seed(s).ref = par(2)))).toContain('is not the seed');
    expect(broken(kept, (s) => (seed(s).asset = 'NAT'))).toContain('is not the seed');
    expect(broken(kept, (s) => (s.ledger.accounts[seed(s).acc].owner = per(2)))).toContain('is not from');
    expect(broken(kept, (_, p) => (p.seed_hold = null))).toContain('is seed for no parcel');
  });
});
