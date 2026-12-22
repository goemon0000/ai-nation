/** Relief, rations of bread and what people gave away (economy §4.1). Owner: `relief`. */
import type { ReliefShortReason } from '@ai-nation/rules';

/** Where the piece of bread of a person comes from. */
export type RationSource = 'town_stock' | 'emergency_import';

export interface ReliefDay {
  day: number;
  /** Who was in need that day, in the order of the IDs; with those who got nothing. */
  eligible: string[];
  /** Person -> the bread kept for them, until they eat it or `day.close` gives it back. */
  kept: Record<string, { source: RationSource; hold: string }>;
  /** Person -> why there was nothing for them. */
  short: Record<string, ReliefShortReason[]>;
  /** Who had no bread at the meal because the town had none to sell (`market.unfilled_hungry`), in the order of the IDs. */
  unfilled: string[];
  /** Who sold bread or gave it away that day: never in `unfilled`. In the order of the IDs. */
  sold: string[];
}

export interface ReliefSlice {
  today: ReliefDay | null;
  yesterday: ReliefDay | null;
  /** How many people were in need on each of the last days, the oldest first. The reserve of the town rests on it. */
  recent: number[];
  /** One piece per person and day, by relief or by the emergency sale (engine.md §3.2). */
  rations: { day: number; imported: number; got: Record<string, RationSource> };
  /** Person -> day -> value given away in the last 90 days. */
  transfers: Record<string, Record<string, bigint>>;
  /** Owner of shares -> what the town advanced and takes back out of later payouts. No zero entries. */
  advances: Record<string, bigint>;
}
export const emptyRelief = (): ReliefSlice => ({
  today: null,
  yesterday: null,
  recent: [],
  rations: { day: 0, imported: 0, got: {} },
  transfers: {},
  advances: {},
});
