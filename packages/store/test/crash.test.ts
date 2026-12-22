import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { apply, cleanUp, codeOf, command, next, NOW, open, tamper, tempDir } from './helpers.ts';

const children: ChildProcess[] = [];

function start(mode: string, file: string): { child: ChildProcess; lines: AsyncIterableIterator<string> } {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./child.ts', import.meta.url)), mode, file], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  return { child, lines: createInterface({ input: child.stdout as NodeJS.ReadableStream })[Symbol.asyncIterator]() };
}

async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, 'exit');
  child.kill('SIGKILL');
  await gone;
}

afterEach(async () => {
  for (const c of children.splice(0)) await kill(c);
  cleanUp();
});

describe('a process killed from outside', () => {
  it('in the middle of a commit leaves the input and nothing of the transaction', async () => {
    const file = join(tempDir(), '区画.db');
    open(file, true).close();
    tamper(
      file,
      `CREATE TRIGGER hang AFTER INSERT ON events WHEN NEW.seq = 2900 BEGIN
         SELECT count(*) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c);
       END`,
    );
    const { child, lines } = start('big', file);
    expect((await lines.next()).value).toBe('committing');
    // The transaction is larger than the page cache, so a part of it reaches the file before the
    // commit. Wait for that: then the kill really hits a half-written transaction.
    const wal = `${file}-wal`;
    for (let i = 0; i < 200 && !(existsSync(wal) && statSync(wal).size > 4_000_000); i++) await sleep(50);
    expect(statSync(wal).size).toBeGreaterThan(4_000_000);
    expect(child.exitCode).toBeNull();
    await kill(child);

    const store = open(file);
    expect(store.head()).toMatchObject({ tx_no: 0, seq: 0, last_input_no: 1 });
    expect([...store.transactions()]).toEqual([]);
    expect([...store.events()]).toEqual([]);
    expect([...store.pendingInputs()]).toMatchObject([{ input_no: 1, kind: 'command', envelope: command('act_big') }]);
    expect(store.inputStatus(1)).toMatchObject({ status: 'waiting', result: null });
    store.close();

    tamper(file, 'DROP TRIGGER hang');
    const again = open(file);
    again.commit(next(again, [7]));
    expect(again.head()).toMatchObject({ tx_no: 1, seq: 1 });
  }, 30_000);

  it('at a random moment loses no confirmed input and splits no transaction', async () => {
    const file = join(tempDir(), '区画.db');
    for (const stopAfter of [40, 73]) {
      const { child, lines } = start('loop', file);
      let confirmed = 0;
      let count = 0;
      for await (const line of lines) {
        confirmed = Number(line);
        if (++count >= stopAfter) child.kill('SIGKILL'); // keep reading what was still on the way
      }
      await kill(child);
      expect(count).toBeGreaterThanOrEqual(stopAfter);

      const store = open(file);
      const h = store.head();
      expect(h.last_input_no).toBeGreaterThanOrEqual(confirmed);
      expect([...store.inputs()].map((i) => i.input_no)).toEqual(Array.from({ length: h.last_input_no }, (_, i) => i + 1));
      const txs = [...store.transactions()]; // throws on a gap or on missing events
      expect(txs.length).toBe(h.tx_no);
      for (const tx of txs) {
        expect(tx.events.length).toBe(3);
        expect(store.inputStatus(tx.input_no)).toMatchObject({ status: 'done', result: { no: tx.input_no } });
      }
      const sum = BigInt((h.tx_no * (h.tx_no + 1) * 3) / 2);
      expect(apply({ sum: 0n, events: 0 }, txs)).toEqual({ sum, events: h.tx_no * 3 });
      // A participant who heard nothing resends and gets the first number.
      const resend = h.last_input_no;
      const again = store.append(
        { kind: 'command', binding_id: 'bnd_1', person_id: 'per_1', envelope: command(`act_${resend}`, { n: resend }) },
        NOW,
      );
      expect(again).toMatchObject({ outcome: 'duplicate', input_no: resend });
      // Finish what was pending, so that the next child starts from a clean queue.
      for (const i of [...store.pendingInputs()]) store.commit(next(store, [i.input_no, i.input_no, i.input_no], { result: { no: i.input_no } }));
      store.close();
    }
  }, 60_000);

  it('releases the file; while it lives, another process is refused', async () => {
    const file = join(tempDir(), '区画.db');
    const { child, lines } = start('hold', file);
    expect((await lines.next()).value).toBe('open');
    expect(codeOf(() => open(file))).toBe('locked');
    await kill(child);
    expect(open(file).head().tx_no).toBe(0);
  }, 30_000);
});
