// What owners and managers of businesses decide (organizations.md §2 to §6, §8 and §10), and the payout of the season.
import { compareId, EntityIdString, MoneyString, type EntityId } from '@ai-nation/core';
import { NAT } from '@ai-nation/ledger';
import {
  allocateProportional,
  distributable,
  distribute,
  holdingValue,
  isTenthOfShares,
  minIssuePrice,
  shiftWage,
  tallyElection,
  tallyMotion,
  type Ballot,
} from '@ai-nation/rules';
import { Type, type Static } from '@sinclair/typebox';
import { accept, defineCommand, refuse, type Checked, type Ctx, type Flow, type ReadCtx } from '../kernel/module.ts';
import type { Meeting, Motion, Org, Petition, ShareIssue, ShareOffer } from '../kernel/slices/orgs.ts';
import { closeJob, speaksFor } from '../state/labor.ts';
import { closeOrders, refPrice } from '../state/market.ts';
import {
  addCandidate,
  approveWage,
  backPetition,
  castVote,
  closeIssue,
  closeMeeting,
  closeOffer,
  dissolveOrg,
  managerSeen,
  moveShares,
  nominate,
  offerKey,
  offerShares,
  openIssue,
  openMeeting,
  openPetition,
  removeManager,
  resignManager,
  setManager,
  setPayCap,
  setPayout,
  settleClaim,
  subscribe,
  tellOfSharesToManager,
} from '../state/orgs.ts';
import { recordTransfer } from '../state/relief.ts';
import { actFor, closeToManager, medianOf } from './shared/authority.ts';
import { worthOf } from './shared/holdings.ts';
import { contractOf, endWork } from './shared/labor.ts';
import { isVotingOn, lotFor, openElection, payOwners, sharesOf, today, unitPrice, VOTING_MS } from './shared/orgs.ts';

const HOUR = 3_600_000;
const MAX_MEETINGS = 2;
const MAX_MANAGED = 2;
/** Days without a new vote on a manager whose dismissal was voted down. */
const REST_DAYS = 10;
/** Days a high wage stays allowed, the day of the vote included. */
const APPROVAL_DAYS = 30;
/** People have at least a voting time, and at most a week, to ask for new shares. */
const ISSUE_HOURS = { minimum: 30, maximum: 168 };
/** Limit of one issue. No rule of the economy: it keeps the number of shares in a range that can be counted. */
const MAX_ISSUE = 1_000_000;

const exact = { additionalProperties: false };
const Units = Type.Integer({ minimum: 1 });
const MotionBody = Type.Union([
  Type.Object({ topic: Type.Literal('elect_manager') }, exact),
  Type.Object({ topic: Type.Literal('dismiss_manager') }, exact),
  Type.Object({ topic: Type.Literal('pay_cap'), amount: MoneyString }, exact),
  Type.Object({ topic: Type.Literal('approve_interest'), person: Type.Union([EntityIdString, Type.Null()]), hourly_wage: MoneyString }, exact),
  Type.Object(
    { topic: Type.Literal('issue_shares'), shares: Type.Integer({ minimum: 1, maximum: MAX_ISSUE }), price: MoneyString, hours: Type.Integer(ISSUE_HOURS) },
    exact,
  ),
  Type.Object({ topic: Type.Literal('liquidate') }, exact),
]);
const OrgBody = Type.Object({ org_id: EntityIdString }, exact);

const orgOf = (ctx: ReadCtx, id: string): Org => {
  const org = ctx.state.orgs.orgs[id];
  if (!org) throw new Error(`there is no ${id}`);
  return org;
};
const activeOrg = (ctx: ReadCtx, id: string): Checked<Org> => {
  const org = ctx.state.orgs.orgs[id];
  if (!org) return refuse('NOT_FOUND', `there is no business ${id}`);
  return org.status === 'active' ? accept(org) : refuse('INVALID_STATE', `${id} is being closed`);
};

/** What a manager may ask the owners; everything else is for the owners themselves. */
const byManager = ({ topic }: Motion): boolean => topic === 'approve_interest' || topic === 'issue_shares';

