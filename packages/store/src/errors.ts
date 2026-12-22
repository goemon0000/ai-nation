export type StoreErrorCode =
  | 'locked' // another writer has the file open
  | 'not_found' // no such file, and `create` was not asked for
  | 'not_a_store' // some other kind of file
  | 'version_too_new' // written by a newer version of this package
  | 'wrong_store' // belongs to another world or shard
  | 'closed'
  | 'failed' // the outcome of a write is unknown: close, reopen and restore
  | 'io' // SQLite or the file system refused; nothing was written
  | 'invalid' // the caller passed something that cannot be stored; nothing was written
  | 'out_of_sequence' // tx_no, seq, input_no or the clock does not follow the last one; nothing was written
  | 'archived' // the range was moved to an archive file
  | 'archive_refused' // the range or the file does not allow archiving; nothing was deleted
  | 'corrupt'; // the stored data contradicts itself

export class StoreError extends Error {
  readonly code: StoreErrorCode;

  constructor(code: StoreErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'StoreError';
    this.code = code;
  }
}

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/** Turns whatever node:sqlite threw into a StoreError; a StoreError passes through. */
export function wrapSqlite(e: unknown, what: string): StoreError {
  if (e instanceof StoreError) return e;
  const errcode = (e as { errcode?: unknown }).errcode;
  // The low byte is the primary code, the rest is detail.
  const primary = typeof errcode === 'number' ? errcode & 0xff : 0;
  const message = `${what}: ${(e as Error).message}`;
  if (primary === SQLITE_BUSY || primary === SQLITE_LOCKED) return new StoreError('locked', message, e);
  if (primary === SQLITE_NOTADB) return new StoreError('not_a_store', message, e);
  if (primary === SQLITE_CORRUPT) return new StoreError('corrupt', message, e);
  return new StoreError('io', message, e);
}
