// Jobs, applications, the hourly matching, shifts and wages (time.md §5, §8 and §9; economy §5).
import { compareId, DAYS_PER_SEASON, EntityIdString, MINUTES_PER_DAY, MoneyString, tiebreakKey, toGameTime } from '@ai-nation/core';
import { matchJobs, reserveFromFunds, shiftWage, workableSlots, type Applicant, type Commitment, type Job } from '@ai-nation/rules';
import { Type, type Static } from '@sinclair/typebox';
import { accept, defineCommand, refuse, type Checked, type Command, type Ctx, type Flow, type ReadCtx } from '../kernel/module.ts';
import type { Application, Contract, JobWish, Shift } from '../kernel/slices/labor.ts';
import {
  closeJob,
  cutShift,
  fundsOf,
  hire,
  lastDay,
  openJob,
  planShift,
  setApplications,
  setCapacity,
  shiftId,
  speaksFor,
  startShift,
  WAGE_DAYS,
  wageToHold,
  type NewJob,
} from '../state/labor.ts';
import { managerSeen } from '../state/orgs.ts';
import { mayOffer, mayWork, medianOf } from './shared/authority.ts';
import { contractOf, endWork, follow, shiftOf, shiftsOf, skipShift } from './shared/labor.ts';
import { beginWork, finishShift } from './shared/work.ts';

/** Limits of one offer. No rule of the economy: they keep a single command from planning without end. */
const MAX_OPENINGS = 100;
const MAX_DAYS = DAYS_PER_SEASON;
const MAX_DAYS_AHEAD = 14;

const exact = { additionalProperties: false };
const WorkName = Type.String({ pattern: '^[a-z][a-z0-9_]{0,31}$' });
const DayMinute = Type.Integer({ minimum: 0, maximum: MINUTES_PER_DAY - 1 });

const OfferBody = Type.Object(
  {
    /** Default: the person. */
    employer: Type.Optional(EntityIdString),
    /** Only for the town, which then takes the work and the wage from its programme. */
    programme_id: Type.Optional(EntityIdString),
    work: Type.Optional(WorkName),
    hourly_wage: Type.Optional(MoneyString),
    start_day: Type.Integer({ minimum: 0 }),
    start_minute: DayMinute,
    slots: Type.Integer({ minimum: 1 }),
    days: Type.Integer({ minimum: 1, maximum: MAX_DAYS }),
    openings: Type.Integer({ minimum: 1, maximum: MAX_OPENINGS }),
  },
  exact,
);
const Wish = Type.Object(
  {
    work: Type.Optional(WorkName),
    employer: Type.Optional(EntityIdString),
    min_hourly_wage: Type.Optional(MoneyString),
    start_between: Type.Optional(Type.Tuple([DayMinute, DayMinute])),
  },
  exact,
);
const ApplyBody = Type.Object(
  { applications: Type.Array(Type.Union([Type.Object({ job_id: EntityIdString }, exact), Type.Object({ wish: Wish }, exact)]), { minItems: 1 }) },
  exact,
);
const JobBody = Type.Object({ job_id: EntityIdString }, exact);
const ContractBody = Type.Object({ contract_id: EntityIdString }, exact);

const today = (ctx: ReadCtx): number => toGameTime(ctx.now).day;
const startOf = (job: Job): number => job.start_day * MINUTES_PER_DAY + job.start_minute;

function fits(w: JobWish, { job, work }: { job: Job; work: string }): boolean {
  return (
    (w.work === null || w.work === work) &&
    (w.employer === null || w.employer === job.employer) &&
    (w.min_hourly_wage === null || job.hourly_wage >= w.min_hourly_wage) &&
    (w.start_between === null || (job.start_minute >= w.start_between[0] && job.start_minute <= w.start_between[1]))
  );
}

/** What the person has to do already, from the shifts at work now to the last day of every contract. */
function commitmentsOf(ctx: ReadCtx, person: string, day: number, shifts: Shift[]): Commitment[] {
  const { slot_minutes } = ctx.rules.economy.labor;
  const out: Commitment[] = shifts.map((s) => ({
    start: s.start, end: s.end, slots: s.slots, place: contractOf(ctx, s.contract_id).place,
  }));
  for (const id of ctx.derived.labor.contracts_of[person] ?? []) {
    const c = contractOf(ctx, id);
    // Without a shift for today, that of today is over or was dropped.
    for (let d = Math.max(c.first_day, day + 1); d < lastDay(c); d++) {
      if (ctx.state.labor.shifts[shiftId(id, d)]) continue;
      const start = d * MINUTES_PER_DAY + c.start_minute;
      out.push({ start, end: start + c.slots * slot_minutes, slots: c.slots, place: c.place });
    }
  }
  const worked = workedToday(ctx, person, day);
  // It only takes slots; the first minute of the day is over at every matching.
  if (worked > 0) out.push({ start: day * MINUTES_PER_DAY, end: day * MINUTES_PER_DAY + 1, slots: worked, place: null });
  return out;
}
function workedToday({ state: { labor } }: ReadCtx, person: string, day: number): number {
  return labor.day === day ? (labor.worked[person] ?? 0) : 0;
}

