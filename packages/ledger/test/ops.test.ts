import { decodeState, encodeState, stateHash } from '@ai-nation/core';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import {
  LedgerError,
  LedgerOp,
  amtToQty,
  applyOps,
  checkLedgerDerived,
  compareAsset,
  deriveLedger,
  goodOf,
  lotOf,
  qtyToAmt,
  startTrial,
} from '../src/index.ts';
import { ANN, BOB, TOWN, codeOf, emptyBook, hld, parts, town } from './helpers.ts';

describe('open', () => {
  it('kind, name and owner must fit together', () => {
    const b = emptyBook();
    b.refuses('BAD_ACCOUNT', { op: 'open', acc: ANN, owner: null, kind: 'entity' });
    b.refuses('BAD_ACCOUNT', { op: 'open', acc: ANN, owner: 'per_10001', kind: 'external' });
    b.refuses('BAD_ACCOUNT', { op: 'open', acc: 'ext:issue', owner: null, kind: 'transit' });
    b.refuses('BAD_ACCOUNT', { op: 'open', acc: 'transit', owner: 'per_10001', kind: 'transit' });
    b.refuses('BAD_ACCOUNT', { op: 'open', acc: 'acc_5', owner: 'per_10001', kind: 'entity' }); // no shard
    b.refuses('BAD_OP', { op: 'open', acc: 'ext:other', owner: null, kind: 'external' });
  });
  it('one account per name and per owner', () => {
    const b = town();
    b.refuses('ACCOUNT_EXISTS', { op: 'open', acc: ANN, owner: 'per_90001', kind: 'entity' });
    b.refuses('OWNER_HAS_ACCOUNT', { op: 'open', acc: 'acc_90001', owner: 'per_10001', kind: 'entity' });
    expect(b.view.accountOf('per_10001')).toBe(ANN);
    expect(b.view.accountOf('per_90001')).toBeUndefined();
  });
});

describe('post', () => {
  it('moves money and goods, and leaves no zero entries', () => {
    const b = town();
    b.run({ op: 'post', asset: 'NAT', legs: [[ANN, '-1000'], [BOB, '990'], [TOWN, '10']] });
    expect(b.view.balance(ANN, 'NAT')).toBe(0n);
    expect(b.view.balance(BOB, 'NAT')).toBe(990n);
    expect(Object.keys(b.state.balances[ANN] ?? {})).not.toContain('NAT');
    b.run({ op: 'post', asset: 'NAT', legs: [[BOB, '-990'], [TOWN, '990']] });
    expect(b.state.balances[BOB]).toBeUndefined();
  });
  it('refuses legs that do not add up, duplicates, zero and unknown accounts', () => {
    const b = town();
    b.refuses('BAD_LEGS', { op: 'post', asset: 'NAT', legs: [[ANN, '-10'], [BOB, '9']] });
    b.refuses('BAD_LEGS', { op: 'post', asset: 'NAT', legs: [[ANN, '-10'], [ANN, '10']] });
    b.refuses('BAD_OP', { op: 'post', asset: 'NAT', legs: [[ANN, '0'], [BOB, '0']] });
    b.refuses('BAD_OP', { op: 'post', asset: 'NAT', legs: [[ANN, '-010'], [BOB, '10']] });
    b.refuses('NO_ACCOUNT', { op: 'post', asset: 'NAT', legs: [[ANN, '-10'], ['acc_90001', '10']] });
  });
  it('takes only the available amount', () => {
    const b = town();
    b.run({ op: 'hold', id: hld(1), acc: ANN, asset: 'NAT', amt: '400', purpose: 'order' });
    b.refuses('INSUFFICIENT', { op: 'post', asset: 'NAT', legs: [[ANN, '-601'], [BOB, '601']] });
    b.run({ op: 'post', asset: 'NAT', legs: [[ANN, '-600'], [BOB, '600']] });
    b.refuses('INSUFFICIENT', { op: 'post', asset: 'bread:12', legs: [[ANN, '-8'], [BOB, '8']] });
  });
  it('NAT crosses the border only through ext:issue and ext:clearing', () => {
    const b = town();
    b.refuses('BAD_ASSET', { op: 'post', asset: 'NAT', legs: [['ext:produce', '-5'], [ANN, '5']] });
    b.refuses('BAD_ASSET', { op: 'post', asset: 'NAT', legs: [[ANN, '-5'], ['ext:consume', '5']] });
    b.refuses('BAD_ACCOUNT', { op: 'post', asset: 'wheat', legs: [[ANN, '-5'], ['ext:relabel', '5']] });
  });
});

