/** Businesses, their shares, managers and meetings (organizations.md). Owner: `orgs`. */

export type OrgKind = 'farm' | 'bakery' | 'quarry';

export interface Org {
  id: string;
  name: string;
  kind: OrgKind;
  acc: string;
  /** `liquidating`: it only ends what it began. `closed`: nothing is left but the record. */
  status: 'active' | 'liquidating' | 'closed';
  manager: string | null;
  /** Holder (a person or the town) -> number of shares. No zero entries. */
  shares: Record<string, number>;
  /** Part of the profit that is paid out this season; null = the default of the rules. */
  payout_bp: number | null;
  /** Counts from the next season. */
  payout_next_bp: number | null;
  /** Limit on the pay of the manager, set by a meeting; null = none was set. */
  manager_pay_cap: bigint | null;
  /** Shares on the first day of the season: who gets the payout. */
  payees: Record<string, number>;
  /** High wages and wages for people close to the manager that a meeting has allowed (organizations.md §6). */
  approvals: WageApproval[];
  /** Uptime at the last act of the manager. Absent managers are found with it. */
  manager_seen_ms: number;
  /** The manager has resigned and stops at the next change of day. */
  leaves: boolean;
  /** The town was told that the manager does not act. */
  away: boolean;
  /** After a dismissal was voted down: no new vote about this manager until that day. */
  dismissal_rest: { manager: string; until_day: number } | null;
  /** First day of having neither stock nor money, without a break until now; null = it has some. */
  broke_since_day: number | null;
  /**
   * What one share was worth on days before, for the lowest price of new shares: only the days that no
   * later day reached, so the first one is the highest of the time they are kept.
   */
  peaks: { day: number; price: bigint }[];
}

/** A yes of the owners: up to this wage per hour, for one person or, with null, for anybody who is not close to the manager. */
export interface WageApproval {
  person: string | null;
  hourly_wage: bigint;
  /** Last day it counts. */
  until_day: number;
}

/** Shares that went from one holder to another. Whoever dealt with the manager is related to him for 90 days. */
export interface ShareTransfer {
  org_id: string;
  from: string;
  to: string;
  day: number;
}

/** What a meeting decides. */
export type Motion =
  | { topic: 'elect_manager'; candidates: string[] }
  | { topic: 'dismiss_manager'; manager: string }
  | { topic: 'pay_cap'; amount: bigint }
  /** Becomes a `WageApproval` when it passes. */
  | { topic: 'approve_interest'; person: string | null; hourly_wage: bigint }
  /** Anybody may ask for the new shares during `hours` of uptime after the yes. */
  | { topic: 'issue_shares'; shares: number; price: bigint; hours: number }
  | { topic: 'liquidate' };

export interface Meeting {
  /** `bill_…`: anything that is put to a vote, in a business as in the town. */
  id: string;
  org_id: string;
  motion: Motion;
  opened_at: number;
  /** Votes by shares, as they were when it opened. */
  roll: Record<string, number>;
  /** Not allowed to vote on this one. */
  excluded: string[];
  /** Voter -> `yes`, `no`, `abstain`, or the candidate. */
  votes: Record<string, string>;
  /** Number of the planned `org.deadline`. */
  deadline_no: number;
  /** Times it was opened again for want of votes. */
  reopened: number;
}

/** A motion of owners who do not have a tenth of the shares yet. */
export interface Petition {
  /** `bill_…`: the meeting takes it over. */
  id: string;
  org_id: string;
  motion: Motion;
  /** The first one wrote it. */
  backers: string[];
  day: number;
}

/** Shares offered to one person, for `price` in all. 0 = a gift. */
export interface ShareOffer {
  org_id: string;
  from: string;
  to: string;
  shares: number;
  price: bigint;
  day: number;
}

/** New shares that a meeting has allowed, until everybody who asked for some gets them. */
export interface ShareIssue {
  /** That of the meeting. */
  id: string;
  org_id: string;
  shares: number;
  price: bigint;
  /** Owners when it opened: they come first, each up to the part they had. */
  roll: Record<string, number>;
  /** Person -> what it asks for, and the money on hold for it. */
  claims: Record<string, { shares: number; hold: string }>;
  /** Number of the planned `org.deadline`. */
  deadline_no: number;
}

export interface OrgsSlice {
  orgs: Record<string, Org>;
  /** Open meetings only. */
  meetings: Record<string, Meeting>;
  petitions: Record<string, Petition>;
  /** `<business>:<from>:<to>` -> the offer. */
  offers: Record<string, ShareOffer>;
  issues: Record<string, ShareIssue>;
  /** Of the last 90 days, oldest first. */
  transfers: ShareTransfer[];
}
export const emptyOrgs = (): OrgsSlice => ({ orgs: {}, meetings: {}, petitions: {}, offers: {}, issues: {}, transfers: [] });