function motionOf(org: Readonly<Org>, body: Static<typeof MotionBody>): Checked<Motion> {
  switch (body.topic) {
    case 'elect_manager':
      return accept({ topic: body.topic, candidates: [] });
    case 'dismiss_manager':
      return org.manager === null
        ? refuse('INVALID_STATE', `nobody manages ${org.id}`)
        : accept({ topic: body.topic, manager: org.manager });
    case 'pay_cap': {
      const amount = BigInt(body.amount);
      return amount < 0n ? refuse('SCHEMA_INVALID', 'amount must not be negative') : accept({ topic: body.topic, amount });
    }
    case 'approve_interest': {
      const hourly_wage = BigInt(body.hourly_wage);
      if (hourly_wage < 1n) return refuse('SCHEMA_INVALID', 'hourly_wage must be positive');
      return accept({ topic: body.topic, person: body.person, hourly_wage });
    }
    case 'issue_shares':
      return accept({ ...body, price: BigInt(body.price) });
    case 'liquidate':
      return accept({ topic: body.topic });
  }
}

/** May the owners vote on this now? Asked when a motion is written, and again when enough owners are behind it. */
function mayOpen(ctx: ReadCtx, org: Readonly<Org>, motion: Motion): Checked<null> {
  const { meetings, issues } = ctx.state.orgs;
  const issuing = motion.topic === 'issue_shares' && Object.values(issues).some((x) => x.org_id === org.id);
  if (issuing || isVotingOn(ctx, org.id, motion.topic)) return refuse('INVALID_STATE', `${org.id} is busy with ${motion.topic} already`);
  if (Object.values(meetings).filter((m) => m.org_id === org.id).length >= MAX_MEETINGS) {
    return refuse('RULE_VIOLATION', `${org.id} has ${MAX_MEETINGS} open votes`, { rule: 'org.max_meetings' });
  }
  if (motion.topic === 'dismiss_manager') {
    if (motion.manager !== org.manager) return refuse('INVALID_STATE', `${motion.manager} does not manage ${org.id} any more`);
    const rest = org.dismissal_rest;
    if (rest?.manager === motion.manager && today(ctx) < rest.until_day) {
      return refuse('RULE_VIOLATION', `the owners kept this manager; ask again on day ${rest.until_day}`, { rule: 'org.dismissal_rest' });
    }
  }
  if (motion.topic === 'approve_interest' && motion.person !== null) {
    if (!ctx.state.people.persons[motion.person]) return refuse('NOT_FOUND', `there is no ${motion.person}`);
    if (motion.person === org.manager) return refuse('RULE_VIOLATION', 'the pay of the manager has a limit of its own', { rule: 'org.manager_pay' });
  }
  if (motion.topic === 'issue_shares') {
    const least = leastPrice(ctx, org);
    if (motion.price < least) return refuse('RULE_VIOLATION', `new shares cost at least ${least} each`, { rule: 'org.issue_price' });
  }
  return accept(null);
}

/** Not below what a share is worth, now or on any of the last 120 days. */
const leastPrice = (ctx: ReadCtx, org: Readonly<Org>): bigint =>
  minIssuePrice(unitPrice(ctx, org), 1, org.peaks[0]?.price ?? 0n, ctx.rules.economy);

/** About the pay of the manager and of people close to him, they do not vote themselves. */
function excludedFrom(ctx: ReadCtx, org: Readonly<Org>, motion: Motion): string[] {
  if (motion.topic !== 'pay_cap' && motion.topic !== 'approve_interest') return [];
  const named = motion.topic === 'approve_interest' ? motion.person : null;
  return Object.keys(org.shares).filter((p) => p === org.manager || p === named || closeToManager(ctx, org, p));
}

const putToVote = (ctx: Ctx, org: Readonly<Org>, motion: Motion, petition: string | null, by: string): string =>
  openMeeting(ctx, { org_id: org.id, motion, excluded: excludedFrom(ctx, org, motion), open_ms: VOTING_MS, reopened: 0, petition, by });

