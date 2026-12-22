// Plans, tasks and what was done for a plan: every event that changes them (slice in kernel/slices/plans.ts).
import { toGameTime, type EventEnvelope } from '@ai-nation/core';
import type { CommonData } from '../kernel/apply.ts';
import type { Ctx, StateModule } from '../kernel/module.ts';
import { isStepName, scopeOf, type Origin } from '../kernel/slices/common.ts';

interface ActualRecorded extends Origin { qty: number; amt: string }

const data = <T>(event: EventEnvelope): T & CommonData => event.data as T & CommonData;

export const plans: StateModule<'plans'> = {
  slice: 'plans',
  appliers: {
    'plan.actual_recorded@1': (own, event) => {
      const { owner, step, day, qty, amt } = data<ActualRecorded>(event);
      const days = ((own.actual[owner] ??= {})[step] ??= {});
      const { qty: q, amt: a } = days[day] ?? { qty: 0, amt: 0n };
      days[day] = { qty: q + qty, amt: a + BigInt(amt) };
    },
  },
  derive: () => null,
  invariants: (state) => {
    const out: string[] = [];
    const today = toGameTime(state.progress.now).day;
    for (const [owner, steps] of Object.entries(state.plans.actual)) {
      if (!state.people.persons[owner] && !state.orgs.orgs[owner] && state.gov.town?.id !== owner) out.push(`plans: ${owner} did something, but does not exist`);
      for (const [step, days] of Object.entries(steps)) {
        if (!isStepName(step)) out.push(`plans: ${step} is not the name of a step`);
        for (const [day, { qty, amt }] of Object.entries(days)) {
          if (Number(day) > today || !Number.isSafeInteger(qty) || qty < 1 || amt < 0n) {
            out.push(`plans: ${owner} did ${qty} for ${amt} on day ${day}`);
          }
        }
      }
    }
    return out;
  },
};

/**
 * What an order, a production or a shift did for the plan it comes from. Call it in the same
 * transaction. By hand (null) nothing counts.
 */
export function recordActual(ctx: Ctx, origin: Origin | null, qty: number, amt: bigint): void {
  if (!origin || qty === 0) return;
  const { owner, step, day } = origin;
  ctx.emit({
    type: 'plan.actual_recorded@1',
    visibility: scopeOf(owner),
    data: { owner, step, day, qty, amt: `${amt}` } satisfies ActualRecorded,
  });
}
