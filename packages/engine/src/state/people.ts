// People and bindings: every event that changes them (slice in kernel/slices/people.ts).
import { compareId, MINUTES_PER_DAY, toGameTime, type EventEnvelope } from '@ai-nation/core';
import { EXT, NAT, type LedgerOp } from '@ai-nation/ledger';
import type { CommonData } from '../kernel/apply.ts';
import type { Ctx, SchedRequest, StateModule } from '../kernel/module.ts';
import type { PeopleSlice, Person } from '../kernel/slices/people.ts';
import { insertSorted } from '../kernel/sorted.ts';

const MEAL = 'person.meal';

interface Created { person_id: string; name: string; acc: string }
interface MealTimeSet { person_id: string; meal_minute: number }
interface BindingCreated { binding_id: string; person_id: string }
interface Ate { person_id: string; day: number; by: 'auto' | 'hand' }
interface Missed { person_id: string; day: number }
interface HungerChanged { changes: [string, number][] }

const data = <T>(event: EventEnvelope): T & CommonData => event.data as T & CommonData;

function personOf(own: Readonly<PeopleSlice>, id: string): Person {
  const p = own.persons[id];
  if (!p) throw new Error(`no person ${id}`);
  return p;
}

/** The meal planned by the event, if any, becomes the meal of the person. */
function takeMeal(p: Person, event: EventEnvelope): void {
  for (const e of data(event).sched?.add ?? []) if (e.kind === MEAL && e.ref === p.id) p.meal_no = e.no;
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
  },
  derive: (state) => ({ ids: Object.keys(state.people.persons).sort(compareId) }),
  index: {
    'person.created@1': (index, event) => insertSorted(index.ids, data<Created>(event).person_id, compareId),
  },
  refs: {
    [MEAL]: (state, ref, no) => state.people.persons[ref]?.meal_no === no,
  },
  invariants: (state) => {
    const out: string[] = [];
    const { persons, bindings } = state.people;
    for (const [id, p] of Object.entries(persons)) {
      if (p.id !== id) out.push(`people: ${p.id} is stored as ${id}`);
      if (state.ledger.accounts[p.acc]?.owner !== id) out.push(`people: ${p.acc} is not the account of ${id}`);
      if (!Number.isSafeInteger(p.hunger) || p.hunger < 0) out.push(`people: ${id} has the hunger ${p.hunger}`);
      if (!(p.meal_minute >= 0 && p.meal_minute < MINUTES_PER_DAY)) out.push(`people: ${id} eats at minute ${p.meal_minute}`);
      const meal = state.schedule.entries[p.meal_no];
      if (meal?.kind !== MEAL || meal.ref !== id) out.push(`people: ${id} has no planned meal`);
    }
    const meals = Object.values(state.schedule.entries).filter((e) => e.kind === MEAL).length;
    if (meals !== Object.keys(persons).length) out.push(`people: ${meals} planned meals`);
    for (const [id, b] of Object.entries(bindings)) {
      if (b.id !== id || !persons[b.person_id]) out.push(`people: ${id} is a binding of ${b.person_id}`);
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
