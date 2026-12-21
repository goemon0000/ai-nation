import { describe, expect, it } from 'vitest';
import {
  calendarOf,
  DAY_PHASES,
  formatGameTime,
  isLastDayOfSeason,
  phaseId,
  phasesBetween,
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
  it('phases are strictly increasing within a day', () => {
    for (let i = 1; i < DAY_PHASES.length; i++) {
      expect(DAY_PHASES[i]!.minute).toBeGreaterThan(DAY_PHASES[i - 1]!.minute);
    }
  });
  it('lists phases in (from, to] without gaps or repeats', () => {
    const all = phasesBetween(-1, 1440 * 3 - 1);
    expect(all.length).toBe(DAY_PHASES.length * 3);
    expect(all[0]).toEqual({ day: 0, name: 'day_start', minute: 0 });
    // 刻んで進めても一気に進めても同じ列になる（time.md §8）
    const stepped = [];
    let from = -1;
    for (const to of [0, 299, 300, 1000, 1440, 2000, 4319]) {
      stepped.push(...phasesBetween(from, to));
      from = to;
    }
    expect(stepped).toEqual(all);
    expect(phasesBetween(660, 660)).toEqual([]);
    expect(phaseId({ day: 31, name: 'auction_wheat' })).toBe('phs_31_auction_wheat');
  });
  it('refuses to go backwards', () => {
    expect(() => phasesBetween(100, 50)).toThrow();
  });
});

describe('clock vs spec', () => {
  it('DAY_PHASES matches the timetable in docs/spec/time.md §3', async () => {
    const { readFileSync } = await import('node:fs');
    const md = readFileSync(new URL('../../../docs/spec/time.md', import.meta.url), 'utf8');
    const rows = [...md.matchAll(/^\| (\d\d):(\d\d) \| `([a-z_]+)` \|/gm)].map((m) => ({
      name: m[3],
      minute: Number(m[1]) * 60 + Number(m[2]),
    }));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows).toEqual(DAY_PHASES.map((p) => ({ name: p.name, minute: p.minute })));
  });
});
