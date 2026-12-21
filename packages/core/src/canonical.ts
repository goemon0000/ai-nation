// Canonical JSON and state hash (core-contracts §6, ADR-0007).
// - object keys sorted by UTF-16 code units
// - bigint -> decimal string
// - non-integer numbers, NaN, Infinity, undefined, functions, symbols are rejected
//   (state must not contain floats; missing values must be absent, not undefined)

import { createHash } from 'node:crypto';

export class CanonicalError extends Error {}

export function canonicalJson(value: unknown): string {
  return enc(value, '$');
}

function enc(v: unknown, path: string): string {
  switch (typeof v) {
    case 'string':
      return JSON.stringify(v);
    case 'boolean':
      return v ? 'true' : 'false';
    case 'bigint':
      return JSON.stringify(v.toString(10));
    case 'number':
      if (!Number.isSafeInteger(v)) throw new CanonicalError(`non-integer or unsafe number at ${path}: ${v}`);
      return Object.is(v, -0) ? '0' : String(v);
    case 'object': {
      if (v === null) return 'null';
      if (Array.isArray(v)) return '[' + v.map((x, i) => enc(x, `${path}[${i}]`)).join(',') + ']';
      if (v instanceof Map || v instanceof Set) {
        throw new CanonicalError(`Map/Set at ${path}: convert to sorted array/object first`);
      }
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) {
        throw new CanonicalError(`non-plain object at ${path}`);
      }
      const keys = Object.keys(v).sort();
      const parts: string[] = [];
      for (const k of keys) {
        const x = (v as Record<string, unknown>)[k];
        if (x === undefined) throw new CanonicalError(`undefined at ${path}.${k}: omit the key instead`);
        parts.push(JSON.stringify(k) + ':' + enc(x, `${path}.${k}`));
      }
      return '{' + parts.join(',') + '}';
    }
    default:
      throw new CanonicalError(`unsupported ${typeof v} at ${path}`);
  }
}

export function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

export function stateHash(state: unknown): string {
  return sha256Hex(canonicalJson(state));
}
