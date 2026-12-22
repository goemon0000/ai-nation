import '../../engine/test/no-substitute.ts';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { rules, RULES_VERSION } from '../../engine/test/harness.ts';
import { loadRules, submit, World } from '../src/index.ts';
import { body, cleanUp, create, Hand, hashOf, reopen, shardAt, tempDir, text, who, worldOptions } from './harness.ts';

afterEach(cleanUp);
const IDS = ['shd_1', 'shd_2'];
const bodies = () => IDS.map((id) => body(id));

describe('a world', () => {
  it('can be founded again while it is not alive, and not afterwards', () => {
    const o = worldOptions(tempDir());
    create(o, bodies()).close();
    const w = create(o, bodies());
    w.drain();
    expect(w.shard('shd_2').founded).toBe(true);
    w.close();
    expect(() => World.create(o, [body('shd_1'), body('shd_2', [{ nat: '1' }])])).toThrow('shd_2 was founded in another way');
    const alive = reopen(o, IDS);
    alive.scheduler.tick();
    alive.close();
    expect(() => World.create(o, bodies())).toThrow('exists already');
    // 断った後、ファイルは手放されている
    expect(reopen(o, IDS).shard('shd_1').queueTime).toBe(1);
  });

  it('must be whole', () => {
    const o = worldOptions(tempDir());
    expect(() => World.create(o, [])).toThrow('needs shards');
    expect(() => World.create(o, [body(), body()])).toThrow('each one once');
    expect(() => World.create({ ...o, world_id: 'other' }, bodies())).toThrow('founded for the world test');
    create(o, [body('shd_1')]).close();
    expect(() => World.open(o, IDS)).toThrow();
    expect(existsSync(join(o.dir, 'shd_2.sqlite'))).toBe(false);
    expect(() => reopen(o, ['shd_1']).shard('shd_9')).toThrow('no shard shd_9');
  });

  it('is not opened when a shard was never founded', () => {
    const o = worldOptions(tempDir());
    shardAt(o.dir, true).close();
    expect(() => World.open(o, ['shd_1'])).toThrow('shd_1 was never founded');
  });

  it('gives every shard its turn', () => {
    const w = create(worldOptions(tempDir()), bodies());
    w.scheduler.tick();
    expect(w.work(1)).toBe(true);
    expect(IDS.map((id) => w.shard(id).state.progress.tx_no)).toEqual([1, 1]);
  });

  it('is held by one process at a time', () => {
    const o = worldOptions(tempDir());
    const w = create(o, bodies());
    expect(() => World.open(o, IDS)).toThrow();
    w.close();
    reopen(o, IDS);
  });

  it('stop() finishes the queue and gives the hashes', () => {
    const o = worldOptions(tempDir());
    const w = create(o, bodies());
    w.scheduler.tick();
    const hashes = w.stop();
    const again = reopen(o, IDS);
    for (const id of IDS) {
      expect(again.shard(id).idle).toBe(true);
      expect(hashOf(again.shard(id))).toBe(hashes.get(id));
    }
  });

  it('runs by the clock it is given, answers when woken, and ends at the signal', async () => {
    const t0 = 1_800_000_000_000;
    const from = performance.now();
    const speedup = 100;
    const o = { ...worldOptions(tempDir(), new Hand()), clock: () => t0 + (performance.now() - from) * speedup };
    const w = create(o, bodies());
    const end = new AbortController();
    const running = w.run(end.signal, speedup);
    await new Promise((r) => setTimeout(r, 1000));
    const minute = w.shard('shd_1').now;
    expect(minute).toBeGreaterThanOrEqual(2);
    expect(minute).toBeLessThanOrEqual(12);
    submit(w.shard('shd_1'), who(1), text('person.eat', {}, 'eat'), t0);
    w.wake();
    await new Promise((r) => setTimeout(r, 60));
    expect(w.shard('shd_1').commandStatus('bnd_10001', 'eat')?.status).toBe('done');
    end.abort();
    await running;
    w.stop();
  });

  it('ends at once while it waits for the next minute', async () => {
    const w = create(worldOptions(tempDir()), bodies());
    const end = new AbortController();
    const running = w.run(end.signal);
    await new Promise((r) => setTimeout(r, 300));
    const from = performance.now();
    end.abort();
    await running;
    expect(performance.now() - from).toBeLessThan(1000);
    expect(w.shard('shd_1').now).toBe(1);
  });
});

describe('the rules', () => {
  const dir = fileURLToPath(new URL('../../../rules/first-town', import.meta.url));

  it('are those of their version', () => {
    expect(loadRules(dir)).toEqual({ rules, rulesVersion: RULES_VERSION });
  });

  it('are refused after a change without a new version', () => {
    const copy = join(tempDir(), 'rules');
    cpSync(dir, copy, { recursive: true });
    const file = join(copy, 'time.json');
    const time = readFileSync(file, 'utf8');
    // 空白だけの違いは同じ規則
    writeFileSync(file, time.replace(/\n\s*/g, ' '));
    expect(loadRules(copy).rulesVersion).toBe(RULES_VERSION);
    writeFileSync(file, time.replace('"actions_per_day": 48', '"actions_per_day": 49'));
    expect(() => loadRules(copy)).toThrow(/not those of first-town@0\.0\.2: give them a new version, with the sha256 [0-9a-f]{64}/);
  });

  it('need a version file that can be read as one', () => {
    const copy = join(tempDir(), 'rules');
    cpSync(dir, copy, { recursive: true });
    for (const file of ['{}', '{"version":"first-town","sha256":"00"}']) {
      writeFileSync(join(copy, 'version.json'), file);
      expect(() => loadRules(copy)).toThrow('needs "version" and "sha256"');
    }
  });
});
