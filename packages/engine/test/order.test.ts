// 出来事の表が time.md §2・§3 の順になっている事と、登録簿の検査。
import { MARKET_ORDER, RECURRING, type RecurringName } from '@ai-nation/core';
import type { NewTransaction, StoredInput } from '@ai-nation/store';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { needs } from '../src/flows/needs.ts';
import { genesis, GenesisBody } from '../src/flows/genesis.ts';
import { createRegistry, PENDING, type EngineInput, type EngineTransaction } from '../src/index.ts';
import { OCCURRENCE_TABLE } from '../src/kernel/occurrence-table.ts';
import { buildRegistry, type EngineParts } from '../src/kernel/registry.ts';
import { people } from '../src/state/people.ts';
import { at, DAY, run, Script } from './harness.ts';

/** time.md §2 の表を、手で写した物。 */
const RANKS: Record<number, string[]> = {
  1: ['day.expire', 'gov.law_effective', 'task.deadline', 'gov.deadline'],
  2: ['shift.end', 'travel.end', 'construct.end', 'crop.harvest'],
  3: ['day.close', 'day.spoil', 'day.stats', 'day.quota', 'season.roll', 'labor.capacity', 'day.person', 'season.distribute'],
  4: ['relief.assess', 'plan.open', 'peddler.refill', 'season.close_works', 'season.default_works'],
  5: ['market.apply_changes', 'market.batch'],
  6: ['labor.batch'],
  7: ['person.meal'],
  8: ['guard.check'],
  9: ['shift.start', 'travel.start', 'construct.start'],
};

describe('occurrence table', () => {
  it('has the ranks of time.md §2', () => {
    for (const row of OCCURRENCE_TABLE) expect(RANKS[row.rank], row.kind).toContain(row.kind);
    expect(new Set(OCCURRENCE_TABLE.map((r) => r.kind))).toEqual(new Set(Object.values(RANKS).flat()));
  });

  it('gives every row a place of its own, in rising order', () => {
    const places = OCCURRENCE_TABLE.map((r) => r.rank * 1000 + r.group);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    const shared = OCCURRENCE_TABLE.filter((r, i) => places.indexOf(places[i] as number) !== places.lastIndexOf(places[i] as number));
    // engine.md §3: この 2 つは同じ組で、番号の順
    expect(shared.map((r) => r.kind)).toEqual(['task.deadline', 'gov.deadline']);
  });

  it('runs the markets in the order of time.md §2', () => {
    const args = OCCURRENCE_TABLE.flatMap((r) => (r.type === 'recurring' && r.kind === 'market.batch' ? [r.arg] : []));
    expect(args).toEqual(['wheat_buyback', 'wheat_release', 'wheat', 'bread', 'bread_emergency', 'material']);
    // コアの一覧は毎時の市場だけ（小さな板寄せを除く）
    expect(args.filter((a) => (MARKET_ORDER as readonly unknown[]).includes(a))).toEqual([...MARKET_ORDER]);
  });

  it('has the periods of the calendar in the core', () => {
    const same: Partial<Record<RecurringName, string>> = {
      peddler_refill: 'peddler.refill',
      market_batch: 'market.apply_changes',
      labor_batch: 'labor.batch',
      guard_check: 'guard.check',
    };
    for (const [name, kind] of Object.entries(same)) {
      const core = RECURRING.find((r) => r.name === name);
      expect(OCCURRENCE_TABLE.find((r) => r.kind === kind), kind).toMatchObject({ every: core?.period, offset: core?.offset });
    }
  });

  it('happens at the hours of time.md §3', () => {
    const s = new Script([{}]).advance(30 * DAY);
    const seen = new Map<string, number[]>();
    for (const t of run(s.inputs).txs) seen.set(t.kind, [...(seen.get(t.kind) ?? []), t.game_time]);
    const days = Array.from({ length: 31 }, (_, d) => d * DAY);
    for (const kind of ['day.close', 'day.quota', 'day.spoil', 'relief.assess', 'plan.open']) expect(seen.get(kind), kind).toEqual(days);
    expect(seen.get('season.roll')).toEqual([0, at(30, 0)]);
    for (const kind of ['season.distribute', 'season.close_works', 'season.default_works']) expect(seen.get(kind), kind).toEqual([at(29, 22)]);
    expect(seen.get('peddler.refill')?.slice(0, 5)).toEqual([0, 360, 720, 1080, 1440]);
    expect(seen.get('labor.batch')?.slice(0, 2)).toEqual([30, 90]);
    expect(seen.get('guard.check')?.slice(0, 2)).toEqual([45, 105]);
    expect(seen.get('person.meal')).toEqual(Array.from({ length: 30 }, (_, d) => at(d, 19)));
  });

  it('runs one minute in the order of the ranks', () => {
    // 食事を 0 時に置き、日の変わり目に全部の順位を通す
    const { txs } = run(new Script([{ meal_minute: 0 }]).advance(at(1, 0)).inputs);
    const kinds = txs.filter((t) => t.key?.minute === DAY).map((t) => t.kind);
    expect(kinds).toEqual([
      'day.expire', 'gov.law_effective',
      'day.close', 'day.spoil', 'day.stats', 'day.quota', 'labor.capacity', 'day.person',
      'relief.assess', 'plan.open', 'peddler.refill',
      'market.apply_changes', 'market.batch', 'market.batch', 'market.batch', 'market.batch', 'market.batch',
      'person.meal',
    ]);
  });
});

it('puts a planned occurrence between the recurring ones of its minute', () => {
  const kinds = run(new Script([{ meal_minute: 45 }]).advance(45).inputs).txs.filter((t) => t.game_time === 45).map((t) => t.kind);
  expect(kinds.filter((k) => k.includes('.') && !k.startsWith('advance'))).toEqual(['person.meal', 'guard.check']);
});

describe('registry', () => {
  const parts: EngineParts = { modules: [people], flows: [needs], genesis, genesisBody: GenesisBody, pending: PENDING };

  it('handles or names every kind of the table', () => {
    const r = createRegistry();
    const all = [...r.occurrences.keys(), ...r.pending].sort();
    expect(all).toEqual([...new Set(OCCURRENCE_TABLE.map((x) => x.kind))].sort());
  });

  it('refuses gaps and doubles', () => {
    expect(() => buildRegistry({ ...parts, pending: PENDING.slice(1) })).toThrow('nobody handles day.expire');
    expect(() => buildRegistry({ ...parts, pending: [...PENDING, 'day.close'] })).toThrow('still pending');
    expect(() => buildRegistry({ ...parts, pending: [...PENDING, 'day.nothing'] })).toThrow('not in the table');
    expect(() => buildRegistry({ ...parts, flows: [needs, needs] })).toThrow('registered twice');
    expect(() => buildRegistry({ ...parts, modules: [people, people] })).toThrow('two owners');
    expect(() => buildRegistry({ ...parts, modules: [{ ...people, refs: {} }] })).toThrow('no module answers');
  });
});

it('speaks the shapes of the store', () => {
  expectTypeOf<StoredInput>().toExtend<EngineInput>();
  expectTypeOf<EngineTransaction>().toExtend<NewTransaction>();
});