const ProposeBody = Type.Object({ org_id: EntityIdString, motion: MotionBody }, exact);
interface Proposal {
  org: Org;
  motion: Motion;
  /** Enough owners are behind it to vote on it now. */
  enough: boolean;
}
function checkPropose(ctx: ReadCtx, { person_id, payload }: { person_id: string; payload: Static<typeof ProposeBody> }): Checked<Proposal> {
  const found = activeOrg(ctx, payload.org_id);
  if (!found.ok) return found;
  const org = found.value;
  const made = motionOf(org, payload.motion);
  if (!made.ok) return made;
  const motion = made.value;
  const units = org.shares[person_id] ?? 0;
  if (byManager(motion) ? org.manager !== person_id : units === 0) {
    return refuse('FORBIDDEN', `only ${byManager(motion) ? 'the manager' : 'an owner'} of ${org.id} may ask for this`);
  }
  const may = mayOpen(ctx, org, motion);
  if (!may.ok) return may;
  const vacant = motion.topic === 'elect_manager' && org.manager === null;
  const enough = byManager(motion) || vacant || isTenthOfShares(units, sharesOf(org.shares));
  if (!enough && Object.values(ctx.state.orgs.petitions).some((p) => p.org_id === org.id && p.backers[0] === person_id)) {
    return refuse('INVALID_STATE', 'a motion of yours still waits for other owners');
  }
  return accept({ org, motion, enough });
}

function checkSupport(ctx: ReadCtx, person: string, id: string): Checked<{ petition: Petition; enough: boolean }> {
  const petition = ctx.state.orgs.petitions[id];
  const org = petition && orgOf(ctx, petition.org_id);
  if (!org || org.shares[person] === undefined) return refuse('NOT_FOUND', `there is no motion ${id}`);
  if (petition.backers.includes(person)) return refuse('INVALID_STATE', 'you are behind this motion already');
  const units = [...petition.backers, person].reduce((sum, p) => sum + (org.shares[p] ?? 0), 0);
  if (!isTenthOfShares(units, sharesOf(org.shares))) return accept({ petition, enough: false });
  const may = mayOpen(ctx, org, petition.motion);
  return may.ok ? accept({ petition, enough: true }) : may;
}

const VoteBody = Type.Object({ meeting_id: EntityIdString, vote: Type.String({ maxLength: 32 }), as: Type.Optional(EntityIdString) }, exact);
/** The mayor votes with the shares of the town. */
function checkVote(ctx: ReadCtx, person: string, { meeting_id, vote, as: voter = person }: Static<typeof VoteBody>): Checked<{ m: Meeting; voter: string }> {
  if (speaksFor(ctx.state, voter) !== person) return refuse('FORBIDDEN', `you do not vote for ${voter}`);
  const m = ctx.state.orgs.meetings[meeting_id];
  if (!m) {
    // A motion with too few owners behind it has a number already, but no vote yet.
    const over = !ctx.state.orgs.petitions[meeting_id] && compareId(meeting_id as EntityId, ctx.peek('bill')) < 0;
    return over ? refuse('DEADLINE_PASSED', 'the vote is over') : refuse('NOT_FOUND', `there is no open vote ${meeting_id}`);
  }
  if (m.roll[voter] === undefined || m.excluded.includes(voter)) return refuse('FORBIDDEN', `${voter} has no vote in ${meeting_id}`);
  if (m.votes[voter] !== undefined) return refuse('INVALID_STATE', `${voter} has voted already`);
  const answers = m.motion.topic === 'elect_manager' ? m.motion.candidates : ['yes', 'no'];
  if (vote !== 'abstain' && !answers.includes(vote)) return refuse('INVALID_STATE', `${vote} is not an answer in ${meeting_id}`);
  return accept({ m, voter });
}

/** Room for one more business. */
const mayManage = (ctx: ReadCtx, person: string, org_id: string): boolean =>
  Object.values(ctx.state.orgs.orgs).filter((o) => o.manager === person && o.id !== org_id).length < MAX_MANAGED;

/** The election that `person` can still join. In a second round the names stand. */
function electionFor(ctx: ReadCtx, org_id: string, person: string): Checked<Meeting> {
  const m = Object.values(ctx.state.orgs.meetings).find((x) => x.org_id === org_id && x.motion.topic === 'elect_manager');
  if (!m || m.reopened > 0) return refuse('NOT_FOUND', `${org_id} is not looking for a manager`);
  if (m.motion.topic === 'elect_manager' && m.motion.candidates.includes(person)) return refuse('INVALID_STATE', `${person} stands already`);
  return accept(m);
}

