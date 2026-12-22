// What time does to businesses (organizations.md §4, §8 and §10): vacant seats, managers who do not act, the end of a business.
import { calendarOf, compareId, tiebreakKey, toGameTime } from '@ai-nation/core';
import { amtToQty, NAT } from '@ai-nation/ledger';
import { allocateProportional, unitFloorPrice, type GoodId, type LotKey } from '@ai-nation/rules';
import type { Ctx, ReadCtx } from '../../kernel/module.ts';
import type { Town } from '../../kernel/slices/gov.ts';
import type { Motion, Org } from '../../kernel/slices/orgs.ts';
import { leaseParcel } from '../../state/land.ts';
import { settleUnpaid } from '../../state/labor.ts';
import { refPrice } from '../../state/market.ts';
import { announcePayout, closeOrg, closeOrgDay, managerAbsent, openMeeting, openSeason, payDividend, removeManager, sellStock } from '../../state/orgs.ts';
import { moveFacility } from '../../state/production.ts';
import { repayAdvance } from '../../state/relief.ts';
import { RELATED_DAYS } from './authority.ts';
import { worthOf } from './holdings.ts';
import { taxOf } from './labor.ts';
import { townFunds } from './relief.ts';
import { stores } from './stores.ts';

const HOUR = 3_600_000;
/** Uptime for the votes of a meeting: 5 game days. */
export const VOTING_MS = 30 * HOUR;
const ABSENT_MS = 72 * HOUR;
const REPLACE_MS = 7 * 24 * HOUR;
/** The lowest price of new shares looks at these days before today. */
const PRICE_DAYS = 120;
/** Motions and offers that nobody took up are forgotten after these days. */
const ASKED_DAYS = 10;
/** Without money and stock for one season: the owners vote on the end. */
const BROKE_DAYS = 30;

export const today = (ctx: ReadCtx): number => toGameTime(ctx.now).day;
export const sharesOf = (roll: Readonly<Record<string, number>>): number => Object.values(roll).reduce((a, b) => a + b, 0);

/** Order among equals for one thing that is decided now. */
export const lotFor = (ctx: ReadCtx, purpose: string, id: string): LotKey => (who) =>
  tiebreakKey(ctx.state.world.seed, `${id}:${ctx.now}`, purpose, who, 0);

export const isVotingOn = (ctx: ReadCtx, org_id: string, topic: Motion['topic']): boolean =>
  Object.values(ctx.state.orgs.meetings).some((m) => m.org_id === org_id && m.motion.topic === topic);

/** The engine puts something to a vote, unless the owners are voting on it already. */
function openByItself(ctx: Ctx, org_id: string, motion: Motion): void {
  if (isVotingOn(ctx, org_id, motion.topic)) return;
  openMeeting(ctx, { org_id, motion, excluded: [], open_ms: VOTING_MS, reopened: 0, petition: null, by: null });
}
export const openElection = (ctx: Ctx, org_id: string): void => openByItself(ctx, org_id, { topic: 'elect_manager', candidates: [] });

/** What one share is worth now, rounded up. */
export const unitPrice = (ctx: ReadCtx, org: Readonly<Org>): bigint =>
  unitFloorPrice(worthOf(ctx, org, (good) => refPrice(ctx, good)), sharesOf(org.shares));

/** The change of day, for every business. */
export function orgsDay(ctx: Ctx): void {
  for (const org of Object.values(ctx.state.orgs.orgs)) {
    if (org.status === 'active') dayOf(ctx, org);
    // Who is still at work finishes first and is paid.
    if (org.status === 'liquidating' && !ctx.derived.labor.staff_of[org.id]?.length) windUp(ctx, org);
  }
}

function dayOf(ctx: Ctx, org: Readonly<Org>): void {
  const day = today(ctx);
  if (org.manager !== null && org.leaves) removeManager(ctx, org.id, org.manager, 'resigned');
  if (org.manager === null) openElection(ctx, org.id);
  else {
    const idle = ctx.state.progress.uptime_ms - org.manager_seen_ms;
    if (idle >= ABSENT_MS && !org.away) managerAbsent(ctx, org.id, org.manager);
    if (idle >= REPLACE_MS) openElection(ctx, org.id);
  }

  let broke_since = isBroke(ctx, org) ? (org.broke_since_day ?? day) : null;
  if (broke_since !== null && day - broke_since >= BROKE_DAYS) {
    openByItself(ctx, org.id, { topic: 'liquidate' });
    broke_since = day;
  }
  closeOrgDay(ctx, {
    org_id: org.id,
    day,
    price: `${unitPrice(ctx, org)}`,
    broke_since,
    keep: { peaks: day - PRICE_DAYS, transfers: day - RELATED_DAYS, asked: day - ASKED_DAYS },
  });
  if (calendarOf(day).day_of_season === 1) openSeason(ctx, org);
}

