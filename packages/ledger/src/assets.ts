// Asset names: `NAT`, `<good>` or `<good>:<lot>` (ADR-0014 §5), and quantity conversion.

import { compareStr } from '@ai-nation/core';
import { LedgerError } from './errors.ts';

export const NAT = 'NAT';

/** Lots are baking days (`bread:12`) or names (`wheat:bake`). NAT has no lots. */
export const ASSET_PATTERN = '^(NAT|[a-z][a-z0-9_]{0,31}(:(0|[1-9][0-9]{0,8}|[a-z][a-z0-9_]{0,31}))?)$';

/** The good an asset belongs to: `bread` for `bread:12`, `NAT` for `NAT`. */
export function goodOf(asset: string): string {
  const i = asset.indexOf(':');
  return i < 0 ? asset : asset.slice(0, i);
}

/** The lot, or null for an asset without one. */
export function lotOf(asset: string): string | null {
  const i = asset.indexOf(':');
  return i < 0 ? null : asset.slice(i + 1);
}

/** By good, then: no lot, numbered lots from the oldest (9 before 12), named lots. */
export function compareAsset(a: string, b: string): number {
  const byGood = compareStr(goodOf(a), goodOf(b));
  if (byGood !== 0) return byGood;
  const la = lotOf(a);
  const lb = lotOf(b);
  if (la === null || lb === null) return (la === null ? 0 : 1) - (lb === null ? 0 : 1);
  const na = isNumbered(la);
  const nb = isNumbered(lb);
  if (na !== nb) return na ? -1 : 1;
  // Numbers have no leading zeros, so the shorter one is smaller.
  return (na ? la.length - lb.length : 0) || compareStr(la, lb);
}

function isNumbered(lot: string): boolean {
  const c = lot.charCodeAt(0);
  return c >= 48 && c <= 57;
}

/** Quantity of a good (safe integer, ADR-0003) -> ledger amount. Write it into an op with formatMoney. */
export function qtyToAmt(qty: number): bigint {
  if (!Number.isSafeInteger(qty) || qty < 0) throw new LedgerError('BAD_AMOUNT', `not a quantity: ${qty}`);
  return BigInt(qty);
}

/** Ledger amount -> quantity of a good. Throws when it does not fit in a safe integer. */
export function amtToQty(amt: bigint): number {
  if (typeof amt !== 'bigint' || amt < 0n || amt > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new LedgerError('BAD_AMOUNT', `not a quantity: ${amt}`);
  }
  return Number(amt);
}