const OfferBody = Type.Object({ org_id: EntityIdString, to: EntityIdString, shares: Units, price: MoneyString }, exact);
function checkOffer(ctx: ReadCtx, from: string, { org_id, to, shares, price }: Static<typeof OfferBody>): Checked<Omit<ShareOffer, 'day'>> {
  const org = activeOrg(ctx, org_id);
  if (!org.ok) return org;
  if (BigInt(price) < 0n) return refuse('SCHEMA_INVALID', 'price must not be negative');
  if (to === from) return refuse('INVALID_STATE', 'these shares are yours already');
  if (!ctx.state.people.persons[to]) return refuse('NOT_FOUND', `there is no person ${to}`);
  if ((org.value.shares[from] ?? 0) < shares) return refuse('INSUFFICIENT_STOCK', `you have ${org.value.shares[from] ?? 0} shares of ${org_id}`);
  return accept({ org_id, from, to, shares, price: BigInt(price) });
}

const cashOf = (ctx: ReadCtx, person: string): bigint => {
  const p = ctx.state.people.persons[person];
  if (!p) throw new Error(`there is no ${person}`);
  return ctx.ledger.available(p.acc, NAT);
};

const AcceptBody = Type.Object({ org_id: EntityIdString, from: EntityIdString, shares: Units, price: MoneyString }, exact);
function checkAccept(ctx: ReadCtx, to: string, { org_id, from, shares, price }: Static<typeof AcceptBody>): Checked<ShareOffer> {
  const offer = ctx.state.orgs.offers[offerKey(org_id, from, to)];
  if (!offer) return refuse('NOT_FOUND', `${from} offers you no shares of ${org_id}`);
  // The offer may have changed since it was read.
  if (offer.shares !== shares || offer.price !== BigInt(price)) return refuse('VERSION_CONFLICT', `the offer is ${offer.shares} for ${offer.price}`);
  if ((orgOf(ctx, org_id).shares[from] ?? 0) < shares) return refuse('INSUFFICIENT_STOCK', `${from} has not enough shares any more`);
  if (cashOf(ctx, to) < offer.price) return refuse('INSUFFICIENT_FUNDS', `the shares cost ${offer.price}`);
  return accept(offer);
}

/** Money and shares change hands. What was given away below its worth, and what was paid, counts for the relief. */
function trade(ctx: Ctx, offer: ShareOffer): void {
  const org = orgOf(ctx, offer.org_id);
  const worth = holdingValue(worthOf(ctx, org, (good) => refPrice(ctx, good)), offer.shares, sharesOf(org.shares));
  moveShares(ctx, offer, worth);
  recordTransfer(ctx, offer.from, worth > offer.price ? worth - offer.price : 0n);
  recordTransfer(ctx, offer.to, offer.price);
  for (const o of Object.values(ctx.state.orgs.orgs)) if (o.manager === offer.to && isPaidBy(ctx, offer.from, o.id)) tellOfSharesToManager(ctx, o.id, offer.to, offer);
}
const isPaidBy = ({ state: { labor } }: ReadCtx, person: string, org_id: string): boolean =>
  labor.previous_employer[person] === org_id || Object.values(labor.contracts).some((c) => c.person === person && c.employer === org_id);

const SubscribeBody = Type.Object({ issue_id: EntityIdString, shares: Units }, exact);
function checkSubscribe(ctx: ReadCtx, person: string, { issue_id, shares }: Static<typeof SubscribeBody>): Checked<ShareIssue> {
  const issue = ctx.state.orgs.issues[issue_id];
  if (!issue) return refuse('NOT_FOUND', `there are no new shares ${issue_id}`);
  if (issue.claims[person]) return refuse('INVALID_STATE', 'you have asked for some already');
  if (shares > issue.shares) return refuse('INSUFFICIENT_STOCK', `there are ${issue.shares} new shares`);
  const cost = BigInt(shares) * issue.price;
  if (cashOf(ctx, person) < cost) return refuse('INSUFFICIENT_FUNDS', `the shares cost ${cost}`);
  return accept(issue);
}

/** The time of a vote or of an issue of shares is over. */
function deadline(ctx: Ctx, ref: string): void {
  const { meetings, issues } = ctx.state.orgs;
  const m = meetings[ref];
  if (m) return m.motion.topic === 'elect_manager' ? countElection(ctx, m, m.motion.candidates) : countMotion(ctx, m, m.motion);
  const issue = issues[ref];
  if (!issue) throw new Error(`nothing ends with ${ref}`);
  const fair = issue.price >= leastPrice(ctx, orgOf(ctx, issue.org_id));
  settleIssue(ctx, issue, fair ? grantsOf(ctx, issue) : new Map(), fair ? 'due' : 'price');
}

