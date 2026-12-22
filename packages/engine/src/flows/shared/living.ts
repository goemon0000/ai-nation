// The usual life of a person without a plan: bread and three applications, always the same (time.md §5.3).
import { compareId } from '@ai-nation/core';
import { NAT } from '@ai-nation/ledger';
import { defaultBreadBuy } from '@ai-nation/rules';
import type { Ctx, ReadCtx } from '../../kernel/module.ts';
import type { Application, JobOffer } from '../../kernel/slices/labor.ts';
import type { Plan } from '../../kernel/slices/plans.ts';
import { refPrice } from '../../state/market.ts';
import { doneOn, openOrders, stockOf, todayOf } from './plans.ts';
import { placeForToday, runProxy } from './proxy.ts';

/** One bread a day while there are fewer than two, for no more money than the person has. A plan that buys bread goes on doing so, also while the substitute acts. */
export function buyDailyBread(ctx: Ctx, person: string): void {
  const acc = ctx.state.people.persons[person]?.acc;
  if (acc === undefined || ctx.state.plans.seats[person]?.current?.steps.some((s) => s.do === 'buy' && s.good === 'bread')) return;
  if (doneOn(ctx, { owner: person, step: 'buy:bread', day: todayOf(ctx) }) > 0) return;
  if (openOrders(ctx, person).some((o) => o.market === 'bread')) return;
  const want = defaultBreadBuy(stockOf(ctx, acc, 'bread'), refPrice(ctx, 'bread'), ctx.rules);
  if (!want) return;
  const most = ctx.ledger.available(acc, NAT) / BigInt(want.qty);
  if (most > 0n) placeForToday(ctx, person, 'buy', 'bread', most < want.limit ? most : want.limit, want.qty);
}

/** What the plan of a person or a business leaves open, or all of it without a plan. */
export function fillIn(ctx: Ctx, owner: string): void {
  if (ctx.state.people.persons[owner]) buyDailyBread(ctx, owner);
  else runProxy(ctx, owner);
}
/** 00:00, for everybody whose plan does not act today. */
export function openWithoutPlan(ctx: Ctx): void {
  const { seats } = ctx.state.plans;
  for (const id of ctx.derived.people.ids) if (!seats[id]?.current) fillIn(ctx, id);
  for (const id of Object.keys(ctx.state.orgs.orgs).sort(compareId)) if (!seats[id]?.current) fillIn(ctx, id);
}

export const wishesOf = (plan: Readonly<Plan> | null): Application[] => plan?.steps.flatMap((s) => (s.do === 'apply_job' ? [{ wish: s.wish }] : [])) ?? [];
export const sameList = (a: readonly Application[], b: readonly Application[]): boolean => {
  const text = (list: readonly Application[]): string =>
    list.map((x) => ('job_id' in x ? x.job_id : [x.wish.work, x.wish.employer, x.wish.min_hourly_wage, x.wish.start_between].join())).join(';');
  return text(a) === text(b);
};

/** Does the person look for work the usual way? Not with applications by hand or with a plan that acts. */
export function appliesByDefault(ctx: ReadCtx, person: string): boolean {
  const own = ctx.state.labor.applications[person] ?? [];
  const seat = ctx.state.plans.seats[person];
  if (!seat?.current) return own.length === 0;
  return seat.substitute && (own.length === 0 || sameList(own, wishesOf(seat.current)));
}
/** The three applications, best first: food, public works, the other businesses in the hands of the substitute. */
export function usualApplications(ctx: ReadCtx, offers: readonly Readonly<JobOffer>[]): string[][] {
  const lists: [string[], string[], string[]] = [[], [], []];
  for (const { id, job, work, by } of offers) {
    const kind = ctx.state.orgs.orgs[job.employer]?.kind;
    if (job.public_works) lists[1].push(id);
    else if (kind === 'farm' || kind === 'bakery' || (by === 'substitute' && (work === 'farm' || work === 'bake'))) lists[0].push(id);
    else if (by === 'substitute') lists[2].push(id);
  }
  return lists;
}
