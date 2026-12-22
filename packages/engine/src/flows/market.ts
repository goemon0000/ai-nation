// Orders for goods, the auctions of every hour, and the peddler (time.md §4, economy §6 and §7).
import { batchId, calendarOf, EntityIdString, MINUTES_PER_DAY, mulQty, tiebreakKey, toGameTime } from '@ai-nation/core';
import { amtToQty, NAT } from '@ai-nation/ledger';
import {
  runAuction,
  runBreadEmergency,
  runWheatBuyback,
  runWheatRelease,
  wheatToKeep,
  type AuctionOrder,
  type LotKey,
} from '@ai-nation/rules';
import { Type } from '@sinclair/typebox';
import { accept, defineCommand, refuse, type Checked, type Command, type CommandOutcome, type Ctx, type Flow, type ReadCtx } from '../kernel/module.ts';
import type { Order, OrderMarket } from '../kernel/slices/market.ts';
import {
  applyChanges,
  clearBatch,
  closeDay,
  lastPrice,
  MarketDraft,
  nextAuction,
  refillPeddler,
  refPrice,
  serveOrder,
  type AuctionName,
} from '../state/market.ts';
import { managerSeen, tellOfManagerTrades } from '../state/orgs.ts';
import { recordActual } from '../state/plans.ts';
import { grantRation, recordBreadSold, recordUnfilled } from '../state/relief.ts';
import { actFor, type Acting } from './shared/authority.ts';
import { orgsDay } from './shared/orgs.ts';
import { importLeft, townFunds } from './shared/relief.ts';
import { stores } from './shared/stores.ts';

// ---- auctions ----

/** The orders of a market that take part now: accepted before this minute, and still good. */
const takingPart = (ctx: ReadCtx, market: OrderMarket): Order[] =>
  (ctx.derived.market.book[market] ?? [])
    .map((id) => ctx.state.market.orders[id] as Order)
    .filter((o) => o.accepted_at < ctx.now && o.expires_at > ctx.now);

const lotKey = (ctx: ReadCtx, market: AuctionName): LotKey => {
  const window = batchId(market, ctx.now);
  return (id) => tiebreakKey(ctx.state.world.seed, window, 'market_tiebreak', id, 0);
};

const forAuction = (o: Order, actor: string = o.owner): AuctionOrder => ({
  order_id: o.id,
  actor,
  side: o.side,
  price: o.limit,
  qty: o.left,
  accept_no: o.accept_no,
});

/** The fills go through, count for the plans that the orders come from, and show who traded beside its own business. */
function settle(ctx: Ctx, batch: Parameters<typeof clearBatch>[1]): void {
  clearBatch(ctx, batch);
  const { price, fills, orders } = batch;
  if (price === null) return;
  const byId = new Map(orders.map((o) => [o.id, o]));
  const traders = new Set<string>();
  for (const { order_id, qty } of fills) {
    const { owner, origin } = byId.get(order_id) as (typeof orders)[number];
    traders.add(owner);
    recordActual(ctx, origin, qty, mulQty(price, qty));
  }
  tellOfManagerTrades(ctx, batch.market, traders);
}

function auction(ctx: Ctx, market: OrderMarket): void {
  const orders = takingPart(ctx, market);
  const merchant = ctx.state.market.merchant;
  const result = runAuction(
    // Only the peddler stands on both sides, far apart in price. The rules see two actors.
    orders.map((o) => forAuction(o, merchant?.id === o.owner && o.side === 'buy' ? merchant.acc : o.owner)),
    lastPrice(ctx, market),
    lotKey(ctx, market),
  );
  settle(ctx, { ...result, market, orders });
  if (market !== 'bread') return;
  const sold = new Set(result.fills.map((f) => f.order_id));
  recordBreadSold(
    ctx,
    orders.filter((o) => o.side === 'sell' && sold.has(o.id) && ctx.state.people.persons[o.owner]).map((o) => o.owner),
  );
}

/** The town sells wheat out of its stocks, to bakeries only, at the reference price (economy §4.1). */
function releaseWheat(ctx: Ctx): void {
  const release = ctx.state.market.release;
  const town = ctx.state.gov.town;
  if (!release || !town) return;
  const stock = amtToQty(ctx.ledger.available(town.acc, 'wheat'));
  const orders = takingPart(ctx, 'wheat').filter((o) => o.side === 'buy' && ctx.state.orgs.orgs[o.owner]?.kind === 'bakery');
  const result = runWheatRelease(
    orders.map((o) => forAuction(o)),
    release.left_kg < stock ? release.left_kg : stock,
    refPrice(ctx, 'wheat'),
    lotKey(ctx, 'wheat_release'),
  );
  settle(ctx, {
    market: 'wheat_release',
    price: result.volume > 0 ? result.price : null,
    volume: result.volume,
    demand: result.eligible,
    supply: result.offered,
    fills: result.fills,
    orders,
    town_acc: town.acc,
  });
}

