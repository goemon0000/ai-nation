// Deterministic PRNG streams (ADR-0007).
// Each purpose gets its own stream derived from (worldSeed, gameDay, phase, purpose),
// so adding a new consumer never shifts the numbers another consumer sees.
// Algorithm: SHA-256 → 128-bit state → xoshiro128**. Versioned: changing it requires
// bumping PRNG_VERSION and the rules version.

import { createHash } from 'node:crypto';

export const PRNG_VERSION = 'xoshiro128ss-sha256@1';

export interface StreamKey {
  worldSeed: string;
  gameDay: number;
  phase: string;
  purpose: string;
}

function rotl(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

export class Prng {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;

  private constructor(s: [number, number, number, number]) {
    [this.s0, this.s1, this.s2, this.s3] = s;
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) this.s0 = 1;
  }

  static fromBytes(seed: Uint8Array): Prng {
    if (seed.length < 16) throw new Error('seed needs 16 bytes');
    const dv = new DataView(seed.buffer, seed.byteOffset, 16);
    return new Prng([dv.getUint32(0), dv.getUint32(4), dv.getUint32(8), dv.getUint32(12)]);
  }

  static stream(key: StreamKey): Prng {
    if (!Number.isSafeInteger(key.gameDay) || key.gameDay < 0) throw new Error('bad gameDay');
    for (const part of [key.worldSeed, key.phase, key.purpose]) {
      if (part.includes('\u0000')) throw new Error('NUL in stream key');
    }
    const h = createHash('sha256')
      .update([PRNG_VERSION, key.worldSeed, String(key.gameDay), key.phase, key.purpose].join('\u0000'))
      .digest();
    return Prng.fromBytes(h);
  }

  /** Next unsigned 32-bit integer. */
  nextU32(): number {
    const result = Math.imul(rotl(Math.imul(this.s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (this.s1 << 9) >>> 0;
    this.s2 = (this.s2 ^ this.s0) >>> 0;
    this.s3 = (this.s3 ^ this.s1) >>> 0;
    this.s1 = (this.s1 ^ this.s2) >>> 0;
    this.s0 = (this.s0 ^ this.s3) >>> 0;
    this.s2 = (this.s2 ^ t) >>> 0;
    this.s3 = rotl(this.s3, 11);
    return result;
  }

  /** Uniform integer in [0, n), unbiased (rejection sampling). n must be 1..2^32. */
  int(n: number): number {
    if (!Number.isSafeInteger(n) || n < 1 || n > 0x1_0000_0000) throw new Error(`bad range ${n}`);
    if (n === 1) return 0;
    const limit = 0x1_0000_0000 - (0x1_0000_0000 % n);
    for (;;) {
      const x = this.nextU32();
      if (x < limit) return x % n;
    }
  }

  /** Integer in [lo, hi] inclusive. */
  range(lo: number, hi: number): number {
    if (hi < lo) throw new Error('range: hi < lo');
    return lo + this.int(hi - lo + 1);
  }

  /** Fisher–Yates shuffle into a new array. */
  shuffle<T>(items: readonly T[]): T[] {
    const a = items.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      const tmp = a[i] as T;
      a[i] = a[j] as T;
      a[j] = tmp;
    }
    return a;
  }
}

/**
 * Tie-break key for contested resolution (ADR-0005): uses only server-decided values.
 * Never include action_id or free text from participants.
 */
export function tiebreakKey(worldSeed: string, windowId: string, purpose: string, actorId: string, slot: number): string {
  return createHash('sha256')
    .update([PRNG_VERSION, worldSeed, windowId, purpose, actorId, String(slot)].join('\u0000'))
    .digest('hex');
}
