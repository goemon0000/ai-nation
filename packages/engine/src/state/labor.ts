// Jobs, applications, contracts, shifts and wages: every event that changes them
// (slice in kernel/slices/labor.ts).
import { compareId, compareStr, MINUTES_PER_DAY, toGameTime, type EventEnvelope } from '@ai-nation/core';
import { NAT, type LedgerOp } from '@ai-nation/ledger';
import { shiftWage, type Assignment, type PaidWork } from '@ai-nation/rules';
import type { CommonData } from '../kernel/apply.ts';
import { thaw } from '../kernel/data.ts';
import type { Ctx, ReadCtx, SchedRequest, StateModule } from '../kernel/module.ts';
import type { By } from '../kernel/slices/common.ts';
import {
  emptyLaborIndex,
  type Application,
  type Contract,
  type JobOffer,
  type JobWish,
  type LaborIndex,
  type LaborSlice,
  type Shift,
} from '../kernel/slices/labor.ts';
import { insertSorted, removeSorted } from '../kernel/sorted.ts';
import type { ShardState } from '../kernel/state.ts';

const START = 'shift.start';
const END = 'shift.end';
/** Days of wages that are kept: today and those before it. */
export const WAGE_DAYS = 7;

/** Money is a decimal string in an event. */
type Written<T> = { [K in keyof T]: T[K] extends bigint ? string : T[K] extends bigint | null ? string | null : T[K] };

export type CloseReason = 'filled' | 'started' | 'withdrawn' | 'below_minimum_wage' | 'employer_gone';
export type DropReason = 'hunger' | 'no_funds' | 'absent' | 'quit' | 'dismissed' | 'employer_gone';
export type NoticeBy = 'person' | 'employer';
/** `notice`: the last shift after a notice is over. The others take effect at once. */
export type EndReason = 'term' | 'notice' | 'quit' | 'dismissed' | 'employer_gone';

type JobData = Omit<JobOffer, 'job' | 'opened_at' | 'by'> & { job: Written<JobOffer['job']>; way: By; by: string | null };
interface JobClosed { job_id: string; employer: string; reason: CloseReason; by: string | null }
type WrittenApplication = { job_id: string } | { wish: Written<JobWish> };
interface Applied { person_id: string; list: WrittenApplication[] }
interface ContractMade {
  contract: Written<Omit<Contract, 'by' | 'ends_day'>> & { way: By };
  full_day: number;
  /** Why this person got this job; null when it was not a matching. */
  basis: { preference: number; rule: string; had_assignment: boolean; relief_priority: boolean; income: string; job_by_lot: boolean } | null;
}
type ShiftPlanned = Omit<Shift, 'status' | 'no'>;
interface ShiftRef { shift_id: string; contract_id: string; person: string; employer: string; day: number }
interface ShiftCut extends ShiftRef { slots: number; end: number; reason: 'hunger'; wage_hold: string | null }
interface ShiftDropped extends ShiftRef { reason: DropReason; /** Counts as income all the same. */ forgone: string }
interface ShiftStarted extends ShiftRef { wage_hold: string | null }
interface ShiftEnded extends ShiftRef { slots: number; worked: number; end: number }
interface WagePaid extends ShiftRef { worked: number; hourly_wage: string; gross: string; tax: string; net: string; unpaid: string; /** For the income of 7 days. */ counted: string }
/** `gross`: what is left of an unpaid wage and paid now. Nobody owes the rest any more. */
interface WageSettled { shift_id: string; person: string; employer: string; gross: string; tax: string; net: string }
interface NoticeGiven { contract_id: string; person: string; employer: string; by: NoticeBy; ends_day: number }
interface ContractEnded { contract_id: string; person: string; employer: string; reason: EndReason }
interface CapacitySet { day: number; reduced: [string, number][]; wages_from: number }

const data = <T>(event: EventEnvelope): T & CommonData => event.data as T & CommonData;

function find<T>(from: Readonly<Record<string, T>>, id: string): T {
  const x = from[id];
  if (x === undefined) throw new Error(`labor has no ${id}`);
  return x;
}
function addNew<T>(to: Record<string, T>, id: string, x: T): void {
  if (to[id] !== undefined) throw new Error(`${id} exists already`);
  to[id] = x;
}

