// 符号つきの整数の小道具（人物の計算用）。割り算は 0 の方へ切り捨て。

import { RuleInputError, assertNat, assertPos, idiv } from './int.ts';

export function assertInt(n: number, what: string): void {
  if (!Number.isSafeInteger(n)) throw new RuleInputError(`${what} must be a safe integer: ${n}`);
}

/** a / b を 0 の方へ切り捨てる。b は正。−0 は返さない。 */
export function sdiv(a: number, b: number): number {
  assertInt(a, 'dividend');
  assertPos(b, 'divisor');
  return (a - (a % b)) / b + 0;
}

export function clamp(n: number, lo: number, hi: number): number {
  assertInt(n, 'value');
  if (lo > hi) throw new RuleInputError(`clamp: ${lo} > ${hi}`);
  return n < lo ? lo : n > hi ? hi : n;
}

/** 平方根の切り捨て。 */
export function isqrt(n: number): number {
  assertNat(n, 'radicand');
  if (n < 2) return n;
  let x = 1;
  while (x <= idiv(n, x)) x *= 2; // ここで x > √n
  for (;;) {
    const y = idiv(x + idiv(n, x), 2);
    if (y >= x) return x;
    x = y;
  }
}

/** [x, y] の並び。x は狭義の昇順（parseHuman が確かめる）。 */
export type Table = readonly (readonly [number, number])[];

/** 段の表: x 以下で最も大きい行の値。最初の行より小さい x は例外。 */
export function stepAt(table: Table, x: number): number {
  assertInt(x, 'step input');
  let v: number | undefined;
  for (const [from, y] of table) {
    if (from > x) break;
    v = y;
  }
  if (v === undefined) throw new RuleInputError(`below the first step: ${x}`);
  return v;
}

/** 折れ線: 間は直線、両端の外は端の値。 */
export function lerpAt(table: Table, x: number): number {
  assertInt(x, 'line input');
  let prev: readonly [number, number] | undefined;
  for (const p of table) {
    if (x <= p[0]) {
      if (prev === undefined) return p[1];
      return prev[1] + sdiv((x - prev[0]) * (p[1] - prev[1]), p[0] - prev[0]);
    }
    prev = p;
  }
  if (prev === undefined) throw new RuleInputError('empty table');
  return prev[1];
}

/** ID の順（ロケールに頼らない）。 */
export function cmpId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