export interface BuybackTerms {
  town_acc: string;
  /** Kilograms that still fit into the granaries of the town. */
  capacity_room: number;
  /** Money that is neither on hold nor put aside for relief. */
  funds: bigint;
  /** Wheat of everybody but the town and the peddler, without `wheat:bake`. */
  private_wheat: number;
  /** What has to stay with them until the next harvest. */
  keep: number;
}

/** The town fills its stocks after a harvest, at the base price (economy §4.1). */
export function buyBackWheat(ctx: Ctx, terms: BuybackTerms): void {
  const { town_acc, ...town } = terms;
  const orders = takingPart(ctx, 'wheat').filter((o) => o.side === 'sell');
  const result = runWheatBuyback(orders.map((o) => forAuction(o)), town, ctx.rules.economy, lotKey(ctx, 'wheat_buyback'));
  settle(ctx, {
    market: 'wheat_buyback',
    price: result.volume > 0 ? result.price : null,
    volume: result.volume,
    demand: result.offered,
    supply: result.eligible,
    fills: result.fills,
    orders,
    town_acc,
  });
}

/** Wheat in private hands beyond what the town needs until the next harvest goes into its stocks. */
function refillReserve(ctx: Ctx): void {
  const { gov, land, ledger, market } = ctx.state;
  const { town } = gov;
  if (!town) return;
  const { economy } = ctx.rules;
  const { season } = calendarOf(toGameTime(ctx.now).day);
  const parcels = Object.values(land.parcels).filter((p) => p.holder !== null).length;
  const keep = wheatToKeep(season, ctx.derived.people.ids.length, parcels, economy);
  if (keep === null) return; // nothing is harvested in winter
  const { stock, capacity } = stores(ctx, town.id);
  let theirs = 0n;
  for (const [acc, a] of Object.entries(ledger.accounts)) {
    if (a.kind === 'entity' && a.owner !== town.id && a.owner !== market.merchant?.id) theirs += ctx.ledger.balance(acc, 'wheat');
  }
  buyBackWheat(ctx, {
    town_acc: town.acc,
    capacity_room: Math.max(0, capacity - stock),
    funds: townFunds(ctx, town).other,
    private_wheat: amtToQty(theirs),
    keep,
  });
}

/** The peddler fetches bread for people who wanted to buy some and have none (economy §4.1). */
function sellInEmergency(ctx: Ctx): void {
  const { merchant } = ctx.state.market;
  const { today, rations } = ctx.state.relief;
  if (!merchant || !today) return;
  const orders = takingPart(ctx, 'bread');
  const people = ctx.derived.people.ids.filter((id) => orders.some((o) => o.owner === id && o.side === 'buy'));
  const result = runBreadEmergency(
    orders.map((o) => forAuction(o)),
    people.map((person_id) => {
      const p = ctx.state.people.persons[person_id];
      if (!p) throw new Error(`no person ${person_id}`);
      return {
        person_id,
        bread: amtToQty(ctx.ledger.goodBalance(p.acc, 'bread')) + (today.kept[person_id] ? 1 : 0),
        ate_today: p.last_ate_day === today.day,
        received_today: rations.got[person_id] ? 1 : 0,
      };
    }),
    {
      local_sell_left: orders.filter((o) => o.side === 'sell' && o.owner !== merchant.id).reduce((sum, o) => sum + o.left, 0),
      import_left: importLeft(ctx),
    },
    ctx.rules.economy,
    (id) => tiebreakKey(ctx.state.world.seed, batchId('bread_emergency', ctx.now), 'emergency_sale', id, 0),
  );
  for (const { person_id, order_id } of result.sales) {
    const order = ctx.state.market.orders[order_id] as Order;
    if (!grantRation(ctx, person_id, 'emergency_import', { seller: merchant.acc, payer: 'person', hold: order.hold })) {
      throw new Error(`the bread sold to ${person_id} is not there`);
    }
    serveOrder(ctx, order, result.price);
    recordActual(ctx, order.origin, 1, result.price);
    recordUnfilled(ctx, person_id); // imports must not hide that the bakeries need more wheat
  }
}

// ---- commands ----

const Price = Type.String({ pattern: '^[1-9][0-9]{0,17}$', description: 'price of one unit, in the smallest unit of money' });
const Qty = Type.Integer({ minimum: 1, maximum: 1_000_000 });
const OrderId = Type.String({ pattern: '^ord_[1-9][0-9]{0,14}$' });
const strict = { additionalProperties: false };
/** Default: the person. A business only by its manager. */
const Owner = Type.Optional(EntityIdString);
/** More than the acts by hand of all markets never pass. */
const several = { minItems: 1, maxItems: 6 };

const Place = Type.Object(
  {
    owner: Owner,
    orders: Type.Array(
      Type.Object(
        {
          market: Type.Union([Type.Literal('wheat'), Type.Literal('bread'), Type.Literal('material')]),
          side: Type.Union([Type.Literal('buy'), Type.Literal('sell')]),
          price: Price,
          qty: Qty,
          days: Type.Optional(Type.Integer({ minimum: 1, description: 'good until the end of that many days, today included' })),
        },
        strict,
      ),
      several,
    ),
  },
  strict,
);
const Replace = Type.Object(
  { owner: Owner, orders: Type.Array(Type.Object({ order_id: OrderId, price: Price, qty: Qty }, strict), several) },
  strict,
);
const Cancel = Type.Object({ owner: Owner, order_ids: Type.Array(OrderId, several) }, strict);

