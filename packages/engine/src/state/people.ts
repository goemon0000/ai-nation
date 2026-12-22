// People and bindings: every event that changes them (slice in kernel/slices/people.ts).
import { compareId, MINUTES_PER_DAY, toGameTime, type EventEnvelope } from '@ai-nation/core';
import { EXT, NAT, type LedgerOp } from '@ai-nation/ledger';
import type { DeathCause, PersonaState } from '@ai-nation/rules';
import type { CommonData } from '../kernel/apply.ts';
import { thaw } from '../kernel/data.ts';
import type { Ctx, SchedRequest, StateModule } from '../kernel/module.ts';
import type { Human, PeopleSlice, Person, Trip } from '../kernel/slices/people.ts';
import type { ShardState } from '../kernel/state.ts';
import { insertSorted, removeSorted } from '../kernel/sorted.ts';

const MEAL = 'person.meal';
const DEPARTURE = 'travel.start';
const ARRIVAL = 'travel.end';

interface Created { person_id: string; name: string; acc: string }
interface MealTimeSet { person_id: string; meal_minute: number }
interface BindingCreated { binding_id: string; person_id: string }
interface Ate { person_id: string; day: number; by: 'auto' | 'hand' }
interface Missed { person_id: string; day: number }
interface HungerChanged { changes: [string, number][] }
interface NumbersDrawn { people: [string, Human][] }
/** What a day changed in the numbers of a person: the new values, only of what is another one now. */
export interface HumanChange extends Partial<Omit<Human, 'age_at_creation' | 'created_day' | 'base' | 'persona'>> {
  persona?: Pick<PersonaState, 'moving' | 'experience' | 'seen' | 'pending'>;
}
interface DayPassed { day: number; changes: [string, HumanChange][] }
interface Died { person_id: string; day: number; cause: DeathCause }
interface TripPlanned { person_id: string; to: string }
interface Departed { person_id: string; arrives: number }
interface Arrived { person_id: string; place: string }

const data = <T>(event: EventEnvelope): T & CommonData => event.data as T & CommonData;

function personOf(own: Readonly<PeopleSlice>, id: string): Person {
  const p = own.persons[id];
  if (!p) throw new Error(`no person ${id}`);
  return p;
}

function humanOf(own: Readonly<PeopleSlice>, id: string): Human {
  const { human } = personOf(own, id);
  if (!human) throw new Error(`the numbers of ${id} are not drawn yet`);
  return human;
}

function tripOf(own: Readonly<PeopleSlice>, id: string): Trip {
  const { trip } = personOf(own, id);
  if (!trip) throw new Error(`${id} has no trip`);
  return trip;
}

/** Number of the occurrence of that kind that the event plans for the person. */
function plannedNo(event: EventEnvelope, kind: string, id: string): number {
  const e = data(event).sched?.add?.find((x) => x.kind === kind && x.ref === id);
  if (!e) throw new Error(`${event.type} plans no ${kind} for ${id}`);
  return e.no;
}

/** The meal planned by the event, if any, becomes the meal of the person. */
function takeMeal(p: Person, event: EventEnvelope): void {
  for (const e of data(event).sched?.add ?? []) if (e.kind === MEAL && e.ref === p.id) p.meal_no = e.no;
}

const expects = (trip: Trip | undefined, kind: string, no: number): boolean =>
  trip !== undefined && trip.no === no && (trip.arrives === null ? DEPARTURE : ARRIVAL) === kind;

const within = (x: number, min: number, max: number): boolean => Number.isSafeInteger(x) && x >= min && x <= max;