/** The number of the occurrence that the event plans for `ref`, or null. */
function plannedNo(event: EventEnvelope, kind: string, ref: string): number | null {
  return data(event).sched?.add?.find((e) => e.kind === kind && e.ref === ref)?.no ?? null;
}

function countIncome(own: LaborSlice, person: string, day: number, amount: bigint): void {
  if (amount === 0n) return;
  const days = (own.wages7[person] ??= {});
  days[day] = (days[day] ?? 0n) + amount;
}

/** Applications to a job that is gone. */
function forgetJob(own: LaborSlice, person: string, job_id: string): void {
  const a = own.applications[person];
  if (!a) return;
  const list = a.filter((x) => !('job_id' in x && x.job_id === job_id));
  if (list.length === 0) delete own.applications[person];
  else own.applications[person] = list;
}

const byStart = (a: Shift, b: Shift): number => a.start - b.start || compareStr(a.id, b.id);
function put(index: Record<string, string[]>, key: string, id: string): void {
  insertSorted((index[key] ??= []), id, compareId);
}
function take(index: Record<string, string[]>, key: string, id: string): void {
  const list = index[key];
  if (!list) throw new Error(`${key} is not in the index`);
  removeSorted(list, id, compareId);
  if (list.length === 0) delete index[key];
}
function addShift(index: LaborIndex, s: Shift, state: Readonly<ShardState>): void {
  const of = (id: string): Shift => find(state.labor.shifts, id);
  insertSorted((index.shifts_of[s.person] ??= []), s.id, (a, b) => byStart(of(a), of(b)));
}
/** The shift is not in the state any more, so it is looked for by its name. */
function removeShift(index: LaborIndex, event: EventEnvelope): void {
  const { person, shift_id } = data<ShiftRef>(event);
  const left = (index.shifts_of[person] ?? []).filter((id) => id !== shift_id);
  if (left.length === 0) delete index.shifts_of[person];
  else index.shifts_of[person] = left;
}

