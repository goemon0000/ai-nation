import { describe, expect, it } from 'vitest';
import { RECURRING } from '@ai-nation/core';
import { RulesConfigError, parseRules } from '../src/index.ts';
import { economyJson, rules, timeJson } from './helpers.ts';

const problems = (edit: (e: any, t: any) => void): readonly string[] => {
  const e = economyJson();
  const t = timeJson();
  edit(e, t);
  try {
    parseRules(e, t);
  } catch (err) {
    if (err instanceof RulesConfigError) return err.problems;
    throw err;
  }
  return [];
};

describe('parseRules', () => {
  it('仕様の値を bigint にして読む', () => {
    expect(rules.economy.prices.cap).toEqual({ wheat: 225n, bread: 300n, material: 375n });
    expect(rules.economy.genesis.total_issue).toBe(610000n);
    expect(rules.economy.spec_version).toBe('0.2.9');
    expect(rules.time.spec_version).toBe('0.3.7');
  });
  it('定時の処理の並びは core の時計と同じ（同じ時刻の順番が表の順で決まるため）', () => {
    expect(rules.time.recurring).toEqual(RECURRING);
  });
  it('深く凍結され、渡した JSON とは別物', () => {
    const e = economyJson();
    const r = parseRules(e, timeJson());
    e.living.bread_per_day = 9;
    expect(r.economy.living.bread_per_day).toBe(1);
    expect(Object.isFrozen(e.living)).toBe(false);
    expect(Object.isFrozen(r.economy.weather.normal[0])).toBe(true);
    expect(Object.isFrozen(r.time.proxy.shift_starts.bake)).toBe(true);
  });
  it('型の違い・余分な項目を拒む', () => {
    expect(problems((e) => (e.prices.base.wheat = 150)).length).toBeGreaterThan(0);
    expect(problems((e) => (e.prices.base.wheat = '0150')).length).toBeGreaterThan(0);
    expect(problems((e) => (e.typo = 1)).length).toBeGreaterThan(0);
    expect(problems((_, t) => delete t.proxy.payout_bp).length).toBeGreaterThan(0);
    expect(() => parseRules(null, undefined)).toThrow(RulesConfigError);
  });
  it.each<[string, (e: any, t: any) => void]>([
    ['genesis.total_issue', (e) => (e.genesis.cash.farm = '150001')],
    ['prices.cap.wheat', (e) => (e.prices.cap.wheat = '226')],
    ['prices.floor.material', (e) => (e.prices.floor.material = '151')],
    ['relief.line', (e) => (e.relief.line = '299')],
    ['emergency_import_cap', (e) => (e.relief.emergency_import_cap_per_day = 29)],
    ['town_cash_floor', (e) => (e.public_works.town_cash_floor = '1')],
    ['tend_slots_max_per_day', (e) => (e.production.farm.tend_slots_max_per_day = 15)],
    ['above_market_bp', (e) => (e.relief.above_market_bp = 9999)],
    ['parcels.total', (e) => (e.parcels.spare = 3)],
    ['private_bread', (e) => (e.genesis.private_bread = 91)],
    ['slot_minutes', (e) => (e.labor.slot_minutes = 10)],
    ['weather.normal', (e) => (e.weather.normal[0].weight_bp = 2499)],
    ['forecast_classes', (e) => (e.weather.forecast_classes[4].max_coef_bp = 11999)],
    ['recurring.market_batch', (_, t) => (t.recurring[2].offset = 60)],
    ['period must divide', (_, t) => (t.recurring[1].period = 7)],
    ['season_end order', (_, t) => (t.season_end.close_minute = 1260)],
    ['must be a market batch', (_, t) => (t.season_end.buyback_minute = 1261)],
    ['shift_starts.bake', (_, t) => (t.proxy.shift_starts.bake.last_minute = 541)],
    ['past midnight', (_, t) => (t.proxy.shift_starts.other.last_minute = 1380 + 0 * (t.proxy.shift_slots = 8))],
  ])('つじつまの違いを見つける: %s', (msg, edit) => {
    expect(problems(edit).join('\n')).toContain(msg);
  });
  it('問題を全部まとめて返す', () => {
    expect(problems((e) => ((e.parcels.spare = 3), (e.relief.line = '1'))).length).toBe(2);
  });
});
