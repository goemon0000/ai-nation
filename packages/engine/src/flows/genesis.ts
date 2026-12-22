// The people a world starts with. The town, the land and the organizations follow in E2.
import { MoneyString, QtyInteger, MINUTES_PER_DAY } from '@ai-nation/core';
import { Type, type Static } from '@sinclair/typebox';
import { GENESIS_FIELDS } from '../kernel/input.ts';
import type { Ctx } from '../kernel/module.ts';
import { createBinding, createPerson } from '../state/people.ts';

export const GenesisBody = Type.Object(
  {
    ...GENESIS_FIELDS,
    people: Type.Array(
      Type.Object(
        {
          name: Type.String({ minLength: 1, maxLength: 64 }),
          meal_minute: Type.Optional(Type.Integer({ minimum: 0, maximum: MINUTES_PER_DAY - 1 })),
          nat: MoneyString,
          goods: Type.Record(Type.String({ pattern: '^[a-z][a-z0-9_]{0,31}$' }), QtyInteger),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 10_000 },
    ),
  },
  { additionalProperties: false },
);
export type GenesisBody = Static<typeof GenesisBody>;

export function genesis(ctx: Ctx, body: GenesisBody): void {
  const kinds = ctx.rules.economy.goods as Readonly<Record<string, { readonly spoil_days: number | null }>>;
  for (const p of body.people) {
    if (p.nat.startsWith('-')) throw new Error(`${p.name} starts with ${p.nat}`);
    // In the order of the rules, not of the body.
    const unknown = Object.keys(p.goods).filter((g) => !Object.hasOwn(kinds, g));
    if (unknown.length) throw new Error(`${p.name} starts with unknown goods: ${unknown.join(', ')}`);
    const goods = Object.entries(kinds).flatMap(([good, kind]) => {
      const qty = p.goods[good] ?? 0;
      return qty > 0 ? [{ asset: kind.spoil_days === null ? good : `${good}:0`, amount: String(qty) }] : [];
    });
    const meal_minute = p.meal_minute ?? ctx.rules.time.daily.default_meal_minute;
    createBinding(ctx, createPerson(ctx, { name: p.name, meal_minute, first_meal: meal_minute, nat: p.nat, goods }));
  }
}