export const labor: StateModule<'labor'> = {
  slice: 'labor',
  appliers: {
    'job.opened@1': (own, event) => {
      const { id, job, work, way, origin } = data<JobData>(event);
      const offer: JobOffer = {
        id,
        job: { ...thaw(job), hourly_wage: BigInt(job.hourly_wage) },
        work,
        opened_at: event.game_time,
        by: way,
        origin: thaw(origin),
      };
      addNew(own.jobs, id, offer);
    },
    'job.closed@1': (own, event) => {
      const { job_id } = data<JobClosed>(event);
      find(own.jobs, job_id);
      delete own.jobs[job_id];
      for (const person of Object.keys(own.applications)) forgetJob(own, person, job_id);
    },
    'job.applied@1': (own, event) => {
      const { person_id, list } = data<Applied>(event);
      if (list.length === 0) {
        delete own.applications[person_id];
        return;
      }
      own.applications[person_id] = list.map((a): Application => {
        if ('job_id' in a) return { job_id: a.job_id };
        const w = thaw(a.wish);
        return { wish: { ...w, min_hourly_wage: w.min_hourly_wage === null ? null : BigInt(w.min_hourly_wage) } };
      });
    },
    'job.not_matched@1': () => {},
    'contract.made@1': (own, event) => {
      const { contract, full_day } = data<ContractMade>(event);
      const { way, ...c } = thaw(contract);
      addNew(own.contracts, c.id, { ...c, hourly_wage: BigInt(c.hourly_wage), by: way, ends_day: null });
      own.full_day = full_day;
      const offer = find(own.jobs, c.job_id);
      offer.job = { ...offer.job, filled: offer.job.filled + 1 };
      forgetJob(own, c.person, c.job_id);
    },
    'shift.planned@1': (own, event) => {
      const { id, contract_id, person, day, start, end, slots, wage_hold, origin } = data<ShiftPlanned>(event);
      const no = plannedNo(event, START, id);
      if (no === null) throw new Error(`${id} has no start`);
      addNew(own.shifts, id, {
        id, contract_id, person, day, start, end, slots, status: 'planned', no, wage_hold, origin: thaw(origin),
      });
    },
    'shift.cut@1': (own, event) => {
      const d = data<ShiftCut>(event);
      const s = find(own.shifts, d.shift_id);
      s.slots = d.slots;
      s.end = d.end;
      s.wage_hold = d.wage_hold;
    },
    'shift.dropped@1': (own, event) => {
      const d = data<ShiftDropped>(event);
      find(own.shifts, d.shift_id);
      delete own.shifts[d.shift_id];
      countIncome(own, d.person, d.day, BigInt(d.forgone));
    },
    'shift.started@1': (own, event) => {
      const d = data<ShiftStarted>(event);
      const s = find(own.shifts, d.shift_id);
      const no = plannedNo(event, END, s.id);
      if (no === null) throw new Error(`${s.id} has no end`);
      s.status = 'working';
      s.no = no;
      s.wage_hold = d.wage_hold;
    },
    'shift.ended@1': (own, event) => {
      const d = data<ShiftEnded>(event);
      const s = find(own.shifts, d.shift_id);
      s.status = 'ended';
      s.end = d.end;
      // The shift of yesterday that ends today was work of yesterday.
      if (d.day !== toGameTime(event.game_time).day || d.worked === 0) return;
      if (own.day !== d.day) {
        own.day = d.day;
        own.worked = {};
      }
      own.worked[d.person] = (own.worked[d.person] ?? 0) + d.worked;
    },
    'wage.paid@1': (own, event) => {
      const d = data<WagePaid>(event);
      if (find(own.shifts, d.shift_id).status !== 'ended') throw new Error(`${d.shift_id} is not over`);
      delete own.shifts[d.shift_id];
      countIncome(own, d.person, d.day, BigInt(d.counted));
      if (BigInt(d.gross) > 0n) {
        const at = (own.paid7[d.day] ??= {});
        at[d.hourly_wage] = (at[d.hourly_wage] ?? 0) + d.worked;
      }
      own.previous_employer[d.person] = d.employer;
      const amount = BigInt(d.unpaid);
      if (amount > 0n) {
        addNew(own.unpaid, d.shift_id, { contract_id: d.contract_id, person: d.person, employer: d.employer, day: d.day, amount });
      }
    },
    'wage.settled@1': (own, event) => {
      const { shift_id } = data<WageSettled>(event);
      find(own.unpaid, shift_id);
      delete own.unpaid[shift_id];
    },
    'contract.notice@1': (own, event) => {
      const d = data<NoticeGiven>(event);
      find(own.contracts, d.contract_id).ends_day = d.ends_day;
    },
    'contract.ended@1': (own, event) => {
      const { contract_id } = data<ContractEnded>(event);
      find(own.contracts, contract_id);
      delete own.contracts[contract_id];
    },
    'labor.capacity_set@1': (own, event) => {
      const { day, reduced, wages_from } = data<CapacitySet>(event);
      own.day = day;
      own.worked = {};
      own.capacity = Object.fromEntries(reduced);
      for (const [person, days] of Object.entries(own.wages7)) {
        for (const d of Object.keys(days)) if (Number(d) < wages_from) delete days[d];
        if (Object.keys(days).length === 0) delete own.wages7[person];
      }
      for (const d of Object.keys(own.paid7)) if (Number(d) < wages_from) delete own.paid7[d];
    },
  },
  derive: (state) => {
    const index = emptyLaborIndex();
    const { contracts, shifts } = state.labor;
    for (const c of Object.values(contracts).sort((a, b) => compareId(a.id, b.id))) {
      (index.contracts_of[c.person] ??= []).push(c.id);
      (index.staff_of[c.employer] ??= []).push(c.id);
    }
    for (const s of Object.values(shifts).sort(byStart)) (index.shifts_of[s.person] ??= []).push(s.id);
    return index;
  },
  index: {
    'contract.made@1': (index, event) => {
      const { id, person, employer } = data<ContractMade>(event).contract;
      put(index.contracts_of, person, id);
      put(index.staff_of, employer, id);
    },
    'contract.ended@1': (index, event) => {
      const { contract_id, person, employer } = data<ContractEnded>(event);
      take(index.contracts_of, person, contract_id);
      take(index.staff_of, employer, contract_id);
    },
    'shift.planned@1': (index, event, state) => addShift(index, find(state.labor.shifts, data<ShiftPlanned>(event).id), state),
    'shift.dropped@1': (index, event) => removeShift(index, event),
    'wage.paid@1': (index, event) => removeShift(index, event),
  },
  refs: {
    [START]: (state, ref, no) => state.labor.shifts[ref]?.no === no && state.labor.shifts[ref].status === 'planned',
    [END]: (state, ref, no) => state.labor.shifts[ref]?.no === no && state.labor.shifts[ref].status === 'working',
  },
  invariants: (state) => [...brokenJobs(state), ...brokenContracts(state), ...brokenShifts(state), ...brokenIncome(state)],
};

