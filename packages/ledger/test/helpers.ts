import { expect } from 'vitest';
import {
  applyOps,
  checkLedger,
  checkLedgerDerived,
  deriveLedger,
  emptyLedger,
  ledgerView,
  openSystemAccounts,
  LedgerError,
  type LedgerDerived,
  type LedgerErrorCode,
  type LedgerOp,
  type LedgerState,
  type LedgerView,
} from '../src/index.ts';

export const ANN = 'acc_10001';
export const BOB = 'acc_20001';
export const TOWN = 'acc_30001';
export const hld = (n: number): string => `hld_${n * 10000 + 1}`;

/** A ledger that checks every invariant and every index after each call. */
export interface Book {
  state: LedgerState;
  derived: LedgerDerived;
  view: LedgerView;
  run(...ops: LedgerOp[]): void;
  /** The operation is refused with this code, by the trial and by applyOps. */
  refuses(code: LedgerErrorCode, ...ops: LedgerOp[]): void;
}

export function emptyBook(): Book {
  const state = emptyLedger();
  const derived = deriveLedger(state);
  return {
    state,
    derived,
    view: ledgerView(state, derived),
    run(...ops) {
      applyOps(state, derived, ops);
      expectSound(state, derived);
    },
    refuses(code, ...ops) {
      const copy = structuredClone(state);
      expect(codeOf(() => applyOps(copy, deriveLedger(copy), ops))).toBe(code);
    },
  };
}

/** Ann (1000 NAT, bread and wheat), Bob (nothing) and the town (500 NAT). */
export function town(): Book {
  const b = emptyBook();
  b.run(
    ...openSystemAccounts(),
    { op: 'open', acc: ANN, owner: 'per_10001', kind: 'entity' },
    { op: 'open', acc: BOB, owner: 'per_20001', kind: 'entity' },
    { op: 'open', acc: TOWN, owner: 'gov_10001', kind: 'entity' },
    { op: 'post', asset: 'NAT', legs: [['ext:issue', '-1500'], [ANN, '1000'], [TOWN, '500']] },
    { op: 'post', asset: 'bread:9', legs: [['ext:produce', '-5'], [ANN, '5']] },
    { op: 'post', asset: 'bread:12', legs: [['ext:produce', '-7'], [ANN, '7']] },
    { op: 'post', asset: 'wheat', legs: [['ext:produce', '-100'], [ANN, '100']] },
  );
  return b;
}

export function expectSound(state: LedgerState, derived: LedgerDerived): void {
  expect(checkLedger(state)).toEqual([]);
  expect(checkLedgerDerived(state, derived)).toEqual([]);
}

export function codeOf(f: () => void): LedgerErrorCode | null {
  try {
    f();
  } catch (e) {
    if (e instanceof LedgerError) return e.code;
    throw e;
  }
  return null;
}

/** used / released / lent / left of a hold, or null when it is gone. */
export function parts(b: Book, id: string): bigint[] | null {
  const h = b.view.findHold(id);
  return h ? [h.used, h.released, h.lent, h.left] : null;
}
