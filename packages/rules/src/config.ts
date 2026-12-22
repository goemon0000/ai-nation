// ルール設定の型・検査・bigint 化。ファイルは読まない（呼ぶ側が JSON を渡す）。

import { DAYS_PER_SEASON, MINUTES_PER_DAY, applyBp, parseMoney } from '@ai-nation/core';
import { Type, type Static, type TProperties, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

const obj = <T extends TProperties>(p: T) => Type.Object(p, { additionalProperties: false });
const MAX_SAFE = 9007199254740991;
const Nat = Type.Integer({ minimum: 0, maximum: MAX_SAFE });
const Pos = Type.Integer({ minimum: 1, maximum: MAX_SAFE });
const Bp = Type.Integer({ minimum: 0, maximum: 10000 });
/** 100% を超えうる倍率。 */
const Mult = Type.Integer({ minimum: 0, maximum: 1000000 });
const Amount = Type.String({ pattern: '^(0|[1-9][0-9]{0,29})$' });
const Minute = Type.Integer({ minimum: 0, maximum: MINUTES_PER_DAY - 1 });
const Name = Type.String({ minLength: 1 });
const GrowSeason = Type.Union([Type.Literal('spring'), Type.Literal('summer'), Type.Literal('autumn')]);
const ForecastClassId = Type.Union([
  Type.Literal('poor'),
  Type.Literal('slightly_poor'),
  Type.Literal('average'),
  Type.Literal('slightly_good'),
  Type.Literal('good'),
]);
const perGood = <T extends TSchema>(t: T) => obj({ wheat: t, bread: t, material: t });
const Good = obj({ unit: Name, spoil_days: Type.Union([Pos, Type.Null()]) });

export const EconomyJson = obj({
  ruleset: Type.Literal('first-town/economy'),
  spec_version: Name,
  currency: obj({ code: Name, minor_per_unit: Pos }),
  goods: perGood(Good),
  prices: obj({
    base: perGood(Amount),
    base_hourly_wage: Amount,
    cap_bp: Mult,
    floor_bp: Mult,
    cap: perGood(Amount),
    floor: perGood(Amount),
  }),
  living: obj({
    bread_per_day: Pos,
    hunger_gain_per_missed_day: Pos,
    hunger_recovery_per_day: Pos,
    slots_lost_per_hunger: Nat,
    min_slots_per_day: Nat,
    wellbeing_min: Nat,
    wellbeing_max: Nat,
  }),
  labor: obj({
    slot_minutes: Pos,
    slots_per_hour: Pos,
    slots_per_day: Pos,
    shift_slot_choices: Type.Array(Pos, { minItems: 1 }),
    max_applications: Pos,
  }),
  relief: obj({
    line: Amount,
    bread_per_person_day: Pos,
    addback_days: Nat,
    below_market_bp: Bp,
    above_market_bp: Mult,
    reserve_window_days: Pos,
    reserve_population_bp: Bp,
    emergency_import_cap_per_day: Nat,
  }),
  town_reserve: obj({
    wheat_per_person_kg: Pos,
    keep_days_after_autumn: Nat,
    keep_days_after_spring_summer: Nat,
  }),
  production: obj({
    farm: obj({
      seed_kg_per_parcel: Pos,
      tend_slots_per_day: Pos, tend_slots_max_per_day: Pos,
      yield_kg_per_parcel: Pos,
      sow_window_days: Pos,
      sow_seasons: Type.Array(GrowSeason, { minItems: 1, uniqueItems: true }),
    }),
    bake: obj({ wheat_kg: Pos, slots: Pos, bread: Pos, cap_per_oven_day: Pos }),
    quarry: obj({ slots: Pos, material: Pos, cap_per_quarry_day: Pos }),
    granary: obj({ material: Pos, slots: Pos, added_capacity_kg: Pos }),
  }),
  parcels: obj({ total: Nat, leased_to_farm: Nat, spare: Nat }),
  weather: obj({
    bad_year_bp: Bp,
    bad_seasons: Type.Array(GrowSeason, { minItems: 1, uniqueItems: true }),
    bad_coef_bp: Type.Array(Pos, { minItems: 1 }),
    normal: Type.Array(obj({ coef_bp: Pos, weight_bp: Bp }), { minItems: 1 }),
    forecast_classes: Type.Array(obj({ id: ForecastClassId, max_coef_bp: Pos }), { minItems: 1 }),
  }),
  merchant: obj({ import_cap_per_day: perGood(Nat), export_cap_per_day: perGood(Nat) }),
  public_works: obj({ town_cash_floor: Amount, spread_days: Pos }),
  initial_laws: obj({
    income_tax_bp: Bp,
    sales_tax_bp: Bp,
    rent_per_parcel_season: Amount,
    reserve_release: obj({ relief_count_at_least: Pos, bread_ref_at_least_bp: Mult, wheat_kg_per_day: Nat }),
  }),
  genesis: obj({
    population: Pos,
    cash: obj({
      per_person: Amount,
      farm: Amount,
      bakery: Amount,
      quarry: Amount,
      town: Amount,
      merchant: Amount,
      newcomer_fund: Amount,
    }),
    total_issue: Amount,
    private_wheat_kg: Nat,
    private_bread: Nat,
    town_wheat_kg: Nat,
    town_wheat_capacity_kg: Nat,
    private_wheat_capacity_kg: Nat,
    newcomer: obj({ cash: Amount, bread: Nat }),
  }),
});
export type EconomyJson = Static<typeof EconomyJson>;

const RecurringName = Type.Union([
  Type.Literal('day_rollover'),
  Type.Literal('market_batch'),
  Type.Literal('peddler_refill'),
  Type.Literal('labor_batch'),
  Type.Literal('guard_check'),
]);
const StartRange = obj({ first_minute: Minute, last_minute: Minute });

export const TimeJson = obj({
  ruleset: Type.Literal('first-town/time'),
  spec_version: Name,
  clock: obj({ real_ms_per_game_day: Pos, advance_step_minutes: Pos, outage_gap_ms: Pos, min_speed_bp: Bp }),
  recurring: Type.Array(obj({ name: RecurringName, period: Pos, offset: Nat }), { minItems: 5, maxItems: 5 }),
  season_end: obj({ harvest_minute: Minute, buyback_minute: Minute, close_minute: Minute }),
  market: obj({ order_max_days: Pos, manual_ops_per_batch: Pos, reference_window_days: Pos }),
  plans: obj({ max_days: Pos, expiry_notice_days: Nat, max_steps: Pos, max_guards: Nat }),
  person_default: obj({ bread_stock_target: Pos, bread_buy_qty: Pos, bread_limit_bp: Mult }),
  proxy: obj({
    job_days: Pos,
    shift_slots: Pos,
    shift_start_step_minutes: Pos,
    shift_starts: obj({ bake: StartRange, other: StartRange }),
    income_window_days: Pos,
    bakery_wheat_target_days: Pos,
    bakery_wheat_limit_bp: Mult,
    bakery_bread_markup_bp: Mult,
    payout_bp: Bp,
  }),
  distribution: obj({ working_capital_days: Nat }),
  quotas: obj({ actions_per_day: Pos, speech_per_day: Pos }),
  decision_task: obj({ deadline_uptime_ms: Pos }),
  daily: obj({ default_meal_minute: Minute, town_travel_minutes: Nat }),
});
export type TimeJson = Static<typeof TimeJson>;

export class RulesConfigError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`invalid rules: ${problems.join('; ')}`);
    this.problems = problems;
  }
}