function brokenJobs({ labor: own, people }: Readonly<ShardState>): string[] {
  const out: string[] = [];
  for (const [id, o] of Object.entries(own.jobs)) {
    if (o.id !== id || o.job.job_id !== id) out.push(`labor: ${o.id} is stored as ${id}`);
    if (o.job.filled >= o.job.openings) out.push(`labor: ${id} is full and still open`);
  }
  for (const [person, a] of Object.entries(own.applications)) {
    if (!people.persons[person]) out.push(`labor: an application of ${person}, who does not exist`);
    if (a.length < 1 || a.length > 3) out.push(`labor: ${person} has ${a.length} applications`);
    for (const x of a) if ('job_id' in x && !own.jobs[x.job_id]) out.push(`labor: ${person} applies for ${x.job_id}, which is closed`);
  }
  return out;
}

function brokenContracts({ labor: own, people }: Readonly<ShardState>): string[] {
  const out: string[] = [];
  const working = new Set(Object.values(own.shifts).map((s) => s.contract_id));
  for (const [id, c] of Object.entries(own.contracts)) {
    if (c.id !== id) out.push(`labor: ${c.id} is stored as ${id}`);
    if (!people.persons[c.person]) out.push(`labor: ${id} is with ${c.person}, who does not exist`);
    // Without a shift nothing would ever end it.
    if (!working.has(id)) out.push(`labor: ${id} has no shift left`);
  }
  return out;
}

function brokenShifts({ labor: own, ledger, schedule }: Readonly<ShardState>): string[] {
  const out: string[] = [];
  const last = new Map<string, Shift>();
  const today = new Map<string, number>();
  const perDay = new Map<string, number>();
  for (const s of Object.values(own.shifts).sort(byStart)) {
    const c = own.contracts[s.contract_id];
    if (!c || c.person !== s.person) out.push(`labor: ${s.id} has no contract`);
    // The name holds the contract and the day: two shifts of one contract on one day cannot both be there.
    if (own.shifts[shiftId(s.contract_id, s.day)] !== s) out.push(`labor: ${s.id} is not the shift of ${s.contract_id} on day ${s.day}`);
    if (c && (s.day < c.first_day || s.day >= lastDay(c))) out.push(`labor: ${s.id} is outside of its contract`);
    if (s.status === 'ended') out.push(`labor: ${s.id} is over and not paid`);
    if (s.slots < 1 || s.end <= s.start || toGameTime(s.start).day !== s.day) out.push(`labor: ${s.id} has the wrong time`);
    const before = last.get(s.person);
    if (before && before.end > s.start) out.push(`labor: ${before.id} and ${s.id} overlap`);
    if (!before || before.end < s.end) last.set(s.person, s);
    const e = schedule.entries[s.no];
    if (e?.ref !== s.id || e.kind !== (s.status === 'planned' ? START : END) || e.at !== (s.status === 'planned' ? s.start : s.end)) {
      out.push(`labor: ${s.id} is not planned`);
    }
    if (s.wage_hold !== null) {
      const h = ledger.holds[s.wage_hold];
      const acc = c && (ledger.holds[c.payer]?.acc ?? c.payer);
      if (!h || h.ref !== s.id || h.acc !== acc) out.push(`labor: ${s.wage_hold} does not hold the wage of ${s.id}`);
    }
    const key = `${s.person} on day ${s.day}`;
    perDay.set(key, (perDay.get(key) ?? 0) + s.slots);
    if (s.day === own.day) today.set(s.person, (today.get(s.person) ?? 0) + s.slots);
  }
  for (const [key, slots] of perDay) if (own.full_day !== null && slots > own.full_day) out.push(`labor: ${key} works ${slots} slots`);
  for (const person of new Set([...Object.keys(own.capacity), ...Object.keys(own.worked)])) {
    const slots = (today.get(person) ?? 0) + (own.worked[person] ?? 0);
    const limit = own.capacity[person] ?? own.full_day ?? slots;
    if (slots > limit) out.push(`labor: ${person} works ${slots} slots today and can do ${limit}`);
  }
  return out;
}

