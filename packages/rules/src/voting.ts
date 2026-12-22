// 票の集計: 出資者の総会（organizations.md §3）と町議会（authority.md §4.2）。
// 名簿・除斥・窓の長さ・票の受付は呼ぶ側。ここは締切の時の数え方だけ。

import { compareId, compareStr } from '@ai-nation/core';
import { compareLot, type LotKey } from './allocate.ts';
import { RuleInputError, addNat, assertNat, assertPos } from './int.ts';

/** 1 = 最初の窓、2 = 開き直した窓。3 回目は無い。 */
export type VotingRound = 1 | 2;
export type Ballot = 'yes' | 'no' | 'abstain';

export type MotionTopic = 'dismiss_manager' | 'pay_cap' | 'approve_interest' | 'issue_shares' | 'liquidate';

interface TopicRule {
  /** 定足数。third = 3 分の 1 以上、majority = 過半数。 */
  readonly quorum: 'third' | 'majority';
  /** 賛否のうち要る賛成。majority = 過半数、two_thirds = 3 分の 2 以上かつ全口数の過半数。 */
  readonly pass: 'majority' | 'two_thirds';
  /** 定足数に届かない時に 1 回だけ開き直すか。2 回目は定足数を問わず、賛成が全口数の 10% 以上。 */
  readonly second: boolean;
}

const TOPICS: Readonly<Record<MotionTopic, TopicRule>> = {
  dismiss_manager: { quorum: 'third', pass: 'majority', second: true },
  pay_cap: { quorum: 'third', pass: 'majority', second: false },
  approve_interest: { quorum: 'third', pass: 'majority', second: false },
  issue_shares: { quorum: 'majority', pass: 'two_thirds', second: false },
  liquidate: { quorum: 'majority', pass: 'two_thirds', second: false },
};

/** 全口数の 10% 以上か。議題を出せる口数と、2 回目の窓で要る賛成。 */
export function isTenthOfShares(units: number, total: number): boolean {
  assertNat(units, 'units');
  assertPos(total, 'total units');
  return BigInt(units) * 10n >= BigInt(total);
}

const isThird = (part: number, whole: number): boolean => BigInt(part) * 3n >= BigInt(whole);
const isMajority = (part: number, whole: number): boolean => BigInt(part) * 2n > BigInt(whole);
const isTwoThirds = (part: number, whole: number): boolean => BigInt(part) * 3n >= BigInt(whole) * 2n;

/** 人 -> 口数（議題が開いた時の名簿）。 */
export type ShareRoll = Readonly<Record<string, number>>;

function unitsOf(roll: ShareRoll, voter: string): number {
  if (!Object.hasOwn(roll, voter)) throw new RuleInputError(`voter is not on the roll: ${voter}`);
  return roll[voter] as number;
}

function totalOf(roll: ShareRoll): number {
  let total = 0;
  for (const [id, n] of Object.entries(roll)) {
    assertPos(n, `units of ${id}`);
    total = addNat(total, n);
  }
  assertPos(total, 'total units');
  return total;
}

export interface MotionTally {
  readonly outcome: 'passed' | 'rejected' | 'no_quorum';
  /** 同じ議題をもう 1 回だけ開く。 */
  readonly reopen: boolean;
  readonly yes: number;
  readonly no: number;
  readonly abstain: number;
  /** 除外した人の口を引いた議決権。定足数の分母。 */
  readonly eligible: number;
  readonly total: number;
}

export function tallyMotion(m: {
  readonly topic: MotionTopic;
  readonly roll: ShareRoll;
  readonly excluded: readonly string[];
  readonly votes: Readonly<Record<string, Ballot>>;
  readonly round: VotingRound;
}): MotionTally {
  const rule = TOPICS[m.topic];
  if (m.round === 2 && !rule.second) throw new RuleInputError(`${m.topic} has no second round`);
  const total = totalOf(m.roll);
  const out = new Set(m.excluded);
  let eligible = total;
  for (const id of out) if (Object.hasOwn(m.roll, id)) eligible -= unitsOf(m.roll, id);
  const sum = { yes: 0, no: 0, abstain: 0 };
  for (const [voter, vote] of Object.entries(m.votes)) {
    const units = unitsOf(m.roll, voter);
    if (out.has(voter)) throw new RuleInputError(`excluded voter: ${voter}`);
    if (!Object.hasOwn(sum, vote)) throw new RuleInputError(`bad ballot: ${vote}`);
    sum[vote] = addNat(sum[vote], units);
  }
  const { yes, no, abstain } = sum;
  const counts = { yes, no, abstain, eligible, total };
  const cast = yes + no + abstain;
  const quorate = cast > 0 && (rule.quorum === 'third' ? isThird : isMajority)(cast, eligible);
  if (m.round === 1 && !quorate) return { outcome: 'no_quorum', reopen: rule.second, ...counts };
  const passed =
    rule.pass === 'two_thirds'
      ? isTwoThirds(yes, yes + no) && isMajority(yes, total)
      : isMajority(yes, yes + no) && (m.round === 1 || isTenthOfShares(yes, total));
  return { outcome: passed ? 'passed' : 'rejected', reopen: false, ...counts };
}

export interface CandidateTally {
  readonly id: string;
  readonly units: number;
}

