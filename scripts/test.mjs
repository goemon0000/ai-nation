// Runs vitest from the real spelling of the working directory.
// On Windows a shell may start in a lowercase drive ("e:") while Node resolves modules under "E:".
// vitest is then loaded twice and every file fails with: Cannot read properties of undefined (reading 'config').
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';

// testTimeout: the default of 5 s is too short for the random runs on a busy shared machine.
const cwd = realpathSync.native(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
// The Windows machine is shared with other work: 6 threads at most. The test server has no such limit.
if (process.platform === 'win32' && !args.some((a) => a.startsWith('--maxWorkers'))) args.unshift(`--maxWorkers=${Math.min(6, availableParallelism())}`);
const r = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--testTimeout=60000', ...args], {
  cwd,
  stdio: 'inherit',
});
process.exit(r.status ?? 1);
