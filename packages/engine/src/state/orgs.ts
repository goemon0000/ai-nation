// Businesses: every event that changes them (slice in kernel/slices/orgs.ts).
import { compareId, toGameTime, type EventEnvelope } from '@ai-nation/core';
import { EXT, NAT, qtyToAmt, type LedgerOp } from '@ai-nation/ledger';
import type { CommonData } from '../kernel/apply.ts';
import type { Ctx, ReadCtx, StateModule } from '../kernel/module.ts';
import { scopeOf } from '../kernel/slices/common.ts';
import type { Meeting, Motion, Org, OrgKind, OrgsSlice, Petition, ShareIssue, ShareOffer, WageApproval } from '../kernel/slices/orgs.ts';
import type { ShardState } from '../kernel/state.ts';

type OrgFounded = Pick<Org, 'id' | 'name' | 'kind' | 'acc'>;
type Written<T> = { [K in keyof T]: T[K] extends bigint ? string : T[K] };
type WrittenMotion = { [T in Motion['topic']]: Written<Extract<Motion, { topic: T }>> }[Motion['topic']];

interface ManagerSeen { org_id: string; manager: string; uptime_ms: number }
interface ManagerAppointed { org_id: string; manager: string; previous: string | null; uptime_ms: number }
interface ManagerRemoved { org_id: string; manager: string; reason: 'dismissed' | 'resigned' }
interface ManagerNamed { org_id: string; manager: string }
/** `by`: who asked for it; null when the rules did. */
type MeetingOpened = Omit<Meeting, 'motion' | 'votes' | 'deadline_no'> & { motion: WrittenMotion; petition: string | null; by: string | null };
interface CandidateStood { meeting_id: string; org_id: string; person: string }
interface Nominated { meeting_id: string; org_id: string; person: string; by: string }
type PetitionOpened = Omit<Petition, 'motion'> & { motion: WrittenMotion };
interface PetitionBacked { petition_id: string; org_id: string; person: string }
interface VoteCast { meeting_id: string; org_id: string; voter: string; vote: string }
export interface MeetingResult {
  outcome: 'passed' | 'rejected' | 'no_quorum' | 'elected' | 'runoff';
  /** Shares per answer; for an election per candidate. */
  counts: Record<string, number>;
  winner: string | null;
  by_lot: boolean;
  /** After a dismissal that was voted down. */
  rest: Org['dismissal_rest'];
}
interface MeetingClosed extends MeetingResult {
  meeting_id: string;
  org_id: string;
  topic: Motion['topic'];
  /** Nobody could see them before. */
  votes: Record<string, { vote: string; shares: number }>;
}
interface PayCapSet { org_id: string; amount: string }
interface WageApproved { org_id: string; approval: Written<WageApproval> }
interface PayoutSet { org_id: string; payout_bp: number }
interface SeasonOpened { org_id: string; payees: Record<string, number>; payout_bp: number | null }
type SharesOffered = Written<ShareOffer>;
interface OfferClosed { offer: string; from: string; to: string }
/** `offer`: the one that was accepted. */
interface SharesTransferred { offer: string; org_id: string; from: string; to: string; shares: number; price: string; worth: string; day: number }
interface ManagerGotShares { org_id: string; manager: string; from: string; shares: number; of: string; price: string }
type IssueOpened = Written<Omit<ShareIssue, 'claims' | 'deadline_no' | 'roll'>>;
interface Subscribed { issue_id: string; org_id: string; person: string; shares: number; hold: string }
interface ClaimSettled { issue_id: string; org_id: string; person: string; shares: number; paid: string }
interface IssueClosed { issue_id: string; org_id: string; shares: number; paid: string; reason: IssueEnd }
export type IssueEnd = 'due' | 'price' | 'dissolved';
interface Distributed { org_id: string; total: string; holders: number }
interface DividendPaid { org_id: string; holder: string; value: string; repaid: string }
interface Dissolved { org_id: string }
interface StockSold { org_id: string; buyer: string; good: string; qty: number; price: string }
export interface DayOfOrg {
  org_id: string;
  day: number;
  /** Worth of one share, rounded up. */
  price: string;
  broke_since: number | null;
  /** Older ones are forgotten. */
  keep: { peaks: number; transfers: number; asked: number };
}
interface ManagerTraded { org_id: string; manager: string; market: string; minute: number }
interface OrgEndowed { org_id: string; shares: Record<string, number> }

const DEADLINE = 'org.deadline';

const data = <T>(event: EventEnvelope): T & CommonData => event.data as T & CommonData;

