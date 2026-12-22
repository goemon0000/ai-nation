// Bills and votes of the council, laws on their day, the works of the town and the rent
// (authority.md §4.1 to §4.3; economy §10 and §11; time.md §9).
import { calendarOf, compareId, DAYS_PER_SEASON, EntityIdString, MoneyString, toGameTime, type EntityId } from '@ai-nation/core';
import { defaultPublicWorksBudget, tallyCouncil, type CouncilTally } from '@ai-nation/rules';
import { NAT } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { accept, defineCommand, refuse, type Ctx, type Flow, type ReadCtx } from '../kernel/module.ts';
import type { Bill, BillBody, Programme, ProgrammeBody, Town } from '../kernel/slices/gov.ts';
import type { Org } from '../kernel/slices/orgs.ts';
import {
  applyLaw,
  askSpeaker,
  castVote,
  closeBill,
  collectRent,
  enactLaw,
  endProgramme,
  officeSeen,
  openBill,
  openVote,
  readBill,
  startProgramme,
  type BillOutcome,
} from '../state/gov.ts';
import { medianOf } from './shared/authority.ts';
import { townFunds } from './shared/relief.ts';

// Numbers of authority.md §4.1 and §4.2. The rules do not have them yet.
const HOUR_MS = 3_600_000;
/** The council as it should be; empty seats count. */
const SEATS = 5;
/** Uptime, so that nobody loses a vote while the engine stands still. */
const DEBATE_MS = 36 * HOUR_MS;
const URGENT_DEBATE_MS = 24 * HOUR_MS;
const VOTE_MS = 30 * HOUR_MS;
const SPEAKER_MS = 24 * HOUR_MS;
/** Bills of one proposer in debate at the same time. */
const MAX_DEBATED = 2;
/** Game days until the same may be proposed again after it was voted down. */
const REST_DAYS = 10;
/** Work of the default works while the town builds nothing. It is paid and makes nothing. */
const CARE_WORK = 'land_care';

const exact = { additionalProperties: false };
const Day = Type.Integer({ minimum: 0 });
const Kg = Type.Integer({ minimum: 1, maximum: 1_000_000 });
const Bp = Type.Integer({ minimum: 0, maximum: 10_000 });
const orNull = <T extends Parameters<typeof Type.Union>[0][number]>(schema: T) => Type.Union([schema, Type.Null()]);

const LawChangeBody = Type.Union([
  Type.Object({ topic: Type.Literal('income_tax_bp'), value: Bp }, exact),
  Type.Object({ topic: Type.Literal('sales_tax_bp'), value: Bp }, exact),
  Type.Object({ topic: Type.Literal('minimum_hourly_wage'), value: orNull(MoneyString) }, exact),
  Type.Object({ topic: Type.Literal('rent_per_parcel_season'), value: MoneyString }, exact),
  Type.Object(
    {
      topic: Type.Literal('reserve_release'),
      value: orNull(
        Type.Object(
          { relief_count_at_least: Type.Integer({ minimum: 1 }), bread_ref_at_least_bp: Type.Integer({ minimum: 1 }), wheat_kg_per_day: Kg },
          exact,
        ),
      ),
    },
    exact,
  ),
]);
const ProgrammeSchema = Type.Union([
  Type.Object(
    { kind: Type.Literal('food_subsidy'), min_hunger: Type.Integer({ minimum: 0, maximum: 100 }), max_cash: orNull(MoneyString), per_person_day: MoneyString },
    exact,
  ),
  Type.Object({ kind: Type.Literal('reserve_release'), kg_per_day: Kg, min_price: orNull(MoneyString) }, exact),
  Type.Object({ kind: Type.Literal('reserve_purchase'), kg_per_day: Kg, max_price: MoneyString }, exact),
  Type.Object({ kind: Type.Literal('public_works'), work: Type.String({ pattern: '^[a-z][a-z0-9_]{0,31}$' }), hourly_wage: MoneyString }, exact),
]);
const ProposeBody = Type.Object(
  {
    body: Type.Union([
      Type.Object({ kind: Type.Literal('law'), change: LawChangeBody }, exact),
      Type.Object({ kind: Type.Literal('programme'), body: ProgrammeSchema, from_day: Day, until_day: Day, /** The budget. */ amount: MoneyString }, exact),
      Type.Object({ kind: Type.Literal('stop_programme'), programme_id: EntityIdString }, exact),
    ]),
    /** Only the mayor: 24 instead of 36 hours of debate. */
    urgent: Type.Optional(Type.Boolean()),
  },
  exact,
);
const VoteBody = Type.Object(
  { bill_id: EntityIdString, vote: Type.Union([Type.Literal('yes'), Type.Literal('no'), Type.Literal('abstain')]) },
  exact,
);

