import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CommandEnvelope, EventEnvelope } from '@ai-nation/core';
import { openStore, StoreError, type NewTransaction, type ShardStore, type StoredTransaction } from '../src/index.ts';

export const IDS = { world_id: 'wld_test', shard_id: 'shd_1' } as const;
export const NOW = 1_800_000_000_000;

const dirs: string[] = [];
const stores: ShardStore[] = [];

/** A new directory with Japanese and a space in its name, so every test covers such paths. */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ai-nation 区画の保存-'));
  dirs.push(dir);
  return dir;
}

export function open(file: string, create = false): ShardStore {
  const store = openStore(file, { ...IDS, create, lock_wait_ms: 200 });
  stores.push(store);
  return store;
}

/** Call from afterEach. Fails if anything is left behind. */
export function cleanUp(): void {
  for (const s of stores.splice(0)) s.close();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    if (existsSync(dir)) throw new Error(`could not delete ${dir}`);
  }
}

/** Runs SQL behind the store's back. The store must be closed. */
export function tamper(file: string, sql: string): void {
  const db = new DatabaseSync(file);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

export function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof StoreError) return e.code;
    throw e;
  }
  return 'no error';
}

export function command(action_id: string, payload: Record<string, unknown> = { n: 1 }): CommandEnvelope {
  return { schema_version: '1', action_id, type: 'toy.add', payload };
}

export function added(seq: number, n: number, type = 'toy.added@1'): EventEnvelope {
  return {
    seq,
    ...IDS,
    game_time: 0,
    type,
    rules_version: 'r1',
    cause: { kind: 'system' },
    actor: null,
    visibility: { scope: 'public' },
    data: { n },
  } as unknown as EventEnvelope;
}

/** The transaction that follows the head: finishes the next input with one event per number. */
export function next(store: ShardStore, numbers: readonly number[], more: Partial<NewTransaction> = {}): NewTransaction {
  const h = store.head();
  const tx_no = h.tx_no + 1;
  return {
    tx_no,
    input_no: h.input_done ? h.input_no + 1 : h.input_no,
    input_done: true,
    kind: 'command',
    key: null,
    game_time: h.queue_time,
    events: numbers.map((n, i) => added(h.seq + 1 + i, n)),
    progress: { after: tx_no },
    ...more,
  };
}

/** The toy engine: the state is a sum and a count, changed only by events. */
export interface Toy {
  sum: bigint;
  events: number;
}

export function apply(state: Toy, txs: Iterable<StoredTransaction>): Toy {
  let { sum, events } = state;
  for (const tx of txs) {
    for (const e of tx.events) {
      sum += BigInt((e.data as { n: number }).n);
      events++;
    }
  }
  return { sum, events };
}

/** Adds `count` commands, each processed by one transaction with two events. */
export function fill(store: ShardStore, count: number): void {
  for (let i = 0; i < count; i++) {
    const no = store.head().last_input_no + 1;
    store.append({ kind: 'command', binding_id: 'bnd_1', person_id: 'per_1', envelope: command(`act_${no}`, { n: no }) }, NOW + no);
    store.commit(next(store, [no, no * 10], { result: { status: 'applied', no } }));
  }
}