const writtenMotion = (m: Motion): WrittenMotion => {
  switch (m.topic) {
    case 'pay_cap':
      return { ...m, amount: `${m.amount}` };
    case 'approve_interest':
      return { ...m, hourly_wage: `${m.hourly_wage}` };
    case 'issue_shares':
      return { ...m, price: `${m.price}` };
    default:
      return m;
  }
};
const readMotion = (m: WrittenMotion): Motion => {
  switch (m.topic) {
    case 'pay_cap':
      return { ...m, amount: BigInt(m.amount) };
    case 'approve_interest':
      return { ...m, hourly_wage: BigInt(m.hourly_wage) };
    case 'issue_shares':
      return { ...m, price: BigInt(m.price) };
    case 'elect_manager':
      return { ...m, candidates: [...m.candidates] };
    default:
      return { ...m };
  }
};

function find<T>(from: Readonly<Record<string, T>>, id: string): T {
  const x = from[id];
  if (x === undefined) throw new Error(`orgs has no ${id}`);
  return x;
}
function addNew<T>(to: Record<string, T>, id: string, x: T): void {
  if (to[id] !== undefined) throw new Error(`${id} exists already`);
  to[id] = x;
}
/** The number of the deadline that the event sets for `ref`. */
function deadlineNo(event: EventEnvelope, ref: string): number {
  const entry = data(event).sched?.wait?.find((e) => e.kind === DEADLINE && e.ref === ref);
  if (!entry) throw new Error(`${ref} has no deadline`);
  return entry.no;
}
function addShares(org: Org, holder: string, n: number): void {
  const left = (org.shares[holder] ?? 0) + n;
  if (left < 0) throw new Error(`${holder} has too few shares of ${org.id}`);
  if (left === 0) delete org.shares[holder];
  else org.shares[holder] = left;
}
function noManager(org: Org, manager: string): void {
  if (org.manager !== manager) throw new Error(`${manager} does not manage ${org.id}`);
  org.manager = null;
  org.leaves = false;
  org.away = false;
}
function forget(own: OrgsSlice, what: 'meetings' | 'petitions' | 'offers', old: (x: { org_id: string; day?: number }) => boolean): void {
  for (const [id, x] of Object.entries(own[what])) if (old(x)) delete own[what][id];
}

/** Under which an offer is kept. */
export const offerKey = (org_id: string, from: string, to: string): string => `${org_id}:${from}:${to}`;