const reopen = (ctx: Ctx, m: Meeting, motion: Motion): void => {
  openMeeting(ctx, { org_id: m.org_id, motion, roll: m.roll, excluded: m.excluded, open_ms: VOTING_MS, reopened: 1, petition: null, by: null });
};

function countElection(ctx: Ctx, m: Meeting, names: readonly string[]): void {
  // Somebody may have got two other businesses in the meantime.
  const candidates = names.filter((c) => mayManage(ctx, c, m.org_id));
  const { outcome, winner, finalists, by_lot, tally, abstain } = tallyElection({
    roll: m.roll,
    candidates,
    votes: Object.fromEntries(Object.entries(m.votes).map(([voter, vote]) => [voter, candidates.includes(vote) ? vote : 'abstain'])),
    round: m.reopened > 0 ? 2 : 1,
    lot: lotFor(ctx, 'org_manager_lot', m.id),
  });
  const counts = { ...Object.fromEntries(tally.map(({ id, units }) => [id, units])), abstain };
  closeMeeting(ctx, m, { outcome, counts, winner, by_lot, rest: null });
  if (winner !== null) setManager(ctx, m.org_id, winner);
  else if (finalists.length > 0) reopen(ctx, m, { topic: 'elect_manager', candidates: [...finalists] });
}

function countMotion(ctx: Ctx, m: Meeting, motion: Exclude<Motion, { topic: 'elect_manager' }>): void {
  const { outcome, reopen: again, yes, no, abstain } = tallyMotion({
    topic: motion.topic,
    roll: m.roll,
    excluded: m.excluded,
    votes: m.votes as Record<string, Ballot>,
    round: m.reopened > 0 ? 2 : 1,
  });
  const kept = motion.topic === 'dismiss_manager' && outcome === 'rejected';
  const rest = kept ? { manager: motion.manager, until_day: today(ctx) + REST_DAYS } : null;
  closeMeeting(ctx, m, { outcome, counts: { yes, no, abstain }, winner: null, by_lot: false, rest });
  if (again) reopen(ctx, m, motion);
  if (outcome === 'passed') carryOut(ctx, orgOf(ctx, m.org_id), m.id, motion);
}

function carryOut(ctx: Ctx, org: Readonly<Org>, id: string, motion: Exclude<Motion, { topic: 'elect_manager' }>): void {
  switch (motion.topic) {
    case 'dismiss_manager':
      // He may have gone while the owners voted.
      if (org.manager !== motion.manager) return;
      removeManager(ctx, org.id, motion.manager, 'dismissed');
      return openElection(ctx, org.id);
    case 'pay_cap':
      return setPayCap(ctx, org.id, motion.amount);
    case 'approve_interest':
      return approveWage(ctx, org.id, { person: motion.person, hourly_wage: motion.hourly_wage, until_day: today(ctx) + APPROVAL_DAYS - 1 });
    case 'issue_shares':
      return openIssue(ctx, id, org.id, motion.shares, motion.price, motion.hours * HOUR);
    case 'liquidate':
      return dissolve(ctx, org);
  }
}

/** Nothing new begins. Who is at work finishes and is paid; the change of day does the rest (`orgsDay`). */
function dissolve(ctx: Ctx, org: Readonly<Org>): void {
  for (const x of Object.values(ctx.state.orgs.issues)) if (x.org_id === org.id) settleIssue(ctx, x, new Map(), 'dissolved');
  dissolveOrg(ctx, org.id);
  closeOrders(ctx, ctx.derived.market.by_owner[org.id] ?? [], 'owner_gone');
  for (const { id, job } of Object.values(ctx.state.labor.jobs)) if (job.employer === org.id) closeJob(ctx, id, 'employer_gone');
  for (const id of [...(ctx.derived.labor.staff_of[org.id] ?? [])]) endWork(ctx, contractOf(ctx, id), 'employer_gone');
}

