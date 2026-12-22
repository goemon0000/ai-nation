// Who handles what. Built once, checked as a whole: nothing is missing or handled twice.
import { TypeCompiler, type TypeCheck } from '@sinclair/typebox/compiler';
import type { TSchema } from '@sinclair/typebox';
import { compareStr } from '@ai-nation/core';
import { KERNEL_APPLIERS } from './kernel-events.ts';
import type { CommandHandler, Ctx, Flow, StateModule } from './module.ts';
import { OCCURRENCE_TABLE, type OccurrenceRow, type PlannedRow } from './occurrence-table.ts';
import { KERNEL_OCCURRENCES } from './quota.ts';
import { KERNEL_SLICES, newState, type ModuleSlice } from './state.ts';

export interface EngineParts {
  readonly modules: readonly StateModule<any>[];
  readonly flows: readonly Flow[];
  /** The rest of the genesis, after the world itself: people, town, goods. */
  readonly genesis: (ctx: Ctx, body: any) => void;
  /** Fields of the genesis body besides those of the kernel. */
  readonly genesisBody: TSchema;
  /** Kinds of the table that nobody handles yet. Named, so that none is forgotten in silence. */
  readonly pending: readonly string[];
  /** Takes one letter from another shard. */
  readonly mail?: (ctx: Ctx, input: { readonly mail_id: string; readonly body: unknown }) => void;
  /** Slices without a module yet, named for the same reason. They stay empty. */
  readonly ownerless: readonly ModuleSlice[];
}

export interface CompiledCommand {
  readonly handler: CommandHandler;
  readonly payload: TypeCheck<TSchema>;
}

export interface Registry {
  readonly table: readonly OccurrenceRow[];
  readonly planned: ReadonlyMap<string, PlannedRow>;
  readonly modules: readonly StateModule[];
  /** Event type -> the module that owns it; null = the kernel. */
  readonly owners: ReadonlyMap<string, StateModule | null>;
  readonly refs: ReadonlyMap<string, NonNullable<StateModule['refs']>[string]>;
  readonly occurrences: ReadonlyMap<string, Flow['occurrences'][string]>;
  readonly commands: ReadonlyMap<string, CompiledCommand>;
  readonly ruleChecks: readonly NonNullable<Flow['checkRules']>[];
  readonly pending: ReadonlySet<string>;
  readonly genesis: EngineParts['genesis'];
  readonly mail: EngineParts['mail'];
  readonly genesisBody: TypeCheck<TSchema>;
}

function put<V>(map: Map<string, V>, key: string, value: V, what: string): void {
  if (map.has(key)) throw new Error(`${what} ${key} is registered twice`);
  map.set(key, value);
}

export function buildRegistry(parts: EngineParts): Registry {
  const kinds = new Set(OCCURRENCE_TABLE.map((r) => r.kind));
  const planned = new Map<string, PlannedRow>();
  for (const r of OCCURRENCE_TABLE) if (r.type === 'planned') put(planned, r.kind, r, 'planned kind');

  const owners = new Map<string, StateModule | null>();
  for (const type of Object.keys(KERNEL_APPLIERS)) put(owners, type, null, 'event type');
  const refs = new Map<string, NonNullable<StateModule['refs']>[string]>();
  const slices = new Set<string>();
  for (const m of parts.modules) {
    if (slices.has(m.slice)) throw new Error(`slice ${m.slice} has two owners`);
    slices.add(m.slice);
    for (const type of Object.keys(m.appliers)) {
      if (!/^[a-z_]+\.[a-z_]+@[1-9][0-9]*$/.test(type)) throw new Error(`bad event type: ${type}`);
      put(owners, type, m, 'event type');
    }
    for (const type of Object.keys(m.index ?? {})) {
      if (!(type in m.appliers)) throw new Error(`${m.slice} indexes ${type}, which it does not own`);
    }
    for (const [kind, has] of Object.entries(m.refs ?? {})) {
      if (!planned.has(kind)) throw new Error(`${m.slice} answers for ${kind}, which is not a planned kind`);
      put(refs, kind, has, 'planned kind');
    }
  }

  const free = new Set<string>(parts.ownerless);
  for (const s of free) if (slices.has(s)) throw new Error(`slice ${s} has an owner, but is still named ownerless`);
  for (const s of Object.keys(newState())) {
    if (!(KERNEL_SLICES as readonly string[]).includes(s) && !slices.has(s) && !free.has(s)) throw new Error(`nobody owns slice ${s}`);
  }

  const occurrences = new Map<string, Flow['occurrences'][string]>(Object.entries(KERNEL_OCCURRENCES));
  const commands = new Map<string, CompiledCommand>();
  for (const f of parts.flows) {
    for (const [kind, run] of Object.entries(f.occurrences)) {
      if (!kinds.has(kind)) throw new Error(`${f.name} handles ${kind}, which is not in the table`);
      put(occurrences, kind, run, 'occurrence');
    }
    for (const [type, handler] of Object.entries(f.commands)) {
      put(commands, type, { handler, payload: TypeCompiler.Compile(handler.payload) }, 'command');
    }
  }
  const pending = new Set(parts.pending);
  for (const kind of pending) {
    if (!kinds.has(kind)) throw new Error(`pending ${kind} is not in the table`);
    if (occurrences.has(kind)) throw new Error(`${kind} is handled, but still pending`);
  }
  const lost = [...kinds].filter((k) => !occurrences.has(k) && !pending.has(k)).sort(compareStr);
  if (lost.length) throw new Error(`nobody handles ${lost.join(', ')}`);
  for (const kind of planned.keys()) {
    if (occurrences.has(kind) && !refs.has(kind)) throw new Error(`no module answers for the refs of ${kind}`);
  }

  return {
    table: OCCURRENCE_TABLE,
    planned,
    modules: parts.modules,
    owners,
    refs,
    occurrences,
    commands,
    ruleChecks: parts.flows.flatMap((f) => (f.checkRules ? [f.checkRules] : [])),
    pending,
    genesis: parts.genesis,
    mail: parts.mail,
    genesisBody: TypeCompiler.Compile(parts.genesisBody),
  };
}