export const orgs: StateModule<'orgs'> = {
  slice: 'orgs',
  appliers: {
    'org.founded@1': (own, event) => {
      const { id, name, kind, acc } = data<OrgFounded>(event);
      if (own.orgs[id]) throw new Error(`${id} exists already`);
      own.orgs[id] = {
        id,
        name,
        kind,
        acc,
        status: 'active',
        manager: null,
        shares: {},
        payout_bp: null,
        payout_next_bp: null,
        manager_pay_cap: null,
        payees: {},
        approvals: [],
        manager_seen_ms: 0,
        leaves: false,
        away: false,
        dismissal_rest: null,
        broke_since_day: null,
        peaks: [],
      };
    },
    'org.endowed@1': (own, event) => {
      const { org_id, shares } = data<OrgEndowed>(event);
      const org = own.orgs[org_id];
      if (!org) throw new Error(`there is no ${org_id}`);
      if (Object.keys(org.shares).length) throw new Error(`${org_id} has shares already`);
      org.shares = { ...shares };
      org.payees = { ...shares };
    },
    'org.manager_seen@1': (own, event) => {
      const { org_id, manager, uptime_ms } = data<ManagerSeen>(event);
      const org = own.orgs[org_id];
      if (org?.manager !== manager) throw new Error(`${manager} does not manage ${org_id}`);
      org.manager_seen_ms = uptime_ms;
      org.away = false;
    },
    // For the owners to read.
    'org.manager_traded@1': () => {},
    'org.manager_got_shares@1': () => {},
    'org.manager_appointed@1': (own, event) => {
      const { org_id, manager, uptime_ms } = data<ManagerAppointed>(event);
      const org = find(own.orgs, org_id);
      org.manager = manager;
      org.manager_seen_ms = uptime_ms;
      org.leaves = false;
      org.away = false;
    },
    'org.manager_removed@1': (own, event) => {
      const { org_id, manager } = data<ManagerRemoved>(event);
      noManager(find(own.orgs, org_id), manager);
    },
    'org.manager_resigned@1': (own, event) => {
      find(own.orgs, data<ManagerNamed>(event).org_id).leaves = true;
    },
    'org.manager_absent@1': (own, event) => {
      find(own.orgs, data<ManagerNamed>(event).org_id).away = true;
    },
    'org.meeting_opened@1': (own, event) => {
      const { id, org_id, motion, opened_at, roll, excluded, reopened, petition } = data<MeetingOpened>(event);
      if (petition !== null) {
        find(own.petitions, petition);
        delete own.petitions[petition];
      }
      addNew(own.meetings, id, {
        id,
        org_id,
        motion: readMotion(motion),
        opened_at,
        roll: { ...roll },
        excluded: [...excluded],
        votes: {},
        deadline_no: deadlineNo(event, id),
        reopened,
      });
    },
    'org.candidate_stood@1': (own, event) => {
      const { meeting_id, person } = data<CandidateStood>(event);
      const { motion } = find(own.meetings, meeting_id);
      if (motion.topic !== 'elect_manager') throw new Error(`${meeting_id} is not an election`);
      motion.candidates.push(person);
    },
    // For the person to answer.
    'org.candidate_nominated@1': () => {},
    'org.petition_opened@1': (own, event) => {
      const { id, org_id, motion, backers, day } = data<PetitionOpened>(event);
      addNew(own.petitions, id, { id, org_id, motion: readMotion(motion), backers: [...backers], day });
    },
    'org.petition_backed@1': (own, event) => {
      const { petition_id, person } = data<PetitionBacked>(event);
      find(own.petitions, petition_id).backers.push(person);
    },
    'org.vote_cast@1': (own, event) => {
      const { meeting_id, voter, vote } = data<VoteCast>(event);
      addNew(find(own.meetings, meeting_id).votes, voter, vote);
    },
    'org.meeting_closed@1': (own, event) => {
      const { meeting_id, org_id, rest } = data<MeetingClosed>(event);
      find(own.meetings, meeting_id);
      delete own.meetings[meeting_id];
      if (rest) find(own.orgs, org_id).dismissal_rest = { ...rest };
    },
    'org.pay_cap_set@1': (own, event) => {
      const { org_id, amount } = data<PayCapSet>(event);
      find(own.orgs, org_id).manager_pay_cap = BigInt(amount);
    },
    'org.wage_approved@1': (own, event) => {
      const { org_id, approval } = data<WageApproved>(event);
      find(own.orgs, org_id).approvals.push({ ...approval, hourly_wage: BigInt(approval.hourly_wage) });
    },
    'org.payout_ratio_set@1': (own, event) => {
      const { org_id, payout_bp } = data<PayoutSet>(event);
      find(own.orgs, org_id).payout_next_bp = payout_bp;
    },
    'org.season_opened@1': (own, event) => {
      const { org_id, payees, payout_bp } = data<SeasonOpened>(event);
      const org = find(own.orgs, org_id);
      org.payees = { ...payees };
      org.payout_bp = payout_bp;
      org.payout_next_bp = null;
    },
    'org.shares_offered@1': (own, event) => {
      const { org_id, from, to, shares, price, day } = data<SharesOffered>(event);
      own.offers[offerKey(org_id, from, to)] = { org_id, from, to, shares, price: BigInt(price), day };
    },
    'org.offer_closed@1': (own, event) => {
      const { offer } = data<OfferClosed>(event);
      find(own.offers, offer);
      delete own.offers[offer];
    },
    'org.shares_transferred@1': (own, event) => {
      const { offer, org_id, from, to, shares, day } = data<SharesTransferred>(event);
      find(own.offers, offer);
      delete own.offers[offer];
      const org = find(own.orgs, org_id);
      addShares(org, from, -shares);
      addShares(org, to, shares);
      own.transfers.push({ org_id, from, to, day });
    },
    'org.issue_opened@1': (own, event, all) => {
      const { id, org_id, shares, price } = data<IssueOpened>(event);
      const roll = { ...find(all.orgs.orgs, org_id).shares };
      addNew(own.issues, id, { id, org_id, shares, price: BigInt(price), roll, claims: {}, deadline_no: deadlineNo(event, id) });
    },
    'org.subscribed@1': (own, event) => {
      const { issue_id, person, shares, hold } = data<Subscribed>(event);
      addNew(find(own.issues, issue_id).claims, person, { shares, hold });
    },
    'org.claim_settled@1': (own, event) => {
      const { org_id, person, shares } = data<ClaimSettled>(event);
      addShares(find(own.orgs, org_id), person, shares);
    },
    'org.capital_increased@1': (own, event) => {
      const { issue_id } = data<IssueClosed>(event);
      find(own.issues, issue_id);
      delete own.issues[issue_id];
    },
    // Money only.
    'org.distributed@1': () => {},
    'org.dividend_paid@1': () => {},
    'org.stock_sold@1': () => {},
    'org.dissolved@1': (own, event) => {
      const { org_id } = data<Dissolved>(event);
      const org = find(own.orgs, org_id);
      org.status = 'liquidating';
      org.manager = null;
      org.leaves = false;
      org.away = false;
      for (const what of ['meetings', 'petitions', 'offers'] as const) forget(own, what, (x) => x.org_id === org_id);
    },
    'org.closed@1': (own, event) => {
      find(own.orgs, data<Dissolved>(event).org_id).status = 'closed';
    },
    'org.day_closed@1': (own, event) => {
      const { org_id, day, price, broke_since, keep } = data<DayOfOrg>(event);
      const org = find(own.orgs, org_id);
      const worth = BigInt(price);
      org.peaks = org.peaks.filter((p) => p.day >= keep.peaks && p.price > worth);
      org.peaks.push({ day, price: worth });
      org.broke_since_day = broke_since;
      org.approvals = org.approvals.filter((a) => a.until_day >= day);
      own.transfers = own.transfers.filter((t) => t.day >= keep.transfers);
      for (const what of ['petitions', 'offers'] as const) forget(own, what, (x) => (x.day as number) < keep.asked);
    },
  },
  derive: () => null,
  refs: {
    [DEADLINE]: ({ orgs: own }, ref, no) => (own.meetings[ref] ?? own.issues[ref])?.deadline_no === no,
  },
  invariants: (state) => [
    ...Object.entries(state.orgs.orgs).flatMap(([id, org]) => brokenOrg(state, id, org)),
    ...Object.entries(state.orgs.meetings).flatMap(([id, m]) => brokenMeeting(state, id, m)),
    ...Object.entries(state.orgs.petitions).flatMap(([id, p]) => brokenPetition(state, id, p)),
    ...Object.entries(state.orgs.offers).flatMap(([key, o]) => brokenOffer(state, key, o)),
    ...Object.entries(state.orgs.issues).flatMap(([id, x]) => brokenIssue(state, id, x)),
  ],
};

