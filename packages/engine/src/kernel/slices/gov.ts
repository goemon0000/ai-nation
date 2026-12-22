/** The town: offices, laws, programmes with a budget, bills (authority.md, economy §10 and §11). Owner: `gov`. */
import type { EconomyRules } from '@ai-nation/rules';

export interface Town {
  id: string;
  name: string;
  acc: string;
  /** Money on the account of the town kept for people who come later; null = all given out. */
  newcomer_hold: string | null;
}

export interface Term {
  person: string;
  from_day: number;
  /** First day without the office. */
  until_day: number;
  /** Uptime of the last act in the office. Absence is found with it. */
  seen_ms: number;
  /** Votes in a row that closed without this member. */
  missed: number;
}

export interface Offices {
  mayor: Term | null;
  /** Goes on with the budgets already voted while the mayor is missing. */
  acting_mayor: string | null;
  council: Term[];
  speaker: string | null;
}

/** What is in force until another law replaces it. */
export interface LawValues {
  income_tax_bp: number;
  sales_tax_bp: number;
  /** Null = none. */
  minimum_hourly_wage: bigint | null;
  rent_per_parcel_season: bigint;
  reserve_release: EconomyRules['initial_laws']['reserve_release'] | null;
}
export type LawTopic = keyof LawValues;
export type LawChange = { [K in LawTopic]: { topic: K; value: LawValues[K] } }[LawTopic];

/** Voted, and waiting for 00:00 of its day. */
export interface ComingLaw {
  id: string;
  change: LawChange;
  effective_day: number;
}

/** What the town does for some time and out of a budget. */
export type ProgrammeBody =
  | { kind: 'food_subsidy'; min_hunger: number; max_cash: bigint | null; per_person_day: bigint }
  | { kind: 'reserve_release'; kg_per_day: number; min_price: bigint | null }
  | { kind: 'reserve_purchase'; kg_per_day: number; max_price: bigint }
  | { kind: 'public_works'; work: string; hourly_wage: bigint };

export interface Programme {
  id: string;
  body: ProgrammeBody;
  /** `default` = the works of a season for which nothing was voted; `decree` = by the mayor alone. */
  by: 'council' | 'decree' | 'default';
  bill_id: string | null;
  from_day: number;
  /** Last day. */
  until_day: number;
  /** The parent hold with the money left; null = costs no money. */
  hold: string | null;
}

export type BillBody =
  | { kind: 'law'; change: LawChange }
  | { kind: 'programme'; body: ProgrammeBody; from_day: number; until_day: number; amount: bigint }
  | { kind: 'stop_programme'; programme_id: string }
  /** The council looks at what the mayor decided alone. */
  | { kind: 'approve_decree'; programme_id: string }
  | { kind: 'no_confidence'; person: string }
  | { kind: 'elect_speaker' };

export interface Bill {
  id: string;
  /** Null = opened by the engine. */
  proposer: string | null;
  body: BillBody;
  /** `tie`: waits for the speaker. */
  status: 'debate' | 'voting' | 'tie';
  urgent: boolean;
  /** 2 = opened again for want of votes. */
  round: 1 | 2;
  opened_at: number;
  /** Not allowed to vote on this one, and not counted. */
  excluded: string[];
  /** Sealed until the vote closes: nothing may show them before. Member -> `yes`, `no`, `abstain` or a person. */
  votes: Record<string, string>;
  /** Number of the entry that ends the status: an uptime entry, then the planned `gov.deadline`. */
  deadline_no: number;
}

export interface GovSlice {
  /** Null only before the genesis. */
  town: Town | null;
  offices: Offices;
  /** Null only before the genesis. */
  values: LawValues | null;
  /** Topic -> the law that set the value in force, and its first day. No entry = as at the genesis. */
  in_force: Partial<Record<LawTopic, { id: string; since_day: number }>>;
  coming: Record<string, ComingLaw>;
  programmes: Record<string, Programme>;
  /** Open bills only. */
  bills: Record<string, Bill>;
  /** What was voted down (`law:sales_tax_bp`, `programme:public_works`, `stop:law_…`) -> first day it may be proposed again. */
  barred: Record<string, number>;
}
export const emptyGov = (): GovSlice => ({
  town: null,
  offices: { mayor: null, acting_mayor: null, council: [], speaker: null },
  values: null,
  in_force: {},
  coming: {},
  programmes: {},
  bills: {},
  barred: {},
});
