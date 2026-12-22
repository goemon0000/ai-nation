// scripted の試験の共通の道具。
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRules } from '@ai-nation/host';
import { Diary, Play, players, type PlayOptions, type Society } from '../src/index.ts';

export const RULES = join(import.meta.dirname, '../../../rules/first-town');
export const loaded = loadRules(RULES);
export const { rules } = loaded;
export const PEOPLE = Array.from({ length: rules.economy.genesis.population }, (_, i) => `per_${i + 1}0001`);

const dirs: string[] = [];
const open: Play[] = [];
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ai-nation 台本-'));
  dirs.push(dir);
  return dir;
}
/** afterEach で呼ぶ。 */
export function cleanUp(): void {
  for (const play of open.splice(0)) play.world.close();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    if (existsSync(dir)) throw new Error(`could not delete ${dir}`);
  }
}
const track = (play: Play): Play => {
  open.push(play);
  return play;
};

export const found = (more: Partial<PlayOptions> = {}): Play => track(Play.found({ dir: tempDir(), rules: loaded, seed: 'test', ...more }));
export const resume = (more: Partial<PlayOptions> & { dir: string }): Play => track(Play.resume({ rules: loaded, seed: 'test', ...more }));

/** `days` 日を暮らした町。 */
export function lived(society: Society, days: number, more: Partial<PlayOptions> = {}) {
  const diary = new Diary(rules);
  const refused: string[] = [];
  const play = found({
    agents: players(society, PEOPLE),
    watch: (shard) => diary.observe(shard),
    refused: (agent, command, code, message) => refused.push(`${agent.person_id} ${command.type} ${code} ${message}`),
    ...more,
  });
  play.until(days);
  return { play, diary, refused, state: play.shard.state };
}