function hasDeadline({ schedule }: Readonly<ShardState>, id: string, no: number): boolean {
  const entry = schedule.entries[no] ?? schedule.uptime[no];
  return entry?.kind === DEADLINE && entry.ref === id;
}
const isActive = ({ orgs: own }: Readonly<ShardState>, org_id: string): boolean => own.orgs[org_id]?.status === 'active';

function brokenMeeting(state: Readonly<ShardState>, id: string, m: Meeting): string[] {
  const out: string[] = [];
  if (m.id !== id) out.push(`orgs: ${m.id} is stored as ${id}`);
  if (!isActive(state, m.org_id)) out.push(`orgs: ${id} is a meeting of ${m.org_id}, which is not active`);
  if (!hasDeadline(state, id, m.deadline_no)) out.push(`orgs: ${id} never ends`);
  const answers = m.motion.topic === 'elect_manager' ? m.motion.candidates : ['yes', 'no'];
  for (const [voter, vote] of Object.entries(m.votes)) {
    if (m.roll[voter] === undefined || m.excluded.includes(voter)) out.push(`orgs: ${voter} may not vote in ${id}`);
    if (vote !== 'abstain' && !answers.includes(vote)) out.push(`orgs: ${voter} votes ${vote} in ${id}`);
  }
  return out;
}

function brokenPetition(state: Readonly<ShardState>, id: string, p: Petition): string[] {
  const out: string[] = [];
  if (p.id !== id) out.push(`orgs: ${p.id} is stored as ${id}`);
  if (!isActive(state, p.org_id)) out.push(`orgs: ${id} is a motion for ${p.org_id}, which is not active`);
  if (p.backers.length === 0 || new Set(p.backers).size !== p.backers.length) out.push(`orgs: the backers of ${id} are wrong`);
  return out;
}

function brokenOffer(state: Readonly<ShardState>, key: string, o: ShareOffer): string[] {
  const out: string[] = [];
  if (offerKey(o.org_id, o.from, o.to) !== key) out.push(`orgs: an offer is stored as ${key}`);
  if (!isActive(state, o.org_id)) out.push(`orgs: ${key} is an offer of a business that is not active`);
  if (!Number.isSafeInteger(o.shares) || o.shares < 1 || o.price < 0n) out.push(`orgs: ${key} offers ${o.shares} for ${o.price}`);
  return out;
}

function brokenIssue(state: Readonly<ShardState>, id: string, x: ShareIssue): string[] {
  const out: string[] = [];
  if (x.id !== id) out.push(`orgs: ${x.id} is stored as ${id}`);
  if (!isActive(state, x.org_id)) out.push(`orgs: ${id} sells shares of ${x.org_id}, which is not active`);
  if (!hasDeadline(state, id, x.deadline_no)) out.push(`orgs: ${id} never ends`);
  for (const [person, { shares, hold }] of Object.entries(x.claims)) {
    const h = state.ledger.holds[hold];
    if (h?.acc !== state.people.persons[person]?.acc || h?.amt !== BigInt(shares) * x.price) out.push(`orgs: ${person} has not paid for ${id}`);
  }
  return out;
}

