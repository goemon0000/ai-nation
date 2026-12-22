// Plans, tasks and what was done for a plan: every event that changes them (slice in kernel/slices/plans.ts).
import { toGameTime, type EventEnvelope } from '@ai-nation/core';
import type { CommonData } from '../kernel/apply.ts';
import type { Ctx, NewEvent, StateModule } from '../kernel/module.ts';
import { isStepName, scopeOf, type Origin } from '../kernel/slices/common.ts';
import type { DayOfStep, Plan, PlanSeat, PlansSlice, PlanStep, Task } from '../kernel/slices/plans.ts';
import type { ShardState } from '../kernel/state.ts';

/** Kind of the planned occurrence that ends a task without an answer. */
const DEADLINE = 'task.deadline';
/** Days that are kept of what was done and of tasks that are over. */
export const PAST_DAYS = 7;

/** The same with money in decimal, as events have it. */
type Written<T> = T extends bigint ? string : T extends readonly (infer U)[] ? Written<U>[] : T extends object ? { [K in keyof T]: Written<T[K]> } : T;

interface ActualRecorded extends Origin { qty: number; amt: string }
interface OfOwner { owner: string }
interface PlanEnded extends OfOwner { reason: 'over' | 'owner_gone' }
interface PlanCancelled extends OfOwner { day: number }
interface SubstituteSet extends OfOwner { on: boolean }
interface GuardTripped extends OfOwner { guard: number; since: number }
interface GuardCleared extends OfOwner { guard: number }
export interface StepOnDay extends Origin, DayOfStep {}
interface DayClosed { day: number; steps: StepOnDay[] }
type NewTask = Pick<Task, 'person' | 'owner' | 'kind' | 'cause' | 'plan' | 'options' | 'worst'>;
interface TaskOpened extends Omit<Written<NewTask>, 'worst'> { id: string; at: number; worst: string | null; without_answer: string }
interface TaskRepeated { id: string; worst: string | null }
interface TaskClosed { id: string; outcome: NonNullable<Task['outcome']>; day: number; choice: string | null; reason: string | null }
interface TasksDropped { ids: string[] }

const data = <T>(event: EventEnvelope): T & CommonData => event.data as T & CommonData;

const written = <T>(value: T): Written<T> =>
  JSON.parse(JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? `${v}` : v))) as Written<T>;

/** Fields of a plan with money. The `amount` of a purchase is a table, not money. */
const MONEY = new Set(['min_cash', 'limit_price', 'hourly_wage', 'min_hourly_wage', 'min', 'max', 'amount']);
function readPlan(plan: Written<Plan>): Plan {
  const read = (value: unknown, key: string): unknown => {
    if (typeof value === 'string') return MONEY.has(key) ? BigInt(value) : value;
    if (Array.isArray(value)) return value.map((v) => read(v, key));
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, read(v, k)]));
  };
  return read(plan, '') as Plan;
}

function seatOf(own: Readonly<PlansSlice>, owner: string): PlanSeat {
  const seat = own.seats[owner];
  if (!seat) throw new Error(`${owner} has no plan`);
  return seat;
}
function taskOf(own: Readonly<PlansSlice>, id: string): Task {
  const task = own.tasks[id];
  if (!task) throw new Error(`no task ${id}`);
  return task;
}
/** A seat is there as long as it says something. */
function tidy(own: PlansSlice, owner: string): void {
  const seat = seatOf(own, owner);
  if (!seat.current && !seat.next && !seat.substitute) delete own.seats[owner];
}
/** Number of the deadline that the event plans for the task. */
const deadlineNo = (event: EventEnvelope, id: string): number | undefined =>
  data(event).sched?.wait?.find((e) => e.kind === DEADLINE && e.ref === id)?.no;

/** Drops the days for which `old` is true, and the tables that are then empty. */
function forget(table: Record<string, Record<string, Record<string, unknown>>>, old: (day: number) => boolean): void {
  for (const [owner, steps] of Object.entries(table)) {
    for (const [step, days] of Object.entries(steps)) {
      for (const day of Object.keys(days)) if (old(Number(day))) delete days[day];
      if (Object.keys(days).length === 0) delete steps[step];
    }
    if (Object.keys(steps).length === 0) delete table[owner];
  }
}