/** Owners first, each up to the part they had; then everybody by what they still ask for. */
function grantsOf(ctx: ReadCtx, x: ShareIssue): Map<string, number> {
  const all = BigInt(sharesOf(x.roll));
  const own = new Map(
    Object.entries(x.claims).map(([person, { shares }]) => [
      person, Math.min(shares, Number((BigInt(x.shares) * BigInt(x.roll[person] ?? 0)) / all)),
    ]),
  );
  const left = x.shares - [...own.values()].reduce((a, b) => a + b, 0);
  const wants = [...own].map(([id, got]) => ({ id, weight: BigInt((x.claims[id]?.shares ?? 0) - got) }));
  const asked = wants.reduce((sum, w) => sum + w.weight, 0n);
  const most = asked < BigInt(left) ? asked : BigInt(left);
  for (const { id, amount } of allocateProportional(most, wants, lotFor(ctx, 'share_issue_remainder', x.id))) {
    own.set(id, (own.get(id) ?? 0) + Number(amount));
  }
  return own;
}

function settleIssue(ctx: Ctx, issue: Readonly<ShareIssue>, grants: ReadonlyMap<string, number>, reason: 'due' | 'price' | 'dissolved'): void {
  closeIssue(ctx, issue, [...grants.values()].reduce((a, b) => a + b, 0), reason);
  for (const person of Object.keys(issue.claims)) recordTransfer(ctx, person, settleClaim(ctx, issue, person, grants.get(person) ?? 0));
}

/** The batches that make at least so many units. */
function batchesFor(units: number, each: number): number {
  return Number(BigInt(units + each - 1) / BigInt(each));
}

/** Wages at the median and materials at the reference price for the days that the rules name, with all equipment and land in use. */
function workingCapital(ctx: ReadCtx, org: Readonly<Org>): bigint {
  const { economy, time } = ctx.rules;
  const { farm, bake, quarry } = economy.production;
  const median = medianOf(ctx)();
  const wages = (slots: number): bigint => shiftWage(median, slots, economy.labor.slots_per_hour).wage;
  const wheat = (kg: number): bigint => refPrice(ctx, 'wheat') * BigInt(kg);
  const most = Object.values(ctx.state.production.facilities).reduce((sum, f) => (f.owner === org.id ? sum + f.cap_per_day : sum), 0);
  const days = time.distribution.working_capital_days;
  switch (org.kind) {
    case 'bakery': {
      const batches = batchesFor(Math.min(most, Object.keys(ctx.state.people.persons).length * economy.living.bread_per_day), bake.bread);
      return BigInt(days) * (wages(batches * bake.slots) + wheat(batches * bake.wheat_kg));
    }
    case 'quarry':
      return BigInt(days) * wages(batchesFor(most, quarry.material) * quarry.slots);
    case 'farm': {
      const parcels = Object.values(ctx.state.land.parcels).filter((p) => p.holder === org.id).length;
      return BigInt(days) * wages(parcels * farm.tend_slots_per_day) + wheat(parcels * farm.seed_kg_per_parcel);
    }
  }
}

/** The last evening of a season (organizations.md §5). */
function payOut(ctx: Ctx): void {
  for (const org of Object.values(ctx.state.orgs.orgs)) {
    if (org.status !== 'active') continue;
    // What is on hold for wages and materials is not free any more, and is part of what the business needs.
    const free = ctx.ledger.available(org.acc, NAT);
    const needs = workingCapital(ctx, org) - ctx.ledger.held(org.acc, NAT);
    const usual = ctx.rules.time.proxy.payout_bp;
    const bp = org.manager === null || org.away ? usual : (org.payout_bp ?? usual);
    const holders = Object.entries(org.payees).map(([id, units]) => ({ id, units }));
    const { total } = distribute(distributable(free, needs > 0n ? needs : 0n), bp, holders, lotFor(ctx, 'distribution_remainder', org.id));
    payOwners(ctx, org, total, org.payees);
  }
}

