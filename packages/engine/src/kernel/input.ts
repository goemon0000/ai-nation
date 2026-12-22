// What goes into and comes out of the engine. The same shapes as in the store, which the engine
// does not depend on (a test compares the two).
import { Type, type Static } from '@sinclair/typebox';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import {
  GameMinuteInteger,
  RulesVersionString,
  ShardIdString,
  type CommandEnvelope,
  type EventEnvelope,
  type SubmitResult,
} from '@ai-nation/core';
import type { OccurrenceKey } from './key.ts';
import type { Progress } from './state.ts';

export type EngineInput = { readonly input_no: number; readonly game_time: number } & (
  | { readonly kind: 'command'; readonly binding_id: string; readonly person_id: string; readonly envelope: CommandEnvelope }
  | { readonly kind: 'advance'; readonly advance_no: number; readonly body: unknown }
  | { readonly kind: 'mail'; readonly mail_id: string; readonly body: unknown }
  | { readonly kind: 'genesis' | 'paused' | 'resumed'; readonly body: unknown }
);

export interface EngineTransaction {
  readonly tx_no: number;
  readonly input_no: number;
  readonly input_done: boolean;
  readonly kind: string;
  readonly key: OccurrenceKey | null;
  readonly game_time: number;
  readonly events: readonly EventEnvelope[];
  readonly progress: Progress;
  readonly result?: SubmitResult;
}

const Ms = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

export const AdvanceBody = Type.Object(
  {
    to: GameMinuteInteger,
    real_time: Ms,
    /** Speed of the clock in basis points of the normal one, for the spectators. */
    speed_bp: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  },
  { additionalProperties: false },
);
export type AdvanceBody = Static<typeof AdvanceBody>;
export const PauseBody = Type.Object({ real_time: Ms }, { additionalProperties: false });
export type PauseBody = Static<typeof PauseBody>;

/** The part of the genesis body that the kernel reads. The flow adds the people and the town. */
export const GENESIS_FIELDS = {
  world_id: Type.String({ pattern: '^[a-z][a-z0-9-]{0,63}$' }),
  shard_id: ShardIdString,
  rules_version: RulesVersionString,
  seed: Type.String({ pattern: '^[A-Za-z0-9._:-]{1,128}$' }),
  name: Type.String({ minLength: 1, maxLength: 64 }),
};
export interface GenesisBase {
  world_id: string;
  shard_id: string;
  rules_version: string;
  seed: string;
  name: string;
}

export const checkAdvance = TypeCompiler.Compile(AdvanceBody);
export const checkPause = TypeCompiler.Compile(PauseBody);
