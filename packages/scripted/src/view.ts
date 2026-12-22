// What one person may know (docs/spec/authority.md §6). A script decides from this and from nothing else,
// so that it plays by the same rules as everybody.
import { calendarOf, compareId, toGameTime, type CalendarDate } from '@ai-nation/core';
import type { EngineRules, ShardState } from '@ai-nation/engine';
import { freeMoney, freeStock, moneyOf, perGood, stockOf, type PerGood } from './books.ts';

type Org = ShardState['orgs']['orgs'][string];
type Order = Readonly<ShardState['market']['orders'][string]>;

export interface PlanSeen {
  /** Last day of the plan that is in force, or of the one that starts tomorrow. Null = there is none. */
  readonly until_day: number | null;
  /** The engine acts in place of the plan. */
  readonly substitute: boolean;
}

interface Holder {
  readonly money: bigint;
  readonly free_money: bigint;
  readonly stock: Readonly<PerGood>;
  readonly free_stock: Readonly<PerGood>;
  readonly orders: readonly Order[];
  readonly plan: PlanSeen;
}

/** A business that the person manages. */
export interface Business extends Holder {
  readonly id: string;
  readonly kind: Org['kind'];
  readonly parcels: number;
  readonly crops: number;
}

export interface Election {
  readonly meeting_id: string;
  readonly org_id: string;
  /** In compareId order. */
  readonly candidates: readonly string[];
  /** Nobody can be added any more. */
  readonly runoff: boolean;
  /** I have shares in it and have not voted yet. */
  readonly may_vote: boolean;
}

export interface View {
  readonly now: number;
  readonly day: number;
  /** Of tomorrow: the first day on which a new plan is in force. */
  readonly tomorrow: CalendarDate;
  readonly rules: EngineRules;
  readonly me: Holder & { readonly id: string; readonly hunger: number };
  readonly population: number;
  /** Reference prices. */
  readonly price: Readonly<PerGood<bigint>>;
  readonly minimum_wage: bigint;
  readonly orgs: readonly { readonly id: string; readonly kind: Org['kind']; readonly manager: string | null }[];
  readonly elections: readonly Election[];
  readonly businesses: readonly Business[];
}

function holder(state: ShardState, owner: string, acc: string): Holder {
  const seat = state.plans.seats[owner];
  return {
    money: moneyOf(state, acc),
    free_money: freeMoney(state, acc),
    stock: perGood((good) => stockOf(state, acc, good)),
    free_stock: perGood((good) => freeStock(state, acc, good)),
    orders: Object.values(state.market.orders).filter((o) => o.owner === owner),
    plan: { until_day: (seat?.next ?? seat?.current)?.valid_until_day ?? null, substitute: seat?.substitute ?? false },
  };
}

export function look(state: ShardState, rules: EngineRules, person_id: string): View {
  const person = state.people.persons[person_id];
  if (!person) throw new Error(`there is no ${person_id}`);
  const { now } = state.progress;
  const { day } = toGameTime(now);
  const orgs = Object.values(state.orgs.orgs)
    .filter((o) => o.status === 'active')
    .sort((a, b) => compareId(a.id, b.id));
  const parcels = Object.values(state.land.parcels);
  return {
    now,
    day,
    tomorrow: calendarOf(day + 1),
    rules,
    me: { ...holder(state, person_id, person.acc), id: person_id, hunger: person.hunger },
    population: Object.values(state.people.persons).filter((p) => !p.died).length,
    price: perGood((good) => state.market.goods[good]?.ref.price ?? 0n),
    minimum_wage: state.gov.values?.minimum_hourly_wage ?? 0n,
    orgs: orgs.map(({ id, kind, manager }) => ({ id, kind, manager })),
    elections: Object.values(state.orgs.meetings)
      .sort((a, b) => compareId(a.id, b.id))
      .flatMap((m) =>
        m.motion.topic === 'elect_manager'
          ? [
              {
                meeting_id: m.id,
                org_id: m.org_id,
                candidates: [...m.motion.candidates].sort(compareId),
                runoff: m.reopened > 0,
                may_vote: (m.roll[person_id] ?? 0) > 0 && !m.excluded.includes(person_id) && m.votes[person_id] === undefined,
              },
            ]
          : [],
      ),
    businesses: orgs
      .filter((o) => o.manager === person_id)
      .map((o) => {
        const own = parcels.filter((p) => p.holder === o.id);
        return { ...holder(state, o.id, o.acc), id: o.id, kind: o.kind, parcels: own.length, crops: own.filter((p) => p.crop).length };
      }),
  };
}