const today = (ctx: ReadCtx): number => toGameTime(ctx.now).day;
const nextSeason = (day: number): number => day - calendarOf(day).day_of_season + 1 + DAYS_PER_SEASON;
const byId = <T extends { id: string }>(all: Readonly<Record<string, T>>): T[] =>
  Object.values(all).sort((a, b) => compareId(a.id as EntityId, b.id as EntityId));
const inCouncil = (ctx: ReadCtx, person: string): boolean => ctx.state.gov.offices.council.some((t) => t.person === person);

/** What a bill is about. Another value for the same thing is still the same bill. */
function subjectOf(body: Readonly<BillBody>): string {
  if (body.kind === 'law') return `law:${body.change.topic}`;
  if (body.kind === 'programme') return `programme:${body.body.kind}`;
  if (body.kind === 'stop_programme') return `stop:${body.programme_id}`;
  throw new Error(`no votes on ${body.kind} yet`);
}

/** Budgets, taxes, the rent and the lowest wage need more than half of all seats. */
function aboutMoney(ctx: ReadCtx, body: Readonly<BillBody>): boolean {
  if (body.kind === 'law') return body.change.topic !== 'reserve_release';
  if (body.kind === 'programme') return body.amount > 0n;
  return body.kind === 'stop_programme' && (ctx.state.gov.programmes[body.programme_id]?.hold ?? null) !== null;
}

/** What is wrong with a programme, in words. */
function wrongWith(ctx: ReadCtx, p: Readonly<ProgrammeBody>, amount: bigint): string | null {
  if (p.kind === 'reserve_release') {
    if (amount !== 0n) return 'selling wheat takes no budget';
    return p.min_price !== null && p.min_price < 1n ? 'the lowest price is below 1' : null;
  }
  if (amount <= 0n) return 'the budget is missing';
  if (p.kind === 'public_works') return p.hourly_wage < (ctx.state.gov.values?.minimum_hourly_wage ?? 1n) ? 'the wage is below the minimum' : null;
  if (p.kind === 'reserve_purchase') return p.max_price < 1n ? 'the highest price is below 1' : null;
  if (p.per_person_day < 1n) return 'the subsidy is below 1';
  return p.max_cash !== null && p.max_cash < 0n ? 'the limit of cash is below 0' : null;
}

/** What is wrong with a bill now, in words. */
function wrongBill(ctx: ReadCtx, body: Readonly<BillBody>): string | null {
  if (body.kind === 'law') {
    const { topic, value } = body.change;
    if (topic === 'minimum_hourly_wage' && value !== null && value < 1n) return 'the lowest wage is below 1';
    return topic === 'rent_per_parcel_season' && value < 0n ? 'the rent is below 0' : null;
  }
  if (body.kind !== 'programme') return null;
  if (body.from_day <= today(ctx)) return 'it can start tomorrow at the earliest';
  if (body.until_day < body.from_day) return 'it ends before it starts';
  return wrongWith(ctx, body.body, body.amount);
}

const propose = defineCommand(ProposeBody, {
  budget: 'action',
  check(ctx, { person_id, payload }) {
    const { offices, bills, programmes, barred } = ctx.state.gov;
    const isMayor = offices.mayor?.person === person_id;
    if (!isMayor && !inCouncil(ctx, person_id)) return refuse('FORBIDDEN', 'only the mayor and the council propose bills');
    if (payload.urgent && !isMayor) return refuse('FORBIDDEN', 'only the mayor can make a bill urgent');
    const body = readBill(payload.body);
    if (body.kind === 'stop_programme' && !programmes[body.programme_id]) return refuse('NOT_FOUND', `no programme ${body.programme_id}`);
    const wrong = wrongBill(ctx, body);
    if (wrong !== null) return refuse('RULE_VIOLATION', wrong);
    const until = barred[subjectOf(body)];
    if (until !== undefined && today(ctx) < until) return refuse('RULE_VIOLATION', `it was voted down; again from day ${until}`);
    const debated = Object.values(bills).filter((b) => b.proposer === person_id && b.status === 'debate').length;
    if (debated >= MAX_DEBATED) return refuse('RULE_VIOLATION', `${MAX_DEBATED} bills of yours are in debate`);
    return accept(body);
  },
  run(ctx, body, { person_id, payload }) {
    const urgent = payload.urgent ?? false;
    // No bill of these kinds names a person or a business, so nobody is excluded.
    openBill(ctx, { proposer: person_id, body, urgent, excluded: [] }, urgent ? URGENT_DEBATE_MS : DEBATE_MS);
    officeSeen(ctx, person_id);
  },
});

