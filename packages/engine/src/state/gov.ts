// The town: every event that changes it (slice in kernel/slices/gov.ts).
import { compareId, toGameTime, type EntityId, type EventEnvelope } from '@ai-nation/core';
import { EXT, NAT, qtyToAmt, type LedgerOp } from '@ai-nation/ledger';
import type { CommonData } from '../kernel/apply.ts';
import { thaw } from '../kernel/data.ts';
import type { Ctx, ReadCtx, SchedRequest, StateModule } from '../kernel/module.ts';
import { scopeOf } from '../kernel/slices/common.ts';
import type { Bill, BillBody, ComingLaw, GovSlice, LawChange, LawValues, Offices, Programme, ProgrammeBody, Term, Town } from '../kernel/slices/gov.ts';

const DEADLINE = 'gov.deadline';

/** Purpose of the money kept for people who come later (economy §12). */
const NEWCOMERS = 'newcomer_fund';

/** Money as text. */
type LawData = Omit<LawValues, 'minimum_hourly_wage' | 'rent_per_parcel_season'> & {
  minimum_hourly_wage: string | null;
  rent_per_parcel_season: string;
};
type TownFounded = Town & { values: LawData };

/** The same with its money as text, for events and commands. */
export type AsText<T> = T extends bigint ? string : T extends object ? { [K in keyof T]: AsText<T[K]> } : T;
function asText<T>(value: T): AsText<T> {
  if (typeof value === 'bigint') return `${value}` as AsText<T>;
  if (Array.isArray(value)) return value.map(asText) as AsText<T>;
  if (typeof value !== 'object' || value === null) return value as AsText<T>;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, asText(v)])) as AsText<T>;
}
const money = (text: string | null): bigint | null => (text === null ? null : BigInt(text));

function readChange(c: AsText<LawChange>): LawChange {
  if (c.topic === 'minimum_hourly_wage') return { topic: c.topic, value: money(c.value) };
  if (c.topic === 'rent_per_parcel_season') return { topic: c.topic, value: BigInt(c.value) };
  return thaw(c);
}
function readProgramme(b: AsText<ProgrammeBody>): ProgrammeBody {
  switch (b.kind) {
    case 'food_subsidy':
      return { kind: b.kind, min_hunger: b.min_hunger, max_cash: money(b.max_cash), per_person_day: BigInt(b.per_person_day) };
    case 'reserve_release':
      return { kind: b.kind, kg_per_day: b.kg_per_day, min_price: money(b.min_price) };
    case 'reserve_purchase':
      return { kind: b.kind, kg_per_day: b.kg_per_day, max_price: BigInt(b.max_price) };
    case 'public_works':
      return { kind: b.kind, work: b.work, hourly_wage: BigInt(b.hourly_wage) };
  }
}
/** A bill as written in an event or a command. */
export function readBill(b: AsText<BillBody>): BillBody {
  if (b.kind === 'law') return { kind: b.kind, change: readChange(b.change) };
  if (b.kind === 'programme') {
    return { kind: b.kind, body: readProgramme(b.body), from_day: b.from_day, until_day: b.until_day, amount: BigInt(b.amount) };
  }
  return thaw(b);
}

/** Votes for, against and neither. The one of the speaker counts too when it decided. */
export interface Counted { yes: number; no: number; abstain: number }
/** `no_funds`: voted, but the money is not there. `lapsed`: voted, and there is nothing left to do. */
export type BillOutcome = 'passed' | 'rejected' | 'no_funds' | 'lapsed';

type TermOffice = 'mayor' | 'council';
type OfficeSet =
  | { office: TermOffice; term: Term }
  | { office: 'acting_mayor' | 'speaker'; person: string | null };
interface OfficeSeen { person: string; seen_ms: number }
interface BillOpened { bill: AsText<Omit<Bill, 'status' | 'round' | 'votes' | 'deadline_no'>> }
interface VoteOpened { bill_id: string; round: 1 | 2; /** Of the round before. */ votes: Record<string, string> }
interface VoteCast { bill_id: string; person: string; vote: string }
interface VoteTied extends Counted { bill_id: string; votes: Record<string, string> }
interface BillClosed extends Counted {
  bill_id: string;
  proposer: string | null;
  body: AsText<BillBody>;
  outcome: BillOutcome;
  round: 1 | 2;
  votes: Record<string, string>;
  /** Who decided a tie; null = nobody had to, or nobody did in time. */
  speaker: { person: string; vote: string } | null;
  /** Voter -> businesses touched by the bill that the voter manages or has shares of. */
  interests: Record<string, string[]>;
  /** What may not be proposed again before `until_day`; null = nothing. */
  barred: { subject: string; until_day: number } | null;
}
interface LawEnacted { bill_id: string; law: AsText<ComingLaw> }
interface LawApplied { law_id: string; change: AsText<LawChange> }
interface ProgrammeStarted { programme: AsText<Programme>; amount: string }
interface ProgrammeEnded { programme_id: string; reason: ProgrammeEnd; /** Money that is free again. */ left: string }
interface RentPaid { holder: string; parcels: number; due: string; paid: string }
interface SubsidyPaid { programme_id: string; person: string; amount: string }
/** Something for the council to talk about; no bill by itself. */
interface AgendaNoted { topic: 'relief_shortfall'; day: number; persons: number; reasons: string[] }

