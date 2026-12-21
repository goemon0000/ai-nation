// ゲーム時計（docs/spec/time.md §2・§3）。整数演算だけ。現実時間は読まない。

export const MINUTES_PER_DAY = 1440;
export const DAYS_PER_SEASON = 30;
export const SEASONS = ['spring', 'summer', 'autumn', 'winter'] as const;
export type Season = (typeof SEASONS)[number];
export const DAYS_PER_YEAR = DAYS_PER_SEASON * SEASONS.length;

export interface GameTime {
  readonly day: number;
  readonly minute_of_day: number;
}

export interface CalendarDate {
  readonly year: number; // 1 始まり
  readonly season: Season;
  readonly day_of_season: number; // 1 始まり
}

function assertNonNegInt(n: number, what: string): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`${what} must be a non-negative safe integer: ${n}`);
}

/** 非負の整数どうしの整数除算（Math.floor を使わない。ADR-0007）。 */
function idiv(a: number, b: number): number {
  return (a - (a % b)) / b;
}

export function toGameTime(gameMinute: number): GameTime {
  assertNonNegInt(gameMinute, 'game_minute');
  return { day: idiv(gameMinute, MINUTES_PER_DAY), minute_of_day: gameMinute % MINUTES_PER_DAY };
}

export function toGameMinute(t: GameTime): number {
  assertNonNegInt(t.day, 'day');
  assertNonNegInt(t.minute_of_day, 'minute_of_day');
  if (t.minute_of_day >= MINUTES_PER_DAY) throw new RangeError(`minute_of_day out of range: ${t.minute_of_day}`);
  const m = t.day * MINUTES_PER_DAY + t.minute_of_day;
  assertNonNegInt(m, 'game_minute');
  return m;
}

export function calendarOf(day: number): CalendarDate {
  assertNonNegInt(day, 'day');
  const inYear = day % DAYS_PER_YEAR;
  const season = SEASONS[idiv(inYear, DAYS_PER_SEASON)];
  if (season === undefined) throw new Error('unreachable');
  return { year: idiv(day, DAYS_PER_YEAR) + 1, season, day_of_season: (inYear % DAYS_PER_SEASON) + 1 };
}

export function isLastDayOfSeason(day: number): boolean {
  return calendarOf(day).day_of_season === DAYS_PER_SEASON;
}

/** 1 日のフェーズ（time.md §3）。順番はこの配列の順で固定。 */
export const DAY_PHASES = [
  { name: 'day_start', minute: 0 },
  { name: 'window_close', minute: 5 * 60 },
  { name: 'digest', minute: 6 * 60 },
  { name: 'labor_match', minute: 9 * 60 },
  { name: 'auction_wheat', minute: 11 * 60 },
  { name: 'production', minute: 13 * 60 },
  { name: 'wage_pay', minute: 14 * 60 },
  { name: 'auction_goods', minute: 15 * 60 },
  { name: 'settle', minute: 20 * 60 },
  { name: 'review', minute: 23 * 60 },
] as const;
export type PhaseName = (typeof DAY_PHASES)[number]['name'];

export interface PhaseRef {
  readonly day: number;
  readonly name: PhaseName;
  readonly minute: number;
}

export function phaseId(p: { day: number; name: PhaseName }): string {
  return `phs_${p.day}_${p.name}`;
}

/** (from, to] に入るフェーズを時刻順に返す。from は直前に処理を終えたゲーム分（初回は -1）。 */
export function phasesBetween(fromExclusive: number, toInclusive: number): PhaseRef[] {
  if (!Number.isSafeInteger(fromExclusive) || fromExclusive < -1) throw new RangeError(`bad from: ${fromExclusive}`);
  assertNonNegInt(toInclusive, 'to');
  if (toInclusive < fromExclusive) throw new RangeError('clock cannot go backwards');
  const out: PhaseRef[] = [];
  const startDay = fromExclusive < 0 ? 0 : idiv(fromExclusive, MINUTES_PER_DAY);
  const endDay = idiv(toInclusive, MINUTES_PER_DAY);
  for (let day = startDay; day <= endDay; day++) {
    for (const ph of DAY_PHASES) {
      const m = day * MINUTES_PER_DAY + ph.minute;
      if (m > fromExclusive && m <= toInclusive) out.push({ day, name: ph.name, minute: m });
    }
  }
  return out;
}

export function formatGameTime(t: GameTime): string {
  const c = calendarOf(t.day);
  const jp: Record<Season, string> = { spring: '春', summer: '夏', autumn: '秋', winter: '冬' };
  const hh = String(idiv(t.minute_of_day, 60)).padStart(2, '0');
  const mm = String(t.minute_of_day % 60).padStart(2, '0');
  return `Y${c.year} ${jp[c.season]} ${c.day_of_season} 日 ${hh}:${mm}`;
}