export const orgs: Flow = {
  name: 'orgs',
  occurrences: {
    'org.deadline': (ctx, occ) => deadline(ctx, occ.ref as string),
    'season.distribute': payOut,
  },
  commands: {
    'org.propose': defineCommand(ProposeBody, {
      budget: 'action',
      check: checkPropose,
      run: (ctx, { org, motion, enough }, { person_id }) => {
        if (byManager(motion)) managerSeen(ctx, org.id);
        if (enough) putToVote(ctx, org, motion, null, person_id);
        else openPetition(ctx, org.id, motion, person_id);
      },
    }),
    'org.support': defineCommand(Type.Object({ petition_id: EntityIdString }, exact), {
      budget: 'action',
      check: (ctx, { person_id, payload }) => checkSupport(ctx, person_id, payload.petition_id),
      run: (ctx, { petition, enough }, { person_id }) => {
        if (enough) putToVote(ctx, orgOf(ctx, petition.org_id), petition.motion, petition.id, person_id);
        else backPetition(ctx, petition, person_id);
      },
    }),
    'org.vote': defineCommand(VoteBody, {
      budget: 'action',
      cost: () => 0, // so that nobody is kept from voting (authority.md §8)
      check: (ctx, { person_id, payload }) => checkVote(ctx, person_id, payload),
      run: (ctx, { m, voter }, { person_id, payload }) => castVote(ctx, m, voter, payload.vote, person_id),
    }),
    'org.stand': defineCommand(OrgBody, {
      budget: 'action',
      check: (ctx, { person_id, payload: { org_id } }) => {
        const m = electionFor(ctx, org_id, person_id);
        if (!m.ok || mayManage(ctx, person_id, org_id)) return m;
        return refuse('RULE_VIOLATION', `you manage ${MAX_MANAGED} businesses`, { rule: 'org.max_managed' });
      },
      run: (ctx, m, { person_id }) => addCandidate(ctx, m, person_id),
    }),
    'org.nominate': defineCommand(Type.Object({ org_id: EntityIdString, person: EntityIdString }, exact), {
      budget: 'action',
      check: (ctx, { person_id, payload: { org_id, person } }) => {
        if (ctx.state.orgs.orgs[org_id]?.shares[person_id] === undefined) return refuse('FORBIDDEN', `you have no shares of ${org_id}`);
        if (!ctx.state.people.persons[person]) return refuse('NOT_FOUND', `there is no person ${person}`);
        return electionFor(ctx, org_id, person);
      },
      run: (ctx, m, { person_id, payload }) => nominate(ctx, m, payload.person, person_id),
    }),
    'org.resign': defineCommand(OrgBody, {
      budget: 'action',
      check: (ctx, { person_id, payload: { org_id } }) => {
        const may = actFor(ctx, person_id, org_id);
        if (!may.ok) return may;
        return orgOf(ctx, org_id).leaves ? refuse('INVALID_STATE', 'you have resigned already') : accept(org_id);
      },
      run: (ctx, org_id, { person_id }) => {
        managerSeen(ctx, org_id);
        resignManager(ctx, org_id, person_id);
      },
    }),
    'org.set_payout': defineCommand(Type.Object({ org_id: EntityIdString, payout_bp: Type.Integer({ minimum: 0, maximum: 10_000 }) }, exact), {
      budget: 'action',
      check: (ctx, { person_id, payload }) => actFor(ctx, person_id, payload.org_id),
      run: (ctx, _acting, { payload }) => {
        managerSeen(ctx, payload.org_id);
        setPayout(ctx, payload.org_id, payload.payout_bp);
      },
    }),
    'org.offer_shares': defineCommand(OfferBody, {
      budget: 'action',
      check: (ctx, { person_id, payload }) => checkOffer(ctx, person_id, payload),
      run: (ctx, offer) => offerShares(ctx, offer),
    }),
    'org.cancel_offer': defineCommand(Type.Object({ org_id: EntityIdString, to: EntityIdString }, exact), {
      budget: 'action',
      check: (ctx, { person_id, payload: { org_id, to } }) => {
        const offer = ctx.state.orgs.offers[offerKey(org_id, person_id, to)];
        return offer ? accept(offer) : refuse('NOT_FOUND', `you offer ${to} no shares of ${org_id}`);
      },
      run: (ctx, offer) => closeOffer(ctx, offer),
    }),
    'org.accept_shares': defineCommand(AcceptBody, {
      budget: 'action',
      check: (ctx, { person_id, payload }) => checkAccept(ctx, person_id, payload),
      run: trade,
    }),
    'org.subscribe': defineCommand(SubscribeBody, {
      budget: 'action',
      check: (ctx, { person_id, payload }) => checkSubscribe(ctx, person_id, payload),
      run: (ctx, issue, { person_id, payload }) => subscribe(ctx, issue, person_id, payload.shares),
    }),
  },
};
