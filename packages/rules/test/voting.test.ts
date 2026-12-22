import { describe, expect, it } from 'vitest';
import {
  holdingValue,
  isTenthOfShares,
  medianWage,
  minIssuePrice,
  netWorth,
  tallyCouncil,
  tallyElection,
  tallyMotion,
  unitFloorPrice,
  wageNeedsApproval,
  type Ballot,
  type MotionTopic,
  type VotingRound,
} from '../src/index.ts';
import { eco, idLot, rng } from './helpers.ts';

/** 30 人に 10 口ずつ（創設の時の名簿）。 */
const roll = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`per_${i + 1}`, 10]));
/** 先頭から yes 人・no 人・abstain 人の票。 */
const ballots = (yes: number, no: number, abstain = 0): Record<string, Ballot> =>
  Object.fromEntries(
    Array.from({ length: yes + no + abstain }, (_, i): [string, Ballot] => [`per_${i + 1}`, i < yes ? 'yes' : i < yes + no ? 'no' : 'abstain']),
  );
const motion = (topic: MotionTopic, votes: Record<string, Ballot>, round: VotingRound = 1, excluded: string[] = []) =>
  tallyMotion({ topic, roll, excluded, votes, round });

describe('総会の議題（organizations.md §3）', () => {
  it('1 口 1 票。棄権は定足数に数え、賛否に数えない', () => {
    expect(motion('dismiss_manager', ballots(2, 1, 7))).toEqual({
      outcome: 'passed', reopen: false, yes: 20, no: 10, abstain: 70, eligible: 300, total: 300,
    });
  });
  it('定足数はちょうど 3 分の 1 で足りる。過半数は半分では足りない', () => {
    expect(motion('pay_cap', ballots(10, 0)).outcome).toBe('passed');
    expect(motion('pay_cap', ballots(9, 0)).outcome).toBe('no_quorum');
    expect(motion('pay_cap', ballots(6, 6)).outcome).toBe('rejected');
  });
  it('解任だけ開き直す。2 回目は定足数を問わないが、賛成は全口数の 10% 要る', () => {
    expect(motion('dismiss_manager', ballots(3, 0))).toMatchObject({ outcome: 'no_quorum', reopen: true });
    expect(motion('dismiss_manager', ballots(3, 0), 2).outcome).toBe('passed');
    expect(motion('dismiss_manager', ballots(2, 0), 2)).toMatchObject({ outcome: 'rejected', reopen: false });
    expect(motion('dismiss_manager', {}, 2).outcome).toBe('rejected');
  });
  it('財産に関わる議題は開き直さない', () => {
    for (const t of ['pay_cap', 'approve_interest', 'issue_shares', 'liquidate'] as const) {
      expect(motion(t, ballots(3, 0))).toMatchObject({ outcome: 'no_quorum', reopen: false });
      expect(() => motion(t, ballots(3, 0), 2)).toThrow();
    }
  });
  it('増資と解散は、定足数が過半数、賛否の 3 分の 2 以上、かつ全口数の過半数', () => {
    for (const t of ['issue_shares', 'liquidate'] as const) {
      expect(motion(t, ballots(15, 0)).outcome).toBe('no_quorum');
      expect(motion(t, ballots(16, 0)).outcome).toBe('passed');
      expect(motion(t, ballots(15, 0, 5)).outcome).toBe('rejected'); // 全口数のちょうど半分
      expect(motion(t, ballots(16, 8)).outcome).toBe('passed'); // ちょうど 3 分の 2
      expect(motion(t, ballots(16, 9)).outcome).toBe('rejected');
    }
  });
  it('除外した人の口は、定足数の分母と賛否から外す', () => {
    const out = Array.from({ length: 6 }, (_, i) => `per_${25 + i}`);
    expect(motion('approve_interest', ballots(8, 0))).toMatchObject({ outcome: 'no_quorum' });
    expect(motion('approve_interest', ballots(8, 0), 1, out)).toMatchObject({ outcome: 'passed', eligible: 240 });
    expect(motion('approve_interest', ballots(8, 0), 1, [...out, 'per_99', 'per_30']).eligible).toBe(240); // 出資者でない関係者・重複
    expect(() => motion('approve_interest', ballots(8, 0), 1, ['per_1'])).toThrow();
    expect(motion('approve_interest', {}, 1, Object.keys(roll)).outcome).toBe('no_quorum');
  });
  it('名簿に無い人の票・知らない票は受けない', () => {
    expect(() => motion('pay_cap', { per_99: 'yes' })).toThrow();
    expect(() => motion('pay_cap', { per_1: 'maybe' as Ballot })).toThrow();
    expect(() => motion('pay_cap', { per_1: 'toString' as Ballot })).toThrow();
    expect(() => tallyMotion({ topic: 'pay_cap', roll: {}, excluded: [], votes: {}, round: 1 })).toThrow();
  });
  it('10% はちょうどを含む', () => {
    expect(isTenthOfShares(30, 300)).toBe(true);
    expect(isTenthOfShares(29, 300)).toBe(false);
    expect(isTenthOfShares(31, 301)).toBe(true);
    expect(isTenthOfShares(30, 301)).toBe(false);
  });
});

