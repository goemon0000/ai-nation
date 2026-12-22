// エンジンの試験の共通の道具（engine.md §7）。
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { decodeState, encodeState, stateHash, SubmitResult, type CommandEnvelope, type EventEnvelope } from '@ai-nation/core';
import { parseHuman, parseRules } from '@ai-nation/rules';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import { expect } from 'vitest';
import {
  createRegistry,
  createRuntime,
  processNext,
  restoreRuntime,
  type EngineInput,
  type EngineRules,
  type EngineTransaction,
  type GenesisBody,
  type Runtime,
  type RuntimeOptions,
  type ShardState,
} from '../src/index.ts';
import type { Flow } from '../src/kernel/module.ts';

const read = (name: string): any =>
  JSON.parse(readFileSync(new URL(`../../../rules/first-town/${name}`, import.meta.url), 'utf8'));
export const rules: EngineRules = { ...parseRules(read('economy.json'), read('time.json')), human: parseHuman(read('human.json')) };
export const RULES_VERSION = 'first-town@0.0.2';
export const options = (more: Partial<RuntimeOptions> = {}): RuntimeOptions => ({
  registry: createRegistry(),
  rules,
  rulesVersion: RULES_VERSION,
  checks: 'always',
  ...more,
});

export const DAY = 1440;
export const at = (day: number, hour: number, minute = 0): number => day * DAY + hour * 60 + minute;

/** 救済の日を試験が自分で開け閉めする時の流れ。`kinds` の出来事は何もしない。 */
export const reliefByHand = (flows: readonly Flow[], ...kinds: string[]): Flow[] =>
  flows.map((f) =>
    f.name === 'needs' ? { ...f, occurrences: { ...f.occurrences, ...Object.fromEntries(kinds.map((k) => [k, () => {}])) } } : f,
  );

export type PersonInput = Partial<GenesisBody['people'][number]>;
export const genesisBody = (people: PersonInput[]): GenesisBody => ({
  world_id: 'test',
  shard_id: 'shd_1',
  rules_version: RULES_VERSION,
  seed: 'engine-test',
  name: 'Testville',
  people: people.map((p, i) => ({ name: `P${i + 1}`, nat: '1000', goods: {}, ...p })),
});
/** 規則どおりの最初の町（経済 §12）。人数・現金・在庫は規則が決める。 */
export const townBody = (people: readonly { name?: string; meal_minute?: number }[] = []): GenesisBody => ({
  ...genesisBody([]),
  people: Array.from({ length: rules.economy.genesis.population }, (_, i) => ({ name: `P${i + 1}`, ...people[i] })),
  town: { farm: 'Farm', bakery: 'Bakery', quarry: 'Quarry' },
});
export const per = (n: number): string => `per_${n}0001`;
export const acc = (n: number): string => `acc_${n}0001`;
export const bnd = (n: number): string => `bnd_${n}0001`;

/** 入力の列を作る。番号・ゲーム時刻・現実時刻は store とスケジューラのとおりに付ける。 */
export class Script {
  readonly inputs: EngineInput[] = [];
  now = 0;
  real = 1_000_000;
  private advances = 0;
  private actions = 0;

  /** 人物だけの世界か、`townBody()` のような創設の中身。 */
  constructor(start: PersonInput[] | GenesisBody) {
    this.inputs.push({ input_no: 1, game_time: 0, kind: 'genesis', body: Array.isArray(start) ? genesisBody(start) : start });
  }
  private get next() {
    return { input_no: this.inputs.length + 1, game_time: this.now };
  }
  /** `ms` = 前の時計の入力からの現実の時間。 */
  advance(to: number, ms = 15_000): this {
    this.now = to;
    this.real += ms;
    this.inputs.push({ ...this.next, kind: 'advance', advance_no: ++this.advances, body: { to, real_time: this.real } });
    return this;
  }
  command(person: number, type: string, payload: unknown = {}, binding = person): this {
    const envelope = { schema_version: '1', action_id: `act-${++this.actions}`, type, payload } as CommandEnvelope;
    this.inputs.push({ ...this.next, kind: 'command', binding_id: bnd(binding), person_id: per(person), envelope });
    return this;
  }
  clock(kind: 'paused' | 'resumed', ms = 0): this {
    this.real += ms;
    this.inputs.push({ ...this.next, kind, body: { real_time: this.real } });
    return this;
  }
}

const isResult = TypeCompiler.Compile(SubmitResult);

export interface Run {
  readonly rt: Runtime;
  readonly txs: EngineTransaction[];
  readonly events: EventEnvelope[];
  /** コマンドの結果（列の順）。 */
  readonly results: SubmitResult[];
}

