import '../../engine/test/no-substitute.ts';
import { ShardStore, StoreError } from '@ai-nation/store';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bnd, DAY, per } from '../../engine/test/harness.ts';
import { HostError, submit } from '../src/index.ts';
import { advance, body, cleanUp, fault, fill, hashOf, logOf, Notes, shardAt, T0, tempDir, text, who } from './harness.ts';

afterEach(() => {
  vi.restoreAllMocks();
  cleanUp();
});

describe('a failure that stays', () => {
  const broken = (notes = new Notes()) => {
    const s = shardAt(tempDir(), true, notes);
    s.append({ kind: 'genesis', body: body() }, T0);
    advance(s, 5);
    submit(s, who(1), text('test.boom', {}, 'boom'), T0);
    fault.boom = Number.POSITIVE_INFINITY;
    while (s.work());
    return s;
  };

  it('stops the shard after one more try', () => {
    const notes = new Notes();
    const s = broken(notes);
    expect(notes.kinds).toEqual(['recovered', 'stopped']);
    expect(s.stopped).toMatchObject({ code: 'stopped', message: 'shd_1 has stopped: boom' });
    expect(s.now).toBe(5);
    expect(s.work()).toBe(false);
    expect(() => submit(s, who(1), text('person.eat'), T0)).toThrow(HostError);
    expect(() => s.snapshot()).toThrow(HostError);
    expect(() => s.feed(per(1), 0)).toThrow(HostError);
    // 観客は止まった町の記録も読める
    expect(s.feed(null, 0).events.length).toBeGreaterThan(0);
    // 原因が消えていても、運営が動かすまでは何もしない
    fault.boom = 0;
    expect(s.work()).toBe(false);
    expect(s.commandStatus(bnd(1), 'boom')?.status).toBe('waiting');
    expect(notes.kinds).toEqual(['recovered', 'stopped']);
  });

  it('goes on after a restart by the operator', () => {
    const s = broken();
    fault.boom = 0;
    s.restart();
    expect(s.stopped).toBeNull();
    s.work();
    expect(s.commandStatus(bnd(1), 'boom')).toMatchObject({ status: 'done', result: { status: 'committed' } });
  });

  it('has a new try at the same place after a restart', () => {
    const s = broken();
    fault.boom = 1;
    s.restart();
    while (s.work());
    expect(s.stopped).toBeNull();
    expect(s.commandStatus(bnd(1), 'boom')?.status).toBe('done');
  });

  it('is no failure when the store only refuses an input', () => {
    const notes = new Notes();
    const s = shardAt(tempDir(), true, notes);
    s.append({ kind: 'genesis', body: body() }, T0);
    advance(s, 5);
    expect(() => advance(s, 4)).toThrow('the queue is at 5');
    expect(notes.kinds).toEqual([]);
  });

  it('may fail once at each of two places', () => {
    const s = shardAt(tempDir(), true);
    s.append({ kind: 'genesis', body: body() }, T0);
    s.work();
    for (const id of ['b1', 'b2']) {
      submit(s, who(1), text('test.boom', {}, id), T0);
      fault.boom = 1;
      while (s.work());
      expect(s.stopped).toBeNull();
      expect(s.commandStatus(bnd(1), id)?.status).toBe('done');
    }
  });

  it('stops when the file cannot be opened again, and restarts when it can', () => {
    const s = shardAt(tempDir(), true);
    s.append({ kind: 'genesis', body: body() }, T0);
    fault.boom = 1;
    submit(s, who(1), text('test.boom', {}, 'b'), T0);
    const spy = vi.spyOn(ShardStore.prototype, 'latestSnapshot').mockImplementation(() => {
      throw new Error('disk gone');
    });
    expect(s.work()).toBe(false);
    expect(s.stopped?.message).toBe('shd_1 has stopped: boom; and it cannot be restored: disk gone');
    expect(() => s.restart()).toThrow('disk gone');
    expect(s.stopped).not.toBeNull();
    spy.mockRestore();
    s.restart();
    expect(s.work()).toBe(false);
    expect(s.commandStatus(bnd(1), 'b')?.status).toBe('done');
  });

  it('opens the file again when it is not known whether an input was stored', () => {
    const notes = new Notes();
    const s = shardAt(tempDir(), true, notes);
    s.append({ kind: 'genesis', body: body() }, T0);
    s.work();
    const real = ShardStore.prototype.append;
    vi.spyOn(ShardStore.prototype, 'append').mockImplementationOnce(function (this: ShardStore, input, at) {
      real.call(this, input, at);
      throw new StoreError('failed', 'the disk did not answer');
    });
    const eat = text('person.eat', {}, 'eat');
    expect(() => submit(s, who(1), eat, T0)).toThrow('the disk did not answer');
    expect(notes.kinds).toEqual(['recovered']);
    // 送り直すと、同じ番号の受付が返る
    expect(submit(s, who(1), eat, T0 + 5)).toMatchObject({ receipt: { action_id: 'eat', input_no: 2 }, result: null });
    s.work();
    expect(s.commandStatus(bnd(1), 'eat')?.status).toBe('done');
  });
});

describe('a slice', () => {
  it.each([1, 3])('of %i transactions is exactly that', (n) => {
    const s = shardAt(tempDir(), true);
    fill(s);
    for (let i = 1; i <= 5; i++) {
      expect(s.work(n)).toBe(true);
      expect(s.state.progress.tx_no).toBe(i * n);
    }
  });
});

