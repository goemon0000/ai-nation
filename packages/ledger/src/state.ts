// Ledger state (plain data, part of the shard state and its hash) and the indexes rebuilt from it.

import { compareAsset, goodOf } from './assets.ts';

/** `entity` and `transit` are inside the town (never negative); `external` may go negative. */
export type AccountKind = 'entity' | 'transit' | 'external';

export const TRANSIT = 'transit';

/** The only external accounts (ADR-0014 §5). */
export const EXT = {
  issue: 'ext:issue',
  produce: 'ext:produce',
  consume: 'ext:consume',
  spoil: 'ext:spoil',
  clearing: 'ext:clearing',
  relabel: 'ext:relabel',
} as const;
export const EXTERNAL_ACCOUNTS: readonly string[] = Object.values(EXT);

/** Money exists only between these and the town; goods may use every external account. */
export const NAT_EXTERNAL_ACCOUNTS: readonly string[] = [EXT.issue, EXT.clearing];

/**
 * Purposes whose holds may have children. Such a hold stays when nothing is left of it, until it
 * is closed or used up completely (ADR-0014 §5).
 */
export const PARENT_PURPOSES: readonly string[] = ['public_works', 'food_subsidy', 'relief_reserve', 'reserve_purchase'];

export interface Account {
  readonly kind: AccountKind;
  /** Entity that owns it. Null for `transit` and the external accounts. */
  readonly owner: string | null;
}

/** Always: amt = used + released + lent + left. */
export interface Hold {
  readonly acc: string;
  readonly asset: string;
  readonly purpose: string;
  readonly ref?: string;
  readonly parent?: string;
  /** Game minute. Only recorded: whoever owns the purpose releases the hold in time. */
  readonly expires?: number;
  readonly amt: bigint;
  readonly used: bigint;
  /** Given back for good: to the parent, or to the available amount. */
  readonly released: bigint;
  /** What the children still have (their left + lent). */
  readonly lent: bigint;
  /** What this hold itself still reserves. Only this counts against the balance. */
  readonly left: bigint;
  /** Number of children in the state. */
  readonly children: number;
  /** Closed, but waiting for its children: no `use`, no new children. */
  readonly closing: boolean;
}

export interface LedgerState {
  accounts: Record<string, Account>;
  /** Account -> asset -> amount. Zero amounts and accounts without any are left out. */
  balances: Record<string, Record<string, bigint>>;
  holds: Record<string, Hold>;
}

export function emptyLedger(): LedgerState {
  return { accounts: {}, balances: {}, holds: {} };
}

/** Indexes kept outside the state (ADR-0014 §2, §7). applyOps keeps them current. */
export interface LedgerDerived {
  accountByOwner: Map<string, string>;
  /** Account -> asset -> sum of `left` of its holds. No zero entries, no empty maps. */
  held: Map<string, Map<string, bigint>>;
  /** Account -> good -> assets with a balance, in compareAsset order. No empty entries. */
  lots: Map<string, Map<string, string[]>>;
  /** Asset -> number of accounts inside the town with a balance. No zero entries. */
  holders: Map<string, number>;
}

export function deriveLedger(state: Readonly<LedgerState>): LedgerDerived {
  const derived: LedgerDerived = { accountByOwner: new Map(), held: new Map(), lots: new Map(), holders: new Map() };
  for (const [acc, a] of Object.entries(state.accounts)) {
    if (a.owner !== null) derived.accountByOwner.set(a.owner, acc);
  }
  for (const [acc, assets] of Object.entries(state.balances)) {
    const inside = own(state.accounts, acc)?.kind !== 'external';
    for (const asset of Object.keys(assets)) {
      if (inside) derived.holders.set(asset, (derived.holders.get(asset) ?? 0) + 1);
      const lots = inner(derived.lots, acc);
      const list = lots.get(goodOf(asset));
      if (list) list.push(asset);
      else lots.set(goodOf(asset), [asset]);
    }
  }
  for (const lots of derived.lots.values()) for (const list of lots.values()) list.sort(compareAsset);
  for (const h of Object.values(state.holds)) {
    if (h.left === 0n) continue;
    const held = inner(derived.held, h.acc);
    held.set(h.asset, (held.get(h.asset) ?? 0n) + h.left);
  }
  return derived;
}

/** The inner map for `key`, made on first use. */
export function inner<V>(outer: Map<string, Map<string, V>>, key: string): Map<string, V> {
  let m = outer.get(key);
  if (!m) {
    m = new Map();
    outer.set(key, m);
  }
  return m;
}

/** Own properties only: a good may be called `constructor`. */
export function own<V>(record: Readonly<Record<string, V>> | undefined, key: string): V | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

export function canBeParent(purpose: string): boolean {
  return PARENT_PURPOSES.includes(purpose);
}

/** Whether a hold is done and must leave the state (ADR-0014 §5). */
export function isFinished(h: Hold): boolean {
  if (h.left !== 0n || h.children !== 0) return false;
  return h.closing || !canBeParent(h.purpose) || h.used === h.amt;
}