describe('relabel', () => {
  it('moves between lots of one good', () => {
    const b = town();
    b.run({ op: 'relabel', acc: ANN, from: 'wheat', to: 'wheat:bake', amt: '30' });
    expect(b.view.balance(ANN, 'wheat')).toBe(70n);
    expect(b.view.balance(ANN, 'wheat:bake')).toBe(30n);
    expect(b.view.goodBalance(ANN, 'wheat')).toBe(100n);
    expect(b.view.balance('ext:relabel', 'wheat')).toBe(30n);
    expect(b.view.goodBalance('ext:relabel', 'wheat')).toBe(0n);
    b.run({ op: 'relabel', acc: ANN, from: 'wheat:bake', to: 'wheat', amt: '30' });
    expect(b.state.balances['ext:relabel']).toBeUndefined();
  });
  it('refuses another good, the same lot, held amounts and external accounts', () => {
    const b = town();
    b.refuses('BAD_ASSET', { op: 'relabel', acc: ANN, from: 'wheat', to: 'bread:12', amt: '1' });
    b.refuses('BAD_ASSET', { op: 'relabel', acc: ANN, from: 'wheat', to: 'wheat', amt: '1' });
    b.refuses('BAD_ACCOUNT', { op: 'relabel', acc: 'ext:produce', from: 'wheat', to: 'wheat:bake', amt: '1' });
    b.run({ op: 'hold', id: hld(1), acc: ANN, asset: 'wheat', amt: '80', purpose: 'order' });
    b.refuses('INSUFFICIENT', { op: 'relabel', acc: ANN, from: 'wheat', to: 'wheat:bake', amt: '21' });
  });
});

