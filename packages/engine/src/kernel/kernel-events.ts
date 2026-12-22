// Event types of the kernel itself and what they change.
import type { EventEnvelope } from '@ai-nation/core';
import type { ShardState } from './state.ts';

export interface HandledData {
  binding_id: string;
  person_id: string;
  action_id: string;
  command: string;
  /** Taken from the budget of the person; null when nothing was (stale binding). */
  used: { budget: 'action' | 'speech'; cost: number; once?: string } | null;
  status: 'accepted' | 'committed' | 'rejected';
  error?: unknown;
}

/** `clock.*` events change nothing here: progress is set after the events of a transaction. */
const nothing = (): void => {};

export const KERNEL_APPLIERS: Readonly<Record<string, (state: ShardState, event: EventEnvelope) => void>> = {
  'world.founded@1': (state, event) => {
    if (state.world.world_id !== '') throw new Error('the world exists already');
    state.world.world_id = event.world_id;
    state.world.shard_id = event.shard_id;
    state.world.rules_version = event.rules_version;
  },
  'world.seeded@1': (state, event) => {
    if (state.world.seed !== '') throw new Error('the world has a seed already');
    state.world.seed = (event.data as { seed: string }).seed;
  },
  'clock.advanced@1': nothing,
  'clock.paused@1': nothing,
  'clock.resumed@1': nothing,
  'clock.deadlines_due@1': nothing, // its `sched.due` does the work
  'command.handled@1': (state, event) => {
    const { person_id, used } = event.data as unknown as HandledData;
    if (!used) return;
    const use = (state.quota[person_id] ??= { action: 0, speech: 0, once: [] });
    use[used.budget] += used.cost;
    if (used.once !== undefined) {
      if (use.once.includes(used.once)) throw new Error(`accepted twice after the limit: ${used.once}`);
      use.once.push(used.once);
    }
  },
  'quota.cleared@1': (state) => {
    state.quota = {};
  },
};
