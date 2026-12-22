// The town: every event that changes it (slice in kernel/slices/gov.ts).
import type { EventEnvelope } from '@ai-nation/core';
import { EXT, NAT, qtyToAmt, type LedgerOp } from '@ai-nation/ledger';
import type { CommonData } from '../kernel/apply.ts';
import { thaw } from '../kernel/data.ts';
import type { Ctx, StateModule } from '../kernel/module.ts';
import type { LawValues, Town } from '../kernel/slices/gov.ts';

/** Purpose of the money kept for people who come later (economy §12). */
const NEWCOMERS = 'newcomer_fund';

/** Money as text. */
type LawData = Omit<LawValues, 'minimum_hourly_wage' | 'rent_per_parcel_season'> & {
  minimum_hourly_wage: string | null;
  rent_per_parcel_season: string;
};
type TownFounded = Town & { values: LawData };

const data = <T>(event: EventEnvelope): T & CommonData => event.data as T & CommonData;

export const gov: StateModule<'gov'> = {
  slice: 'gov',
  appliers: {
    'gov.town_founded@1': (own, event) => {
      if (own.town) throw new Error(`the town is ${own.town.id} already`);
      const { id, name, acc, newcomer_hold, values: v } = data<TownFounded>(event);
      own.town = { id, name, acc, newcomer_hold };
      own.values = {
        income_tax_bp: v.income_tax_bp,
        sales_tax_bp: v.sales_tax_bp,
        minimum_hourly_wage: v.minimum_hourly_wage === null ? null : BigInt(v.minimum_hourly_wage),
        rent_per_parcel_season: BigInt(v.rent_per_parcel_season),
        reserve_release: thaw(v.reserve_release),
      };
    },
  },
  derive: () => null,
  invariants: ({ gov: own, ledger }) => {
    const { town } = own;
    if (!town) return own.values ? ['gov: there are laws and no town'] : [];
    const out: string[] = [];
    if (!own.values) out.push(`gov: ${town.id} has no laws`);
    if (ledger.accounts[town.acc]?.owner !== town.id) out.push(`gov: ${town.acc} is not the account of ${town.id}`);
    if (town.newcomer_hold !== null) {
      const h = ledger.holds[town.newcomer_hold];
      if (h?.acc !== town.acc || h.purpose !== NEWCOMERS) out.push(`gov: ${town.newcomer_hold} is not the fund for newcomers`);
    }
    return out;
  },
};

/** `nat` can be used from the start; `fund` is on the same account, held for newcomers. */
export interface NewTown {
  name: string;
  nat: bigint;
  fund: bigint;
  wheat_kg: number;
}

/** The town with its account, its reserve and the laws of the rules. Returns its ID. */
export function foundTown(ctx: Ctx, { name, nat, fund, wheat_kg }: NewTown): string {
  const id = ctx.peek('gov');
  const acc = ctx.peek('acc');
  const hld = ctx.peek('hld');
  const laws = ctx.rules.economy.initial_laws;
  const wheat = qtyToAmt(wheat_kg);
  const ledger: LedgerOp[] = [{ op: 'open', acc, owner: id, kind: 'entity' }];
  if (nat + fund > 0n) ledger.push({ op: 'post', asset: NAT, legs: [[EXT.issue, `-${nat + fund}`], [acc, `${nat + fund}`]] });
  if (wheat > 0n) ledger.push({ op: 'post', asset: 'wheat', legs: [[EXT.produce, `-${wheat}`], [acc, `${wheat}`]] });
  if (fund > 0n) ledger.push({ op: 'hold', id: hld, acc, asset: NAT, amt: `${fund}`, purpose: NEWCOMERS, ref: id });
  ctx.emit({
    type: 'gov.town_founded@1',
    visibility: 'public',
    data: {
      id,
      name,
      acc,
      newcomer_hold: fund > 0n ? hld : null,
      values: {
        income_tax_bp: laws.income_tax_bp,
        sales_tax_bp: laws.sales_tax_bp,
        minimum_hourly_wage: null,
        rent_per_parcel_season: `${laws.rent_per_parcel_season}`,
        reserve_release: laws.reserve_release,
      },
    } satisfies TownFounded,
    ledger,
    alloc: fund > 0n ? [id, acc, hld] : [id, acc],
  });
  return id;
}
