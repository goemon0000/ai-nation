import { describe, expect, it } from 'vitest';
import type { Prng } from '@ai-nation/core';
import { allocateProportional, runAuction, type AuctionOrder } from '../src/index.ts';
import { idLot, lotOf, order, rng, sum, sumBig } from './helpers.ts';

const byActor = (fills: readonly { actor: string; qty: number }[]): Record<string, number> => {
  const m: Record<string, number> = {};
  for (const f of fills) m[f.actor] = (m[f.actor] ?? 0) + f.qty;
  return m;
};

describe('allocateProportional', () => {
  it('切り捨て → 余りの大きい順', () => {
    const r = allocateProportional(10n, [{ id: 'a', weight: 1n }, { id: 'b', weight: 1n }, { id: 'c', weight: 4n }], idLot);
    expect(r.map((s) => s.amount)).toEqual([2n, 2n, 6n]); // 1.67 / 1.67 / 6.67
    expect(r.every((s) => !s.by_lot || s.remainder === 4n)).toBe(true);
  });
  it('同じ余りは抽選のキーの順で、抽選だったと分かる', () => {
    const claims = ['a', 'b', 'c'].map((id) => ({ id, weight: 1n }));
    const r = allocateProportional(1n, claims, (id) => ({ a: '3', b: '1', c: '2' })[id] as string);
    expect(r.map((s) => s.amount)).toEqual([0n, 1n, 0n]);
    expect(r.every((s) => s.by_lot)).toBe(true);
  });
  it('重みが 0 だけなら配らない。重複は例外', () => {
    expect(allocateProportional(5n, [{ id: 'a', weight: 0n }], idLot)[0]?.amount).toBe(0n);
    expect(() => allocateProportional(1n, [{ id: 'a', weight: 1n }, { id: 'a', weight: 1n }], idLot)).toThrow();
  });
  it('性質: 合計が一致し、各人は比例の切り捨てか +1、入力の順に依らない', () => {
    const g = rng('alloc');
    for (let i = 0; i < 1000; i++) {
      const claims = Array.from({ length: g.range(1, 8) }, (_, k) => ({ id: `per_${k}`, weight: BigInt(g.int(6)) }));
      const w = sumBig(claims.map((c) => c.weight));
      const total = BigInt(g.int(50));
      const lot = lotOf(`s${i}`);
      const r = allocateProportional(total, claims, lot);
      expect(sumBig(r.map((s) => s.amount))).toBe(w === 0n ? 0n : total);
      for (const s of r) if (w > 0n) expect([0n, 1n]).toContain(s.amount - (total * s.weight) / w);
      expect(allocateProportional(total, g.shuffle(claims), lot)).toEqual(r);
    }
  });
});

describe('runAuction', () => {
  it('約定量が最大の区間の中で、前回価格に最も近い価格', () => {
    const orders = [order('o1', 'a', 'buy', 200, 10), order('o2', 'b', 'sell', 150, 10)];
    expect(runAuction(orders, 170n, idLot)).toMatchObject({ price: 170n, volume: 10, range: { low: 150n, high: 200n } });
    expect(runAuction(orders, 100n, idLot).price).toBe(150n);
    expect(runAuction(orders, 999n, idLot).price).toBe(200n);
  });
  it('指値の間の価格も候補になる', () => {
    // 151〜199 でも 10 個約定する。
    const r = runAuction([order('o1', 'a', 'buy', 200, 10), order('o2', 'b', 'sell', 150, 10), order('o3', 'c', 'sell', 300, 5)], 180n, idLot);
    expect(r.price).toBe(180n);
  });
  it('交わらなければ約定なし', () => {
    const r = runAuction([order('o1', 'a', 'buy', 100, 1), order('o2', 'b', 'sell', 101, 1)], 100n, idLot);
    expect(r).toMatchObject({ price: null, volume: 0, fills: [] });
    expect(runAuction([], 100n, idLot).price).toBeNull();
  });
  it('限界の価格は主体ごとに集約して比例、主体の中は受付番号の順', () => {
    const r = runAuction(
      [
        order('s1', 'z', 'sell', 100, 9),
        order('b1', 'a', 'buy', 100, 4, 5),
        order('b2', 'a', 'buy', 100, 8, 2),
        order('b3', 'b', 'buy', 100, 6, 1),
      ],
      100n,
      idLot,
    );
    expect(byActor(r.fills)).toEqual({ a: 6, b: 3, z: 9 });
    expect(r.fills.filter((f) => f.actor === 'a').map((f) => [f.order_id, f.qty])).toEqual([['b2', 6]]);
    expect(r.marginal.buy).toMatchObject({ requested: 18, filled: 9 });
    expect(r.marginal.sell).toBeNull();
    expect([r.demand, r.supply]).toEqual([18, 9]);
  });
  it('同じ主体の両方向・重複・0 以下の量と価格は例外', () => {
    expect(() => runAuction([order('o1', 'a', 'buy', 1, 1), order('o2', 'a', 'sell', 1, 1)], 1n, idLot)).toThrow();
    expect(() => runAuction([order('o1', 'a', 'buy', 1, 1), order('o1', 'b', 'buy', 1, 1)], 1n, idLot)).toThrow();
    expect(() => runAuction([order('o1', 'a', 'buy', 1, 0)], 1n, idLot)).toThrow();
    expect(() => runAuction([order('o1', 'a', 'buy', 0, 1)], 1n, idLot)).toThrow();
  });
});

