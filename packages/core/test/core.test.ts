import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import {
  applyBp,
  allocateId,
  originShard,
  isShardId,
  canonicalJson,
  CommandEnvelope,
  compareId,
  EventEnvelope,
  formatMoney,
  isEntityId,
  parseMoney,
  Prng,
  splitProportional,
  stateHash,
  tiebreakKey,
  type IdCounters,
} from '../src/index.ts';

describe('money', () => {
  it('round-trips beyond 2^53', () => {
    const m = parseMoney('9007199254740993');
    expect(formatMoney(m + 1n)).toBe('9007199254740994');
  });
  it('rejects malformed literals', () => {
    for (const bad of ['1.5', '', ' 1', '1e3', '-0', '0x10', '1'.repeat(31)]) {
      expect(() => parseMoney(bad), bad).toThrow();
    }
  });
  it('applies bp with floor and reports the dropped fraction', () => {
    expect(applyBp(1999n, 1000)).toEqual({ part: 199n, dropped: 9000n });
    expect(applyBp(0n, 2500)).toEqual({ part: 0n, dropped: 0n });
  });
  it('splits proportionally without losing units', () => {
    const parts = splitProportional(10n, [1n, 1n, 1n]);
    expect(parts.reduce((a, b) => a + b, 0n)).toBe(10n);
    expect(parts).toEqual([4n, 3n, 3n]);
    expect(splitProportional(7n, [0n, 0n])).toEqual([0n, 0n]);
  });
});

describe('ids', () => {
  it('allocates per-prefix sequential ids with the shard woven in', () => {
    const c: IdCounters = {};
    expect(allocateId(c, 'per', 'shd_1')).toBe('per_10001');
    expect(allocateId(c, 'per', 'shd_1')).toBe('per_20001');
    expect(allocateId(c, 'org', 'shd_1')).toBe('org_10001');
    expect(c).toEqual({ per: 2, org: 1 });
  });
  it('never collides across shards and remembers the origin shard', () => {
    const a: IdCounters = {};
    const b: IdCounters = {};
    const ids = new Set<string>();
    for (let i = 0; i < 50; i++) {
      ids.add(allocateId(a, 'per', 'shd_1'));
      ids.add(allocateId(b, 'per', 'shd_9999'));
    }
    expect(ids.size).toBe(100);
    expect(originShard('per_20001')).toBe('shd_1');
    expect(originShard('per_19999')).toBe('shd_9999');
    expect(() => allocateId(a, 'per', 'shd_0')).toThrow();
    expect(() => allocateId(a, 'per', 'shd_10000')).toThrow();
    expect(isShardId('shd_12')).toBe(true);
    expect(isShardId('shd_012')).toBe(false);
    // ids without a shard ordinal or counter are invalid everywhere
    expect(isEntityId('per_10000')).toBe(false);
    expect(isEntityId('per_9999')).toBe(false);
    expect(() => originShard('per_10000')).toThrow();
    // the 15-digit limit is enforced at allocation, not only by safe-integer range
    const big: IdCounters = { per: 99_999_999_999 };
    expect(() => allocateId(big, 'per', 'shd_1')).toThrow();
    const edge: IdCounters = { per: 99_999_999_998 };
    const last = allocateId(edge, 'per', 'shd_9999');
    expect(isEntityId(last)).toBe(true);
  });
  it('validates and orders ids numerically', () => {
    expect(isEntityId('per_10012', 'per')).toBe(true);
    expect(isEntityId('per_012')).toBe(false);
    expect(isEntityId('xyz_10001')).toBe(false);
    expect(['per_100001', 'per_20001', 'org_50001'].sort(compareId)).toEqual(['org_50001', 'per_20001', 'per_100001']);
  });
});

