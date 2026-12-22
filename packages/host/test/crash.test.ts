// どこで落ちても、落ちなかった時と同じ記録と同じ状態になる（ADR-0014 §4）。
import '../../engine/test/no-substitute.ts';
import type { GenesisBody } from '@ai-nation/engine';
import { ShardStore } from '@ai-nation/store';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { townBody } from '../../engine/test/harness.ts';
import { body, cleanUp, fill, hashOf, logOf, Notes, shardAt, tempDir } from './harness.ts';

afterEach(() => {
  vi.restoreAllMocks();
  cleanUp();
});

describe('a crash at any place', () => {
  /** 一度も落ちなかった時。 */
  const lived = (founding: GenesisBody) => {
    const notes = new Notes();
    const s = shardAt(tempDir(), true, notes);
    fill(s, founding);
    expect([s.work(), notes.list]).toEqual([false, []]);
    const end = { hash: hashOf(s), log: logOf(s) };
    cleanUp();
    return end;
  };
  let expected: ReturnType<typeof lived>;
  beforeAll(() => {
    expected = lived(body());
  });

  it.each([1, 2, 5])('ends the same with a crash after every %i transactions', (k) => {
    const dir = tempDir();
    let s = shardAt(dir, true);
    fill(s);
    let crashes = 0;
    while (s.work(k)) {
      s.close();
      s = shardAt(dir);
      crashes++;
    }
    expect(crashes).toBeGreaterThan(25 / k);
    expect(hashOf(s)).toBe(expected.hash);
    expect(logOf(s)).toEqual(expected.log);
  });

  it('ends the same for a whole town', () => {
    const town = lived(townBody());
    const dir = tempDir();
    let s = shardAt(dir, true);
    fill(s, townBody());
    while (s.work(40)) {
      s.close();
      s = shardAt(dir);
    }
    expect(hashOf(s)).toBe(town.hash);
    expect(logOf(s)).toEqual(town.log);
  });

  it('works on after a write that failed, at every place', () => {
    const real = ShardStore.prototype.commit;
    let places = 0;
    for (let place = 1; ; place += 7) {
      let n = 0;
      const spy = vi.spyOn(ShardStore.prototype, 'commit').mockImplementation(function (this: ShardStore, tx) {
        if (++n === place) throw new Error('disk full');
        return real.call(this, tx);
      });
      const notes = new Notes();
      const s = shardAt(tempDir(), true, notes);
      fill(s);
      while (s.work());
      spy.mockRestore();
      expect(s.stopped).toBeNull();
      expect(hashOf(s)).toBe(expected.hash);
      s.close();
      if (n < place) break;
      expect(notes.kinds).toContain('recovered');
      places++;
    }
    expect(places).toBeGreaterThan(3);
  });
});
