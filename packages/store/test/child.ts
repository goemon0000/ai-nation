// Child process of crash.test.ts: node child.ts <mode> <file>. It is killed from outside.
import { command, next, NOW, IDS, added } from './helpers.ts';
import { openStore } from '../src/index.ts';

const [mode, file] = process.argv.slice(2) as [string, string];
const say = (line: string): void => void process.stdout.write(`${line}\n`);
const store = openStore(file, { ...IDS, create: true });

if (mode === 'hold') {
  say('open');
  setInterval(() => {}, 1000);
} else if (mode === 'big') {
  // One transaction of several MB. A trigger set up by the test never lets it finish.
  store.append({ kind: 'command', binding_id: 'bnd_1', person_id: 'per_1', envelope: command('act_big') }, NOW);
  const pad = 'x'.repeat(4000);
  const events = Array.from({ length: 3000 }, (_, i) => ({ ...added(i + 1, 1), data: { n: 1, pad } }));
  const tx = next(store, [], { events, result: { status: 'applied' } });
  say('committing');
  store.commit(tx);
  say('committed');
} else if (mode === 'loop') {
  // Writes until killed. Waits for each line to be handed over, so the test sees what was confirmed.
  for (let i = store.head().last_input_no + 1; ; i++) {
    const r = store.append({ kind: 'command', binding_id: 'bnd_1', person_id: 'per_1', envelope: command(`act_${i}`, { n: i }) }, NOW);
    await new Promise<void>((done) => process.stdout.write(`${r.input_no}\n`, () => done()));
    store.commit(next(store, [i, i, i], { result: { no: i } }));
  }
}
