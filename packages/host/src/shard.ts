// One shard: its file, its engine, and what to do when one of them fails (ADR-0014 §4).
import type { EventEnvelope } from '@ai-nation/core';
import {
  letterOf,
  processNext,
  restoreRuntime,
  visibleTo,
  type EngineTransaction,
  type Runtime,
  type RuntimeOptions,
  type ShardState,
} from '@ai-nation/engine';
import { openStore, StoreError, type AppendResult, type InputPayload, type InputStatus, type ShardStore } from '@ai-nation/store';
import { HostError, messageOf, type Log } from './errors.ts';

const DAY = 1440;
const SNAPSHOTS_KEPT = 3;
/** Events looked at for one page of the feed. */
const FEED_SCAN = 2000;

export interface ShardOptions {
  readonly file: string;
  readonly world_id: string;
  readonly shard_id: string;
  readonly engine: RuntimeOptions;
  readonly log?: Log;
  /** See OpenOptions of the store. Default true. */
  readonly durable?: boolean;
}

export interface Outgoing {
  readonly no: number;
  readonly mail_id: string;
  readonly body: unknown;
}

export interface FeedPage {
  readonly events: readonly EventEnvelope[];
  /** Ask from here (exclusive) next time. Can be higher than the last event given: the rest is not for the viewer. */
  readonly after: number;
}

const senderAndNo = (mail_id: string): readonly [string, number] => {
  const [from, , no] = mail_id.split(':');
  return [String(from), Number(no)];
};

export class ShardHost {
  readonly shard_id: string;
  private readonly options: ShardOptions;
  private store: ShardStore;
  private rt!: Runtime;
  private error: HostError | null = null;
  /** `tx_no` in the file at the last failure. A second one at the same place is not bad luck. */
  private failedAt: number | null = null;
  private snapshotDay = -1;
  /** Letters for each other shard that its queue may not have yet, in order. */
  private readonly outbox = new Map<string, Outgoing[]>();
  /** Last event whose letter is in the outbox. */
  private outboxSeq = 0;
  /** Number of the last letter of each sender in the queue. */
  private readonly mailQueued = new Map<string, number>();
  private pausedInQueue = false;

  /** `create`: make the file if there is none. Throws when the file cannot be restored. */
  constructor(options: ShardOptions, create = false) {
    this.options = options;
    this.shard_id = options.shard_id;
    this.store = this.openStore(create);
    try {
      this.restore();
    } catch (e) {
      this.store.close();
      throw e;
    }
  }

  // ---- what others may see ----

  /** Why the shard has stopped; null while it runs. */
  get stopped(): HostError | null {
    return this.error;
  }
  /** The minute up to which the queue goes. */
  get queueTime(): number {
    return this.store.head().queue_time;
  }
  /** The minute the engine has reached. */
  get now(): number {
    return this.rt.state.progress.now;
  }
  get idle(): boolean {
    const h = this.store.head();
    return h.input_done && h.input_no === h.last_input_no;
  }
  /** True when the last pause or resume in the queue is a pause. */
  get paused(): boolean {
    return this.pausedInQueue;
  }
  get founded(): boolean {
    return this.store.head().last_input_no > 0;
  }
  get lastAdvanceNo(): number {
    return this.store.lastInput('advance')?.advance_no ?? 0;
  }
  /** Wall clock of the last advance in the queue; null = none yet. */
  get lastAdvanceAt(): number | null {
    return this.store.lastInput('advance')?.received_at ?? null;
  }
  /** Only to look at, e.g. for measurements. It changes with every step of work(). */
  get state(): ShardState {
    return this.rt.state;
  }

  commandStatus(binding_id: string, action_id: string): InputStatus | null {
    return this.store.commandStatus(binding_id, action_id);
  }

