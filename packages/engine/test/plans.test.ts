// 計画の実績の記録（ai-interface.md §6）。何が数えられるかは feeding.test.ts と work.test.ts で見る。
import { decodeState, encodeState } from '@ai-nation/core';
import { describe, expect, it } from 'vitest';
import { brokenInvariants } from '../src/index.ts';
import { per, run, Script, townBody } from './harness.ts';

describe('壊れた記録を見つける', () => {
  const { rt } = run(new Script([{ name: 'P' }]).advance(0).inputs);
  const broken = (actual: object): string[] => {
    const state = decodeState(encodeState(rt.state)) as any;
    state.plans.actual = actual;
    return brokenInvariants({ ...rt, state } as typeof rt);
  };
  const one = (qty: number, amt: bigint, day = 0, step = 'buy:bread', owner = per(1)) => broken({ [owner]: { [step]: { [day]: { qty, amt } } } });

  it('正しい記録には何も言わない', () => {
    expect([one(1, 0n), one(2, 400n, -3, 'eat')]).toEqual([[], []]);
  });

  it('事業体と町も、実績の持ち主になれる', () => {
    const { rt: town } = run(new Script(townBody()).advance(0).inputs);
    const state = decodeState(encodeState(town.state)) as any;
    const did = { 'buy:wheat': { 0: { qty: 1, amt: 150n } } };
    state.plans.actual = { org_10001: did, [state.gov.town.id]: did };
    expect(brokenInvariants({ ...town, state } as typeof town)).toEqual([]);
  });

  it.each<[string, string[], string]>([
    ['居ない持ち主', one(1, 0n, 0, 'buy:bread', 'per_990001'), 'plans: per_990001 did something, but does not exist'],
    ['手順でない名前', one(1, 0n, 0, 'Buy bread'), 'plans: Buy bread is not the name of a step'],
    ['先の日', one(1, 0n, 1), `plans: ${per(1)} did 1 for 0 on day 1`],
    ['0 個', one(0, 5n), `plans: ${per(1)} did 0 for 5 on day 0`],
    ['負の額', one(1, -5n), `plans: ${per(1)} did 1 for -5 on day 0`],
    ['数えられない数', one(2 ** 53, 5n), `plans: ${per(1)} did ${2 ** 53} for 5 on day 0`],
  ])('%s', (_, found, message) => {
    expect(found).toEqual([message]);
  });
});
