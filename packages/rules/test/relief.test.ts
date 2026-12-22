import { describe, expect, it } from 'vitest';
import {
  addbackOf,
  assessRelief,
  countsAsUnfilledHungry,
  planRelief,
  reliefBreadBuy,
  reliefReserve,
  splitTownFunds,
  wheatReleaseQty,
  wheatToKeep,
  type HungryBuyerFacts,
  type ReliefSubject,
} from '../src/index.ts';
import { eco, idLot, lotOf, rng } from './helpers.ts';

const ref = { wheat: 150n, material: 250n };
const poor: ReliefSubject = { bread: 0, cash: 0n, wheat: 0, material: 0, transfers: [] };

describe('救済の判定', () => {
  it('パン 0 で資産が線に満たない人だけ', () => {
    const ok = (s: Partial<ReliefSubject>): boolean => assessRelief({ ...poor, ...s }, 100, ref, eco).eligible;
    expect(ok({ cash: 299n })).toBe(true);
    expect(ok({ cash: 300n })).toBe(false);
    expect(ok({ bread: 1 })).toBe(false);
    expect(ok({ cash: 149n, wheat: 1 })).toBe(true);
    expect(ok({ cash: 150n, wheat: 1 })).toBe(false);
    expect(ok({ cash: 50n, material: 1 })).toBe(false);
  });
  it('足し戻しは種類ごとの額', () => {
    expect(addbackOf({ kind: 'gift', day: 1, value: 500n }, eco)).toBe(500n);
    expect(addbackOf({ kind: 'investment', day: 1, value: 500n }, eco)).toBe(500n);
    expect(addbackOf({ kind: 'off_market', day: 1, value: 1000n, paid: 700n }, eco)).toBe(100n);
    expect(addbackOf({ kind: 'off_market', day: 1, value: 1000n, paid: 800n }, eco)).toBe(0n);
    expect(addbackOf({ kind: 'off_market_buy', day: 1, value: 1000n, paid: 1500n }, eco)).toBe(300n);
    expect(addbackOf({ kind: 'off_market_buy', day: 1, value: 1000n, paid: 1200n }, eco)).toBe(0n);
    expect(addbackOf({ kind: 'share_sale', day: 1, value: 1000n, paid: 900n }, eco)).toBe(100n);
    expect(addbackOf({ kind: 'share_sale', day: 1, value: 1000n, paid: 1200n }, eco)).toBe(0n);
  });
  it('直前 90 日と当日の分だけ', () => {
    const at = (day: number): bigint => assessRelief({ ...poor, transfers: [{ kind: 'gift', day, value: 300n }] }, 100, ref, eco).addback;
    expect([9, 10, 100, 101].map(at)).toEqual([0n, 300n, 300n, 0n]);
  });
});

describe('救済の積立と配分', () => {
  it('30 人の町の最低は 63 NAT', () => {
    expect(reliefReserve(0, 30, eco)).toBe(6300n);
    expect(reliefReserve(21, 30, eco)).toBe(6300n);
    expect(reliefReserve(40, 30, eco)).toBe(12000n);
    expect(reliefReserve(0, 3, eco)).toBe(630n);
  });
  it('予約済みの資金には手を付けない', () => {
    expect(splitTownFunds(10000n, 2000n, 6300n)).toEqual({ reserve: 6300n, other: 1700n });
    expect(splitTownFunds(10000n, 9000n, 6300n)).toEqual({ reserve: 1000n, other: 0n });
    expect(splitTownFunds(10000n, 20000n, 6300n)).toEqual({ reserve: 0n, other: 0n });
  });
  const p = (n: number, hunger = 0, short_yesterday = false) => ({ person_id: `per_${n}`, hunger, short_yesterday });
  it('町のパン → 緊急輸入（積立 → ほかの現金）', () => {
    const r = planRelief([p(1), p(2), p(3)], { bread: 1, funds: { reserve: 400n, other: 1000n }, import_left: 30 }, eco, idLot);
    expect(r.allocated.map((a) => [a.source, a.from_reserve, a.from_other])).toEqual([
      ['town_stock', 0n, 0n],
      ['emergency_import', 300n, 0n],
      ['emergency_import', 100n, 200n],
    ]);
    expect(r).toMatchObject({ imported: 2, import_cost: 600n, short: [], short_reasons: [], by_lot: false });
  });
  it('足りなければ 前日の不足 → hunger → 抽選', () => {
    const r = planRelief([p(1), p(2, 3), p(3, 0, true), p(4, 1)], { bread: 3, funds: { reserve: 0n, other: 0n }, import_left: 30 }, eco, idLot);
    expect(r.allocated.map((a) => a.person_id)).toEqual(['per_3', 'per_2', 'per_4']);
    expect(r.short).toEqual(['per_1']);
    expect(r.short_reasons).toEqual(['town_stock', 'town_funds']);
    expect(r.by_lot).toBe(false);
  });
  it('輸入の枠で止まった時の理由。境目が同順位なら抽選', () => {
    const r = planRelief([p(1), p(2)], { bread: 0, funds: { reserve: 9999n, other: 0n }, import_left: 1 }, eco, (id) => (id === 'per_2' ? '0' : '1'));
    expect(r.allocated.map((a) => a.person_id)).toEqual(['per_2']);
    expect(r.short_reasons).toEqual(['town_stock', 'import_cap']);
    expect(r.by_lot).toBe(true);
  });
  it('性質: 渡せる最大の人数に渡し、予算と枠を超えない', () => {
    const g = rng('relief');
    for (let i = 0; i < 1000; i++) {
      const people = Array.from({ length: g.int(12) }, (_, k) => p(k, g.int(3), g.int(2) === 1));
      const town = { bread: g.int(5), funds: { reserve: BigInt(g.int(1500)), other: BigInt(g.int(1500)) }, import_left: g.int(8) };
      const lot = lotOf(`s${i}`, 'relief_allocation');
      const r = planRelief(people, town, eco, lot);
      const cash = Number(town.funds.reserve + town.funds.other);
      expect(r.allocated.length).toBe(Math.min(people.length, town.bread + Math.min(town.import_left, Math.floor(cash / 300))));
      expect(r.allocated.length + r.short.length).toBe(people.length);
      expect(r.short_reasons.length > 0).toBe(r.short.length > 0);
      const paid = r.allocated.reduce((a, x) => a + x.from_reserve + x.from_other, 0n);
      expect(paid).toBe(r.import_cost);
      expect(r.allocated.reduce((a, x) => a + x.from_other, 0n) <= town.funds.other).toBe(true);
      expect(planRelief(g.shuffle(people), town, eco, lot)).toEqual(r);
    }
  });
});

