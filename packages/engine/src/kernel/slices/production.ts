/** Production and construction in progress, and the equipment (economy §6 and §7). Owner: `production`. */
import type { Origin } from './common.ts';

export type Recipe = 'bake_bread' | 'quarry';
export type FacilityKind = 'oven' | 'quarry' | 'granary';

export interface Facility {
  id: string;
  owner: string;
  kind: FacilityKind;
  /** Most that can be made in a day. A granary makes nothing. */
  cap_per_day: number;
  /** `today_qty` is what was made or is being made by the shifts of the day `today`. */
  today: number;
  today_qty: number;
  /** Work on the next unit, always less than one: slots × skill × strength, both in bp (human-model.md §4). */
  work_acc: number;
}

/** One shift at work on one recipe. The result comes with the end of the shift. */
export interface Run {
  shift_id: string;
  owner: string;
  facility_id: string;
  recipe: Recipe;
  /** What is planned to come out; the inputs for it are held. */
  qty: number;
  /** One hold for each asset, in the order they are used. */
  input_holds: string[];
  /** The day of the shift, whose limit it counts for. */
  day: number;
  origin: Origin | null;
}

export interface Construction {
  id: string;
  owner: string;
  kind: FacilityKind;
  /** Materials held for it. */
  hold: string;
  slots_needed: number;
  slots_done: number;
  /** The planned `construct.start` or `construct.end`; null while it waits for work. */
  no: number | null;
}

export interface ProductionSlice {
  facilities: Record<string, Facility>;
  /** Shift -> run. */
  runs: Record<string, Run>;
  constructions: Record<string, Construction>;
}
export const emptyProduction = (): ProductionSlice => ({ facilities: {}, runs: {}, constructions: {} });
