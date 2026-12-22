// What shares are worth (organizations.md §2).
import { amtToQty, NAT } from '@ai-nation/ledger';
import { holdingValue, netWorth, type GoodId } from '@ai-nation/rules';
import type { ReadCtx } from '../../kernel/module.ts';
import type { Org } from '../../kernel/slices/orgs.ts';

/**
 * Money and stock, also what is on hold, less the wages still owed. For the relief, stock at the base
 * price: a price of the market could be pushed. For everything else the caller gives the reference
 * price. Buildings and land count nothing.
 */
export function worthOf(ctx: ReadCtx, org: Readonly<Org>, priceOf?: (good: GoodId) => bigint): bigint {
  const base = Object.entries(ctx.rules.economy.prices.base) as [GoodId, bigint][];
  const stock = base.reduce((sum, [good, price]) => sum + (priceOf?.(good) ?? price) * BigInt(amtToQty(ctx.ledger.goodBalance(org.acc, good))), 0n);
  const owed = Object.values(ctx.state.labor.unpaid).reduce((sum, u) => (u.employer === org.id ? sum + u.amount : sum), 0n);
  return netWorth(ctx.ledger.balance(org.acc, NAT), stock, owed);
}

/** What was worked out before, for many people in a row: business -> its worth and the number of all its shares. */
export type Worths = Map<string, { net: bigint; all: number }>;

/** All shares of a person together. */
export function holdingsOf(ctx: ReadCtx, person: string, known: Worths = new Map()): bigint {
  let sum = 0n;
  for (const org of Object.values(ctx.state.orgs.orgs)) {
    const units = org.shares[person];
    if (units === undefined) continue;
    const { net, all } = known.get(org.id) ?? { net: worthOf(ctx, org), all: Object.values(org.shares).reduce((a, b) => a + b, 0) };
    known.set(org.id, { net, all });
    sum += holdingValue(net, units, all);
  }
  return sum;
}