export const plans: StateModule<'plans'> = {
  slice: 'plans',
  appliers: {
    'plan.set@1': (own, event) => {
      const plan = readPlan(data<Written<Plan>>(event));
      const { id, owner, version, valid_until_day, min_cash, steps, guards } = plan;
      const seat = (own.seats[owner] ??= { current: null, next: null, substitute: false, tripped: {} });
      seat.next = { id, owner, version, valid_until_day, min_cash, steps, guards };
    },
    'plan.cancelled@1': (own, event) => {
      const { owner, day } = data<PlanCancelled>(event);
      const seat = seatOf(own, owner);
      seat.next = null;
      if (seat.current) seat.current.valid_until_day = Math.min(seat.current.valid_until_day, day);
      tidy(own, owner);
    },
    'plan.started@1': (own, event) => {
      const seat = seatOf(own, data<OfOwner>(event).owner);
      seat.current = seat.next;
      seat.next = null;
      seat.tripped = {};
      seat.substitute = false;
    },
    'plan.ended@1': (own, event) => {
      const { owner } = data<PlanEnded>(event);
      own.seats[owner] = { current: null, next: null, substitute: false, tripped: {} };
      tidy(own, owner);
    },
    'plan.substitute_set@1': (own, event) => {
      const { owner, on } = data<SubstituteSet>(event);
      (own.seats[owner] ??= { current: null, next: null, substitute: false, tripped: {} }).substitute = on;
      tidy(own, owner);
    },
    'plan.guard_tripped@1': (own, event) => {
      const { owner, guard, since } = data<GuardTripped>(event);
      seatOf(own, owner).tripped[guard] = { since };
    },
    'plan.guard_cleared@1': (own, event) => {
      const { owner, guard } = data<GuardCleared>(event);
      delete seatOf(own, owner).tripped[guard];
    },
    'plan.expiry_notice@1': () => {},
    'plan.step_skipped@1': () => {},
    'plan.actual_recorded@1': (own, event) => {
      const { owner, step, day, qty, amt } = data<ActualRecorded>(event);
      const days = ((own.actual[owner] ??= {})[step] ??= {});
      const { qty: q, amt: a } = days[day] ?? { qty: 0, amt: 0n };
      days[day] = { qty: q + qty, amt: a + BigInt(amt) };
    },
    'plan.day_closed@1': (own, event) => {
      const { day: today, steps } = data<DayClosed>(event);
      for (const { owner, step, day, planned, done } of steps) {
        const days = ((own.past7[owner] ??= {})[step] ??= {});
        const before = days[day] ?? { planned: 0, done: 0 };
        days[day] = { planned: before.planned + planned, done: before.done + done };
      }
      forget(own.actual, (day) => day < today);
      forget(own.past7, (day) => day < today - PAST_DAYS);
    },
    'task.opened@1': (own, event) => {
      const { id, person, owner, kind, cause, plan, options, at, worst } = data<TaskOpened>(event);
      const no = deadlineNo(event, id);
      if (no === undefined) throw new Error(`${id} has no deadline`);
      if (own.tasks[id]) throw new Error(`${id} is there already`);
      own.tasks[id] = {
        id, person, owner, kind, cause,
        plan: plan && { ...plan },
        created_at: at,
        deadline_no: no,
        options: [...options],
        times: 1,
        worst: worst === null ? null : BigInt(worst),
        status: 'open',
        outcome: null,
        closed_day: null,
      };
    },
    'task.repeated@1': (own, event) => {
      const { id, worst } = data<TaskRepeated>(event);
      const task = taskOf(own, id);
      task.times += 1;
      task.worst = worst === null ? null : BigInt(worst);
      const no = deadlineNo(event, id);
      if (no !== undefined) Object.assign(task, { deadline_no: no, status: 'open', outcome: null, closed_day: null });
    },
    'task.closed@1': (own, event) => {
      const { id, outcome, day } = data<TaskClosed>(event);
      Object.assign(taskOf(own, id), { status: 'closed', outcome, closed_day: day });
    },
    'task.dropped@1': (own, event) => {
      for (const id of data<TasksDropped>(event).ids) delete own.tasks[id];
    },
  },
  derive: () => null,
  refs: {
    [DEADLINE]: ({ plans: own }, ref, no) => own.tasks[ref]?.status === 'open' && own.tasks[ref].deadline_no === no,
  },
  invariants: (state) => {
    const out: string[] = [...brokenSeats(state), ...brokenTasks(state)];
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
    for (const [owner, steps] of Object.entries(state.plans.past7)) {
      for (const [step, days] of Object.entries(steps)) {
        for (const [day, { planned, done }] of Object.entries(days)) {
          if (Number(day) >= today || planned < 1 || done < 0) out.push(`plans: ${owner} did ${done} of ${planned} of ${step} on day ${day}`);
        }
      }
    }
    return out;
  },
};