export function run(inputs: readonly EngineInput[], opt = options(), rt = createRuntime(opt)): Run {
  const txs: EngineTransaction[] = [];
  for (const input of inputs) {
    for (let more = true; more; ) {
      const step = processNext(rt, input);
      txs.push(step.tx);
      more = step.more;
    }
  }
  const results = txs.flatMap((t) => (t.result ? [t.result] : []));
  for (const r of results) if (!isResult.Check(r)) throw new Error(`bad result: ${JSON.stringify([...isResult.Errors(r)])}`);
  return { rt, txs, events: txs.flatMap((t) => t.events), results };
}

/** store に書いて読んだのと同じ写し。 */
const logged = (txs: readonly EngineTransaction[]): EngineTransaction[] => JSON.parse(JSON.stringify(txs)) as EngineTransaction[];

function expectSame(a: Runtime, b: Runtime, where: string): void {
  expect(stateHash(a.state), where).toBe(stateHash(b.state));
  if (!isDeepStrictEqual(a.derived, b.derived)) expect(a.derived, where).toEqual(b.derived);
  expect(isDeepStrictEqual(a.derived, b.derived), where).toBe(true);
}

/**
 * 全部の取引の後で止める。それまでの記録から作り直した物が、止めなかった時と同じ状態・同じ索引で、
 * 次の取引も同じになる。返すのは止めた回数。
 */
export function crashEverywhere(inputs: readonly EngineInput[], opt = options()): number {
  const whole = createRuntime(opt);
  /** 直前の取引の後のスナップショット。restoreRuntime は渡した物を使い続けるので、毎回読み直す。 */
  let snapshot: string | null = null;
  const load = (): ShardState | null => (snapshot === null ? null : (decodeState(snapshot) as ShardState));
  let stops = 0;
  for (const input of inputs) {
    for (let more = true; more; ) {
      const step = processNext(whole, input);
      // 取引の前で止まった: スナップショットから続ける
      const continued = restoreRuntime(opt, load(), []);
      expect(processNext(continued, input)).toEqual(step);
      expectSame(continued, whole, `continued at transaction ${step.tx.tx_no}`);
      // 記録した後で止まった: スナップショットと記録から作り直す
      const replayed = restoreRuntime(opt, load(), logged([step.tx]));
      expectSame(replayed, whole, `replayed transaction ${step.tx.tx_no}`);
      snapshot = encodeState(whole.state);
      stops++;
      more = step.more;
    }
  }
  return stops;
}

/** 創設から記録だけで作り直した物が同じになる。 */
export function replayOnly(done: Run, opt = options()): Runtime {
  const rt = restoreRuntime(opt, null, logged(done.txs));
  expectSame(rt, done.rt, 'replayed from the start');
  return rt;
}

/** 進行の位置（入力の数で変わる）を除いた状態のハッシュ。 */
export const economyHash = (state: ShardState): string => stateHash({ ...state, progress: null });

/** 注文の受付番号と実時間は入力の数で決まるので、刻みを変えると変わる。比べる前に外す（順の違いは約定の違いに出る）。 */
const BY_INPUT = new Set(['accept_no', 'uptime_ms', 'manager_seen_ms', 'due_ms']);
const withoutInputs = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutInputs);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => !BY_INPUT.has(k)).map(([k, v]) => [k, withoutInputs(v)]));
};

/** コマンドの間を、刻みを変えて進める。経済の状態と、時計以外のイベントが同じになる。 */
export function advanceShapes(
  start: PersonInput[] | GenesisBody,
  end: number,
  commands: readonly { at: number; person: number; type: string; payload?: unknown }[],
  steps: readonly number[],
  opt = options(),
): void {
  const one = (step: number) => {
    const s = new Script(start);
    const to = (minute: number): void => {
      if (s.now === 0) s.advance(0);
      while (s.now < minute) s.advance(Math.min(s.now + step, minute));
    };
    for (const c of commands) {
      to(c.at);
      s.command(c.person, c.type, c.payload);
    }
    to(end);
    const r = run(s.inputs, opt);
    const events = r.events
      .filter((e) => !e.type.startsWith('clock.'))
      .map(({ seq: _, ...rest }) => withoutInputs(rest));
    return { hash: economyHash(withoutInputs(r.rt.state) as ShardState), events, inputs: s.inputs.length };
  };
  const [first, ...rest] = steps.map(one);
  if (!first) throw new Error('no steps');
  for (const r of rest) {
    expect(r.inputs).not.toBe(first.inputs);
    expect(r.events).toEqual(first.events);
    expect(r.hash).toBe(first.hash);
  }
}