function brokenIncome({ labor: own }: Readonly<ShardState>): string[] {
  const out: string[] = [];
  for (const [person, days] of Object.entries(own.wages7)) {
    const n = Object.keys(days).length;
    if (n < 1 || n > WAGE_DAYS) out.push(`labor: ${person} has wages of ${n} days`);
  }
  const days = Object.keys(own.paid7).length;
  if (days > WAGE_DAYS) out.push(`labor: paid work of ${days} days`);
  for (const [day, at] of Object.entries(own.paid7)) {
    for (const [hourly, slots] of Object.entries(at)) if (slots < 1) out.push(`labor: ${slots} slots paid at ${hourly} on day ${day}`);
  }
  for (const [id, u] of Object.entries(own.unpaid)) if (u.amount <= 0n) out.push(`labor: ${id} is owed ${u.amount}`);
  return out;
}

/** Work that was paid in the last 7 days: what the median wage of the town is made of (organizations.md §6). */
export const paidWork = ({ labor: own }: Readonly<ShardState>): PaidWork[] =>
  Object.values(own.paid7).flatMap((at) => Object.entries(at).map(([hourly, slots]) => ({ hourly: BigInt(hourly), slots })));

export const shiftId = (contract_id: string, day: number): string => `${contract_id}:${day}`;

/** First day without a shift of the contract. */
export const lastDay = (c: Contract): number => (c.ends_day === null || c.ends_day > c.until_day ? c.until_day : c.ends_day);

/** Who acts for the employer now: the person, the manager of the business or the mayor; null = nobody. */
export function speaksFor(state: Readonly<ShardState>, employer: string): string | null {
  if (state.people.persons[employer]) return employer;
  const org = state.orgs.orgs[employer];
  if (org) return org.manager;
  if (state.gov.town?.id === employer) return state.gov.offices.mayor?.person ?? state.gov.offices.acting_mayor;
  return null;
}

/** The one who works and the one who acts for the employer. */
function between(ctx: ReadCtx, person: string, employer: string): string {
  const other = speaksFor(ctx.state, employer);
  return other === null || other === person ? `self:${person}` : `parties:${[person, other].sort(compareId).join(',')}`;
}

/** What the employer does is done in its name and not in the name of whoever decides for it. */
const asEmployer = (yes: boolean, employer: string) => (yes ? { actor: employer as ReturnType<Ctx['peek']> } : {});

const contractOf = (ctx: ReadCtx, s: Shift): Contract => find(ctx.state.labor.contracts, s.contract_id);
const wageOf = (ctx: ReadCtx, c: Contract, slots: number): bigint =>
  shiftWage(c.hourly_wage, slots, ctx.rules.economy.labor.slots_per_hour).wage;
const refOf = (s: Shift, c: Contract): ShiftRef => ({
  shift_id: s.id, contract_id: c.id, person: s.person, employer: c.employer, day: s.day,
});

/** What the payer (an account, or the hold of a budget) can still pay. */
export function fundsOf(ctx: ReadCtx, payer: string): bigint {
  if (!payer.startsWith('hld_')) return ctx.ledger.available(payer, NAT);
  const h = ctx.ledger.findHold(payer);
  return !h || h.closing ? 0n : h.left;
}

/** Holds the wage of a shift. Null when there is no wage. The caller has looked at the funds. */
function holdWage(ctx: ReadCtx, payer: string, amount: bigint, ref: string): { id: string; op: LedgerOp } | null {
  if (amount === 0n) return null;
  const id = ctx.peek('hld');
  const budget = payer.startsWith('hld_');
  const acc = budget ? ctx.ledger.hold(payer).acc : payer;
  const op: LedgerOp = { op: 'hold', id, acc, asset: NAT, amt: `${amount}`, purpose: 'wage', ref, ...(budget ? { parent: payer } : {}) };
  return { id, op };
}
const allocated = (hold: { id: string } | null) => (hold ? { alloc: [hold.id as ReturnType<Ctx['peek']>] } : {});