describe('snapshots', () => {
  it('are made at the founding and once a day; three are kept', () => {
    const s = shardAt(tempDir(), true);
    s.append({ kind: 'genesis', body: body() }, T0);
    s.work();
    const kept = () => (s as unknown as { store: ShardStore }).store.snapshots().length;
    expect(kept()).toBe(1);
    advance(s, 600);
    s.work();
    expect(kept()).toBe(1);
    for (let d = 1; d <= 4; d++) {
      advance(s, d * DAY);
      s.work();
      expect(kept()).toBe(Math.min(3, d + 1));
    }
  });

  it('may fail: the shard goes on and says so', () => {
    const notes = new Notes();
    const dir = tempDir();
    const s = shardAt(dir, true, notes);
    s.append({ kind: 'genesis', body: body() }, T0);
    const spy = vi.spyOn(ShardStore.prototype, 'saveSnapshot').mockImplementation(() => {
      throw new Error('disk full');
    });
    advance(s, 30);
    expect(s.work()).toBe(false);
    spy.mockRestore();
    expect(s.stopped).toBeNull();
    expect(notes.kinds).toEqual(['snapshot_failed']);
    // 控えが 1 つも無くても、記録だけから戻る
    const hash = hashOf(s);
    s.close();
    expect(hashOf(shardAt(dir))).toBe(hash);
  });

  it('are read again after they are written', () => {
    const notes = new Notes();
    const s = shardAt(tempDir(), true, notes);
    s.append({ kind: 'genesis', body: body() }, T0);
    const spy = vi.spyOn(ShardStore.prototype, 'verifySnapshot').mockReturnValue('other bytes');
    s.work();
    expect(spy).toHaveBeenCalled();
    expect(notes.list).toEqual([{ shard_id: 'shd_1', kind: 'snapshot_failed', message: 'other bytes' }]);
  });

  it('that are damaged are named at the start', () => {
    const dir = tempDir();
    const s = shardAt(dir, true);
    fill(s);
    s.work();
    s.close();
    const real = ShardStore.prototype.latestSnapshot;
    vi.spyOn(ShardStore.prototype, 'latestSnapshot').mockImplementation(function (this: ShardStore) {
      return { snapshot: real.call(this).snapshot as never, skipped: [{ tx_no: 7, reason: 'bad hash' }] };
    });
    const notes = new Notes();
    shardAt(dir, false, notes);
    expect(notes.list).toEqual([{ shard_id: 'shd_1', kind: 'snapshot_skipped', message: 'snapshot of transaction 7: bad hash' }]);
  });

  it('that cannot be read do not keep the file', () => {
    const dir = tempDir();
    shardAt(dir, true).close();
    const spy = vi.spyOn(ShardStore.prototype, 'latestSnapshot').mockImplementation(() => {
      throw new Error('disk gone');
    });
    expect(() => shardAt(dir)).toThrow('disk gone');
    spy.mockRestore();
    expect(shardAt(dir).founded).toBe(false);
  });

  it('stop() gives the hash that the next start has', () => {
    const dir = tempDir();
    const s = shardAt(dir, true);
    fill(s);
    s.work();
    const hash = s.stop();
    expect(hash).toBe(hashOf(shardAt(dir)));
  });
});

describe('the feed', () => {
  const lived = () => {
    const s = shardAt(tempDir(), true);
    fill(s);
    s.work();
    return s;
  };

  it('shows everybody only what is theirs, with the gaps', () => {
    const s = lived();
    const all = logOf(s);
    const seen = (viewer: string | null) => s.feed(viewer, 0, 10_000).events;
    expect(seen(null)).toEqual(all.filter((e) => e.visibility === 'public'));
    const one = seen(per(1));
    expect(one.some((e) => e.visibility === `self:${per(1)}`)).toBe(true);
    expect(one.filter((e) => e.visibility.startsWith('self:') && e.visibility !== `self:${per(1)}`)).toEqual([]);
    expect(one.some((e) => e.visibility === 'admin')).toBe(false);
    expect(one.length).toBeGreaterThan(seen(null).length);
    expect(s.feed(null, 0, 10_000).after).toBe(all.at(-1)?.seq);
  });

  it('goes past what the viewer may not read', () => {
    const s = lived();
    submit(s, who(3), text('person.eat'), T0); // 食べる物が無い。断られた事は本人だけが見る
    s.work();
    const { visibility, seq } = logOf(s).at(-1) ?? {};
    expect(visibility).toBe(`self:${per(3)}`);
    expect(s.feed(null, (seq ?? 0) - 1)).toEqual({ events: [], after: seq });
  });

  it('gives the operator the whole log, from any place and in pieces', () => {
    const s = lived();
    const all = logOf(s);
    expect(all.length).toBeGreaterThan(20);
    expect(s.history(0)).toEqual(all);
    expect(s.history(7)).toEqual(all.slice(7));
    expect(s.history(7, 5)).toEqual(all.slice(7, 12));
    expect(s.history(all.length - 2, 5)).toEqual(all.slice(-2));
    expect(s.history(all.length)).toEqual([]);
    expect(s.history(all.length + 3, 1)).toEqual([]);
  });

  it('gives the same in pages', () => {
    const s = lived();
    const whole = s.feed(per(1), 0, 10_000).events;
    const pages = [];
    for (let after = 0; ; ) {
      const page = s.feed(per(1), after, 3);
      expect(page.events.length).toBeLessThanOrEqual(3);
      if (page.after === after) break;
      pages.push(...page.events);
      after = page.after;
    }
    expect(pages).toEqual(whole);
  });
});
