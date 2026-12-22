// Entity IDs are allocated by the engine from per-prefix counters (ADR-0003).
// Each shard (ADR-0013) allocates from its own counters; the shard ordinal is
// woven into the number (counter * SHARD_SLOTS + ordinal) so IDs stay unique
// across shards and a person keeps the same ID when moving between towns.

export type EntityId = string;

export const ID_PREFIXES = [
  'per', // person
  'org', // organization
  'acc', // ledger account
  'par', // parcel
  'bld', // building
  'bnd', // agent binding
  'law',
  'bill',
  'job',
  'ctr', // contract
  'ord', // market order
  'hld', // hold (reservation in the ledger)
  'tsk', // task
  'plan', // standing plan
  'gov', // town (municipality)
  'nat', // nation
] as const;
export type IdPrefix = (typeof ID_PREFIXES)[number];

const ID_RE = /^([a-z]{3,4})_([1-9][0-9]{0,14})$/;
/** Entity numbers have at most 15 digits (the external contract). */
const MAX_ENTITY_NUMBER = 999_999_999_999_999;

export function isEntityId(s: unknown, prefix?: IdPrefix): s is EntityId {
  if (typeof s !== 'string') return false;
  const m = ID_RE.exec(s);
  if (!m) return false;
  if (!(ID_PREFIXES as readonly string[]).includes(m[1] as string)) return false;
  const n = Number(m[2]);
  // Every valid number carries a shard ordinal (1..SHARD_SLOTS-1) and a counter >= 1.
  if (n % SHARD_SLOTS === 0 || n < SHARD_SLOTS) return false;
  return prefix === undefined || m[1] === prefix;
}

/** Counter state is part of the shard state so that replay yields the same IDs. */
export type IdCounters = Partial<Record<IdPrefix, number>>;

/** Number of shard slots woven into every entity number (ordinals 1..SHARD_SLOTS-1). */
export const SHARD_SLOTS = 10000;
// Shard ordinals are never reused within a world (a retired town keeps its number).

const SHARD_RE = /^shd_([1-9][0-9]{0,3})$/;

export function isShardId(s: unknown): s is string {
  return typeof s === 'string' && SHARD_RE.test(s);
}

export function shardOrdinal(shardId: string): number {
  const m = SHARD_RE.exec(shardId);
  if (!m) throw new Error(`bad shard id: ${shardId}`);
  return Number(m[1]);
}

/**
 * The ID that would be allocated next, without changing the counters. `offset` looks further
 * ahead (0 = the next one, 1 = the one after it), for events that create several entities.
 */
export function peekId(counters: Readonly<IdCounters>, prefix: IdPrefix, shardId: string, offset = 0): EntityId {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError(`bad id offset: ${offset}`);
  const n = ((counters[prefix] ?? 0) + 1 + offset) * SHARD_SLOTS + shardOrdinal(shardId);
  if (!Number.isSafeInteger(n) || n > MAX_ENTITY_NUMBER) throw new Error(`id counter overflow: ${prefix}`);
  return `${prefix}_${n}`;
}

/**
 * Advance the counter past `id`, a new ID written in an event (ADR-0014 §3 `alloc`).
 * Throws, leaving the counters as they were, unless it is exactly the next ID of this shard.
 */
export function advanceId(counters: IdCounters, id: EntityId, shardId: string): void {
  if (!isEntityId(id)) throw new Error(`bad entity id: ${id}`);
  const prefix = id.slice(0, id.indexOf('_')) as IdPrefix;
  const expected = peekId(counters, prefix, shardId);
  if (id !== expected) throw new Error(`id out of sequence: got ${id}, expected ${expected}`);
  counters[prefix] = (counters[prefix] ?? 0) + 1;
}

export function allocateId(counters: IdCounters, prefix: IdPrefix, shardId: string): EntityId {
  const id = peekId(counters, prefix, shardId);
  counters[prefix] = (counters[prefix] ?? 0) + 1;
  return id;
}

/** The shard that allocated an entity (its birthplace, not where it lives now). */
export function originShard(id: EntityId): string {
  if (!isEntityId(id)) throw new Error(`bad entity id: ${id}`);
  const m = ID_RE.exec(id) as RegExpExecArray;
  return `shd_${Number(m[2]) % SHARD_SLOTS}`;
}

/** Deterministic string comparison by UTF-16 code units (never localeCompare). */
export function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Compare entity IDs by prefix, then numeric part (per_2 < per_10). */
export function compareId(a: EntityId, b: EntityId): number {
  const ma = ID_RE.exec(a);
  const mb = ID_RE.exec(b);
  if (!ma || !mb) return compareStr(a, b);
  const p = compareStr(ma[1] as string, mb[1] as string);
  if (p !== 0) return p;
  const na = Number(ma[2]);
  const nb = Number(mb[2]);
  return na - nb;
}
