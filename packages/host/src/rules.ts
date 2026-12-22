// The rule files of a ruleset and their version. The engine only compares version strings, so this
// is the place that makes sure one version always means the same numbers.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, RulesVersionString, sha256Hex } from '@ai-nation/core';
import type { EngineRules } from '@ai-nation/engine';
import { parseHuman, parseRules } from '@ai-nation/rules';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { HostError } from './errors.ts';

const VersionFile = Type.Object(
  { version: RulesVersionString, sha256: Type.String({ pattern: '^[0-9a-f]{64}$' }) },
  { additionalProperties: false },
);

export interface LoadedRules {
  readonly rules: EngineRules;
  readonly rulesVersion: string;
}

/**
 * Reads `economy.json`, `time.json`, `human.json` and `version.json` from one folder. Refuses when
 * the hash in `version.json` is not that of the other three: whoever changes a rule gives it a
 * new version. Layout and key order of the files do not count.
 */
export function loadRules(dir: string): LoadedRules {
  const read = (name: string): any => {
    try {
      return JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'));
    } catch (e) {
      throw new HostError('rules', `cannot read ${name}.json of the rules in ${dir}`, e);
    }
  };
  const [economy, time, human, file] = ['economy', 'time', 'human', 'version'].map(read);
  if (!Value.Check(VersionFile, file)) throw new HostError('rules', `version.json in ${dir} needs "version" and "sha256"`);
  const sha256 = sha256Hex(canonicalJson({ economy, time, human }));
  if (sha256 !== file.sha256) {
    throw new HostError('rules', `the rules in ${dir} are not those of ${file.version}: give them a new version, with the sha256 ${sha256}`);
  }
  return { rules: { ...parseRules(economy, time), human: parseHuman(human) }, rulesVersion: file.version };
}