/** Midnight after `days` days, counted from the day of the first auction the order can reach. */
function expiry(ctx: ReadCtx, days: number): number {
  const first = toGameTime(nextAuction(ctx.now)).day + days;
  const last = toGameTime(ctx.now).day + ctx.rules.time.market.order_max_days;
  return Math.min(first, last) * MINUTES_PER_DAY;
}

interface Tried {
  draft: MarketDraft;
  acting: Acting;
}

/** Tries every operation in turn on one draft: all of them pass, or none. */
function tryAll<T>(
  ctx: ReadCtx,
  cmd: Command<{ owner?: string }>,
  items: readonly T[],
  one: (draft: MarketDraft, item: T, acting: Acting) => Checked<unknown>,
): Checked<Tried> {
  const acting = actFor(ctx, cmd.person_id, cmd.payload.owner);
  if (!acting.ok) return acting;
  const draft = new MarketDraft(ctx);
  for (const item of items) {
    const tried = one(draft, item, acting.value);
    if (!tried.ok) return tried;
  }
  return accept({ draft, acting: acting.value });
}

function outcome(ctx: Ctx, { draft, acting }: Tried, markets: readonly OrderMarket[]): CommandOutcome {
  const holds = draft.events
    .flatMap((e) => e.ledger ?? [])
    .flatMap((op) => {
      if (op.op !== 'hold') return [];
      return [op.asset === NAT ? { account: op.acc, money: op.amt } : { account: op.acc, item: op.asset, qty: amtToQty(BigInt(op.amt)) }];
    });
  draft.commit(ctx, acting.manager);
  managerSeen(ctx, acting.owner);
  // One ID fits only when everything goes into the same auction.
  const [market, ...others] = new Set(markets);
  const window = market !== undefined && others.length === 0 ? { window_id: batchId(market, nextAuction(ctx.now)) } : {};
  return { status: 'accepted', holds, ...window };
}

const marketsOf = (ctx: ReadCtx, ids: readonly string[]): OrderMarket[] =>
  ids.map((id) => (ctx.state.market.orders[id] as Order).market);

export const marketFlow: Flow = {
  name: 'market',
  occurrences: {
    'day.stats': (ctx) => {
      closeDay(ctx);
      orgsDay(ctx);
    },
    'peddler.refill': refillPeddler,
    'market.apply_changes': applyChanges,
    'market.batch': (ctx, occ) => {
      switch (occ.arg) {
        case 'wheat':
        case 'bread':
        case 'material':
          return auction(ctx, occ.arg);
        case 'wheat_release':
          return releaseWheat(ctx);
        case 'wheat_buyback':
          return refillReserve(ctx);
        case 'bread_emergency':
          return sellInEmergency(ctx);
        default:
          throw new Error(`no auction ${occ.arg}`);
      }
    },
  },
  commands: {
    'market.place': defineCommand(Place, {
      budget: 'action',
      cost: (p) => p.orders.length,
      check: (ctx, cmd) => {
        const max = ctx.rules.time.market.order_max_days;
        return tryAll(ctx, cmd, cmd.payload.orders, (draft, o, { owner, acc }) => {
          const days = o.days ?? 1;
          if (days > max) return refuse('RULE_VIOLATION', `an order is good for ${max} days at most`, { rule: 'market.max_days' });
          return draft.place({
            owner,
            acc,
            market: o.market,
            side: o.side,
            limit: BigInt(o.price),
            qty: o.qty,
            expires_at: expiry(ctx, days),
            accept_no: cmd.input_no,
            by: 'hand',
            origin: null,
          });
        });
      },
      run: (ctx, tried, cmd) => outcome(ctx, tried, cmd.payload.orders.map((o) => o.market)),
    }),
    'market.replace': defineCommand(Replace, {
      budget: 'action',
      cost: (p) => p.orders.length,
      check: (ctx, cmd) =>
        tryAll(ctx, cmd, cmd.payload.orders, (draft, o, { owner }) =>
          draft.change({
            order_id: o.order_id,
            owner,
            to: { limit: BigInt(o.price), qty: o.qty },
            accept_no: cmd.input_no,
            by: 'hand',
          }),
        ),
      run: (ctx, tried, cmd) => outcome(ctx, tried, marketsOf(ctx, cmd.payload.orders.map((o) => o.order_id))),
    }),
    'market.cancel': defineCommand(Cancel, {
      budget: 'action',
      cost: (p) => p.order_ids.length,
      check: (ctx, cmd) =>
        tryAll(ctx, cmd, cmd.payload.order_ids, (draft, id, { owner }) =>
          draft.change({ order_id: id, owner, to: null, accept_no: cmd.input_no, by: 'hand' }),
        ),
      run: (ctx, tried, cmd) => outcome(ctx, tried, marketsOf(ctx, cmd.payload.order_ids)),
    }),
  },
};
