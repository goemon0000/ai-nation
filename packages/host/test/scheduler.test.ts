// 時計（time.md §2）。現実の時計は手で進める。
import '../../engine/test/no-substitute.ts';
import { ShardStore } from '@ai-nation/store';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { submit, type World } from '../src/index.ts';
import { body, cleanUp, create, fault, Hand, logOf, Notes, reopen, tempDir, text, who, worldOptions } from './harness.ts';

afterEach(() => {
  vi.restoreAllMocks();
  cleanUp();
});

const IDS = ['shd_1', 'shd_2'];
const STEP = 15_000;
const start = (ids = IDS) => {
  const hand = new Hand();
  const notes = new Notes();
  const o = worldOptions(tempDir(), hand, notes);
  const w = create(o, ids.map((id) => body(id)));
  w.drain();
  return { hand, notes, o, w };
};
const minutes = (w: World): number[] => [...w.shards.values()].map((s) => s.queueTime);
const events = (w: World, type: string) => logOf(w.shard('shd_1')).filter((e) => e.type === type);
const uptime = (w: World): number => w.shard('shd_1').state.progress.uptime_ms;
/** `n` 刻みぶん、間に合って動く。 */
const live = (w: World, hand: Hand, n: number): void => {
  for (let i = 0; i < n; i++) {
    hand.ms += STEP;
    w.scheduler.tick();
    w.drain();
  }
};

describe('the clock', () => {
  it('moves all shards one minute every 15 seconds', () => {
    const { hand, w } = start();
    expect(w.scheduler.interval).toBe(STEP);
    expect(w.scheduler.wait).toBe(0);
    expect(w.scheduler.tick()).toBe(true);
    expect(minutes(w)).toEqual([1, 1]);
    expect(w.scheduler.wait).toBe(STEP);
    hand.ms += STEP - 1;
    expect(w.scheduler.tick()).toBe(false);
    expect(w.scheduler.wait).toBe(1);
    hand.ms += 1;
    expect(w.scheduler.tick()).toBe(true);
    expect(minutes(w)).toEqual([2, 2]);
  });

  it('does not drift when a tick is a little late', () => {
    const { hand, w } = start();
    w.scheduler.tick();
    for (let i = 0; i < 10; i++) {
      hand.ms += w.scheduler.wait + 400;
      w.scheduler.tick();
      w.drain();
    }
    expect(minutes(w)).toEqual([11, 11]);
    expect(w.scheduler.wait).toBe(STEP - 400);
  });

  it('does not make up for lost time', () => {
    const { hand, w } = start();
    w.scheduler.tick();
    hand.ms += 3_600_000;
    w.scheduler.tick();
    expect(w.scheduler.tick()).toBe(false);
    expect(minutes(w)).toEqual([2, 2]);
    expect(w.scheduler.wait).toBe(STEP);
    w.drain();
    // 長い空きは障害。動いていた時間に入らない
    expect(uptime(w)).toBe(0);
    live(w, hand, 1);
    expect(uptime(w)).toBe(STEP);
  });

  it('starts over when the wall clock was set back', () => {
    const { hand, w } = start();
    w.scheduler.tick();
    hand.ms -= 86_400_000;
    expect(w.scheduler.tick()).toBe(true);
    expect(minutes(w)).toEqual([2, 2]);
    expect(w.scheduler.wait).toBe(STEP);
    w.drain();
    expect([...w.shards.values()].map((s) => s.stopped)).toEqual([null, null]);
  });

  it('is not made faster by restarts', () => {
    const { hand, w, o } = start();
    w.scheduler.tick();
    w.drain();
    let now = w;
    for (let i = 0; i < 5; i++) {
      hand.ms += 1000;
      now.close();
      now = reopen(o, IDS);
      expect(now.scheduler.tick()).toBe(false);
    }
    expect(minutes(now)).toEqual([1, 1]);
    expect(now.scheduler.wait).toBe(STEP - 5000);
  });
});

describe('a machine that is too slow', () => {
  it('slows the clock to a tenth, without an outage, and comes back', () => {
    const { hand, notes, w } = start(['shd_1']);
    const speeds: number[] = [];
    // 何も処理されないまま時計だけが進む
    for (let i = 0; i < 40; i++) {
      hand.ms += STEP;
      w.scheduler.tick();
      speeds.push(w.scheduler.speedBp);
    }
    expect(speeds.slice(0, 8)).toEqual([10_000, 10_000, 5000, 2500, 1250, 1000, 1000, 1000]);
    expect(speeds.at(-1)).toBe(1000);
    const behind = w.shard('shd_1').queueTime;
    expect(behind).toBeGreaterThanOrEqual(6);
    expect(behind).toBeLessThanOrEqual(8);
    w.drain();
    // 遅い間も、動いていた時間は現実の時計のとおりに数える（障害に見えない）
    expect(uptime(w)).toBe(39 * STEP);

    // 記録にも、時計の速さが残る
    expect(events(w, 'clock.advanced@1').map((e) => (e.data as { speed_bp: number }).speed_bp)).toEqual([10_000, 10_000, 1000, 1000, 1000, 1000]);

    const back: number[] = [];
    for (let i = 0; i < 50; i++) {
      live(w, hand, 1);
      back.push(w.scheduler.speedBp);
    }
    // 10 刻み続けて間に合うたびに 2 倍
    const ten = (speed: number) => Array.from({ length: 10 }, () => speed);
    expect(back).toEqual([1000, 2000, 4000, 8000].flatMap(ten).slice(1).concat(ten(10_000), [10_000]));
    const before = w.shard('shd_1').now;
    live(w, hand, 10);
    expect(w.shard('shd_1').now).toBe(before + 10);
    expect(notes.kinds.filter((k) => k !== 'speed')).toEqual([]);
    expect(notes.list.at(-1)?.message).toBe('the clock runs at 100% (0 steps waiting)');
  });
});