/** Only the bounds that hold under any rules. */
function humanProblems({ id, human: h }: Person): string[] {
  if (!h) return [];
  const out: string[] = [];
  if (!within(h.mood, -10000, 10000)) out.push(`people: ${id} has the mood ${h.mood}`);
  if (!within(h.base, 0, 10000)) out.push(`people: ${id} has the base ${h.base}`);
  if (h.needs && !Object.values(h.needs).every((x: number) => within(x, 0, 10000))) out.push(`people: ${id} has needs out of bounds`);
  if (!within(h.years, 0, Number.MAX_SAFE_INTEGER)) out.push(`people: ${id} has aged ${h.years} years`);
  if (new Set(h.life.map((e) => e.kind)).size !== h.life.length) out.push(`people: ${id} has two life events of a kind`);
  if (h.body && (h.body.created_day !== h.created_day || h.body.age_at_creation !== h.age_at_creation)) {
    out.push(`people: ${id} and the body are not of the same age`);
  }
  return out;
}

function tripProblems({ id, trip }: Person, state: Readonly<ShardState>): string[] {
  if (!trip) return [];
  const e = state.schedule.entries[trip.no];
  const fine = e?.ref === id && expects(trip, e.kind, trip.no) && (trip.arrives === null || trip.arrives === e.at);
  return fine ? [] : [`people: the trip of ${id} is not planned`];
}

export const people: StateModule<'people'> = {
  slice: 'people',
  appliers: {
    // The meal time follows in an event of its own: it is not public.
    'person.created@1': (own, event) => {
      const { person_id: id, name, acc } = data<Created>(event);
      if (own.persons[id]) throw new Error(`${id} exists already`);
      own.persons[id] = { id, name, acc, hunger: 0, meal_minute: 0, meal_no: 0, last_ate_day: null };
    },
    'person.meal_time_set@1': (own, event) => {
      const d = data<MealTimeSet>(event);
      const p = personOf(own, d.person_id);
      p.meal_minute = d.meal_minute;
      takeMeal(p, event);
    },
    'binding.created@1': (own, event) => {
      const { binding_id: id, person_id } = data<BindingCreated>(event);
      personOf(own, person_id);
      if (own.bindings[id]) throw new Error(`${id} exists already`);
      own.bindings[id] = { id, person_id, active: true };
    },
    'person.ate@1': (own, event) => {
      const { person_id, day } = data<Ate>(event);
      const p = personOf(own, person_id);
      if (p.last_ate_day !== null && p.last_ate_day >= day) throw new Error(`${person_id} has eaten on day ${day} already`);
      p.last_ate_day = day;
      takeMeal(p, event);
    },
    'person.meal_missed@1': (own, event) => takeMeal(personOf(own, data<Missed>(event).person_id), event),
    'person.hunger_changed@1': (own, event) => {
      for (const [id, hunger] of data<HungerChanged>(event).changes) personOf(own, id).hunger = hunger;
    },
    'person.numbers_drawn@1': (own, event) => {
      for (const [id, human] of data<NumbersDrawn>(event).people) {
        const p = personOf(own, id);
        if (p.human) throw new Error(`the numbers of ${id} are drawn already`);
        p.human = thaw(human);
      }
    },
    'person.day_passed@1': (own, event) => {
      for (const [id, change] of data<DayPassed>(event).changes) {
        const human = humanOf(own, id);
        const { persona, ...rest } = thaw(change);
        if (persona) human.persona = { ...human.persona, ...persona };
        Object.assign(human, rest);
      }
    },
    'person.died@1': (own, event) => {
      const { person_id, day, cause } = data<Died>(event);
      const p = personOf(own, person_id);
      if (p.died) throw new Error(`${person_id} is dead already`);
      p.died = { day, cause };
      p.meal_no = 0;
      delete p.trip;
      for (const b of Object.values(own.bindings)) if (b.person_id === person_id) b.active = false;
    },
    'person.trip_planned@1': (own, event) => {
      const { person_id, to } = data<TripPlanned>(event);
      const p = personOf(own, person_id);
      if (p.trip) throw new Error(`${person_id} has a trip already`);
      p.trip = { to, arrives: null, no: plannedNo(event, DEPARTURE, person_id) };
    },
    'person.departed@1': (own, event) => {
      const { person_id, arrives } = data<Departed>(event);
      const trip = tripOf(own, person_id);
      if (trip.arrives !== null) throw new Error(`${person_id} is on the way already`);
      trip.arrives = arrives;
      trip.no = plannedNo(event, ARRIVAL, person_id);
    },
    'person.arrived@1': (own, event) => {
      const { person_id, place } = data<Arrived>(event);
      const p = personOf(own, person_id);
      if (tripOf(own, person_id).arrives === null) throw new Error(`${person_id} has not left yet`);
      p.place = place;
      delete p.trip;
    },
  },
  derive: (state) => ({
    ids: Object.values(state.people.persons).filter((p) => !p.died).map((p) => p.id).sort(compareId),
  }),
  index: {
    'person.created@1': (index, event) => insertSorted(index.ids, data<Created>(event).person_id, compareId),
    'person.died@1': (index, event) => removeSorted(index.ids, data<Died>(event).person_id, compareId),
  },
  refs: {
    [MEAL]: (state, ref, no) => state.people.persons[ref]?.meal_no === no,
    [DEPARTURE]: (state, ref, no) => expects(state.people.persons[ref]?.trip, DEPARTURE, no),
    [ARRIVAL]: (state, ref, no) => expects(state.people.persons[ref]?.trip, ARRIVAL, no),
  },
  invariants: (state) => {
    const out: string[] = [];
    const { persons, bindings } = state.people;
    let living = 0;
    for (const [id, p] of Object.entries(persons)) {
      if (p.id !== id) out.push(`people: ${p.id} is stored as ${id}`);
      if (state.ledger.accounts[p.acc]?.owner !== id) out.push(`people: ${p.acc} is not the account of ${id}`);
      if (!Number.isSafeInteger(p.hunger) || p.hunger < 0) out.push(`people: ${id} has the hunger ${p.hunger}`);
      if (!(p.meal_minute >= 0 && p.meal_minute < MINUTES_PER_DAY)) out.push(`people: ${id} eats at minute ${p.meal_minute}`);
      out.push(...humanProblems(p), ...tripProblems(p, state));
      if (p.died) {
        if (p.meal_no !== 0 || p.trip) out.push(`people: ${id} is dead and has plans`);
        continue;
      }
      living++;
      const meal = state.schedule.entries[p.meal_no];
      if (meal?.kind !== MEAL || meal.ref !== id) out.push(`people: ${id} has no planned meal`);
    }
    const meals = Object.values(state.schedule.entries).filter((e) => e.kind === MEAL).length;
    if (meals !== living) out.push(`people: ${meals} planned meals`);
    for (const [id, b] of Object.entries(bindings)) {
      const p = persons[b.person_id];
      if (b.id !== id || !p) out.push(`people: ${id} is a binding of ${b.person_id}`);
      else if (b.active && p.died) out.push(`people: ${id} acts for ${p.id}, who is dead`);
    }
    return out;
  },
};

