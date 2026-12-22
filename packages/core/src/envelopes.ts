// External contracts: command envelope, submit result, event envelope (core-contracts §2–5).
// TypeBox schemas are the source; JSON Schema in /contracts is generated from these.

import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { canonicalJson, sha256Hex } from './canonical.ts';

export const MoneyString = Type.String({ pattern: '^(0|-?[1-9][0-9]{0,29})$', description: 'integer minor units, decimal string' });
export const EntityIdString = Type.String({ pattern: '^[a-z]{3,4}_[1-9][0-9]{0,14}$' });
export const ShardIdString = Type.String({ pattern: '^shd_[1-9][0-9]{0,3}$' });
export const RulesVersionString = Type.String({ pattern: '^[a-z0-9-]+@[0-9]+\\.[0-9]+\\.[0-9]+$' });
const safeInteger = (minimum: number, description: string) =>
  Type.Integer({ minimum, maximum: Number.MAX_SAFE_INTEGER, description });
export const QtyInteger = safeInteger(0, 'quantity in the unit of the good');
export const BpInteger = safeInteger(0, 'rate in basis points (1 bp = 0.01%); normally 0 to 10000');
export const GameMinuteInteger = safeInteger(0, 'game minutes since the start of the world');
export const SeqInteger = safeInteger(1, 'event number within a shard');
/** `bat_<market>_<game minute>` as made by batchId() (time.md §4). */
export const BatchIdString = Type.String({ pattern: '^bat_[a-z][a-z0-9_]*_(0|[1-9][0-9]{0,15})$', maxLength: 64 });
/** What a rejection is based on: a law (`law_30001`) or a named rule (`org.self_dealing`). */
export const RuleRef = Type.String({
  pattern: '^([a-z]{3,4}_[1-9][0-9]{0,14}|[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+)$',
  maxLength: 64,
  description: 'entity id of a law, or a dotted rule name',
});
export const ActionId = Type.String({ pattern: '^[A-Za-z0-9._:-]{1,64}$' });

export const CommandEnvelope = Type.Object(
  {
    schema_version: Type.Literal('1'),
    action_id: ActionId,
    task_id: Type.Optional(Type.String({ maxLength: 64 })),
    window_id: Type.Optional(Type.String({ maxLength: 64 })),
    observed: Type.Optional(
      Type.Object(
        // 0 = observed before the first event of the shard
        { shard_id: ShardIdString, seq: safeInteger(0, 'last event number seen') },
        { additionalProperties: false },
      ),
    ),
    type: Type.String({ pattern: '^[a-z_]+\\.[a-z_]+$', maxLength: 64 }),
    payload: Type.Record(Type.String(), Type.Unknown()),
    public_reason: Type.Optional(Type.String({ maxLength: 280, description: 'at most 280 UTF-16 code units (an emoji counts as 2 or more)' })),
  },
  { additionalProperties: false, $id: 'CommandEnvelope' },
);
export type CommandEnvelope = Static<typeof CommandEnvelope>;

export const MAX_COMMAND_BYTES = 8 * 1024;

/**
 * Hash of a whole command, independent of key order and whitespace. A resent `action_id` with a
 * different hash is an IDEMPOTENCY_CONFLICT (time.md §2, ADR-0014 §4). Every field counts,
 * `public_reason` and `observed` included. Throws CanonicalError when the payload holds a
 * number that is not a safe integer; report that as SCHEMA_INVALID.
 */
export function commandHash(command: CommandEnvelope): string {
  return sha256Hex(canonicalJson(command));
}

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
  'IDEMPOTENCY_CONFLICT',
  'MARKET_OPS_EXCEEDED',
  'RULE_VIOLATION',
  'PAYLOAD_TOO_LARGE',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
export const ErrorCodeString = Type.Union(ERROR_CODES.map((c) => Type.Literal(c)));

/**
 * First of the two replies (time.md §2): the command is stored in the input queue. The outcome
 * follows as a SubmitResult. A resend of the same command gets the same receipt.
 */