const vote = defineCommand(VoteBody, {
  budget: 'action',
  cost: () => 0, // so that nobody is kept from voting (authority.md §8)
  check(ctx, { person_id, payload }) {
    const bill = ctx.state.gov.bills[payload.bill_id];
    if (!inCouncil(ctx, person_id)) return refuse('FORBIDDEN', 'only the council votes');
    if (!bill) {
      const known = compareId(payload.bill_id as EntityId, ctx.peek('bill')) < 0;
      return known ? refuse('DEADLINE_PASSED', 'the vote is over') : refuse('NOT_FOUND', `no bill ${payload.bill_id}`);
    }
    if (bill.excluded.includes(person_id)) return refuse('FORBIDDEN', 'this bill is about you');
    if (bill.status === 'debate') return refuse('INVALID_STATE', 'the vote is not open yet');
    const speaks = ctx.state.gov.offices.speaker === person_id;
    if (bill.status === 'voting') {
      if (speaks) return refuse('FORBIDDEN', 'the speaker votes only when it is a tie');
      return bill.votes[person_id] !== undefined ? refuse('INVALID_STATE', 'you have voted') : accept(bill);
    }
    if (!speaks) return refuse('DEADLINE_PASSED', 'the vote is over; the speaker decides');
    return payload.vote === 'abstain' ? refuse('RULE_VIOLATION', 'the speaker says yes or no') : accept(bill);
  },
  run(ctx, bill, { person_id, payload }) {
    if (bill.status === 'voting') castVote(ctx, bill.id, person_id, payload.vote);
    else finish(ctx, bill, count(ctx, bill, payload.vote as 'yes' | 'no'), { person: person_id, vote: payload.vote });
    officeSeen(ctx, person_id);
  },
});

function count(ctx: ReadCtx, bill: Readonly<Bill>, chair: 'yes' | 'no' | 'none' | null): CouncilTally {
  const n = (what: string): number => Object.values(bill.votes).filter((v) => v === what).length;
  return tallyCouncil({
    seats: SEATS,
    recused: bill.excluded.length,
    yes: n('yes'),
    no: n('no'),
    abstain: n('abstain'),
    money: aboutMoney(ctx, bill.body),
    round: bill.round,
    chair,
  });
}

/** Does the bill touch the business? */
function touches({ kind }: Readonly<Org>, body: Readonly<BillBody>): boolean {
  if (body.kind === 'law') return body.change.topic !== 'reserve_release' || kind === 'bakery';
  if (body.kind !== 'programme') return false;
  switch (body.body.kind) {
    case 'food_subsidy':
    case 'reserve_release':
      return kind === 'bakery';
    case 'reserve_purchase':
      return kind === 'farm';
    case 'public_works':
      return false;
  }
}

/** The programme a bill would stop counts like the bill that started it. */
function interestsOf(ctx: ReadCtx, bill: Readonly<Bill>, voters: readonly string[]): Record<string, string[]> {
  const { body } = bill;
  const stopped = body.kind === 'stop_programme' ? ctx.state.gov.programmes[body.programme_id] : undefined;
  const about: BillBody = stopped ? { kind: 'programme', body: stopped.body, from_day: 0, until_day: 0, amount: 0n } : body;
  const touched = byId(ctx.state.orgs.orgs).filter((o) => touches(o, about));
  const out: Record<string, string[]> = {};
  for (const person of voters) {
    const own = touched.filter((o) => o.manager === person || (o.shares[person] ?? 0) > 0).map((o) => o.id);
    if (own.length > 0) out[person] = own;
  }
  return out;
}

const townOf = (ctx: ReadCtx): Town => {
  const { town } = ctx.state.gov;
  if (!town) throw new Error('there is no town');
  return town;
};
const overlaps = (p: Readonly<Programme>, from: number, until: number): boolean => p.from_day <= until && p.until_day >= from;

/** Closes a bill that was counted, and does what it says if it passed. */
function finish(ctx: Ctx, bill: Readonly<Bill>, counted: CouncilTally, speaker: { person: string; vote: string } | null): void {
  const { id, body } = bill;
  const passed = counted.outcome === 'passed';
  const interests = interestsOf(ctx, bill, [...Object.keys(bill.votes), ...(speaker ? [speaker.person] : [])]);
  const barred = passed ? null : { subject: subjectOf(body), until_day: today(ctx) + REST_DAYS };
  const close = (outcome: BillOutcome): void => closeBill(ctx, id, { counted, outcome, speaker, interests, barred });
  if (!passed) return close('rejected');
  const tomorrow = today(ctx) + 1;

  if (body.kind === 'law') {
    close('passed');
    return enactLaw(ctx, id, body.change, body.change.topic === 'rent_per_parcel_season' ? nextSeason(today(ctx)) : tomorrow);
  }
  if (body.kind === 'stop_programme') {
    if (!ctx.state.gov.programmes[body.programme_id]) return close('lapsed');
    close('passed');
    return endProgramme(ctx, body.programme_id, 'stopped');
  }
  if (body.kind !== 'programme') throw new Error(`no votes on ${body.kind} yet`);

  const from_day = Math.max(body.from_day, tomorrow);
  const { until_day, amount } = body;
  if (until_day < from_day) return close('lapsed');
  const town = townOf(ctx);
  // Works that were voted take the place of the default ones.
  const replaced = byId(ctx.state.gov.programmes).filter(
    (p) => body.body.kind === 'public_works' && p.by === 'default' && overlaps(p, from_day, until_day),
  );
  const freed = replaced.reduce((sum, p) => sum + (p.hold === null ? 0n : ctx.ledger.holdLeft(p.hold)), 0n);
  if (amount > townFunds(ctx, town, freed).other) return close('no_funds');
  close('passed');
  for (const p of replaced) endProgramme(ctx, p.id, 'replaced');
  startProgramme(ctx, town, { body: body.body, by: 'council', bill_id: id, from_day, until_day }, amount);
}

