import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanUp, lived, tempDir } from './harness.ts';

afterEach(cleanUp);
const MAIN = join(import.meta.dirname, '../src/main.ts');
/** 一時フォルダを試験の物にして、後に何が残るかを見る。 */
const run = async (temp: string, ...args: string[]) => {
  const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
  try {
    return { ok: true, ...(await promisify(execFile)(process.execPath, [MAIN, ...args], { env })) };
  } catch (error) {
    const { stdout, stderr } = error as { stdout: string; stderr: string };
    return { ok: false, stdout, stderr };
  }
};

describe('the command', () => {
  it('plays a town, prints it, writes the diary and leaves nothing behind', async () => {
    const temp = tempDir();
    const out = join(tempDir(), 'deep', 'out');
    const { ok, stdout } = await run(temp, '--days', '3', '--seed', 'test', '--agents', 'town', '--out', out);
    expect(ok).toBe(true);
    const printed = JSON.parse(stdout) as Record<string, unknown>;
    const { play } = lived('town', 3);
    expect(printed).toMatchObject({ seed: 'test', agents: 'town', refused: {}, ate_by_season: [90], short_by_season: [0], summary: { days: 3, alive: 30 } });
    expect(printed.hash).toBe(play.stop());
    const written = JSON.parse(readFileSync(join(out, 'test.json'), 'utf8')) as { days: unknown[]; people: unknown[] };
    expect(written).toMatchObject(printed);
    expect([written.days.length, written.people.length]).toEqual([3, 30]);
    expect(readdirSync(temp)).toEqual([]);
  });

  it('adds up every season by itself', async () => {
    const { stdout } = await run(tempDir(), '--days', '32', '--agents', 'none');
    expect((JSON.parse(stdout) as { ate_by_season: number[] }).ate_by_season).toEqual([900, 60]);
  }, 60_000);

  it('keeps the world when it is told where', async () => {
    const dir = join(tempDir(), 'world');
    const { ok } = await run(tempDir(), '--days', '1', '--dir', dir, '--step', '2');
    expect(ok).toBe(true);
    expect(existsSync(dir) && readdirSync(dir).length).toBeGreaterThan(0);
  });

  it.each([
    [['--days', '0'], '--days needs a whole number from 1'],
    [['--days', '1.5'], '--days needs a whole number from 1'],
    [['--agents', 'toString'], '--agents needs one of none, town, mixed'],
    [['--step', '7', '--days', '1'], 'step'],
    [['--what'], "Unknown option '--what'"],
  ])('%j is refused', async (args, message) => {
    const temp = tempDir();
    const { ok, stderr } = await run(temp, ...args);
    expect(ok).toBe(false);
    expect(stderr).toContain(message);
    expect(readdirSync(temp)).toEqual([]);
  });
});