describe('hold, use, release, close', () => {
  it('holds reduce the available amount, not the balance', () => {
    const b = town();
    b.run({ op: 'hold', id: hld(1), acc: ANN, asset: 'NAT', amt: '300', purpose: 'order', ref: 'ord_10001', expires: 1440 });
    b.run({ op: 'hold', id: hld(2), acc: ANN, asset: 'NAT', amt: '700', purpose: 'order', ref: 'ord_10001' });
    expect(b.view.balance(ANN, 'NAT')).toBe(1000n);
    expect(b.view.held(ANN, 'NAT')).toBe(1000n);
    expect(b.view.available(ANN, 'NAT')).toBe(0n);
    expect(b.view.hold(hld(1))).toMatchObject({ ref: 'ord_10001', expires: 1440 });
    expect(Object.hasOwn(b.view.hold(hld(2)), 'expires')).toBe(false);
    b.refuses('INSUFFICIENT', { op: 'hold', id: hld(3), acc: ANN, asset: 'NAT', amt: '1', purpose: 'order' });
    b.refuses('HOLD_EXISTS', { op: 'hold', id: hld(1), acc: ANN, asset: 'wheat', amt: '1', purpose: 'order' });
    b.refuses('BAD_ACCOUNT', { op: 'hold', id: hld(3), acc: 'ext:issue', asset: 'NAT', amt: '1', purpose: 'order' });
  });
  it('a buy: use the price, release the difference; the hold is gone when nothing is left', () => {
    const b = town();
    b.run({ op: 'hold', id: hld(1), acc: ANN, asset: 'NAT', amt: '300', purpose: 'order' });
    b.run({ op: 'use', hold: hld(1), legs: [[BOB, '120']] }, { op: 'release', hold: hld(1), amt: '30' });
    expect(parts(b, hld(1))).toEqual([120n, 30n, 0n, 150n]);
    expect(b.view.available(ANN, 'NAT')).toBe(730n);
    b.refuses('INSUFFICIENT', { op: 'use', hold: hld(1), legs: [[BOB, '100'], [TOWN, '51']] });
    b.refuses('INSUFFICIENT', { op: 'release', hold: hld(1), amt: '151' });
    b.run({ op: 'use', hold: hld(1), legs: [[BOB, '150']] });
    expect(b.view.findHold(hld(1))).toBeUndefined();
    expect(b.view.holdLeft(hld(1))).toBe(0n);
    b.refuses('NO_HOLD', { op: 'use', hold: hld(1), legs: [[BOB, '1']] });
    b.refuses('NO_HOLD', { op: 'close', hold: hld(1) });
  });
  it('close gives back what is left', () => {
    const b = town();
    b.run({ op: 'hold', id: hld(1), acc: ANN, asset: 'bread:12', amt: '5', purpose: 'order' });
    b.run({ op: 'use', hold: hld(1), legs: [[BOB, '2']] }, { op: 'close', hold: hld(1) });
    expect(b.state.holds).toEqual({});
    expect(b.view.available(ANN, 'bread:12')).toBe(5n);
  });
  it('wages: net to the worker and tax to the town in one use, also when the town is the employer', () => {
    const b = town();
    b.run({ op: 'hold', id: hld(1), acc: ANN, asset: 'NAT', amt: '100', purpose: 'wage', ref: 'ctr_10001:3' });
    b.run({ op: 'use', hold: hld(1), legs: [[BOB, '80'], [TOWN, '20']] });
    expect([ANN, BOB, TOWN].map((a) => b.view.balance(a, 'NAT'))).toEqual([900n, 80n, 520n]);
    b.run({ op: 'hold', id: hld(2), acc: TOWN, asset: 'NAT', amt: '520', purpose: 'wage' });
    b.run({ op: 'use', hold: hld(2), legs: [[BOB, '416'], [TOWN, '104']] });
    expect(b.view.balance(TOWN, 'NAT')).toBe(104n);
    expect(b.view.available(TOWN, 'NAT')).toBe(104n);
  });
  it('use follows the same account rules as post', () => {
    const b = town();
    b.run({ op: 'hold', id: hld(1), acc: ANN, asset: 'NAT', amt: '100', purpose: 'order' });
    b.refuses('BAD_LEGS', { op: 'use', hold: hld(1), legs: [[BOB, '1'], [BOB, '1']] });
    b.refuses('BAD_ASSET', { op: 'use', hold: hld(1), legs: [['ext:consume', '1']] });
    b.refuses('BAD_ACCOUNT', { op: 'use', hold: hld(1), legs: [['ext:relabel', '1']] });
    b.refuses('BAD_OP', { op: 'use', hold: hld(1), legs: [[BOB, '-1']] });
  });
  it('spoilage: the holds shrink first, then the lot leaves', () => {
    const b = town();
    b.run({ op: 'hold', id: hld(1), acc: ANN, asset: 'bread:9', amt: '4', purpose: 'order' });
    b.refuses('INSUFFICIENT', { op: 'post', asset: 'bread:9', legs: [[ANN, '-5'], ['ext:spoil', '5']] });
    b.run(
      { op: 'release', hold: hld(1), amt: '4' },
      { op: 'post', asset: 'bread:9', legs: [[ANN, '-5'], ['ext:spoil', '5']] },
    );
    expect(b.view.findHold(hld(1))).toBeUndefined();
    expect(b.view.lots(ANN, 'bread').map((l) => l.asset)).toEqual(['bread:12']);
    // Only a part of a lot is lost (overflow): the hold keeps the rest.
    b.run({ op: 'hold', id: hld(2), acc: ANN, asset: 'bread:12', amt: '7', purpose: 'order' });
    b.run(
      { op: 'release', hold: hld(2), amt: '3' },
      { op: 'post', asset: 'bread:12', legs: [[ANN, '-3'], ['ext:spoil', '3']] },
    );
    expect(b.view.lots(ANN, 'bread')).toEqual([{ asset: 'bread:12', balance: 4n, held: 4n, available: 0n }]);
  });
});

describe('reading', () => {
  it('goods over all lots, from the oldest', () => {
    const b = town();
    b.run({ op: 'hold', id: hld(1), acc: ANN, asset: 'bread:9', amt: '2', purpose: 'order' });
    expect(b.view.lots(ANN, 'bread')).toEqual([
      { asset: 'bread:9', balance: 5n, held: 2n, available: 3n },
      { asset: 'bread:12', balance: 7n, held: 0n, available: 7n },
    ]);
    expect(b.view.goodBalance(ANN, 'bread')).toBe(12n);
    expect(b.view.goodAvailable(ANN, 'bread')).toBe(10n);
    expect(b.view.goodBalance(BOB, 'bread')).toBe(0n);
  });
  it('unknown accounts are an error, and names of object members are not found', () => {
    const b = town();
    expect(codeOf(() => b.view.balance('acc_90001', 'NAT'))).toBe('NO_ACCOUNT');
    expect(codeOf(() => b.view.balance('constructor', 'NAT'))).toBe('NO_ACCOUNT');
    expect(codeOf(() => b.view.available('ext:issue', 'NAT'))).toBe('BAD_ACCOUNT');
    expect(b.view.balance(ANN, 'constructor')).toBe(0n);
    b.run({ op: 'post', asset: 'constructor', legs: [['ext:produce', '-1'], [ANN, '1']] });
    expect(b.view.balance(ANN, 'constructor')).toBe(1n);
  });
});

