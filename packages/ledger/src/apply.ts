// Checking and applying operations (ADR-0014 §5). The same code runs on the state and on a trial.

import { isEntityId } from '@ai-nation/core';
import { NAT, goodOf, lotOf } from './assets.ts';
import { LedgerError } from './errors.ts';
import {
  assertLedgerOp,
  type CloseOp,
  type HoldOp,
  type LedgerOp,
  type OpenOp,
  type PostOp,
  type RelabelOp,
  type ReleaseOp,
  type RetireOp,
  type UseOp,
} from './ops.ts';
import {
  EXT,
  EXTERNAL_ACCOUNTS,
  NAT_EXTERNAL_ACCOUNTS,
  TRANSIT,
  canBeParent,
  isFinished,
  type LedgerDerived,
  type LedgerState,
} from './state.ts';
import { OverlayStore, StateStore, type LedgerStore, type LedgerView } from './view.ts';

/**
 * Applies the operations in order, changing `state` and `derived`. Throws LedgerError at the first
 * one that is refused; earlier ones stay applied, so the caller must then drop both and restore.
 */
export function applyOps(state: LedgerState, derived: LedgerDerived, ops: readonly LedgerOp[]): void {
  runOps(new StateStore(state, derived), ops);
}

/** Read access. Follows later changes of the state. */
export function ledgerView(state: Readonly<LedgerState>, derived: LedgerDerived): LedgerView {
  return new StateStore(state, derived);
}

export interface LedgerTrial extends LedgerView {
  /** All or nothing: after a LedgerError the trial is as before the call. */
  apply(ops: readonly LedgerOp[]): void;
}

/**
 * Tries operations without touching what `base` shows. Costs only what the operations touch.
 * `base` can be another trial. Do not go on with a trial after its base has changed.
 */
export function startTrial(base: LedgerView): LedgerTrial {
  return new Trial(base);
}

class Trial extends OverlayStore implements LedgerTrial {
  apply(ops: readonly LedgerOp[]): void {
    this.attempt((store) => runOps(store, ops));
  }
}

function runOps(store: LedgerStore, ops: readonly LedgerOp[]): void {
  ops.forEach((op, i) => {
    try {
      assertLedgerOp(op);
      runOp(store, op);
    } catch (e) {
      if (!(e instanceof LedgerError)) throw e;
      throw new LedgerError(e.code, `${e.message.slice(e.code.length + 2)} (operation ${i}: ${JSON.stringify(op)})`);
    }
  });
}

function runOp(store: LedgerStore, op: LedgerOp): void {
  switch (op.op) {
    case 'open':
      return open(store, op);
    case 'post':
      return post(store, op);
    case 'relabel':
      return relabel(store, op);
    case 'hold':
      return hold(store, op);
    case 'use':
      return use(store, op);
    case 'release':
      return release(store, op);
    case 'close':
      return close(store, op);
    case 'retire':
      return retire(store, op);
  }
}

function open(store: LedgerStore, { acc, owner, kind }: OpenOp): void {
  const fits =
    kind === 'entity'
      ? isEntityId(acc, 'acc') && isEntityId(owner)
      : owner === null && (kind === 'transit' ? acc === TRANSIT : EXTERNAL_ACCOUNTS.includes(acc));
  if (!fits) throw new LedgerError('BAD_ACCOUNT', `${acc} cannot be of kind ${kind} with owner ${owner}`);
  if (store.findAccount(acc)) throw new LedgerError('ACCOUNT_EXISTS', acc);
  const other = owner === null ? undefined : store.accountOf(owner);
  if (other !== undefined) throw new LedgerError('OWNER_HAS_ACCOUNT', `${owner} has ${other}`);
  store.addAccount(acc, { kind, owner });
}

function post(store: LedgerStore, { asset, legs }: PostOp): void {
  checkLegs(store, asset, legs);
  let sum = 0n;
  for (const [acc, text] of legs) {
    const delta = BigInt(text);
    sum += delta;
    if (delta < 0n && store.account(acc).kind !== 'external') needAvailable(store, acc, asset, -delta);
  }
  if (sum !== 0n) throw new LedgerError('BAD_LEGS', `changes add up to ${sum}`);
  for (const [acc, text] of legs) store.addToBalance(acc, asset, BigInt(text));
}

function relabel(store: LedgerStore, { acc, from, to, amt }: RelabelOp): void {
  needInside(store, acc);
  store.account(EXT.relabel);
  if (goodOf(from) !== goodOf(to) || from === to) {
    throw new LedgerError('BAD_ASSET', `${from} -> ${to} is not a move between lots of one good`);
  }
  const n = BigInt(amt);
  needAvailable(store, acc, from, n);
  store.addToBalance(acc, from, -n);
  store.addToBalance(EXT.relabel, from, n);
  store.addToBalance(EXT.relabel, to, -n);
  store.addToBalance(acc, to, n);
}

function hold(store: LedgerStore, op: HoldOp): void {
  const { id, acc, asset, purpose } = op;
  if (!isEntityId(id, 'hld')) throw new LedgerError('BAD_OP', `not a hold id: ${id}`);
  needInside(store, acc);
  if (store.findHold(id)) throw new LedgerError('HOLD_EXISTS', id);
  const amt = BigInt(op.amt);
  if (op.parent === undefined) {
    needAvailable(store, acc, asset, amt);
  } else {
    const p = store.hold(op.parent);
    if (!canBeParent(p.purpose)) throw new LedgerError('NOT_A_PARENT', `${op.parent} is for ${p.purpose}`);
    if (p.closing) throw new LedgerError('HOLD_CLOSING', op.parent);
    if (p.acc !== acc) throw new LedgerError('BAD_ACCOUNT', `parent ${op.parent} is on ${p.acc}`);
    if (p.asset !== asset) throw new LedgerError('BAD_ASSET', `parent ${op.parent} holds ${p.asset}`);
    needLeft(op.parent, p.left, amt);
    store.setHold(op.parent, { ...p, left: p.left - amt, lent: p.lent + amt, children: p.children + 1 });
  }
  store.setHold(id, {
    acc,
    asset,
    purpose,
    ...(op.ref === undefined ? {} : { ref: op.ref }),
    ...(op.parent === undefined ? {} : { parent: op.parent }),
    ...(op.expires === undefined ? {} : { expires: op.expires }),
    amt,
    used: 0n,
    released: 0n,
    lent: 0n,
    left: amt,
    children: 0,
    closing: false,
  });
}

