// Fails if deterministic packages use wall clock, ambient randomness, floats helpers
// or locale-dependent ordering (ADR-0007). Cheap text scan; no eslint dependency.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOTS = ['packages/core/src', 'packages/ledger/src', 'packages/rules/src', 'packages/engine/src'];
const BANNED = [
  [/\bDate\.now\s*\(/, 'Date.now()'],
  [/\bnew\s+Date\s*\(/, 'new Date()'],
  [/\bMath\.random\s*\(/, 'Math.random()'],
  [/\bperformance\.now\s*\(/, 'performance.now()'],
  [/\.localeCompare\s*\(/, 'localeCompare'],
  [/\bparseFloat\s*\(/, 'parseFloat'],
  [/\bMath\.(round|floor|ceil)\s*\(/, 'Math.round/floor/ceil (use bigint or integer ops)'],
  [/\bcrypto\.randomUUID\s*\(|\brandomUUID\s*\(|\brandomBytes\s*\(/, 'random ids/bytes'],
];

function* walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) {
      if (e === 'node_modules' || e === 'test') continue;
      yield* walk(p);
    } else if (p.endsWith('.ts')) yield p;
  }
}

let bad = 0;
let files = 0;
for (const root of ROOTS) {
  for (const f of walk(root)) {
    files++;
    const lines = readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/determinism-ok/.test(line)) return;
      for (const [re, name] of BANNED) {
        if (re.test(line)) {
          console.error(`${relative('.', f)}:${i + 1}: ${name}`);
          bad++;
        }
      }
    });
  }
}
if (files === 0) {
  console.error('check-determinism: scanned 0 files — roots wrong?');
  process.exit(2);
}
console.log(`check-determinism: ${files} files, ${bad} violations`);
process.exit(bad ? 1 : 0);