function brokenSeats({ plans: own }: Readonly<ShardState>): string[] {
  const out: string[] = [];
  for (const [owner, { current, next, substitute, tripped }] of Object.entries(own.seats)) {
    if (!current && !next && !substitute) out.push(`plans: the seat of ${owner} says nothing`);
    for (const p of [current, next]) if (p && p.owner !== owner) out.push(`plans: ${p.id} of ${p.owner} is stored as of ${owner}`);
    for (const i of Object.keys(tripped)) if (!current?.guards[Number(i)]) out.push(`plans: ${owner} has no guard ${i}`);
  }
  return out;
}

function brokenTasks({ plans: own, schedule }: Readonly<ShardState>): string[] {
  const out: string[] = [];
  for (const [id, t] of Object.entries(own.tasks)) {
    if (t.id !== id) out.push(`plans: ${t.id} is stored as ${id}`);
    const open = t.status === 'open';
    if (open !== (t.outcome === null) || open !== (t.closed_day === null)) out.push(`plans: ${id} is ${t.status} with the outcome ${t.outcome}`);
    if (!open) continue;
    const entry = schedule.uptime[t.deadline_no] ?? schedule.entries[t.deadline_no];
    if (entry?.kind !== DEADLINE || entry.ref !== id) out.push(`plans: ${id} has no deadline`);
    const plan = own.seats[t.owner]?.current;
    if (t.plan && (plan?.id !== t.plan.id || plan.version !== t.plan.version)) out.push(`plans: ${id} is about a plan that is over`);
  }
  return out;
}

/** An event about the plan of `owner`, for its eyes only. */
const tell = (ctx: Ctx, type: string, owner: string, more: Record<string, unknown>, rest: Partial<NewEvent> = {}): void => {
  const visibility = scopeOf(owner);
  ctx.emit({ type, visibility, data: { owner, ...more }, ...rest });
};

/** In force from the next `plan.open`. */
export const setPlan = (ctx: Ctx, plan: Plan): void => {
  const isNew = plan.id === ctx.peek('plan');
  tell(ctx, 'plan.set@1', plan.owner, written(plan), isNew ? { alloc: [ctx.peek('plan')] } : {});
};
/** What is in force goes on until the end of the day. */
export const cancelPlan = (ctx: Ctx, owner: string, day: number): void =>
  tell(ctx, 'plan.cancelled@1', owner, { day } satisfies Omit<PlanCancelled, 'owner'>);
/** The plan that was accepted takes the place of the one before. */
export const startPlan = (ctx: Ctx, owner: string): void => tell(ctx, 'plan.started@1', owner, {});
export const endPlan = (ctx: Ctx, owner: string, reason: PlanEnded['reason']): void => tell(ctx, 'plan.ended@1', owner, { reason });
export const setSubstitute = (ctx: Ctx, owner: string, on: boolean): void => tell(ctx, 'plan.substitute_set@1', owner, { on });
export const noticeExpiry = (ctx: Ctx, owner: string, valid_until_day: number): void =>
  tell(ctx, 'plan.expiry_notice@1', owner, { valid_until_day });
/** A step could not be carried out now. */
export const skipStep = (ctx: Ctx, owner: string, step: string, reason: string): void =>
  tell(ctx, 'plan.step_skipped@1', owner, { step, reason });

/** The guard starts to hold, or stops holding. */
export function tripGuard(ctx: Ctx, owner: string, guard: number, holds: boolean): void {
  if (holds) tell(ctx, 'plan.guard_tripped@1', owner, { guard, since: ctx.now } satisfies Omit<GuardTripped, 'owner'>);
  else tell(ctx, 'plan.guard_cleared@1', owner, { guard } satisfies Omit<GuardCleared, 'owner'>);
}

