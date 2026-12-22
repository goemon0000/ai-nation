// The engine of one shard (docs/spec/engine.md). Pure: no clock, no files, no network.
import { genesis, GenesisBody } from './flows/genesis.ts';
import { takeMail } from './flows/mail.ts';
import { marketFlow } from './flows/market.ts';
import { needs } from './flows/needs.ts';
import { persons, travel, type DayFacts } from './flows/persons.ts';
import type { ReadCtx } from './kernel/module.ts';
import { buildRegistry, type EngineParts, type Registry } from './kernel/registry.ts';
import type { ModuleSlice } from './kernel/state.ts';
import { mail } from './state/mail.ts';
import { market } from './state/market.ts';
import { people } from './state/people.ts';
import { social } from './state/social.ts';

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
  'season.roll',
  'labor.capacity',
  'season.distribute',
  'relief.assess',
  'plan.open',
  'season.close_works',
  'season.default_works',
  'labor.batch',
  'guard.check',
  'shift.start',
  'travel.start',
  'construct.start',
];

/** Slices whose module is not there yet. */
export const OWNERLESS: readonly ModuleSlice[] = [
  'orgs',
  'gov',
  'land',
  'labor',
  'production',
  'plans',
  'relief',
];

/** What the engine cannot find out by itself yet. What needs a missing part does not happen. */
export interface Extras {
  readonly facts?: DayFacts;
  /** Is this a place in the town? Without it there is no travel. */
  readonly isPlace?: (ctx: ReadCtx, place: string) => boolean;
}

/** All parts of the engine. Tests put their own next to these. */
export const engineParts = ({ facts, isPlace }: Extras = {}): EngineParts => ({
  modules: [people, social, market, mail],
  flows: [needs, persons(facts), marketFlow, ...(isPlace ? [travel(isPlace)] : [])],
  mail: (ctx, input) => takeMail(ctx, input, {}),
  genesis,
  genesisBody: GenesisBody,
  pending: isPlace ? PENDING.filter((kind) => !kind.startsWith('travel.')) : PENDING,
  ownerless: OWNERLESS,
});

export const createRegistry = (extras?: Extras): Registry => buildRegistry(engineParts(extras));

export type { DayFacts } from './flows/persons.ts';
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
