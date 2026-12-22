// Plays a town without a wall clock: the time of the world is counted, and every agent acts at its
// own minutes. The same rules, seed and agents give the same world, on any machine.
import { MINUTES_PER_DAY, toGameTime } from '@ai-nation/core';
import { createRegistry, type Checks } from '@ai-nation/engine';
import { submit, World, type LoadedRules, type ShardHost, type WorldOptions } from '@ai-nation/host';
import { firstTown, SHARD } from './town.ts';
import { look, type View } from './view.ts';

export interface Command {
  readonly type: string;
  readonly payload: unknown;
}

/** Someone who plays one person by a fixed script. It keeps nothing in mind: what it does follows from what it sees. */
export interface Agent {
  readonly person_id: string;
  /** Game minutes from one visit to the next. */
  readonly every: number;
  /** Minute of the first visit. */
  readonly first: number;
  act(view: View): readonly Command[];
}

export interface PlayOptions {
  /** Folder for the file of the shard. A long run is far faster on a disk in memory. */
  readonly dir: string;
  readonly rules: LoadedRules;
  readonly seed: string;
  readonly agents?: readonly Agent[];
  /** Game minutes of one step of the clock. Default: the longest one that is not an outage (time.md §2). */
  readonly step_minutes?: number;
  readonly checks?: Checks;
  /** Called after every step and after every agent. */
  readonly watch?: (shard: ShardHost) => void;
  /** Told about every command that was refused. */
  readonly refused?: (agent: Agent, command: Command, code: string, message: string) => void;
}

/** When the game minute 0 was, in the real time of the run. */
const REAL_START = 1_800_000_000_000;

export class Play {
  readonly world: World;
  readonly shard: ShardHost;
  readonly step: number;
  private readonly options: PlayOptions;
  private readonly msPerMinute: number;

  private constructor(options: PlayOptions, exists: boolean) {
    const { rules, dir, seed, checks = 'off' } = options;
    const { real_ms_per_game_day, outage_gap_ms } = rules.rules.time.clock;
    this.options = options;
    this.msPerMinute = real_ms_per_game_day / MINUTES_PER_DAY;
    const longest = Math.floor(outage_gap_ms / this.msPerMinute);
    this.step = options.step_minutes ?? longest;
    // The day has to end with a step. A longer step would be an outage, in which the deadlines stand still.
    if (!(Number.isSafeInteger(this.step) && this.step >= 1 && this.step <= longest && MINUTES_PER_DAY % this.step === 0)) {
      throw new Error(`a step of ${this.step} minutes: it must divide the day and have at most ${longest}`);
    }
    const body = firstTown(rules, seed);
    const world: WorldOptions = {
      dir,
      world_id: body.world_id,
      engine: { registry: createRegistry(), rules: rules.rules, rulesVersion: rules.rulesVersion, checks },
      clock: () => REAL_START,
      durable: false,
    };
    this.world = exists ? World.open(world, [SHARD]) : World.create(world, [body]);
    this.shard = this.world.shard(SHARD);
    this.world.drain();
    if (!exists) this.advance(0);
  }

  static found(options: PlayOptions): Play {
    return new Play(options, false);
  }

  /** Goes on with a run that was stopped or cut off. Nothing is known of the agents: they have no memory. */
  static resume(options: PlayOptions): Play {
    return new Play(options, true);
  }

  get now(): number {
    return this.shard.now;
  }

  private advance(to: number): void {
    const real_time = REAL_START + to * this.msPerMinute;
    this.shard.append({ kind: 'advance', advance_no: this.shard.lastAdvanceNo + 1, body: { to, real_time } }, real_time);
    this.settle();
  }

  private settle(): void {
    this.world.drain();
    if (this.shard.stopped) throw this.shard.stopped;
    this.options.watch?.(this.shard);
  }

  /** One step of the clock, then the agents whose minute has come, one after the other. */
  next(): void {
    const from = this.now;
    this.advance(from + this.step);
    for (const agent of this.options.agents ?? []) {
      // The number of visits up to a minute; one more than before the step = it is due.
      const visits = (minute: number): number => (minute < agent.first ? 0 : Math.floor((minute - agent.first) / agent.every) + 1);
      if (visits(this.now) > visits(from)) this.visit(agent);
    }
  }

  private visit(agent: Agent): void {
    const { state, now } = this.shard;
    if (state.people.persons[agent.person_id]?.died) return;
    const binding = Object.values(state.people.bindings).find((b) => b.active && b.person_id === agent.person_id);
    if (!binding) throw new Error(`nobody can play ${agent.person_id}`);
    const who = { binding_id: binding.id, person_id: agent.person_id };
    const sent = agent.act(look(state, this.options.rules.rules, agent.person_id)).map((command, i) => {
      const action_id = `${agent.person_id}-${now}-${i}`;
      const reply = submit(this.shard, who, JSON.stringify({ schema_version: '1', action_id, ...command }), REAL_START + now * this.msPerMinute);
      return { command, action_id, reply };
    });
    if (sent.length === 0) return;
    this.settle();
    for (const { command, action_id, reply } of sent) {
      if ('error' in reply) {
        this.options.refused?.(agent, command, reply.error.code, reply.error.message);
        continue;
      }
      const result = this.shard.commandStatus(binding.id, action_id)?.result as { status: string; error?: { code: string; message: string } } | null;
      if (result?.error) this.options.refused?.(agent, command, result.error.code, result.error.message);
    }
  }

  /** Until the first minute of the day. */
  until(day: number): void {
    while (toGameTime(this.now).day < day) this.next();
  }

  /** Stores the state and closes the file. The hash of the state. */
  stop(): string {
    const hash = this.world.stop().get(SHARD);
    if (!hash) throw new Error('the state could not be stored');
    return hash;
  }
}