describe('経営者の選任', () => {
  const elect = (counts: Record<string, number>, round: VotingRound = 1, lot = idLot) => {
    const votes: Record<string, string> = {};
    let n = 0;
    for (const [who, c] of Object.entries(counts)) for (let i = 0; i < c; i++) votes[`per_${++n}`] = who;
    return tallyElection({ roll, candidates: Object.keys(counts).filter((c) => c !== 'abstain'), votes, round, lot });
  };
  it('過半数を取れば決まる。棄権は過半数の計算に入らない', () => {
    expect(elect({ per_1: 6, per_2: 5 })).toMatchObject({ outcome: 'elected', winner: 'per_1', finalists: [], by_lot: false });
    expect(elect({ per_1: 2, per_2: 1, abstain: 7 })).toMatchObject({ outcome: 'elected', winner: 'per_1', abstain: 70 });
  });
  it('過半数に届かなければ上位 2 人で開き直す', () => {
    expect(elect({ per_1: 3, per_2: 5, per_3: 4 })).toMatchObject({ outcome: 'runoff', winner: null, finalists: ['per_2', 'per_3'], by_lot: false });
    expect(elect({ per_1: 5, per_2: 5 })).toMatchObject({ outcome: 'runoff', finalists: ['per_1', 'per_2'], by_lot: false });
  });
  it('2 位が同じなら抽選。キーの小さい方が残る', () => {
    expect(elect({ per_1: 3, per_2: 5, per_3: 3 })).toMatchObject({ finalists: ['per_2', 'per_1'], by_lot: true });
    const lot = (id: string): string => (id === 'per_3' ? 'a' : 'b');
    expect(elect({ per_1: 3, per_2: 5, per_3: 3 }, 1, lot)).toMatchObject({ finalists: ['per_2', 'per_3'], by_lot: true });
  });
  it('定足数に届かなければ、同じ候補で開き直す', () => {
    expect(elect({ per_10: 5, per_2: 4 })).toMatchObject({ outcome: 'no_quorum', winner: null, finalists: ['per_2', 'per_10'] });
    expect(elect({ per_1: 0 })).toMatchObject({ outcome: 'no_quorum' });
  });
  it('2 回目は最多で決まる。同数は抽選。全口数の 10% は要る', () => {
    expect(elect({ per_1: 3, per_2: 2, per_3: 2 }, 2)).toMatchObject({ outcome: 'elected', winner: 'per_1', by_lot: false });
    expect(elect({ per_1: 3, per_2: 3 }, 2, (id) => (id === 'per_2' ? 'a' : 'b'))).toMatchObject({ outcome: 'elected', winner: 'per_2', by_lot: true });
    expect(elect({ per_1: 2, per_2: 1 }, 2)).toMatchObject({ outcome: 'rejected', winner: null });
  });
  it('候補への票が無ければ決まらない', () => {
    expect(elect({ per_1: 0, abstain: 12 })).toMatchObject({ outcome: 'rejected', winner: null, finalists: [] });
    expect(elect({ per_1: 0 }, 2)).toMatchObject({ outcome: 'rejected', winner: null });
  });
  it('候補でない人への票・同じ候補の重複は受けない', () => {
    expect(() => tallyElection({ roll, candidates: ['per_1'], votes: { per_2: 'per_3' }, round: 1, lot: idLot })).toThrow();
    expect(() => tallyElection({ roll, candidates: ['per_1', 'per_1'], votes: {}, round: 1, lot: idLot })).toThrow();
  });
  it('性質: 2 回目までで終わり、当選者より多く取った候補は居ない', () => {
    const g = rng('election');
    for (let i = 0; i < 500; i++) {
      const candidates = Array.from({ length: g.range(1, 5) }, (_, n) => `per_${n + 1}`);
      const units = Object.fromEntries(Array.from({ length: g.range(1, 12) }, (_, n) => [`per_${n + 1}`, g.range(1, 40)]));
      const cast = (from: readonly string[]): Record<string, string> =>
        Object.fromEntries(Object.keys(units).filter(() => g.range(0, 3) > 0).map((v) => [v, g.range(0, 5) === 0 ? 'abstain' : (from[g.range(0, from.length - 1)] as string)]));
      let r = tallyElection({ roll: units, candidates, votes: cast(candidates), round: 1, lot: idLot });
      if (r.finalists.length > 0) {
        if (r.outcome === 'runoff') expect(r.finalists).toHaveLength(2);
        r = tallyElection({ roll: units, candidates: r.finalists, votes: cast(r.finalists), round: 2, lot: idLot });
      }
      expect(['elected', 'rejected']).toContain(r.outcome);
      expect(r.finalists).toEqual([]);
      if (r.winner !== null) expect(r.tally.find((t) => t.id === r.winner)?.units).toBe(Math.max(...r.tally.map((t) => t.units)));
    }
  });
});

