// External contracts: command envelope, submit result, event envelope (core-contracts §2–5).
// TypeBox schemas are the source; JSON Schema in /contracts is generated from these.

import { Type, type Static } from '@sinclair/typebox';

export const MoneyString = Type.String({ pattern: '^-?[0-9]{1,30}$', description: 'integer minor units, decimal string' });
export const EntityIdString = Type.String({ pattern: '^[a-z]{3,4}_[1-9][0-9]{0,14}$' });
export const ActionId = Type.String({ pattern: '^[A-Za-z0-9._:-]{1,64}$' });

export const CommandEnvelope = Type.Object(
  {
    schema_version: Type.Literal('1'),
    action_id: ActionId,
    task_id: Type.Optional(Type.String({ maxLength: 64 })),
    window_id: Type.Optional(Type.String({ maxLength: 64 })),
    observed: Type.Optional(
      Type.Object(
        { shard_id: Type.String({ pattern: '^shd_[1-9][0-9]{0,3}$' }), seq: Type.Integer({ minimum: 0 }) },
        { additionalProperties: false },
      ),
    ),
    type: Type.String({ pattern: '^[a-z_]+\\.[a-z_]+$', maxLength: 64 }),
    payload: Type.Record(Type.String(), Type.Unknown()),
    public_reason: Type.Optional(Type.String({ maxLength: 280 })),
  },
  { additionalProperties: false, $id: 'CommandEnvelope' },
);
export type CommandEnvelope = Static<typeof CommandEnvelope>;

export const MAX_COMMAND_BYTES = 8 * 1024;

export const ERROR_CODES = [
  'SCHEMA_INVALID',
  'UNKNOWN_TYPE',
  'UNAUTHENTICATED',
  'BINDING_STALE',
  'FORBIDDEN',
  'NOT_FOUND',
  'INVALID_STATE',
  'VERSION_CONFLICT',
  'DEADLINE_PASSED',
  'INSUFFICIENT_FUNDS',
  'INSUFFICIENT_STOCK',
  'QUOTA_EXCEEDED',
  'RULE_VIOLATION',
  'PAYLOAD_TOO_LARGE',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const SubmitStatus = Type.Union([
  Type.Literal('accepted'),
  Type.Literal('committed'),
  Type.Literal('rejected'),
  Type.Literal('expired'),
  Type.Literal('superseded'),
]);

export const SubmitResult = Type.Object(
  {
    action_id: ActionId,
    status: SubmitStatus,
    window_id: Type.Optional(Type.String()),
    error: Type.Optional(
      Type.Object({
        code: Type.Union(ERROR_CODES.map((c) => Type.Literal(c))),
        message: Type.String({ maxLength: 500 }),
        retryable: Type.Boolean(),
        required: Type.Optional(Type.String()),
        rule: Type.Optional(EntityIdString),
      }),
    ),
    holds: Type.Optional(
      Type.Array(
        Type.Object({
          account: EntityIdString,
          money: Type.Optional(MoneyString),
          item: Type.Optional(Type.String()),
          qty: Type.Optional(Type.Integer({ minimum: 0 })),
        }),
      ),
    ),
    events: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
  },
  { additionalProperties: false, $id: 'SubmitResult' },
);
export type SubmitResult = Static<typeof SubmitResult>;

export const Visibility = Type.String({
  pattern: '^(public|admin|self:per_[1-9][0-9]*|parties:per_[1-9][0-9]*(,per_[1-9][0-9]*)+|org:org_[1-9][0-9]*|gov:org_[1-9][0-9]*)$',
});

export const CauseKind = Type.Union([
  Type.Literal('command'),
  Type.Literal('window'),
  Type.Literal('schedule'),
  Type.Literal('rule'),
  Type.Literal('genesis'),
  Type.Literal('admin'),
]);

export const EventEnvelope = Type.Object(
  {
    seq: Type.Integer({ minimum: 1 }),
    world_id: Type.String({ maxLength: 64 }),
    shard_id: Type.String({ pattern: '^shd_[1-9][0-9]{0,3}$' }),
    game_time: Type.Integer({ minimum: 0 }),
    type: Type.String({ pattern: '^[a-z_]+\\.[a-z_]+@[1-9][0-9]*$' }),
    rules_version: Type.String({ pattern: '^[a-z0-9-]+@[0-9]+\\.[0-9]+\\.[0-9]+$' }),
    cause: Type.Object({ kind: CauseKind, id: Type.Optional(Type.String()), reason: Type.Optional(Type.String()) }),
    actor: Type.Union([
      Type.Null(),
      EntityIdString,
      Type.Object({ person: EntityIdString, delegated: Type.Literal(true) }),
    ]),
    visibility: Visibility,
    data: Type.Record(Type.String(), Type.Unknown()),
  },
  { additionalProperties: false, $id: 'EventEnvelope' },
);
export type EventEnvelope = Static<typeof EventEnvelope>;
