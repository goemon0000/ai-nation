// Conversion between database rows and the public types. Archive files hold the same rows,
// so both are read through the same functions.

import { CanonicalError, canonicalJson, decodeState, encodeState, sha256Hex, type EventEnvelope } from '@ai-nation/core';
import { StoreError } from './errors.ts';
import type { InputKind, StoredInput, StoredTransaction } from './types.ts';

export interface InputRow {
  input_no: number;
  kind: InputKind;
  received_at: number;
  game_time: number;
  binding_id: string | null;
  person_id: string | null;
  action_id: string | null;
  advance_no: number | null;
  mail_id: string | null;
  body_hash: string;
  result: string | null;
  /** null once archived */
  body: string | null;
}

export interface TxRow {
  tx_no: number;
  input_no: number;
  input_done: number;
  kind: string;
  key: string;
  game_time: number;
  seq: number;
  progress: string;
}

/** `body` is the envelope without seq, type and the two ids that are the same in the whole file. */
export interface EventRow {
  seq: number;
  type: string;
  body: string;
}

export interface RawTransaction {
  tx: TxRow;
  events: EventRow[];
}

export interface StoreIds {
  readonly world_id: string;
  readonly shard_id: string;
}

export function invalid(what: string): never {
  throw new StoreError('invalid', what);
}

export function checkInt(value: unknown, minimum: number, what: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) invalid(`${what} must be an integer >= ${minimum}: ${String(value)}`);
}

const NAME_RE = /^[\x21-\x7e]{1,128}$/;

export function checkName(value: unknown, what: string): asserts value is string {
  if (typeof value !== 'string' || !NAME_RE.test(value)) invalid(`${what} must be 1 to 128 printable ASCII characters`);
}

/** Canonical text of JSON data. Refuses bigint, which would come back as a string. */
export function jsonText(value: unknown, what: string): string {
  let text: string;
  try {
    text = canonicalJson(value);
  } catch (e) {
    throw notStorable(e, what);
  }
  if (hasBigint(value)) invalid(`${what}: bigint in JSON data; write it as a decimal string`);
  return text;
}

/** Text of a value owned by the engine (bigint allowed). */
export function stateText(value: unknown, what: string): string {
  try {
    return encodeState(value);
  } catch (e) {
    throw notStorable(e, what);
  }
}

function notStorable(e: unknown, what: string): unknown {
  return e instanceof CanonicalError ? new StoreError('invalid', `${what}: ${e.message}`, e) : e;
}

function hasBigint(v: unknown): boolean {
  if (typeof v !== 'object' || v === null) return typeof v === 'bigint';
  for (const x of Array.isArray(v) ? v : Object.values(v)) if (hasBigint(x)) return true;
  return false;
}

export function toEventRow(e: EventEnvelope): EventRow {
  const { seq, type, world_id: _w, shard_id: _s, ...body } = e;
  return { seq, type, body: jsonText(body, `event ${seq}`) };
}

export function toEvent(ids: StoreIds, r: EventRow): EventEnvelope {
  const body = parse(r.body, `event ${r.seq}`) as Omit<EventEnvelope, 'seq' | 'type' | keyof StoreIds>;
  return { seq: r.seq, world_id: ids.world_id, shard_id: ids.shard_id, type: r.type, ...body };
}

export function toTransaction(ids: StoreIds, { tx, events }: RawTransaction): StoredTransaction {
  return {
    tx_no: tx.tx_no,
    input_no: tx.input_no,
    input_done: tx.input_done === 1,
    kind: tx.kind,
    key: decode(tx.key, `key of transaction ${tx.tx_no}`),
    game_time: tx.game_time,
    seq: tx.seq,
    events: events.map((e) => toEvent(ids, e)),
    progress: decode(tx.progress, `progress of transaction ${tx.tx_no}`),
  };
}

export function toInput(r: InputRow): StoredInput {
  const what = `input ${r.input_no}`;
  if (r.body === null) throw new StoreError('archived', `${what} was moved to an archive`);
  if (sha256Hex(r.body) !== r.body_hash) throw new StoreError('corrupt', `${what} does not match its hash`);
  const base = { input_no: r.input_no, game_time: r.game_time, received_at: r.received_at };
  const body = parse(r.body, what);
  // The CHECK constraints of the table guarantee the columns that go with each kind.
  switch (r.kind) {
    case 'command':
      return { ...base, kind: r.kind, binding_id: r.binding_id, person_id: r.person_id, envelope: body } as StoredInput;
    case 'advance':
      return { ...base, kind: r.kind, advance_no: r.advance_no, body } as StoredInput;
    case 'mail':
      return { ...base, kind: r.kind, mail_id: r.mail_id, body } as StoredInput;
    default:
      return { ...base, kind: r.kind, body };
  }
}

/** Throws unless `raw` directly follows transaction `prev_tx`, which ended at event `prev_seq`. */
export function checkFollows(raw: RawTransaction, prev_tx: number, prev_seq: number): void {
  const { tx, events } = raw;
  if (tx.tx_no !== prev_tx + 1) throw new StoreError('corrupt', `transaction ${prev_tx + 1} is missing`);
  if (events.length !== tx.seq - prev_seq || events.some((e, i) => e.seq !== prev_seq + 1 + i)) {
    throw new StoreError('corrupt', `events of transaction ${tx.tx_no} are incomplete`);
  }
}

export function parse(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new StoreError('corrupt', `${what} is not readable`, e);
  }
}

function decode(text: string, what: string): unknown {
  try {
    return decodeState(text);
  } catch (e) {
    throw new StoreError('corrupt', `${what} is not readable`, e);
  }
}
