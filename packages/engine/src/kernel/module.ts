// The interfaces between the kernel, the state modules and the flows (engine.md §2).
import type { EntityId, ErrorCode, EventEnvelope, IdPrefix, Prng, SubmitResult } from '@ai-nation/core';
import type { LedgerOp, LedgerView } from '@ai-nation/ledger';
import type { EconomyRules, HumanRules, TimeRules } from '@ai-nation/rules';
import type { Static, TSchema } from '@sinclair/typebox';
import type { Derived, ModuleIndexes } from './derived.ts';
import type { OccurrenceKey } from './key.ts';
import type { ModuleSlice, ScheduleEntry, ShardState, UptimeEntry } from './state.ts';

export type EngineRules = { readonly economy: EconomyRules; readonly time: TimeRules; readonly human: HumanRules };

/** Changes of the plan of occurrences, as asked for by the code that decides. */
export interface SchedRequest {
  /** The planned occurrence that is being handled now. Required in the first event of its transaction. */
  done?: number;
  cancel?: readonly number[];
  /** The number, rank and group are filled in by `emit`. */
  add?: readonly { at: number; kind: string; ref: string }[];
  /** Becomes a planned occurrence when the uptime reaches `due_ms`. Numbered after `add`. */
  wait?: readonly { due_ms: number; kind: string; ref: string }[];
}
/** The same, complete, as written in `data.sched` of the event. Applied in the order of the fields. */
export interface SchedOps {
  done?: number;
  cancel?: number[];
  /** Deadlines that were waiting for their uptime (`clock.deadlines_due` only). */
  due?: { no: number; at: number }[];
  add?: ScheduleEntry[];
  wait?: UptimeEntry[];
}

export interface NewEvent {
  /** With version: `person.ate@1`. */
  type: string;
  visibility: string;
  data: Record<string, unknown>;
  ledger?: readonly LedgerOp[];
  /** New IDs, in the order of allocation (from `peek`). */
  alloc?: readonly EntityId[];
  sched?: SchedRequest;
  /** Default: null (the world itself), or the person in a command. */
  actor?: EventEnvelope['actor'];
  /** Default: the occurrence or the command. */
  cause?: EventEnvelope['cause'];
}

/** What code that only looks may use. */
export interface ReadCtx {
  readonly state: Readonly<ShardState>;
  readonly derived: Readonly<Derived>;
  readonly rules: EngineRules;
  readonly ledger: LedgerView;
  /** Game minute. */
  readonly now: number;
  readonly key: OccurrenceKey;
  /** The ID that comes next (`offset` further ahead), without taking it. */
  peek(prefix: IdPrefix, offset?: number): EntityId;
  /** A fresh stream for this occurrence or command, purpose and keys (ADR-0005). */
  rng(purpose: string, ...keys: string[]): Prng;
}
export interface Ctx extends ReadCtx {
  /** Append and apply at once; `state` then shows the result. Returns the event as written. */
  emit(event: NewEvent): EventEnvelope;
}

export interface Occurrence {
  readonly kind: string;
  readonly key: OccurrenceKey;
  readonly arg: string | null;
  /** What a planned occurrence is about; null for the recurring ones. */
  readonly ref: string | null;
}

/** Owns one slice and every event type that changes it. Its empty slice is in `slices/`. */
export interface StateModule<K extends ModuleSlice = ModuleSlice> {
  readonly slice: K;
  /**
   * Event type with version -> change of the own slice. No rule calculations here: the event
   * holds the results. Data taken over into the state must be copied (`thaw`); it is frozen.
   */
  readonly appliers: Readonly<Record<string, (own: ShardState[K], event: EventEnvelope, all: Readonly<ShardState>) => void>>;
  /** Rebuild the index of the slice; null when it has none. */
  derive(state: Readonly<ShardState>): ModuleIndexes[K];
  /** Event type -> bring the index up to date, after the applier. */
  readonly index?: Readonly<Record<string, (index: ModuleIndexes[K], event: EventEnvelope, state: Readonly<ShardState>) => void>>;
  /** Kind of planned occurrence -> does what `ref` names exist and expect it? */
  readonly refs?: Readonly<Record<string, (state: Readonly<ShardState>, ref: string, no: number) => boolean>>;
  /** Broken invariants in words; empty = fine. Must not throw. */
  invariants(state: Readonly<ShardState>): string[];
}

export interface Command<P = unknown> {
  readonly input_no: number;
  readonly binding_id: string;
  readonly person_id: string;
  readonly action_id: string;
  readonly type: string;
  readonly payload: P;
  readonly task_id?: string;
  readonly public_reason?: string;
}

export type CommandError = NonNullable<SubmitResult['error']>;
export type Checked<C> = { readonly ok: true; readonly value: C } | { readonly ok: false; readonly error: CommandError };
export const accept = <C>(value: C): Checked<C> => ({ ok: true, value });
export const refuse = (
  code: ErrorCode,
  message: string,
  more: Partial<Omit<CommandError, 'code' | 'message'>> = {},
): { readonly ok: false; readonly error: CommandError } => ({ ok: false, error: { code, message, retryable: false, ...more } });

/** Extra fields of the reply to an accepted command. */
export interface CommandOutcome {
  /** `accepted` when the outcome comes later (a market batch). Default `committed`. */
  status?: 'accepted' | 'committed';
  window_id?: string;
  holds?: NonNullable<SubmitResult['holds']>;
}

export interface CommandHandler<P = any, C = any> {
  readonly payload: TSchema;
  readonly budget: 'action' | 'speech';
  /** Number of operations in the command; default 1. 0 = free (a refusal still takes 1 while there is any). */
  cost?(payload: P): number;
  /** Key of something that is accepted once even after the limit (time.md §6), or null. */
  afterLimit?(ctx: ReadCtx, cmd: Command<P>): string | null;
  /** Every reason to refuse, without changing anything. */
  check(ctx: ReadCtx, cmd: Command<P>): Checked<C>;
  /** Cannot refuse. */
  run(ctx: Ctx, checked: C, cmd: Command<P>): CommandOutcome | void;
}
/** Gives a handler the types of its schema. */
export const defineCommand = <S extends TSchema, C>(
  schema: S,
  handler: Omit<CommandHandler<Static<S>, C>, 'payload'>,
): CommandHandler<Static<S>, C> => ({ ...handler, payload: schema });

/** Decision code. May use several state modules in one transaction, never another flow. */
export interface Flow {
  readonly name: string;
  readonly occurrences: Readonly<Record<string, (ctx: Ctx, occ: Occurrence) => void>>;
  readonly commands: Readonly<Record<string, CommandHandler>>;
  /** Throws if the flow cannot work under these rules. Called once, before the first input. */
  readonly checkRules?: (rules: EngineRules) => void;
}
