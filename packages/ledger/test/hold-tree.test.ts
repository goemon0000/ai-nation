import { describe, expect, it } from 'vitest';
import type { LedgerOp } from '../src/index.ts';
import { ANN, BOB, TOWN, hld, parts, town, type Book } from './helpers.ts';

const [G, P, C, D] = [hld(1), hld(2), hld(3), hld(4)] as [string, string, string, string];

const works = (id: string, amt: string, parent?: string): LedgerOp => ({
  op: 'hold',
  id,
  acc: TOWN,
  asset: 'NAT',
  amt,
  purpose: 'public_works',
  ...(parent === undefined ? {} : { parent }),
});
const wage = (id: string, amt: string, parent: string): LedgerOp => ({ ...works(id, amt, parent), purpose: 'wage' }) as LedgerOp;

/** Budget G (300 of the 500 of the town) > project P (200) > wage C (50). */
function three(): Book {
  const b = town();
  b.run(works(G, '300'));
  b.run(works(P, '200', G));
  b.run(wage(C, '50', P));
  return b;
}
const available = (b: Book): bigint => b.view.available(TOWN, 'NAT');

// parts() = used, released, lent, left
describe('three levels', () => {
  it('making children only moves what is left', () => {
    const b = three();
    expect(parts(b, G)).toEqual([0n, 0n, 200n, 100n]);
    expect(parts(b, P)).toEqual([0n, 0n, 50n, 150n]);
    expect(parts(b, C)).toEqual([0n, 0n, 0n, 50n]);
    expect(b.view.held(TOWN, 'NAT')).toBe(300n);
    expect(available(b)).toBe(200n);
  });
  it('use goes up to every ancestor', () => {
    const b = three();
    b.run({ op: 'use', hold: C, legs: [[BOB, '30'], [TOWN, '10']] });
    expect(parts(b, C)).toEqual([40n, 0n, 0n, 10n]);
    expect(parts(b, P)).toEqual([40n, 0n, 10n, 150n]);
    expect(parts(b, G)).toEqual([40n, 0n, 160n, 100n]);
    expect(b.view.balance(TOWN, 'NAT')).toBe(470n);
    expect(available(b)).toBe(210n); // the tax came back and is free
  });
  it('release stops at the nearest open parent', () => {
    const b = three();
    b.run({ op: 'release', hold: C, amt: '20' });
    expect(parts(b, C)).toEqual([0n, 20n, 0n, 30n]);
    expect(parts(b, P)).toEqual([0n, 0n, 30n, 170n]);
    expect(parts(b, G)).toEqual([0n, 0n, 200n, 100n]);
    b.run({ op: 'close', hold: C });
    expect(parts(b, C)).toBeNull();
    expect(parts(b, P)).toEqual([0n, 0n, 0n, 200n]);
    expect(available(b)).toBe(200n);
    b.run({ op: 'close', hold: P });
    expect(parts(b, G)).toEqual([0n, 0n, 0n, 300n]);
    b.run({ op: 'close', hold: G });
    expect(available(b)).toBe(500n);
  });
  it('using everything removes the whole chain', () => {
    const b = town();
    b.run(works(G, '300'), works(P, '300', G), wage(C, '300', P));
    expect(parts(b, G)).toEqual([0n, 0n, 300n, 0n]);
    b.run({ op: 'use', hold: C, legs: [[BOB, '299']] });
    expect(parts(b, G)).toEqual([299n, 0n, 1n, 0n]);
    b.run({ op: 'use', hold: C, legs: [[BOB, '1']] });
    expect(b.state.holds).toEqual({});
  });
});