const goodsOf = (ctx: ReadCtx): GoodId[] => Object.keys(ctx.rules.economy.prices.base) as GoodId[];

const isBroke = (ctx: ReadCtx, { acc }: Readonly<Org>): boolean =>
  ctx.ledger.balance(acc, NAT) === 0n && goodsOf(ctx).every((good) => ctx.ledger.goodBalance(acc, good) === 0n);

/** Land and equipment go to the town, the stock is sold, wages still owed are paid, the owners share the rest. */
function windUp(ctx: Ctx, org: Readonly<Org>): void {
  const { town } = ctx.state.gov;
  if (!town) throw new Error(`there is no town to take over ${org.id}`);
  for (const p of Object.values(ctx.state.land.parcels)) if (p.holder === org.id) leaseParcel(ctx, p.id, town.id);
  for (const f of Object.values(ctx.state.production.facilities)) if (f.owner === org.id) moveFacility(ctx, f.id, town.id);
  for (const good of goodsOf(ctx)) sellOff(ctx, org, town, good);
  const cash = (): bigint => ctx.ledger.available(org.acc, NAT);
  const owed = Object.entries(ctx.state.labor.unpaid).filter(([, u]) => u.employer === org.id);
  owed.sort(([, a], [, b]) => a.day - b.day || compareId(a.contract_id, b.contract_id));
  for (const [shift_id, { amount }] of owed) {
    const paid = amount < cash() ? amount : cash();
    settleUnpaid(ctx, shift_id, org.acc, paid, taxOf(ctx, paid));
  }
  payOwners(ctx, org, cash(), org.shares);
  closeOrg(ctx, org.id);
}

/** The town buys at the reference price, the peddler at the lowest price. What neither can pay goes to the town for nothing. */
function sellOff(ctx: Ctx, org: Readonly<Org>, town: Readonly<Town>, good: GoodId): void {
  let lots = ctx.ledger.lots(org.acc, good).map((l) => ({ asset: l.asset, qty: amtToQty(l.available) }));
  const sell = (buyer: { id: string; acc: string }, price: bigint, most: number): void => {
    let left = most;
    const sold = lots.map(({ asset, qty }) => {
      const part = Math.min(left, qty);
      left -= part;
      return { asset, qty: part };
    });
    lots = lots.map(({ asset, qty }, i) => ({ asset, qty: qty - (sold[i]?.qty ?? 0) }));
    if (left < most) sellStock(ctx, org, buyer, good, sold.filter((l) => l.qty > 0), price * BigInt(most - left));
  };
  const price = refPrice(ctx, good);
  const { stock, capacity } = stores(ctx, town.id);
  const room = good === 'wheat' ? Math.max(0, capacity - stock) : Number.MAX_SAFE_INTEGER;
  sell(town, price, Math.min(room, Number(townFunds(ctx, town).other / price)));
  const { merchant } = ctx.state.market;
  const floor = ctx.rules.economy.prices.floor[good];
  if (merchant) sell(merchant, floor, Number(ctx.ledger.available(merchant.acc, NAT) / floor));
  sell(town, 0n, Number.MAX_SAFE_INTEGER);
}

/** `total` for the holders by their shares. What the town advanced to somebody comes back first. */
export function payOwners(ctx: Ctx, org: Readonly<Org>, total: bigint, roll: Readonly<Record<string, number>>): void {
  const holders = Object.entries(roll).map(([id, units]) => ({ id, weight: BigInt(units) }));
  announcePayout(ctx, org.id, total, holders.length);
  for (const { id, amount } of allocateProportional(total, holders, lotFor(ctx, 'distribution_remainder', org.id))) {
    if (amount > 0n) payDividend(ctx, org, id, amount, repayAdvance(ctx, id, org.acc, amount));
  }
}
