// Whole-ledger invariants (ADR-0014 §5, time.md §9). Sums are recomputed from the state, not taken
// from the indexes. An empty list means that nothing is broken.

import { compareId, compareStr } from '@ai-nation/core';
import { ASSET_PATTERN, NAT, goodOf } from './assets.ts';
import {
  EXT,
  EXTERNAL_ACCOUNTS,
  NAT_EXTERNAL_ACCOUNTS,
  TRANSIT,
  canBeParent,
  deriveLedger,
  isFinished,
  own,
  type Hold,
  type LedgerDerived,
  type LedgerState,
} from './state.ts';

const ASSET_RE = new RegExp(ASSET_PATTERN);

export function checkLedger(state: Readonly<LedgerState>): string[] {
  return [...checkAccounts(state), ...checkBalances(state), ...checkHolds(state)];
}

function checkAccounts(state: Readonly<LedgerState>): string[] {
  const bad: string[] = [];
  const owners = new Map<string, string>();
  for (const [acc, { kind, owner }] of sorted(state.accounts)) {
    const named = EXTERNAL_ACCOUNTS.includes(acc) ? 'external' : acc === TRANSIT ? 'transit' : 'entity';
    if (kind !== named) bad.push(`account ${acc}: kind ${kind}, expected ${named}`);
    if ((owner === null) !== (named !== 'entity')) bad.push(`account ${acc}: owner ${owner}`);
    if (owner === null) continue;
    const other = owners.get(owner);
    if (other !== undefined) bad.push(`account ${acc}: ${owner} already has ${other}`);
    owners.set(owner, acc);
  }
  return bad;
}

function checkBalances(state: Readonly<LedgerState>): string[] {
  const bad: string[] = [];
  const sums = new Map<string, bigint>();
  const relabel = new Map<string, bigint>();
  for (const [acc, assets] of sorted(state.balances)) {
    const kind = own(state.accounts, acc)?.kind;
    if (kind === undefined) bad.push(`balance ${acc}: no such account`);
    if (Object.keys(assets).length === 0) bad.push(`balance ${acc}: empty entry`);
    for (const [asset, amount] of sorted(assets)) {
      const at = `balance ${acc} ${asset}`;
      if (!ASSET_RE.test(asset)) bad.push(`${at}: not an asset name`);
      if (typeof amount !== 'bigint') {
        bad.push(`${at}: not a bigint`);
        continue;
      }
      if (amount === 0n) bad.push(`${at}: zero entry`);
      if (amount < 0n && kind !== 'external') bad.push(`${at}: negative (${amount})`);
      if (asset === NAT && kind === 'external' && !NAT_EXTERNAL_ACCOUNTS.includes(acc)) bad.push(`${at}: not for ${NAT}`);
      add(sums, asset, amount);
      if (acc === EXT.relabel) add(relabel, goodOf(asset), amount);
    }
  }
  for (const [asset, sum] of sums) if (sum !== 0n) bad.push(`asset ${asset}: balances add up to ${sum}`);
  for (const [good, sum] of relabel) if (sum !== 0n) bad.push(`${EXT.relabel}: lots of ${good} add up to ${sum}`);
  return bad;
}

function checkHolds(state: Readonly<LedgerState>): string[] {
  const bad: string[] = [];
  const held = new Map<string, bigint>();
  const lent = new Map<string, bigint>();
  const children = new Map<string, number>();
  for (const [id, h] of sorted(state.holds)) {
    const amounts = [h.amt, h.used, h.released, h.lent, h.left];
    if (amounts.some((x) => typeof x !== 'bigint')) {
      bad.push(`hold ${id}: amount is not a bigint`);
      continue;
    }
    if (h.amt <= 0n || amounts.some((x) => x < 0n)) bad.push(`hold ${id}: negative or empty amount`);
    if (h.amt !== h.used + h.released + h.lent + h.left) {
      bad.push(`hold ${id}: ${h.amt} != used ${h.used} + released ${h.released} + lent ${h.lent} + left ${h.left}`);
    }
    const kind = own(state.accounts, h.acc)?.kind;
    if (kind === undefined || kind === 'external') bad.push(`hold ${id}: account ${h.acc} cannot have holds`);
    if (h.closing && h.left !== 0n) bad.push(`hold ${id}: closing but ${h.left} left`);
    if (isFinished(h)) bad.push(`hold ${id}: finished but still there`);
    add(held, `${h.acc} ${h.asset}`, h.left);
    if (h.parent === undefined) continue;
    add(lent, h.parent, h.left + h.lent);
    children.set(h.parent, (children.get(h.parent) ?? 0) + 1);
    const p = own(state.holds, h.parent);
    if (!p) bad.push(`hold ${id}: parent ${h.parent} is gone`);
    else if (p.acc !== h.acc || p.asset !== h.asset) bad.push(`hold ${id}: not on the account and asset of ${h.parent}`);
    else if (!canBeParent(p.purpose)) bad.push(`hold ${id}: parent ${h.parent} is for ${p.purpose}`);
    if (isInCycle(state.holds, id)) bad.push(`hold ${id}: is its own ancestor`);
  }
  for (const [id, h] of sorted(state.holds)) {
    const n = children.get(id) ?? 0;
    const sum = lent.get(id) ?? 0n;
    if (h.children !== n) bad.push(`hold ${id}: counts ${h.children} children, has ${n}`);
    if (h.lent !== sum) bad.push(`hold ${id}: lent ${h.lent}, children have ${sum}`);
  }
  for (const [key, sum] of held) {
    const [acc, asset] = key.split(' ') as [string, string];
    const balance = own(own(state.balances, acc), asset) ?? 0n;
    if (sum > balance) bad.push(`holds on ${key}: ${sum} of ${balance}`);
  }
  return bad;
}

function isInCycle(holds: Readonly<Record<string, Hold>>, id: string): boolean {
  const seen = new Set<string>();
  for (let up = own(holds, id)?.parent; up !== undefined && !seen.has(up); up = own(holds, up)?.parent) {
    if (up === id) return true;
    seen.add(up);
  }
  return false;
}

/** Compares the indexes with ones built anew from the state. */
export function checkLedgerDerived(state: Readonly<LedgerState>, derived: LedgerDerived): string[] {
  const fresh = deriveLedger(state);
  const text = (v: unknown): string => (Array.isArray(v) ? v.join(',') : String(v));
  const bad: string[] = [];
  const compare = (name: string, got: ReadonlyMap<string, unknown>, want: ReadonlyMap<string, unknown>): void => {
    for (const key of [...new Set([...got.keys(), ...want.keys()])].sort(compareStr)) {
      const g = got.get(key);
      const w = want.get(key);
      if (g instanceof Map && w instanceof Map) compare(`${name} ${key}`, g, w);
      else if (g instanceof Map || w instanceof Map) bad.push(`index ${name} ${key}: ${g ? 'should not be there' : 'missing'}`);
      else if (text(g) !== text(w)) bad.push(`index ${name} ${key}: ${text(g)}, expected ${text(w)}`);
    }
  };
  compare('accountByOwner', derived.accountByOwner, fresh.accountByOwner);
  compare('held', derived.held, fresh.held);
  compare('lots', derived.lots, fresh.lots);
  compare('holders', derived.holders, fresh.holders);
  return bad;
}

function sorted<V>(record: Readonly<Record<string, V>>): [string, V][] {
  return Object.entries(record).sort(([a], [b]) => compareId(a, b));
}

function add(sums: Map<string, bigint>, key: string, amount: bigint): void {
  sums.set(key, (sums.get(key) ?? 0n) + amount);
}
