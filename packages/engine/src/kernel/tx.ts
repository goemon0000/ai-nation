// One transaction while it is being made: collects the events and applies each at once.
import { canonicalJson, EventEnvelope, peekId, Prng, toGameTime } from '@ai-nation/core';
import { ledgerView } from '@ai-nation/ledger';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import { applyEvent } from './apply.ts';
import { frozenCopy } from './data.ts';
import type { Derived } from './derived.ts';
import { compareKey, type OccurrenceKey } from './key.ts';
import type { Ctx, EngineRules, NewEvent, SchedOps, SchedRequest } from './module.ts';
import type { Registry } from './registry.ts';
import type { ShardState } from './state.ts';

const envelope = TypeCompiler.Compile(EventEnvelope);

export interface TxBase {
  readonly state: ShardState;
  readonly derived: Derived;
  readonly registry: Registry;
  readonly rules: EngineRules;
}
export interface TxPlace {
  readonly key: OccurrenceKey;
  /** Game minute of the events. */
  readonly now: number;
  readonly cause: EventEnvelope['cause'];
  readonly actor: EventEnvelope['actor'];
  /** Names the streams of draws: the occurrence or the command. */
  readonly phase: string;
  /** The world as it is being founded; otherwise taken from the state. */
  readonly world?: { readonly world_id: string; readonly shard_id: string; readonly rules_version: string };
}

export interface OpenTx {
  readonly ctx: Ctx;
  readonly events: EventEnvelope[];
  /** Move deadlines that have waited long enough into the plan. Only for the clock. */
  emitDue(event: NewEvent, due: NonNullable<SchedOps['due']>): void;
  /** While true, `emit` throws: the code that checks a command must not change anything. */
  readOnly(on: boolean): void;
  /** No events after this. */
  close(): void;
}

export function openTx(base: TxBase, place: TxPlace): OpenTx {
  const { state, derived, registry, rules } = base;
  const { world_id, shard_id, rules_version } = place.world ?? state.world;
  const events: EventEnvelope[] = [];
  let locked = false;
  let closed = false;

  const checkPlace = (kind: string, at: number, no: number): { rank: number; group: number } => {
    const row = registry.planned.get(kind);
    if (!row) throw new Error(`${kind} is not a planned kind`);
    if (registry.pending.has(kind)) throw new Error(`${kind} cannot be planned: nobody handles it yet`);
    const key = { minute: at, rank: row.rank, group: row.group, no };
    const last = state.progress.last;
    if (compareKey(key, place.key) <= 0 || (last !== null && compareKey(key, last) <= 0)) {
      throw new Error(`${kind} at ${at} would be in the past`);
    }
    return row;
  };
  const complete = (req: SchedRequest): SchedOps => {
    let no = state.schedule.next_no;
    const out: SchedOps = {};
    if (req.done !== undefined) out.done = req.done;
    if (req.cancel?.length) out.cancel = [...req.cancel];
    if (req.add?.length) {
      out.add = req.add.map(({ at, kind, ref }) => {
        const { rank, group } = checkPlace(kind, at, no);
        return { no: no++, at, rank, group, kind, ref };
      });
    }
    if (req.wait?.length) {
      out.wait = req.wait.map(({ due_ms, kind, ref }) => {
        if (!registry.planned.has(kind) || registry.pending.has(kind)) throw new Error(`nobody handles the deadline ${kind}`);
        if (due_ms <= state.progress.uptime_ms) throw new Error(`the deadline ${due_ms} has passed already`);
        return { no: no++, due_ms, kind, ref };
      });
    }
    return out;
  };

  const append = (e: NewEvent, sched: SchedOps | undefined): EventEnvelope => {
    if (closed) throw new Error(`${e.type} after the end of the transaction`);
    if (locked) throw new Error(`${e.type} while checking a command`);
    if (!registry.owners.has(e.type)) throw new Error(`unknown event type: ${e.type}`);
    for (const k of ['alloc', 'sched', 'ledger']) {
      if (k in e.data) throw new Error(`${e.type}: data.${k} is written by the kernel`);
    }
    const event = frozenCopy(
      {
        seq: state.progress.seq + events.length + 1,
        world_id,
        shard_id,
        game_time: place.now,
        type: e.type,
        rules_version,
        cause: e.cause ?? place.cause,
        actor: e.actor === undefined ? place.actor : e.actor,
        visibility: e.visibility,
        data: {
          ...e.data,
          ...(e.alloc?.length ? { alloc: e.alloc } : {}),
          ...(sched && Object.keys(sched).length > 0 ? { sched } : {}),
          ...(e.ledger?.length ? { ledger: e.ledger } : {}),
        },
      },
      e.type,
    ) as EventEnvelope;
    if (!envelope.Check(event)) {
      const first = envelope.Errors(event).First();
      throw new Error(`${e.type}: bad envelope at ${first?.path ?? '?'}: ${first?.message ?? ''}`);
    }
    applyEvent(state, derived, registry, event);
    events.push(event);
    return event;
  };

  const ctx: Ctx = {
    state,
    derived,
    rules,
    ledger: ledgerView(state.ledger, derived.ledger),
    now: place.now,
    key: place.key,
    peek: (prefix, offset) => peekId(state.ids, prefix, shard_id, offset),
    rng: (purpose, ...keys) =>
      Prng.stream({
        worldSeed: state.world.seed,
        gameDay: toGameTime(place.now).day,
        phase: place.phase,
        purpose: canonicalJson([purpose, ...keys]),
      }),
    emit: (e) => append(e, e.sched && complete(e.sched)),
  };
  return {
    ctx,
    events,
    emitDue: (e, due) => void append(e, { due }),
    readOnly: (on) => {
      locked = on;
    },
    close: () => {
      closed = true;
    },
  };
}
