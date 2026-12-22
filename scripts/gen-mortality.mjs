// Writes mortality.natural in rules/first-town/human.json: the chance to die of old age and
// illness on one game day, by age, from data/life-table-ja-2024.json and the speed of ageing.
//   node scripts/gen-mortality.mjs            write
//   node scripts/gen-mortality.mjs --check    fail if the file on disk differs
// Run it again after changing mortality.body_years_per_game_year (a test says so).
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DAYS_PER_YEAR } from '../packages/core/src/index.ts';

const HUMAN = new URL('../rules/first-town/human.json', import.meta.url);
const LIFE = new URL('../data/life-table-ja-2024.json', import.meta.url);

/** One day's chance in billionths. `yearly` is per year of the body, in millionths. */
export function dailyPpb(yearly, bodyYearsPerGameYear) {
  return Math.round(-Math.expm1((Math.log1p(-yearly / 1e6) * bodyYearsPerGameYear) / DAYS_PER_YEAR) * 1e9);
}

export function render(text, life) {
  const k = JSON.parse(text).mortality.body_years_per_game_year;
  const ppb = life.yearly_e6_by_age.map((q) => dailyPpb(q, k));
  const rows = [];
  for (let i = 0; i < ppb.length; i += 10) rows.push(`        ${ppb.slice(i, i + 10).join(', ')}`);
  const block = `"natural": {\n      "body_years_per_game_year": ${k},\n      "ppb_by_age": [\n${rows.join(',\n')}\n      ]\n    }`;
  const re = /"natural": \{[^{}]*\}/g;
  if ((text.match(re) ?? []).length !== 1) throw new Error('human.json: expected exactly one "natural" block');
  return text.replace(re, () => block);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const text = readFileSync(HUMAN, 'utf8');
  const out = render(text, JSON.parse(readFileSync(LIFE, 'utf8')));
  if (!process.argv.includes('--check')) writeFileSync(HUMAN, out);
  else if (out !== text) {
    console.error('human.json: mortality.natural is out of date: node scripts/gen-mortality.mjs');
    process.exit(1);
  }
  console.log('mortality.natural: ok');
}
