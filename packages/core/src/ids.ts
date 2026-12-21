// Entity IDs are allocated by the engine from per-prefix counters (ADR-0003).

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
  'tsk', // task
  'plan', // standing plan
] as const;
export type IdPrefix = (typeof ID_PREFIXES)[number];

const ID_RE = /^([a-z]{3,4})_([1-9][0-9]{0,14})$/;

export function isEntityId(s: unknown, prefix?: IdPrefix): s is EntityId {
  if (typeof s !== 'string') return false;
  const m = ID_RE.exec(s);
  if (!m) return false;
  if (!(ID_PREFIXES as readonly string[]).includes(m[1] as string)) return false;
  return prefix === undefined || m[1] === prefix;
}

/** Counter state is part of the world state so that replay yields the same IDs. */
export type IdCounters = Partial<Record<IdPrefix, number>>;

export function allocateId(counters: IdCounters, prefix: IdPrefix): EntityId {
  const next = (counters[prefix] ?? 0) + 1;
  if (!Number.isSafeInteger(next)) throw new Error(`id counter overflow: ${prefix}`);
  counters[prefix] = next;
  return `${prefix}_${next}`;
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
