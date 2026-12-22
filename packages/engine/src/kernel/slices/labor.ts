/** Jobs, applications, contracts, shifts and wages (economy §5, time.md §5 and §9). Owner: `labor`. */
import type { Job } from '@ai-nation/rules';
import type { By, Origin } from './common.ts';

/**
 * The numbers of the job are those of the rules; `Job` is what the matching takes. Nothing is held
 * for the open places: the wage of the first day is held when somebody is hired.
 */
export interface JobOffer {
  id: string;
  job: Job;
  /** Kind of work: `farm`, `bake`, `quarry`, `construct`, … */
  work: string;
  opened_at: number;
  by: By;
  origin: Origin | null;
}

export interface JobWish {
  work: string | null;
  employer: string | null;
  min_hourly_wage: bigint | null;
  /** Start of the shift, minute of the day, both ends included. */
  start_between: [number, number] | null;
}
export type Application = { job_id: string } | { wish: JobWish };

export interface Contract {
  id: string;
  person: string;
  employer: string;
  job_id: string;
  work: string;
  place: string;
  /** Account or hold that pays. */
  payer: string;
  hourly_wage: bigint;
  slots: number;
  start_minute: number;
  first_day: number;
  /** First day without work. */
  until_day: number;
  public_works: boolean;
  by: By;
  /** Notice was given: the last shift is before that day. */
  ends_day: number | null;
  /** The plan step of the job. Each shift counts for its own day. */
  origin: Origin | null;
}

export interface Shift {
  /** `<contract>:<day>`: a contract has one shift a day. */
  id: string;
  contract_id: string;
  person: string;
  day: number;
  /** Game minutes, [start, end). */
  start: number;
  end: number;
  /** Fewer than in the contract when the person is too hungry. */
  slots: number;
  /** `ended` only within the transaction of its end, until the wage is paid. */
  status: 'planned' | 'working' | 'ended';
  /** The planned `shift.start`, then the planned `shift.end`. */
  no: number;
  /** Null: not held yet (from the second day on, until the start), or there is no wage. */
  wage_hold: string | null;
  origin: Origin | null;
}

export interface UnpaidWage {
  contract_id: string;
  person: string;
  employer: string;
  day: number;
  amount: bigint;
}

export interface LaborSlice {
  jobs: Record<string, JobOffer>;
  /** Person -> at most 3, best first. */
  applications: Record<string, Application[]>;
  contracts: Record<string, Contract>;
  shifts: Record<string, Shift>;
  /** Shift -> what the employer still owes. */
  unpaid: Record<string, UnpaidWage>;
  /** The day that `capacity` and `worked` are about. */
  day: number;
  /** Person -> slots of today, after hunger. No entry = a full day. */
  capacity: Record<string, number>;
  /** Person -> slots of the shifts of today that are over. */
  worked: Record<string, number>;
  /** Slots of a full day, as in the rules when somebody was last hired. */
  full_day: number | null;
  /** Person -> day -> wages before tax, for the last 7 days. */
  wages7: Record<string, Record<string, bigint>>;
  /** Day -> wage per hour (in decimal) -> slots of work that was paid at it, for the last 7 days. */
  paid7: Record<string, Record<string, number>>;
  previous_employer: Record<string, string>;
}
export const emptyLabor = (): LaborSlice => ({
  jobs: {},
  applications: {},
  contracts: {},
  shifts: {},
  unpaid: {},
  day: 0,
  capacity: {},
  worked: {},
  full_day: null,
  wages7: {},
  paid7: {},
  previous_employer: {},
});

export interface LaborIndex {
  /** Person -> shifts in order of their start. */
  shifts_of: Record<string, string[]>;
  contracts_of: Record<string, string[]>;
  /** Employer -> contracts. */
  staff_of: Record<string, string[]>;
}
export const emptyLaborIndex = (): LaborIndex => ({ shifts_of: {}, contracts_of: {}, staff_of: {} });