/** `over` = its last day, `stopped` by a vote, `replaced` by works that were voted. */
export type ProgrammeEnd = 'over' | 'stopped' | 'replaced';

const data = <T>(event: EventEnvelope): T & CommonData => event.data as T & CommonData;

const byPerson = (a: Term, b: Term): number => compareId(a.person as EntityId, b.person as EntityId);

function billOf(own: Readonly<GovSlice>, id: string): Bill {
  const bill = own.bills[id];
  if (!bill) throw new Error(`no open bill ${id}`);
  return bill;
}
/** Number of the deadline that the event has set for the bill. */
function deadlineIn(event: EventEnvelope, bill_id: string): number {
  const entry = data(event).sched?.wait?.find((w) => w.kind === DEADLINE && w.ref === bill_id);
  if (!entry) throw new Error(`${event.type}: no deadline for ${bill_id}`);
  return entry.no;
}

export const gov: StateModule<'gov'> = {
  slice: 'gov',
  appliers: {
    'gov.town_founded@1': (own, event) => {
      if (own.town) throw new Error(`the town is ${own.town.id} already`);
      const { id, name, acc, newcomer_hold, values: v } = data<TownFounded>(event);
      own.town = { id, name, acc, newcomer_hold };
      own.values = {
        income_tax_bp: v.income_tax_bp,
        sales_tax_bp: v.sales_tax_bp,
        minimum_hourly_wage: v.minimum_hourly_wage === null ? null : BigInt(v.minimum_hourly_wage),
        rent_per_parcel_season: BigInt(v.rent_per_parcel_season),
        reserve_release: thaw(v.reserve_release),
      };
    },
    'gov.office_set@1': (own, event) => {
      const d = data<OfficeSet>(event);
      if (!('term' in d)) own.offices[d.office] = d.person;
      else if (d.office === 'mayor') own.offices.mayor = thaw(d.term);
      else own.offices.council = [...own.offices.council.filter((t) => t.person !== d.term.person), thaw(d.term)].sort(byPerson);
    },
    'gov.office_seen@1': (own, event) => {
      const { person, seen_ms } = data<OfficeSeen>(event);
      for (const term of termsOf(own.offices, person)) term.seen_ms = seen_ms;
    },
    'gov.bill_opened@1': (own, event) => {
      const { bill } = data<BillOpened>(event);
      own.bills[bill.id] = {
        id: bill.id,
        proposer: bill.proposer,
        body: readBill(bill.body),
        status: 'debate',
        urgent: bill.urgent,
        round: 1,
        opened_at: bill.opened_at,
        excluded: [...bill.excluded],
        votes: {},
        deadline_no: deadlineIn(event, bill.id),
      };
    },
    'gov.vote_opened@1': (own, event) => {
      const { bill_id, round } = data<VoteOpened>(event);
      const bill = billOf(own, bill_id);
      Object.assign(bill, { status: 'voting', round, votes: {}, deadline_no: deadlineIn(event, bill_id) } satisfies Partial<Bill>);
    },
    'gov.vote_cast@1': (own, event) => {
      const { bill_id, person, vote } = data<VoteCast>(event);
      billOf(own, bill_id).votes[person] = vote;
    },
    'gov.vote_tied@1': (own, event) => {
      const { bill_id } = data<VoteTied>(event);
      const bill = billOf(own, bill_id);
      Object.assign(bill, { status: 'tie', deadline_no: deadlineIn(event, bill_id) } satisfies Partial<Bill>);
    },
    'gov.bill_closed@1': (own, event) => {
      const { bill_id, barred } = data<BillClosed>(event);
      billOf(own, bill_id);
      delete own.bills[bill_id];
      const { day } = toGameTime(event.game_time);
      for (const [subject, until] of Object.entries(own.barred)) if (until <= day) delete own.barred[subject];
      if (barred) own.barred[barred.subject] = barred.until_day;
    },
    'gov.law_enacted@1': (own, event) => {
      const { law } = data<LawEnacted>(event);
      own.coming[law.id] = { id: law.id, change: readChange(law.change), effective_day: law.effective_day };
    },
    'gov.law_applied@1': (own, event) => {
      const { law_id } = data<LawApplied>(event);
      const law = own.coming[law_id];
      if (!law || !own.values) throw new Error(`${law_id} is not a law that waits`);
      own.values = { ...own.values, [law.change.topic]: law.change.value };
      own.in_force[law.change.topic] = { id: law_id, since_day: toGameTime(event.game_time).day };
      delete own.coming[law_id];
    },
    'gov.programme_started@1': (own, event) => {
      const { programme: p } = data<ProgrammeStarted>(event);
      own.programmes[p.id] = { ...p, body: readProgramme(p.body) };
    },
    'gov.programme_ended@1': (own, event) => {
      const { programme_id } = data<ProgrammeEnded>(event);
      if (!own.programmes[programme_id]) throw new Error(`no programme ${programme_id}`);
      delete own.programmes[programme_id];
    },
    // Moves money only.
    'gov.rent_paid@1': () => {},
    'gov.subsidy_paid@1': () => {},
    // Only tells.
    'gov.agenda_noted@1': () => {},
  },
  derive: () => null,
  refs: { [DEADLINE]: (state, ref, no) => state.gov.bills[ref]?.deadline_no === no },
  invariants: ({ gov: own, ledger }) => {
    const { town } = own;
    if (!town) return own.values ? ['gov: there are laws and no town'] : [];
    const out: string[] = [];
    if (!own.values) out.push(`gov: ${town.id} has no laws`);
    if (ledger.accounts[town.acc]?.owner !== town.id) out.push(`gov: ${town.acc} is not the account of ${town.id}`);
    if (town.newcomer_hold !== null) {
      const h = ledger.holds[town.newcomer_hold];
      if (h?.acc !== town.acc || h.purpose !== NEWCOMERS) out.push(`gov: ${town.newcomer_hold} is not the fund for newcomers`);
    }
    const { mayor, council, speaker } = own.offices;
    const seats = new Set(council.map((t) => t.person));
    if (seats.size !== council.length) out.push('gov: somebody has two seats in the council');
    if (mayor && seats.has(mayor.person)) out.push(`gov: ${mayor.person} is mayor and in the council`);
    if (speaker !== null && !seats.has(speaker)) out.push(`gov: the speaker ${speaker} is not in the council`);
    for (const bill of Object.values(own.bills)) {
      for (const person of Object.keys(bill.votes)) {
        if (!seats.has(person) || bill.excluded.includes(person)) out.push(`gov: ${person} has no vote on ${bill.id}`);
      }
      if (bill.status === 'debate' && Object.keys(bill.votes).length > 0) out.push(`gov: votes on ${bill.id} before it was opened`);
    }
    for (const p of Object.values(own.programmes)) {
      if (p.hold === null) continue;
      const h = ledger.holds[p.hold];
      // The ledger drops a hold once it is spent to the last coin.
      if (h && (h.acc !== town.acc || h.purpose !== p.body.kind || h.ref !== p.id)) out.push(`gov: the money of ${p.id} is on hold for something else`);
    }
    return out;
  },
};