/** Wages of the last 7 days and of the shifts up to today that are not paid yet. */
function incomeOf(ctx: ReadCtx, person: string, day: number, shifts: Shift[]): bigint {
  let sum = 0n;
  for (const wage of Object.values(ctx.state.labor.wages7[person] ?? {})) sum += wage;
  for (const s of shifts) {
    if (s.day > day) continue;
    sum += shiftWage(contractOf(ctx, s.contract_id).hourly_wage, s.slots, ctx.rules.economy.labor.slots_per_hour).wage;
  }
  return sum;
}

function applicantOf(ctx: ReadCtx, person_id: string, day: number, median: () => bigint): Applicant {
  const { applications, capacity, previous_employer, jobs } = ctx.state.labor;
  const shifts = shiftsOf(ctx, person_id);
  const offers = Object.values(jobs).filter((o) => mayWork(ctx, person_id, o.job, median).ok);
  const relief = ctx.state.relief.today;
  return {
    person_id,
    applications: (applications[person_id] ?? []).map((a) =>
      offers.filter((o) => ('job_id' in a ? o.id === a.job_id : fits(a.wish, o))).map((o) => o.id),
    ),
    previous_employer: previous_employer[person_id] ?? null,
    capacity_slots: capacity[person_id] ?? ctx.rules.economy.labor.slots_per_day,
    commitments: commitmentsOf(ctx, person_id, day, shifts),
    relieved: relief?.day === day && relief.eligible.includes(person_id),
    assigned_today: shifts.some((s) => s.day === day) || workedToday(ctx, person_id, day) > 0,
    income: incomeOf(ctx, person_id, day, shifts),
  };
}

/** Offers that nobody can take any more. */
function closeOldJobs(ctx: Ctx): void {
  const minimum = ctx.state.gov.values?.minimum_hourly_wage ?? null;
  for (const id of Object.keys(ctx.state.labor.jobs).sort(compareId)) {
    const { job } = ctx.state.labor.jobs[id] as { job: Job };
    const org = ctx.state.orgs.orgs[job.employer];
    if (startOf(job) < ctx.now) closeJob(ctx, id, 'started');
    else if (org && org.status !== 'active') closeJob(ctx, id, 'employer_gone');
    else if (minimum !== null && job.hourly_wage < minimum) closeJob(ctx, id, 'below_minimum_wage');
  }
}

function match(ctx: Ctx): void {
  closeOldJobs(ctx);
  const own = ctx.state.labor;
  const jobs = Object.keys(own.jobs).sort(compareId).map((id) => (own.jobs[id] as { job: Job }).job);
  const persons = Object.keys(own.applications).sort(compareId);
  if (jobs.length === 0 || persons.length === 0) return;
  const day = today(ctx);
  const window = `labor.batch:${ctx.now}`;
  const median = medianOf(ctx);
  const lot = (id: string, person: string): string => tiebreakKey(ctx.state.world.seed, id, 'job_match', person, 0);
  const { assignments } = matchJobs(
    {
      jobs,
      applicants: persons.map((id) => applicantOf(ctx, id, day, median)),
      now: ctx.now,
      can_reserve: reserveFromFunds(new Map(jobs.map((j) => [j.payer, fundsOf(ctx, j.payer)]))),
      lots: { person: (id) => lot(window, id), job: (id, job_id) => lot(`${window}:${job_id}`, id) },
    },
    ctx.rules,
  );
  for (const a of assignments) {
    const c = hire(ctx, a.job_id, a.person_id, a);
    planShift(ctx, c, c.first_day, true);
  }
  for (const { job_id } of jobs) {
    const { job } = ctx.state.labor.jobs[job_id] as { job: Job };
    if (job.filled >= job.openings) closeJob(ctx, job_id, 'filled');
  }
}

