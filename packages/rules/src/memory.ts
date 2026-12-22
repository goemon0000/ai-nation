// 思い出す候補（human-model §8）。点は並び順だけを決め、履歴そのものは消えない。
// 未履行の契約・借金・約束はここに入れず、観測の `obligations` で全部見せる。

import type { HumanJson, HumanRules } from './human-config.ts';
import { RuleInputError, assertMoney, assertNat, assertPos, idiv, maxBig, toNat } from './int.ts';
import { cmpId, isqrt } from './smath.ts';

export type MemoryKind = keyof HumanJson['memory']['kind_points'];

/** 本人に見える公式の履歴の 1 件（公開の範囲は呼ぶ側が先に絞る）。 */
export interface MemoryItem {
  readonly event_id: string;
  readonly kind: MemoryKind;
  readonly day: number;
  readonly person: string | null;
  readonly contract: string | null;
  readonly org: string | null;
  readonly good: string | null;
  readonly place: string | null;
  readonly amount: bigint;
  /** その時の本人の資産。 */
  readonly assets: bigint;
  /** 起きた時を 1 回目と数えた、使った回数。 */
  readonly uses: number;
  readonly last_used_day: number;
}

export const NO_CUE: Cue = { persons: [], contracts: [], orgs: [], goods: [], places: [] };

/** 今の用件に出てくる相手・契約・組織・品目・場所。 */
export interface Cue {
  readonly persons: readonly string[];
  readonly contracts: readonly string[];
  readonly orgs: readonly string[];
  readonly goods: readonly string[];
  readonly places: readonly string[];
}

const has = (xs: readonly string[], x: string | null): boolean => x !== null && xs.includes(x);
const top = (n: number): number => (n < 10000 ? n : 10000);

/** 新しさ（0〜10,000）。1 回目は正確に、2 回目からは間を均した近似。 */
export function recency(m: Pick<MemoryItem, 'day' | 'last_used_day' | 'uses'>, today: number): number {
  assertPos(m.uses, 'uses');
  const t1 = today - m.last_used_day;
  const tn = today - m.day;
  assertNat(t1, 'days since the last use');
  if (tn < t1) throw new RuleInputError('last use is before the event');
  const last = isqrt(idiv(100000000, t1 + 1));
  if (m.uses === 1) return last;
  return top(last + idiv(2000000 * (m.uses - 1), isqrt(10000 * (tn + 1)) + isqrt(10000 * (t1 + 1))));
}

export function importance(m: Pick<MemoryItem, 'kind' | 'amount' | 'assets'>, h: HumanRules): number {
  assertMoney(m.amount, 'amount');
  assertMoney(m.assets, 'assets');
  const max = BigInt(h.memory.amount_points_max);
  const share = (max * m.amount) / maxBig(1n, m.assets);
  return top(h.memory.kind_points[m.kind] + toNat(share < max ? share : max));
}

export function relevance(m: MemoryItem, cue: Cue, h: HumanRules): number {
  const r = h.memory.relevance;
  return (
    (has(cue.persons, m.person) ? r.person : 0) +
    (has(cue.contracts, m.contract) || has(cue.orgs, m.org) ? r.contract_or_org : 0) +
    (has(cue.goods, m.good) ? r.good : 0) +
    (has(cue.places, m.place) ? r.place : 0)
  );
}

export interface Recalled {
  readonly item: MemoryItem;
  readonly points: number;
}

/** 観測に添える候補（最大 5 件、点の順）。最後の 1 枠は、古くて大事な物を優先する。 */
export function recall(items: readonly MemoryItem[], cue: Cue, today: number, h: HumanRules): Recalled[] {
  const c = h.memory;
  const ranked = items
    .map((item) => ({ item, points: recency(item, today) + importance(item, h) + relevance(item, cue, h) }))
    .sort((a, b) => b.points - a.points || b.item.day - a.item.day || cmpId(a.item.event_id, b.item.event_id));
  const picked = new Set<Recalled>();
  const pairs = new Map<string, number>();
  const pick = (limit: number, ok: (m: MemoryItem) => boolean): void => {
    for (const x of ranked) {
      if (picked.size >= limit) return;
      const pair = JSON.stringify([x.item.person, x.item.kind]);
      const n = pairs.get(pair) ?? 0;
      if (picked.has(x) || n >= c.same_pair_kind_max || !ok(x.item)) continue;
      picked.add(x);
      pairs.set(pair, n + 1);
    }
  };
  pick(c.slots - 1, () => true);
  pick(c.slots, (m) => today - m.day >= c.old_days && importance(m, h) >= c.old_importance_min);
  pick(c.slots, () => true);
  return ranked.filter((x) => picked.has(x));
}

/**
 * 確定した行動がこの出来事の ID を参照した時に呼ぶ。
 * 行動の用件と相手・契約・品目のどれかが同じ時だけ、1 日 1 回まで数える。
 */
export function countUse(m: MemoryItem, action: Cue, today: number): MemoryItem {
  assertNat(today - m.last_used_day, 'days since the last use');
  const same = has(action.persons, m.person) || has(action.contracts, m.contract) || has(action.goods, m.good);
  if (!same || m.last_used_day === today) return m;
  return { ...m, uses: m.uses + 1, last_used_day: today };
}