function use(store: LedgerStore, { hold: id, legs }: UseOp): void {
  const h = store.hold(id);
  if (h.closing) throw new LedgerError('HOLD_CLOSING', id);
  // The payer may be among the receivers: the town as employer pays income tax to itself.
  checkLegs(store, h.asset, legs);
  const total = legs.reduce((sum, [, text]) => sum + BigInt(text), 0n);
  needLeft(id, h.left, total);

  store.addToBalance(h.acc, h.asset, -total);
  for (const [acc, text] of legs) store.addToBalance(acc, h.asset, BigInt(text));

  store.setHold(id, { ...h, left: h.left - total, used: h.used + total });
  // What a child uses is used by every ancestor.
  for (let up = h.parent; up !== undefined; ) {
    const p = store.hold(up);
    store.setHold(up, { ...p, lent: p.lent - total, used: p.used + total });
    up = p.parent;
  }
  removeFinished(store, id);
}

function release(store: LedgerStore, { hold: id, amt }: ReleaseOp): void {
  const h = store.hold(id);
  if (h.closing) throw new LedgerError('HOLD_CLOSING', id);
  needLeft(id, h.left, BigInt(amt));
  giveBack(store, id, BigInt(amt));
  removeFinished(store, id);
}

function close(store: LedgerStore, { hold: id }: CloseOp): void {
  const h = store.hold(id);
  if (h.closing) throw new LedgerError('HOLD_CLOSING', id);
  if (h.left > 0n) giveBack(store, id, h.left);
  store.setHold(id, { ...store.hold(id), closing: true });
  removeFinished(store, id); // stays, closing, while it has children
}

/**
 * Folds the external rows of a lot that is gone from the town into the rows of the good without a
 * lot. Every sum stays as it was: per asset, per good on ext:relabel, and per external account.
 */
function retire(store: LedgerStore, { asset }: RetireOp): void {
  if (lotOf(asset) === null) throw new LedgerError('BAD_ASSET', `${asset} is not a lot`);
  const n = store.holders(asset);
  if (n > 0) throw new LedgerError('LOT_IN_USE', `${n} accounts have ${asset}`);
  for (const acc of EXTERNAL_ACCOUNTS) {
    const amount = store.findAccount(acc) ? store.balance(acc, asset) : 0n;
    if (amount === 0n) continue;
    store.addToBalance(acc, asset, -amount);
    store.addToBalance(acc, goodOf(asset), amount);
  }
}

/** Moves `n` from the hold to the nearest ancestor that is still open, or makes it available. */
function giveBack(store: LedgerStore, id: string, n: bigint): void {
  const h = store.hold(id);
  store.setHold(id, { ...h, left: h.left - n, released: h.released + n });
  for (let up = h.parent; up !== undefined; ) {
    const p = store.hold(up);
    if (!p.closing) {
      store.setHold(up, { ...p, lent: p.lent - n, left: p.left + n });
      return;
    }
    store.setHold(up, { ...p, lent: p.lent - n, released: p.released + n });
    up = p.parent;
  }
}

/** Removes the hold if it is finished, then its ancestors as far as that finishes them too. */
function removeFinished(store: LedgerStore, id: string): void {
  for (let at: string | undefined = id; at !== undefined; ) {
    const h = store.hold(at);
    if (!isFinished(h)) return;
    store.setHold(at, null);
    if (h.parent !== undefined) {
      const p = store.hold(h.parent);
      store.setHold(h.parent, { ...p, children: p.children - 1 });
    }
    at = h.parent;
  }
}

/** What post and use have in common: which accounts can take part in a movement of `asset`. */
function checkLegs(store: LedgerView, asset: string, legs: readonly (readonly [string, string])[]): void {
  const seen = new Set<string>();
  for (const [acc] of legs) {
    if (seen.has(acc)) throw new LedgerError('BAD_LEGS', `${acc} appears twice`);
    seen.add(acc);
    const { kind } = store.account(acc);
    if (acc === EXT.relabel) throw new LedgerError('BAD_ACCOUNT', `${acc} only changes through relabel`);
    if (asset === NAT && kind === 'external' && !NAT_EXTERNAL_ACCOUNTS.includes(acc)) {
      throw new LedgerError('BAD_ASSET', `${acc} does not take ${NAT}`);
    }
  }
}

function needInside(store: LedgerView, acc: string): void {
  if (store.account(acc).kind === 'external') throw new LedgerError('BAD_ACCOUNT', `${acc} is external`);
}

function needAvailable(store: LedgerView, acc: string, asset: string, amt: bigint): void {
  const available = store.available(acc, asset);
  if (available < amt) throw new LedgerError('INSUFFICIENT', `${acc} has ${available} ${asset} available, needs ${amt}`);
}

function needLeft(id: string, left: bigint, amt: bigint): void {
  if (left < amt) throw new LedgerError('INSUFFICIENT', `${id} has ${left} left, needs ${amt}`);
}