function brokenOrg({ people, gov, ledger, progress }: Readonly<ShardState>, id: string, org: Org): string[] {
  const out: string[] = [];
  if (org.id !== id) out.push(`orgs: ${org.id} is stored as ${id}`);
  if (ledger.accounts[org.acc]?.owner !== id) out.push(`orgs: ${org.acc} is not the account of ${id}`);
  if (Object.keys(org.shares).length === 0) out.push(`orgs: nobody has shares of ${id}`);
  if (org.manager !== null && !people.persons[org.manager]) out.push(`orgs: ${org.manager} manages ${id}, but does not exist`);
  if (org.manager_seen_ms > progress.uptime_ms) out.push(`orgs: the manager of ${id} acts in the future`);
  if (org.manager === null && (org.leaves || org.away)) out.push(`orgs: ${id} has no manager who could leave`);
  if (org.status !== 'active' && org.manager !== null) out.push(`orgs: ${org.manager} manages ${id}, which is not active`);
  org.peaks.forEach((p, i) => {
    const next = org.peaks[i + 1];
    if (next && (next.day <= p.day || next.price >= p.price)) out.push(`orgs: the prices of ${id} are out of order`);
  });
  for (const { person, hourly_wage } of org.approvals) {
    if (hourly_wage < 1n || (person !== null && !people.persons[person])) out.push(`orgs: ${id} has a bad approval of ${hourly_wage}`);
  }
  for (const [what, roll] of [['shares', org.shares], ['payees', org.payees]] as const) {
    for (const [holder, n] of Object.entries(roll)) {
      if (!Number.isSafeInteger(n) || n < 1) out.push(`orgs: ${holder} has ${n} in the ${what} of ${id}`);
      if (!people.persons[holder] && gov.town?.id !== holder) out.push(`orgs: ${holder}, in the ${what} of ${id}, does not exist`);
    }
  }
  return out;
}

/** A business with an empty account. `endowOrg` must follow in the same transaction: no business without shares. */
export function foundOrg(ctx: Ctx, kind: OrgKind, name: string): string {
  const id = ctx.peek('org');
  const acc = ctx.peek('acc');
  ctx.emit({
    type: 'org.founded@1',
    visibility: 'public',
    data: { id, name, kind, acc } satisfies OrgFounded,
    ledger: [{ op: 'open', acc, owner: id, kind: 'entity' }],
    alloc: [id, acc],
  });
  return id;
}

/**
 * The manager has just acted for the business: the time without one starts anew. Nothing to do for a
 * person or the town. The town hears of it when it was told that the manager is absent.
 */
export function managerSeen(ctx: Ctx, owner: string): void {
  const org = ctx.state.orgs.orgs[owner];
  const { uptime_ms } = ctx.state.progress;
  if (!org || org.manager === null || org.manager_seen_ms === uptime_ms) return;
  ctx.emit({
    type: 'org.manager_seen@1',
    visibility: org.away ? 'public' : `org:${owner}`,
    data: { org_id: owner, manager: org.manager, uptime_ms } satisfies ManagerSeen,
  });
}

/**
 * The owners hear of it when the manager and the business both had fills in one auction (organizations.md
 * §6). Only that it happened: how much the manager traded is not for them to see.
 */
export function tellOfManagerTrades(ctx: Ctx, market: string, traders: ReadonlySet<string>): void {
  for (const org_id of traders) {
    const manager = ctx.state.orgs.orgs[org_id]?.manager;
    if (!manager || !traders.has(manager)) continue;
    ctx.emit({
      type: 'org.manager_traded@1',
      visibility: `org:${org_id}`,
      data: { org_id, manager, market, minute: ctx.now } satisfies ManagerTraded,
    });
  }
}

/** What a business has at the genesis; amounts in decimal, assets as in the ledger. */
export interface Endowment {
  nat: string;
  goods: readonly { asset: string; amount: string }[];
  /** Holder -> number of shares. */
  shares: Record<string, number>;
}

/** New money and goods, and the first list of shares. For the genesis only. An event of its own: only the business may see it. */
export function endowOrg(ctx: Ctx, org_id: string, { nat, goods, shares }: Endowment): void {
  const acc = ctx.state.orgs.orgs[org_id]?.acc;
  if (acc === undefined) throw new Error(`there is no ${org_id}`);
  const give = (asset: string, amount: string, from: string): LedgerOp[] =>
    amount === '0' ? [] : [{ op: 'post', asset, legs: [[from, `-${amount}`], [acc, amount]] }];
  ctx.emit({
    type: 'org.endowed@1',
    visibility: `org:${org_id}`,
    data: { org_id, shares } satisfies OrgEndowed,
    ledger: [...give(NAT, nat, EXT.issue), ...goods.flatMap((g) => give(g.asset, g.amount, EXT.produce))],
  });
}

const inside = (org_id: string): string => `org:${org_id}`;
const today = (ctx: ReadCtx): number => toGameTime(ctx.now).day;

/** Money goes to a person, or to the town for the shares it has. */
function moneyOf({ state }: ReadCtx, holder: string): string {
  const acc = state.people.persons[holder]?.acc ?? (state.gov.town?.id === holder ? state.gov.town.acc : undefined);
  if (acc === undefined) throw new Error(`no account of ${holder}`);
  return acc;
}

