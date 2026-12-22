/** People and the bindings of the agents that act for them. Owner: `people`. */
export interface Person {
  id: string;
  name: string;
  /** Ledger account of the person. */
  acc: string;
  hunger: number;
  /** Usual time of the meal (minute of the day). A change counts from the next meal that is planned. */
  meal_minute: number;
  /** Number of the planned meal. There is always exactly one (time.md §8). */
  meal_no: number;
  /** Game day of the last meal; null = has not eaten yet. */
  last_ate_day: number | null;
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
  /** Every person in compareId order. */
  ids: string[];
}
export const emptyPeopleIndex = (): PeopleIndex => ({ ids: [] });
