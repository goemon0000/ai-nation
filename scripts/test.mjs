// Runs vitest from the real spelling of the working directory.
// On Windows a shell may start in a lowercase drive ("e:") while Node resolves modules under "E:".
// vitest is then loaded twice and every file fails with: Cannot read properties of undefined (reading 'config').
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const cwd = realpathSync.native(fileURLToPath(new URL('..', import.meta.url)));
const r = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...process.argv.slice(2)], {
  cwd,
  stdio: 'inherit',
});
process.exit(r.status ?? 1);
