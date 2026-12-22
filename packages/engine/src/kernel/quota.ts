// The daily budget of actions and speech (time.md §6).
import { MINUTES_PER_DAY, toGameTime } from '@ai-nation/core';
import type { EngineRules, Flow } from './module.ts';
import type { ShardState } from './state.ts';

export function quotaLeft(state: Readonly<ShardState>, rules: EngineRules, person: string, budget: 'action' | 'speech'): number {
  const limit = budget === 'action' ? rules.time.quotas.actions_per_day : rules.time.quotas.speech_per_day;
  return Math.max(0, limit - (state.quota[person]?.[budget] ?? 0));
}

export const nextDayStart = (now: number): number => (toGameTime(now).day + 1) * MINUTES_PER_DAY;

export const KERNEL_OCCURRENCES: Flow['occurrences'] = {
  'day.quota': (ctx) => {
    if (Object.keys(ctx.state.quota).length > 0) ctx.emit({ type: 'quota.cleared@1', visibility: 'admin', data: {} });
  },
};