describe('町議会の表決（authority.md §4.2）', () => {
  const council = (yes: number, no: number, abstain: number, o: Partial<Parameters<typeof tallyCouncil>[0]> = {}) =>
    tallyCouncil({ seats: 5, recused: 0, yes, no, abstain, money: false, round: 1, chair: null, ...o });
  it('定足数は定数の半数以上。欠員も定数に数える', () => {
    expect(council(2, 0, 0)).toMatchObject({ outcome: 'no_quorum', reopen: true });
    expect(council(2, 0, 1).outcome).toBe('passed');
    expect(council(2, 0, 0, { seats: 4 }).outcome).toBe('passed');
  });
  it('除斥された人は分母から外す', () => {
    expect(council(2, 0, 0, { recused: 1 }).outcome).toBe('passed');
    expect(council(0, 0, 0, { recused: 5 }).outcome).toBe('no_quorum');
  });
  it('2 回目は定足数を問わないが、最低の賛成数は要る', () => {
    expect(council(2, 0, 0, { round: 2 }).outcome).toBe('passed');
    expect(council(1, 0, 0, { round: 2 })).toMatchObject({ outcome: 'rejected', reopen: false });
  });
  it('お金の議案は、賛成が定数の過半数', () => {
    expect(council(2, 1, 1, { money: true }).outcome).toBe('rejected');
    expect(council(3, 1, 0, { money: true }).outcome).toBe('passed');
    expect(council(2, 0, 0, { money: true, seats: 4 }).outcome).toBe('rejected');
  });
  it('可否同数は議長が決める。決裁は 1 票に数える', () => {
    expect(council(2, 2, 0).outcome).toBe('tie');
    expect(council(2, 2, 0, { chair: 'yes', money: true })).toMatchObject({ outcome: 'passed', yes: 3 });
    expect(council(2, 2, 0, { chair: 'no' })).toMatchObject({ outcome: 'rejected', yes: 2, no: 3 });
    expect(council(2, 2, 0, { chair: 'none' })).toMatchObject({ outcome: 'rejected', yes: 2, no: 2 });
    expect(council(1, 1, 1).outcome).toBe('tie');
  });
  it('議長が賛成しても足りない同数・賛成 0 は、決裁を待たない', () => {
    expect(council(1, 1, 1, { money: true }).outcome).toBe('rejected');
    expect(council(0, 0, 5).outcome).toBe('rejected');
    expect(council(1, 2, 0).outcome).toBe('rejected');
  });
  it('定数より多い票は受けない', () => {
    expect(() => council(3, 3, 0)).toThrow();
    expect(() => council(3, 2, 0, { recused: 1 })).toThrow();
  });
});

describe('持分の評価と増資（organizations.md §2・§8）', () => {
  it('純資産は 0 を下回らない', () => {
    expect(netWorth(100n, 50n, 30n)).toBe(120n);
    expect(netWorth(10n, 0n, 30n)).toBe(0n);
  });
  it('掛けてから切り捨てる', () => {
    expect(holdingValue(1000n, 10, 300)).toBe(33n);
    expect(holdingValue(299n, 299, 300)).toBe(298n);
    expect(() => holdingValue(1n, 301, 300)).toThrow();
  });
  it('払込額の下限は、1 口の純資産の切り上げ・120 日の最高・1 NAT のうち最も高い額', () => {
    expect(unitFloorPrice(60000n, 300)).toBe(200n);
    expect(unitFloorPrice(60001n, 300)).toBe(201n);
    expect(minIssuePrice(60001n, 300, 0n, eco)).toBe(201n);
    expect(minIssuePrice(60001n, 300, 250n, eco)).toBe(250n);
    expect(minIssuePrice(0n, 300, 0n, eco)).toBe(100n);
  });
});

describe('賃金の歯止め（organizations.md §6）', () => {
  it('中央値は枠の数で重みを付ける。勤務が無ければ基準の時間給', () => {
    expect(medianWage([{ hourly: 100n, slots: 32 }, { hourly: 500n, slots: 4 }, { hourly: 500n, slots: 4 }], eco)).toBe(100n);
    expect(medianWage([{ hourly: 90n, slots: 8 }, { hourly: 110n, slots: 8 }], eco)).toBe(90n);
    expect(medianWage([], eco)).toBe(100n);
  });
  it('ほかの人は 150% を超えたら、関係者は中央値を超えたら承認が要る', () => {
    expect(wageNeedsApproval(150n, 100n, false)).toBe(false);
    expect(wageNeedsApproval(151n, 100n, false)).toBe(true);
    expect(wageNeedsApproval(152n, 101n, false)).toBe(true); // 151.5 を丸めない
    expect(wageNeedsApproval(100n, 100n, true)).toBe(false);
    expect(wageNeedsApproval(101n, 100n, true)).toBe(true);
  });
});
