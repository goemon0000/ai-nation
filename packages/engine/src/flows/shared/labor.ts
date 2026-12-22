// Steps of a contract that several flows need: the next shift, the end of a shift, the end of the work.
import { incomeTax } from '@ai-nation/rules';
import type { Ctx, ReadCtx, SchedRequest } from '../../kernel/module.ts';
import type { Contract, Shift } from '../../kernel/slices/labor.ts';
import { dropShift, endContract, endShift, giveNotice, lastDay, payWage, planShift, shiftId, type DropReason } from '../../state/labor.ts';

export function contractOf(ctx: ReadCtx, id: string): Contract {
  const c = ctx.state.labor.contracts[id];
  if (!c) throw new Error(`no contract ${id}`);
  return c;
}
export function shiftOf(ctx: ReadCtx, id: string): Shift {
  const s = ctx.state.labor.shifts[id];
  if (!s) throw new Error(`no shift ${id}`);
  return s;
}
/** In order of their start. */
export const shiftsOf = (ctx: ReadCtx, person: string): Shift[] =>
  (ctx.derived.labor.shifts_of[person] ?? []).map((id) => shiftOf(ctx, id));
const shiftsLeft = (ctx: ReadCtx, c: Contract): Shift[] => shiftsOf(ctx, c.person).filter((s) => s.contract_id === c.id);

/** A contract without a shift is over. */
function endWhenOver(ctx: Ctx, c: Contract): void {
  if (shiftsLeft(ctx, c).length === 0) endContract(ctx, c, c.ends_day === null ? 'term' : 'notice');
}

/** The shift of `day` has begun or does not take place: plans the one of the next day, if there is one. */
export function follow(ctx: Ctx, c: Contract, day: number): void {
  const next = day + 1;
  if (next < lastDay(c) && !ctx.state.labor.shifts[shiftId(c.id, next)]) planShift(ctx, c, next, false);
  else endWhenOver(ctx, c);
}

/** `sched` as for `dropShift`. */
export function skipShift(ctx: Ctx, s: Shift, reason: DropReason, sched?: SchedRequest): void {
  const c = contractOf(ctx, s.contract_id);
  dropShift(ctx, s, reason, sched);
  follow(ctx, c, s.day);
}

/** Income tax of a wage. Without a town there is no tax. */
export function taxOf(ctx: ReadCtx, paid: bigint): { tax: bigint; town: string | null } {
  const { town, values } = ctx.state.gov;
  if (!town || !values) return { tax: 0n, town: null };
  return { tax: incomeTax(paid, values.income_tax_bp).tax, town: town.acc };
}

/**
 * The end of a shift, on time (`done`) or early (`cancel`, fewer slots): the work is counted, `made`
 * turns it into goods and progress, the wage is paid.
 */
export function settleShift(ctx: Ctx, s: Shift, worked: number, sched: SchedRequest, made: () => void): void {
  const c = contractOf(ctx, s.contract_id);
  endShift(ctx, s, worked, sched);
  made();
  payWage(ctx, s, worked, (paid) => taxOf(ctx, paid));
  endWhenOver(ctx, c);
}

/**
 * Somebody ends the contract. A shift at work is finished first and is the last one; shifts that
 * have not begun are dropped, with what is held for them.
 */
export function endWork(ctx: Ctx, c: Contract, why: 'quit' | 'dismissed' | 'employer_gone'): void {
  const shifts = shiftsLeft(ctx, c);
  const working = shifts.find((s) => s.status === 'working');
  for (const s of shifts) if (s !== working) dropShift(ctx, s, why);
  if (!working) endContract(ctx, c, why);
  else if (c.ends_day === null) giveNotice(ctx, c, why === 'quit' ? 'person' : 'employer', working.day + 1);
}
