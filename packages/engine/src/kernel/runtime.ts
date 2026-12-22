// The engine as a whole: inputs in, one transaction at a time out (ADR-0014 §3 and §4).
import type { EventEnvelope, SubmitResult } from '@ai-nation/core';
import { checkLedger, checkLedgerDerived, openSystemAccounts } from '@ai-nation/ledger';
import { applyEvent, deriveAll, type CommonData } from './apply.ts';
import { runCommand } from './commands.ts';
import { frozenCopy } from './data.ts';
import { entryKey, type Derived } from './derived.ts';
import { checkAdvance, checkPause, type AdvanceBody, type EngineInput, type EngineTransaction, type GenesisBase, type PauseBody } from './input.ts';
import { commandKey, compareKey, finishedKey, GENESIS_KEY, type OccurrenceKey } from './key.ts';
import type { EngineRules, SchedOps } from './module.ts';
import { nextOccurrence } from './next.ts';
import type { Registry } from './registry.ts';
import { newState, type Progress, type ShardState } from './state.ts';
import { openTx, type OpenTx, type TxPlace } from './tx.ts';

/** When the invariants are checked: after every transaction, once a game day, or never. */
export type Checks = 'always' | 'daily' | 'off';

export interface RuntimeOptions {
  readonly registry: Registry;
  readonly rules: EngineRules;
  readonly rulesVersion: string;
  readonly checks: Checks;
}

export interface Runtime extends RuntimeOptions {
  readonly state: ShardState;
  readonly derived: Derived;
  /** Set by the first exception. The state may be half changed: throw the runtime away and restore. */
  broken: boolean;
}

export interface Step {
  readonly tx: EngineTransaction;
  /** Call again with the same input. */
  readonly more: boolean;
}

function runtimeOf(options: RuntimeOptions, state: ShardState): Runtime {
  for (const check of options.registry.ruleChecks) check(options.rules);
  return { ...options, state, derived: deriveAll(state, options.registry), broken: false };
}

export const createRuntime = (options: RuntimeOptions): Runtime => runtimeOf(options, newState());

/** From a snapshot (which becomes the state of the runtime) and the transactions after it. */
export function restoreRuntime(
  options: RuntimeOptions,
  snapshot: ShardState | null,
  txs: Iterable<Pick<EngineTransaction, 'tx_no' | 'events'> & { readonly progress: unknown }>,
): Runtime {
  const state = snapshot ?? newState();
  const rt = runtimeOf(options, state);
  for (const tx of txs) {
    const p = tx.progress as Progress;
    if (tx.tx_no !== state.progress.tx_no + 1 || p.tx_no !== tx.tx_no) {
      throw new Error(`transaction ${tx.tx_no} does not follow ${state.progress.tx_no}`);
    }
    let seq = state.progress.seq;
    for (const e of tx.events) {
      if (e.seq !== ++seq) throw new Error(`event ${e.seq}, but ${seq} comes next`);
      applyEvent(state, rt.derived, options.registry, frozenCopy(e, e.type) as EventEnvelope);
    }
    if (p.seq !== seq) throw new Error(`transaction ${tx.tx_no} ends at event ${seq}, not ${p.seq}`);
    state.progress = { ...p };
  }
  if (state.world.world_id !== '') checkVersion(rt, state.world.rules_version);
  verify(rt);
  return rt;
}

/** One transaction of the input. Throws only on a mistake in the engine or its caller. */
export function processNext(rt: Runtime, input: EngineInput): Step {
  if (rt.broken) throw new Error('the runtime is broken: restore it');
  try {
    checkOrder(rt, input);
    return step(rt, input);
  } catch (e) {
    rt.broken = true;
    throw e;
  }
}

function checkVersion(rt: Runtime, version: string): void {
  if (version !== rt.rulesVersion) throw new Error(`the world has the rules ${version}, the engine ${rt.rulesVersion}`);
}

