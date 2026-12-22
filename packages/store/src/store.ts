// One shard, one SQLite file, one writer (ADR-0013, ADR-0014 §4 and §6).
//
// Durability: WAL with synchronous=FULL. FULL flushes the WAL on every COMMIT, so an input
// that append() has returned survives a crash of the process, of the OS and a power loss.
// With NORMAL, WAL mode is flushed only at checkpoints and a power loss can take back the last
// commits, among them inputs already confirmed to a participant and mail already handed to
// another shard. Engine transactions use the same setting for the sake of the mail.
//
// One writer: locking_mode=EXCLUSIVE. The connection takes the lock on the database file itself
// on opening and keeps it until it is closed. The operating system drops it when the process
// dies, so a crash never leaves the file locked, and there is no lock file to go stale. The
// price: other processes cannot even read the file while the store is open.

import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { deflateSync, inflateSync } from 'node:zlib';
import { decodeState, encodeState, isShardId, sha256Hex, type EventEnvelope } from '@ai-nation/core';
import { openArchive, sameRange, verifyArchive, writeArchive, type ArchiveHeader } from './archive.ts';
import { StoreError, wrapSqlite } from './errors.ts';
import {
  checkFollows,
  checkInt,
  checkName,
  invalid,
  jsonText,
  parse,
  stateText,
  toEvent,
  toEventRow,
  toInput,
  toTransaction,
  type EventRow,
  type InputRow,
  type RawTransaction,
  type StoreIds,
  type TxRow,
} from './rows.ts';
import { STORE_APPLICATION_ID, checkVersion, isEmptyDatabase, migrate, pragmaInt } from './schema.ts';
import type {
  AppendResult,
  ArchiveInfo,
  ArchiveRecord,
  EventQuery,
  InputKind,
  InputPayload,
  InputStatus,
  LoadedSnapshot,
  NewTransaction,
  SkippedSnapshot,
  SnapshotInfo,
  StoredInput,
  StoredTransaction,
  StoreHead,
} from './types.ts';

export interface OpenOptions {
  readonly world_id: string;
  readonly shard_id: string;
  /**
   * Create the file if it does not exist. Off by default, so that a mistyped path or a lost
   * file is an error and not a new, empty world.
   */
  readonly create?: boolean;
  /** How long to wait for another writer to let go, e.g. a process that is just being killed. Default 1000. */
  readonly lock_wait_ms?: number;
  /**
   * False: commits are not flushed, and a power loss can take back or damage what was stored. Only for
   * runs that can be repeated (measurements, tests), where it is many times faster. Default true.
   */
  readonly durable?: boolean;
}

/** Rows fetched at a time by the iterators. */
const PAGE = 256;

const INPUT_COLUMNS =
  'input_no, kind, received_at, game_time, binding_id, person_id, action_id, advance_no, mail_id, body_hash, result, body';
const TX_COLUMNS = 'tx_no, input_no, input_done, kind, key, game_time, seq, progress';

interface SnapshotRow {
  tx_no: number;
  seq: number;
  state_hash: string;
  data: Uint8Array;
}

type SnapshotCheck = { ok: true; text: string; row: SnapshotRow } | { ok: false; reason: string };

interface PreparedTx {
  readonly tx: TxRow;
  readonly events: readonly EventRow[];
  readonly result: string | null;
}

type Archived = Pick<StoreHead, 'tx_no' | 'seq' | 'input_no' | 'input_done'>;