/** The earlier shifts of the day are kept; the later ones become shorter or do not take place (time.md §8). */
function fitToday(ctx: Ctx, person: string, day: number, limit: number): void {
  let left = limit;
  for (const s of shiftsOf(ctx, person)) {
    if (s.day !== day) continue;
    if (left === 0) skipShift(ctx, s, 'hunger');
    else if (s.slots > left) cutShift(ctx, s, left, 'hunger');
    left = Math.max(0, left - s.slots);
  }
}

function checkOffer(ctx: ReadCtx, { person_id, payload: p }: Command<Static<typeof OfferBody>>): Checked<NewJob> {
  const { labor } = ctx.rules.economy;
  const employer = p.employer ?? person_id;
  const { town } = ctx.state.gov;
  const org = ctx.state.orgs.orgs[employer];
  if (employer !== person_id && !org && town?.id !== employer) return refuse('NOT_FOUND', `no employer ${employer}`);
  if (speaksFor(ctx.state, employer) !== person_id) return refuse('FORBIDDEN', `not the one who decides for ${employer}`);
  if (org && org.status !== 'active') return refuse('INVALID_STATE', `${employer} is being closed`);

  let { work, hourly_wage } = p;
  let payer = ctx.ledger.accountOf(employer);
  const public_works = town?.id === employer;
  if (public_works) {
    const programme = ctx.state.gov.programmes[p.programme_id ?? ''];
    if (programme?.body.kind !== 'public_works' || programme.hold === null) {
      return refuse('NOT_FOUND', 'the town offers work only out of a programme of public works');
    }
    if (work !== undefined || hourly_wage !== undefined) return refuse('RULE_VIOLATION', 'the programme sets the work and the wage');
    if (p.start_day < programme.from_day || p.start_day + p.days - 1 > programme.until_day) {
      return refuse('RULE_VIOLATION', 'outside of the days of the programme');
    }
    work = programme.body.work;
    hourly_wage = `${programme.body.hourly_wage}`;
    payer = programme.hold;
  } else if (p.programme_id !== undefined) return refuse('RULE_VIOLATION', 'only the town has programmes');
  if (work === undefined || hourly_wage === undefined) return refuse('SCHEMA_INVALID', 'work and hourly_wage are missing');
  if (payer === undefined) return refuse('INVALID_STATE', `${employer} has no account`);

  const wage = BigInt(hourly_wage);
  const minimum = ctx.state.gov.values?.minimum_hourly_wage ?? 1n;
  if (wage < 1n || wage < minimum) return refuse('RULE_VIOLATION', 'the wage is below the minimum');
  const high = org && mayOffer(ctx, org, wage, medianOf(ctx));
  if (high && !high.ok) return high;
  if (!labor.shift_slot_choices.includes(p.slots)) return refuse('RULE_VIOLATION', `a shift has ${labor.shift_slot_choices.join(', ')} slots`);
  if (p.start_minute % labor.slot_minutes !== 0) return refuse('RULE_VIOLATION', `shifts start every ${labor.slot_minutes} minutes`);
  if (p.start_day * MINUTES_PER_DAY + p.start_minute <= ctx.now) return refuse('DEADLINE_PASSED', 'the start is over');
  if (p.start_day > today(ctx) + MAX_DAYS_AHEAD) return refuse('RULE_VIOLATION', `at most ${MAX_DAYS_AHEAD} days ahead`);
  return accept({
    job: {
      employer,
      payer,
      rule: public_works ? 'spread' : 'lottery',
      public_works,
      place: employer,
      hourly_wage: wage,
      slots: p.slots,
      openings: p.openings,
      start_day: p.start_day,
      days: p.days,
      start_minute: p.start_minute,
    },
    work,
    by: 'hand',
    origin: null,
  });
}

function checkApply(ctx: ReadCtx, { person_id, payload }: Command<Static<typeof ApplyBody>>): Checked<Application[]> {
  const max = ctx.rules.economy.labor.max_applications;
  if (payload.applications.length > max) return refuse('QUOTA_EXCEEDED', `at most ${max} applications`);
  const list: Application[] = [];
  const seen = new Set<string>();
  const median = medianOf(ctx);
  for (const a of payload.applications) {
    if ('wish' in a) {
      const { work = null, employer = null, min_hourly_wage: min, start_between = null } = a.wish;
      if (start_between && start_between[0] > start_between[1]) return refuse('RULE_VIOLATION', 'start_between is the wrong way round');
      list.push({ wish: { work, employer, min_hourly_wage: min === undefined ? null : BigInt(min), start_between } });
      continue;
    }
    const offer = ctx.state.labor.jobs[a.job_id];
    if (!offer) return refuse('NOT_FOUND', `no open job ${a.job_id}`);
    const may = mayWork(ctx, person_id, offer.job, median);
    if (!may.ok) return may;
    if (seen.has(a.job_id)) return refuse('RULE_VIOLATION', `${a.job_id} is there twice`);
    seen.add(a.job_id);
    list.push({ job_id: a.job_id });
  }
  return accept(list);
}

