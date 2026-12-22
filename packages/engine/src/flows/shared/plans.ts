// How a standing plan acts: its orders, its production, its guards and the questions to its owner (time.md §5, §7).
import { compareId, MINUTES_PER_DAY, toGameTime } from '@ai-nation/core';
import { amtToQty, NAT } from '@ai-nation/ledger';
import type { Ctx, ReadCtx } from '../../kernel/module.ts';
import type { Origin } from '../../kernel/slices/common.ts';
import type { LawTopic } from '../../kernel/slices/gov.ts';
import type { Order, OrderMarket } from '../../kernel/slices/market.ts';
import type { GuardThen, Plan, PlanStep, Task } from '../../kernel/slices/plans.ts';
import type { Recipe } from '../../kernel/slices/production.ts';
import { speaksFor } from '../../state/labor.ts';
import { MarketDraft, nextAuction, sellable } from '../../state/market.ts';
import { closeTask, openTask, setSubstitute, skipStep, stepName, tripGuard } from '../../state/plans.ts';

export const todayOf = (ctx: ReadCtx): number => toGameTime(ctx.now).day;
/** Goods in store and on order, wheat for the oven included. */
export const stockOf = (ctx: ReadCtx, acc: string, good: OrderMarket): number => amtToQty(ctx.ledger.goodBalance(acc, good));
/** Owners with a plan in force, a plan for tomorrow or the substitute. */
export const seatedOwners = (ctx: ReadCtx): string[] => Object.keys(ctx.state.plans.seats).sort(compareId);
export const doneOn = (ctx: ReadCtx, { owner, step, day }: Origin): number => ctx.state.plans.actual[owner]?.[step]?.[day]?.qty ?? 0;

/** The step that is in force now. While the substitute acts there is none. */
export function planStep<K extends PlanStep['do']>(ctx: ReadCtx, owner: string, kind: K, name: string = kind): Extract<PlanStep, { do: K }> | undefined {
  const seat = ctx.state.plans.seats[owner];
  if (!seat?.current || seat.substitute) return undefined;
  return seat.current.steps.find((s): s is Extract<PlanStep, { do: K }> => s.do === kind && stepName(s) === name);
}
/** What was done counts for the step of the plan, whoever hired the worker. */
export const originOf = (ctx: ReadCtx, owner: string, kind: PlanStep['do'], name: string, day: number, other: Origin | null): Origin | null =>
  planStep(ctx, owner, kind, name) ? { owner, step: name, day } : other;

const PAUSED_BY: Partial<Record<GuardThen, PlanStep['do']>> = { pause_buys: 'buy', pause_sells: 'sell', pause_production: 'produce' };
/** Does a guard or the substitute keep the step from being carried out? What a person buys to eat is never stopped. */
export function isStopped(ctx: ReadCtx, owner: string, step: string): boolean {
  const seat = ctx.state.plans.seats[owner];
  if (!seat?.current || (step === 'buy:bread' && ctx.state.people.persons[owner])) return false;
  if (seat.substitute) return true;
  const kind = step.split(':')[0];
  return Object.keys(seat.tripped).some((i) => PAUSED_BY[seat.current?.guards[Number(i)]?.then ?? 'notify'] === kind);
}

/** Units that the plan still lets come out on the day; null = no plan says anything. */
export function leftToMake(ctx: ReadCtx, owner: string, recipe: Recipe, day: number): number | null {
  const name = `produce:${recipe}`;
  const step = planStep(ctx, owner, 'produce', name);
  if (!step) return null;
  if (isStopped(ctx, owner, name)) return 0;
  const running = Object.values(ctx.state.production.runs)
    .filter(({ origin: o }) => o?.owner === owner && o.step === name && o.day === day)
    .reduce((sum, r) => sum + r.qty, 0);
  return Math.max(0, step.qty_per_day - doneOn(ctx, { owner, step: name, day }) - running);
}

export const openOrders = (ctx: ReadCtx, owner: string): Readonly<Order>[] =>
  (ctx.derived.market.by_owner[owner] ?? []).map((id) => ctx.state.market.orders[id] as Order);

/** What the step may put on the market now, over its open orders. */
function wanted(ctx: ReadCtx, plan: Readonly<Plan>, acc: string, step: Extract<PlanStep, { do: 'buy' | 'sell' }>, day: number): number {
  const name = stepName(step);
  const orders = openOrders(ctx, plan.owner);
  const left = (own: readonly Readonly<Order>[]): number => own.reduce((sum, o) => sum + o.left, 0);
  const used = doneOn(ctx, { owner: plan.owner, step: name, day }) + left(orders.filter((o) => o.origin?.step === name));
  if (step.do === 'sell') return Math.min(step.qty_per_day - used, sellable(ctx, acc, step.good) - step.keep);
  const { amount } = step;
  const most =
    'qty_per_day' in amount
      ? amount.qty_per_day - used
      : Math.min(
          amount.max_qty_per_day - used,
          amount.target_stock - stockOf(ctx, acc, step.good) - left(orders.filter((o) => o.market === step.good && o.side === 'buy')),
        );
  const money = (ctx.ledger.available(acc, NAT) - plan.min_cash) / step.limit_price;
  return money < BigInt(most) ? Number(money) : most;
}

