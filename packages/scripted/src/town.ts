// The first town of the rules, founded for a run.
import type { GenesisBody } from '@ai-nation/engine';
import type { LoadedRules } from '@ai-nation/host';

export const SHARD = 'shd_1';

export function firstTown({ rules, rulesVersion }: LoadedRules, seed: string, world_id = 'scripted'): GenesisBody {
  return {
    world_id,
    shard_id: SHARD,
    rules_version: rulesVersion,
    seed,
    name: 'First Town',
    people: Array.from({ length: rules.economy.genesis.population }, (_, i) => ({ name: `Person ${i + 1}` })),
    town: { farm: 'Farm', bakery: 'Bakery', quarry: 'Quarry' },
  };
}