describe('trial', () => {
  it('stacks operations without changing the state', () => {
    const b = town();
    b.run({ op: 'hold', id: hld(1), acc: ANN, asset: 'NAT', amt: '900', purpose: 'order' });
    const before = stateHash(b.state);
    const t = startTrial(b.view);
    const again: LedgerOp = { op: 'hold', id: hld(2), acc: ANN, asset: 'NAT', amt: '950', purpose: 'order' };
    expect(codeOf(() => t.apply([again]))).toBe('INSUFFICIENT');
    t.apply([{ op: 'close', hold: hld(1) }, again]); // cancel, then use the freed money
    expect(t.available(ANN, 'NAT')).toBe(50n);
    expect(t.findHold(hld(1))).toBeUndefined();
    t.apply([
      { op: 'post', asset: 'bread:9', legs: [[ANN, '-5'], [BOB, '5']] },
      { op: 'post', asset: 'bread:10', legs: [['ext:produce', '-2'], [ANN, '2']] },
      { op: 'open', acc: 'acc_90001', owner: 'per_90001', kind: 'entity' },
    ]);
    expect(t.lots(ANN, 'bread').map((l) => l.asset)).toEqual(['bread:10', 'bread:12']);
    expect(t.lots(BOB, 'bread').map((l) => l.asset)).toEqual(['bread:9']);
    expect(t.accountOf('per_90001')).toBe('acc_90001');
    expect(t.balance('acc_90001', 'NAT')).toBe(0n);

    expect(stateHash(b.state)).toBe(before);
    expect(checkLedgerDerived(b.state, b.derived)).toEqual([]);
    expect(b.view.available(ANN, 'NAT')).toBe(100n);
  });
  it('a refused call leaves nothing behind, and a trial can start from a trial', () => {
    const b = town();
    const t = startTrial(b.view);
    const pay: LedgerOp = { op: 'post', asset: 'NAT', legs: [[ANN, '-600'], [BOB, '600']] };
    expect(codeOf(() => t.apply([pay, pay]))).toBe('INSUFFICIENT');
    expect(t.balance(ANN, 'NAT')).toBe(1000n);
    t.apply([pay]);
    const u = startTrial(t);
    u.apply([{ op: 'post', asset: 'NAT', legs: [[BOB, '-600'], [TOWN, '600']] }]);
    expect([t.balance(BOB, 'NAT'), u.balance(BOB, 'NAT')]).toEqual([600n, 0n]);
  });
});