describe('closing', () => {
  it('a closed parent waits for its children and refuses new ones', () => {
    const b = three();
    b.run({ op: 'close', hold: P });
    expect(b.view.hold(P)).toMatchObject({ closing: true, released: 150n, lent: 50n, left: 0n });
    expect(parts(b, G)).toEqual([0n, 0n, 50n, 250n]);
    b.refuses('HOLD_CLOSING', wage(D, '1', P));
    b.refuses('HOLD_CLOSING', { op: 'use', hold: P, legs: [[BOB, '1']] });
    b.refuses('HOLD_CLOSING', { op: 'release', hold: P, amt: '1' });
    b.refuses('HOLD_CLOSING', { op: 'close', hold: P });
    // The child still pays, and what it gives back passes through P to G.
    b.run({ op: 'use', hold: C, legs: [[BOB, '10']] }, { op: 'release', hold: C, amt: '15' });
    expect(parts(b, P)).toEqual([10n, 165n, 25n, 0n]);
    expect(parts(b, G)).toEqual([10n, 0n, 25n, 265n]);
    b.run({ op: 'close', hold: C });
    expect(parts(b, P)).toBeNull();
    expect(parts(b, G)).toEqual([10n, 0n, 0n, 290n]);
  });
  it('when every ancestor is closing, the money becomes available', () => {
    const b = three();
    b.run({ op: 'close', hold: G });
    expect(available(b)).toBe(300n);
    b.run({ op: 'close', hold: P });
    expect(parts(b, G)).toEqual([0n, 250n, 50n, 0n]);
    expect(available(b)).toBe(450n);
    b.run({ op: 'release', hold: C, amt: '20' });
    expect(parts(b, P)).toEqual([0n, 170n, 30n, 0n]);
    expect(parts(b, G)).toEqual([0n, 270n, 30n, 0n]);
    expect(available(b)).toBe(470n);
    b.run({ op: 'use', hold: C, legs: [[BOB, '30']] });
    expect(b.state.holds).toEqual({});
    expect(available(b)).toBe(470n);
  });
  it('an open parent between a child and a closing grandparent keeps the money', () => {
    const b = three();
    b.run({ op: 'close', hold: G }, { op: 'close', hold: C });
    expect(parts(b, P)).toEqual([0n, 0n, 0n, 200n]);
    expect(parts(b, G)).toEqual([0n, 100n, 200n, 0n]);
    b.run({ op: 'close', hold: P });
    expect(b.state.holds).toEqual({});
    expect(available(b)).toBe(500n);
  });
  it('waits for all children', () => {
    const b = three();
    b.run(wage(D, '60', P), { op: 'close', hold: P }, { op: 'close', hold: C });
    expect(b.view.hold(P)).toMatchObject({ closing: true, children: 1, lent: 60n });
    b.run({ op: 'use', hold: D, legs: [[BOB, '60']] });
    expect(parts(b, P)).toBeNull();
  });
});

describe('holds that can be parents', () => {
  it('stay when nothing is left, until closed', () => {
    const b = town();
    b.run(works(G, '100'), { op: 'release', hold: G, amt: '40' }, { op: 'use', hold: G, legs: [[BOB, '60']] });
    expect(parts(b, G)).toEqual([60n, 40n, 0n, 0n]);
    b.refuses('INSUFFICIENT', wage(C, '1', G));
    b.run({ op: 'close', hold: G });
    expect(b.state.holds).toEqual({});
  });
  it('an empty child still counts as a child', () => {
    const b = town();
    b.run(works(G, '100'), works(P, '100', G), { op: 'release', hold: P, amt: '100' });
    expect(parts(b, P)).toEqual([0n, 100n, 0n, 0n]);
    b.run({ op: 'use', hold: G, legs: [[BOB, '100']] });
    expect(b.view.hold(G)).toMatchObject({ used: 100n, children: 1 });
    b.run({ op: 'close', hold: P });
    expect(b.state.holds).toEqual({});
  });
  it('children need a parent for that, on the same account and asset, with enough left', () => {
    const b = three();
    b.refuses('NOT_A_PARENT', wage(D, '1', C));
    b.refuses('NO_HOLD', wage(D, '1', hld(9)));
    b.refuses('INSUFFICIENT', wage(D, '151', P)); // the town has 200 available, P only 150
    b.refuses('BAD_ACCOUNT', { ...wage(D, '1', P), acc: ANN } as LedgerOp);
    b.refuses('BAD_ASSET', { ...wage(D, '1', P), asset: 'wheat' } as LedgerOp);
    b.refuses('HOLD_EXISTS', wage(P, '1', P));
  });
  it('what spoils out of a child has to be used, because a release only goes to the parent', () => {
    const b = town();
    const food: LedgerOp = { op: 'hold', id: G, acc: ANN, asset: 'bread:9', amt: '5', purpose: 'food_subsidy' };
    b.run(food, { ...food, id: C, amt: '3', purpose: 'meal', parent: G } as LedgerOp);
    b.refuses(
      'INSUFFICIENT',
      { op: 'release', hold: C, amt: '3' },
      { op: 'post', asset: 'bread:9', legs: [[ANN, '-3'], ['ext:spoil', '3']] },
    );
    b.run({ op: 'use', hold: C, legs: [['ext:spoil', '3']] }, { op: 'use', hold: G, legs: [['ext:spoil', '2']] });
    expect(b.state.holds).toEqual({});
    expect(b.view.balance(ANN, 'bread:9')).toBe(0n);
  });
});