function checkEnd(ctx: ReadCtx, cmd: Command<Static<typeof ContractBody>>, may: (c: Contract) => boolean): Checked<Contract> {
  const c = ctx.state.labor.contracts[cmd.payload.contract_id];
  // The contract of somebody else is not there for those outside.
  if (!c || !may(c)) return refuse('NOT_FOUND', `no contract ${cmd.payload.contract_id}`);
  if (c.ends_day !== null) return refuse('INVALID_STATE', `${c.id} ends already`);
  return accept(c);
}

export const labor: Flow = {
  name: 'labor',
  checkRules: ({ time }) => {
    const days = time.proxy.income_window_days;
    if (days > WAGE_DAYS) throw new Error(`the income of ${days} days is asked for; wages are kept for ${WAGE_DAYS}`);
  },
  occurrences: {
    'labor.capacity': (ctx) => {
      const day = today(ctx);
      const full = ctx.rules.economy.labor.slots_per_day;
      const reduced = ctx.derived.people.ids
        .map((id): [string, number] => [id, workableSlots(ctx.state.people.persons[id]?.hunger ?? 0, ctx.rules.economy)])
        .filter(([, slots]) => slots < full);
      setCapacity(ctx, day, reduced);
      for (const [id, slots] of reduced) fitToday(ctx, id, day, slots);
    },
    'labor.batch': match,
    'shift.start': (ctx, occ) => {
      const s = shiftOf(ctx, occ.ref as string);
      const c = contractOf(ctx, s.contract_id);
      if (wageToHold(ctx, s) > fundsOf(ctx, c.payer)) {
        skipShift(ctx, s, 'no_funds', { done: occ.key.no });
        return;
      }
      startShift(ctx, s, occ.key.no);
      beginWork(ctx, s);
      follow(ctx, c, s.day);
    },
    'shift.end': (ctx, occ) => {
      const s = shiftOf(ctx, occ.ref as string);
      finishShift(ctx, s, s.slots, { done: occ.key.no });
    },
  },
  commands: {
    'job.offer': defineCommand(OfferBody, {
      budget: 'action',
      check: checkOffer,
      run: (ctx, offer, cmd) => {
        openJob(ctx, offer, cmd.person_id);
        managerSeen(ctx, offer.job.employer);
      },
    }),
    'job.withdraw': defineCommand(JobBody, {
      budget: 'action',
      check: (ctx, { person_id, payload }) => {
        const offer = ctx.state.labor.jobs[payload.job_id];
        if (!offer) return refuse('NOT_FOUND', `no open job ${payload.job_id}`);
        if (speaksFor(ctx.state, offer.job.employer) !== person_id) return refuse('FORBIDDEN', 'not your offer');
        return accept(offer.id);
      },
      run: (ctx, id, cmd) => {
        const { employer } = (ctx.state.labor.jobs[id] as { job: Job }).job;
        closeJob(ctx, id, 'withdrawn', cmd.person_id);
        managerSeen(ctx, employer);
      },
    }),
    'job.apply': defineCommand(ApplyBody, {
      budget: 'action',
      check: checkApply,
      run: (ctx, list, cmd) => setApplications(ctx, cmd.person_id, list),
    }),
    'job.unapply': defineCommand(Type.Object({}, exact), {
      budget: 'action',
      check: (ctx, { person_id }) =>
        ctx.state.labor.applications[person_id] ? accept(null) : refuse('INVALID_STATE', 'there is no application'),
      run: (ctx, _none, cmd) => setApplications(ctx, cmd.person_id, []),
    }),
    'job.quit': defineCommand(ContractBody, {
      budget: 'action',
      check: (ctx, cmd) => checkEnd(ctx, cmd, (c) => c.person === cmd.person_id),
      run: (ctx, c) => endWork(ctx, c, 'quit'),
    }),
    'job.dismiss': defineCommand(ContractBody, {
      budget: 'action',
      check: (ctx, cmd) => checkEnd(ctx, cmd, (c) => speaksFor(ctx.state, c.employer) === cmd.person_id),
      run: (ctx, c) => {
        endWork(ctx, c, 'dismissed');
        managerSeen(ctx, c.employer);
      },
    }),
  },
};
