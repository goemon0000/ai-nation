// Goods that get too old (time.md §9, economy §3).
import { compareId, toGameTime } from '@ai-nation/core';
import { compareAsset, EXTERNAL_ACCOUNTS, lotOf } from '@ai-nation/ledger';
import { isSpoiled, type GoodId } from '@ai-nation/rules';
import type { Ctx, Flow, ReadCtx } from '../kernel/module.ts';
import { shrinkOrders } from '../state/market.ts';
import { retireLots, spoil, type SpoiledLot } from '../state/production.ts';

/** What gets old. Its lots are always days: `bread:12`. */
const perishable = (ctx: ReadCtx): GoodId[] =>
  (Object.keys(ctx.rules.economy.goods) as GoodId[]).filter((g) => ctx.rules.economy.goods[g].spoil_days !== null);

/** The lots of one account that are too old today. */
const oldLots = (ctx: ReadCtx, acc: string, goods: readonly GoodId[], day: number): string[] =>
  goods.flatMap((good) =>
    ctx.ledger
      .lots(acc, good)
      .map((l) => l.asset)
      .filter((asset) => isSpoiled(good, Number(lotOf(asset) ?? NaN), day, ctx.rules.economy)),
  );

/** What is left in the account once the orders have let go. Children come before their parents: they are younger. */
function remains(ctx: ReadCtx, acc: string, asset: string): SpoiledLot {
  const held = Object.entries(ctx.ledger.held(acc, asset) > 0n ? ctx.state.ledger.holds : {})
    .filter(([, h]) => h.acc === acc && h.asset === asset && h.left > 0n)
    .sort(([a], [b]) => compareId(b, a))
    .map(([hold, h]) => ({ hold, amt: `${h.left}` }));
  return { asset, free: `${ctx.ledger.available(acc, asset)}`, held };
}

function throwAway(ctx: Ctx, goods: readonly GoodId[], day: number): void {
  // Not what is on its way to another shard: sender and receiver have to agree on the parcel. It is
  // thrown away the day after it arrives, or comes back.
  const stores = Object.entries(ctx.state.ledger.accounts)
    .sort(([a], [b]) => compareId(a, b))
    .flatMap(([acc, { owner }]) => {
      if (owner === null) return [];
      const lots = oldLots(ctx, acc, goods, day);
      return lots.length > 0 ? [{ acc, owner, lots }] : [];
    });
  for (const asset of new Set(stores.flatMap((s) => s.lots))) shrinkOrders(ctx, asset);
  for (const { acc, owner, lots } of stores) spoil(ctx, owner, 'old', lots.map((asset) => remains(ctx, acc, asset)));
}

/** Lots that nobody has any more, here or on the way (ADR-0014 §5). Those that came by mail were never made here. */
function clearAway(ctx: Ctx, goods: readonly GoodId[]): void {
  const known = EXTERNAL_ACCOUNTS.filter((acc) => ctx.ledger.findAccount(acc)).flatMap((acc) =>
    goods.flatMap((good) => ctx.ledger.lots(acc, good).map((l) => l.asset)),
  );
  const gone = [...new Set(known)].filter((asset) => lotOf(asset) !== null && ctx.ledger.holders(asset) === 0);
  retireLots(ctx, gone.sort(compareAsset));
}

export const spoilage: Flow = {
  name: 'spoilage',
  occurrences: {
    'day.spoil': (ctx) => {
      const { day } = toGameTime(ctx.now);
      if (day === 0) return; // no day has passed yet
      const goods = perishable(ctx);
      throwAway(ctx, goods, day);
      clearAway(ctx, goods);
    },
  },
  commands: {},
};
