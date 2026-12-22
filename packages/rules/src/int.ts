// 整数の小道具（ADR-0003・ADR-0007）。割り算は切り捨て。

export class RuleInputError extends Error {}

export function assertNat(n: number, what: string): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new RuleInputError(`${what} must be a non-negative safe integer: ${n}`);
}

export function assertPos(n: number, what: string): void {
  assertNat(n, what);
  if (n === 0) throw new RuleInputError(`${what} must be positive`);
}

export function assertMoney(m: bigint, what: string): void {
  if (typeof m !== 'bigint' || m < 0n) throw new RuleInputError(`${what} must be a non-negative bigint: ${m}`);
}

/** 非負の安全整数どうしの切り捨て除算。 */
export function idiv(a: number, b: number): number {
  assertNat(a, 'dividend');
  assertPos(b, 'divisor');
  return (a - (a % b)) / b;
}

/** 桁あふれを検査する和。 */
export function addNat(a: number, b: number): number {
  const s = a + b;
  assertNat(s, 'sum');
  return s;
}

/** bigint を安全整数に戻す（範囲外は例外）。 */
export function toNat(b: bigint): number {
  const n = Number(b);
  assertNat(n, 'quantity');
  return n;
}

export function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/** a − b。負なら 0。 */
export function subFloor0(a: bigint, b: bigint): bigint {
  return a > b ? a - b : 0n;
}