export interface NewPerson {
  name: string;
  meal_minute: number;
  /** Game minute of the first meal. */
  first_meal: number;
  /** Money and goods the person starts with; amounts in decimal, assets as in the ledger. */
  nat: string;
  goods: readonly { asset: string; amount: string }[];
}

export function createPerson(ctx: Ctx, p: NewPerson): string {
  const person_id = ctx.peek('per');
  const acc = ctx.peek('acc');
  const ledger: LedgerOp[] = [{ op: 'open', acc, owner: person_id, kind: 'entity' }];
  const give = (asset: string, amount: string, from: string): void => {
    if (amount !== '0') ledger.push({ op: 'post', asset, legs: [[from, `-${amount}`], [acc, amount]] });
  };
  give(NAT, p.nat, EXT.issue);
  for (const g of p.goods) give(g.asset, g.amount, EXT.produce);
  ctx.emit({
    type: 'person.created@1',
    visibility: 'public',
    data: { person_id, name: p.name, acc } satisfies Created,
    alloc: [person_id, acc],
    ledger,
  });
  setMealTime(ctx, person_id, p.meal_minute, { add: [plannedMeal(person_id, p.first_meal)] });
  return person_id;
}

export function createBinding(ctx: Ctx, person_id: string): string {
  const binding_id = ctx.peek('bnd');
  ctx.emit({
    type: 'binding.created@1',
    visibility: 'admin',
    data: { binding_id, person_id } satisfies BindingCreated,
    alloc: [binding_id],
  });
  return binding_id;
}