export type NewJob = Omit<JobOffer, 'id' | 'job' | 'opened_at'> & { job: Omit<JobOffer['job'], 'job_id' | 'filled'> };

/** `by` = the person who decided; null = nobody did (a plan or the substitute plan). */
export function openJob(ctx: Ctx, offer: NewJob, by: string | null): string {
  const id = ctx.peek('job');
  const { job, work, by: way, origin } = offer;
  ctx.emit({
    type: 'job.opened@1',
    visibility: 'public',
    data: { id, job: { ...job, job_id: id, filled: 0, hourly_wage: `${job.hourly_wage}` }, work, way, origin, by } satisfies JobData,
    alloc: [id],
    ...asEmployer(true, job.employer),
  });
  return id;
}

/** Contracts already made go on. */
export function closeJob(ctx: Ctx, job_id: string, reason: CloseReason, by: string | null = null): void {
  const { employer } = find(ctx.state.labor.jobs, job_id).job;
  ctx.emit({
    type: 'job.closed@1',
    visibility: 'public',
    data: { job_id, employer, reason, by } satisfies JobClosed,
    ...asEmployer(by !== null, employer),
  });
}

/** Takes the place of all applications the person had. An empty list takes them back. */
export function setApplications(ctx: Ctx, person_id: string, list: readonly Application[]): void {
  ctx.emit({
    type: 'job.applied@1',
    visibility: `self:${person_id}`,
    data: {
      person_id,
      list: list.map((a) =>
        'job_id' in a ? a : { wish: { ...a.wish, min_hourly_wage: a.wish.min_hourly_wage === null ? null : `${a.wish.min_hourly_wage}` } },
      ),
    } satisfies Applied,
  });
}

/** Why the person got none of these jobs, which are not matched again. */
export function tellUnmatched(ctx: Ctx, person_id: string, reasons: readonly { job_id: string; reason: string }[]): void {
  if (reasons.length === 0) return;
  ctx.emit({
    type: 'job.not_matched@1',
    visibility: `self:${person_id}`,
    data: { person_id, jobs: reasons.map(({ job_id, reason }) => ({ job_id, reason })) },
  });
}

/** Makes the contract. The first shift must follow in the same transaction. */
export function hire(ctx: Ctx, job_id: string, person: string, match: Assignment | null): Contract {
  const { job, work, by: way, origin } = find(ctx.state.labor.jobs, job_id);
  const id = ctx.peek('ctr');
  ctx.emit({
    type: 'contract.made@1',
    visibility: between(ctx, person, job.employer),
    data: {
      contract: {
        id,
        person,
        employer: job.employer,
        job_id,
        work,
        place: job.place,
        payer: job.payer,
        hourly_wage: `${job.hourly_wage}`,
        slots: job.slots,
        start_minute: job.start_minute,
        first_day: job.start_day,
        until_day: job.start_day + job.days,
        public_works: job.public_works,
        origin,
        way,
      },
      full_day: ctx.rules.economy.labor.slots_per_day,
      basis: match && {
        preference: match.preference,
        rule: match.rule,
        ...match.basis,
        income: `${match.basis.income}`,
        job_by_lot: match.job_by_lot,
      },
    } satisfies ContractMade,
    alloc: [id],
  });
  return find(ctx.state.labor.contracts, id);
}

/** `reserve`: hold the wage now (the first day) and not at the start of the shift. */
export function planShift(ctx: Ctx, c: Contract, day: number, reserve: boolean): void {
  const id = shiftId(c.id, day);
  const start = day * MINUTES_PER_DAY + c.start_minute;
  const hold = reserve ? holdWage(ctx, c.payer, wageOf(ctx, c, c.slots), id) : null;
  ctx.emit({
    type: 'shift.planned@1',
    visibility: between(ctx, c.person, c.employer),
    data: {
      id,
      contract_id: c.id,
      person: c.person,
      day,
      start,
      end: start + c.slots * ctx.rules.economy.labor.slot_minutes,
      slots: c.slots,
      wage_hold: hold?.id ?? null,
      origin: c.origin && { ...c.origin, day },
    } satisfies ShiftPlanned,
    ...allocated(hold),
    ledger: hold ? [hold.op] : [],
    sched: { add: [{ at: start, kind: START, ref: id }] },
  });
}