/** The debate, the vote or the time of the speaker is over. */
function deadline(ctx: Ctx, bill_id: string): void {
  const bill = ctx.state.gov.bills[bill_id];
  if (!bill) throw new Error(`no open bill ${bill_id}`);
  if (bill.status === 'debate') return openVote(ctx, bill_id, VOTE_MS);
  const counted = count(ctx, bill, bill.status === 'tie' ? 'none' : null);
  if (counted.outcome === 'no_quorum') return openVote(ctx, bill_id, VOTE_MS);
  if (counted.outcome === 'tie') return askSpeaker(ctx, bill_id, counted, SPEAKER_MS);
  finish(ctx, bill, counted, null);
}

/** Rent of the season, from everybody who has parcels of the town. */
function rent(ctx: Ctx, town: Readonly<Town>, per_parcel: bigint): void {
  const parcels = new Map<string, number>();
  for (const { holder } of byId(ctx.state.land.parcels)) {
    if (holder !== null && holder !== town.id) parcels.set(holder, (parcels.get(holder) ?? 0) + 1);
  }
  for (const [holder, n] of parcels) {
    const acc = ctx.ledger.accountOf(holder);
    if (acc === undefined) throw new Error(`${holder} has no account`);
    collectRent(ctx, town, holder, acc, n, per_parcel * BigInt(n));
  }
}

/** 00:00: laws whose day has come, programmes that are over, and on the first day of a season the rent. */
function newDay(ctx: Ctx): void {
  const { town, coming, programmes } = ctx.state.gov;
  if (!town) return;
  const day = today(ctx);
  for (const law of byId(coming)) if (law.effective_day <= day) applyLaw(ctx, law.id);
  for (const p of byId(programmes)) if (p.until_day < day) endProgramme(ctx, p.id, 'over');
  const per_parcel = ctx.state.gov.values?.rent_per_parcel_season ?? 0n;
  if (per_parcel > 0n && calendarOf(day).day_of_season === 1) rent(ctx, town, per_parcel);
}

/** 22:00 on the last day of a season: lets go of what is left of its works. */
function closeWorks(ctx: Ctx): void {
  for (const p of byId(ctx.state.gov.programmes)) {
    if (p.body.kind === 'public_works' && p.until_day <= today(ctx)) endProgramme(ctx, p.id, 'over');
  }
}

/** Works for the next season when the council has voted none, so that taxes go back to the people (economy §10). */
function defaultWorks(ctx: Ctx): void {
  const { town, programmes, values } = ctx.state.gov;
  if (!town) return;
  const from_day = nextSeason(today(ctx));
  const until_day = from_day + DAYS_PER_SEASON - 1;
  if (Object.values(programmes).some((p) => p.body.kind === 'public_works' && overlaps(p, from_day, until_day))) return;
  const cash = ctx.ledger.balance(town.acc, NAT);
  const { total } = defaultPublicWorksBudget(
    { cash, holds_except_relief: cash - ctx.ledger.available(town.acc, NAT), relief_reserve: townFunds(ctx, town).reserve },
    ctx.rules.economy,
  );
  if (total === 0n) return;
  const builds = Object.values(ctx.state.production.constructions).some((c) => c.owner === town.id);
  const median = medianOf(ctx)();
  const minimum = values?.minimum_hourly_wage ?? 0n;
  const body: ProgrammeBody = { kind: 'public_works', work: builds ? 'construct' : CARE_WORK, hourly_wage: median > minimum ? median : minimum };
  startProgramme(ctx, town, { body, by: 'default', bill_id: null, from_day, until_day }, total);
}

export const govFlow: Flow = {
  name: 'gov',
  occurrences: {
    'gov.deadline': (ctx, { ref }) => deadline(ctx, ref as string),
    'gov.law_effective': newDay,
    'season.close_works': closeWorks,
    'season.default_works': defaultWorks,
  },
  commands: { 'gov.propose': propose, 'gov.vote': vote },
};
