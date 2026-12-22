/** Production and construction in progress, and the equipment (economy §6 and §7). Owner: `production`. */
import type { Origin } from './common.ts';

export type Recipe = 'bake_bread' | 'quarry';
export type FacilityKind = 'oven' | 'quarry' | 'granary';

export interface Facility {
  id: string;
  owner: string;
  kind: FacilityKind;
  /** Output on `today`; there is a limit per day. A granary makes nothing. */
  today: number;
  today_qty: number;
}

/** One shift at work on one recipe. The result comes with the end of the shift. */
export interface Run {
  shift_id: string;
  owner: string;
  facility_id: string;
  recipe: Recipe;
  /** What is planned to come out; the inputs for it are held. */
  qty: number;
  input_hold: string | null;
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
