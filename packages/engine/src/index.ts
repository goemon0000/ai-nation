// The engine of one shard (docs/spec/engine.md). Pure: no clock, no files, no network.
import { genesis, GenesisBody } from './flows/genesis.ts';
import { needs } from './flows/needs.ts';
import { takeMail } from './flows/mail.ts';
import { buildRegistry, type Registry } from './kernel/registry.ts';
import type { ModuleSlice } from './kernel/state.ts';
import { mail } from './state/mail.ts';
import { people } from './state/people.ts';

/** Kinds of the occurrence table that nobody handles yet. They happen, without events. */
export const PENDING: readonly string[] = [
  'day.expire',
  'gov.law_effective',
  'task.deadline',
  'gov.deadline',
  'org.deadline',
  'shift.end',
  'travel.end',
  'construct.end',
  'crop.harvest',
  'day.spoil',
  'day.stats',
  'season.roll',
  'labor.capacity',
  'day.person',
  'season.distribute',
  'relief.assess',
  'plan.open',
  'peddler.refill',
  'season.close_works',
  'season.default_works',
  'market.apply_changes',
  'market.batch',
  'labor.batch',
  'guard.check',
  'shift.start',
  'travel.start',
  'construct.start',
];

/** Slices whose module is not there yet. */
export const OWNERLESS: readonly ModuleSlice[] = [
  'social',
  'orgs',
  'gov',
  'land',
  'market',
  'labor',
  'production',
  'plans',
  'relief',
];

export const createRegistry = (): Registry =>
  buildRegistry({ modules: [people, mail], flows: [needs], mail: (ctx, input) => takeMail(ctx, input, {}), genesis, genesisBody: GenesisBody, pending: PENDING, ownerless: OWNERLESS });

export { GenesisBody } from './flows/genesis.ts';
export { takeMail } from './flows/mail.ts';
export { AdvanceBody, PauseBody, type EngineInput, type EngineTransaction } from './kernel/input.ts';
export type { OccurrenceKey } from './kernel/key.ts';
export type { EngineRules } from './kernel/module.ts';
export type { Registry } from './kernel/registry.ts';
export {
  brokenInvariants,
  createRuntime,
  processNext,
  restoreRuntime,
  type Checks,
  type Runtime,
  type RuntimeOptions,
  type Step,
} from './kernel/runtime.ts';
export type { Progress, ShardState } from './kernel/state.ts';
export { letterOf } from './state/mail.ts';