const termsOf = ({ mayor, council }: Offices, person: string): Term[] => [...(mayor ? [mayor] : []), ...council].filter((t) => t.person === person);

/** `nat` can be used from the start; `fund` is on the same account, held for newcomers. */
export interface NewTown {
  name: string;
  nat: bigint;
  fund: bigint;
  wheat_kg: number;
}

/** The town with its account, its reserve and the laws of the rules. Returns its ID. */
export function foundTown(ctx: Ctx, { name, nat, fund, wheat_kg }: NewTown): string {
  const id = ctx.peek('gov');
  const acc = ctx.peek('acc');
  const hld = ctx.peek('hld');
  const laws = ctx.rules.economy.initial_laws;
  const wheat = qtyToAmt(wheat_kg);
  const ledger: LedgerOp[] = [{ op: 'open', acc, owner: id, kind: 'entity' }];
  if (nat + fund > 0n) ledger.push({ op: 'post', asset: NAT, legs: [[EXT.issue, `-${nat + fund}`], [acc, `${nat + fund}`]] });
  if (wheat > 0n) ledger.push({ op: 'post', asset: 'wheat', legs: [[EXT.produce, `-${wheat}`], [acc, `${wheat}`]] });
  if (fund > 0n) ledger.push({ op: 'hold', id: hld, acc, asset: NAT, amt: `${fund}`, purpose: NEWCOMERS, ref: id });
  ctx.emit({
    type: 'gov.town_founded@1',
    visibility: 'public',
    data: {
      id,
      name,
      acc,
      newcomer_hold: fund > 0n ? hld : null,
      values: {
        income_tax_bp: laws.income_tax_bp,
        sales_tax_bp: laws.sales_tax_bp,
        minimum_hourly_wage: null,
        rent_per_parcel_season: `${laws.rent_per_parcel_season}`,
        reserve_release: laws.reserve_release,
      },
    } satisfies TownFounded,
    ledger,
    alloc: fund > 0n ? [id, acc, hld] : [id, acc],
  });
  return id;
}