/** The days before `day` are over: `steps` = what was planned and done, as far as `past7` does not have it. */
export function openDay(ctx: Ctx, day: number, steps: StepOnDay[]): void {
  const { actual, past7 } = ctx.state.plans;
  const has = (table: Record<string, Record<string, object>>, before: number): boolean =>
    Object.values(table).some((s) => Object.values(s).some((days) => Object.keys(days).some((d) => Number(d) < before)));
  if (steps.length === 0 && !has(actual, day) && !has(past7, day - PAST_DAYS)) return;
  ctx.emit({ type: 'plan.day_closed@1', visibility: 'admin', data: { day, steps } satisfies DayClosed });
}

const sameTask = (a: NewTask, b: NewTask): boolean =>
  a.person === b.person && a.owner === b.owner && a.kind === b.kind && a.cause === b.cause &&
  a.plan?.id === b.plan?.id && a.plan?.version === b.plan?.version;

/**
 * Asks a person. The same question is counted and not asked twice: while it is open, and on the day it
 * was closed. One that went away by itself is open again. `without_answer`: what goes on until then.
 */
export function openTask(ctx: Ctx, task: NewTask, without_answer: string): void {
  const { uptime_ms } = ctx.state.progress;
  const now = ctx.now;
  const day = toGameTime(now).day;
  const visibility = `self:${task.person}`;
  const wait = (ref: string) => ({
    wait: [{ due_ms: uptime_ms + ctx.rules.time.decision_task.deadline_uptime_ms, kind: DEADLINE, ref }],
  });
  const old = Object.values(ctx.state.plans.tasks).find(
    (t) => sameTask(t, task) && (t.status === 'open' || (t.closed_day === day && t.outcome !== 'rejected')),
  );
  if (old) {
    const worst = old.worst !== null && task.worst !== null && old.worst > task.worst ? old.worst : task.worst;
    ctx.emit({
      type: 'task.repeated@1',
      visibility,
      data: { id: old.id, worst: worst === null ? null : `${worst}` } satisfies TaskRepeated,
      ...(old.outcome === 'resolved' ? { sched: wait(old.id) } : {}),
    });
    return;
  }
  const id = ctx.peek('tsk');
  ctx.emit({
    type: 'task.opened@1',
    visibility,
    data: { ...task, id, at: now, worst: task.worst === null ? null : `${task.worst}`, without_answer } satisfies TaskOpened,
    alloc: [id],
    sched: wait(id),
  });
}

/** `done`: the number of its deadline, when that is what closes it. */
export function closeTask(
  ctx: Ctx,
  id: string,
  outcome: TaskClosed['outcome'],
  { choice, reason, done }: { choice?: string; reason?: string; done?: number } = {},
): void {
  const { person, deadline_no } = taskOf(ctx.state.plans, id);
  ctx.emit({
    type: 'task.closed@1',
    visibility: `self:${person}`,
    data: { id, outcome, day: toGameTime(ctx.now).day, choice: choice ?? null, reason: reason ?? null } satisfies TaskClosed,
    sched: done === undefined ? { cancel: [deadline_no] } : { done },
  });
}

/** Nobody answered in time (`done` = the number of the deadline). The plan goes on as its guard says. */
export const expireTask = (ctx: Ctx, id: string, done: number): void => closeTask(ctx, id, 'expired', { done });

/** Tasks that were over for some days. */
export function dropTasks(ctx: Ctx, day: number): void {
  const ids = Object.values(ctx.state.plans.tasks).filter((t) => t.closed_day !== null && t.closed_day < day - PAST_DAYS).map((t) => t.id);
  if (ids.length) ctx.emit({ type: 'task.dropped@1', visibility: 'admin', data: { ids: ids.sort() } satisfies TasksDropped });
}

/** The name under which orders, shifts and results of the step are counted. */
export function stepName(s: PlanStep): string {
  if (s.do === 'buy' || s.do === 'sell') return `${s.do}:${s.good}`;
  return s.do === 'produce' ? `produce:${s.recipe}` : s.do;
}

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
