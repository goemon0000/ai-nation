// What a job by hand and a job of a plan have in common.
import { EntityIdString, MINUTES_PER_DAY, MoneyString } from '@ai-nation/core';
import { Type, type Static } from '@sinclair/typebox';
import { accept, refuse, type Checked, type ReadCtx } from '../../kernel/module.ts';
import type { JobWish } from '../../kernel/slices/labor.ts';
import { mayOffer, medianOf } from './authority.ts';

/** Limits of one offer. No rule of the economy: they keep a single command from planning without end. */
export const MAX_OPENINGS = 100;

export const WorkName = Type.String({ pattern: '^[a-z][a-z0-9_]{0,31}$' });
export const DayMinute = Type.Integer({ minimum: 0, maximum: MINUTES_PER_DAY - 1 });
export const Wish = Type.Object(
  {
    work: Type.Optional(WorkName),
    employer: Type.Optional(EntityIdString),
    min_hourly_wage: Type.Optional(MoneyString),
    start_between: Type.Optional(Type.Tuple([DayMinute, DayMinute])),
  },
  { additionalProperties: false },
);

export function wishOf({ work, employer, min_hourly_wage: min, start_between }: Static<typeof Wish>): Checked<JobWish> {
  if (start_between && start_between[0] > start_between[1]) return refuse('RULE_VIOLATION', 'start_between is the wrong way round');
  return accept({
    work: work ?? null,
    employer: employer ?? null,
    min_hourly_wage: min === undefined ? null : BigInt(min),
    start_between: start_between ?? null,
  });
}

/** The wage as the law and the owners allow it now, and shifts as the rules know them. */
export function checkTerms(
  ctx: ReadCtx,
  employer: string,
  { hourly_wage: wage, slots, start_minute }: { hourly_wage: bigint; slots: number; start_minute: number },
): Checked<null> {
  const { labor } = ctx.rules.economy;
  const org = ctx.state.orgs.orgs[employer];
  const minimum = ctx.state.gov.values?.minimum_hourly_wage ?? 1n;
  if (wage < 1n || wage < minimum) return refuse('RULE_VIOLATION', 'the wage is below the minimum');
  const high = org && mayOffer(ctx, org, wage, medianOf(ctx));
  if (high && !high.ok) return high;
  if (!labor.shift_slot_choices.includes(slots)) return refuse('RULE_VIOLATION', `a shift has ${labor.shift_slot_choices.join(', ')} slots`);
  if (start_minute % labor.slot_minutes !== 0) return refuse('RULE_VIOLATION', `shifts start every ${labor.slot_minutes} minutes`);
  return accept(null);
}

/** The next matching after now. */
export function nextBatch(ctx: ReadCtx): number {
  const batch = ctx.rules.time.recurring.find((r) => r.name === 'labor_batch') as { period: number; offset: number };
  return ctx.now + batch.period - ((ctx.now + batch.period - batch.offset) % batch.period);
}