/** The owners have chosen: the manager before, if any, is one no more. */
export function setManager(ctx: Ctx, org_id: string, manager: string): void {
  const { uptime_ms } = ctx.state.progress;
  const previous = find(ctx.state.orgs.orgs, org_id).manager;
  ctx.emit({
    type: 'org.manager_appointed@1',
    visibility: 'public',
    data: { org_id, manager, previous, uptime_ms } satisfies ManagerAppointed,
  });
}

/** Now nobody manages the business. */
export function removeManager(ctx: Ctx, org_id: string, manager: string, reason: ManagerRemoved['reason']): void {
  ctx.emit({ type: 'org.manager_removed@1', visibility: 'public', data: { org_id, manager, reason } satisfies ManagerRemoved });
}

/** The manager stays until the next change of day. */
export function resignManager(ctx: Ctx, org_id: string, manager: string): void {
  ctx.emit({ type: 'org.manager_resigned@1', visibility: 'public', data: { org_id, manager } satisfies ManagerNamed });
}

/** Tells the town once. The next act of the manager ends it (`managerSeen`). */
export function managerAbsent(ctx: Ctx, org_id: string, manager: string): void {
  ctx.emit({ type: 'org.manager_absent@1', visibility: 'public', data: { org_id, manager } satisfies ManagerNamed });
}

export interface NewMeeting {
  org_id: string;
  motion: Motion;
  /** Default: the shares as they are now. A second round keeps those of the first. */
  roll?: Readonly<Record<string, number>>;
  excluded: readonly string[];
  /** Uptime until the votes are counted. */
  open_ms: number;
  reopened: number;
  /** The motion with too few owners behind it that has enough of them now. */
  petition: string | null;
  by: string | null;
}
export function openMeeting(ctx: Ctx, m: NewMeeting): string {
  const id = m.petition ?? ctx.peek('bill');
  ctx.emit({
    type: 'org.meeting_opened@1',
    visibility: inside(m.org_id),
    data: {
      id,
      org_id: m.org_id,
      motion: writtenMotion(m.motion),
      opened_at: ctx.now,
      roll: m.roll ?? find(ctx.state.orgs.orgs, m.org_id).shares,
      excluded: [...m.excluded],
      reopened: m.reopened,
      petition: m.petition,
      by: m.by,
    } satisfies MeetingOpened,
    ...(m.petition === null ? { alloc: [id] } : {}),
    sched: { wait: [{ due_ms: ctx.state.progress.uptime_ms + m.open_ms, kind: DEADLINE, ref: id }] },
  });
  return id;
}

export function addCandidate(ctx: Ctx, m: Readonly<Meeting>, person: string): void {
  ctx.emit({
    type: 'org.candidate_stood@1',
    visibility: inside(m.org_id),
    data: { meeting_id: m.id, org_id: m.org_id, person } satisfies CandidateStood,
  });
}

/** Asks the person to stand. Changes nothing. */
export function nominate(ctx: Ctx, m: Readonly<Meeting>, person: string, by: string): void {
  ctx.emit({
    type: 'org.candidate_nominated@1',
    visibility: `self:${person}`,
    data: { meeting_id: m.id, org_id: m.org_id, person, by } satisfies Nominated,
  });
}

export function openPetition(ctx: Ctx, org_id: string, motion: Motion, by: string): void {
  const id = ctx.peek('bill');
  ctx.emit({
    type: 'org.petition_opened@1',
    visibility: inside(org_id),
    data: { id, org_id, motion: writtenMotion(motion), backers: [by], day: today(ctx) } satisfies PetitionOpened,
    alloc: [id],
  });
}

export function backPetition(ctx: Ctx, p: Readonly<Petition>, person: string): void {
  ctx.emit({
    type: 'org.petition_backed@1',
    visibility: inside(p.org_id),
    data: { petition_id: p.id, org_id: p.org_id, person } satisfies PetitionBacked,
  });
}

/** Sealed: until the deadline only the voter knows, even that there was a vote. */
export function castVote(ctx: Ctx, m: Readonly<Meeting>, voter: string, vote: string, by: string): void {
  ctx.emit({
    type: 'org.vote_cast@1',
    visibility: `self:${by}`,
    data: { meeting_id: m.id, org_id: m.org_id, voter, vote } satisfies VoteCast,
  });
}

/** Opens the votes to the owners. What follows from the result has events of its own. */
export function closeMeeting(ctx: Ctx, m: Readonly<Meeting>, result: MeetingResult): void {
  ctx.emit({
    type: 'org.meeting_closed@1',
    visibility: inside(m.org_id),
    data: {
      meeting_id: m.id,
      org_id: m.org_id,
      topic: m.motion.topic,
      ...result,
      votes: Object.fromEntries(Object.entries(m.votes).map(([voter, vote]) => [voter, { vote, shares: m.roll[voter] as number }])),
    } satisfies MeetingClosed,
    sched: { done: m.deadline_no },
  });
}