/** Puts a person into an office. A term starts today and is seen as active now. */
export function setOffice(
  ctx: Ctx,
  seat: { office: TermOffice; person: string; until_day: number } | { office: 'acting_mayor' | 'speaker'; person: string | null },
): void {
  const { office, person } = seat;
  const set: OfficeSet =
    office === 'mayor' || office === 'council'
      ? { office, term: { person, from_day: toGameTime(ctx.now).day, until_day: seat.until_day, seen_ms: ctx.state.progress.uptime_ms, missed: 0 } }
      : { office, person };
  ctx.emit({ type: 'gov.office_set@1', visibility: 'public', data: { ...set } });
}

/** The person has just done something in the office. Say it last: it comes after what was done. */
export function officeSeen(ctx: Ctx, person: string): void {
  const seen_ms = ctx.state.progress.uptime_ms;
  if (termsOf(ctx.state.gov.offices, person).every((t) => t.seen_ms === seen_ms)) return;
  // Not public: during a vote it would show who has voted.
  ctx.emit({ type: 'gov.office_seen@1', visibility: scopeOf(person), data: { person, seen_ms } satisfies OfficeSeen });
}

const after = (ctx: ReadCtx, ms: number, ref: string): NonNullable<SchedRequest['wait']> => [{ due_ms: ctx.state.progress.uptime_ms + ms, kind: DEADLINE, ref }];

/** A new bill, debated for `debate_ms` of uptime. Returns its ID. */
export function openBill(ctx: Ctx, bill: Pick<Bill, 'proposer' | 'body' | 'urgent' | 'excluded'>, debate_ms: number): string {
  const id = ctx.peek('bill');
  ctx.emit({
    type: 'gov.bill_opened@1',
    visibility: 'public',
    data: { bill: asText({ id, ...bill, opened_at: ctx.now }) } satisfies BillOpened,
    alloc: [id],
    sched: { wait: after(ctx, debate_ms, id) },
  });
  return id;
}

/** The debate is over, or too few have voted: opens the vote (again). Only at the deadline of the bill. */
export function openVote(ctx: Ctx, bill_id: string, window_ms: number): void {
  const { status, votes, deadline_no } = billOf(ctx.state.gov, bill_id);
  ctx.emit({
    type: 'gov.vote_opened@1',
    visibility: 'public',
    data: { bill_id, round: status === 'debate' ? 1 : 2, votes: { ...votes } } satisfies VoteOpened,
    sched: { done: deadline_no, wait: after(ctx, window_ms, bill_id) },
  });
}

/** Sealed: only the voter hears of it until the vote closes. A later vote replaces the one before. */
export function castVote(ctx: Ctx, bill_id: string, person: string, vote: string): void {
  ctx.emit({ type: 'gov.vote_cast@1', visibility: scopeOf(person), data: { bill_id, person, vote } satisfies VoteCast });
}

/** As many for as against: the speaker has `wait_ms` of uptime. Only at the deadline of the bill. */
export function askSpeaker(ctx: Ctx, bill_id: string, { yes, no, abstain }: Counted, wait_ms: number): void {
  const { votes, deadline_no } = billOf(ctx.state.gov, bill_id);
  ctx.emit({
    type: 'gov.vote_tied@1',
    visibility: 'public',
    data: { bill_id, votes: { ...votes }, yes, no, abstain } satisfies VoteTied,
    sched: { done: deadline_no, wait: after(ctx, wait_ms, bill_id) },
  });
}