function checkOrder({ state }: Runtime, input: EngineInput): void {
  const p = state.progress;
  const expected = p.input_done ? p.input_no + 1 : p.input_no;
  if (input.input_no !== expected) throw new Error(`input ${input.input_no}, but ${expected} comes next`);
  if ((state.world.world_id === '') !== (input.kind === 'genesis')) {
    throw new Error(input.kind === 'genesis' ? 'the world exists already' : 'there is no world yet');
  }
  if (!p.input_done && (input.kind !== 'advance' || (input.body as AdvanceBody).to !== p.target)) {
    throw new Error(`input ${input.input_no} is not the one that was begun`);
  }
}

function step(rt: Runtime, input: EngineInput): Step {
  switch (input.kind) {
    case 'genesis':
      return genesis(rt, input);
    case 'command':
      return command(rt, input);
    case 'advance':
      return advance(rt, input);
    case 'paused':
    case 'resumed':
      return pause(rt, input);
    case 'mail':
      return mail(rt, input);
  }
}

interface Finish {
  readonly kind: string;
  readonly key: OccurrenceKey | null;
  readonly game_time: number;
  readonly input_done: boolean;
  readonly progress?: Partial<Progress>;
  readonly result?: SubmitResult;
}

/** The only place where progress changes. */
function finish(rt: Runtime, tx: OpenTx, input: EngineInput, f: Finish): Step {
  tx.close();
  const { state } = rt;
  const old = state.progress;
  state.progress = {
    ...old,
    ...f.progress,
    tx_no: old.tx_no + 1,
    seq: old.seq + tx.events.length,
    input_no: input.input_no,
    input_done: f.input_done,
  };
  if (rt.checks === 'always' || (rt.checks === 'daily' && f.kind === 'peddler.refill' && f.game_time % 1440 === 0)) verify(rt);
  return {
    tx: {
      tx_no: state.progress.tx_no,
      input_no: input.input_no,
      input_done: f.input_done,
      kind: f.kind,
      key: f.key,
      game_time: f.game_time,
      events: tx.events,
      progress: { ...state.progress },
      ...(f.result ? { result: f.result } : {}),
    },
    more: !f.input_done,
  };
}

function genesis(rt: Runtime, input: Extract<EngineInput, { body: unknown }>): Step {
  const { registry } = rt;
  if (!registry.genesisBody.Check(input.body)) {
    const first = registry.genesisBody.Errors(input.body).First();
    throw new Error(`bad genesis at ${first?.path ?? '?'}: ${first?.message ?? ''}`);
  }
  if (input.game_time !== 0) throw new Error(`genesis at minute ${input.game_time}`);
  const body = input.body as GenesisBase;
  checkVersion(rt, body.rules_version);
  const { world_id, shard_id, rules_version } = body;
  const tx = openTx(rt, {
    key: GENESIS_KEY,
    now: 0,
    cause: { kind: 'genesis' },
    actor: null,
    phase: 'genesis',
    world: { world_id, shard_id, rules_version },
  });
  tx.ctx.emit({ type: 'world.founded@1', visibility: 'public', data: { name: body.name }, ledger: openSystemAccounts() });
  tx.ctx.emit({ type: 'world.seeded@1', visibility: 'admin', data: { seed: body.seed } });
  registry.genesis(tx.ctx, body);
  return finish(rt, tx, input, { kind: 'genesis', key: null, game_time: 0, input_done: true });
}

function command(rt: Runtime, input: Extract<EngineInput, { kind: 'command' }>): Step {
  const { now } = rt.state.progress;
  if (input.game_time !== now) throw new Error(`command of minute ${input.game_time}, but it is ${now}`);
  const key = commandKey(now);
  const tx = openTx(rt, {
    key,
    now,
    cause: { kind: 'command', id: input.envelope.action_id },
    actor: input.person_id,
    phase: `command:${input.input_no}`,
  });
  const result = runCommand(tx, rt.registry, input);
  return finish(rt, tx, input, { kind: 'command', key, game_time: now, input_done: true, result });
}

