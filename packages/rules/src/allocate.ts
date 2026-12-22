// 比例配分（time.md §9 整数の決まり）: 切り捨て → 余りの大きい順に 1 ずつ → 同じ余りは抽選。

import { compareId, compareStr } from '@ai-nation/core';
import { RuleInputError, assertMoney } from './int.ts';

/** 抽選キー。呼ぶ側が core の tiebreakKey（world_seed・窓・用途・主体・枠）から作る。小さい方が先。 */
export type LotKey = (id: string) => string;

/** 抽選キーの順。キーが同じ時（呼ぶ側の誤り以外では起きない）は ID の順。 */
export function compareLot(a: string, b: string, keyA: string, keyB: string): number {
  return compareStr(keyA, keyB) || compareId(a, b) || compareStr(a, b);
}

export interface Claim {
  readonly id: string;
  readonly weight: bigint;
}

export interface Share {
  readonly id: string;
  readonly weight: bigint;
  readonly amount: bigint;
  /** 切り捨てた余り（分母は重みの和）。 */
  readonly remainder: bigint;
  /** 余りの配分で 1 を受けたか。 */
  readonly extra: boolean;
  /** その 1 の行き先が抽選で決まった組に居たか（受けた人も外れた人も true）。 */
  readonly by_lot: boolean;
}

/** 結果は ID の順。重みの和が 0 なら全員 0（total は配られない）。 */
export function allocateProportional(total: bigint, claims: readonly Claim[], lot: LotKey): Share[] {
  assertMoney(total, 'total');
  const seen = new Set<string>();
  let sum = 0n;
  for (const c of claims) {
    assertMoney(c.weight, 'weight');
    if (seen.has(c.id)) throw new RuleInputError(`duplicate claim: ${c.id}`);
    seen.add(c.id);
    sum += c.weight;
  }
  const rows = claims.map((c) => ({
    id: c.id,
    weight: c.weight,
    base: sum === 0n ? 0n : (total * c.weight) / sum,
    rem: sum === 0n ? 0n : (total * c.weight) % sum,
    key: '',
    extra: false,
    by_lot: false,
  }));
  const left = sum === 0n ? 0 : Number(total - rows.reduce((a, r) => a + r.base, 0n));
  if (left > 0) {
    for (const r of rows) r.key = lot(r.id);
    rows.sort((a, b) => (a.rem === b.rem ? compareLot(a.id, b.id, a.key, b.key) : a.rem > b.rem ? -1 : 1));
    for (let i = 0; i < left; i++) (rows[i] as (typeof rows)[number]).extra = true;
    // 境目の両側で余りが同じなら、その余りの組は抽選で決まった。
    const last = rows[left - 1];
    const next = rows[left];
    if (last && next && last.rem === next.rem) {
      for (const r of rows) if (r.rem === last.rem) r.by_lot = true;
    }
  }
  rows.sort((a, b) => compareId(a.id, b.id) || compareStr(a.id, b.id));
  return rows.map((r) => ({
    id: r.id,
    weight: r.weight,
    amount: r.base + (r.extra ? 1n : 0n),
    remainder: r.rem,
    extra: r.extra,
    by_lot: r.by_lot,
  }));
}
