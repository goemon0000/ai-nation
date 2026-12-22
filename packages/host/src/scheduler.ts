// The clock of a world (time.md §2). It looks at the wall clock and writes `advance`, `paused` and
// `resumed` into the queues of all shards. The wall clock is given, so tests and fast runs use
// their own: a run is as fast as the clock it is given.
import type { EngineRules } from '@ai-nation/engine';
import { HostError, messageOf, type Log } from './errors.ts';
import type { ShardHost } from './shard.ts';

const NORMAL = 10_000;
/** Steps that may wait to be processed before the clock slows down. */
const LAG_STEPS = 2;
/** Ticks without lag before it becomes faster again. */
const CALM_TICKS = 10;

export class Scheduler {
  private readonly shards: readonly ShardHost[];
  private readonly clock: () => number;
  private readonly log: Log | undefined;
  private readonly step: number;
  /** Real time of one step at normal speed. */
  readonly interval: number;
  private readonly minSpeed: number;
  private next: number | null = null;
  private speed = NORMAL;
  private calm = 0;
  /** Part of a step that is due, in basis points. */
  private credit = 0;

  constructor(shards: readonly ShardHost[], rules: EngineRules['time']['clock'], clock: () => number, log?: Log) {
    this.shards = shards;
    this.clock = clock;
    this.log = log;
    this.step = rules.advance_step_minutes;
    this.interval = (rules.real_ms_per_game_day * this.step) / 1440;
    this.minSpeed = rules.min_speed_bp;
  }

  /** Basis points of the normal speed. */
  get speedBp(): number {
    return this.speed;
  }
  get paused(): boolean {
    return this.shards.some((s) => s.paused);
  }
  /** Milliseconds until the next tick has something to do. */
  get wait(): number {
    return this.next === null ? 0 : Math.max(0, this.next - this.clock());
  }

  /**
   * At most one step, however late the call: time lost is not made up for. While the clock is
   * slow, the ticks between two steps repeat the minute, so that the engine does not take the
   * longer interval for an outage. True when something was written.
   */
  tick(): boolean {
    const now = this.clock();
    // One time for all: while a shard stands still, the others do too. Its file may even be closed.
    if (this.shards.some((s) => s.stopped)) {
      this.next = now + this.interval;
      return false;
    }
    const next = this.next ?? this.afterLast();
    // More than one interval ahead: the wall clock was set back. Start over from what it says.
    if (next !== null && now < next && next - now <= this.interval) {
      this.next = next;
      return false;
    }
    const onTime = next !== null && now >= next && now - next < this.interval;
    this.next = (onTime ? next : now) + this.interval;
    if (this.paused) return false;

    const furthest = Math.max(...this.shards.map((s) => s.queueTime));
    const behind = this.shards.filter((s) => s.queueTime < furthest);
    // After a crash between two shards. The others are there already.
    if (behind.length) return this.advance(behind, furthest, now);

    this.adjust(furthest);
    this.credit += this.speed;
    const due = this.credit >= NORMAL;
    if (due) this.credit -= NORMAL;
    return this.advance(this.shards, due ? furthest + this.step : furthest, now);
  }

  /** Stop by the operator. The shards that have it already are left alone. */
  pause(): void {
    this.toggle('paused', false);
  }
  resume(): void {
    this.toggle('resumed', true);
    this.next = null;
  }

  /** After a restart or a pause: when the tick after the last one would have been. Restarts do not make the clock faster. */
  private afterLast(): number | null {
    const last = Math.max(...this.shards.map((s) => s.lastAdvanceAt ?? -1));
    return last < 0 ? null : last + this.interval;
  }

  private toggle(kind: 'paused' | 'resumed', from: boolean): void {
    const stopped = this.shards.find((s) => s.stopped);
    if (stopped?.stopped) throw stopped.stopped;
    const real_time = this.clock();
    for (const s of this.shards) if (s.paused === from) s.append({ kind, body: { real_time } }, real_time);
  }

  private adjust(furthest: number): void {
    const lag = Math.max(...this.shards.map((s) => (furthest - s.now) / this.step));
    const before = this.speed;
    if (lag >= LAG_STEPS) {
      this.calm = 0;
      this.speed = Math.max(this.minSpeed, Math.floor(before / 2));
    } else if (before < NORMAL && ++this.calm >= CALM_TICKS) {
      this.calm = 0;
      this.speed = Math.min(NORMAL, before * 2);
    }
    if (this.speed !== before) {
      this.log?.({ shard_id: null, kind: 'speed', message: `the clock runs at ${this.speed / 100}% (${lag} steps waiting)` });
    }
  }

  /** Same minute for all. What fails here is made up for by the next tick. */
  private advance(shards: readonly ShardHost[], to: number, real_time: number): boolean {
    if (!Number.isSafeInteger(to)) throw new HostError('invalid', `bad minute ${to}`);
    let written = false;
    for (const s of shards) {
      try {
        s.append({ kind: 'advance', advance_no: s.lastAdvanceNo + 1, body: { to, real_time, speed_bp: this.speed } }, real_time);
        written = true;
      } catch (e) {
        this.log?.({ shard_id: s.shard_id, kind: 'append_failed', message: messageOf(e) });
      }
    }
    return written;
  }
}