export type DeepReadonly<T> = T extends readonly (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

function deepFreeze<T>(v: T): DeepReadonly<T> {
  if (typeof v === 'object' && v !== null) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v as DeepReadonly<T>;
}

type PerGood<T> = { wheat: T; bread: T; material: T };
const moneyPerGood = (g: PerGood<string>): PerGood<bigint> => ({
  wheat: parseMoney(g.wheat),
  bread: parseMoney(g.bread),
  material: parseMoney(g.material),
});

function convertEconomy(e: EconomyJson) {
  const { prices, relief, public_works, initial_laws, genesis } = e;
  return {
    ...e,
    prices: {
      ...prices,
      base: moneyPerGood(prices.base),
      base_hourly_wage: parseMoney(prices.base_hourly_wage),
      cap: moneyPerGood(prices.cap),
      floor: moneyPerGood(prices.floor),
    },
    relief: { ...relief, line: parseMoney(relief.line) },
    public_works: { ...public_works, town_cash_floor: parseMoney(public_works.town_cash_floor) },
    initial_laws: { ...initial_laws, rent_per_parcel_season: parseMoney(initial_laws.rent_per_parcel_season) },
    genesis: {
      ...genesis,
      cash: {
        per_person: parseMoney(genesis.cash.per_person),
        farm: parseMoney(genesis.cash.farm),
        bakery: parseMoney(genesis.cash.bakery),
        quarry: parseMoney(genesis.cash.quarry),
        town: parseMoney(genesis.cash.town),
        merchant: parseMoney(genesis.cash.merchant),
        newcomer_fund: parseMoney(genesis.cash.newcomer_fund),
      },
      total_issue: parseMoney(genesis.total_issue),
      newcomer: { ...genesis.newcomer, cash: parseMoney(genesis.newcomer.cash) },
    },
  };
}

export type EconomyRules = DeepReadonly<ReturnType<typeof convertEconomy>>;
export type TimeRules = DeepReadonly<TimeJson>;
export interface Rules {
  readonly economy: EconomyRules;
  readonly time: TimeRules;
}
export type GoodId = keyof EconomyRules['prices']['base'];

const ascending = (xs: readonly number[]): boolean => xs.every((x, i) => i === 0 || (xs[i - 1] as number) < x);

/** 値どうしのつじつま。見つかった分を全部返す。 */
function crossCheck(e: EconomyRules, t: TimeRules): string[] {
  const bad: string[] = [];
  const check = (ok: boolean, msg: string): void => {
    if (!ok) bad.push(msg);
  };
  const { prices, genesis: g, labor, living, relief, weather, parcels, production } = e;

  for (const good of ['wheat', 'bread', 'material'] as const) {
    check(prices.base[good] > 0n, `prices.base.${good} must be positive`);
    check(prices.cap[good] === applyBp(prices.base[good], prices.cap_bp).part, `prices.cap.${good} != base * cap_bp`);
    check(prices.floor[good] === applyBp(prices.base[good], prices.floor_bp).part, `prices.floor.${good} != base * floor_bp`);
  }
  check(prices.floor_bp <= 10000 && prices.cap_bp >= 10000, 'price band must contain the base price');
  check(relief.line === prices.cap.bread, 'relief.line != prices.cap.bread');
  check(relief.emergency_import_cap_per_day === g.population, 'relief.emergency_import_cap_per_day != genesis.population');

  const c = g.cash;
  const issued = c.per_person * BigInt(g.population) + c.farm + c.bakery + c.quarry + c.town + c.merchant + c.newcomer_fund;
  check(issued === g.total_issue, `genesis.total_issue != sum of accounts (${issued})`);
  check(e.public_works.town_cash_floor === c.town, 'public_works.town_cash_floor != genesis.cash.town');
  check(g.private_wheat_kg <= g.private_wheat_capacity_kg, 'private wheat exceeds capacity');
  check(g.town_wheat_kg <= g.town_wheat_capacity_kg, 'town wheat exceeds capacity');
  check(g.newcomer.cash <= c.newcomer_fund, 'newcomer cash exceeds the fund');
  check(parcels.leased_to_farm + parcels.spare === parcels.total, 'parcels.total != leased + spare');

  check(labor.slot_minutes * labor.slots_per_hour === 60, 'slot_minutes * slots_per_hour != 60');
  check(labor.slots_per_day * labor.slot_minutes <= MINUTES_PER_DAY, 'slots_per_day exceeds a day');
  check(living.min_slots_per_day <= labor.slots_per_day, 'min_slots_per_day > slots_per_day');
  check(living.wellbeing_min <= living.wellbeing_max, 'wellbeing range is empty');
  check(ascending(labor.shift_slot_choices), 'shift_slot_choices must ascend');
  check(labor.shift_slot_choices.every((s) => s <= labor.slots_per_day), 'shift_slot_choices exceed slots_per_day');
  check(labor.shift_slot_choices.includes(t.proxy.shift_slots), 'proxy.shift_slots is not a shift_slot_choice');
  const step = t.proxy.shift_start_step_minutes;
  for (const [name, r] of Object.entries(t.proxy.shift_starts)) {
    check(r.first_minute <= r.last_minute && (r.last_minute - r.first_minute) % step === 0, `proxy.shift_starts.${name} does not fit the step`);
    check(r.last_minute + t.proxy.shift_slots * labor.slot_minutes <= MINUTES_PER_DAY, `proxy.shift_starts.${name} runs past midnight`);
  }

  check(production.farm.sow_window_days <= DAYS_PER_SEASON, 'sow_window_days exceeds a season');
  check(e.public_works.spread_days === DAYS_PER_SEASON, 'public_works.spread_days != a season');
  check(e.production.farm.tend_slots_per_day <= e.production.farm.tend_slots_max_per_day, 'tend_slots_max_per_day');
  check(e.relief.above_market_bp >= 10000, 'above_market_bp must be at least 10000');
  check(e.town_reserve.keep_days_after_spring_summer <= e.town_reserve.keep_days_after_autumn, 'keep_days order');

  check(weather.normal.reduce((a, w) => a + w.weight_bp, 0) === 10000, 'weather.normal weights != 10000');
  check(weather.bad_seasons.every((s) => production.farm.sow_seasons.includes(s)), 'weather.bad_seasons must be sow seasons');
  const classes = weather.forecast_classes;
  check(ascending(classes.map((x) => x.max_coef_bp)), 'forecast_classes must ascend');
  check(new Set(classes.map((x) => x.id)).size === classes.length, 'forecast_classes ids must be unique');
  const top = classes[classes.length - 1]?.max_coef_bp ?? 0;
  check([...weather.bad_coef_bp, ...weather.normal.map((w) => w.coef_bp)].every((x) => x <= top), 'forecast_classes do not cover every coefficient');

  check(new Set(t.recurring.map((r) => r.name)).size === t.recurring.length, 'recurring names must be unique');
  for (const r of t.recurring) {
    check(r.offset < r.period, `recurring.${r.name}: offset >= period`);
    check(MINUTES_PER_DAY % r.period === 0, `recurring.${r.name}: period must divide a day`);
  }
  check(t.recurring.some((r) => r.name === 'day_rollover' && r.period === MINUTES_PER_DAY && r.offset === 0), 'day_rollover must be daily at 0');
  check(t.clock.real_ms_per_game_day % MINUTES_PER_DAY === 0, 'real_ms_per_game_day must divide into minutes');
  const s = t.season_end;
  check(s.harvest_minute < s.buyback_minute && s.buyback_minute < s.close_minute, 'season_end order must be harvest < buyback < close');
  const batch = t.recurring.find((r) => r.name === 'market_batch');
  check(batch !== undefined && s.buyback_minute % batch.period === batch.offset, 'season_end.buyback_minute must be a market batch');
  check(t.plans.expiry_notice_days <= t.plans.max_days, 'expiry_notice_days > max_days');
  return bad;
}

function schemaProblems(schema: TSchema, v: unknown, name: string): string[] {
  return [...Value.Errors(schema, v)].map((x) => `${name}${x.path}: ${x.message}`);
}

/** 2 つの JSON（JSON.parse 済みの値）を検査し、金額を bigint にした凍結済みの設定を返す。 */
export function parseRules(economyJson: unknown, timeJson: unknown): Rules {
  const bad = [...schemaProblems(EconomyJson, economyJson, 'economy'), ...schemaProblems(TimeJson, timeJson, 'time')];
  if (bad.length > 0) throw new RulesConfigError(bad);
  // 渡された物を凍結・共有しないように写す。
  const economy = deepFreeze(convertEconomy(structuredClone(economyJson) as EconomyJson));
  const time = deepFreeze(structuredClone(timeJson) as TimeJson);
  const cross = crossCheck(economy, time);
  if (cross.length > 0) throw new RulesConfigError(cross);
  return { economy, time };
}
