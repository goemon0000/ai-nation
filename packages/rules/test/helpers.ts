import { readFileSync } from 'node:fs';
import { Prng, tiebreakKey } from '@ai-nation/core';
import { parseHuman, parseRules, type AuctionOrder, type LotKey } from '../src/index.ts';

const read = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../rules/first-town/${name}`, import.meta.url), 'utf8'));
export const economyJson = (): any => read('economy.json');
export const timeJson = (): any => read('time.json');
export const humanJson = (): any => read('human.json');
export const human = parseHuman(humanJson());
export const rules = parseRules(economyJson(), timeJson());
export const eco = rules.economy;

export const lotOf =
  (seed: string, purpose = 'market_tiebreak'): LotKey =>
  (id) =>
    tiebreakKey(seed, 'w1', purpose, id, 0);
/** ID の順がそのまま抽選の順になるキー。 */
export const idLot: LotKey = (id) => id;

export const rng = (purpose: string, n = 0): Prng =>
  Prng.stream({ worldSeed: 'rules-test', gameDay: n, phase: 'test', purpose });

export const order = (
  order_id: string,
  actor: string,
  side: 'buy' | 'sell',
  price: number,
  qty: number,
  accept_no = 0,
): AuctionOrder => ({ order_id, actor, side, price: BigInt(price), qty, accept_no });

export const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);
export const sumBig = (xs: readonly bigint[]): bigint => xs.reduce((a, b) => a + b, 0n);
