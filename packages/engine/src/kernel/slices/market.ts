/** Orders, prices and the peddler (economy §3, time.md §4). Owner: `market`. */
import type { GoodId, ReferencePrice, Side, Trade } from '@ai-nation/rules';
import type { By, Origin } from './common.ts';

/** Every auction of the table; the first two and the emergency one are held on some days only. */
export type MarketId = 'wheat_buyback' | 'wheat_release' | 'wheat' | 'bread' | 'bread_emergency' | 'material';

export interface Order {
  id: string;
  owner: string;
  acc: string;
  market: OrderMarket;
  side: Side;
  limit: bigint;
  left: number;
  /** Gone at that minute, before the auction of the same minute. */
  expires_at: number;
  hold: string;
  /** Goods for sale out of several lots: the holds after the first, oldest lot first. */
  more_holds: string[];
  accepted_at: number;
  /** Input that placed it: the order among equals. */
  accept_no: number;
  by: By;
  origin: Origin | null;
}

/** The markets that take orders. The other three are auctions over orders of these. */
export const ORDER_MARKETS = ['wheat', 'bread', 'material'] as const satisfies readonly GoodId[];
export type OrderMarket = (typeof ORDER_MARKETS)[number];

/** Accepted, and in force at the next `market.apply_changes`. One per order, the last one counts. */
export interface OrderChange {
  order_id: string;
  /** Null = cancel. */
  to: { limit: bigint; qty: number } | null;
  /** Holds the difference until then; null = nothing more is needed. */
  extra_hold: string | null;
  accept_no: number;
  by: By;
}

export interface Fills {
  minute: number;
  price: bigint;
  qty: number;
}

export interface GoodMarket {
  last_price: bigint;
  ref: ReferencePrice;
  /** Fills of the window of the reference price, one per auction, oldest first. */
  window: Fills[];
  /** Since 00:00. Closed by `day.stats`. */
  today: { volume: number; amount: bigint; high: bigint | null; low: bigint | null; wanted: number };
}

export interface MarketSlice {
  orders: Record<string, Order>;
  changes: Record<string, OrderChange>;
  /** `<owner>:<market>` -> acts by hand since the last auction. Emptied by the auction. */
  hands: Record<string, number>;
  /** No entry before the genesis. */
  goods: Partial<Record<GoodId, GoodMarket>>;
  /** Good -> what the peddler has sold and bought today; there is a limit per day. */
  peddler: Partial<Record<GoodId, { sold: number; bought: number }>>;
  /** The peddler: the only one who may stand on both sides. Null before the genesis. */
  merchant: { id: string; acc: string } | null;
  /** Wheat of the town for sale on that day. */
  release: { day: number; left_kg: number } | null;
  /** Minute of the last bread auction that left somebody without bread. */
  bread_short_at: number | null;
}
export const emptyMarket = (): MarketSlice => ({
  orders: {},
  changes: {},
  hands: {},
  goods: {},
  peddler: {},
  merchant: null,
  release: null,
  bread_short_at: null,
});

/** The window as `referencePrice` takes it. */
export const tradesOf = (window: readonly Fills[]): Trade[] => window.map(({ price, qty }) => ({ price, qty }));

export interface MarketIndex {
  /** Market -> open orders in the order they came. */
  book: Partial<Record<MarketId, string[]>>;
  /** Owner -> open orders. */
  by_owner: Record<string, string[]>;
}
export const emptyMarketIndex = (): MarketIndex => ({ book: {}, by_owner: {} });