/** Makes a planned shift shorter; what is held for the rest goes back. */
export function cutShift(ctx: Ctx, s: Shift, slots: number, reason: ShiftCut['reason']): void {
  if (s.status !== 'planned' || slots < 1 || slots >= s.slots) throw new Error(`${s.id} cannot be cut to ${slots}`);
  const c = contractOf(ctx, s);
  const wage = wageOf(ctx, c, slots);
  const over = s.wage_hold === null ? 0n : ctx.ledger.holdLeft(s.wage_hold) - wage;
  ctx.emit({
    type: 'shift.cut@1',
    visibility: between(ctx, s.person, c.employer),
    data: {
      ...refOf(s, c),
      slots,
      end: s.start + slots * ctx.rules.economy.labor.slot_minutes,
      reason,
      wage_hold: wage === 0n ? null : s.wage_hold,
    } satisfies ShiftCut,
    ledger: over > 0n ? [{ op: 'release', hold: s.wage_hold as string, amt: `${over}` }] : [],
  });
}

/**
 * A planned shift that does not take place. `sched` is `done` when this is its start, otherwise
 * the start is cancelled. `absent` = the person could have worked: it counts as income all the same.
 */
export function dropShift(ctx: Ctx, s: Shift, reason: DropReason, sched: SchedRequest = { cancel: [s.no] }): void {
  if (s.status !== 'planned') throw new Error(`${s.id} has begun`);
  const c = contractOf(ctx, s);
  ctx.emit({
    type: 'shift.dropped@1',
    visibility: between(ctx, s.person, c.employer),
    data: { ...refOf(s, c), reason, forgone: reason === 'absent' ? `${wageOf(ctx, c, s.slots)}` : '0' } satisfies ShiftDropped,
    ledger: s.wage_hold === null ? [] : [{ op: 'close', hold: s.wage_hold }],
    sched,
    ...asEmployer(reason === 'dismissed', c.employer),
  });
}

/** Wage that has to be held at the start: 0 when it is held already. */
export const wageToHold = (ctx: ReadCtx, s: Shift): bigint => (s.wage_hold === null ? wageOf(ctx, contractOf(ctx, s), s.slots) : 0n);

/** Takes the hold of the first day as it is; for the other days the wage is held now. */
export function startShift(ctx: Ctx, s: Shift, done: number): void {
  const c = contractOf(ctx, s);
  const hold = holdWage(ctx, c.payer, wageToHold(ctx, s), s.id);
  ctx.emit({
    type: 'shift.started@1',
    visibility: between(ctx, s.person, c.employer),
    data: { ...refOf(s, c), wage_hold: hold?.id ?? s.wage_hold } satisfies ShiftStarted,
    ...allocated(hold),
    ledger: hold ? [hold.op] : [],
    sched: { done, add: [{ at: s.end, kind: END, ref: s.id }] },
  });
}

/**
 * The work is over; `worked` is less than the shift when the person left early (then `sched`
 * cancels the planned end). `payWage` must follow in the same transaction.
 */
export function endShift(ctx: Ctx, s: Shift, worked: number, sched: SchedRequest): void {
  if (s.status !== 'working' || worked < 0 || worked > s.slots) throw new Error(`${s.id} cannot end with ${worked} slots`);
  const c = contractOf(ctx, s);
  ctx.emit({
    type: 'shift.ended@1',
    visibility: between(ctx, s.person, c.employer),
    data: { ...refOf(s, c), slots: s.slots, worked, end: ctx.now } satisfies ShiftEnded,
    sched,
  });
}

/**
 * Pays what was worked out of the hold, `tax` of it to the town, gives the rest of the hold back
 * and forgets the shift. What the hold does not cover is written down as unpaid.
 */