export const plannedMeal = (person_id: string, at: number) => ({ at, kind: MEAL, ref: person_id });

export function setMealTime(ctx: Ctx, person_id: string, meal_minute: number, sched: SchedRequest): void {
  ctx.emit({
    type: 'person.meal_time_set@1',
    visibility: `self:${person_id}`,
    data: { person_id, meal_minute } satisfies MealTimeSet,
    sched,
  });
}

/** Eaten today: `ledger` is what was eaten. */
export function ate(ctx: Ctx, person_id: string, by: Ate['by'], ledger: LedgerOp[], sched: SchedRequest): void {
  ctx.emit({
    type: 'person.ate@1',
    visibility: `self:${person_id}`,
    data: { person_id, day: toGameTime(ctx.now).day, by } satisfies Ate,
    ledger,
    sched,
  });
}

export function missedMeal(ctx: Ctx, person_id: string, sched: SchedRequest): void {
  ctx.emit({
    type: 'person.meal_missed@1',
    visibility: `self:${person_id}`,
    data: { person_id, day: toGameTime(ctx.now).day } satisfies Missed,
    sched,
  });
}

/** Only the people whose hunger is another one now. */
export function changeHunger(ctx: Ctx, changes: [string, number][]): void {
  if (changes.length === 0) return;
  ctx.emit({ type: 'person.hunger_changed@1', visibility: 'admin', data: { changes } satisfies HungerChanged });
}

/** The first numbers of people who have none yet. */
export function drawNumbers(ctx: Ctx, drawn: [string, Human][]): void {
  if (drawn.length === 0) return;
  ctx.emit({ type: 'person.numbers_drawn@1', visibility: 'admin', data: { people: drawn } satisfies NumbersDrawn });
}

/** What the day that has ended changed. Only the people for whom something is another one now. */
export function passDay(ctx: Ctx, day: number, changes: [string, HumanChange][]): void {
  if (changes.length === 0) return;
  ctx.emit({ type: 'person.day_passed@1', visibility: 'admin', data: { day, changes } satisfies DayPassed });
}

/** The person does nothing any more. What is left behind (work, contracts, property) is not settled here. */
export function die(ctx: Ctx, person_id: string, cause: DeathCause): void {
  const p = personOf(ctx.state.people, person_id);
  ctx.emit({
    type: 'person.died@1',
    visibility: 'admin',
    data: { person_id, day: toGameTime(ctx.now).day, cause } satisfies Died,
    sched: { cancel: [p.meal_no, ...(p.trip ? [p.trip.no] : [])] },
  });
}

export function planTrip(ctx: Ctx, person_id: string, to: string, at: number): void {
  ctx.emit({
    type: 'person.trip_planned@1',
    visibility: `self:${person_id}`,
    data: { person_id, to } satisfies TripPlanned,
    sched: { add: [{ at, kind: DEPARTURE, ref: person_id }] },
  });
}

/** `done` is the planned departure. */
export function depart(ctx: Ctx, person_id: string, done: number, arrives: number): void {
  ctx.emit({
    type: 'person.departed@1',
    visibility: `self:${person_id}`,
    data: { person_id, arrives } satisfies Departed,
    sched: { done, add: [{ at: arrives, kind: ARRIVAL, ref: person_id }] },
  });
}

/** `done` is the planned arrival. */
export function arrive(ctx: Ctx, person_id: string, done: number): void {
  const place = tripOf(ctx.state.people, person_id).to;
  ctx.emit({
    type: 'person.arrived@1',
    visibility: `self:${person_id}`,
    data: { person_id, place } satisfies Arrived,
    sched: { done },
  });
}