export interface ElectionTally {
  /** no_quorum・runoff は 1 回目だけで、どちらも `finalists` で開き直す。 */
  readonly outcome: 'elected' | 'runoff' | 'no_quorum' | 'rejected';
  readonly winner: string | null;
  /** 開き直す時の候補。開き直さないなら空。 */
  readonly finalists: readonly string[];
  /** 当選者か、上位 2 人の境目が抽選で決まったか。 */
  readonly by_lot: boolean;
  /** 得票の多い順。 */
  readonly tally: readonly CandidateTally[];
  readonly abstain: number;
  readonly total: number;
}

/**
 * 経営者の選任。1 回目は候補への票の過半数で決まり、届かなければ上位 2 人で開き直す。
 * 2 回目は定足数も過半数も問わず最多（全口数の 10% 以上）。`lot` は用途 `org_manager_lot` のキー。
 */
export function tallyElection(e: {
  readonly roll: ShareRoll;
  readonly candidates: readonly string[];
  /** 出資者 -> 候補の ID か `abstain`。 */
  readonly votes: Readonly<Record<string, string>>;
  readonly round: VotingRound;
  readonly lot: LotKey;
}): ElectionTally {
  const total = totalOf(e.roll);
  const got = new Map<string, number>();
  for (const id of e.candidates) {
    if (got.has(id) || id === 'abstain') throw new RuleInputError(`bad candidate: ${id}`);
    got.set(id, 0);
  }
  let abstain = 0;
  let chosen = 0;
  for (const [voter, vote] of Object.entries(e.votes)) {
    const units = unitsOf(e.roll, voter);
    if (vote === 'abstain') {
      abstain = addNat(abstain, units);
      continue;
    }
    const before = got.get(vote);
    if (before === undefined) throw new RuleInputError(`not a candidate: ${vote}`);
    got.set(vote, addNat(before, units));
    chosen = addNat(chosen, units);
  }
  const rows = [...got].map(([id, units]) => ({ id, units, key: e.lot(id) }));
  rows.sort((a, b) => b.units - a.units || compareLot(a.id, b.id, a.key, b.key));
  const base = { tally: rows.map(({ id, units }) => ({ id, units })), abstain, total };
  const none = { winner: null, finalists: [], by_lot: false };
  const cast = chosen + abstain;
  if (e.round === 1 && !(cast > 0 && isThird(cast, total))) {
    return { ...base, ...none, outcome: 'no_quorum', finalists: [...e.candidates].sort((a, b) => compareId(a, b) || compareStr(a, b)) };
  }
  const [first, second, third] = rows;
  if (!first || first.units === 0) return { ...base, ...none, outcome: 'rejected' };
  if (e.round === 1) {
    if (isMajority(first.units, chosen)) return { ...base, ...none, outcome: 'elected', winner: first.id };
    // 過半数でないなら、票のある候補がほかに必ず居る。
    const two = second as (typeof rows)[number];
    return { ...base, ...none, outcome: 'runoff', finalists: [first.id, two.id], by_lot: third !== undefined && third.units === two.units };
  }
  if (!isTenthOfShares(first.units, total)) return { ...base, ...none, outcome: 'rejected' };
  return { ...base, ...none, outcome: 'elected', winner: first.id, by_lot: second !== undefined && second.units === first.units };
}

export interface CouncilTally {
  /** tie = 可否同数で、議長の決裁を待つ。 */
  readonly outcome: 'passed' | 'rejected' | 'no_quorum' | 'tie';
  readonly reopen: boolean;
  /** 議長の決裁の 1 票を含む。 */
  readonly yes: number;
  readonly no: number;
  readonly abstain: number;
}

/** 可否同数で議長の賛成が 1 票足されても最低の賛成数に届かないなら、決裁を待たずに否決。 */
export function tallyCouncil(c: {
  /** 定数。欠員も数える。 */
  readonly seats: number;
  /** この議案で除斥された町議の数。定足数の分母から外す。 */
  readonly recused: number;
  readonly yes: number;
  readonly no: number;
  readonly abstain: number;
  /** 予算・税率・地代・最低賃金か。賛成が定数の過半数要る。 */
  readonly money: boolean;
  readonly round: VotingRound;
  /** 可否同数の時の議長の決裁。まだなら null、期限までに無ければ `none`。 */
  readonly chair: 'yes' | 'no' | 'none' | null;
}): CouncilTally {
  assertPos(c.seats, 'seats');
  assertNat(c.recused, 'recused');
  assertNat(c.yes, 'yes');
  assertNat(c.no, 'no');
  assertNat(c.abstain, 'abstain');
  const { yes, no, abstain } = c;
  const cast = yes + no + abstain;
  if (cast + c.recused > c.seats) throw new RuleInputError('more votes than seats');
  const counts = { yes, no, abstain };
  const quorate = cast > 0 && cast * 2 >= c.seats - c.recused;
  if (c.round === 1 && !quorate) return { outcome: 'no_quorum', reopen: true, ...counts };
  const enough = (n: number): boolean => n >= 2 && (!c.money || isMajority(n, c.seats));
  const end = (passed: boolean, n = yes): CouncilTally => ({ outcome: passed ? 'passed' : 'rejected', reopen: false, ...counts, yes: n });
  if (yes === 0 || yes < no) return end(false);
  if (yes > no) return end(enough(yes));
  if (!enough(yes + 1)) return end(false);
  if (c.chair === null) return { outcome: 'tie', reopen: false, ...counts };
  return c.chair === 'yes' ? end(true, yes + 1) : { ...end(false), no: c.chair === 'no' ? no + 1 : no };
}