export function openStore(path: string, options: OpenOptions): ShardStore {
  checkName(options.world_id, 'world_id');
  if (!isShardId(options.shard_id)) invalid(`bad shard id: ${String(options.shard_id)}`);
  const wait = options.lock_wait_ms ?? 1000;
  checkInt(wait, 0, 'lock_wait_ms');
  const file = resolve(path);
  if (options.create !== true && !existsSync(file)) throw new StoreError('not_found', `no store at ${file}`);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    db.exec(`PRAGMA busy_timeout = ${wait}; PRAGMA locking_mode = EXCLUSIVE`);
    // Look before changing anything: the file may be something else.
    const isNew = isEmptyDatabase(db);
    if (isNew && options.create !== true) throw new StoreError('not_a_store', 'the file is empty');
    if (!isNew && pragmaInt(db, 'application_id') !== STORE_APPLICATION_ID) {
      throw new StoreError('not_a_store', 'the file was not written by this package');
    }
    checkVersion(db);
    if (!isNew) checkIds(db, options);
    const mode = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode: string };
    if (mode.journal_mode !== 'wal') throw new StoreError('io', `WAL is not available (${mode.journal_mode})`);
    // A big snapshot makes the WAL grow; give the space back at the next checkpoint.
    db.exec(`PRAGMA synchronous = ${options.durable === false ? 'OFF' : 'FULL'}; PRAGMA journal_size_limit = 67108864`);
    db.exec('BEGIN IMMEDIATE');
    migrate(db);
    if (isNew) {
      db.exec(`PRAGMA application_id = ${STORE_APPLICATION_ID}`);
      const insert = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
      insert.run('world_id', options.world_id);
      insert.run('shard_id', options.shard_id);
    }
    db.exec('COMMIT');
    return new ShardStore(db, { world_id: options.world_id, shard_id: options.shard_id });
  } catch (e) {
    db?.close(); // rolls back
    throw wrapSqlite(e, `cannot open ${file}`);
  }
}

function checkIds(db: DatabaseSync, expected: StoreIds): void {
  const select = db.prepare('SELECT value FROM meta WHERE key = ?');
  for (const key of ['world_id', 'shard_id'] as const) {
    const found = (select.get(key) as { value: string } | undefined)?.value;
    if (found !== expected[key]) throw new StoreError('wrong_store', `${key} is ${found}, expected ${expected[key]}`);
  }
}

export class ShardStore {
  readonly world_id: string;
  readonly shard_id: string;
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private state: 'open' | 'failed' | 'closed' = 'open';
  /** Changed only after a successful COMMIT, so it always matches the file. */
  private current: StoreHead;
  /** End of the archived range (zeros: nothing archived). */
  private archived: Archived;

  /** Use openStore. */
  constructor(db: DatabaseSync, ids: StoreIds) {
    this.db = db;
    this.world_id = ids.world_id;
    this.shard_id = ids.shard_id;
    this.archived = this.readArchived();
    this.current = this.readHead();
  }

