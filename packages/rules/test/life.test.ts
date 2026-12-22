import { describe, expect, it } from 'vitest';
import { canSow, drawYearWeather, forecast, harvestYield, tendRoom, isSpoiled, nextHunger, storeWithinCapacity, workableSlots } from '../src/index.ts';
import { eco, rng } from './helpers.ts';

describe('暮らし', () => {
  it('hunger は食べなければ +1、食べれば −1（下限 0）', () => {
    expect([nextHunger(0, false, eco), nextHunger(3, true, eco), nextHunger(0, true, eco)]).toEqual([1, 2, 0]);
  });
  it('働ける枠は 32 から 8 ずつ、下限 8', () => {
    expect([0, 1, 2, 3, 4, 100].map((h) => workableSlots(h, eco))).toEqual([32, 24, 16, 8, 8, 8]);
  });
  it('パンは焼いた日から 3 日で消え、小麦は腐らない', () => {
    expect([12, 13].map((d) => isSpoiled('bread', 10, d, eco))).toEqual([false, true]);
    expect(isSpoiled('wheat', 0, 999, eco)).toBe(false);
  });
});

describe('農業', () => {
  it('春夏秋の最初の 5 日だけまける', () => {
    const days = Array.from({ length: 120 }, (_, d) => d).filter((d) => canSow(d, eco));
    expect(days).toEqual([0, 1, 2, 3, 4, 30, 31, 32, 33, 34, 60, 61, 62, 63, 64]);
  });
  it('収量は世話の割合で減り、満作で頭打ち、切り捨ては 1 回', () => {
    expect(harvestYield(10000, 480, eco)).toMatchObject({ kg: 150, truncated: false });
    expect(harvestYield(10000, 9999, eco).kg).toBe(150);
    expect(harvestYield(10000, 464, eco).kg).toBe(145);
    expect(harvestYield(9500, 480, eco)).toMatchObject({ kg: 142, truncated: true });
    expect(harvestYield(6500, 333, eco).kg).toBe(67); // 67.64
    expect(harvestYield(12000, 0, eco).kg).toBe(0);
  });
  it('容量を超えた分は失われる', () => {
    expect(storeWithinCapacity(2900, 200, 3000)).toEqual({ stored: 100, lost: 100 });
    expect(storeWithinCapacity(3100, 5, 3000)).toEqual({ stored: 0, lost: 5 });
  });
});

describe('天候', () => {
  it('仕様 §5 の全組み合わせ: 期待 3,675・最低 3,290・3,600 未満が約 54%', () => {
    const f = eco.production.farm;
    const net = (c: number): number => 10 * (Number(harvestYield(c, 480, eco).kg) - f.seed_kg_per_parcel);
    let mean = 0;
    let below = 0;
    let min = Infinity;
    const n = eco.weather.normal;
    const add = (p: number, total: number): void => {
      mean += p * total;
      if (total < 3600) below += p;
      min = Math.min(min, total);
    };
    for (const a of n) for (const b of n) {
      const ab = (a.weight_bp / 1e4) * (b.weight_bp / 1e4);
      for (const bad of eco.weather.bad_coef_bp) add((0.75 * ab) / 3, net(a.coef_bp) + net(b.coef_bp) + net(bad));
      for (const c of n) add(0.25 * ab * (c.weight_bp / 1e4), net(a.coef_bp) + net(b.coef_bp) + net(c.coef_bp));
    }
    expect(min).toBe(3290);
    // 1 区画ごとに切り捨てると期待値は仕様の 3,675 より少し下がる。
    expect(Math.abs(mean - 3675)).toBeLessThan(20);
    expect(below).toBeGreaterThan(0.5);
    expect(below).toBeLessThan(0.58);
  });
  it('抽選は決定的で、割合が設定に近い', () => {
    let bad = 0;
    const seasons: Record<string, number> = { spring: 0, summer: 0, autumn: 0 };
    for (let y = 0; y < 4000; y++) {
      const w = drawYearWeather(rng('weather', y), eco);
      expect(drawYearWeather(rng('weather', y), eco)).toEqual(w);
      const poor = Object.entries(w.coef_bp).filter(([, c]) => c < 9500);
      expect(poor.map(([s]) => s)).toEqual(w.bad_year ? [w.bad_season] : []);
      if (w.bad_season) {
        bad++;
        seasons[w.bad_season] = (seasons[w.bad_season] as number) + 1;
      }
    }
    expect(Math.abs(bad / 4000 - 0.75)).toBeLessThan(0.03);
    for (const k of Object.values(seasons)) expect(Math.abs(k / bad - 1 / 3)).toBeLessThan(0.04);
  });
  it('予報の幅は本当の係数を含み、隣り合う 2 階級', () => {
    const ids = eco.weather.forecast_classes.map((c) => c.id);
    for (const c of [6000, 6500, 7000, 9500, 10000, 10500, 12000]) {
      const seen = new Set<string>();
      for (let i = 0; i < 40; i++) {
        const f = forecast(c, rng(`forecast${c}`, i), eco);
        expect(c >= f.min_coef_bp && c <= f.max_coef_bp).toBe(true);
        expect(ids.indexOf(f.to) - ids.indexOf(f.from)).toBe(1);
        seen.add(f.from);
      }
      expect(seen.size).toBe(c === 12000 || c < 8000 ? 1 : 2);
    }
  });
});

describe('世話の枠', () => {
  it('1 日 32 枠まで、満作の 480 枠を超えない', () => {
    expect([tendRoom(0, 0, eco), tendRoom(16, 100, eco), tendRoom(32, 100, eco), tendRoom(0, 470, eco), tendRoom(0, 480, eco)]).toEqual([32, 16, 0, 10, 0]);
  });
});
