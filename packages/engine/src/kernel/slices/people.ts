/** People and the bindings of the agents that act for them. Owner: `people`. */
import type { BodyState, DeathCause, LifeEvent, Needs, PersonaState, SkillState, WorkKind } from '@ai-nation/rules';

/** The numbers of human-model.md. Nobody but the person sees them; the state of a skill is public. */
export interface Human {
  age_at_creation: number;
  /** Game day on which these numbers were drawn. The age counts from here. */
  created_day: number;
  /** Years of the body whose change of the persona is made already. */
  years: number;
  persona: PersonaState;
  /** What the satisfaction starts from. The satisfaction itself is calculated when it is read. */
  base: number;
  mood: number;
  /** Missing until something counts the facts of the last 30 days. */
  needs?: Needs;
  /** The latest event of each kind. */
  life: LifeEvent[];
  /** Only with `skills.enabled`: the kinds of work done so far. */
  skills?: Partial<Record<WorkKind, SkillState>>;
  /** Only with `body.enabled`. */
  body?: BodyState;
}

export interface Trip {
  to: string;
  /** Minute of the arrival; null = not on the way yet. */
  arrives: number | null;
  /** The planned `travel.start`, then the planned `travel.end`. */
  no: number;
}

export interface Person {
  id: string;
  name: string;
  /** Ledger account of the person. */
  acc: string;
  hunger: number;
  /** Usual time of the meal (minute of the day). A change counts from the next meal that is planned. */
  meal_minute: number;
  /** Number of the planned meal. There is always exactly one (time.md §8); 0 = none, after death. */
  meal_no: number;
  /** Game day of the last meal; null = has not eaten yet. */
  last_ate_day: number | null;
  // Missing = nothing to say yet, so that a world without these rules keeps its state as it was.
  /** From the first `day.person` after the creation. */
  human?: Human;
  trip?: Trip;
  /** Where the last trip ended. */
  place?: string;
  died?: { day: number; cause: DeathCause };
}

export interface Binding {
  id: string;
  person_id: string;
  active: boolean;
}

export interface PeopleSlice {
  persons: Record<string, Person>;
  bindings: Record<string, Binding>;
}
export const emptyPeople = (): PeopleSlice => ({ persons: {}, bindings: {} });

export interface PeopleIndex {
  /** Everybody alive, in compareId order. */
  ids: string[];
}
export const emptyPeopleIndex = (): PeopleIndex => ({ ids: [] });
