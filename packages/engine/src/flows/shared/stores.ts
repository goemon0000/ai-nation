// Granaries: the wheat in them and the room that is left.
import { amtToQty } from '@ai-nation/ledger';
import type { ReadCtx } from '../../kernel/module.ts';

interface Stores { stock: number; capacity: number }

/**
 * Wheat in the stores that `owner` uses, and the room in them. The town has its own; all the others
 * share the private ones (economy §12 gives one number for them). A granary adds to the stores of its owner.
 * The peddler keeps the wheat elsewhere. What the town harvested beyond its own room lies in the private ones.
 */
export function stores(ctx: ReadCtx, owner: string): Stores {
  const { town, others } = bothStores(ctx);
  if (ctx.state.gov.town?.id === owner) return town;
  return { stock: others.stock + Math.max(0, town.stock - town.capacity), capacity: others.capacity };
}

/** The room for a harvest. The town also fills the private stores: land that came back to it has no others. */
export function harvestStores(ctx: ReadCtx, owner: string): Stores {
  if (ctx.state.gov.town?.id !== owner) return stores(ctx, owner);
  const { town, others } = bothStores(ctx);
  // Private stores that are too full take no room away from the town.
  return { stock: town.stock + Math.min(others.stock, others.capacity), capacity: town.capacity + others.capacity };
}

function bothStores(ctx: ReadCtx): { town: Stores; others: Stores } {
  const { gov, ledger, market, production } = ctx.state;
  const e = ctx.rules.economy;
  const ofTown = (id: string | null): boolean => gov.town !== null && id === gov.town.id;
  const side = (town: boolean, first: number): Stores => {
    let stock = 0n;
    for (const [acc, a] of Object.entries(ledger.accounts)) {
      if (a.kind === 'entity' && a.owner !== market.merchant?.id && ofTown(a.owner) === town) stock += ctx.ledger.goodBalance(acc, 'wheat');
    }
    const granaries = Object.values(production.facilities).filter((f) => f.kind === 'granary' && ofTown(f.owner) === town).length;
    return { stock: amtToQty(stock), capacity: first + granaries * e.production.granary.added_capacity_kg };
  };
  return { town: side(true, e.genesis.town_wheat_capacity_kg), others: side(false, e.genesis.private_wheat_capacity_kg) };
}