  /**
   * Events after `after` that the viewer may read (engine.md §6); `null` is the public. The gaps in
   * `seq` stay. Who belongs to an organization or an office is decided by the state of now.
   */
  feed(viewer: string | null, after: number, limit = 200): FeedPage {
    if (viewer !== null) this.checkRunning();
    const { state } = this.rt;
    const to = Math.min(this.store.head().seq, after + FEED_SCAN);
    const events: EventEnvelope[] = [];
    if (to <= after) return { events, after };
    for (const e of this.store.events({ from_seq: after + 1, to_seq: to })) {
      if (viewer === null ? e.visibility !== 'public' : !visibleTo(state, viewer, e.visibility)) continue;
      events.push(e);
      if (events.length >= limit) return { events, after: e.seq };
    }
    return { events, after: to };
  }

  /**
   * Every event after `after`, whoever may read it: for the operator and for measurements, never for
   * a player. `limit` events at most.
   */
  history(after: number, limit = Number.POSITIVE_INFINITY): EventEnvelope[] {
    const { seq } = this.store.head();
    return [...this.store.events({ from_seq: after + 1, to_seq: Math.min(seq, after + limit) })];
  }

  // ---- the queue ----

  /** Puts an input on disk. A resend is harmless. Throws when nothing was stored. */
  append(input: InputPayload, received_at: number): AppendResult {
    this.checkRunning();
    let done: AppendResult;
    try {
      done = this.store.append(input, received_at);
    } catch (e) {
      // Whether it is in the file is not known, and this store refuses everything from now on.
      if (e instanceof StoreError && e.code === 'failed') this.recover(e);
      throw e;
    }
    if (done.outcome === 'added') this.noteQueued(input);
    return done;
  }

  /** Number of the last letter from `from` in the queue; 0 = none yet. */
  lastMail(from: string): number {
    return this.mailQueued.get(from) ?? 0;
  }

  /** Letters on their way to other shards. The carrier takes them out once the other queue has them. */
  get letters(): ReadonlyMap<string, Outgoing[]> {
    return this.outbox;
  }

  // ---- work ----

  /** Does up to `limit` transactions. True when there is more to do. Never throws: see `stopped`. */
  work(limit = Number.POSITIVE_INFINITY): boolean {
    if (this.error) return false;
    let left = limit;
    /** Transactions without events, written together (engine.md §3). */
    let empty: EngineTransaction[] = [];
    const flush = (): void => {
      if (empty.length) this.store.commitEmpty(empty);
      empty = [];
    };
    try {
      for (const input of this.store.pendingInputs()) {
        for (let more = true; more; ) {
          if (left-- <= 0) {
            flush();
            return true;
          }
          const step = processNext(this.rt, input);
          more = step.more;
          if (more && step.tx.events.length === 0) {
            empty.push(step.tx);
            continue;
          }
          flush();
          this.store.commit(step.tx);
          this.noteCommitted(step.tx.events);
        }
        if (Math.floor(this.now / DAY) > this.snapshotDay) this.snapshot();
      }
      return false;
    } catch (e) {
      this.recover(e);
      return this.error === null;
    }
  }

  /** Stores the state, and its hash for the operator. Null when that failed: the log is still complete. */
  snapshot(): string | null {
    this.checkRunning();
    const { tx_no, seq, now } = this.rt.state.progress;
    if (tx_no === 0) return null;
    // Tomorrow is early enough for the next try; the older snapshots are still there.
    this.snapshotDay = Math.floor(now / DAY);
    try {
      const { state_hash } = this.store.saveSnapshot(tx_no, seq, this.rt.state);
      const bad = this.store.verifySnapshot(tx_no);
      if (bad !== null) throw new Error(bad);
      this.store.pruneSnapshots(SNAPSHOTS_KEPT);
      return state_hash;
    } catch (e) {
      this.log('snapshot_failed', messageOf(e));
      return null;
    }
  }

  /** Tries again after the operator has dealt with the cause, e.g. a full disk. */
  restart(): void {
    if (!this.error) return;
    this.reopen();
    this.error = null;
    this.failedAt = null;
    this.log('recovered', `restarted at transaction ${this.rt.state.progress.tx_no}`);
  }

