// Daily work on every person, cut into parts of at most 256 people: a transaction each (human-model.md §10).
import { SHARD_SLOTS } from '@ai-nation/core';
import { idiv } from '@ai-nation/rules';
import type { ShardState } from './state.ts';

const PART = 256;

/** By the numbers given out here, so that a person never changes the part. */
export const personParts = (state: Readonly<ShardState>): number => Math.max(1, idiv((state.ids.per ?? 0) + PART - 1, PART));

/** The part of a person born in this shard. Where people from another shard go is still open. */
export function partOfPerson(id: string): number {
  const serial = idiv(Number(id.slice(id.indexOf('_') + 1)), SHARD_SLOTS);
  return idiv(serial - 1, PART);
}
