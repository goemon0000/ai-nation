import { describe, expect, it } from 'vitest';
import { runBreadEmergency, runWheatBuyback, runWheatRelease, type EmergencyBuyer } from '../src/index.ts';
import { eco, idLot, lotOf, order, rng, sum } from './helpers.ts';

describe('wheat_release', () => {
  it('参考価格以上の買いだけに、参考価格で比例配分する', () => {
    const r = runWheatRelease(
      [order('o1', 'org_1', 'buy', 165, 20), order('o2', 'org_2', 'buy', 150, 10), order('o3', 'org_3', 'buy', 149, 50)],
      9,
      150n,
      idLot,
    );
    expect(r).toMatchObject({ price: 150n, eligible: 30, volume: 9 });
    expect(r.fills.map((f) => [f.actor, f.qty])).toEqual([['org_1', 6], ['org_2', 3]]);
  });
  it('足りれば全部。残りは次の時へ', () => {
    const r = runWheatRelease([order('o1', 'org_1', 'buy', 165, 4)], 10, 150n, idLot);
    expect(r).toMatchObject({ volume: 4, offered: 10, shares: null });
  });
  it('売り注文が混ざれば例外', () => {
    expect(() => runWheatRelease([order('o1', 'org_1', 'sell', 150, 4)], 10, 150n, idLot)).toThrow();
  });
});

describe('wheat_buyback', () => {
  const sells = [order('o1', 'per_1', 'sell', 150, 300), order('o2', 'per_2', 'sell', 90, 100), order('o3', 'per_3', 'sell', 151, 500)];
  it.each([
    [{ capacity_room: 200, funds: 99999999n, private_wheat: 9999, keep: 1950 }, 200, ['capacity']],
    [{ capacity_room: 300, funds: 15149n, private_wheat: 9999, keep: 1950 }, 100, ['funds']],
    [{ capacity_room: 300, funds: 99999999n, private_wheat: 1990, keep: 1950 }, 40, ['keep']],
    [{ capacity_room: 300, funds: 99999999n, private_wheat: 1000, keep: 1950 }, 0, ['keep']],
    [{ capacity_room: 900, funds: 99999999n, private_wheat: 9999, keep: 1950 }, 400, ['orders']],
  ])('総量は 3 つの最小 %#', (town, volume, by) => {
    const r = runWheatBuyback(sells, town, eco, idLot);
    expect(r.price).toBe(150n);
    expect(r.volume).toBe(volume);
    expect(r.limited_by).toEqual(by);
    expect(r.fills.some((f) => f.actor === 'per_3')).toBe(false);
  });
  it('比例配分なので、売り手が何人でも残すべき量を割らない', () => {
    const g = rng('buyback');
    for (let i = 0; i < 500; i++) {
      const orders = Array.from({ length: g.range(1, 9) }, (_, k) => order(`ord_${k}`, `per_${g.int(5)}`, 'sell', g.range(140, 155), g.range(1, 60), k));
      const held = sum(orders.map((o) => o.qty)) + g.int(50);
      const keep = g.int(300);
      const town = { capacity_room: g.int(200), funds: BigInt(g.int(30000)), private_wheat: held, keep };
      const r = runWheatBuyback(orders, town, eco, lotOf(`s${i}`));
      expect(sum(r.fills.map((f) => f.qty))).toBe(r.volume);
      if (r.volume > 0) expect(held - r.volume).toBeGreaterThanOrEqual(keep);
      expect(BigInt(r.volume) * 150n).toBeLessThanOrEqual(town.funds);
      expect(r.volume).toBeLessThanOrEqual(town.capacity_room);
    }
  });
});

describe('bread_emergency', () => {
  const who = (person_id: string, over: Partial<EmergencyBuyer> = {}): EmergencyBuyer => ({ person_id, bread: 0, ate_today: false, received_today: 0, ...over });
  const buy = (n: number, price = 300, qty = 1): ReturnType<typeof order> => order(`ord_${n}`, `per_${n}`, 'buy', price, qty, n);
  it('条件を満たす人に上限価格で 1 個ずつ', () => {
    const r = runBreadEmergency(
      [buy(1, 300, 5), buy(2, 299), buy(3), buy(4), buy(5), buy(6), order('ord_7', 'per_1', 'buy', 400, 1, 9)],
      [who('per_1'), who('per_2'), who('per_3', { bread: 1 }), who('per_4', { ate_today: true }), who('per_5', { received_today: 1 })],
      { local_sell_left: 0, import_left: 30 },
      eco,
      idLot,
    );
    expect(r).toEqual({ price: 300n, opened: true, sales: [{ person_id: 'per_1', order_id: 'ord_7' }], missed: [], by_lot: false });
  });
  it('町内の売りが残っていれば動かない', () => {
    expect(runBreadEmergency([buy(1)], [who('per_1')], { local_sell_left: 1, import_left: 30 }, eco, idLot)).toMatchObject({ opened: false, sales: [] });
  });
  it('枠が足りなければ抽選', () => {
    const key = (id: string): string => ({ per_1: 'c', per_2: 'a', per_3: 'b' })[id] as string;
    const r = runBreadEmergency([buy(1), buy(2), buy(3)], [who('per_1'), who('per_2'), who('per_3')], { local_sell_left: 0, import_left: 2 }, eco, key);
    expect(r.sales.map((s) => s.person_id)).toEqual(['per_2', 'per_3']);
    expect(r.missed).toEqual(['per_1']);
    expect(r.by_lot).toBe(true);
  });
});