describe('prng', () => {
  it('matches xoshiro128** reference output for state {1,2,3,4}', () => {
    const seed = new Uint8Array(16);
    const dv = new DataView(seed.buffer);
    [1, 2, 3, 4].forEach((v, i) => dv.setUint32(i * 4, v));
    const r = Prng.fromBytes(seed);
    expect([r.nextU32(), r.nextU32(), r.nextU32()]).toEqual([11520, 0, 5927040]);
  });
  it('derives independent, stable streams per purpose', () => {
    const k = { worldSeed: 'w1', gameDay: 3, phase: 'market', purpose: 'weather' };
    const a = Prng.stream(k);
    const b = Prng.stream(k);
    const c = Prng.stream({ ...k, purpose: 'election' });
    const sa = Array.from({ length: 5 }, () => a.nextU32());
    expect(Array.from({ length: 5 }, () => b.nextU32())).toEqual(sa);
    expect(Array.from({ length: 5 }, () => c.nextU32())).not.toEqual(sa);
  });
  it('int() stays in range and shuffle is a permutation', () => {
    const r = Prng.stream({ worldSeed: 's', gameDay: 0, phase: 'p', purpose: 'q' });
    for (let i = 0; i < 1000; i++) {
      const x = r.int(7);
      expect(x >= 0 && x < 7).toBe(true);
    }
    expect(r.shuffle([1, 2, 3, 4, 5]).sort()).toEqual([1, 2, 3, 4, 5]);
  });
  it('tiebreak key ignores nothing but server-decided values', () => {
    const k1 = tiebreakKey('w', 'win_1_market', 'market_tiebreak', 'per_1', 0);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(tiebreakKey('w', 'win_1_market', 'market_tiebreak', 'per_1', 0)).toBe(k1);
    expect(tiebreakKey('w', 'win_1_market', 'market_tiebreak', 'per_2', 0)).not.toBe(k1);
  });
});

describe('canonical json', () => {
  it('sorts keys, encodes bigint as string', () => {
    expect(canonicalJson({ b: 1, a: [2n, 'x'], c: { z: null, y: true } })).toBe(
      '{"a":["2","x"],"b":1,"c":{"y":true,"z":null}}',
    );
  });
  it('rejects floats, undefined, Map', () => {
    expect(() => canonicalJson({ a: 0.5 })).toThrow();
    expect(() => canonicalJson({ a: undefined })).toThrow();
    expect(() => canonicalJson({ a: new Map() })).toThrow();
    expect(() => canonicalJson(NaN)).toThrow();
  });
  it('hash is independent of key insertion order', () => {
    expect(stateHash({ x: 1, y: 2 })).toBe(stateHash({ y: 2, x: 1 }));
    expect(stateHash({ x: 1 })).not.toBe(stateHash({ x: 2 }));
  });
});

describe('envelopes', () => {
  it('accepts a valid command and rejects unknown fields', () => {
    const cmd = {
      schema_version: '1',
      action_id: 'c0a8-0142',
      type: 'market.place_order',
      payload: { side: 'buy', item: 'wheat', qty: 20, limit: '1500' },
    };
    expect(Value.Check(CommandEnvelope, cmd)).toBe(true);
    expect(Value.Check(CommandEnvelope, { ...cmd, actor: 'per_1' })).toBe(false);
    expect(Value.Check(CommandEnvelope, { ...cmd, action_id: 'has space' })).toBe(false);
    expect(Value.Check(CommandEnvelope, { ...cmd, observed: { shard_id: 'shd_1', seq: 1280 } })).toBe(true);
    expect(Value.Check(CommandEnvelope, { ...cmd, observed: { seq: 1280 } })).toBe(false);
    expect(Value.Check(CommandEnvelope, { ...cmd, observed_seq: 1280 })).toBe(false);
  });
  it('validates event envelope visibility forms', () => {
    const ev = {
      seq: 1,
      world_id: 'w_dev_01',
      shard_id: 'shd_1',
      game_time: 0,
      type: 'world.created@1',
      rules_version: 'first-town@0.1.0',
      cause: { kind: 'genesis' },
      actor: null,
      visibility: 'public',
      data: {},
    };
    expect(Value.Check(EventEnvelope, ev)).toBe(true);
    const { shard_id: _omit, ...noShard } = ev;
    expect(Value.Check(EventEnvelope, noShard)).toBe(false);
    expect(Value.Check(EventEnvelope, { ...ev, shard_id: 'shd_0' })).toBe(false);
    for (const v of ['self:per_3', 'parties:per_1,per_2', 'gov:org_1', 'admin']) {
      expect(Value.Check(EventEnvelope, { ...ev, visibility: v }), v).toBe(true);
    }
    for (const v of ['private', 'self:org_1', 'parties:per_1']) {
      expect(Value.Check(EventEnvelope, { ...ev, visibility: v }), v).toBe(false);
    }
  });
});