export const AcceptReceipt = Type.Object(
  {
    action_id: ActionId,
    input_no: safeInteger(1, 'position in the input queue of the shard'),
    game_time: GameMinuteInteger,
    batch_ids: Type.Optional(
      Type.Array(BatchIdString, { minItems: 1, uniqueItems: true, description: 'market batches the command takes part in' }),
    ),
  },
  { $id: 'AcceptReceipt' }, // open: readers ignore fields they do not know (core-contracts §8)
);
export type AcceptReceipt = Static<typeof AcceptReceipt>;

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
        code: ErrorCodeString,
        message: Type.String({ maxLength: 500 }),
        retryable: Type.Boolean(),
        required: Type.Optional(Type.String({ description: 'missing capability, e.g. council.vote@gov_10001' })),
        rule: Type.Optional(RuleRef),
        reason: Type.Optional(
          Type.String({ pattern: '^[a-z][a-z0-9_]{0,63}$', description: 'detail of the code, e.g. residency, in_transit' }),
        ),
        // QUOTA_EXCEEDED: start of the next game day. FORBIDDEN with reason residency: when eligibility begins.
        retry_after: Type.Optional(safeInteger(0, 'game minute from which a retry can succeed')),
      }),
    ),
    holds: Type.Optional(
      Type.Array(
        Type.Object({
          account: EntityIdString,
          money: Type.Optional(MoneyString),
          item: Type.Optional(Type.String()),
          qty: Type.Optional(QtyInteger),
        }),
      ),
    ),
    events: Type.Optional(Type.Array(SeqInteger)),
  },
  { $id: 'SubmitResult' }, // open: readers ignore fields they do not know (core-contracts §8)
);
export type SubmitResult = Static<typeof SubmitResult>;

export const Visibility = Type.String({
  pattern:
    '^(public|admin|self:per_[1-9][0-9]{0,14}|parties:per_[1-9][0-9]{0,14}(,per_[1-9][0-9]{0,14})+' +
    '|org:org_[1-9][0-9]{0,14}|gov:(gov|org)_[1-9][0-9]{0,14})$',
});

export const CauseKind = Type.Union([
  Type.Literal('command'),
  Type.Literal('window'),
  Type.Literal('schedule'),
  Type.Literal('rule'),
  Type.Literal('genesis'),
  Type.Literal('admin'),
]);

interface EventCause {
  kind: Static<typeof CauseKind>;
  id?: string;
  reason?: string;
}
/** A repair (`admin`) must say why. The static type stays one interface so that callers can pass any kind. */
const Cause = Type.Unsafe<EventCause>(
  Type.Union([
    Type.Object({
      kind: Type.Exclude(CauseKind, Type.Literal('admin')),
      id: Type.Optional(Type.String()),
      reason: Type.Optional(Type.String()),
    }),
    Type.Object({
      kind: Type.Literal('admin'),
      id: Type.Optional(Type.String()),
      reason: Type.String({ minLength: 1 }),
    }),
  ]),
);

export const EventEnvelope = Type.Object(
  {
    seq: SeqInteger,
    world_id: Type.String({ maxLength: 64 }),
    shard_id: ShardIdString,
    game_time: GameMinuteInteger,
    type: Type.String({ pattern: '^[a-z_]+\\.[a-z_]+@[1-9][0-9]*$' }),
    rules_version: RulesVersionString,
    cause: Cause,
    actor: Type.Union([
      Type.Null(),
      EntityIdString,
      Type.Object({ person: EntityIdString, delegated: Type.Literal(true) }),
    ]),
    visibility: Visibility,
    data: Type.Record(Type.String(), Type.Unknown()),
  },
  { $id: 'EventEnvelope' }, // open: readers ignore fields they do not know (core-contracts §8)
);
export type EventEnvelope = Static<typeof EventEnvelope>;

/** Everything published as contracts/<name>.schema.json (scripts/gen-contracts.mjs). */
export const CONTRACTS: Readonly<Record<string, TSchema>> = {
  AcceptReceipt,
  ActionId,
  BatchId: BatchIdString,
  Bp: BpInteger,
  CommandEnvelope,
  EntityId: EntityIdString,
  ErrorCode: ErrorCodeString,
  EventEnvelope,
  GameMinute: GameMinuteInteger,
  Money: MoneyString,
  Qty: QtyInteger,
  RuleRef,
  RulesVersion: RulesVersionString,
  Seq: SeqInteger,
  ShardId: ShardIdString,
  SubmitResult,
  Visibility,
};
