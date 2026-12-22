// Money: integer minor units. Internal bigint, external decimal string (ADR-0003).

export type Money = bigint;

/** Canonical only: no leading zeros, no "-0". Same pattern as MoneyString in envelopes.ts. */
const MONEY_RE = /^(?:0|-?[1-9][0-9]{0,29})$/;

export class MoneyError extends Error {}

export function parseMoney(s: string): Money {
  if (typeof s !== 'string' || !MONEY_RE.test(s)) {
    throw new MoneyError(`invalid money literal: ${JSON.stringify(s)}`);
  }
  return BigInt(s);
}

export function formatMoney(m: Money): string {
  return m.toString(10);
}

/** Basis points: 1 bp = 1/10000. */
export type Bp = number;

export function assertBp(bp: Bp, max = 10_000): void {
  if (!Number.isSafeInteger(bp) || bp < 0 || bp > max) {
    throw new MoneyError(`invalid bp: ${bp}`);
  }
}

/**
 * amount * bp / 10000, rounded toward zero (floor for non-negative amounts).
 * Returns the applied part and the remainder that was dropped, so callers can
 * record where the fraction went (ADR-0003: rounding rule is named in events).
 */
export function applyBp(amount: Money, bp: Bp): { part: Money; dropped: Money } {
  assertBp(bp, Number.MAX_SAFE_INTEGER);
  if (amount < 0n) throw new MoneyError('applyBp on negative amount');
  const scaled = amount * BigInt(bp);
  const part = scaled / 10_000n;
  const dropped = scaled % 10_000n; // in 1/10000 minor units
  return { part, dropped };
}

export function mulQty(unitPrice: Money, qty: number): Money {
  if (!Number.isSafeInteger(qty) || qty < 0) throw new MoneyError(`invalid qty: ${qty}`);
  return unitPrice * BigInt(qty);
}

/**
 * Split `total` into parts proportional to `weights` (largest-remainder method).
 * Ties in remainder are broken by the given order of `weights` (callers must pass
 * a deterministic order, e.g. already shuffled by a PRNG stream).
 */
export function splitProportional(total: bigint, weights: readonly bigint[]): bigint[] {
  if (total < 0n) throw new MoneyError('splitProportional: negative total');
  const sum = weights.reduce((a, w) => {
    if (w < 0n) throw new MoneyError('splitProportional: negative weight');
    return a + w;
  }, 0n);
  if (sum === 0n) return weights.map(() => 0n);
  const base = weights.map((w) => (total * w) / sum);
  const rems = weights.map((w, i) => ({ i, r: (total * w) % sum }));
  let left = total - base.reduce((a, b) => a + b, 0n);
  rems.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (const { i } of rems) {
    if (left === 0n) break;
    base[i] = (base[i] as bigint) + 1n;
    left -= 1n;
  }
  return base;
}