describe('contract and conversion', () => {
  it('accepts exactly the documented shape', () => {
    const ok: unknown = { op: 'hold', id: hld(1), acc: ANN, asset: 'wheat:bake', amt: '1', purpose: 'order' };
    expect(Value.Check(LedgerOp, ok)).toBe(true);
    const bad: unknown[] = [
      null,
      'open',
      {},
      { op: 'constructor' },
      { ...(ok as object), extra: 1 },
      { ...(ok as object), amt: 1 },
      { ...(ok as object), amt: '-1' },
      { ...(ok as object), asset: 'NAT:1' },
      { ...(ok as object), asset: 'bread:012' },
      { ...(ok as object), asset: 'bread:12\n' },
      { ...(ok as object), expires: 0.5 },
    ];
    const b = town();
    for (const op of bad) {
      expect(Value.Check(LedgerOp, op), JSON.stringify(op)).toBe(false);
      expect(codeOf(() => applyOps(b.state, b.derived, [op as LedgerOp]))).toBe('BAD_OP');
    }
  });
  it('errors name the operation', () => {
    const b = town();
    const ops: LedgerOp[] = [
      { op: 'post', asset: 'NAT', legs: [[ANN, '-1'], [BOB, '1']] },
      { op: 'close', hold: hld(7) },
    ];
    expect(() => b.run(...ops)).toThrow(LedgerError);
    expect(() => applyOps(b.state, b.derived, ops)).toThrow(/^NO_HOLD: hld_70001 \(operation 1: /);
  });
  it('qtyToAmt and amtToQty stay within safe integers', () => {
    expect(qtyToAmt(Number.MAX_SAFE_INTEGER)).toBe(9007199254740991n);
    expect(amtToQty(9007199254740991n)).toBe(Number.MAX_SAFE_INTEGER);
    expect(amtToQty(qtyToAmt(0))).toBe(0);
    for (const q of [-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) expect(codeOf(() => qtyToAmt(q))).toBe('BAD_AMOUNT');
    for (const a of [-1n, 9007199254740992n]) expect(codeOf(() => amtToQty(a))).toBe('BAD_AMOUNT');
  });
  it('asset names', () => {
    expect([goodOf('bread:12'), lotOf('bread:12'), goodOf('NAT'), lotOf('NAT')]).toEqual(['bread', '12', 'NAT', null]);
    const names = ['wheat:bake', 'bread:12', 'wheat', 'bread:9', 'wheat:3', 'bread:100', 'NAT'];
    expect(names.sort(compareAsset)).toEqual(['NAT', 'bread:9', 'bread:12', 'bread:100', 'wheat', 'wheat:3', 'wheat:bake']);
  });
  it('the state survives the state codec, and the indexes are rebuilt from it', () => {
    const b = town();
    b.run({ op: 'hold', id: hld(1), acc: ANN, asset: 'NAT', amt: '5', purpose: 'order' });
    const back = decodeState(encodeState(b.state)) as typeof b.state;
    expect(stateHash(back)).toBe(stateHash(b.state));
    expect(deriveLedger(back)).toEqual(b.derived);
  });
});

describe('retire', () => {
  const eat: LedgerOp = { op: 'post', asset: 'bread:9', legs: [[ANN, '-5'], ['ext:consume', '5']] };

  it('folds the external rows of a lot that is gone into the good', () => {
    const b = town();
    b.run(
      eat,
      { op: 'relabel', acc: ANN, from: 'wheat', to: 'wheat:bake', amt: '30' },
      { op: 'post', asset: 'wheat:bake', legs: [[ANN, '-30'], ['ext:consume', '30']] },
    );
    const before = ['ext:produce', 'ext:consume', 'ext:relabel'].flatMap((acc) =>
      ['bread', 'wheat'].map((good) => b.view.goodBalance(acc, good)),
    );
    b.run({ op: 'retire', asset: 'bread:9' }, { op: 'retire', asset: 'wheat:bake' });
    const after = ['ext:produce', 'ext:consume', 'ext:relabel'].flatMap((acc) =>
      ['bread', 'wheat'].map((good) => b.view.goodBalance(acc, good)),
    );
    expect(after).toEqual(before);
    expect(b.state.balances['ext:produce']).toEqual({ bread: -5n, 'bread:12': -7n, wheat: -100n });
    expect(b.state.balances['ext:consume']).toEqual({ bread: 5n, wheat: 30n });
    expect(b.state.balances['ext:relabel']).toBeUndefined();
  });
  it('is refused while somebody has some, in the state and in a trial', () => {
    const b = town();
    b.refuses('LOT_IN_USE', { op: 'retire', asset: 'bread:9' });
    b.refuses('LOT_IN_USE', eat, { op: 'post', asset: 'bread:9', legs: [['ext:produce', '-1'], ['transit', '1']] }, { op: 'retire', asset: 'bread:9' });
    const trial = startTrial(b.view);
    trial.apply([eat]);
    expect([trial.holders('bread:9'), b.view.holders('bread:9')]).toEqual([0, 1]);
    trial.apply([{ op: 'retire', asset: 'bread:9' }]);
    expect(trial.balance('ext:produce', 'bread')).toBe(-5n);
  });
  it('needs a lot, and does nothing for one without rows', () => {
    const b = town();
    b.refuses('BAD_ASSET', { op: 'retire', asset: 'wheat' });
    b.refuses('BAD_ASSET', { op: 'retire', asset: 'NAT' });
    const hash = stateHash(b.state);
    b.run({ op: 'retire', asset: 'bread:3' });
    expect(stateHash(b.state)).toBe(hash);
  });
});