  close(): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.statements.clear();
    this.db.close();
  }

  head(): StoreHead {
    this.check();
    return this.current;
  }

  // ---- input queue ----

  /**
   * Adds an input to the queue. When this returns, the input is on disk and may be confirmed.
   * `received_at` is the wall clock in milliseconds; the store itself never reads a clock.
   */
  append(input: InputPayload, received_at: number): AppendResult {
    this.check();
    checkInt(received_at, 0, 'received_at');
    const input_no = this.current.last_input_no + 1;
    const row = this.toInputRow(input, input_no, received_at);
    const first = this.findSame(row);
    if (first !== undefined) {
      return { outcome: first.body_hash === row.body_hash ? 'duplicate' : 'conflict', ...this.toStatus(first) };
    }
    if (row.game_time < this.current.queue_time) {
      throw new StoreError('out_of_sequence', `advance to ${row.game_time}, but the queue is at ${this.current.queue_time}`);
    }
    if (row.kind === 'genesis' && this.lastInput('advance') !== null) {
      throw new StoreError('out_of_sequence', 'genesis must come before the first advance');
    }
    this.write(() => {
      this.sql(`INSERT INTO inputs (${INPUT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.input_no,
        row.kind,
        row.received_at,
        row.game_time,
        row.binding_id,
        row.person_id,
        row.action_id,
        row.advance_no,
        row.mail_id,
        row.body_hash,
        row.result,
        row.body,
      );
    });
    this.current = { ...this.current, last_input_no: input_no, queue_time: row.game_time };
    return { outcome: 'added', ...this.toStatus(row) };
  }

  inputStatus(input_no: number): InputStatus | null {
    const row = this.get<InputRow>(`SELECT ${INPUT_COLUMNS} FROM inputs WHERE input_no = ?`, input_no);
    return row === undefined ? null : this.toStatus(row);
  }

  /** Status of a command by its identity, for a participant who lost the reply. */
  commandStatus(binding_id: string, action_id: string): InputStatus | null {
    const row = this.findCommand(binding_id, action_id);
    return row === undefined ? null : this.toStatus(row);
  }

  /** The last input of a kind, e.g. the last advance for a scheduler that starts again. Null if there is none. */
  lastInput(kind: InputKind): (Pick<InputRow, 'input_no' | 'game_time' | 'received_at' | 'advance_no' | 'mail_id'>) | null {
    const row = this.get<Pick<InputRow, 'input_no' | 'game_time' | 'received_at' | 'advance_no' | 'mail_id'>>(
      'SELECT input_no, game_time, received_at, advance_no, mail_id FROM inputs WHERE kind = ? ORDER BY input_no DESC LIMIT 1',
      kind,
    );
    return row === undefined ? null : { ...row };
  }

  /** Inputs in order, up to the end of the queue at the time of the call. */
  inputs(from_no = 1): Generator<StoredInput, void, undefined> {
    this.check();
    checkInt(from_no, 1, 'from_no');
    return this.iterateInputs(from_no, this.current.last_input_no);
  }

  /**
   * What is left to process after a restart, in order. The first one may have been started
   * already: then head().input_no is its number and head().input_done is false.
   */
  pendingInputs(): Generator<StoredInput, void, undefined> {
    this.check();
    return this.inputs(this.doneThrough() + 1);
  }

  // ---- transactions ----

  /**
   * Stores one engine transaction: events, position and the reply to the input, all or nothing.
   * Throws `out_of_sequence` or `invalid` before writing anything. After any other error the
   * caller must drop its state and restore (ADR-0014 §4).
   */
  commit(tx: NewTransaction): void {
    this.commitAll([tx]);
  }

  /**
   * Stores several transactions without events in one go (engine.md §3). If the process dies
   * before this returns, all of them are gone and the engine repeats them with the same result.
   */
  commitEmpty(txs: readonly NewTransaction[]): void {
    for (const tx of txs) if (tx.events.length > 0) invalid(`transaction ${tx.tx_no} has events; use commit`);
    this.commitAll(txs);
  }

  /**
   * Transactions with their events, in order, up to the last one at the time of the call.
   * To restore: load the latest snapshot and apply these from its tx_no + 1.
   */
  transactions(from_tx = 1): Generator<StoredTransaction, void, undefined> {
    this.check();
    checkInt(from_tx, 1, 'from_tx');
    this.checkNotArchived(from_tx, this.archived.tx_no, 'transaction');
    return this.decodeTransactions(this.rawTransactions(from_tx, this.current.tx_no));
  }

  /**
   * The whole history from the first transaction. `archive_files` are the archives of this
   * store in order (see archives()); each must be the file the store recorded.
   */
  history(archive_files: readonly string[] = []): Generator<StoredTransaction, void, undefined> {
    this.check();
    const records = this.archives();
    if (records.length !== archive_files.length) {
      throw new StoreError('archived', `the store has ${records.length} archives, ${archive_files.length} files were given`);
    }
    return this.iterateHistory(records, archive_files, this.transactions(this.archived.tx_no + 1));
  }

  /** Events by range and type, in order. */
  events(query: EventQuery = {}): Generator<EventEnvelope, void, undefined> {
    this.check();
    const from = query.from_seq ?? 1;
    const to = query.to_seq ?? this.current.seq;
    checkInt(from, 1, 'from_seq');
    checkInt(to, 0, 'to_seq');
    this.checkNotArchived(from, this.archived.seq, 'event');
    return this.iterateEvents(from, Math.min(to, this.current.seq), query.types);
  }

  // ---- snapshots ----

  /**
   * Stores the state as it was after transaction `tx_no` (normally the last one). `seq` is
   * checked against that transaction. An existing snapshot of the same transaction is replaced.
   */
  saveSnapshot(tx_no: number, seq: number, state: unknown): SnapshotInfo {
    this.check();
    checkInt(tx_no, 1, 'tx_no');
    const expected = this.seqAfter(tx_no);
    if (expected !== seq) {
      throw new StoreError('out_of_sequence', `transaction ${tx_no} ends at event ${expected ?? '(not in this file)'}, not ${seq}`);
    }
    const text = stateText(state, 'state');
    const state_hash = sha256Hex(text); // the same as stateHash(state), without encoding twice
    // Level 1: the text is repetitive, and higher levels cost far more time than they save space.
    const data = deflateSync(text, { level: 1 });
    this.write(() => {
      this.sql('INSERT OR REPLACE INTO snapshots (tx_no, seq, state_hash, data) VALUES (?, ?, ?, ?)').run(tx_no, seq, state_hash, data);
    });
    return { tx_no, seq, state_hash, bytes: data.length };
  }

  /** Reads a snapshot back and checks its hash. Null when it is good, otherwise what is wrong. */
  verifySnapshot(tx_no: number): string | null {
    this.check();
    const r = this.readSnapshot(tx_no);
    return r.ok ? null : r.reason;
  }

  /** Newest first. */
  snapshots(): SnapshotInfo[] {
    return this.all<SnapshotInfo>('SELECT tx_no, seq, state_hash, length(data) AS bytes FROM snapshots ORDER BY tx_no DESC').map((r) => ({ ...r }));
  }

  /**
   * The newest snapshot that is intact, and the newer ones that had to be passed over. Null when
   * there is none: then restore from transactions(1). `S` is taken on trust.
   */
  latestSnapshot<S = unknown>(): { snapshot: LoadedSnapshot<S> | null; skipped: SkippedSnapshot[] } {
    this.check();
    const skipped: SkippedSnapshot[] = [];
    for (const { tx_no } of this.snapshots()) {
      const r = this.readSnapshot(tx_no);
      if (!r.ok) {
        skipped.push({ tx_no, reason: r.reason });
        continue;
      }
      const { seq, state_hash } = r.row;
      return { snapshot: { tx_no, seq, state_hash, state: decodeState(r.text) as S }, skipped };
    }
    return { snapshot: null, skipped };
  }

  /**
   * Deletes all but the newest `keep` snapshots and returns how many went. Refuses when none of
   * those to keep is intact, because an older one may then be the only good one.
   */
  pruneSnapshots(keep: number): number {
    this.check();
    checkInt(keep, 1, 'keep');
    const all = this.snapshots();
    const kept = all.slice(0, keep);
    if (all.length === kept.length) return 0;
    if (!kept.some((s) => this.readSnapshot(s.tx_no).ok)) {
      throw new StoreError('corrupt', `none of the newest ${keep} snapshots is intact; nothing was deleted`);
    }
    const oldest = (kept.at(-1) as SnapshotInfo).tx_no;
    this.write(() => {
      this.sql('DELETE FROM snapshots WHERE tx_no < ?').run(oldest);
    });
    return all.length - kept.length;
  }

  // ---- archiving ----

  /**
   * Moves everything up to and including transaction `to_tx` into a new file: transactions,
   * events, and the bodies of the inputs finished by then. Numbers, hashes and results of the
   * inputs stay, so duplicates are still recognized.
   *
   * Only a range covered by an intact snapshot can go. The file is written, flushed, read back
   * and compared by hash before anything is deleted; the deletion is one transaction. After a
   * crash in between, the same call can simply be repeated. The shard file does not shrink, the
   * space is used again.
   */
  archive(to_tx: number, file: string): ArchiveInfo {
    this.check();
    checkInt(to_tx, 1, 'to_tx');
    const from = this.archived;
    if (to_tx <= from.tx_no) throw new StoreError('archive_refused', `archived already up to transaction ${from.tx_no}`);
    const good = this.snapshots().find((s) => this.readSnapshot(s.tx_no).ok);
    if (good === undefined || good.tx_no < to_tx) {
      throw new StoreError('archive_refused', `no intact snapshot at or after transaction ${to_tx}`);
    }
    const last = this.get<TxRow>(`SELECT ${TX_COLUMNS} FROM transactions WHERE tx_no = ?`, to_tx);
    if (last === undefined) throw new StoreError('corrupt', `transaction ${to_tx} is missing`);
    const header: ArchiveHeader = {
      world_id: this.world_id,
      shard_id: this.shard_id,
      from_tx: from.tx_no + 1,
      to_tx,
      from_seq: from.seq + 1,
      to_seq: last.seq,
      from_input: doneThrough(from) + 1,
      to_input: last.input_done === 1 ? last.input_no : last.input_no - 1,
    };
    const sha256 = writeArchive(
      file,
      header,
      this.rawInputs(header.from_input, header.to_input),
      this.rawTransactions(header.from_tx, to_tx),
    );
    const info = verifyArchive(file);
    if (info.sha256 !== sha256 || !sameRange(info, header)) {
      throw new StoreError('archive_refused', 'the archive read back differs from what was written; nothing was deleted');
    }
    this.write(() => {
      this.sql('DELETE FROM events WHERE seq <= ?').run(header.to_seq);
      this.sql('DELETE FROM transactions WHERE tx_no <= ?').run(to_tx);
      this.sql('UPDATE inputs SET body = NULL WHERE input_no BETWEEN ? AND ?').run(header.from_input, header.to_input);
      this.sql(
        `INSERT INTO archives (to_tx, from_tx, from_seq, to_seq, from_input, to_input, input_no, input_done, file_name, sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        to_tx,
        header.from_tx,
        header.from_seq,
        header.to_seq,
        header.from_input,
        header.to_input,
        last.input_no,
        last.input_done,
        basename(file),
        sha256,
      );
    });
    this.archived = toPosition(last);
    return info;
  }

  /** Oldest first. */
  archives(): ArchiveRecord[] {
    return this.all<ArchiveRecord>(
      'SELECT from_tx, to_tx, from_seq, to_seq, from_input, to_input, file_name, sha256 FROM archives ORDER BY to_tx',
    ).map((r) => ({ ...r }));
  }

  // ---- internals: position ----

  private readArchived(): Archived {
    const row = this.get<Pick<TxRow, 'tx_no' | 'seq' | 'input_no' | 'input_done'>>(
      'SELECT to_tx AS tx_no, to_seq AS seq, input_no, input_done FROM archives ORDER BY to_tx DESC LIMIT 1',
    );
    return row === undefined ? { tx_no: 0, seq: 0, input_no: 0, input_done: true } : toPosition(row);
  }

  private readHead(): StoreHead {
    const tx = this.get<TxRow>(`SELECT ${TX_COLUMNS} FROM transactions ORDER BY tx_no DESC LIMIT 1`);
    const position = tx === undefined ? this.archived : toPosition(tx);
    const last = this.get<Pick<InputRow, 'input_no' | 'game_time'>>('SELECT input_no, game_time FROM inputs ORDER BY input_no DESC LIMIT 1');
    const head: StoreHead = { ...position, last_input_no: last?.input_no ?? 0, queue_time: last?.game_time ?? 0 };
    const events = this.get<{ seq: number | null }>('SELECT max(seq) AS seq FROM events');
    if ((events?.seq ?? this.archived.seq) !== head.seq || head.input_no > head.last_input_no) {
      throw new StoreError('corrupt', 'the last transaction, events and inputs do not fit together');
    }
    return head;
  }

  private doneThrough(): number {
    return doneThrough(this.current);
  }

  /** Last event number after a transaction, or undefined if it is not in this file. */
  private seqAfter(tx_no: number): number | undefined {
    if (tx_no === this.archived.tx_no) return this.archived.seq;
    return this.get<{ seq: number }>('SELECT seq FROM transactions WHERE tx_no = ?', tx_no)?.seq;
  }

  private checkNotArchived(from: number, archived: number, what: string): void {
    if (from <= archived) throw new StoreError('archived', `${what}s up to ${archived} were moved to an archive`);
  }

  // ---- internals: inputs ----

  private toInputRow(input: InputPayload, input_no: number, received_at: number): InputRow {
    const row: InputRow = {
      input_no,
      kind: input.kind,
      received_at,
      game_time: this.current.queue_time,
      binding_id: null,
      person_id: null,
      action_id: null,
      advance_no: null,
      mail_id: null,
      body_hash: '',
      result: null,
      body: null,
    };
    let body: unknown;
    switch (input.kind) {
      case 'command':
        checkName(input.binding_id, 'binding_id');
        checkName(input.person_id, 'person_id');
        checkName(input.envelope.action_id, 'action_id');
        row.binding_id = input.binding_id;
        row.person_id = input.person_id;
        row.action_id = input.envelope.action_id;
        body = input.envelope;
        break;
      case 'advance':
        checkInt(input.advance_no, 0, 'advance_no');
        checkInt(input.body.to, 0, 'advance to');
        row.advance_no = input.advance_no;
        row.game_time = input.body.to;
        body = input.body;
        break;
      case 'mail':
        checkName(input.mail_id, 'mail_id');
        row.mail_id = input.mail_id;
        body = input.body;
        break;
      case 'genesis':
      case 'paused':
      case 'resumed':
        body = input.body;
        break;
      default:
        invalid(`unknown input kind: ${String((input as { kind: unknown }).kind)}`);
    }
    row.body = jsonText(body, `${input.kind} input`);
    row.body_hash = sha256Hex(row.body); // for a command this is commandHash(envelope)
    return row;
  }

  /** The earlier input with the same identity. Pauses have none: each one counts. */
  private findSame(row: InputRow): InputRow | undefined {
    switch (row.kind) {
      case 'command':
        return this.findCommand(row.binding_id as string, row.action_id as string);
      case 'advance':
        return this.get(`SELECT ${INPUT_COLUMNS} FROM inputs WHERE kind = 'advance' AND advance_no = ?`, row.advance_no);
      case 'mail':
        return this.get(`SELECT ${INPUT_COLUMNS} FROM inputs WHERE kind = 'mail' AND mail_id = ?`, row.mail_id);
      case 'genesis':
        return this.get(`SELECT ${INPUT_COLUMNS} FROM inputs WHERE kind = 'genesis'`);
      default:
        return undefined;
    }
  }

  private findCommand(binding_id: string, action_id: string): InputRow | undefined {
    return this.get(`SELECT ${INPUT_COLUMNS} FROM inputs WHERE kind = 'command' AND binding_id = ? AND action_id = ?`, binding_id, action_id);
  }

  private toStatus(row: InputRow): InputStatus {
    const { input_no, game_time, result } = row;
    const status = input_no <= this.doneThrough() ? 'done' : input_no === this.current.input_no ? 'processing' : 'waiting';
    return { input_no, game_time, status, result: result === null ? null : parse(result, `result of input ${input_no}`) };
  }

  private *rawInputs(from: number, to: number): Generator<InputRow, void, undefined> {
    for (let next = from; next <= to; ) {
      const rows = this.all<InputRow>(
        `SELECT ${INPUT_COLUMNS} FROM inputs WHERE input_no BETWEEN ? AND ? ORDER BY input_no LIMIT ${PAGE}`,
        next,
        to,
      );
      if (rows.length === 0) throw new StoreError('corrupt', `input ${next} is missing`);
      for (const row of rows) {
        if (row.input_no !== next) throw new StoreError('corrupt', `input ${next} is missing`);
        yield row;
        next++;
      }
    }
  }

  private *iterateInputs(from: number, to: number): Generator<StoredInput, void, undefined> {
    for (const row of this.rawInputs(from, to)) yield toInput(row);
  }

  // ---- internals: transactions ----

  private commitAll(txs: readonly NewTransaction[]): void {
    this.check();
    if (txs.length === 0) return;
    // Everything is checked and encoded before the SQLite transaction starts.
    let head = this.current;
    const prepared: PreparedTx[] = [];
    for (const tx of txs) {
      const p = this.prepareTx(tx, head);
      prepared.push(p);
      head = { ...head, ...toPosition(p.tx) };
    }
    this.write(() => {
      const insertTx = this.sql(`INSERT INTO transactions (${TX_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      const insertEvent = this.sql('INSERT INTO events (seq, type, body) VALUES (?, ?, ?)');
      for (const { tx, events, result } of prepared) {
        insertTx.run(tx.tx_no, tx.input_no, tx.input_done, tx.kind, tx.key, tx.game_time, tx.seq, tx.progress);
        for (const e of events) insertEvent.run(e.seq, e.type, e.body);
        if (result !== null) this.sql('UPDATE inputs SET result = ? WHERE input_no = ?').run(result, tx.input_no);
      }
    });
    this.current = head;
  }

  private prepareTx(t: NewTransaction, head: StoreHead): PreparedTx {
    const wrong = (what: string, got: unknown, expected: number): never => {
      throw new StoreError('out_of_sequence', `${what} ${String(got)}, expected ${expected}`);
    };
    if (t.tx_no !== head.tx_no + 1) wrong('tx_no', t.tx_no, head.tx_no + 1);
    const input_no = doneThrough(head) + 1; // the unfinished one, or the next
    if (t.input_no !== input_no) wrong('input_no', t.input_no, input_no);
    if (input_no > head.last_input_no) throw new StoreError('out_of_sequence', `input ${input_no} is not in the queue`);
    if (typeof t.input_done !== 'boolean') invalid('input_done must be a boolean');
    checkName(t.kind, 'transaction kind');
    checkInt(t.game_time, 0, 'game_time');
    const hasResult = t.result !== undefined && t.result !== null;
    if (hasResult && !t.input_done) invalid('a result needs input_done');
    let seq = head.seq;
    const events = t.events.map((e) => {
      if (e.seq !== seq + 1) wrong('seq', e.seq, seq + 1);
      if (e.world_id !== this.world_id || e.shard_id !== this.shard_id) invalid(`event ${e.seq} is from ${e.world_id}/${e.shard_id}`);
      checkName(e.type, 'event type');
      seq = e.seq;
      return toEventRow(e);
    });
    return {
      tx: {
        tx_no: t.tx_no,
        input_no,
        input_done: t.input_done ? 1 : 0,
        kind: t.kind,
        key: stateText(t.key, 'key'),
        game_time: t.game_time,
        seq,
        progress: stateText(t.progress, 'progress'),
      },
      events,
      result: hasResult ? jsonText(t.result, 'result') : null,
    };
  }

  private *rawTransactions(from: number, to: number): Generator<RawTransaction, void, undefined> {
    if (from > to) return;
    let tx_no = from - 1;
    let seq = tx_no === 0 ? 0 : this.seqAfter(tx_no);
    if (seq === undefined) throw new StoreError('corrupt', `transaction ${tx_no} is missing`);
    while (tx_no < to) {
      const rows = this.all<TxRow>(
        `SELECT ${TX_COLUMNS} FROM transactions WHERE tx_no > ? AND tx_no <= ? ORDER BY tx_no LIMIT ${PAGE}`,
        tx_no,
        to,
      );
      if (rows.length === 0) throw new StoreError('corrupt', `transaction ${tx_no + 1} is missing`);
      for (const tx of rows) {
        const events = tx.seq === seq ? [] : this.all<EventRow>('SELECT seq, type, body FROM events WHERE seq > ? AND seq <= ? ORDER BY seq', seq, tx.seq);
        const raw = { tx, events };
        checkFollows(raw, tx_no, seq);
        ({ tx_no, seq } = tx);
        yield raw;
      }
    }
  }

  private *decodeTransactions(raws: Iterable<RawTransaction>): Generator<StoredTransaction, void, undefined> {
    for (const raw of raws) yield toTransaction(this, raw);
  }

  private *iterateHistory(
    records: readonly ArchiveRecord[],
    files: readonly string[],
    rest: Generator<StoredTransaction, void, undefined>,
  ): Generator<StoredTransaction, void, undefined> {
    for (const [i, record] of records.entries()) {
      const archive = openArchive(files[i] as string);
      try {
        // The hash covers world, shard and range, and the records follow each other without a gap.
        if (archive.info.sha256 !== record.sha256) {
          throw new StoreError('archived', `${files[i]} is not the archive of transactions ${record.from_tx} to ${record.to_tx}`);
        }
        yield* archive.transactions();
      } finally {
        archive.close();
      }
    }
    yield* rest;
  }

  private *iterateEvents(from: number, to: number, types: readonly string[] | undefined): Generator<EventEnvelope, void, undefined> {
    const filter = types === undefined ? '' : 'AND type IN (SELECT value FROM json_each(?))';
    const args = types === undefined ? [] : [JSON.stringify(types)];
    for (let next = from; next <= to; ) {
      const rows = this.all<EventRow>(
        `SELECT seq, type, body FROM events WHERE seq BETWEEN ? AND ? ${filter} ORDER BY seq LIMIT ${PAGE}`,
        next,
        to,
        ...args,
      );
      for (const row of rows) {
        if (types === undefined && row.seq !== next) throw new StoreError('corrupt', `event ${next} is missing`);
        yield toEvent(this, row);
        next = row.seq + 1;
      }
      if (rows.length < PAGE) {
        if (types === undefined && next <= to) throw new StoreError('corrupt', `event ${next} is missing`);
        return;
      }
    }
  }

  // ---- internals: snapshots ----

  private readSnapshot(tx_no: number): SnapshotCheck {
    const row = this.get<SnapshotRow>('SELECT tx_no, seq, state_hash, data FROM snapshots WHERE tx_no = ?', tx_no);
    if (row === undefined) return { ok: false, reason: 'no such snapshot' };
    // The transactions after it must still be here, otherwise nothing can be replayed onto it.
    if (tx_no < this.archived.tx_no) return { ok: false, reason: `transactions up to ${this.archived.tx_no} are archived` };
    if (this.seqAfter(tx_no) !== row.seq) return { ok: false, reason: 'seq does not match the transaction' };
    let text: string;
    try {
      text = inflateSync(row.data).toString('utf8');
    } catch (e) {
      return { ok: false, reason: `cannot decompress: ${(e as Error).message}` };
    }
    if (sha256Hex(text) !== row.state_hash) return { ok: false, reason: 'state hash does not match' };
    return { ok: true, text, row };
  }

  // ---- internals: SQLite ----

  private check(): void {
    if (this.state === 'closed') throw new StoreError('closed', 'the store is closed');
    if (this.state === 'failed') throw new StoreError('failed', 'an earlier write failed half-way; reopen the store and restore');
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (statement === undefined) {
      statement = this.db.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  private get<T>(text: string, ...args: SQLInputValue[]): T | undefined {
    this.check();
    try {
      return this.sql(text).get(...args) as T | undefined;
    } catch (e) {
      throw wrapSqlite(e, 'read failed');
    }
  }

  // Always whole pages, never StatementSync.iterate(): the iterators can then overlap each
  // other and commits, and no open read holds back a checkpoint.
  private all<T>(text: string, ...args: SQLInputValue[]): T[] {
    this.check();
    try {
      return this.sql(text).all(...args) as T[];
    } catch (e) {
      throw wrapSqlite(e, 'read failed');
    }
  }

  private write(body: () => void): void {
    try {
      this.db.exec('BEGIN IMMEDIATE');
      body();
    } catch (e) {
      this.rollback();
      throw wrapSqlite(e, 'write failed, nothing was stored');
    }
    try {
      this.db.exec('COMMIT');
    } catch (e) {
      // The commit record may or may not have reached the disk. Only reopening tells.
      this.state = 'failed';
      throw new StoreError('failed', `commit failed: ${(e as Error).message}`, e);
    }
  }

  private rollback(): void {
    // After some errors, e.g. a full disk, SQLite has rolled back by itself.
    if (!this.db.isTransaction) return;
    try {
      this.db.exec('ROLLBACK');
    } catch {
      this.state = 'failed';
    }
  }
}

function toPosition(tx: Pick<TxRow, 'tx_no' | 'seq' | 'input_no' | 'input_done'>): Archived {
  return { tx_no: tx.tx_no, seq: tx.seq, input_no: tx.input_no, input_done: tx.input_done === 1 };
}

/** Number of the last finished input. */
function doneThrough(p: Pick<StoreHead, 'input_no' | 'input_done'>): number {
  return p.input_done ? p.input_no : p.input_no - 1;
}
