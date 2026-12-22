// Archive files: an old range of inputs, transactions and events, moved out of a shard file
// (docs/research/2026-12-21-capacity-estimate.md). An archive is a small SQLite file of
// compressed chunks. Every chunk carries the hash of its text, and one hash over the header
// and all chunk hashes identifies the whole archive.

import { closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync, inflateSync } from 'node:zlib';
import { canonicalJson, sha256Hex } from '@ai-nation/core';
import { StoreError, wrapSqlite } from './errors.ts';
import { checkFollows, parse, toInput, toTransaction, type InputRow, type RawTransaction } from './rows.ts';
import { ARCHIVE_APPLICATION_ID, pragmaInt } from './schema.ts';
import type { ArchiveInfo, ArchiveRange, StoredInput, StoredTransaction } from './types.ts';

const FORMAT = 1;
/** Text per chunk, roughly: enough to compress well, small enough to hold in memory. */
const CHUNK_CHARS = 1_000_000;

export type ArchiveHeader = Omit<ArchiveInfo, 'sha256'>;
type ChunkKind = 'inputs' | 'transactions';
interface ChunkRef {
  no: number;
  kind: ChunkKind;
  sha256: string;
}

/**
 * Writes the archive at `file` and returns its hash, computed from the rows given, not from the
 * file: the caller compares it with verifyArchive(file). The file appears under its final name
 * only when complete and flushed. An identical archive already there (left by a run that was
 * cut off before the deletion) is accepted; a different file is refused.
 */
