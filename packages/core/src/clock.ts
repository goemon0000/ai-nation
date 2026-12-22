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

/**
 * 定時の処理（time.md §3）。ターンではなく、誰の行動も待たない世界の決まった仕事。
 * 並びは time.md §3 の表のとおりで、§2 の順位の順でもある。
 * 同じゲーム分に重なった時、エンジンは順位の鍵で並べる（ADR-0014 §6）。
 * `season_close` は周期とずれで書けないので、ここには無い。
 */
export const RECURRING = [
  { name: 'day_rollover', period: MINUTES_PER_DAY, offset: 0 },
  { name: 'peddler_refill', period: 360, offset: 0 },
  { name: 'market_batch', period: 60, offset: 0 },
  { name: 'labor_batch', period: 60, offset: 30 },
  { name: 'guard_check', period: 60, offset: 45 },
] as const;
export type RecurringName = (typeof RECURRING)[number]['name'];

/** 毎回の market_batch で解く市場の順（time.md §2 の順位 5 から、決まった日だけの小さな板寄せを除いた物）。 */
export const MARKET_ORDER = ['wheat', 'bread', 'material'] as const;

export interface Occurrence {
  readonly name: RecurringName;
  readonly minute: number;
}

export function occurrenceId(o: Occurrence): string {
  return `rec_${o.name}_${o.minute}`;
}

/** 板寄せの ID（time.md §4）。 */
export function batchId(market: string, minute: number): string {
  assertNonNegInt(minute, 'minute');
  return `bat_${market}_${minute}`;
}

/** (from, to] に入る定時の処理を (ゲーム分, 表の順) で返す。from は直前に処理を終えたゲーム分（初回は -1）。 */
export function occurrencesBetween(fromExclusive: number, toInclusive: number): Occurrence[] {
  if (!Number.isSafeInteger(fromExclusive) || fromExclusive < -1) throw new RangeError(`bad from: ${fromExclusive}`);
  assertNonNegInt(toInclusive, 'to');
  if (toInclusive < fromExclusive) throw new RangeError('clock cannot go backwards');
  const out: Occurrence[] = [];
  // 最小の周期で刻む。周期はすべて 60 の倍数、ずれは 60 未満（試験で確かめる）。
  const startHour = fromExclusive < 0 ? 0 : idiv(fromExclusive, 60);
  const endHour = idiv(toInclusive, 60);
  for (let h = startHour; h <= endHour; h++) {
    for (const r of RECURRING) {
      const m = h * 60 + r.offset;
      if (m % r.period !== r.offset) continue;
      if (m > fromExclusive && m <= toInclusive) out.push({ name: r.name, minute: m });
    }
  }
  // 時刻順にする（同じ時刻は表の順のまま）。
  const rank = (n: RecurringName): number => RECURRING.findIndex((r) => r.name === n);
  return out.sort((a, b) => (a.minute !== b.minute ? a.minute - b.minute : rank(a.name) - rank(b.name)));
}

export function formatGameTime(t: GameTime): string {
  const c = calendarOf(t.day);
  const jp: Record<Season, string> = { spring: '春', summer: '夏', autumn: '秋', winter: '冬' };
  const hh = String(idiv(t.minute_of_day, 60)).padStart(2, '0');
  const mm = String(t.minute_of_day % 60).padStart(2, '0');
  return `Y${c.year} ${jp[c.season]} ${c.day_of_season} 日 ${hh}:${mm}`;
}
