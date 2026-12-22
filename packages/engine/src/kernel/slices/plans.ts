/** Standing plans, guards, substitute plans, tasks and what was done today (time.md §6 and §7). Owner: `plans`. */
import type { GoodId } from '@ai-nation/rules';
import type { FacilityKind, Recipe } from './production.ts';
import type { JobWish } from './labor.ts';

/** Bought per day, or up to a stock. */
export type BuyAmount = { qty_per_day: number } | { target_stock: number; max_qty_per_day: number };

export type PlanStep =
  | { do: 'buy'; good: GoodId; amount: BuyAmount; limit_price: bigint }
  | { do: 'sell'; good: GoodId; qty_per_day: number; keep: number; limit_price: bigint }
  | { do: 'produce'; recipe: Recipe; qty_per_day: number }
  | { do: 'sow'; parcels: number }
  | { do: 'tend'; slots_per_day: number }
  | { do: 'construct'; kind: FacilityKind }
  | { do: 'offer_job'; work: string; hourly_wage: bigint; slots: number; openings: number; days: number; start_minute: number }
  | { do: 'apply_job'; wish: JobWish }
  | { do: 'distribute'; payout_bp: number };

export type GuardIf =
  | { if: 'ref_price_outside'; good: GoodId; min: bigint; max: bigint }
  | { if: 'stock_below'; good: GoodId; qty: number }
  | { if: 'cash_below'; amount: bigint }
  | { if: 'fill_shortfall'; step: string; bp: number }
  | { if: 'job_lost' | 'worker_left' | 'law_changed' }
  | { if: 'hunger'; at_least: number };
export type GuardThen = 'notify' | 'pause_buys' | 'pause_sells' | 'pause_production' | 'fallback';
export interface Guard {
  when: GuardIf;
  then: GuardThen;
}

export interface Plan {
  id: string;
  owner: string;
  version: number;
  /** Last day it works. */
  valid_until_day: number;
  min_cash: bigint;
  steps: PlanStep[];
  guards: Guard[];
}

export interface PlanSeat {
  current: Plan | null;
  /** Accepted today, in force from the next `plan.open`. */
  next: Plan | null;
  /** The engine acts for the owner, with a plan of its own. */
  substitute: boolean;
  /** Number of the guard -> since when it holds. A guard acts when it starts to hold, not each hour. */
  tripped: Record<string, { since: number }>;
}

export interface Task {
  id: string;
  /** Who is asked. */
  person: string;
  /** For whom: the person, or a business the person runs. */
  owner: string;
  kind: string;
  /** Event or guard that led to it. */
  cause: string;
  plan: { id: string; version: number } | null;
  created_at: number;
  /** Number of the entry that ends it: an uptime entry, later the planned `task.deadline`. */
  deadline_no: number;
  options: string[];
  status: 'open' | 'closed';
  closed_day: number | null;
}

export interface Actual {
  qty: number;
  amt: bigint;
}

export interface PlansSlice {
  /** Person or business -> plan. */
  seats: Record<string, PlanSeat>;
  tasks: Record<string, Task>;
  /** Owner -> step -> done today (engine.md §2.2). Cleared by `plan.open`. */
  actual: Record<string, Record<string, Actual>>;
}
export const emptyPlans = (): PlansSlice => ({ seats: {}, tasks: {}, actual: {} });
