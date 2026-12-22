// The way of a command through the engine (engine.md §4).
import type { EventEnvelope, SubmitResult } from '@ai-nation/core';
import type { EngineInput } from './input.ts';
import type { HandledData } from './kernel-events.ts';
import { refuse, type Command, type CommandError, type CommandOutcome } from './module.ts';
import { nextDayStart, quotaLeft } from './quota.ts';
import type { Registry } from './registry.ts';
import type { ShardState } from './state.ts';
import type { OpenTx } from './tx.ts';

type CommandInput = Extract<EngineInput, { kind: 'command' }>;
type Verdict = { used: HandledData['used']; error?: CommandError; outcome?: CommandOutcome };

/** Is the person in the scope of an event? A business: its owners and its manager. The town: who holds an office. */
export function visibleTo(state: Readonly<ShardState>, person: string, visibility: string): boolean {
  if (visibility === 'public' || visibility === `self:${person}`) return true;
  if (visibility.startsWith('org:')) {
    const org = state.orgs.orgs[visibility.slice('org:'.length)];
    return org !== undefined && (org.manager === person || org.shares[person] !== undefined);
  }
  if (visibility.startsWith('gov:')) {
    const { town, offices } = state.gov;
    if (town?.id !== visibility.slice('gov:'.length)) return false;
    return offices.mayor?.person === person || offices.acting_mayor === person || offices.council.some((t) => t.person === person);
  }
  return visibility.startsWith('parties:') && visibility.slice('parties:'.length).split(',').includes(person);
}

export function runCommand(tx: OpenTx, registry: Registry, input: CommandInput): SubmitResult {
  const { ctx } = tx;
  const { envelope: env, person_id, binding_id } = input;
  const binding = ctx.state.people.bindings[binding_id];
  const valid = binding !== undefined && binding.active && binding.person_id === person_id;

  const { used, error, outcome } = valid ? decide(tx, registry, input) : stale();
  tx.readOnly(false);
  const status = error ? 'rejected' : (outcome?.status ?? 'committed');
  const handled: HandledData = {
    binding_id,
    person_id,
    action_id: env.action_id,
    command: env.type,
    used,
    status,
    ...(error ? { error } : {}),
  };
  tx.ctx.emit({
    type: 'command.handled@1',
    visibility: valid ? `self:${person_id}` : 'admin',
    actor: valid ? person_id : null,
    data: { ...handled },
  });
  return {
    action_id: env.action_id,
    status,
    ...(error ? { error } : {}),
    ...(outcome?.window_id !== undefined ? { window_id: outcome.window_id } : {}),
    ...(outcome?.holds ? { holds: outcome.holds } : {}),
    events: tx.events.filter((e: EventEnvelope) => valid && visibleTo(ctx.state, person_id, e.visibility)).map((e) => e.seq),
  };
}

const stale = (): Verdict => ({ used: null, error: refuse('BINDING_STALE', 'this binding no longer acts for the person').error });

function decide(tx: OpenTx, registry: Registry, input: CommandInput): Verdict {
  const { ctx } = tx;
  const env = input.envelope;
  const found = registry.commands.get(env.type);
  const shapeOk = found?.payload.Check(env.payload) ?? false;
  const budget = found?.handler.budget ?? 'action';
  const cmd: Command<any> = {
    input_no: input.input_no,
    binding_id: input.binding_id,
    person_id: input.person_id,
    action_id: env.action_id,
    type: env.type,
    payload: env.payload,
    ...(env.task_id !== undefined ? { task_id: env.task_id } : {}),
    ...(env.public_reason !== undefined ? { public_reason: env.public_reason } : {}),
  };

  tx.readOnly(true);
  const cost = found && shapeOk ? (found.handler.cost?.(env.payload) ?? 1) : 1;
  if (!Number.isSafeInteger(cost) || cost < 0) throw new Error(`${env.type}: bad cost ${cost}`);
  const left = quotaLeft(ctx.state, ctx.rules, input.person_id, budget);
  let used: NonNullable<HandledData['used']> = { budget, cost };
  /** What a refusal takes: 1, but never more than is left. */
  const refused = { budget, cost: left > 0 ? 1 : 0 };
  if (cost > left) {
    const once = found && shapeOk ? (found.handler.afterLimit?.(ctx, cmd) ?? null) : null;
    if (once === null || ctx.state.quota[input.person_id]?.once.includes(once)) {
      const more = { retryable: true, retry_after: nextDayStart(ctx.now) };
      return { used: refused, error: refuse('QUOTA_EXCEEDED', `the ${budget} budget of the day is used up`, more).error };
    }
    used = { budget, cost: 0, once };
  }
  if (!found) return { used: refused, error: refuse('UNKNOWN_TYPE', `no command ${env.type}`).error };
  if (!shapeOk) {
    const first = found.payload.Errors(env.payload).First();
    return { used: refused, error: refuse('SCHEMA_INVALID', `payload${first?.path ?? ''}: ${first?.message ?? 'bad shape'}`.slice(0, 500)).error };
  }
  const checked = found.handler.check(ctx, cmd);
  if (!checked.ok) return { used: refused, error: checked.error };
  tx.readOnly(false);
  return { used, outcome: found.handler.run(ctx, checked.value, cmd) ?? {} };
}
