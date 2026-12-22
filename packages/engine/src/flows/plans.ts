// What ends with the day (engine.md §3, rank 1), and the standing plans: what they do each hour, their
// guards, the questions to the owners and the commands (time.md §5 and §7).
import { calendarOf, compareId, DAYS_PER_SEASON, EntityIdString, MINUTES_PER_DAY } from '@ai-nation/core';
import { amtToQty, NAT } from '@ai-nation/ledger';
import { canSow, idiv } from '@ai-nation/rules';
import { Type, type Static } from '@sinclair/typebox';
import { accept, defineCommand, refuse, type Checked, type Command, type Ctx, type Flow, type ReadCtx } from '../kernel/module.ts';
import type { Application, JobOffer } from '../kernel/slices/labor.ts';
import type { Guard, GuardIf, Plan, PlanStep, Task } from '../kernel/slices/plans.ts';
import { closeJob, lastDay, openJob, setApplications, speaksFor } from '../state/labor.ts';
import { closeOrders, refPrice } from '../state/market.ts';
import { managerSeen } from '../state/orgs.ts';
import {
  cancelPlan,
  closeTask,
  dropTasks,
  endPlan,
  expireTask,
  noticeExpiry,
  openDay,
  setPlan,
  setSubstitute,
  skipStep,
  startPlan,
  stepName,
  tripGuard,
  type StepOnDay,
} from '../state/plans.ts';
import { actFor, type Acting } from './shared/authority.ts';
import { checkTerms, DayMinute, MAX_OPENINGS, nextBatch, Wish, wishOf, WorkName } from './shared/jobs.ts';
import { ask, askedAbout, hearLaws, isStopped, openOrders, resolveTasks, seatedOwners, stockOf, todayOf, trade, trip } from './shared/plans.ts';
import { townDay } from './shared/town.ts';

const exact = { additionalProperties: false };
const Good = Type.Union([Type.Literal('wheat'), Type.Literal('bread'), Type.Literal('material')]);
const Price = Type.String({ pattern: '^[1-9][0-9]{0,17}$' });
const Cash = Type.String({ pattern: '^(0|[1-9][0-9]{0,17})$' });
const Quantity = Type.Integer({ minimum: 1, maximum: 1_000_000 });
const None = Type.Integer({ minimum: 0, maximum: 1_000_000 });
const Share = Type.Integer({ minimum: 1, maximum: 10000 });