function mail(rt: Runtime, input: Extract<EngineInput, { kind: 'mail' }>): Step {
  const { now } = rt.state.progress;
  if (input.game_time !== now) throw new Error(`mail of minute ${input.game_time}, but it is ${now}`);
  if (!rt.registry.mail) throw new Error('nobody takes mail');
  const key = commandKey(now);
  const tx = openTx(rt, { key, now, cause: { kind: 'schedule', id: `input:${input.input_no}` }, actor: null, phase: `input:${input.input_no}` });
  rt.registry.mail(tx.ctx, input);
  return finish(rt, tx, input, { kind: 'mail', key, game_time: now, input_done: true });
}

/** Reading of the wall clock: never backwards; time without the engine does not count as uptime. */
function accrue(p: Readonly<Progress>, reading: number, rules: EngineRules): Pick<Progress, 'real_time' | 'uptime_ms'> {
  const before = p.real_time ?? reading;
  const real_time = Math.max(before, reading);
  const passed = real_time - before;
  const counts = !p.paused && passed <= rules.time.clock.outage_gap_ms;
  return { real_time, uptime_ms: p.uptime_ms + (counts ? passed : 0) };
}

const clockPlace = (input: EngineInput, now: number, key: OccurrenceKey): TxPlace => ({
  key,
  now,
  cause: { kind: 'schedule', id: `input:${input.input_no}` },
  actor: null,
  phase: `input:${input.input_no}`,
});

function pause(rt: Runtime, input: Extract<EngineInput, { body: unknown }>): Step {
  const p = rt.state.progress;
  if (!checkPause.Check(input.body)) throw new Error(`bad ${input.kind} body`);
  if (input.game_time !== p.now) throw new Error(`${input.kind} at minute ${input.game_time}, but it is ${p.now}`);
  const clock = accrue(p, (input.body as PauseBody).real_time, rt.rules);
  const paused = input.kind === 'paused';
  const tx = openTx(rt, clockPlace(input, p.now, commandKey(p.now)));
  if (paused !== p.paused) {
    tx.ctx.emit({ type: paused ? 'clock.paused@1' : 'clock.resumed@1', visibility: 'public', data: { real_time: clock.real_time } });
  }
  return finish(rt, tx, input, { kind: input.kind, key: null, game_time: p.now, input_done: true, progress: { ...clock, paused } });
}

function advance(rt: Runtime, input: Extract<EngineInput, { kind: 'advance' }>): Step {
  const { state, derived, registry } = rt;
  const p = state.progress;
  if (!checkAdvance.Check(input.body)) throw new Error('bad advance body');
  const body = input.body as AdvanceBody;
  const { to } = body;
  if (input.game_time !== to) throw new Error(`advance to ${to}, stored as minute ${input.game_time}`);
  if (to < p.now) throw new Error(`the clock cannot go back from ${p.now} to ${to}`);

  if (p.input_done) {
    const clock = accrue(p, body.real_time, rt.rules);
    const tx = openTx(rt, clockPlace(input, p.now, commandKey(p.now)));
    const due = dueDeadlines(rt, clock.uptime_ms, to);
    if (due.length) tx.emitDue({ type: 'clock.deadlines_due@1', visibility: 'admin', data: { uptime_ms: clock.uptime_ms } }, due);
    if (nextOccurrence(state, derived, registry.table, to) === null) return endAdvance(rt, tx, input, body, clock, 'advance');
    return finish(rt, tx, input, {
      kind: 'advance.begin',
      key: null,
      game_time: p.now,
      input_done: false,
      progress: { ...clock, target: to },
    });
  }

  const occ = nextOccurrence(state, derived, registry.table, to);
  if (occ === null) return endAdvance(rt, openTx(rt, clockPlace(input, to, finishedKey(to))), input, body, p, 'advance.end');
  const { kind, key } = occ;
  const tx = openTx(rt, {
    key,
    now: key.minute,
    cause: { kind: kind === 'market.batch' ? 'window' : 'schedule', id: occ.id },
    actor: null,
    phase: occ.id,
  });
  const run = registry.occurrences.get(kind);
  if (run) run(tx.ctx, { kind, key, arg: occ.arg, ref: occ.ref });
  else if (!registry.pending.has(kind)) throw new Error(`nobody handles ${kind}`);
  if (occ.planned && (tx.events[0]?.data as CommonData | undefined)?.sched?.done !== key.no) {
    throw new Error(`${occ.id}: its first event must mark it as done`);
  }
  return finish(rt, tx, input, { kind, key, game_time: key.minute, input_done: false, progress: { now: key.minute, last: key } });
}