const randomOrders = (g: Prng, maxPrice: number): AuctionOrder[] =>
  Array.from({ length: g.range(0, 14) }, (_, i) => {
    const actor = g.int(8);
    return order(`ord_${i}`, `per_${actor}`, actor % 2 ? 'buy' : 'sell', g.range(1, maxPrice), g.range(1, 9), g.int(10));
  });

describe('板寄せの性質（無作為 3,000 回）', () => {
  it('全価格の総当たりと同じ価格・約定量になり、指値と価格優先を破らない', () => {
    const g = rng('auction');
    for (let i = 0; i < 3000; i++) {
      const max = g.range(2, 25);
      const orders = randomOrders(g, max);
      const last = g.range(1, max + 5);
      const lot = lotOf(`s${i}`);
      const r = runAuction(orders, BigInt(last), lot);

      let best = { volume: 0, price: 0 };
      const volumes: number[] = [];
      for (let p = 1; p <= max; p++) {
        const d = sum(orders.filter((o) => o.side === 'buy' && o.price >= BigInt(p)).map((o) => o.qty));
        const s = sum(orders.filter((o) => o.side === 'sell' && o.price <= BigInt(p)).map((o) => o.qty));
        const volume = Math.min(d, s);
        volumes[p] = volume;
        const nearer = Math.abs(p - last) < Math.abs(best.price - last);
        if (volume > best.volume || (volume === best.volume && volume > 0 && nearer)) best = { volume, price: p };
      }
      expect(r.volume).toBe(best.volume);
      expect(r.price).toBe(best.volume === 0 ? null : BigInt(best.price));
      if (r.price === null || r.range === null) continue;
      for (let p = 1; p <= max; p++) {
        expect(volumes[p] === best.volume).toBe(BigInt(p) >= r.range.low && BigInt(p) <= r.range.high);
      }

      const filled = new Map(r.fills.map((f) => [f.order_id, f.qty]));
      for (const side of ['buy', 'sell'] as const) {
        const mine = orders.filter((o) => o.side === side);
        expect(sum(mine.map((o) => filled.get(o.order_id) ?? 0))).toBe(r.volume);
        for (const o of mine) {
          const q = filled.get(o.order_id) ?? 0;
          expect(q).toBeLessThanOrEqual(o.qty);
          if (q > 0) expect(side === 'buy' ? o.price >= r.price : o.price <= r.price).toBe(true);
          if (q > 0) {
            // 自分より良い価格の注文は全部約定している。
            for (const x of mine) {
              if (side === 'buy' ? x.price > o.price : x.price < o.price) expect(filled.get(x.order_id)).toBe(x.qty);
            }
          }
        }
      }
      expect(runAuction(g.shuffle(orders), BigInt(last), lot)).toEqual(r);
    }
  });
  it('同じ価格の注文を分けても、主体の取り分は変わらない', () => {
    const g = rng('split');
    for (let i = 0; i < 1000; i++) {
      const orders = randomOrders(g, 12);
      const lot = lotOf(`s${i}`);
      const split = orders.flatMap((o) => {
        if (o.qty === 1) return [o];
        const q = g.range(1, o.qty - 1);
        return [{ ...o, qty: q }, { ...o, order_id: `${o.order_id}9`, qty: o.qty - q, accept_no: g.int(10) }];
      });
      const a = runAuction(orders, 6n, lot);
      const b = runAuction(split, 6n, lot);
      expect(b.price).toBe(a.price);
      expect(byActor(b.fills)).toEqual(byActor(a.fills));
    }
  });
  it('2 万件の注文を解ける', () => {
    const g = rng('big');
    const orders = Array.from({ length: 20000 }, (_, i) => order(`ord_${i}`, `per_${i}`, i % 2 ? 'buy' : 'sell', g.range(90, 225), g.range(1, 40), i));
    const t = performance.now();
    expect(runAuction(orders, 150n, idLot).volume).toBeGreaterThan(0);
    expect(performance.now() - t).toBeLessThan(5000);
  });
});
