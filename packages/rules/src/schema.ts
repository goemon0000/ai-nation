// 規則の JSON の検査に使う小道具（パッケージの外へは出さない）。

import { Type, type TProperties, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

export const obj = <T extends TProperties>(p: T) => Type.Object(p, { additionalProperties: false });
export const MAX_SAFE = 9007199254740991;
export const Nat = Type.Integer({ minimum: 0, maximum: MAX_SAFE });
export const Pos = Type.Integer({ minimum: 1, maximum: MAX_SAFE });
export const Bp = Type.Integer({ minimum: 0, maximum: 10000 });

/** 配列と組（tuple）も、形を保ったまま読み取り専用になる。 */
export type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;

export function deepFreeze<T>(v: T): DeepReadonly<T> {
  if (typeof v === 'object' && v !== null) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v as DeepReadonly<T>;
}

export function schemaProblems(schema: TSchema, v: unknown, name: string): string[] {
  return [...Value.Errors(schema, v)].map((x) => `${name}${x.path}: ${x.message}`);
}