/** `clock.advanced` says that everything up to and including the minute `to` is done. */
function endAdvance(
  rt: Runtime,
  tx: OpenTx,
  input: EngineInput,
  body: AdvanceBody,
  clock: Pick<Progress, 'real_time' | 'uptime_ms'>,
  kind: string,
): Step {
  const { to, speed_bp } = body;
  const last = finishedKey(to);
  const before = rt.state.progress.last;
  if (before === null || compareKey(before, last) < 0) {
    tx.ctx.emit({
      type: 'clock.advanced@1',
      visibility: 'public',
      data: { to, real_time: clock.real_time, uptime_ms: clock.uptime_ms, ...(speed_bp !== undefined ? { speed_bp } : {}) },
    });
  }
  const { real_time, uptime_ms } = clock;
  return finish(rt, tx, input, {
    kind,
    key: null,
    game_time: to,
    input_done: true,
    progress: { real_time, uptime_ms, now: to, last, target: null },
  });
}

/** Deadlines in uptime happen at the end of the step that notices them, or else a minute later. */
function dueDeadlines({ state, derived, registry }: Runtime, uptime_ms: number, to: number): NonNullable<SchedOps['due']> {
  const due: NonNullable<SchedOps['due']> = [];
  const { last } = state.progress;
  for (const w of derived.uptime) {
    if (w.due_ms > uptime_ms) break;
    const row = registry.planned.get(w.kind);
    if (!row) throw new Error(`${w.kind} is not a planned kind`);
    const key = { minute: to, rank: row.rank, group: row.group, no: w.no };
    due.push({ no: w.no, at: last === null || compareKey(key, last) > 0 ? to : to + 1 });
  }
  return due;
}

/** Everything that must always hold; empty = fine. */
export function brokenInvariants({ state, derived, registry }: Runtime): string[] {
  const out = [...checkLedger(state.ledger), ...checkLedgerDerived(state.ledger, derived.ledger)];
  const { next_no, entries, uptime } = state.schedule;
  const { last } = state.progress;
  const seen = (k: string, no: number, kind: string, ref: string): void => {
    if (k !== String(no) || no >= next_no) out.push(`schedule: ${kind} has the number ${no} under ${k}, next is ${next_no}`);
    if (!registry.refs.get(kind)?.(state, ref, no)) out.push(`schedule: ${kind} ${no} is about ${ref}, which does not expect it`);
  };
  for (const [k, e] of Object.entries(entries)) {
    seen(k, e.no, e.kind, e.ref);
    const row = registry.planned.get(e.kind);
    if (!row || row.rank !== e.rank || row.group !== e.group) out.push(`schedule: ${e.kind} ${e.no} has the wrong place`);
    if (last && compareKey(entryKey(e), last) <= 0) out.push(`schedule: ${e.kind} ${e.no} was passed over`);
  }
  for (const [k, e] of Object.entries(uptime)) {
    seen(k, e.no, e.kind, e.ref);
    if (k in entries) out.push(`schedule: ${e.no} waits and is planned`);
  }
  if (derived.schedule.length !== Object.keys(entries).length || derived.uptime.length !== Object.keys(uptime).length) {
    out.push('schedule: the index has another length');
  }
  for (const m of registry.modules) out.push(...m.invariants(state));
  return out;
}

function verify(rt: Runtime): void {
  const broken = brokenInvariants(rt);
  if (broken.length) throw new Error(`broken after transaction ${rt.state.progress.tx_no}:\n${broken.slice(0, 20).join('\n')}`);
}
