// Granaries: the wheat in them and the room that is left.
import { amtToQty } from '@ai-nation/ledger';
import type { ReadCtx } from '../../kernel/module.ts';

/**
 * Wheat in the stores that `owner` uses, and the room in them. The town has its own; all the others
 * share the private ones (economy §12 gives one number for them). A granary adds to the stores of its owner.
 * The peddler keeps the wheat elsewhere.
 */
export function stores(ctx: ReadCtx, owner: string): { stock: number; capacity: number } {
  const { gov, ledger, market, production } = ctx.state;
  const e = ctx.rules.economy;
  const ofTown = (id: string | null): boolean => gov.town !== null && id === gov.town.id;
  const town = ofTown(owner);
  let stock = 0n;
  for (const [acc, a] of Object.entries(ledger.accounts)) {
    if (a.kind === 'entity' && a.owner !== market.merchant?.id && ofTown(a.owner) === town) stock += ctx.ledger.goodBalance(acc, 'wheat');
  }
  const granaries = Object.values(production.facilities).filter((f) => f.kind === 'granary' && ofTown(f.owner) === town).length;
  const first = town ? e.genesis.town_wheat_capacity_kg : e.genesis.private_wheat_capacity_kg;
  return { stock: amtToQty(stock), capacity: first + granaries * e.production.granary.added_capacity_kg };
}
