// 年の天候と予報（経済 §5）。

import type { EconomyRules } from './config.ts';
import { RuleInputError } from './int.ts';

export type GrowSeason = EconomyRules['weather']['bad_seasons'][number];
export type ForecastClassId = EconomyRules['weather']['forecast_classes'][number]['id'];
/** core の Prng をそのまま渡せる。 */
export interface IntSource {
  int(n: number): number;
}

const GROW_SEASONS: readonly GrowSeason[] = ['spring', 'summer', 'autumn'];

export interface YearWeather {
  readonly bad_year: boolean;
  readonly bad_season: GrowSeason | null;
  readonly coef_bp: Readonly<Record<GrowSeason, number>>;
}

/**
 * 年の初めに 1 回。用途 `weather` の乱数を渡す。
 * 引く順は固定: 不作年か →（不作年なら）季節 → 係数 → 残りの季節を春・夏・秋の順に。
 */
export function drawYearWeather(rng: IntSource, e: EconomyRules): YearWeather {
  const w = e.weather;
  const bad_year = rng.int(10000) < w.bad_year_bp;
  const bad_season = bad_year ? (w.bad_seasons[rng.int(w.bad_seasons.length)] as GrowSeason) : null;
  const badCoef = bad_year ? (w.bad_coef_bp[rng.int(w.bad_coef_bp.length)] as number) : 0;
  const coef: Record<GrowSeason, number> = { spring: 0, summer: 0, autumn: 0 };
  for (const s of GROW_SEASONS) coef[s] = s === bad_season ? badCoef : drawNormal(rng, e);
  return { bad_year, bad_season, coef_bp: coef };
}

function drawNormal(rng: IntSource, e: EconomyRules): number {
  let r = rng.int(10000);
  for (const w of e.weather.normal) {
    if (r < w.weight_bp) return w.coef_bp;
    r -= w.weight_bp;
  }
  throw new RuleInputError('weather weights do not sum to 10000');
}

export interface Forecast {
  readonly from: ForecastClassId;
  readonly to: ForecastClassId;
  /** 幅の両端の係数（両端を含む）。 */
  readonly min_coef_bp: number;
  readonly max_coef_bp: number;
}

/**
 * 季節の始まりに出す予報。実際の階級と、隣の階級 1 つをつないだ幅。
 * 隣が上か下かを乱数で決めるので、幅だけからは本当の階級が決まらない。
 */
export function forecast(coefBp: number, rng: IntSource, e: EconomyRules): Forecast {
  const cs = e.weather.forecast_classes;
  const i = cs.findIndex((c) => coefBp <= c.max_coef_bp);
  if (i < 0) throw new RuleInputError(`coefficient outside forecast classes: ${coefBp}`);
  const up = rng.int(2) === 1; // 端の階級でも必ず 1 回引く（引く回数を一定に）
  const last = cs.length - 1;
  const lo = i > 0 && (i === last || !up) ? i - 1 : i;
  const hi = lo < last ? lo + 1 : last;
  const from = cs[lo] as (typeof cs)[number];
  const to = cs[hi] as (typeof cs)[number];
  const below = cs[lo - 1];
  return { from: from.id, to: to.id, min_coef_bp: below ? below.max_coef_bp + 1 : 0, max_coef_bp: to.max_coef_bp };
}
