// node packages/scripted/src/main.ts --days 360 --seed a [--agents none|town|mixed] [--step 4] [--dir folder] [--out folder]
// Plays one town and prints what it lived through. Without --dir the world is thrown away at the end.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DAYS_PER_SEASON } from '@ai-nation/core';
import { loadRules } from '@ai-nation/host';
import { players, SOCIETIES, type Society } from './agents.ts';
import { Diary, type DayRow } from './measure.ts';
import { Play } from './play.ts';
import { passLine, summarize } from './report.ts';

const { values } = parseArgs({
  options: {
    days: { type: 'string', default: '30' },
    seed: { type: 'string', default: 'a' },
    agents: { type: 'string', default: 'none' },
    step: { type: 'string' },
    rules: { type: 'string', default: join(import.meta.dirname, '../../../rules/first-town') },
    dir: { type: 'string' },
    out: { type: 'string' },
  },
});
const days = Number(values.days);
if (!Number.isSafeInteger(days) || days < 1) throw new Error('--days needs a whole number from 1');
if (!Object.hasOwn(SOCIETIES, values.agents)) throw new Error(`--agents needs one of ${Object.keys(SOCIETIES).join(', ')}`);

const rules = loadRules(values.rules);
const dir = values.dir ?? mkdtempSync(join(tmpdir(), 'ai-nation-'));
mkdirSync(dir, { recursive: true });
let play: Play | undefined;
try {
  const diary = new Diary(rules.rules);
  const refused: Record<string, number> = {};
  const people = Array.from({ length: rules.rules.economy.genesis.population }, (_, i) => `per_${i + 1}0001`);
  const agents = players(values.agents as Society, people);
  play = Play.found({
    dir,
    rules,
    seed: values.seed,
    ...(values.step === undefined ? {} : { step_minutes: Number(values.step) }),
    agents,
    refused: (_, { type }, code, message) => {
      const what = `${type} ${code} ${message}`;
      refused[what] = (refused[what] ?? 0) + 1;
    },
    watch: (shard) => diary.observe(shard),
  });
  play.until(days);
  const { state } = play.shard;
  const summary = summarize(diary, state, rules.rules);
  const verdicts = passLine(summary, rules.rules.economy.genesis.town_wheat_capacity_kg);
  const season = (of: (d: DayRow) => number): number[] =>
    Array.from({ length: Math.ceil(days / DAYS_PER_SEASON) }, (_, i) =>
      diary.days.slice(i * DAYS_PER_SEASON, (i + 1) * DAYS_PER_SEASON).reduce((n, d) => n + of(d), 0));
  const managers = Object.fromEntries(Object.values(state.orgs.orgs).map((o) => [o.kind, o.manager]));
  const hash = play.stop();
  const result = { seed: values.seed, agents: values.agents, hash, refused, managers, ate_by_season: season((d) => d.ate), short_by_season: season((d) => d.short), summary, pass_line: verdicts };
  console.log(JSON.stringify(result, null, 1));
  if (values.out !== undefined) {
    mkdirSync(values.out, { recursive: true });
    writeFileSync(join(values.out, `${values.seed}.json`), JSON.stringify({ ...result, days: diary.days, people: [...diary.people.values()] }));
  }
} finally {
  play?.world.close();
  if (values.dir === undefined) rmSync(dir, { recursive: true, force: true });
}
