import { describe, expect, it } from 'vitest';
import {
  batchId,
  calendarOf,
  formatGameTime,
  isLastDayOfSeason,
  MARKET_ORDER,
  occurrenceId,
  occurrencesBetween,
  RECURRING,
  toGameMinute,
  toGameTime,
} from '../src/index.ts';

describe('clock', () => {
  it('splits and joins game minutes', () => {
    expect(toGameTime(0)).toEqual({ day: 0, minute_of_day: 0 });
    expect(toGameTime(1439)).toEqual({ day: 0, minute_of_day: 1439 });
    expect(toGameTime(1440 * 31 + 660)).toEqual({ day: 31, minute_of_day: 660 });
    for (const m of [0, 1, 1439, 1440, 123456789]) expect(toGameMinute(toGameTime(m))).toBe(m);
  });
  it('rejects negative, fractional and out-of-range input', () => {
    expect(() => toGameTime(-1)).toThrow();
    expect(() => toGameTime(1.5)).toThrow();
    expect(() => toGameMinute({ day: 0, minute_of_day: 1440 })).toThrow();
  });
  it('maps days to the calendar', () => {
    expect(calendarOf(0)).toEqual({ year: 1, season: 'spring', day_of_season: 1 });
    expect(calendarOf(29)).toEqual({ year: 1, season: 'spring', day_of_season: 30 });
    expect(calendarOf(30)).toEqual({ year: 1, season: 'summer', day_of_season: 1 });
    expect(calendarOf(119)).toEqual({ year: 1, season: 'winter', day_of_season: 30 });
    expect(calendarOf(120)).toEqual({ year: 2, season: 'spring', day_of_season: 1 });
    expect(isLastDayOfSeason(89)).toBe(true);
    expect(isLastDayOfSeason(90)).toBe(false);
  });
  it('formats for display', () => {
    expect(formatGameTime({ day: 2, minute_of_day: 660 })).toBe('Y1 春 3 日 11:00');
  });
  it('recurring table fits the hourly stepping assumption', () => {
    const names = new Set<string>();
    for (const r of RECURRING) {
      expect(r.period % 60).toBe(0);
      expect(r.offset).toBeGreaterThanOrEqual(0);
      expect(r.offset).toBeLessThan(60);
      expect(names.has(r.name)).toBe(false);
      names.add(r.name);
    }
  });
  it('lists occurrences in (from, to] without gaps or repeats', () => {
    const all = occurrencesBetween(-1, 1440 * 3 - 1);
    // 1 日に day_rollover 1 + peddler_refill 4 + 他 3 種 × 24
    expect(all.length).toBe((1 + 4 + 3 * 24) * 3);
    expect(all.slice(0, 2)).toEqual([
      { name: 'day_rollover', minute: 0 },
      { name: 'peddler_refill', minute: 0 },
    ]);
    for (let i = 1; i < all.length; i++) expect(all[i]!.minute).toBeGreaterThanOrEqual(all[i - 1]!.minute);
    // 刻んで進めても一気に進めても同じ列になる（time.md §10 の 2）
    const stepped = [];
    let from = -1;
    for (const to of [0, 29, 30, 44, 45, 1000, 1440, 2000, 4319]) {
      stepped.push(...occurrencesBetween(from, to));
      from = to;
    }
    expect(stepped).toEqual(all);
    expect(occurrencesBetween(660, 660)).toEqual([]);
    expect(occurrencesBetween(659, 660)).toEqual([{ name: 'market_batch', minute: 660 }]);
    expect(occurrenceId({ name: 'labor_batch', minute: 690 })).toBe('rec_labor_batch_690');
    expect(batchId('wheat', 660)).toBe('bat_wheat_660');
  });
  it('refuses to go backwards', () => {
    expect(() => occurrencesBetween(100, 50)).toThrow();
  });
});

describe('clock vs spec', () => {
  it('RECURRING matches the table in docs/spec/time.md §3', async () => {
    const { readFileSync } = await import('node:fs');
    const md = readFileSync(new URL('../../../docs/spec/time.md', import.meta.url), 'utf8');
    const rows = [...md.matchAll(/^\| `([a-z_]+)` \| (\d+) \| (\d+) \|/gm)].map((m) => ({
      name: m[1],
      period: Number(m[2]),
      offset: Number(m[3]),
    }));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows).toEqual(RECURRING.map((r) => ({ name: r.name, period: r.period, offset: r.offset })));
  });
  it('MARKET_ORDER matches rank 5 in time.md §2', async () => {
    const { readFileSync } = await import('node:fs');
    const md = readFileSync(new URL('../../../docs/spec/time.md', import.meta.url), 'utf8');
    const row = md.match(/^\| 5 \| [^|]*?市場の板寄せ。(.*→.*?`material`)/m);
    expect(row).not.toBeNull();
    const all = [...row![1]!.matchAll(/`([a-z_]+)`/g)].map((x) => x[1]!);
    // Small batches held only on some days (economy §4.1). A new name here must be a decision.
    const small = ['wheat_buyback', 'wheat_release', 'bread_emergency'];
    expect(all.filter((x) => small.includes(x))).toEqual(small);
    expect(all.filter((x) => !small.includes(x))).toEqual([...MARKET_ORDER]);
  });
});
