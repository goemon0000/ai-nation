import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NewTransaction, ShardStore } from '../src/index.ts';
import { added, cleanUp, codeOf, command, fill, next, NOW, open, tamper, tempDir } from './helpers.ts';

let file: string;
let store: ShardStore;
beforeEach(() => {
  file = join(tempDir(), '区画.db');
  store = open(file, true);
});
afterEach(cleanUp);

function queue(count: number): void {
  for (let i = 0; i < count; i++) {
    const envelope = command(`act_${store.head().last_input_no + 1}`);
    store.append({ kind: 'command', binding_id: 'bnd_1', person_id: 'per_1', envelope }, NOW);
  }
}

describe('commit', () => {
  it('returns transactions as they were given', () => {
    queue(2);
    const key = ['market', 'grain', 660];
    const progress = { rng: 12345678901234567890n, done: [key] };
    const given: NewTransaction[] = [
      next(store, [1, 2], { input_done: false, kind: 'market.batch', key, progress, game_time: 660 }),
      { ...next(store, []), tx_no: 2, input_no: 1, input_done: true, progress: null },
    ];
    for (const tx of given) store.commit(tx);
    store.commit(next(store, [3]));
    const expected = [
      { ...given[0], seq: 2 },
      { ...given[1], seq: 2 },
      { tx_no: 3, input_no: 2, input_done: true, kind: 'command', key: null, game_time: 0, events: [added(3, 3)], progress: { after: 3 }, seq: 3 },
    ];
    expect([...store.transactions()]).toEqual(expected);
    store.close();
    store = open(file);
    expect([...store.transactions()]).toEqual(expected);
    expect([...store.transactions(3)]).toEqual(expected.slice(2));
    expect([...store.transactions(4)]).toEqual([]);
    expect(store.head()).toMatchObject({ tx_no: 3, seq: 3, input_no: 2, input_done: true });
  });

  it('refuses whatever does not follow, and writes nothing', () => {
    queue(2);
    store.commit(next(store, [1]));
    const good = next(store, [5, 6]);
    const bad: [Partial<NewTransaction>, string][] = [
      [{ tx_no: 1 }, 'out_of_sequence'],
      [{ tx_no: 3 }, 'out_of_sequence'],
      [{ input_no: 1 }, 'out_of_sequence'],
      [{ input_no: 3 }, 'out_of_sequence'],
      [{ events: [added(1, 5)] }, 'out_of_sequence'],
      [{ events: [added(3, 5)] }, 'out_of_sequence'],
      [{ events: [added(2, 5), added(4, 5)] }, 'out_of_sequence'],
      [{ events: [added(2, 5), added(2, 5)] }, 'out_of_sequence'],
      [{ events: [{ ...added(2, 5), shard_id: 'shd_2' }] }, 'invalid'],
      [{ events: [{ ...added(2, 5), data: { n: 1n } }] }, 'invalid'],
      [{ events: [{ ...added(2, 5), data: { n: 0.1 } }] }, 'invalid'],
      [{ progress: { f: () => 1 } }, 'invalid'],
      [{ input_done: false, result: { status: 'applied' } }, 'invalid'],
      [{ game_time: -1 }, 'invalid'],
    ];
    const head = store.head();
    for (const [change, code] of bad) {
      expect(codeOf(() => store.commit({ ...good, ...change })), JSON.stringify(Object.keys(change))).toBe(code);
      expect(store.head()).toEqual(head);
    }
    store.commit(good);
    expect(codeOf(() => store.commit(next(store, [])))).toBe('out_of_sequence'); // no third input
    expect([...store.events()].map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it.each([
    ['at an event', 'BEFORE INSERT ON events WHEN NEW.seq = 4'],
    ['at the result, the last write', 'BEFORE UPDATE ON inputs'],
  ])('leaves nothing behind when it fails %s', (_, when) => {
    queue(2);
    store.commit(next(store, [1, 2]));
    store.close();
    tamper(file, `CREATE TRIGGER fail ${when} BEGIN SELECT RAISE(ABORT, 'test'); END`);
    store = open(file);
    const head = store.head();
    const tx = next(store, [3, 4, 5], { result: { ok: true } });
    expect(codeOf(() => store.commit(tx))).toBe('io');
    const nothing = (): void => {
      expect(store.head()).toEqual(head);
      expect([...store.transactions()].length).toBe(1);
      expect([...store.events()].length).toBe(2);
      expect(store.inputStatus(2)).toMatchObject({ status: 'waiting', result: null });
    };
    nothing();
    store.close();
    tamper(file, 'DROP TRIGGER fail');
    store = open(file);
    nothing();
    store.commit(tx);
    expect(store.inputStatus(2)).toMatchObject({ status: 'done', result: { ok: true } });
  });

  it('is out of service when the outcome of COMMIT is unknown', () => {
    queue(1);
    const db = (store as unknown as { db: { exec(sql: string): void } }).db;
    const exec = db.exec.bind(db);
    db.exec = (sql) => {
      if (sql === 'COMMIT') throw new Error('test');
      exec(sql);
    };
    expect(codeOf(() => store.commit(next(store, [1])))).toBe('failed');
    expect(codeOf(() => store.head())).toBe('failed');
    expect(codeOf(() => queue(1))).toBe('failed');
    store.close();
    store = open(file);
    expect(store.head()).toMatchObject({ tx_no: 0, last_input_no: 1 });
  });
});

describe('commitEmpty', () => {
  it('stores several transactions across inputs, all or none', () => {
    queue(3);
    const base = next(store, []);
    const txs: NewTransaction[] = [
      { ...base, tx_no: 1, input_no: 1, input_done: false },
      { ...base, tx_no: 2, input_no: 1, input_done: true, result: { r: 1 } },
      { ...base, tx_no: 3, input_no: 2, input_done: true },
    ];
    expect(codeOf(() => store.commitEmpty([...txs, { ...base, tx_no: 5, input_no: 3 }]))).toBe('out_of_sequence');
    expect(codeOf(() => store.commitEmpty([{ ...base, events: [added(1, 1)] }]))).toBe('invalid');
    expect(store.head().tx_no).toBe(0);
    store.commitEmpty([]);
    store.commitEmpty(txs);
    expect(store.head()).toMatchObject({ tx_no: 3, seq: 0, input_no: 2, input_done: true });
    expect(store.inputStatus(1)).toMatchObject({ status: 'done', result: { r: 1 } });
    store.commit(next(store, [1]));
    expect([...store.transactions()].map((t) => [t.tx_no, t.input_no, t.seq])).toEqual([[1, 1, 0], [2, 1, 0], [3, 2, 0], [4, 3, 1]]);
  });
});

describe('events', () => {
  it('reads by range and type, across pages', () => {
    queue(3);
    store.commit(next(store, Array.from({ length: 700 }, (_, i) => i)));
    store.commit(next(store, [], { events: [added(701, 1, 'market.cleared@1'), added(702, 2), added(703, 3, 'market.cleared@2')] }));
    expect([...store.events()].map((e) => e.seq)).toEqual(Array.from({ length: 703 }, (_, i) => i + 1));
    expect([...store.events({ from_seq: 300, to_seq: 302 })].map((e) => e.seq)).toEqual([300, 301, 302]);
    expect([...store.events({ from_seq: 702, to_seq: 9999 })]).toEqual([added(702, 2), added(703, 3, 'market.cleared@2')]);
    expect([...store.events({ types: ['market.cleared@1', 'market.cleared@2'] })].map((e) => e.seq)).toEqual([701, 703]);
    expect([...store.events({ types: ['toy.added@1'] })].length).toBe(701);
    expect([...store.events({ types: [] })]).toEqual([]);
    expect([...store.events({ from_seq: 5, to_seq: 4 })]).toEqual([]);
    expect(codeOf(() => store.events({ from_seq: 0 }))).toBe('invalid');
  });

  it('may be read while transactions are committed', () => {
    fill(store, 300);
    let n = 0;
    for (const tx of store.transactions()) {
      if (tx.tx_no % 100 === 0) fill(store, 1);
      n++;
    }
    expect(n).toBe(300); // up to the end at the time of the call
    expect(store.head().tx_no).toBe(303);
  });

  it('notices a gap in the middle', () => {
    fill(store, 5);
    store.close();
    tamper(file, 'DELETE FROM events WHERE seq = 5');
    store = open(file);
    expect(codeOf(() => [...store.events()])).toBe('corrupt');
    expect(codeOf(() => [...store.transactions()])).toBe('corrupt');
    expect([...store.transactions(4)].length).toBe(2);
  });
});
