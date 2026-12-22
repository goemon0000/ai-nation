// The weather of the year and the harvest (economy §5, time.md §8). Sowing and tending come with the
// end of the shifts: shared/work.ts.
import { calendarOf, toGameTime } from '@ai-nation/core';
import { qtyToAmt } from '@ai-nation/ledger';
import { drawYearWeather, forecast, harvestYield, storeWithinCapacity, type YearWeather } from '@ai-nation/rules';
import type { Flow } from '../kernel/module.ts';
import { announceForecast, harvest, rollWeather } from '../state/land.ts';
import { proxySellNew } from './shared/proxy.ts';
import { harvestStores } from './shared/stores.ts';

/** Null in winter: nothing grows. */
function coefOf(weather: Readonly<YearWeather> | null, season: string): number | null {
  if (!weather) throw new Error('the weather of the year is not known');
  return Object.hasOwn(weather.coef_bp, season) ? weather.coef_bp[season as keyof YearWeather['coef_bp']] : null;
}

export const farming: Flow = {
  name: 'farming',
  occurrences: {
    'season.roll': (ctx) => {
      const { season } = calendarOf(toGameTime(ctx.now).day);
      if (season === 'spring') rollWeather(ctx, drawYearWeather(ctx.rng('weather'), ctx.rules.economy));
      const coef = coefOf(ctx.state.land.weather, season);
      if (coef !== null) announceForecast(ctx, forecast(coef, ctx.rng('weather_forecast'), ctx.rules.economy));
    },
    'crop.harvest': (ctx, occ) => {
      const id = occ.ref as string;
      const parcel = ctx.state.land.parcels[id];
      if (!parcel?.crop || parcel.holder === null) throw new Error(`nothing to harvest on ${id}`);
      const { sown_day, tended_slots } = parcel.crop;
      const coef_bp = coefOf(ctx.state.land.weather, calendarOf(sown_day).season);
      if (coef_bp === null) throw new Error(`${id} was sown in winter`);
      const { kg } = harvestYield(coef_bp, tended_slots, ctx.rules.economy);
      const { stock, capacity } = harvestStores(ctx, parcel.holder);
      const { stored, lost } = storeWithinCapacity(stock, kg, capacity);
      const acc = ctx.ledger.accountOf(parcel.holder);
      const free = acc === undefined ? 0n : ctx.ledger.available(acc, 'wheat');
      const seed = ctx.rules.economy.production.farm.seed_kg_per_parcel;
      const seed_kg = free + qtyToAmt(stored) >= qtyToAmt(seed) ? seed : 0;
      harvest(ctx, id, { coef_bp, tended_slots, kg, lost_kg: lost, seed_kg }, occ.key.no);
      proxySellNew(ctx, parcel.holder, 'wheat');
    },
  },
  commands: {},
};
