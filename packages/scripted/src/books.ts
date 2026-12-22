// Reading the ledger out of the state: what somebody has, and what is free of it.
import { amtToQty, goodOf, NAT } from '@ai-nation/ledger';
import type { ShardState } from '@ai-nation/engine';

export const GOODS = ['wheat', 'bread', 'material'] as const;
export type Good = (typeof GOODS)[number];
export type PerGood<T = number> = Record<Good, T>;
export const perGood = <T>(of: (good: Good) => T): PerGood<T> => ({ wheat: of('wheat'), bread: of('bread'), material: of('material') });

/** Money of an account, with what is held. */
export const moneyOf = (state: ShardState, acc: string): bigint => state.ledger.balances[acc]?.[NAT] ?? 0n;

const heldOf = (state: ShardState, acc: string, isIt: (asset: string) => boolean): bigint =>
  Object.values(state.ledger.holds).reduce((sum, h) => (h.acc === acc && isIt(h.asset) ? sum + h.left : sum), 0n);

export const freeMoney = (state: ShardState, acc: string): bigint => moneyOf(state, acc) - heldOf(state, acc, (a) => a === NAT);

const amountOf = (state: ShardState, acc: string, good: string): bigint =>
  Object.entries(state.ledger.balances[acc] ?? {}).reduce((sum, [asset, amt]) => (goodOf(asset) === good ? sum + amt : sum), 0n);

/** Units of a good on an account, all ages together, with what is held. */
export const stockOf = (state: ShardState, acc: string, good: string): number => amtToQty(amountOf(state, acc, good));

export const freeStock = (state: ShardState, acc: string, good: string): number =>
  amtToQty(amountOf(state, acc, good) - heldOf(state, acc, (a) => goodOf(a) === good));
