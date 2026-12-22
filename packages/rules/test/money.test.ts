import { describe, expect, it } from 'vitest';
import {
  defaultBreadBuy,
  defaultPublicWorksBudget,
  distributable,
  distribute,
  incomeTax,
  proxyBakeryWheatBuy,
  proxyBreadAsk,
  referencePrice,
  scalePrice,
  shiftWage,
  splitEarly,
} from '../src/index.ts';
import { eco, idLot, rng, rules, sumBig } from './helpers.ts';

describe('賃金・税', () => {
  it('勤務 1 回分を 1 回だけ切り捨てる', () => {
    expect(shiftWage(100n, 4, 4)).toEqual({ wage: 100n, dropped: 0n });
    expect(shiftWage(101n, 3, 4)).toEqual({ wage: 75n, dropped: 3n }); // 303 / 4
  });
  it('所得税は切り捨て、端数は納税者に残る', () => {
    expect(incomeTax(99n, 2000)).toEqual({ tax: 19n, net: 80n, dropped: 8000n });
    expect(incomeTax(0n, 2000).tax).toBe(0n);
    expect(() => incomeTax(1n, 10001)).toThrow();
  });
});

describe('分配', () => {
  it('運転資金を割らない', () => {
    expect(distributable(500n, 200n)).toBe(300n);
    expect(distributable(100n, 200n)).toBe(0n);
  });
  it('口数で比例、端数は余りの大きい順', () => {
    const r = distribute(201n, 5000, [{ id: 'per_1', units: 1 }, { id: 'per_2', units: 2 }], idLot);
    expect(r.total).toBe(100n);
    expect(r.shares.map((s) => s.amount)).toEqual([33n, 67n]);
    expect(distribute(201n, 5000, [], idLot).total).toBe(0n);
  });
});

describe('既定の公共事業（経済 §10）', () => {
  const b = (cash: bigint, holds: bigint, relief: bigint) => defaultPublicWorksBudget({ cash, holds_except_relief: holds, relief_reserve: relief }, eco);
  it('max(0, 現金 − 積立以外の予約 − max(1,200 NAT, 積立))', () => {
    expect(b(200000n, 10000n, 6300n).total).toBe(70000n);
    expect(b(200000n, 10000n, 150000n).total).toBe(40000n);
    expect(b(120000n, 0n, 6300n).total).toBe(0n);
    expect(b(100000n, 50000n, 0n).total).toBe(0n);
  });
  it('30 日に分け、端数は早い日に', () => {
    const r = b(120031n, 0n, 0n);
    expect(r.per_day).toHaveLength(30);
    expect(r.per_day.slice(0, 2)).toEqual([2n, 1n]);
    expect(sumBig(r.per_day)).toBe(31n);
  });
  it('行商人の 1 日の上限は早い回に寄せる', () => {
    expect(splitEarly(5, 4)).toEqual([2, 1, 1, 1]);
    expect(splitEarly(1, 4)).toEqual([1, 0, 0, 0]);
  });
});

describe('参考価格・指値', () => {
  it('出来高加重中央値。間なら低い方', () => {
    expect(referencePrice([{ price: 100n, qty: 5 }, { price: 200n, qty: 5 }], 1n).price).toBe(100n);
    expect(referencePrice([{ price: 200n, qty: 6 }, { price: 100n, qty: 5 }], 1n).price).toBe(200n);
    expect(referencePrice([], 150n)).toEqual({ price: 150n, volume: 0, carried: true });
  });
  it('性質: 1 個ずつに展開した中央値（低い方）と一致', () => {
    const g = rng('median');
    for (let i = 0; i < 1000; i++) {
      const trades = Array.from({ length: g.range(1, 9) }, () => ({ price: BigInt(g.range(1, 9)), qty: g.range(1, 7) }));
      const flat = trades.flatMap((t) => Array.from({ length: t.qty }, () => Number(t.price))).sort((a, b) => a - b);
      expect(referencePrice(trades, 1n).price).toBe(BigInt(flat[Math.ceil(flat.length / 2) - 1] as number));
    }
  });
  it('倍率は切り捨て', () => expect(scalePrice(151n, 11000)).toBe(166n));
  it('個人の既定のパンの買い', () => {
    expect(defaultBreadBuy(2, 200n, rules)).toBeNull();
    expect(defaultBreadBuy(1, 200n, rules)).toEqual({ qty: 1, limit: 240n });
    expect(defaultBreadBuy(1, 290n, rules)).toEqual({ qty: 1, limit: 300n });
    expect(defaultBreadBuy(0, 200n, rules)).toEqual({ qty: 1, limit: 300n });
  });
  it('パン屋の代行', () => {
    expect(proxyBakeryWheatBuy(50, 30, 150n, rules)).toEqual({ qty: 40, limit: 165n });
    expect(proxyBakeryWheatBuy(90, 30, 150n, rules)).toBeNull();
    expect(proxyBreadAsk(175n, 200n, rules)).toBe(200n);
    expect(proxyBreadAsk(190n, 200n, rules)).toBe(209n);
  });
});
