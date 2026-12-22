import { copyFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { stateHash } from '@ai-nation/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openArchive, verifyArchive, type ShardStore } from '../src/index.ts';
import { apply, cleanUp, codeOf, command, fill, next, NOW, open, tamper, tempDir, type Toy } from './helpers.ts';

let dir: string;
let file: string;
let store: ShardStore;
beforeEach(() => {
  dir = tempDir();
  file = join(dir, '区画.db');
  store = open(file, true);
});
afterEach(cleanUp);

const ZERO: Toy = { sum: 0n, events: 0 };
const resend = (no: number) =>
  store.append({ kind: 'command', binding_id: 'bnd_1', person_id: 'per_1', envelope: command(`act_${no}`, { n: no }) }, NOW);

/** Runs `count` commands and stores the state after them. */
function snapshotAfter(count: number): Toy {
  fill(store, count);
  const state = apply(ZERO, store.history(archiveFiles));
  const { tx_no, seq } = store.head();
  const info = store.saveSnapshot(tx_no, seq, state);
  expect(info).toMatchObject({ tx_no, seq, state_hash: stateHash(state) });
  return state;
}
let archiveFiles: string[] = [];
beforeEach(() => void (archiveFiles = []));

/** What the engine does after a restart. */
function restore(): Toy {
  const { snapshot } = store.latestSnapshot<Toy>();
  return apply(snapshot?.state ?? ZERO, store.transactions((snapshot?.tx_no ?? 0) + 1));
}

describe('snapshots', () => {
  it('restore the same state as a full replay', () => {
    expect(store.latestSnapshot()).toEqual({ snapshot: null, skipped: [] });
    snapshotAfter(10);
    fill(store, 7);
    store.append({ kind: 'mail', mail_id: 'shd_9:1', body: {} }, NOW);
    store.close();
    store = open(file);
    expect(store.latestSnapshot().snapshot).toMatchObject({ tx_no: 10, seq: 20 });
    const state = restore();
    expect(state).toEqual({ sum: BigInt((17 * 18) / 2) * 11n, events: 34 });
    expect(stateHash(state)).toBe(stateHash(apply(ZERO, store.transactions())));
    expect([...store.pendingInputs()]).toMatchObject([{ input_no: 18, kind: 'mail' }]);
  });

  it('are refused for a position that does not exist', () => {
    fill(store, 2);
    expect(codeOf(() => store.saveSnapshot(3, 4, ZERO))).toBe('out_of_sequence');
    expect(codeOf(() => store.saveSnapshot(2, 3, ZERO))).toBe('out_of_sequence');
    expect(codeOf(() => store.saveSnapshot(0, 0, ZERO))).toBe('invalid');
    expect(codeOf(() => store.saveSnapshot(2, 4, { x: 0.5 }))).toBe('invalid');
    expect(store.snapshots()).toEqual([]);
  });

  it('are passed over when damaged, with the reason', () => {
    snapshotAfter(3);
    snapshotAfter(3);
    snapshotAfter(3);
    const expected = apply(ZERO, store.transactions());
    expect(store.verifySnapshot(9)).toBeNull();
    store.close();
    tamper(file, `UPDATE snapshots SET data = zeroblob(length(data)) WHERE tx_no = 9;
                  UPDATE snapshots SET data = (SELECT data FROM snapshots WHERE tx_no = 3) WHERE tx_no = 6`);
    store = open(file);
    const r = store.latestSnapshot<Toy>();
    expect(r.snapshot?.tx_no).toBe(3);
    expect(r.skipped.map((s) => s.tx_no)).toEqual([9, 6]);
    expect(r.skipped[0]?.reason).toContain('decompress');
    expect(r.skipped[1]?.reason).toContain('hash');
    expect(store.verifySnapshot(9)).not.toBeNull();
    expect(store.verifySnapshot(1)).toContain('no such');
    expect(restore()).toEqual(expected);
  });

  it('are thinned out, but never down to damaged ones only', () => {
    for (let i = 0; i < 4; i++) snapshotAfter(1);
    expect(store.pruneSnapshots(3)).toBe(1);
    expect(store.pruneSnapshots(3)).toBe(0);
    expect(store.snapshots().map((s) => s.tx_no)).toEqual([4, 3, 2]);
    store.close();
    tamper(file, `UPDATE snapshots SET state_hash = 'x' WHERE tx_no = 4`);
    store = open(file);
    expect(codeOf(() => store.pruneSnapshots(1))).toBe('corrupt');
    expect(store.snapshots().length).toBe(3);
    expect(store.pruneSnapshots(2)).toBe(1);
    expect(codeOf(() => store.pruneSnapshots(0))).toBe('invalid');
  });
});

describe('archive', () => {
  it('moves the old range out; everything else goes on as before', () => {
    fill(store, 4);
    store.append({ kind: 'advance', advance_no: 1, body: { to: 60 } }, NOW);
    store.commit(next(store, [1], { input_done: false }));
    store.commit(next(store, [1], { input_done: false }));
    snapshotAfterCurrent();
    store.commit(next(store, [1]));
    const all = [...store.transactions()];
    const inputs = [...store.inputs()];
    const head = store.head();

    // Cut in the middle of input 5: it stays readable, because it is not finished in the range.
    archiveFiles = [join(dir, '退避 1.db')];
    const info = store.archive(5, archiveFiles[0] as string);
    expect(info).toMatchObject({ from_tx: 1, to_tx: 5, from_seq: 1, to_seq: 9, from_input: 1, to_input: 4 });
    expect(store.archives()).toMatchObject([{ to_tx: 5, file_name: '退避 1.db', sha256: info.sha256 }]);

    for (const when of ['before', 'after']) {
      expect(store.head(), when).toEqual(head);
      expect(codeOf(() => store.transactions())).toBe('archived');
      expect(codeOf(() => store.events({ from_seq: 9 }))).toBe('archived');
      expect(codeOf(() => [...store.inputs(4)])).toBe('archived');
      expect([...store.transactions(6)]).toEqual(all.slice(5));
      expect([...store.events({ from_seq: 10 })].map((e) => e.seq)).toEqual([10, 11]);
      expect([...store.inputs(5)]).toEqual(inputs.slice(4));
      expect([...store.history(archiveFiles)]).toEqual(all);
      expect(resend(2)).toMatchObject({ outcome: 'duplicate', input_no: 2, status: 'done', result: { no: 2 } });
      expect(restore()).toEqual(apply(ZERO, all));
      store.close();
      store = open(file);
    }
    const archive = openArchive(archiveFiles[0] as string);
    expect([...archive.transactions()]).toEqual(all.slice(0, 5));
    expect([...archive.inputs()]).toEqual(inputs.slice(0, 4));
    archive.close();

    // A second archive takes over where the first ended, up to the very last transaction.
    fill(store, 3);
    snapshotAfterCurrent();
    const whole = [...store.history(archiveFiles)];
    archiveFiles.push(join(dir, '退避 2.db'));
    expect(store.archive(store.head().tx_no, archiveFiles[1] as string)).toMatchObject({ from_tx: 6, from_seq: 10, from_input: 5, to_input: 8 });
    store.close();
    store = open(file);
    expect([...store.history(archiveFiles)]).toEqual(whole);
    expect(store.latestSnapshot().snapshot?.tx_no).toBe(whole.length);
    expect(store.verifySnapshot(6)).toContain('archived');
    fill(store, 1);
    expect([...store.history(archiveFiles)].length).toBe(whole.length + 1);
    expect(codeOf(() => store.history())).toBe('archived');
    expect(codeOf(() => [...store.history([...archiveFiles].reverse())])).toBe('archived');
  });

  function snapshotAfterCurrent(): void {
    const { tx_no, seq } = store.head();
    store.saveSnapshot(tx_no, seq, apply(ZERO, store.history(archiveFiles)));
  }

  it('is refused beyond the newest intact snapshot', () => {
    snapshotAfter(3);
    snapshotAfter(3);
    fill(store, 3);
    const target = join(dir, 'a.db');
    expect(codeOf(() => store.archive(7, target))).toBe('archive_refused');
    store.close();
    tamper(file, `UPDATE snapshots SET state_hash = 'x' WHERE tx_no = 6`);
    store = open(file);
    expect(codeOf(() => store.archive(6, target))).toBe('archive_refused');
    expect(codeOf(() => store.archive(4, target))).toBe('archive_refused');
    expect(existsSync(target)).toBe(false);
    store.archive(3, target);
    expect(codeOf(() => store.archive(3, target))).toBe('archive_refused');
    expect([...store.transactions(4)].length).toBe(6);
  });

  it('deletes nothing when the target is something else, and can be repeated after a crash', () => {
    snapshotAfter(5);
    const all = [...store.transactions()];
    const target = join(dir, 'a.db');
    writeFileSync(target, 'something else');
    expect(codeOf(() => store.archive(3, target))).toBe('not_a_store');
    expect(readFileSync(target, 'utf8')).toBe('something else');
    expect(existsSync(`${target}.tmp`)).toBe(false);
    expect([...store.transactions()]).toEqual(all);

    // The deletion fails after the archive was written, as if the process had died there.
    store.close();
    tamper(file, `CREATE TRIGGER fail BEFORE INSERT ON archives BEGIN SELECT RAISE(ABORT, 'test'); END`);
    store = open(file);
    const target2 = join(dir, 'b.db');
    expect(codeOf(() => store.archive(3, target2))).toBe('io');
    expect(verifyArchive(target2).to_tx).toBe(3);
    expect([...store.transactions()]).toEqual(all);
    expect(codeOf(() => store.archive(4, target2))).toBe('archive_refused'); // another range is in that file
    store.close();
    tamper(file, 'DROP TRIGGER fail');
    store = open(file);
    store.archive(3, target2);
    expect([...store.history([target2])]).toEqual(all);
  });

  it('notices a damaged archive', () => {
    snapshotAfter(5);
    const target = join(dir, 'a.db');
    store.archive(3, target);
    const damage = (name: string, sql: string): string => {
      const copy = join(dir, name);
      copyFileSync(target, copy);
      tamper(copy, sql);
      return codeOf(() => verifyArchive(copy));
    };
    expect(damage('1.db', 'UPDATE chunks SET data = zeroblob(10) WHERE no = 2')).toBe('corrupt');
    expect(damage('2.db', 'UPDATE chunks SET data = (SELECT data FROM chunks WHERE no = 1) WHERE no = 2')).toBe('corrupt');
    expect(damage('3.db', 'DELETE FROM chunks WHERE no = 2')).toBe('corrupt');
    expect(damage('4.db', `UPDATE header SET json = replace(json, '"to_tx":3', '"to_tx":2')`)).toBe('corrupt');
    expect(codeOf(() => verifyArchive(file))).not.toBe('no error');
    expect(codeOf(() => verifyArchive(join(dir, 'none.db')))).toBe('not_found');
    expect(verifyArchive(target).to_tx).toBe(3);
  });
});
