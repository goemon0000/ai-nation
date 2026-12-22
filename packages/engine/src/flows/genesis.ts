// What a world starts with: its people and, with `town`, the first town of the rules (economy §12).
import { MoneyString, QtyInteger, MINUTES_PER_DAY } from '@ai-nation/core';
import { Type, type Static } from '@sinclair/typebox';
import { GENESIS_FIELDS } from '../kernel/input.ts';
import type { Ctx } from '../kernel/module.ts';
import type { FacilityKind } from '../kernel/slices/production.ts';
import type { OrgKind } from '../kernel/slices/orgs.ts';
import { foundTown } from '../state/gov.ts';
import { leaseParcel } from '../state/land.ts';
import { openPeddler } from '../state/market.ts';
import { endowOrg, foundOrg } from '../state/orgs.ts';
import { createBinding, createPerson } from '../state/people.ts';
import { addFacility } from '../state/production.ts';
import { openElection } from './shared/orgs.ts';

const Name = Type.String({ minLength: 1, maxLength: 64 });

export const GenesisBody = Type.Object(
  {
    ...GENESIS_FIELDS,
    people: Type.Array(
      Type.Object(
        {
          name: Name,
          meal_minute: Type.Optional(Type.Integer({ minimum: 0, maximum: MINUTES_PER_DAY - 1 })),
          /** Only in a world without a town: there the rules say what everybody gets. */
          nat: Type.Optional(MoneyString),
          goods: Type.Optional(Type.Record(Type.String({ pattern: '^[a-z][a-z0-9_]{0,31}$' }), QtyInteger)),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 10_000 },
    ),
    /** Names of the businesses. The town has the name of the world. Without it there are only people. */
    town: Type.Optional(Type.Object({ farm: Name, bakery: Name, quarry: Name }, { additionalProperties: false })),
  },
  { additionalProperties: false },
);
export type GenesisBody = Static<typeof GenesisBody>;
type Goods = Readonly<Record<string, number>>;

export function genesis(ctx: Ctx, body: GenesisBody): void {
  const { town } = body;
  const { genesis: start } = ctx.rules.economy;
  const count = body.people.length;
  if (town && count !== start.population) throw new Error(`the town starts with ${start.population} people, not ${count}`);
  const ids = body.people.map((p) => {
    if (town && (p.nat !== undefined || p.goods)) throw new Error(`${p.name}: the rules say what people start with in a town`);
    const nat = town ? `${start.cash.per_person}` : (p.nat ?? '0');
    if (nat.startsWith('-')) throw new Error(`${p.name} starts with ${nat}`);
    // The rules are checked: the bread can be divided.
    const goods = lots(ctx, p.name, town ? { bread: start.private_bread / count } : (p.goods ?? {}));
    const meal_minute = p.meal_minute ?? ctx.rules.time.daily.default_meal_minute;
    const id = createPerson(ctx, { name: p.name, meal_minute, first_meal: meal_minute, nat, goods });
    createBinding(ctx, id);
    return id;
  });
  if (town) firstTown(ctx, body.name, town, ids);
}

/** In the order of the rules, not of the body. Amounts of zero are left out by who takes them. */
function lots(ctx: Ctx, who: string, goods: Goods): { asset: string; amount: string }[] {
  const kinds = ctx.rules.economy.goods as Readonly<Record<string, { readonly spoil_days: number | null }>>;
  const unknown = Object.keys(goods).filter((g) => !Object.hasOwn(kinds, g));
  if (unknown.length) throw new Error(`${who} starts with unknown goods: ${unknown.join(', ')}`);
  return Object.entries(kinds).map(([good, { spoil_days }]) => ({
    asset: spoil_days === null ? good : `${good}:0`,
    amount: String(goods[good] ?? 0),
  }));
}

/** The town, three businesses that belong to everybody in equal parts, their land and equipment, and the peddler. */
function firstTown(ctx: Ctx, name: string, names: Readonly<Record<OrgKind, string>>, people: readonly string[]): void {
  const { genesis: start, parcels } = ctx.rules.economy;
  const { cash } = start;
  foundTown(ctx, { name, nat: cash.town, fund: cash.newcomer_fund, wheat_kg: start.town_wheat_kg });

  const shares = Object.fromEntries(people.map((id) => [id, start.shares_per_person]));
  const business = (kind: OrgKind, nat: bigint, goods: Goods, facility?: FacilityKind): string => {
    const id = foundOrg(ctx, kind, names[kind]);
    endowOrg(ctx, id, { nat: `${nat}`, goods: lots(ctx, names[kind], goods), shares });
    if (facility) addFacility(ctx, id, facility);
    // Nobody manages it yet: the owners choose.
    openElection(ctx, id);
    return id;
  };
  const farm = business('farm', cash.farm, { wheat: start.private_wheat_kg });
  for (let i = 0; i < parcels.total; i++) leaseParcel(ctx, null, i < parcels.leased_to_farm ? farm : null);
  business('bakery', cash.bakery, {}, 'oven');
  business('quarry', cash.quarry, {}, 'quarry');
  openPeddler(ctx, cash.merchant);
}
