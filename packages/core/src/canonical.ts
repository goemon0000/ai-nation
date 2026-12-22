// Canonical JSON, state hash and state codec (core-contracts §6, ADR-0007, ADR-0014 §2).
// - object keys sorted by UTF-16 code units
// - bigint -> decimal string (canonicalJson) or {"$b":"<decimal>"} (encodeState)
// - non-integer numbers, NaN, Infinity, undefined, functions, symbols are rejected
//   (state must not contain floats; missing values must be absent, not undefined)

import { createHash } from 'node:crypto';

export class CanonicalError extends Error {}

/** The only key of an encoded bigint. State objects must not use it. */
const BIGINT_TAG = '$b';
const BIGINT_RE = /^(?:0|-?[1-9][0-9]*)$/;

/**
 * Untagged form for data that never mixes bigint with text (wire JSON): 123n and "123" look
 * the same here. State uses encodeState / stateHash, which keep them apart.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, false);
}

/** State form: like canonicalJson, but bigint is tagged so that decodeState can restore it. */
export function encodeState(value: unknown): string {
  return encode(value, true);
}

/**
 * Inverse of encodeState. Accepts only the exact text encodeState would write:
 * the decoded value is encoded again and compared, so extra whitespace, other key
 * orders, duplicate keys, "-0", "1.0", "1e3" and odd escapes are all rejected.
 */
export function decodeState(text: string): unknown {
  if (typeof text !== 'string') throw new CanonicalError('state text must be a string');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new CanonicalError(`state text is not JSON: ${(e as Error).message}`);
  }
  const value = restoreBigints(raw);
  if (encodeState(value) !== text) throw new CanonicalError('state text is not in canonical form');
  return value;
}

/** Replaces tagged bigints in place. `v` comes straight from JSON.parse. */
function restoreBigints(v: unknown): unknown {
  if (typeof v !== 'object' || v === null) return v;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const x: unknown = v[i];
      if (typeof x === 'object' && x !== null) v[i] = restoreBigints(x);
    }
    return v;
  }
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (Object.hasOwn(obj, BIGINT_TAG)) {
    const digits = obj[BIGINT_TAG];
    if (keys.length !== 1 || typeof digits !== 'string' || !BIGINT_RE.test(digits)) {
      throw new CanonicalError(`malformed ${BIGINT_TAG} value`);
    }
    return BigInt(digits);
  }
  for (const k of keys) {
    const x = obj[k];
    if (typeof x !== 'object' || x === null) continue;
    const y = restoreBigints(x);
    // JSON.parse makes "__proto__" an own property, so this assignment replaces that
    // property and never reaches the prototype setter.
    if (y !== x) obj[k] = y;
  }
  return obj;
}

function encode(value: unknown, tagBigint: boolean): string {
  try {
    return new Encoder(tagBigint, null).run(value);
  } catch (e) {
    if (!(e instanceof CanonicalError)) throw e;
    // Tracking the path costs about as much as encoding, so it is done only on this second,
    // failing run, which throws the same error with the path filled in.
    return new Encoder(tagBigint, []).run(value);
  }
}

/** Strings that JSON.stringify would only wrap in quotes. */
const PLAIN_RE = /^[ !#-[\]-~]*$/;

function quote(s: string): string {
  return PLAIN_RE.test(s) ? `"${s}"` : JSON.stringify(s);
}

/** Objects up to this size are records: their few field names repeat all over the state. */
const RECORD_KEYS = 16;

class Encoder {
  private readonly tagBigint: boolean;
  /** Keys and indexes down to the current value, or null when not tracked. */
  private readonly path: (string | number)[] | null;
  private readonly fieldNames = new Map<string, string>();
  private out = '';

  constructor(tagBigint: boolean, path: (string | number)[] | null) {
    this.tagBigint = tagBigint;
    this.path = path;
  }

  run(value: unknown): string {
    this.write(value);
    return this.out;
  }

  private write(v: unknown): void {
    switch (typeof v) {
      case 'string':
        this.out += quote(v);
        return;
      case 'boolean':
        this.out += v ? 'true' : 'false';
        return;
      case 'bigint':
        this.out += this.tagBigint ? `{"${BIGINT_TAG}":"${v}"}` : `"${v}"`;
        return;
      case 'number':
        if (!Number.isSafeInteger(v)) this.fail('non-integer or unsafe number', `: ${v}`);
        this.out += String(v); // -0 becomes "0"
        return;
      case 'object':
        if (v === null) this.out += 'null';
        else if (Array.isArray(v)) this.writeArray(v);
        else this.writeObject(v);
        return;
      default:
        this.fail(`unsupported ${typeof v}`);
    }
  }

  private writeArray(v: readonly unknown[]): void {
    this.out += '[';
    for (let i = 0; i < v.length; i++) {
      if (i > 0) this.out += ',';
      if (this.path !== null) this.path.push(i);
      this.write(v[i]);
      if (this.path !== null) this.path.pop();
    }
    this.out += ']';
  }

  private writeObject(v: object): void {
    const proto: unknown = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) {
      if (v instanceof Map || v instanceof Set) this.fail('Map/Set', ': convert to sorted array/object first');
      this.fail('non-plain object');
    }
    const keys = Object.keys(v);
    const isRecord = keys.length <= RECORD_KEYS;
    if (isRecord) insertionSort(keys);
    else keys.sort();
    this.out += '{';
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i] as string;
      const x = (v as Record<string, unknown>)[k];
      if (this.path !== null) this.path.push(k);
      if (x === undefined) this.fail('undefined', ': omit the key instead');
      if (this.tagBigint && k === BIGINT_TAG) this.fail('reserved key');
      if (i > 0) this.out += ',';
      this.out += isRecord ? this.fieldName(k) : quote(k) + ':';
      this.write(x);
      if (this.path !== null) this.path.pop();
    }
    this.out += '}';
  }

  private fieldName(k: string): string {
    let text = this.fieldNames.get(k);
    if (text === undefined) {
      text = quote(k) + ':';
      this.fieldNames.set(k, text);
    }
    return text;
  }

  private fail(what: string, detail = ''): never {
    let at = '$';
    for (const p of this.path ?? []) at += typeof p === 'number' ? `[${p}]` : `.${p}`;
    throw new CanonicalError(`${what} at ${at}${detail}`);
  }
}

/** By UTF-16 code units, like the default Array.prototype.sort but faster for a few keys. */
function insertionSort(keys: string[]): void {
  for (let i = 1; i < keys.length; i++) {
    const k = keys[i] as string;
    let j = i - 1;
    while (j >= 0 && (keys[j] as string) > k) {
      keys[j + 1] = keys[j] as string;
      j--;
    }
    keys[j + 1] = k;
  }
}

export function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Hash of the encodeState text, so 123n and "123" give different hashes (ADR-0014 §2). */
export function stateHash(state: unknown): string {
  return sha256Hex(encodeState(state));
}