export function payWage(ctx: Ctx, s: Shift, worked: number, taxOf: (paid: bigint) => { tax: bigint; town: string | null }): void {
  const c = contractOf(ctx, s);
  const due = wageOf(ctx, c, worked);
  const held = s.wage_hold === null ? 0n : ctx.ledger.holdLeft(s.wage_hold);
  const gross = due < held ? due : held;
  const { tax, town } = taxOf(gross);
  const net = gross - tax;
  const legs: [string, string][] = [];
  if (net > 0n) legs.push([personAcc(ctx, s.person), `${net}`]);
  if (tax > 0n) legs.push([town as string, `${tax}`]);
  const ledger: LedgerOp[] = [];
  if (legs.length > 0) ledger.push({ op: 'use', hold: s.wage_hold as string, legs });
  if (held > gross) ledger.push({ op: 'close', hold: s.wage_hold as string });
  ctx.emit({
    type: 'wage.paid@1',
    visibility: between(ctx, s.person, c.employer),
    data: {
      ...refOf(s, c),
      worked,
      hourly_wage: `${c.hourly_wage}`,
      gross: `${gross}`,
      tax: `${tax}`,
      net: `${net}`,
      unpaid: `${due - gross}`,
      // Leaving early does not make somebody poorer in the order of the matching (time.md §5.3).
      counted: `${wageOf(ctx, c, s.slots)}`,
    } satisfies WagePaid,
    ledger,
  });
}

/** Pays `gross` of a wage that is still owed, `tax` of it to the town, and forgets the rest. */
export function settleUnpaid(ctx: Ctx, shift_id: string, from: string, gross: bigint, { tax, town }: { tax: bigint; town: string | null }): void {
  const { person, employer } = find(ctx.state.labor.unpaid, shift_id);
  const net = gross - tax;
  const legs: [string, string][] = [[from, `-${gross}`]];
  if (net > 0n) legs.push([personAcc(ctx, person), `${net}`]);
  if (tax > 0n) legs.push([town as string, `${tax}`]);
  ctx.emit({
    type: 'wage.settled@1',
    visibility: between(ctx, person, employer),
    data: { shift_id, person, employer, gross: `${gross}`, tax: `${tax}`, net: `${net}` } satisfies WageSettled,
    ...(gross > 0n ? { ledger: [{ op: 'post', asset: NAT, legs }] } : {}),
  });
}

function personAcc(ctx: ReadCtx, person: string): string {
  const p = ctx.state.people.persons[person];
  if (!p) throw new Error(`no person ${person}`);
  return p.acc;
}

/** The contract ends with the shift that is being worked; no new shift from `ends_day` on. */
export function giveNotice(ctx: Ctx, c: Contract, by: NoticeBy, ends_day: number): void {
  ctx.emit({
    type: 'contract.notice@1',
    visibility: between(ctx, c.person, c.employer),
    data: { contract_id: c.id, person: c.person, employer: c.employer, by, ends_day } satisfies NoticeGiven,
    ...asEmployer(by === 'employer', c.employer),
  });
}

/** Only when it has no shift left. */
export function endContract(ctx: Ctx, c: Contract, reason: EndReason): void {
  ctx.emit({
    type: 'contract.ended@1',
    visibility: between(ctx, c.person, c.employer),
    data: { contract_id: c.id, person: c.person, employer: c.employer, reason } satisfies ContractEnded,
    ...asEmployer(reason === 'dismissed', c.employer),
  });
}

/** The slots of the new day of everybody who cannot do a full day; wages of more than 7 days ago go. */
export function setCapacity(ctx: Ctx, day: number, reduced: [string, number][]): void {
  const own = ctx.state.labor;
  const wages_from = day - ctx.rules.time.proxy.income_window_days + 1;
  // A day with paid work is a day with wages as well.
  const old = Object.values(own.wages7).some((days) => Object.keys(days).some((d) => Number(d) < wages_from));
  if (!old && reduced.length === 0 && Object.keys(own.capacity).length === 0 && Object.keys(own.worked).length === 0) return;
  ctx.emit({ type: 'labor.capacity_set@1', visibility: 'admin', data: { day, reduced, wages_from } satisfies CapacitySet });
}