export function writeArchive(
  file: string,
  header: ArchiveHeader,
  inputs: Iterable<InputRow>,
  transactions: Iterable<RawTransaction>,
): string {
  const path = resolve(file);
  const tmp = `${path}.tmp`;
  rmSync(tmp, { force: true });
  let sha256: string;
  try {
    const db = new DatabaseSync(tmp);
    try {
      // The default rollback journal with synchronous=FULL: flushed when COMMIT returns.
      db.exec(`PRAGMA synchronous = FULL; PRAGMA application_id = ${ARCHIVE_APPLICATION_ID};
        BEGIN;
        CREATE TABLE header (json TEXT NOT NULL, sha256 TEXT NOT NULL) STRICT;
        CREATE TABLE chunks (no INTEGER PRIMARY KEY, kind TEXT NOT NULL, sha256 TEXT NOT NULL, data BLOB NOT NULL) STRICT;`);
      const insert = db.prepare('INSERT INTO chunks (no, kind, sha256, data) VALUES (?, ?, ?, ?)');
      const refs: ChunkRef[] = [];
      const add = (kind: ChunkKind, text: string): void => {
        const ref = { no: refs.length + 1, kind, sha256: sha256Hex(text) };
        insert.run(ref.no, kind, ref.sha256, deflateSync(text));
        refs.push(ref);
      };
      for (const text of chunkTexts(inputs)) add('inputs', text);
      for (const text of chunkTexts(transactions)) add('transactions', text);
      const json = canonicalJson({ format: FORMAT, ...header });
      sha256 = contentHash(json, refs);
      db.prepare('INSERT INTO header (json, sha256) VALUES (?, ?)').run(json, sha256);
      db.exec('COMMIT');
    } finally {
      db.close();
    }
    if (existsSync(path)) {
      if (verifyArchive(path).sha256 !== sha256) throw new StoreError('archive_refused', `another archive exists: ${path}`);
      rmSync(tmp);
    } else {
      renameSync(tmp, path);
    }
    flushName(path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw wrapSqlite(e, `cannot write archive ${path}`);
  }
  return sha256;
}

/** Reads the whole file and checks every hash and the numbering. Throws if anything is off. */
export function verifyArchive(file: string): ArchiveInfo {
  const archive = openArchive(file);
  try {
    let input_no = archive.info.from_input - 1;
    for (const input of archive.inputs()) {
      if (input.input_no !== ++input_no) throw new StoreError('corrupt', `archive lacks input ${input_no}`);
    }
    if (input_no !== archive.info.to_input) throw new StoreError('corrupt', 'archive ends before its last input');
    for (const _ of archive.transactions());
    return archive.info;
  } finally {
    archive.close();
  }
}

export interface Archive {
  readonly info: ArchiveInfo;
  /** In order. A damaged chunk throws `corrupt` when it is reached. */
  transactions(): Generator<StoredTransaction, void, undefined>;
  inputs(): Generator<StoredInput, void, undefined>;
  close(): void;
}

export function openArchive(file: string): Archive {
  const path = resolve(file);
  if (!existsSync(path)) throw new StoreError('not_found', `no archive at ${path}`);
  let db: DatabaseSync | undefined;
  try {
    const opened = (db = new DatabaseSync(path, { readOnly: true }));
    if (pragmaInt(opened, 'application_id') !== ARCHIVE_APPLICATION_ID) throw new StoreError('not_a_store', `not an archive: ${path}`);
    const refs = opened.prepare('SELECT no, kind, sha256 FROM chunks ORDER BY no').all() as unknown as ChunkRef[];
    const head = opened.prepare('SELECT json, sha256 FROM header').get() as { json: string; sha256: string } | undefined;
    if (head === undefined || contentHash(head.json, refs) !== head.sha256) {
      throw new StoreError('corrupt', `archive does not match its hash: ${path}`);
    }
    const { format, ...header } = parse(head.json, 'archive header') as ArchiveHeader & { format: number };
    if (format !== FORMAT) throw new StoreError('version_too_new', `archive format ${format}`);
    const info: ArchiveInfo = { ...header, sha256: head.sha256 };

    const select = opened.prepare('SELECT data FROM chunks WHERE no = ?');
    const read = function* (kind: ChunkKind): Generator<unknown, void, undefined> {
      for (const ref of refs) {
        if (ref.kind !== kind) continue;
        let text: string;
        try {
          text = inflateSync((select.get(ref.no) as { data: Uint8Array }).data).toString('utf8');
        } catch (e) {
          throw new StoreError('corrupt', `archive chunk ${ref.no} is not readable`, e);
        }
        if (sha256Hex(text) !== ref.sha256) throw new StoreError('corrupt', `archive chunk ${ref.no} does not match its hash`);
        yield* parse(text, `archive chunk ${ref.no}`) as unknown[];
      }
    };
    return {
      info,
      *transactions() {
        let tx_no = info.from_tx - 1;
        let seq = info.from_seq - 1;
        for (const raw of read('transactions') as Iterable<RawTransaction>) {
          checkFollows(raw, tx_no, seq);
          ({ tx_no, seq } = raw.tx);
          yield toTransaction(info, raw);
        }
        if (tx_no !== info.to_tx || seq !== info.to_seq) throw new StoreError('corrupt', 'archive ends before its last transaction');
      },
      *inputs() {
        for (const row of read('inputs') as Iterable<InputRow>) yield toInput(row);
      },
      close: () => opened.close(),
    };
  } catch (e) {
    db?.close();
    throw wrapSqlite(e, `cannot open archive ${path}`);
  }
}

export function sameRange(a: ArchiveRange, b: ArchiveRange): boolean {
  const keys = ['from_tx', 'to_tx', 'from_seq', 'to_seq', 'from_input', 'to_input'] as const;
  return keys.every((k) => a[k] === b[k]);
}

function contentHash(headerJson: string, refs: readonly ChunkRef[]): string {
  return sha256Hex(canonicalJson({ header: headerJson, chunks: refs.map((r) => [r.no, r.kind, r.sha256]) }));
}

/** Packs rows into JSON arrays of about CHUNK_CHARS. */
function* chunkTexts(rows: Iterable<unknown>): Generator<string, void, undefined> {
  let parts: string[] = [];
  let size = 0;
  for (const row of rows) {
    const text = JSON.stringify(row);
    parts.push(text);
    size += text.length;
    if (size >= CHUNK_CHARS) {
      yield `[${parts.join(',')}]`;
      parts = [];
      size = 0;
    }
  }
  if (parts.length > 0) yield `[${parts.join(',')}]`;
}

/** Makes the name of a new file survive a power loss, before the originals are deleted. */
function flushName(path: string): void {
  sync(path, 'r+'); // on Windows this also flushes the NTFS log with the rename in it
  if (process.platform !== 'win32') sync(dirname(path), 'r'); // directories cannot be opened there
}

function sync(path: string, flags: string): void {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
