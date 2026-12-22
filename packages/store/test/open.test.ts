import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore } from '../src/index.ts';
import { checkVersion, migrate, MIGRATIONS, pragmaInt } from '../src/schema.ts';
import { cleanUp, codeOf, fill, IDS, open, tamper, tempDir } from './helpers.ts';

afterEach(cleanUp);

describe('openStore', () => {
  it('creates a file only when asked, and opens it again', () => {
    const file = join(tempDir(), '区画.db');
    expect(codeOf(() => open(file))).toBe('not_found');
    expect(existsSync(file)).toBe(false);
    const store = open(file, true);
    expect(store.head()).toEqual({ tx_no: 0, seq: 0, input_no: 0, input_done: true, last_input_no: 0, queue_time: 0 });
    fill(store, 3);
    const head = store.head();
    store.close();
    expect(open(file, true).head()).toEqual(head);
  });

  it('refuses another world or shard', () => {
    const file = join(tempDir(), 'a.db');
    open(file, true).close();
    expect(codeOf(() => openStore(file, { ...IDS, world_id: 'wld_other' }))).toBe('wrong_store');
    expect(codeOf(() => openStore(file, { ...IDS, shard_id: 'shd_2', create: true }))).toBe('wrong_store');
    expect(codeOf(() => openStore(file, { ...IDS, shard_id: 'No Shard' }))).toBe('invalid');
    open(file);
  });

  it('refuses other files and leaves them as they are', () => {
    const dir = tempDir();
    const junk = join(dir, 'junk.db');
    writeFileSync(junk, 'これはデータベースではない。'.repeat(100));
    const before = readFileSync(junk);
    expect(codeOf(() => open(junk, true))).toBe('not_a_store');
    expect(readFileSync(junk).equals(before)).toBe(true);

    const other = join(dir, 'other.db');
    tamper(other, 'CREATE TABLE t (x)');
    const otherBefore = readFileSync(other);
    expect(codeOf(() => open(other, true))).toBe('not_a_store');
    expect(readFileSync(other).equals(otherBefore)).toBe(true);

    const empty = join(dir, 'empty.db');
    writeFileSync(empty, '');
    expect(codeOf(() => open(empty))).toBe('not_a_store');
    open(empty, true);
  });

  it('refuses a file of a newer version without changing it', () => {
    const file = join(tempDir(), 'a.db');
    open(file, true).close();
    tamper(file, `PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    const before = readFileSync(file);
    expect(codeOf(() => open(file, true))).toBe('version_too_new');
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('refuses a second writer in the same process', () => {
    const file = join(tempDir(), 'a.db');
    const first = open(file, true);
    expect(codeOf(() => open(file))).toBe('locked');
    fill(first, 1); // the first one is not disturbed
    first.close();
    expect(open(file).head().tx_no).toBe(1);
  });

  it('flushes every commit', () => {
    const file = join(tempDir(), 'a.db');
    const store = open(file, true);
    const db = (store as unknown as { db: DatabaseSync }).db;
    expect(pragmaInt(db, 'synchronous')).toBe(2);
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(db.prepare('PRAGMA locking_mode').get()).toEqual({ locking_mode: 'exclusive' });
  });

  it('leaves the flushing out only for a run that can be repeated', () => {
    const store = openStore(join(tempDir(), 'a.db'), { ...IDS, create: true, durable: false });
    try {
      expect(pragmaInt((store as unknown as { db: DatabaseSync }).db, 'synchronous')).toBe(0);
    } finally {
      store.close();
    }
  });

  it('refuses everything after close', () => {
    const store = open(join(tempDir(), 'a.db'), true);
    store.close();
    store.close();
    expect(codeOf(() => store.head())).toBe('closed');
    expect(codeOf(() => store.append({ kind: 'genesis', body: {} }, 0))).toBe('closed');
    expect(codeOf(() => store.events())).toBe('closed');
  });

  it('notices when the last events are gone', () => {
    const file = join(tempDir(), 'a.db');
    const store = open(file, true);
    fill(store, 2);
    store.close();
    tamper(file, 'DELETE FROM events WHERE seq = 4');
    expect(codeOf(() => open(file))).toBe('corrupt');
  });
});

describe('migrations', () => {
  it('apply only what is missing, in order', () => {
    const db = new DatabaseSync(':memory:');
    const v1 = ['CREATE TABLE a (x)'];
    const v3 = [...v1, 'ALTER TABLE a ADD COLUMN y', 'INSERT INTO a VALUES (1, 2)'];
    migrate(db, v1);
    expect(pragmaInt(db, 'user_version')).toBe(1);
    migrate(db, v3);
    migrate(db, v3);
    expect(pragmaInt(db, 'user_version')).toBe(3);
    expect(db.prepare('SELECT x, y FROM a').all()).toEqual([{ x: 1, y: 2 }]);
    expect(codeOf(() => checkVersion(db, v1))).toBe('version_too_new');
    db.close();
  });

  it('roll back together with the version', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('BEGIN');
    expect(() => migrate(db, ['CREATE TABLE a (x)', 'this is not SQL'])).toThrow();
    db.exec('ROLLBACK');
    expect(pragmaInt(db, 'user_version')).toBe(0);
    expect(db.prepare('SELECT count(*) AS n FROM sqlite_master').get()).toEqual({ n: 0 });
    db.close();
  });
});