describe('町の備え', () => {
  const law = eco.initial_laws.reserve_release;
  const d = { relief_yesterday: 0, unfilled_yesterday: 0, bread_ref: 200n, bakery_target: 90, council_kg: 0, bakery_bread: 0, bakery_wheat: 0, town_wheat: 300 };
  it('救済用のパンの買い', () => {
    expect(reliefBreadBuy(0, 200n, eco)).toBeNull();
    expect(reliefBreadBuy(4, 210n, eco)).toEqual({ qty: 4, limit: 210n });
  });
  it('救済・品切れは不足の見込み、法と議会の分はパン屋の目標在庫、全体は備蓄の残りで止める', () => {
    expect(wheatReleaseQty({ ...d, relief_yesterday: 2, unfilled_yesterday: 5 }, law, eco)).toMatchObject({ kg: 7, wanted: 7, limited_by: 'none' });
    expect(wheatReleaseQty({ ...d, relief_yesterday: 3 }, law, eco)).toMatchObject({ kg: 8, wanted: 8, shortage: 3, limited_by: 'none' });
    // 値上がりだけの日も出る（救済・品切れが 0 人なら不足の見込みは 0）。
    expect(wheatReleaseQty({ ...d, bread_ref: 260n }, law, eco)).toMatchObject({ kg: 5, shortage: 0, limited_by: 'none' });
    expect(wheatReleaseQty({ ...d, bread_ref: 260n, bakery_wheat: 87 }, law, eco)).toMatchObject({ kg: 3, bakery_room: 3, limited_by: 'bakery_room' });
    expect(wheatReleaseQty({ ...d, council_kg: 200 }, null, eco)).toMatchObject({ kg: 90, limited_by: 'bakery_room' });
    expect(wheatReleaseQty({ ...d, relief_yesterday: 10, bakery_bread: 2, bakery_wheat: 3 }, null, eco)).toMatchObject({ kg: 5, shortage: 5 });
    expect(wheatReleaseQty({ ...d, relief_yesterday: 10, bakery_wheat: 30 }, null, eco)).toMatchObject({ kg: 0, limited_by: 'shortage' });
    expect(wheatReleaseQty({ ...d, relief_yesterday: 10, bakery_wheat: 90 }, law, eco).kg).toBe(0);
    expect(wheatReleaseQty({ ...d, relief_yesterday: 10, town_wheat: 4 }, law, eco)).toMatchObject({ kg: 4, limited_by: 'stock' });
  });
  it('創設時の法の 2 つの引き金', () => {
    const lawKg = (x: Partial<typeof d>): number => wheatReleaseQty({ ...d, ...x }, law, eco).reasons.law;
    expect([lawKg({ relief_yesterday: 2 }), lawKg({ relief_yesterday: 3 })]).toEqual([0, 5]);
    expect([lawKg({ bread_ref: 259n }), lawKg({ bread_ref: 260n })]).toEqual([0, 5]);
  });
  it('残すべき量', () => {
    expect((['spring', 'summer', 'autumn', 'winter'] as const).map((s) => wheatToKeep(s, 30, 10, eco))).toEqual([1050, 1050, 1950, null]);
  });
  it('品切れの人数に数える人', () => {
    const f: HungryBuyerFacts = {
      had_bread_at_meal: false,
      best_limit: 200n,
      unfilled_by_stockout: true,
      bought_in_emergency: false,
      relieved: false,
      cancelled: false,
      funds_short: false,
      gave_or_sold_bread: false,
    };
    const c = (x: Partial<HungryBuyerFacts>): boolean => countsAsUnfilledHungry({ ...f, ...x }, eco);
    expect(c({})).toBe(true);
    expect(c({ bought_in_emergency: true, had_bread_at_meal: true, unfilled_by_stockout: false })).toBe(true);
    for (const x of [
      { best_limit: 199n },
      { best_limit: null },
      { had_bread_at_meal: true },
      { unfilled_by_stockout: false },
      { relieved: true },
      { cancelled: true },
      { funds_short: true },
      { gave_or_sold_bread: true, bought_in_emergency: true },
    ]) expect(c(x)).toBe(false);
  });
});
