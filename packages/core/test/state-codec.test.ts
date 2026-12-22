import { describe, expect, it } from 'vitest';
import {
  CanonicalError,
  advanceId,
  allocateId,
  canonicalJson,
  decodeState,
  encodeState,
  isEntityId,
  peekId,
  stateHash,
  type IdCounters,
} from '../src/index.ts';

const withProtoKey = (value: unknown) => {
  const o = {};
  Object.defineProperty(o, '__proto__', { value, enumerable: true, configurable: true, writable: true });
  return o;
};

describe('encodeState / decodeState', () => {
  it('round-trips plain data and keeps bigint apart from text', () => {
    const state = {
      z: null,
      a: [0n, -5n, 123456789012345678901234567890n, '123', 7, -7, true],
      人: { 'key "q"\n': '改行\n\u2028😀', '10': 1, '9': 2 },
      empty: [{}, [], ''],
    };
    const text = encodeState(state);
    expect(decodeState(text)).toEqual(state);
    expect(encodeState(decodeState(text))).toBe(text);
    expect(encodeState({ b: 123n, a: '123' })).toBe('{"a":"123","b":{"$b":"123"}}');
  });
  it('sorts many keys and few keys the same way (UTF-16 code units)', () => {
    for (const n of [2, 16, 17, 60]) {
      const keys = Array.from({ length: n }, (_, i) => `${i % 3 === 0 ? 'Z' : i % 3 === 1 ? 'é' : '\uffee😀'}${i * 7}`);
      const o = Object.fromEntries(keys.map((k) => [k, 1]));
      expect(encodeState(o)).toBe(`{${[...keys].sort().map((k) => `${JSON.stringify(k)}:1`).join(',')}}`);
    }
  });
  it('writes -0 as 0 and escapes like JSON.stringify', () => {
    expect(encodeState([-0])).toBe('[0]');
    for (const s of ['', 'a"b', 'a\\b', '\u0000\u001f\u007f', '\ud800', '町']) {
      expect(encodeState(s)).toBe(JSON.stringify(s));
      expect(decodeState(encodeState(s))).toBe(s);
    }
  });
  it('refuses what cannot be restored, naming the place', () => {
    const sparse: unknown[] = [1];
    sparse[2] = 3;
    const cases: [unknown, string][] = [
      [{ a: [1, 0.5] }, '$.a[1]'],
      [{ a: { b: undefined } }, '$.a.b'],
      [{ a: new Map() }, '$.a'],
      [{ a: new Date(0) }, '$.a'],
      [{ a: () => 1 }, '$.a'],
      [{ x: { $b: '1' } }, '$.x.$b'],
      [[1, Number.MAX_SAFE_INTEGER + 1], '$[1]'],
      [sparse, '$[1]'],
    ];
    for (const [value, at] of cases) {
      let message = '';
      try {
        encodeState(value);
      } catch (e) {
        expect(e).toBeInstanceOf(CanonicalError);
        message = (e as Error).message;
      }
      expect(message).toContain(`at ${at}`);
    }
    // The untagged form has no reserved key.
    expect(canonicalJson({ $b: '1' })).toBe('{"$b":"1"}');
  });
  it('decodes only the canonical text', () => {
    const bad = [
      '',
      '{',
      ' 1',
      '1\n',
      '{"a": 1}',
      '{"b":1,"a":2}',
      '{"a":1,"a":1}',
      '-0',
      '1.0',
      '1e3',
      '0.5',
      '9007199254740993',
      '"\\u0061"',
      '"\\/"',
      '{"$b":123}',
      '{"$b":"-0"}',
      '{"$b":"007"}',
      '{"$b":"+1"}',
      '{"$b":" 1"}',
      '{"$b":"0x10"}',
      '{"$b":""}',
      '{"$b":"1n"}',
      '{"$b":"1","a":1}',
      '{"$b":{"$b":"1"}}',
    ];
    for (const text of bad) expect(() => decodeState(text), text).toThrow(CanonicalError);
  });
  it('keeps a "__proto__" key as data', () => {
    const o = withProtoKey({ polluted: 1n });
    const text = '{"__proto__":{"polluted":{"$b":"1"}}}';
    expect(encodeState(o)).toBe(text);
    expect(canonicalJson(o)).toBe('{"__proto__":{"polluted":"1"}}');
    const back = decodeState(text) as object;
    expect(Object.getPrototypeOf(back)).toBe(Object.prototype);
    expect(Object.keys(back)).toEqual(['__proto__']);
    expect('polluted' in back).toBe(false);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(encodeState(back)).toBe(text);
    // A bigint directly under the key must not be lost by assigning through the setter.
    expect(encodeState(decodeState('{"__proto__":{"$b":"5"}}'))).toBe('{"__proto__":{"$b":"5"}}');
  });
  it('stateHash tells 123n from "123"', () => {
    expect(stateHash({ a: 123n })).not.toBe(stateHash({ a: '123' }));
    expect(stateHash({ a: 123n })).toBe(stateHash({ a: 123n }));
  });
});

describe('peekId / advanceId', () => {
  it('peeks ahead without changing the counters and agrees with allocateId', () => {
    const counters: IdCounters = { per: 4 };
    const peeked = [0, 1, 2].map((i) => peekId(counters, 'per', 'shd_1', i));
    expect(peeked).toEqual(['per_50001', 'per_60001', 'per_70001']);
    expect(counters).toEqual({ per: 4 });
    expect([1, 2, 3].map(() => allocateId(counters, 'per', 'shd_1'))).toEqual(peeked);
    for (const offset of [-1, 0.5, NaN]) expect(() => peekId(counters, 'per', 'shd_1', offset)).toThrow();
    expect(() => peekId(counters, 'per', 'shd_1', Number.MAX_SAFE_INTEGER)).toThrow();
  });
  it('advances only by the next id of the shard', () => {
    const counters: IdCounters = {};
    advanceId(counters, 'hld_10002', 'shd_2');
    advanceId(counters, 'hld_20002', 'shd_2');
    expect(counters).toEqual({ hld: 2 });
    // repeated, skipped, another shard, never allocated by a shard, unknown prefix, not an id
    for (const id of ['hld_20002', 'hld_40002', 'hld_30001', 'hld_3', 'xyz_30002', 'hld_030002', '']) {
      expect(() => advanceId(counters, id as never, 'shd_2'), id).toThrow();
    }
    expect(counters).toEqual({ hld: 2 });
  });
  it('knows the hold prefix', () => {
    expect(isEntityId('hld_10001')).toBe(true);
  });
});
