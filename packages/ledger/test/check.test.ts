// The checks must see damage: each case breaks a sound state by hand.
import { describe, expect, it } from 'vitest';
import { checkLedger, checkLedgerDerived, deriveLedger, emptyLedger, type LedgerDerived } from '../src/index.ts';
import { ANN, BOB, TOWN, hld, town, type Book } from './helpers.ts';

type Loose = any;

function sample(): Book {
  const b = town();
  b.run(
    { op: 'relabel', acc: ANN, from: 'wheat', to: 'wheat:bake', amt: '30' },
    { op: 'hold', id: hld(1), acc: TOWN, asset: 'NAT', amt: '300', purpose: 'public_works' },
    { op: 'hold', id: hld(2), acc: TOWN, asset: 'NAT', amt: '100', purpose: 'public_works', parent: hld(1) },
    { op: 'hold', id: hld(3), acc: TOWN, asset: 'NAT', amt: '40', purpose: 'wage', parent: hld(2) },
    { op: 'hold', id: hld(4), acc: ANN, asset: 'bread:12', amt: '7', purpose: 'order' },
  );
  return b;
}

const STATE_DAMAGE: [string, (s: Loose) => void, RegExp][] = [
  ['money from nowhere', (s) => (s.balances[ANN].NAT += 1n), /asset NAT: balances add up to 1$/],
  ['a negative account', (s) => { s.balances[BOB] = { NAT: -1n }; s.balances[ANN].NAT += 1n; }, /balance acc_20001 NAT: negative/],
  ['negative transit', (s) => { s.balances.transit = { NAT: -1n }; s.balances[ANN].NAT += 1n; }, /balance transit NAT: negative/],
  ['holds above the balance', (s) => { s.balances[ANN]['bread:12'] = 6n; s.balances['ext:spoil'] = { 'bread:12': 1n }; }, /holds on acc_10001 bread:12: 7 of 6/],
  ['a balance gone under a hold', (s) => { delete s.balances[ANN]['bread:12']; s.balances['ext:spoil'] = { 'bread:12': 7n }; }, /holds on acc_10001 bread:12: 7 of 0/],
  ['a relabel across goods', (s) => { s.balances['ext:relabel'].wheat += 1n; s.balances[ANN].wheat -= 1n; }, /ext:relabel: lots of wheat add up to 1/],
  ['NAT in a goods account', (s) => { s.balances['ext:spoil'] = { NAT: 1n }; s.balances[ANN].NAT -= 1n; }, /ext:spoil NAT: not for NAT/],
  ['a zero entry', (s) => (s.balances[ANN].stone = 0n), /zero entry/],
  ['an empty account entry', (s) => (s.balances[BOB] = {}), /balance acc_20001: empty entry/],
  ['a number instead of a bigint', (s) => (s.balances[ANN].NAT = 1000), /not a bigint/],
  ['a bad asset name', (s) => (s.balances[ANN]['NAT:1'] = 1n), /not an asset name/],
  ['a balance without an account', (s) => delete s.accounts[ANN], /balance acc_10001: no such account/],
  ['two accounts for one owner', (s) => (s.accounts[BOB].owner = 'per_10001'), /already has/],
  ['a wrong kind', (s) => (s.accounts[ANN].kind = 'external'), /account acc_10001: kind external/],
  ['an entity without an owner', (s) => (s.accounts[ANN].owner = null), /account acc_10001: owner null/],
  ['a hold that lost its formula', (s) => (s.holds[hld(4)].used = 1n), /hold hld_40001: 7 != used 1/],
  ['a negative part', (s) => { s.holds[hld(4)].used = -1n; s.holds[hld(4)].left = 8n; }, /negative or empty amount/],
  ['a hold amount that is not a bigint', (s) => (s.holds[hld(4)].left = 7), /amount is not a bigint/],
  ['use not passed to the parent', (s) => { s.holds[hld(3)].used = 10n; s.holds[hld(3)].left = 30n; }, /hold hld_20001: lent 40, children have 30/],
  ['use not passed to the grandparent', (s) => {
    s.holds[hld(3)].used = 10n; s.holds[hld(3)].left = 30n;
    s.holds[hld(2)].used = 10n; s.holds[hld(2)].lent = 30n;
  }, /hold hld_10001: lent 100, children have 90/],
  ['a wrong child count', (s) => (s.holds[hld(2)].children = 2), /counts 2 children, has 1/],
  ['a parent that is gone', (s) => delete s.holds[hld(2)], /hold hld_30001: parent hld_20001 is gone/],
  ['a child on another account', (s) => (s.holds[hld(3)].acc = ANN), /hold hld_30001: not on the account and asset/],
  ['a parent of the wrong purpose', (s) => (s.holds[hld(2)].purpose = 'wage'), /parent hld_20001 is for wage/],
  ['a cycle', (s) => (s.holds[hld(1)].parent = hld(3)), /is its own ancestor/],
  ['closing with something left', (s) => (s.holds[hld(2)].closing = true), /closing but 60 left/],
  ['a finished hold', (s) => { s.holds[hld(4)].left = 0n; s.holds[hld(4)].used = 7n; }, /hold hld_40001: finished but still there/],
  ['a hold on an external account', (s) => (s.holds[hld(4)].acc = 'ext:produce'), /cannot have holds/],
];

describe('checkLedger', () => {
  it('an empty ledger is sound', () => {
    expect(checkLedger(emptyLedger())).toEqual([]);
    expect(checkLedgerDerived(emptyLedger(), deriveLedger(emptyLedger()))).toEqual([]);
  });
  it('finds nothing in a sound state', () => {
    expect(checkLedger(sample().state)).toEqual([]);
  });
  for (const [name, damage, message] of STATE_DAMAGE) {
    it(`sees ${name}`, () => {
      const { state } = sample();
      damage(state);
      expect(checkLedger(state).join('\n')).toMatch(new RegExp(message.source, 'm'));
    });
  }
});

const INDEX_DAMAGE: [string, (d: LedgerDerived) => void, RegExp][] = [
  ['a wrong held sum', (d) => d.held.get(TOWN)?.set('NAT', 299n), /held acc_30001 NAT: 299, expected 300/],
  ['a missing account in held', (d) => d.held.delete(ANN), /held acc_10001: missing/],
  ['a leftover empty map', (d) => d.held.set(BOB, new Map()), /held acc_20001: should not be there/],
  ['lots out of order', (d) => d.lots.get(ANN)?.get('bread')?.reverse(), /lots acc_10001 bread: bread:12,bread:9, expected bread:9,bread:12/],
  ['a missing lot', (d) => d.lots.get(ANN)?.get('bread')?.pop(), /lots acc_10001 bread/],
  ['a wrong number of holders', (d) => d.holders.set('bread:12', 2), /holders bread:12: 2, expected 1/],
  ['a missing owner', (d) => d.accountByOwner.delete('per_10001'), /accountByOwner per_10001: undefined, expected acc_10001/],
];

describe('checkLedgerDerived', () => {
  for (const [name, damage, message] of INDEX_DAMAGE) {
    it(`sees ${name}`, () => {
      const { state } = sample();
      const derived = deriveLedger(state);
      expect(checkLedgerDerived(state, derived)).toEqual([]);
      damage(derived);
      const found = checkLedgerDerived(state, derived);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(message);
    });
  }
});