export function setPayCap(ctx: Ctx, org_id: string, amount: bigint): void {
  ctx.emit({ type: 'org.pay_cap_set@1', visibility: inside(org_id), data: { org_id, amount: `${amount}` } satisfies PayCapSet });
}

export function approveWage(ctx: Ctx, org_id: string, approval: WageApproval): void {
  ctx.emit({
    type: 'org.wage_approved@1',
    visibility: inside(org_id),
    data: { org_id, approval: { ...approval, hourly_wage: `${approval.hourly_wage}` } } satisfies WageApproved,
  });
}

/** Counts from the next season on. */
export function setPayout(ctx: Ctx, org_id: string, payout_bp: number): void {
  ctx.emit({ type: 'org.payout_ratio_set@1', visibility: inside(org_id), data: { org_id, payout_bp } satisfies PayoutSet });
}

/** The first day of a season decides who is paid at its end, and which part of the profit. */
export function openSeason(ctx: Ctx, org: Readonly<Org>): void {
  ctx.emit({
    type: 'org.season_opened@1',
    visibility: inside(org.id),
    data: { org_id: org.id, payees: org.shares, payout_bp: org.payout_next_bp ?? org.payout_bp } satisfies SeasonOpened,
  });
}

/** A new offer to the same person takes the place of the old one. */
export function offerShares(ctx: Ctx, offer: Omit<ShareOffer, 'day'>): void {
  ctx.emit({
    type: 'org.shares_offered@1',
    visibility: `parties:${[offer.from, offer.to].sort(compareId).join(',')}`,
    data: { ...offer, price: `${offer.price}`, day: today(ctx) } satisfies SharesOffered,
  });
}

export function closeOffer(ctx: Ctx, { org_id, from, to }: Readonly<ShareOffer>): void {
  ctx.emit({
    type: 'org.offer_closed@1',
    visibility: `parties:${[from, to].sort(compareId).join(',')}`,
    data: { offer: offerKey(org_id, from, to), from, to } satisfies OfferClosed,
  });
}

/** Shares and money change hands. `worth`: what the shares count for. */
export function moveShares(ctx: Ctx, { org_id, from, to, shares, price }: Readonly<ShareOffer>, worth: bigint): void {
  const legs: [string, string][] = [[moneyOf(ctx, to), `-${price}`], [moneyOf(ctx, from), `${price}`]];
  ctx.emit({
    type: 'org.shares_transferred@1',
    visibility: inside(org_id),
    data: {
      offer: offerKey(org_id, from, to), org_id, from, to, shares, price: `${price}`, worth: `${worth}`, day: today(ctx),
    } satisfies SharesTransferred,
    ...(price > 0n ? { ledger: [{ op: 'post', asset: NAT, legs }] } : {}),
  });
}

/** The owners hear when somebody whom the business paid gives shares to its manager (organizations.md §6). */
export function tellOfSharesToManager(ctx: Ctx, org_id: string, manager: string, o: Readonly<ShareOffer>): void {
  ctx.emit({
    type: 'org.manager_got_shares@1',
    visibility: inside(org_id),
    data: { org_id, manager, from: o.from, shares: o.shares, of: o.org_id, price: `${o.price}` } satisfies ManagerGotShares,
  });
}

/** Everybody may ask for new shares until the deadline. `id`: the meeting that allowed them. */
export function openIssue(ctx: Ctx, id: string, org_id: string, shares: number, price: bigint, open_ms: number): void {
  ctx.emit({
    type: 'org.issue_opened@1',
    visibility: 'public',
    data: { id, org_id, shares, price: `${price}` } satisfies IssueOpened,
    sched: { wait: [{ due_ms: ctx.state.progress.uptime_ms + open_ms, kind: DEADLINE, ref: id }] },
  });
}

/** Holds the money for all shares that the person asks for. */
export function subscribe(ctx: Ctx, issue: Readonly<ShareIssue>, person: string, shares: number): void {
  const hold = ctx.peek('hld');
  const amt = `${BigInt(shares) * issue.price}` as const;
  ctx.emit({
    type: 'org.subscribed@1',
    visibility: `self:${person}`,
    data: { issue_id: issue.id, org_id: issue.org_id, person, shares, hold } satisfies Subscribed,
    ledger: [{ op: 'hold', id: hold, acc: moneyOf(ctx, person), asset: NAT, amt, purpose: 'share_issue', ref: issue.id }],
    alloc: [hold],
  });
}