/**
 * Puts on the market what the plan still wants today. Doing it again changes nothing, so it is also how
 * the plan goes on after a pause. `only`: just the sale of this good, which has come out right now.
 */
export function trade(ctx: Ctx, owner: string, only?: OrderMarket): void {
  const plan = ctx.state.plans.seats[owner]?.current;
  const acc = ctx.ledger.accountOf(owner);
  const day = todayOf(ctx);
  const expires_at = (day + 1) * MINUTES_PER_DAY;
  if (!plan || acc === undefined || expires_at <= nextAuction(ctx.now)) return;
  for (const step of plan.steps) {
    if ((step.do !== 'buy' && step.do !== 'sell') || (only && (step.do !== 'sell' || step.good !== only))) continue;
    const name = stepName(step);
    if (isStopped(ctx, owner, name)) continue;
    const qty = wanted(ctx, plan, acc, step, day);
    if (qty <= 0) continue;
    const draft = new MarketDraft(ctx);
    const placed = draft.place({
      owner,
      acc,
      market: step.good,
      side: step.do,
      limit: step.limit_price,
      qty,
      expires_at,
      accept_no: ctx.state.progress.input_no,
      by: 'plan',
      origin: { owner, step: name, day },
    });
    if (placed.ok) draft.commit(ctx);
    else skipStep(ctx, owner, name, placed.error.code);
  }
}

const causeOf = (guard: number): string => `guard:${guard}`;
/** The open question about a guard of the plan in force. */
export const askedAbout = (ctx: ReadCtx, owner: string, guard: number): Readonly<Task> | undefined =>
  Object.values(ctx.state.plans.tasks).find((t) => t.status === 'open' && t.owner === owner && t.plan && t.cause === causeOf(guard));

/** Asks whoever decides for the owner what to do about the guard. Nobody decides: nobody is asked. */
export function ask(ctx: Ctx, owner: string, guard: number, worst: bigint): void {
  const plan = ctx.state.plans.seats[owner]?.current as Plan;
  const person = speaksFor(ctx.state, owner);
  if (person === null) return;
  const then = plan.guards[guard]?.then ?? 'notify';
  const options = ['continue', 'cancel', then === 'fallback' ? 'resume' : 'fallback'];
  openTask(ctx, { person, owner, kind: 'guard', cause: causeOf(guard), plan: { id: plan.id, version: plan.version }, options, worst }, then);
}

/** The reason to ask about the plan has gone away: for one guard, or for all of the plan. */
export function resolveTasks(ctx: Ctx, owner: string, guard?: number): void {
  const ids = Object.values(ctx.state.plans.tasks)
    .filter((t) => t.status === 'open' && t.owner === owner && t.plan && (guard === undefined || t.cause === causeOf(guard)))
    .map((t) => t.id);
  for (const id of ids.sort(compareId)) closeTask(ctx, id, 'resolved');
}

/** The guard starts to hold: `worst` says by how much. */
export function trip(ctx: Ctx, owner: string, guard: number, worst: bigint): void {
  tripGuard(ctx, owner, guard, true);
  const seat = ctx.state.plans.seats[owner];
  if (seat?.current?.guards[guard]?.then === 'fallback' && !seat.substitute) setSubstitute(ctx, owner, true);
  ask(ctx, owner, guard, worst);
}

const has = (plan: Readonly<Plan>, ...kinds: PlanStep['do'][]): boolean => plan.steps.some((s) => kinds.includes(s.do));
/** Whom a law is about, as far as a plan can tell. */
const CONCERNS: Record<LawTopic, (ctx: ReadCtx, plan: Readonly<Plan>) => boolean> = {
  income_tax_bp: (ctx, { owner }) => ctx.state.people.persons[owner] !== undefined,
  sales_tax_bp: (_, plan) => has(plan, 'buy', 'sell'),
  minimum_hourly_wage: (_, plan) => has(plan, 'offer_job', 'apply_job'),
  rent_per_parcel_season: (ctx, { owner }) => Object.values(ctx.state.land.parcels).some((p) => p.holder === owner),
  reserve_release: (_, plan) => plan.steps.some((s) => (s.do === 'buy' || s.do === 'sell') && s.good !== 'material'),
};
/**
 * Tells the plan of `owner` about the laws of today. At 00:00 they come before the plans change places,
 * so this is for the plan that is then in force: one that begins today hears of them too.
 */
export function hearLaws(ctx: Ctx, owner: string): void {
  const plan = ctx.state.plans.seats[owner]?.current;
  if (!plan) return;
  const today = todayOf(ctx);
  const laws = Object.entries(ctx.state.gov.in_force).filter(([, law]) => law.since_day === today);
  if (!laws.some(([topic]) => CONCERNS[topic as LawTopic](ctx, plan))) return;
  for (const [i, { when }] of plan.guards.entries()) if (when.if === 'law_changed') trip(ctx, owner, i, 0n);
}
