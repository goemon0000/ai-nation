// All shards of one world in one process, their mail and their common clock.
import { join } from 'node:path';
import type { GenesisBody, RuntimeOptions } from '@ai-nation/engine';
import { carry } from './carrier.ts';
import { HostError, type Log } from './errors.ts';
import { Scheduler } from './scheduler.ts';
import { ShardHost } from './shard.ts';

/** Transactions of one shard before the others and the network get their turn. */
const SLICE = 100;

export interface WorldOptions {
  /** Folder with one file for each shard, `<shard_id>.sqlite`. */
  readonly dir: string;
  readonly world_id: string;
  readonly engine: RuntimeOptions;
  /** The wall clock in milliseconds. Default Date.now. */
  readonly clock?: () => number;
  readonly log?: Log;
  /** False only for a run that can be repeated: commits are not flushed to the disk. Default true. */
  readonly durable?: boolean;
}

export class World {
  readonly shards: ReadonlyMap<string, ShardHost>;
  readonly scheduler: Scheduler;
  private readonly clock: () => number;
  private readonly log: Log | undefined;
  private wakeUp: (() => void) | null = null;

  private constructor(options: WorldOptions, shards: readonly ShardHost[]) {
    const { clock = Date.now } = options;
    this.clock = () => Math.floor(clock());
    this.log = options.log;
    this.shards = new Map(shards.map((s) => [s.shard_id, s]));
    this.scheduler = new Scheduler(shards, options.engine.rules.time.clock, this.clock, options.log);
  }

  /** A new world. Can be repeated with the same bodies when it was cut off; not on one that lives. */
  static create(options: WorldOptions, bodies: readonly GenesisBody[]): World {
    for (const b of bodies) {
      if (b.world_id !== options.world_id) throw new HostError('invalid', `${b.shard_id} is founded for the world ${b.world_id}`);
    }
    return World.with(options, bodies.map((b) => b.shard_id), true, (shards) => {
      if (shards.some((s) => s.lastAdvanceNo > 0)) throw new HostError('invalid', `the world ${options.world_id} exists already`);
      for (const [i, s] of shards.entries()) {
        const { outcome } = s.append({ kind: 'genesis', body: bodies[i] }, Math.floor((options.clock ?? Date.now)()));
        if (outcome === 'conflict') throw new HostError('invalid', `${s.shard_id} was founded in another way`);
      }
    });
  }

  /** A world that exists. Every shard must be named: a file that is missing is an error. */
  static open(options: WorldOptions, shard_ids: readonly string[]): World {
    return World.with(options, shard_ids, false, (shards) => {
      const empty = shards.find((s) => !s.founded);
      if (empty) throw new HostError('invalid', `${empty.shard_id} was never founded`);
    });
  }

  private static with(options: WorldOptions, ids: readonly string[], create: boolean, start: (shards: readonly ShardHost[]) => void): World {
    if (ids.length === 0 || new Set(ids).size !== ids.length) throw new HostError('invalid', 'a world needs shards, each one once');
    const { dir, world_id, engine, log, durable = true } = options;
    const shards: ShardHost[] = [];
    try {
      for (const shard_id of ids) {
        shards.push(new ShardHost({ file: join(dir, `${shard_id}.sqlite`), world_id, shard_id, engine, durable, ...(log ? { log } : {}) }, create));
      }
      start(shards);
      return new World(options, shards);
    } catch (e) {
      for (const s of shards) s.close();
      throw e;
    }
  }

  shard(id: string): ShardHost {
    const found = this.shards.get(id);
    if (!found) throw new HostError('not_found', `no shard ${id}`);
    return found;
  }

  /** One slice for every shard, then the mail. True when there is more to do now. */
  work(slice = SLICE): boolean {
    let more = false;
    for (const s of this.shards.values()) more = s.work(slice) || more;
    return carry(this.shards, this.clock(), this.log) > 0 || more;
  }

  /** Works until every queue is empty and no letter is on its way. */
  drain(): void {
    while (this.work(Number.POSITIVE_INFINITY));
  }

  /** Ends the wait of run(), e.g. after a command has come in. */
  wake(): void {
    this.wakeUp?.();
  }

  /** Lives by the wall clock until the signal. Afterwards call stop(). `speedup`: how much faster than real time `clock` runs. */
  async run(signal: AbortSignal, speedup = 1): Promise<void> {
    const wake = (): void => this.wake();
    signal.addEventListener('abort', wake);
    try {
      while (!signal.aborted) {
        this.scheduler.tick();
        if (this.work()) await new Promise<void>((done) => setImmediate(done));
        else await this.sleep(this.scheduler.wait / speedup);
      }
    } finally {
      signal.removeEventListener('abort', wake);
    }
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise<void>((done) => {
      const timer = setTimeout(done, Math.ceil(ms));
      this.wakeUp = () => {
        clearTimeout(timer);
        done();
      };
    });
    this.wakeUp = null;
  }

  /** Finishes what is in the queues, stores the state and closes the files. The hash of every shard. */
  stop(): Map<string, string | null> {
    this.drain();
    return new Map([...this.shards].map(([id, s]) => [id, s.stop()]));
  }

  /** Closes the files at once. Nothing confirmed is lost; the next start has more to do. */
  close(): void {
    for (const s of this.shards.values()) s.close();
  }
}