  /** The orderly end: a snapshot, then the file is closed. Returns the hash of the state. */
  stop(): string | null {
    const hash = this.error ? null : this.snapshot();
    this.close();
    return hash;
  }

  /** Lets go of the file at once. Everything confirmed is in it. */
  close(): void {
    this.store.close();
  }

  /** Stops for good, for a reason that a retry cannot mend. */
  fail(cause: unknown): void {
    this.error = new HostError('stopped', `${this.shard_id} has stopped: ${messageOf(cause)}`, cause);
    this.log('stopped', messageOf(cause));
  }

  // ---- inside ----

  private log(kind: Parameters<Log>[0]['kind'], message: string): void {
    this.options.log?.({ shard_id: this.shard_id, kind, message });
  }

  private checkRunning(): void {
    if (this.error) throw this.error;
  }

  private openStore(create = false): ShardStore {
    const { file, world_id, shard_id, durable = true } = this.options;
    return openStore(file, { world_id, shard_id, create, durable });
  }

  /** Memory is thrown away and made again from the file, once per place; then the shard stops. */
  private recover(cause: unknown): void {
    try {
      this.reopen();
    } catch (e) {
      return this.fail(new Error(`${messageOf(cause)}; and it cannot be restored: ${messageOf(e)}`, { cause: e }));
    }
    const { tx_no } = this.rt.state.progress;
    if (this.failedAt === tx_no) return this.fail(cause);
    this.failedAt = tx_no;
    this.log('recovered', `restored at transaction ${tx_no} after: ${messageOf(cause)}`);
  }

  private reopen(): void {
    this.store.close();
    this.store = this.openStore();
    this.restore();
  }

  private restore(): void {
    const { store } = this;
    const { snapshot, skipped } = store.latestSnapshot<ShardState>();
    for (const s of skipped) this.log('snapshot_skipped', `snapshot of transaction ${s.tx_no}: ${s.reason}`);
    this.snapshotDay = snapshot ? Math.floor(snapshot.state.progress.now / DAY) : -1;
    this.rt = restoreRuntime(this.options.engine, snapshot?.state ?? null, store.transactions((snapshot?.tx_no ?? 0) + 1));
    const h = store.head();
    const p = this.rt.state.progress;
    if (p.tx_no !== h.tx_no || p.seq !== h.seq || p.input_no !== h.input_no || p.input_done !== h.input_done) {
      throw new HostError('defect', `the file ends at transaction ${h.tx_no}, input ${h.input_no}, but the engine is at ${p.tx_no}, input ${p.input_no}`);
    }

    this.pausedInQueue = p.paused;
    this.mailQueued.clear();
    for (const [from, no] of Object.entries(this.rt.state.mail.received)) this.mailQueued.set(from, no);
    for (const input of store.pendingInputs()) this.noteQueued(input);

    // Letters that the others have already are dropped by the carrier. Events may only be
    // archived once their letters are in the other queues.
    const archived = store.archives().at(-1)?.to_seq ?? 0;
    for (const e of store.events({ from_seq: Math.max(this.outboxSeq, archived) + 1, types: ['mail.sent@1'] })) this.post(e);
    this.outboxSeq = h.seq;
  }

  private noteQueued(input: InputPayload): void {
    if (input.kind === 'paused' || input.kind === 'resumed') this.pausedInQueue = input.kind === 'paused';
    if (input.kind === 'mail') this.mailQueued.set(...senderAndNo(input.mail_id));
  }

  private noteCommitted(events: readonly EventEnvelope[]): void {
    for (const e of events) {
      this.post(e);
      this.outboxSeq = e.seq;
    }
  }

  private post(event: EventEnvelope): void {
    const letter = letterOf(event);
    if (!letter) return;
    const { to_shard, mail_id, body } = letter;
    const queue = this.outbox.get(to_shard) ?? [];
    queue.push({ no: senderAndNo(mail_id)[1], mail_id, body });
    this.outbox.set(to_shard, queue);
  }
}
