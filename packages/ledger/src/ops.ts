// LedgerOp: the eight operations as written in the `ledger` field of events (ADR-0014 §3, §5).

import { EntityIdString, GameMinuteInteger } from '@ai-nation/core';
import { Type, type Static, type TProperties } from '@sinclair/typebox';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import { ASSET_PATTERN } from './assets.ts';
import { LedgerError } from './errors.ts';
import { EXTERNAL_ACCOUNTS, TRANSIT } from './state.ts';

const obj = <T extends TProperties>(p: T) => Type.Object(p, { additionalProperties: false });

export const AccountName = Type.String({
  pattern: `^(acc_[1-9][0-9]{0,14}|${TRANSIT}|${EXTERNAL_ACCOUNTS.join('|')})$`,
});
export const AssetName = Type.String({ pattern: ASSET_PATTERN });
export const HoldIdString = Type.String({ pattern: '^hld_[1-9][0-9]{0,14}$' });
export const AmountString = Type.String({ pattern: '^[1-9][0-9]{0,29}$', description: 'positive amount, decimal string' });
export const DeltaString = Type.String({ pattern: '^-?[1-9][0-9]{0,29}$', description: 'change of a balance, not 0' });

export const OpenOp = obj({
  op: Type.Literal('open'),
  acc: AccountName,
  owner: Type.Union([EntityIdString, Type.Null()], { description: 'null for transit and external accounts' }),
  kind: Type.Union([Type.Literal('entity'), Type.Literal('transit'), Type.Literal('external')]),
});
export const PostOp = obj({
  op: Type.Literal('post'),
  asset: AssetName,
  legs: Type.Array(Type.Tuple([AccountName, DeltaString]), { minItems: 2, description: 'changes add up to 0' }),
});
export const RelabelOp = obj({
  op: Type.Literal('relabel'),
  acc: AccountName,
  from: AssetName,
  to: AssetName,
  amt: AmountString,
});
export const HoldOp = obj({
  op: Type.Literal('hold'),
  id: HoldIdString,
  acc: AccountName,
  asset: AssetName,
  amt: AmountString,
  purpose: Type.String({ pattern: '^[a-z][a-z0-9_]{0,31}$' }),
  ref: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: 'what it is for, e.g. an order' })),
  parent: Type.Optional(HoldIdString),
  expires: Type.Optional(GameMinuteInteger),
});
export const UseOp = obj({
  op: Type.Literal('use'),
  hold: HoldIdString,
  legs: Type.Array(Type.Tuple([AccountName, AmountString]), { minItems: 1, description: 'who receives how much' }),
});
export const ReleaseOp = obj({ op: Type.Literal('release'), hold: HoldIdString, amt: AmountString });
export const CloseOp = obj({ op: Type.Literal('close'), hold: HoldIdString });
export const RetireOp = obj({ op: Type.Literal('retire'), asset: AssetName });

export const LedgerOp = Type.Union([OpenOp, PostOp, RelabelOp, HoldOp, UseOp, ReleaseOp, CloseOp, RetireOp]);
export type LedgerOp = Static<typeof LedgerOp>;
export type OpenOp = Static<typeof OpenOp>;
export type PostOp = Static<typeof PostOp>;
export type RelabelOp = Static<typeof RelabelOp>;
export type HoldOp = Static<typeof HoldOp>;
export type UseOp = Static<typeof UseOp>;
export type ReleaseOp = Static<typeof ReleaseOp>;
export type CloseOp = Static<typeof CloseOp>;
export type RetireOp = Static<typeof RetireOp>;

// One checker per kind: faster than the union, and the error names the field that is wrong.
const CHECKS = new Map(
  [OpenOp, PostOp, RelabelOp, HoldOp, UseOp, ReleaseOp, CloseOp, RetireOp].map((s) => [
    s.properties.op.const as string,
    TypeCompiler.Compile(s),
  ]),
);

/** Checks the shape only. Throws BAD_OP. */
export function assertLedgerOp(value: unknown): asserts value is LedgerOp {
  const kind: unknown = typeof value === 'object' && value !== null ? (value as { op?: unknown }).op : undefined;
  const check = typeof kind === 'string' ? CHECKS.get(kind) : undefined;
  if (!check) throw new LedgerError('BAD_OP', `unknown operation: ${String(kind)}`);
  if (check.Check(value)) return;
  const e = check.Errors(value).First();
  throw new LedgerError('BAD_OP', e ? `${e.path || '/'}: ${e.message}` : 'does not match the contract');
}

/** The operations that open `transit` and the external accounts. Part of the genesis of every shard. */
export function openSystemAccounts(): LedgerOp[] {
  return [
    { op: 'open', acc: TRANSIT, owner: null, kind: 'transit' },
    ...EXTERNAL_ACCOUNTS.map((acc): LedgerOp => ({ op: 'open', acc, owner: null, kind: 'external' })),
  ];
}
