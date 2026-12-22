// 出来事の表が time.md §2・§3 の順になっている事と、登録簿の検査。
import { MARKET_ORDER, RECURRING, type RecurringName } from '@ai-nation/core';
import type { NewTransaction, StoredInput } from '@ai-nation/store';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { needs } from '../src/flows/needs.ts';
import { genesis, GenesisBody } from '../src/flows/genesis.ts';
import { createRegistry, OWNERLESS, PENDING, type EngineInput, type EngineTransaction } from '../src/index.ts';
import { deriveKernel } from '../src/kernel/derived.ts';
import { nextOccurrence } from '../src/kernel/next.ts';
import { OCCURRENCE_TABLE } from '../src/kernel/occurrence-table.ts';
import { partOfPerson } from '../src/kernel/person-parts.ts';
import { buildRegistry, type EngineParts } from '../src/kernel/registry.ts';
import { newState, type ShardState } from '../src/kernel/state.ts';
import { mail } from '../src/state/mail.ts';
import { people } from '../src/state/people.ts';
import { at, DAY, per, run, Script } from './harness.ts';

/** time.md §2 の表を、手で写した物。 */
const RANKS: Record<number, string[]> = {
  1: ['day.expire', 'gov.law_effective', 'task.deadline', 'gov.deadline', 'org.deadline'],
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
    // engine.md §3: この 3 つは同じ組で、番号の順
    expect(shared.map((r) => r.kind)).toEqual(['task.deadline', 'gov.deadline', 'org.deadline']);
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
      'market.apply_changes', 'market.batch', 'market.batch', 'market.batch',
      'person.meal',
    ]);
  });
});

it('puts a planned occurrence between the recurring ones of its minute', () => {
  const kinds = run(new Script([{ meal_minute: 45 }]).advance(45).inputs).txs.filter((t) => t.game_time === 45).map((t) => t.kind);
  expect(kinds.filter((k) => k.includes('.') && !k.startsWith('advance'))).toEqual(['person.meal', 'guard.check']);
});

describe('occurrences that depend on the state', () => {
  /** その分に起きる物の id。登録簿も処理も通さず、表と状態だけを見る。 */
  const idsAt = (minute: number, change: (s: ShardState) => void): string[] => {
    const state = newState();
    change(state);
    state.progress.last = { minute: minute - 1, rank: 9, group: 99, no: 0 };
    const derived = deriveKernel(state);
    const ids: string[] = [];
    for (;;) {
      const occ = nextOccurrence(state, derived, OCCURRENCE_TABLE, minute);
      if (occ === null) return ids;
      ids.push(occ.id);
      state.progress.last = occ.key;
    }
  };
  const markets = (minute: number, change: (s: ShardState) => void): string[] =>
    idsAt(minute, change).filter((id) => /buyback|release|emergency/.test(id));

  it('holds the wheat buyback at 21:00 of the last day, when something was harvested that day', () => {
    const harvest = (day: number) => (s: ShardState) => void (s.land.last_harvest_day = day);
    expect(markets(at(29, 21), harvest(29))).toEqual([`bat_wheat_buyback_${at(29, 21)}`]);
    expect(markets(at(29, 21), harvest(28))).toEqual([]);
    expect(markets(at(29, 21), () => {})).toEqual([]);
    expect(markets(at(28, 21), harvest(28))).toEqual([]);
    expect(markets(at(29, 20), harvest(29))).toEqual([]);
  });

  it('sells wheat of the town only on its day and while some is left', () => {
    const release = (day: number, left_kg: number) => (s: ShardState) => void (s.market.release = { day, left_kg });
    expect(markets(at(3, 5), release(3, 1))).toEqual([`bat_wheat_release_${at(3, 5)}`]);
    expect(markets(at(3, 5), release(3, 0))).toEqual([]);
    expect(markets(at(4, 0), release(3, 1))).toEqual([]);
  });

  it('holds the emergency auction only in the minute the bread ran short', () => {
    const short = (minute: number) => (s: ShardState) => void (s.market.bread_short_at = minute);
    expect(markets(at(3, 5), short(at(3, 5)))).toEqual([`bat_bread_emergency_${at(3, 5)}`]);
    expect(markets(at(3, 6), short(at(3, 5)))).toEqual([]);
  });

  it('cuts the daily work on people into parts of 256', () => {
    const parts = (born: number): string[] =>
      idsAt(at(1, 0), (s) => void (s.ids.per = born)).filter((id) => id.startsWith('day.person'));
    expect(parts(0)).toEqual(['day.person:1440:0']);
    expect(parts(256)).toEqual(['day.person:1440:0']);
    expect(parts(257)).toEqual(['day.person:1440:0', 'day.person:1440:1']);
    expect(parts(513)).toHaveLength(3);
    // 最後に生まれた人の塊が、必ず回ってくる
    for (const n of [1, 256, 257, 512, 513]) expect(partOfPerson(per(n)), String(n)).toBe(parts(n).length - 1);
  });
});

describe('registry', () => {
  const parts: EngineParts = { modules: [people, mail], flows: [needs], genesis, genesisBody: GenesisBody, pending: PENDING, ownerless: OWNERLESS };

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
    expect(() => buildRegistry({ ...parts, modules: [people, people, mail] })).toThrow('two owners');
    expect(() => buildRegistry({ ...parts, modules: [{ ...people, refs: {} }, mail] })).toThrow('no module answers');
    expect(() => buildRegistry({ ...parts, ownerless: OWNERLESS.slice(1) })).toThrow('nobody owns slice social');
    expect(() => buildRegistry({ ...parts, ownerless: [...OWNERLESS, 'people'] })).toThrow('still named ownerless');
  });
});

it('speaks the shapes of the store', () => {
  expectTypeOf<StoredInput>().toExtend<EngineInput>();
  expectTypeOf<EngineTransaction>().toExtend<NewTransaction>();
});