/** Ends a bill and publishes its votes: at its deadline, or before it when the speaker decides. */
export function closeBill(
  ctx: Ctx,
  bill_id: string,
  { counted, outcome, speaker, interests, barred }: Pick<BillClosed, 'outcome' | 'speaker' | 'interests' | 'barred'> & { counted: Counted },
): void {
  const { proposer, body, round, votes, deadline_no } = billOf(ctx.state.gov, bill_id);
  const { yes, no, abstain } = counted;
  ctx.emit({
    type: 'gov.bill_closed@1',
    visibility: 'public',
    data: { bill_id, proposer, body: asText(body), outcome, round, votes: { ...votes }, yes, no, abstain, speaker, interests, barred } satisfies BillClosed,
    sched: speaker ? { cancel: [deadline_no] } : { done: deadline_no },
  });
}

/** A law that waits for its day. */
export function enactLaw(ctx: Ctx, bill_id: string, change: LawChange, effective_day: number): void {
  const id = ctx.peek('law');
  ctx.emit({
    type: 'gov.law_enacted@1',
    visibility: 'public',
    data: { bill_id, law: asText({ id, change, effective_day }) } satisfies LawEnacted,
    alloc: [id],
  });
}

/** Its day has come. */
export function applyLaw(ctx: Ctx, law_id: string): void {
  const law = ctx.state.gov.coming[law_id];
  if (!law) throw new Error(`${law_id} is not a law that waits`);
  ctx.emit({ type: 'gov.law_applied@1', visibility: 'public', data: { law_id, change: asText(law.change) } satisfies LawApplied });
}

/** Starts a programme with its budget on hold. The caller has checked that the money is there. */
export function startProgramme(ctx: Ctx, town: Readonly<Town>, programme: Omit<Programme, 'id' | 'hold'>, amount: bigint): void {
  const id = ctx.peek('law');
  const hold = amount > 0n ? ctx.peek('hld') : null;
  ctx.emit({
    type: 'gov.programme_started@1',
    visibility: 'public',
    data: { programme: asText({ id, ...programme, hold }), amount: `${amount}` } satisfies ProgrammeStarted,
    alloc: hold === null ? [id] : [id, hold],
    ...(hold !== null && { ledger: [{ op: 'hold', id: hold, acc: town.acc, asset: NAT, amt: `${amount}`, purpose: programme.body.kind, ref: id }] }),
  });
}

/** Ends a programme. What is left is free at once; wages on hold for shifts stay until they are paid. */
export function endProgramme(ctx: Ctx, programme_id: string, reason: ProgrammeEnd): void {
  const p = ctx.state.gov.programmes[programme_id];
  if (!p) throw new Error(`no programme ${programme_id}`);
  const h = p.hold === null ? undefined : ctx.ledger.findHold(p.hold); // none left once it is spent
  ctx.emit({
    type: 'gov.programme_ended@1',
    visibility: 'public',
    data: { programme_id, reason, left: `${h?.left ?? 0n}` } satisfies ProgrammeEnded,
    ...(h && p.hold !== null && { ledger: [{ op: 'close', hold: p.hold }] }),
  });
}

/** Rent of one holder for the season: what is there, at most what is due. The rest is not asked for again. */
export function collectRent(ctx: Ctx, town: Readonly<Town>, holder: string, acc: string, parcels: number, due: bigint): void {
  const there = ctx.ledger.available(acc, NAT);
  const paid = there < due ? there : due;
  ctx.emit({
    type: 'gov.rent_paid@1',
    visibility: scopeOf(holder),
    data: { holder, parcels, due: `${due}`, paid: `${paid}` } satisfies RentPaid,
    ...(paid > 0n && { ledger: [{ op: 'post', asset: NAT, legs: [[acc, `-${paid}`], [town.acc, `${paid}`]] }] }),
  });
}

/** One person's part of a food subsidy for the day, out of its budget. */
export function paySubsidy(ctx: Ctx, programme_id: string, hold: string, person: { id: string; acc: string }, amount: bigint): void {
  ctx.emit({
    type: 'gov.subsidy_paid@1',
    visibility: scopeOf(person.id),
    data: { programme_id, person: person.id, amount: `${amount}` } satisfies SubsidyPaid,
    ledger: [{ op: 'use', hold, legs: [[person.acc, `${amount}`]] }],
  });
}

/** Relief fell short on `day`: how many people got nothing, and why. */
export function noteShortfall(ctx: Ctx, day: number, persons: number, reasons: string[]): void {
  ctx.emit({ type: 'gov.agenda_noted@1', visibility: 'public', data: { topic: 'relief_shortfall', day, persons, reasons } satisfies AgendaNoted });
}