const Step = Type.Union([
  Type.Object(
    {
      do: Type.Literal('buy'),
      good: Good,
      amount: Type.Union([Type.Object({ qty_per_day: Quantity }, exact), Type.Object({ target_stock: Quantity, max_qty_per_day: Quantity }, exact)]),
      limit_price: Price,
    },
    exact,
  ),
  Type.Object({ do: Type.Literal('sell'), good: Good, qty_per_day: Quantity, keep: None, limit_price: Price }, exact),
  Type.Object({ do: Type.Literal('produce'), recipe: Type.Union([Type.Literal('bake_bread'), Type.Literal('quarry')]), qty_per_day: Quantity }, exact),
  Type.Object({ do: Type.Literal('sow'), parcels: Quantity }, exact),
  Type.Object({ do: Type.Literal('tend'), slots_per_day: Quantity }, exact),
  Type.Object(
    {
      do: Type.Literal('offer_job'),
      work: WorkName,
      hourly_wage: Price,
      slots: Type.Integer({ minimum: 1 }),
      openings: Type.Integer({ minimum: 1, maximum: MAX_OPENINGS }),
      days: Type.Integer({ minimum: 1, maximum: DAYS_PER_SEASON }),
      start_minute: DayMinute,
    },
    exact,
  ),
  Type.Object({ do: Type.Literal('apply_job'), wish: Wish }, exact),
  Type.Object({ do: Type.Literal('distribute'), payout_bp: Share }, exact),
]);
const When = Type.Union([
  Type.Object({ if: Type.Literal('ref_price_outside'), good: Good, min: Price, max: Price }, exact),
  Type.Object({ if: Type.Literal('stock_below'), good: Good, qty: Quantity }, exact),
  Type.Object({ if: Type.Literal('cash_below'), amount: Price }, exact),
  Type.Object({ if: Type.Literal('fill_shortfall'), step: Type.String(), bp: Share, days: Type.Integer({ minimum: 1, maximum: 7 }) }, exact),
  Type.Object({ if: Type.Union([Type.Literal('job_lost'), Type.Literal('worker_left'), Type.Literal('law_changed')]) }, exact),
  Type.Object({ if: Type.Literal('hunger'), at_least: Type.Integer({ minimum: 1 }) }, exact),
]);
const Then = Type.Union([
  Type.Literal('notify'),
  Type.Literal('pause_buys'),
  Type.Literal('pause_sells'),
  Type.Literal('pause_production'),
  Type.Literal('fallback'),
]);
const SetBody = Type.Object(
  {
    owner: Type.Optional(EntityIdString),
    valid_until_day: Type.Integer({ minimum: 0 }),
    min_cash: Cash,
    steps: Type.Array(Step, { minItems: 1 }),
    guards: Type.Array(Type.Object({ when: When, then: Then }, exact)),
    /** Version of the plan that the owner has seen: a change in the meantime is not overwritten. */
    expected_version: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  exact,
);
const CancelBody = Type.Object({ owner: Type.Optional(EntityIdString) }, exact);
const AnswerBody = Type.Object({ task_id: EntityIdString, choice: Type.String() }, exact);

const isPerson = (ctx: ReadCtx, owner: string): boolean => ctx.state.people.persons[owner] !== undefined;
/** A person who is alive, or a business that is not being closed. */
function isActive(ctx: ReadCtx, owner: string): boolean {
  const person = ctx.state.people.persons[owner];
  return person ? !person.died : ctx.state.orgs.orgs[owner]?.status === 'active';
}

// ---- What the guards look at ----

const positive = (value: bigint): bigint | null => (value > 0n ? value : null);

/** Of 10000, how much of the plan was done in the last days. Null when nothing was planned. */
function doneBp(ctx: ReadCtx, owner: string, step: string, days: number): number | null {
  const first = todayOf(ctx) - days;
  const past = Object.entries(ctx.state.plans.past7[owner]?.[step] ?? {}).filter(([day]) => Number(day) >= first).map(([, d]) => d);
  const planned = past.reduce((sum, d) => sum + d.planned, 0);
  return planned === 0 ? null : idiv(past.reduce((sum, d) => sum + d.done, 0) * 10000, planned);
}

/** Null while the guard has nothing to say; else how bad it is, and more is worse. */
function measure(ctx: ReadCtx, owner: string, guard: number, when: Readonly<GuardIf>): bigint | null {
  const acc = ctx.ledger.accountOf(owner) as string;
  const { previous_employer } = ctx.state.labor;
  switch (when.if) {
    case 'ref_price_outside': {
      const price = refPrice(ctx, when.good);
      return positive(price < when.min ? when.min - price : price - when.max);
    }
    case 'stock_below':
      return positive(BigInt(when.qty - stockOf(ctx, acc, when.good)));
    case 'cash_below':
      return positive(when.amount - ctx.ledger.balance(acc, NAT));
    case 'fill_shortfall': {
      const bp = doneBp(ctx, owner, when.step, when.days);
      return bp === null ? null : positive(BigInt(when.bp - bp));
    }
    case 'job_lost':
      return previous_employer[owner] !== undefined && !ctx.derived.labor.contracts_of[owner]?.length ? 0n : null;
    case 'worker_left':
      return Object.values(previous_employer).includes(owner) && !ctx.derived.labor.staff_of[owner]?.length ? 0n : null;
    case 'hunger': {
      const hunger = ctx.state.people.persons[owner]?.hunger ?? 0;
      return hunger >= when.at_least ? BigInt(hunger) : null;
    }
    case 'law_changed': {
      // `hearLaws` trips it at 00:00. It holds for the rest of that day.
      const since = ctx.state.plans.seats[owner]?.tripped[guard]?.since;
      return since !== undefined && idiv(since, MINUTES_PER_DAY) === todayOf(ctx) ? 0n : null;
    }
  }
}

/** A guard acts when it starts to hold and when it stops. In between it only counts what gets worse. */
function checkGuards(ctx: Ctx, owner: string, guards: readonly Guard[]): void {
  for (const [i, { when, then }] of guards.entries()) {
    const seat = ctx.state.plans.seats[owner];
    const bad = measure(ctx, owner, i, when);
    if (!seat?.tripped[i]) {
      if (bad !== null) trip(ctx, owner, i, bad);
    } else if (bad === null) {
      tripGuard(ctx, owner, i, false);
      resolveTasks(ctx, owner, i);
      const others = Object.keys(seat.tripped).some((n) => guards[Number(n)]?.then === 'fallback');
      if (then === 'fallback' && seat.substitute && !others) setSubstitute(ctx, owner, false);
    } else {
      const worst = askedAbout(ctx, owner, i)?.worst ?? null;
      if (worst !== null && bad > worst) ask(ctx, owner, i, bad);
    }
  }
}

// ---- What the plan does ----

type OfferStep = Extract<PlanStep, { do: 'offer_job' }>;
const JOB_STEPS: Readonly<Record<string, string>> = { bake: 'produce:bake_bread', quarry: 'produce:quarry', farm: 'tend' };

const planOffers = (ctx: ReadCtx, owner: string): Readonly<JobOffer>[] =>
  Object.values(ctx.state.labor.jobs).filter((o) => o.job.employer === owner && o.by === 'plan').sort((a, b) => compareId(a.id, b.id));
const withdrawOffers = (ctx: Ctx, owner: string): void => {
  for (const { id } of planOffers(ctx, owner)) closeJob(ctx, id, 'withdrawn');
};

/** Work on the fields after the harvest of the last day of the season is for nothing. */
function daysOf(ctx: ReadCtx, step: Readonly<OfferStep>, start_day: number): number {
  const end = step.start_minute + step.slots * ctx.rules.economy.labor.slot_minutes;
  if (step.work !== 'farm' || end <= ctx.rules.time.season_end.harvest_minute) return step.days;
  return Math.min(step.days, DAYS_PER_SEASON - calendarOf(start_day).day_of_season);
}

/** Looks for as many people as are missing on the next day that can still be matched. */
function offerJobs(ctx: Ctx, owner: string, steps: readonly PlanStep[]): void {
  const payer = ctx.ledger.accountOf(owner) as string;
  for (const step of steps) {
    if (step.do !== 'offer_job') continue;
    const { work, hourly_wage, slots, openings, start_minute } = step;
    const start_day = idiv(nextBatch(ctx) - start_minute + MINUTES_PER_DAY - 1, MINUTES_PER_DAY);
    const days = daysOf(ctx, step, start_day);
    const hired = (ctx.derived.labor.staff_of[owner] ?? [])
      .map((id) => ctx.state.labor.contracts[id])
      .filter((c) => c?.by === 'plan' && c.work === work && c.start_minute === start_minute && start_day < lastDay(c)).length;
    const offered = planOffers(ctx, owner)
      .filter((o) => o.work === work && o.job.start_minute === start_minute)
      .reduce((sum, o) => sum + o.job.openings - o.job.filled, 0);
    const missing = openings - hired - offered;
    if (days <= 0 || missing <= 0) continue;
    const terms = checkTerms(ctx, owner, step);
    if (!terms.ok) {
      skipStep(ctx, owner, stepName(step), terms.error.code);
      continue;
    }
    const job = { employer: owner, payer, rule: 'lottery' as const, public_works: false, place: owner, hourly_wage, slots, openings: missing, start_day, days, start_minute };
    openJob(ctx, { job, work, by: 'plan', origin: { owner, step: JOB_STEPS[work] ?? 'offer_job', day: start_day } }, null);
  }
}

/** Everything that the plan wants now. It can be done at any time: what is there already is not done twice. */
function carryOut(ctx: Ctx, owner: string): void {
  const seat = ctx.state.plans.seats[owner];
  if (!seat?.current) return;
  const paused = openOrders(ctx, owner).filter((o) => o.by === 'plan' && o.origin && isStopped(ctx, owner, o.origin.step));
  closeOrders(ctx, paused.map((o) => o.id), 'guard');
  trade(ctx, owner);
  if (seat.substitute) withdrawOffers(ctx, owner);
  else offerJobs(ctx, owner, seat.current.steps);
}

// ---- The day of a plan ----

/** What each step was to do on the day that has just ended, as far as it can be counted. */
function plannedOn(ctx: ReadCtx, { owner, steps }: Readonly<Plan>, day: number): StepOnDay[] {
  const acc = ctx.ledger.accountOf(owner) as string;
  const parcels = Object.values(ctx.state.land.parcels).filter((p) => p.holder === owner);
  const crops = parcels.filter((p) => p.crop).length;
  return steps.flatMap((step) => {
    const name = stepName(step);
    const done = ctx.state.plans.actual[owner]?.[name]?.[day]?.qty ?? 0;
    let planned = 0;
    if (step.do === 'sell' || step.do === 'produce') planned = step.qty_per_day;
    if (step.do === 'buy') {
      const { amount } = step;
      planned =
        'qty_per_day' in amount
          ? amount.qty_per_day
          : Math.min(amount.max_qty_per_day, done + Math.max(0, amount.target_stock - stockOf(ctx, acc, step.good)));
    }
    if (step.do === 'sow' && canSow(day, ctx.rules.economy)) planned = done + Math.max(0, Math.min(step.parcels, parcels.length) - crops);
    if (step.do === 'tend' && crops > 0) planned = step.slots_per_day;
    return planned > 0 ? [{ owner, step: name, day, planned, done }] : [];
  });
}

/** The figures of yesterday, and what came late for the days before (a shift over midnight). */
function closeDays(ctx: Ctx, today: number): void {
  const { seats, actual, past7 } = ctx.state.plans;
  const steps = seatedOwners(ctx).flatMap((owner) => {
    const seat = seats[owner];
    return seat?.current && !seat.substitute && isActive(ctx, owner) ? plannedOn(ctx, seat.current, today - 1) : [];
  });
  for (const owner of Object.keys(actual).sort(compareId)) {
    for (const step of Object.keys(actual[owner] ?? {}).sort()) {
      for (const [d, { qty }] of Object.entries(actual[owner]?.[step] ?? {})) {
        const day = Number(d);
        // `past7` does not know yesterday yet: its figures are in `steps` already.
        if (past7[owner]?.[step]?.[day]) steps.push({ owner, step, day, planned: 0, done: qty });
      }
    }
  }
  openDay(ctx, today, steps);
}

const wishesOf = (plan: Readonly<Plan> | null): Application[] => plan?.steps.flatMap((s) => (s.do === 'apply_job' ? [{ wish: s.wish }] : [])) ?? [];
const sameList = (a: readonly Application[], b: readonly Application[]): boolean => {
  const text = (list: readonly Application[]): string =>
    list.map((x) => ('job_id' in x ? x.job_id : [x.wish.work, x.wish.employer, x.wish.min_hourly_wage, x.wish.start_between].join())).join(';');
  return text(a) === text(b);
};

/** One owner at 00:00: the old plan makes room, the new one begins, and the day is carried out. */
function openPlan(ctx: Ctx, owner: string, today: number): void {
  const { current: old, next } = ctx.state.plans.seats[owner] ?? { current: null, next: null };
  const gone = !isActive(ctx, owner);
  const over = old !== null && old.valid_until_day < today;
  if (gone || next || over) {
    resolveTasks(ctx, owner);
    withdrawOffers(ctx, owner);
    if (gone || !next) endPlan(ctx, owner, gone ? 'owner_gone' : 'over');
    else startPlan(ctx, owner);
  }
  if (gone) return;
  const plan = ctx.state.plans.seats[owner]?.current ?? null;
  const applied = ctx.state.labor.applications[owner] ?? [];
  const wishes = wishesOf(plan);
  // An application by hand is for the day; one of a plan goes when the plan does.
  if (wishes.length ? !sameList(applied, wishes) : applied.length && sameList(applied, wishesOf(old))) setApplications(ctx, owner, wishes);
  if (!plan) return;
  const left = plan.valid_until_day - today;
  const { expiry_notice_days } = ctx.rules.time.plans;
  if (left === expiry_notice_days || (next && left < expiry_notice_days)) noticeExpiry(ctx, owner, plan.valid_until_day);
  hearLaws(ctx, owner);
  carryOut(ctx, owner);
}

// ---- Commands ----

const doubles = (list: readonly string[]): string | undefined => list.find((x, i) => list.indexOf(x) !== i);

function readSteps(ctx: ReadCtx, owner: string, list: Static<typeof SetBody>['steps']): Checked<PlanStep[]> {
  const { labor } = ctx.rules.economy;
  const person = isPerson(ctx, owner);
  const steps: PlanStep[] = [];
  for (const s of list) {
    if (s.do === 'apply_job') {
      if (!person) return refuse('RULE_VIOLATION', 'only a person looks for work');
      const wish = wishOf(s.wish);
      if (!wish.ok) return wish;
      steps.push({ do: s.do, wish: wish.value });
    } else if (s.do === 'offer_job') {
      if (!labor.shift_slot_choices.includes(s.slots)) return refuse('RULE_VIOLATION', `a shift has ${labor.shift_slot_choices.join(', ')} slots`);
      if (s.start_minute % labor.slot_minutes !== 0) return refuse('RULE_VIOLATION', `shifts start every ${labor.slot_minutes} minutes`);
      steps.push({ ...s, hourly_wage: BigInt(s.hourly_wage) });
    } else if (s.do === 'buy' || s.do === 'sell') steps.push({ ...s, limit_price: BigInt(s.limit_price) });
    else if (s.do === 'distribute' && person) return refuse('RULE_VIOLATION', 'only a business pays its owners');
    else steps.push(s);
  }
  const names = steps.flatMap((s) => (s.do === 'apply_job' ? [] : [s.do === 'offer_job' ? `offer_job ${s.work} ${s.start_minute}` : stepName(s)]));
  const twice = doubles(names);
  if (twice) return refuse('RULE_VIOLATION', `${twice} is there twice`);
  if (steps.length - names.length > labor.max_applications) return refuse('RULE_VIOLATION', `at most ${labor.max_applications} applications`);
  return accept(steps);
}

/** Steps whose results are counted day by day. */
const COUNTED: ReadonlySet<PlanStep['do']> = new Set(['buy', 'sell', 'produce', 'sow', 'tend']);
function readGuards(ctx: ReadCtx, owner: string, list: Static<typeof SetBody>['guards'], steps: readonly PlanStep[]): Checked<Guard[]> {
  const guards: Guard[] = [];
  for (const { when: w, then } of list) {
    if (w.if === 'ref_price_outside') {
      const when = { ...w, min: BigInt(w.min), max: BigInt(w.max) };
      if (when.min > when.max) return refuse('RULE_VIOLATION', 'min is more than max');
      guards.push({ when, then });
      continue;
    }
    if (w.if === 'cash_below') {
      guards.push({ when: { ...w, amount: BigInt(w.amount) }, then });
      continue;
    }
    if (w.if === 'fill_shortfall' && !steps.some((s) => COUNTED.has(s.do) && stepName(s) === w.step)) {
      return refuse('RULE_VIOLATION', `the plan has no step ${w.step} that is counted`);
    }
    if ((w.if === 'hunger' || w.if === 'job_lost') && !isPerson(ctx, owner)) return refuse('RULE_VIOLATION', `${w.if} is for persons`);
    guards.push({ when: w, then });
  }
  return accept(guards);
}

interface Change<T> { who: Acting; what: T }

function checkSet(ctx: ReadCtx, { person_id, payload: p }: Command<Static<typeof SetBody>>): Checked<Change<Plan>> {
  const who = actFor(ctx, person_id, p.owner);
  if (!who.ok) return who;
  const { owner } = who.value;
  const { max_days, max_steps, max_guards } = ctx.rules.time.plans;
  const seat = ctx.state.plans.seats[owner];
  const before = seat?.next ?? seat?.current ?? null;
  if (p.expected_version !== undefined && p.expected_version !== before?.version) {
    return refuse('VERSION_CONFLICT', before ? `the plan has the version ${before.version}` : 'there is no plan');
  }
  const first = todayOf(ctx) + 1;
  if (p.valid_until_day < first || p.valid_until_day >= first + max_days) return refuse('RULE_VIOLATION', `a plan is for 1 to ${max_days} days from tomorrow`);
  if (p.steps.length > max_steps) return refuse('RULE_VIOLATION', `at most ${max_steps} steps`);
  if (p.guards.length > max_guards) return refuse('RULE_VIOLATION', `at most ${max_guards} guards`);
  const steps = readSteps(ctx, owner, p.steps);
  if (!steps.ok) return steps;
  const guards = readGuards(ctx, owner, p.guards, steps.value);
  if (!guards.ok) return guards;
  const plan: Plan = {
    id: before?.id ?? ctx.peek('plan'),
    owner,
    version: (before?.version ?? 0) + 1,
    valid_until_day: p.valid_until_day,
    min_cash: BigInt(p.min_cash),
    steps: steps.value,
    guards: guards.value,
  };
  return accept({ who: who.value, what: plan });
}

function dropPlan(ctx: Ctx, owner: string): void {
  resolveTasks(ctx, owner);
  cancelPlan(ctx, owner, todayOf(ctx));
}

interface Answer { task: Readonly<Task>; choice: string }
function checkAnswer(ctx: ReadCtx, { person_id, payload: { task_id, choice } }: Command<Static<typeof AnswerBody>>): Checked<Answer> {
  const task = ctx.state.plans.tasks[task_id];
  if (!task || task.person !== person_id) return refuse('NOT_FOUND', `no task ${task_id}`);
  if (task.outcome === 'expired') return refuse('DEADLINE_PASSED', 'the time to answer is over');
  if (task.status === 'closed') return refuse('INVALID_STATE', `the task is closed: ${task.outcome}`);
  if (!task.options.includes(choice)) return refuse('RULE_VIOLATION', `answer with one of ${task.options.join(', ')}`);
  return accept({ task, choice });
}
function answer(ctx: Ctx, { task, choice }: Answer): void {
  const { id, owner, person, cause, worst } = task;
  const reason = speaksFor(ctx.state, owner) !== person ? 'authority' : choice === 'cancel' && ctx.state.plans.seats[owner]?.next ? 'new_plan' : null;
  if (reason) {
    closeTask(ctx, id, 'rejected', { choice, reason });
    ask(ctx, owner, Number(cause.split(':')[1]), worst ?? 0n);
    return;
  }
  closeTask(ctx, id, 'answered', { choice });
  if (choice === 'cancel') dropPlan(ctx, owner);
  if (choice === 'fallback' || choice === 'resume') {
    setSubstitute(ctx, owner, choice === 'fallback');
    carryOut(ctx, owner);
  }
  managerSeen(ctx, owner);
}

export const plans: Flow = {
  name: 'plans',
  occurrences: {
    // Contracts end by themselves: the last shift plans no other, and a day with notice is not planned.
    'day.expire': (ctx) => {
      const over = Object.values(ctx.state.market.orders).filter((o) => o.expires_at <= ctx.now);
      closeOrders(ctx, over.map((o) => o.id), 'expired');
    },
    'plan.open': (ctx) => {
      const today = todayOf(ctx);
      closeDays(ctx, today);
      dropTasks(ctx, today);
      // Owners without a plan: the substitute plan fills this place (E3, wave 2).
      for (const owner of seatedOwners(ctx)) openPlan(ctx, owner, today);
      townDay(ctx);
    },
    'guard.check': (ctx) => {
      for (const owner of seatedOwners(ctx)) {
        const plan = ctx.state.plans.seats[owner]?.current;
        if (!plan || !isActive(ctx, owner)) continue;
        checkGuards(ctx, owner, plan.guards);
        carryOut(ctx, owner);
      }
    },
    'task.deadline': (ctx, occ) => expireTask(ctx, occ.ref as string, occ.key.no),
  },
  commands: {
    'plan.set': defineCommand(SetBody, {
      budget: 'action',
      check: checkSet,
      run(ctx, { who, what }) {
        setPlan(ctx, what);
        managerSeen(ctx, who.owner);
      },
    }),
    'plan.cancel': defineCommand(CancelBody, {
      budget: 'action',
      check(ctx, { person_id, payload }): Checked<string> {
        const who = actFor(ctx, person_id, payload.owner);
        if (!who.ok) return who;
        const { owner } = who.value;
        const seat = ctx.state.plans.seats[owner];
        return seat?.current || seat?.next ? accept(owner) : refuse('NOT_FOUND', `${owner} has no plan`);
      },
      run(ctx, owner) {
        dropPlan(ctx, owner);
        managerSeen(ctx, owner);
      },
    }),
    'task.answer': defineCommand(AnswerBody, { budget: 'action', check: checkAnswer, run: answer }),
  },
};
