/** Parcels, crops and the weather of the year. Owner: `farming`. */
import type { YearWeather } from '@ai-nation/rules';

export interface Crop {
  sown_day: number;
  /** Tended so far, up to and including today. */
  tended_slots: number;
  /** Tended on `today`; there is a limit per day. */
  today: number;
  today_slots: number;
  /** Tended on the day before `today`: a night shift counts for the day it began. */
  day_before_slots: number;
  /** Number of the planned `crop.harvest`. */
  harvest_no: number;
}

export interface Parcel {
  id: string;
  /** Who may use it; null = nobody rents it from the town. */
  holder: string | null;
  crop: Crop | null;
  /** Wheat of the holder held as seed for the next crop. */
  seed_hold: string | null;
}

export interface LandSlice {
  parcels: Record<string, Parcel>;
  /** Secret until it shows: only forecasts and harvests may tell. Null before the first year. */
  weather: YearWeather | null;
  /** Day of the last harvest of any parcel. The town buys back wheat that evening. */
  last_harvest_day: number | null;
}
export const emptyLand = (): LandSlice => ({ parcels: {}, weather: null, last_harvest_day: null });
