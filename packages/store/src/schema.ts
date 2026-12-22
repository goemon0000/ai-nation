// Schema and migrations. PRAGMA user_version holds the schema version of a file.

import type { DatabaseSync } from 'node:sqlite';
import { StoreError } from './errors.ts';

/** PRAGMA application_id of a shard file ("AiNs") and of an archive file ("AiNa"). */
export const STORE_APPLICATION_ID = 0x41694e73;
export const ARCHIVE_APPLICATION_ID = 0x41694e61;

/**
 * MIGRATIONS[v] brings a file from version v to v + 1. Never edit an entry that has been
 * released; append a new one.
 *
 * - Input rows are never deleted: the numbering and the duplicate checks depend on them.
 *   Archiving only empties `body`.
 * - Which inputs are done follows from the last transaction, because inputs are processed
 *   strictly in order. It is not stored a second time.
 * - `events` has no index on `type`: it would cost space and time on every event, while reads
 *   by type are bounded by a seq range.
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE inputs (
    input_no    INTEGER PRIMARY KEY CHECK (input_no >= 1),
    kind        TEXT NOT NULL CHECK (kind IN ('command', 'advance', 'mail', 'genesis', 'paused', 'resumed')),
    received_at INTEGER NOT NULL,
    game_time   INTEGER NOT NULL,
    binding_id  TEXT,
    person_id   TEXT,
    action_id   TEXT,
    advance_no  INTEGER,
    mail_id     TEXT,
    body_hash   TEXT NOT NULL,
    result      TEXT,
    body        TEXT,
    CHECK ((kind = 'command') = (binding_id IS NOT NULL AND person_id IS NOT NULL AND action_id IS NOT NULL)),
    CHECK ((kind = 'advance') = (advance_no IS NOT NULL)),
    CHECK ((kind = 'mail') = (mail_id IS NOT NULL))
  ) STRICT;
  CREATE UNIQUE INDEX inputs_command ON inputs (binding_id, action_id) WHERE kind = 'command';
  CREATE UNIQUE INDEX inputs_advance ON inputs (advance_no) WHERE kind = 'advance';
  CREATE UNIQUE INDEX inputs_mail    ON inputs (mail_id) WHERE kind = 'mail';
  CREATE UNIQUE INDEX inputs_genesis ON inputs (kind) WHERE kind = 'genesis';

  CREATE TABLE transactions (
    tx_no      INTEGER PRIMARY KEY CHECK (tx_no >= 1),
    input_no   INTEGER NOT NULL,
    input_done INTEGER NOT NULL CHECK (input_done IN (0, 1)),
    kind       TEXT NOT NULL,
    key        TEXT NOT NULL,
    game_time  INTEGER NOT NULL,
    seq        INTEGER NOT NULL,
    progress   TEXT NOT NULL
  ) STRICT;

  CREATE TABLE events (
    seq  INTEGER PRIMARY KEY CHECK (seq >= 1),
    type TEXT NOT NULL,
    body TEXT NOT NULL
  ) STRICT;

  CREATE TABLE snapshots (
    tx_no      INTEGER PRIMARY KEY,
    seq        INTEGER NOT NULL,
    state_hash TEXT NOT NULL,
    data       BLOB NOT NULL
  ) STRICT;

  CREATE TABLE archives (
    to_tx      INTEGER PRIMARY KEY,
    from_tx    INTEGER NOT NULL,
    from_seq   INTEGER NOT NULL,
    to_seq     INTEGER NOT NULL,
    from_input INTEGER NOT NULL,
    to_input   INTEGER NOT NULL,
    input_no   INTEGER NOT NULL,
    input_done INTEGER NOT NULL CHECK (input_done IN (0, 1)),
    file_name  TEXT NOT NULL,
    sha256     TEXT NOT NULL
  ) STRICT;
  `,
];

export function pragmaInt(db: DatabaseSync, name: string): number {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, number>;
  return row[name] as number;
}

export function isEmptyDatabase(db: DatabaseSync): boolean {
  const row = db.prepare('SELECT count(*) AS n FROM sqlite_master').get() as { n: number };
  return row.n === 0 && pragmaInt(db, 'user_version') === 0 && pragmaInt(db, 'application_id') === 0;
}

export function checkVersion(db: DatabaseSync, migrations = MIGRATIONS): void {
  const version = pragmaInt(db, 'user_version');
  if (version > migrations.length) {
    throw new StoreError('version_too_new', `schema version ${version}, but this program knows only up to ${migrations.length}`);
  }
}

/** Applies what is missing. The caller holds a write transaction, so it is all or nothing. */
export function migrate(db: DatabaseSync, migrations = MIGRATIONS): void {
  checkVersion(db, migrations);
  for (let v = pragmaInt(db, 'user_version'); v < migrations.length; v++) {
    db.exec(migrations[v] as string);
    db.exec(`PRAGMA user_version = ${v + 1}`);
  }
}