describe('a machine that is slow now and then', () => {
  it('has to keep up ten times in a row before the clock is faster', () => {
    const { hand, w } = start(['shd_1']);
    const late = (speed: number) => {
      for (let i = 0; w.scheduler.speedBp !== speed; i++) {
        expect(i).toBeLessThan(6);
        hand.ms += STEP;
        w.scheduler.tick();
      }
      w.drain();
    };
    late(5000);
    live(w, hand, 5);
    late(2500);
    live(w, hand, 9);
    expect(w.scheduler.speedBp).toBe(2500);
    live(w, hand, 1);
    expect(w.scheduler.speedBp).toBe(5000);
  });
});

describe('a pause', () => {
  it('stops the minutes until it is resumed, also over a restart', () => {
    const { hand, w, o } = start();
    w.scheduler.tick();
    w.scheduler.pause();
    w.scheduler.pause();
    w.drain();
    expect(events(w, 'clock.paused@1').length).toBe(1);
    live(w, hand, 10);
    expect(minutes(w)).toEqual([1, 1]);
    w.close();

    const again = reopen(o, IDS);
    expect(again.scheduler.paused).toBe(true);
    live(again, hand, 10);
    expect(minutes(again)).toEqual([1, 1]);
    again.scheduler.resume();
    expect(again.scheduler.wait).toBe(0);
    live(again, hand, 2);
    expect(minutes(again)).toEqual([3, 3]);
    expect(events(again, 'clock.resumed@1').length).toBe(1);
    // 止めていた時間は、動いていた時間に入らない
    expect(uptime(again)).toBe(2 * STEP);
  });

  it('is kept also when the engine has not seen it before the restart', () => {
    const { hand, w, o } = start();
    w.scheduler.tick();
    w.scheduler.pause();
    w.close();
    const again = reopen(o, IDS);
    expect(again.scheduler.paused).toBe(true);
    live(again, hand, 3);
    expect(minutes(again)).toEqual([1, 1]);
  });

  it('is written once', () => {
    const { w } = start();
    w.scheduler.tick();
    w.scheduler.pause();
    w.drain();
    w.scheduler.pause();
    expect(w.shard('shd_1').idle).toBe(true);
  });

  it('that reached only one shard holds all, and can be finished or undone', () => {
    for (const finish of [true, false]) {
      const { hand, w } = start();
      w.scheduler.tick();
      w.shard('shd_1').append({ kind: 'paused', body: { real_time: hand.ms } }, hand.ms);
      expect(w.scheduler.paused).toBe(true);
      live(w, hand, 2);
      expect(minutes(w)).toEqual([1, 1]);
      if (finish) w.scheduler.pause();
      w.scheduler.resume();
      live(w, hand, 1);
      expect(minutes(w)).toEqual([2, 2]);
      expect(w.scheduler.paused).toBe(false);
      expect([...w.shards.values()].map((s) => s.stopped)).toEqual([null, null]);
    }
  });
});

describe('one time for all shards', () => {
  it('a shard that missed a minute gets it first', () => {
    const { hand, notes, w } = start();
    w.scheduler.tick();
    w.drain();
    const real = ShardStore.prototype.append;
    let n = 0;
    const spy = vi.spyOn(ShardStore.prototype, 'append').mockImplementation(function (this: ShardStore, input, at) {
      if (++n === 2) throw new Error('disk full');
      return real.call(this, input, at);
    });
    hand.ms += STEP;
    w.scheduler.tick();
    spy.mockRestore();
    expect(minutes(w)).toEqual([2, 1]);
    expect(notes.list).toEqual([{ shard_id: 'shd_2', kind: 'append_failed', message: 'disk full' }]);
    hand.ms += STEP;
    w.scheduler.tick();
    expect(minutes(w)).toEqual([2, 2]);
    live(w, hand, 1);
    expect(minutes(w)).toEqual([3, 3]);
  });

  it('stands still for all while one has stopped', () => {
    const { hand, w } = start();
    w.scheduler.tick();
    fault.boom = Number.POSITIVE_INFINITY;
    submit(w.shard('shd_2'), who(1, 'shd_2'), text('test.boom'), hand.ms);
    w.drain();
    expect(w.shard('shd_2').stopped).not.toBeNull();
    live(w, hand, 3);
    expect(minutes(w)).toEqual([1, 1]);
    expect(() => w.scheduler.pause()).toThrow('shd_2 has stopped');
    // 動いている区画は、時刻は同じまま、コマンドには答える
    submit(w.shard('shd_1'), who(1), text('person.eat', {}, 'eat'), hand.ms);
    w.drain();
    expect(w.shard('shd_1').commandStatus('bnd_10001', 'eat')?.status).toBe('done');

    fault.boom = 0;
    w.shard('shd_2').restart();
    live(w, hand, 1);
    expect(minutes(w)).toEqual([2, 2]);
  });
});
