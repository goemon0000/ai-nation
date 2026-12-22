// Moving assets between shards with the existing operations only (ADR-0014 §5).
import { describe, expect, it } from 'vitest';
import { openSystemAccounts, type LedgerOp } from '../src/index.ts';
import { ANN, BOB, emptyBook, hld, town, type Book } from './helpers.ts';

const EVE = 'acc_10002';

function otherShard(): Book {
  const b = emptyBook();
  b.run(...openSystemAccounts(), { op: 'open', acc: EVE, owner: 'per_10002', kind: 'entity' });
  return b;
}

/** World totals over both shards, for one asset. */
function world(books: Book[], asset: string): { issued: bigint; owned: bigint; transit: bigint; clearing: bigint; underway: bigint } {
  const sum = (acc: string): bigint => books.reduce((s, b) => s + b.view.balance(acc, asset), 0n);
  const owned = books
    .flatMap((b) => Object.entries(b.state.accounts).filter(([, a]) => a.kind === 'entity').map(([acc]) => b.view.balance(acc, asset)))
    .reduce((s, x) => s + x, 0n);
  const [transit, clearing] = [sum('transit'), sum('ext:clearing')];
  return { issued: -(sum('ext:issue') + sum('ext:produce')), owned, transit, clearing, underway: transit + clearing };
}

const post = (asset: string, from: string, to: string, amt: string): LedgerOp => ({
  op: 'post',
  asset,
  legs: [[from, `-${amt}`], [to, amt]],
});

describe('transfer between shards', () => {
  for (const [asset, amt, total] of [['NAT', '250', 1500n], ['bread:12', '3', 7n]] as const) {
    it(`${asset}: sent, received, confirmed`, () => {
      const [a, z] = [town(), otherShard()];
      const now = () => world([a, z], asset);
      const expectConserved = (): void => {
        const w = now();
        expect(w.issued).toBe(total);
        expect(w.owned + w.underway).toBe(total);
      };
      expectConserved();
      a.run(post(asset, ANN, 'transit', amt));
      expectConserved();
      expect(now().underway).toBe(BigInt(amt));
      z.run(post(asset, 'ext:clearing', EVE, amt));
      expectConserved();
      expect(now()).toMatchObject({ transit: BigInt(amt), clearing: -BigInt(amt), underway: 0n });
      a.run(post(asset, 'transit', 'ext:clearing', amt));
      expectConserved();
      expect(now()).toMatchObject({ owned: total, transit: 0n, clearing: 0n });
    });
    it(`${asset}: refused and returned`, () => {
      const [a, z] = [town(), otherShard()];
      a.run(post(asset, ANN, 'transit', amt), post(asset, 'transit', ANN, amt));
      expect(world([a, z], asset)).toEqual({ issued: total, owned: total, transit: 0n, clearing: 0n, underway: 0n });
    });
  }
  it('can be sent out of a hold, and transit cannot pay more than it has', () => {
    const a = town();
    a.run({ op: 'hold', id: hld(1), acc: ANN, asset: 'NAT', amt: '100', purpose: 'mail' });
    a.run({ op: 'use', hold: hld(1), legs: [['transit', '100']] });
    a.refuses('INSUFFICIENT', post('NAT', 'transit', BOB, '101'));
    a.run(post('NAT', 'transit', 'ext:clearing', '100'));
    expect(a.view.balance('ext:clearing', 'NAT')).toBe(100n);
  });
});
