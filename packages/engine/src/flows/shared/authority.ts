// Who may act for whom, and what the manager of a business may not decide alone (organizations.md §4 and §6).
import { toGameTime } from '@ai-nation/core';
import { medianWage, wageNeedsApproval, type Job } from '@ai-nation/rules';
import { accept, refuse, type Checked, type ReadCtx } from '../../kernel/module.ts';
import type { Org } from '../../kernel/slices/orgs.ts';
import { paidWork, speaksFor } from '../../state/labor.ts';

/** Whoever dealt with the manager in these days before today is close to him. */
export const RELATED_DAYS = 90;

/** For whom a command is carried out, and whose account it uses. */
export interface Acting {
  owner: string;
  acc: string;
  /** The person who decides, for a business; null when a person acts for itself. */
  manager: { owner: string; person: string } | null;
}

/** Trades and plans: a person for itself, or the manager for the business. The town acts by votes and by its offices. */
export function actFor(ctx: ReadCtx, person: string, owner: string = person): Checked<Acting> {
  if (owner === person) {
    const p = ctx.state.people.persons[person];
    if (!p) throw new Error(`no person ${person}`);
    return accept({ owner, acc: p.acc, manager: null });
  }
  const org = ctx.state.orgs.orgs[owner];
  if (!org || speaksFor(ctx.state, owner) !== person) return refuse('FORBIDDEN', `not the one who decides for ${owner}`);
  return accept({ owner, acc: org.acc, manager: { owner, person } });
}

/** Shares went from one to the other in the last 90 days. */
export function closeToManager(ctx: ReadCtx, { manager }: Readonly<Org>, person: string): boolean {
  if (manager === null) return false;
  const first = toGameTime(ctx.now).day - RELATED_DAYS;
  return ctx.state.orgs.transfers.some(
    ({ from, to, day }) => day >= first && ((from === manager && to === person) || (from === person && to === manager)),
  );
}

/** The median wage of the town, worked out once and only when somebody asks. */
export function medianOf(ctx: ReadCtx): () => bigint {
  let median: bigint | null = null;
  return () => (median ??= medianWage(paidWork(ctx.state), ctx.rules.economy));
}

/** What the town pays when nobody has set a wage: the usual one, and at least the lawful one. */
export function usualWage(ctx: ReadCtx): bigint {
  const median = medianOf(ctx)();
  const minimum = ctx.state.gov.values?.minimum_hourly_wage ?? 0n;
  return median > minimum ? median : minimum;
}

/**
 * More than a manager may offer alone. The lowest wage of the law never is: else a law could stop all work
 * at a business until its owners have met.
 */
const highWage = (ctx: ReadCtx, wage: bigint, median: () => bigint): boolean =>
  wage > (ctx.state.gov.values?.minimum_hourly_wage ?? 0n) && wageNeedsApproval(wage, median(), false);

/** The change of day drops the approvals that are over. */
const allowed = (org: Readonly<Org>, wage: bigint, who: (person: string | null) => boolean): boolean =>
  org.approvals.some((a) => a.hourly_wage >= wage && who(a.person));

/**
 * Refuses an offer nobody could take: a high wage that no meeting has allowed, for anybody at all. A yes
 * for the manager by name does not count: only the limit on his pay lets a manager work here.
 */
export function mayOffer(ctx: ReadCtx, org: Readonly<Org>, wage: bigint, median: () => bigint): Checked<null> {
  if (!highWage(ctx, wage, median)) return accept(null);
  if ((org.manager_pay_cap ?? 0n) >= wage || allowed(org, wage, (name) => name === null || name !== org.manager)) return accept(null);
  return refuse('RULE_VIOLATION', 'a wage this high needs a yes of the owners', { rule: 'org.self_dealing' });
}

/**
 * Nobody hires itself. Who manages a business works there only within the limit that a meeting set, or
 * else within the median wage. People close to the manager need a yes by name above the median, everybody
 * else a yes above 150% of it and above the lowest wage of the law.
 */
export function mayWork(ctx: ReadCtx, person: string, job: Job, median: () => bigint): Checked<null> {
  if (job.employer === person) return refuse('FORBIDDEN', `${job.job_id} is a job of your own`);
  const org = ctx.state.orgs.orgs[job.employer];
  if (!org) return accept(null);
  const wage = job.hourly_wage;
  if (org.manager === person) {
    if (wage <= (org.manager_pay_cap ?? median())) return accept(null);
    return refuse('RULE_VIOLATION', `${job.job_id} pays more than you may earn in your own business`, { rule: 'org.manager_pay' });
  }
  // Up to the median it does not matter who is close, and most jobs end here.
  if (!wageNeedsApproval(wage, median(), true)) return accept(null);
  const close = closeToManager(ctx, org, person);
  if (!close && !highWage(ctx, wage, median)) return accept(null);
  if (allowed(org, wage, (name) => name === person || (name === null && !close))) return accept(null);
  return refuse('RULE_VIOLATION', `the owners have not allowed the wage of ${job.job_id} for you`, { rule: 'org.self_dealing' });
}