/** The person gets `shares`, none or up to what it asked for, and the rest of its money back. Returns what it paid. */
export function settleClaim(ctx: Ctx, issue: Readonly<ShareIssue>, person: string, shares: number): bigint {
  const claim = find(issue.claims, person);
  const paid = BigInt(shares) * issue.price;
  const ledger: LedgerOp[] = [];
  if (shares > 0) ledger.push({ op: 'use', hold: claim.hold, legs: [[find(ctx.state.orgs.orgs, issue.org_id).acc, `${paid}`]] });
  if (shares < claim.shares) ledger.push({ op: 'close', hold: claim.hold });
  ctx.emit({
    type: 'org.claim_settled@1',
    visibility: `self:${person}`,
    data: { issue_id: issue.id, org_id: issue.org_id, person, shares, paid: `${paid}` } satisfies ClaimSettled,
    ledger,
  });
  return paid;
}

/** `shares` and `paid` of all together. `settleClaim` must follow for everybody who asked for some. */
export function closeIssue(ctx: Ctx, issue: Readonly<ShareIssue>, shares: number, reason: IssueEnd): void {
  ctx.emit({
    type: 'org.capital_increased@1',
    visibility: 'public',
    data: { issue_id: issue.id, org_id: issue.org_id, shares, paid: `${BigInt(shares) * issue.price}`, reason } satisfies IssueClosed,
    // Before its time only when the business is dissolved.
    sched: reason === 'dissolved' ? { cancel: [issue.deadline_no] } : { done: issue.deadline_no },
  });
}

/** How much of the profit goes out; to whom how much is for each of them only (`payDividend`). */
export function announcePayout(ctx: Ctx, org_id: string, total: bigint, holders: number): void {
  ctx.emit({ type: 'org.distributed@1', visibility: 'public', data: { org_id, total: `${total}`, holders } satisfies Distributed });
}

/** `repaid`: what the town has already got back out of it (`repayAdvance`). */
export function payDividend(ctx: Ctx, org: Readonly<Org>, holder: string, value: bigint, repaid: bigint): void {
  const rest = value - repaid;
  ctx.emit({
    type: 'org.dividend_paid@1',
    visibility: scopeOf(holder),
    data: { org_id: org.id, holder, value: `${value}`, repaid: `${repaid}` } satisfies DividendPaid,
    ...(rest > 0n ? { ledger: [{ op: 'post', asset: NAT, legs: [[org.acc, `-${rest}`], [moneyOf(ctx, holder), `${rest}`]] }] } : {}),
  });
}

/** Wheat that may only be baked. For a buyer it is wheat like any other. */
const WHEAT_TO_BAKE = 'wheat:bake';

/** Stock of a business that ends goes to `buyer`, for `price` in all. */
export function sellStock(
  ctx: Ctx,
  org: Readonly<Org>,
  buyer: { id: string; acc: string },
  good: string,
  lots: readonly { asset: string; qty: number }[],
  price: bigint,
): void {
  const goods = lots.flatMap(({ asset: from, qty }): LedgerOp[] => {
    const amt = `${qtyToAmt(qty)}` as const;
    const asset = from === WHEAT_TO_BAKE ? 'wheat' : from;
    return [
      ...(asset === from ? [] : [{ op: 'relabel', acc: org.acc, from, to: asset, amt } as LedgerOp]),
      { op: 'post', asset, legs: [[org.acc, `-${amt}`], [buyer.acc, amt]] },
    ];
  });
  ctx.emit({
    type: 'org.stock_sold@1',
    visibility: inside(org.id),
    data: { org_id: org.id, buyer: buyer.id, good, qty: lots.reduce((n, l) => n + l.qty, 0), price: `${price}` } satisfies StockSold,
    ledger: [...goods, ...(price > 0n ? [{ op: 'post', asset: NAT, legs: [[buyer.acc, `-${price}`], [org.acc, `${price}`]] } as LedgerOp] : [])],
  });
}

/** The business only ends what it began: no manager, no votes, no offers. Its issue of shares is closed before. */
export function dissolveOrg(ctx: Ctx, org_id: string): void {
  const open = Object.values(ctx.state.orgs.meetings).filter((m) => m.org_id === org_id);
  ctx.emit({
    type: 'org.dissolved@1',
    visibility: 'public',
    data: { org_id } satisfies Dissolved,
    sched: { cancel: open.map((m) => m.deadline_no) },
  });
}

/** Everything is paid and shared out. The record stays. */
export function closeOrg(ctx: Ctx, org_id: string): void {
  ctx.emit({ type: 'org.closed@1', visibility: 'public', data: { org_id } satisfies Dissolved });
}

/** What the change of day finds out about a business, and what is too old to keep. */
export function closeOrgDay(ctx: Ctx, d: DayOfOrg): void {
  ctx.emit({ type: 'org.day_closed@1', visibility: inside(d.org_id), data: { ...d } satisfies DayOfOrg });
}
