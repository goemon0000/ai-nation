// 創設（engine.md §6、経済 §12、organizations.md §2・§7）。
import { decodeState, encodeState } from '@ai-nation/core';
import { describe, expect, it } from 'vitest';
import { createRuntime, processNext, type EngineInput, type GenesisBody, type ShardState } from '../src/index.ts';
import { gov } from '../src/state/gov.ts';
import { orgs } from '../src/state/orgs.ts';
import { acc, advanceShapes, at, crashEverywhere, options, per, replayOnly, rules, run, Script, townBody } from './harness.ts';

const start = rules.economy.genesis;
const N = start.population;
const TOWN = 'gov_10001';
const [FARM, BAKERY, QUARRY, PEDDLER] = [1, 2, 3, 4].map((n) => `org_${n}0001`) as [string, string, string, string];

const once = <T>(make: () => T): (() => T) => {
  let made: { value: T } | null = null;
  return () => (made ??= { value: make() }).value;
};
const founded = once(() => run(new Script(townBody()).inputs));
const balance = (state: Readonly<ShardState>, owner: string): Record<string, bigint> => {
  const accounts = Object.keys(state.ledger.accounts).filter((id) => state.ledger.accounts[id]?.owner === owner);
  expect(accounts).toHaveLength(1);
  return state.ledger.balances[accounts[0] ?? ''] ?? {};
};
const tryGenesis = (more: Partial<GenesisBody>) => () => {
  const input: EngineInput = { input_no: 1, game_time: 0, kind: 'genesis', body: { ...townBody(), ...more } };
  return processNext(createRuntime(options()), input);
};

describe('the first town', () => {
  it('begins in one transaction with what the rules say', () => {
    const { txs, rt } = founded();
    expect(txs).toHaveLength(1);
    const { state } = rt;
    expect(Object.keys(state.people.persons)).toHaveLength(N);
    for (let n = 1; n <= N; n++) expect(balance(state, per(n))).toEqual({ NAT: 2000n, 'bread:0': 3n });
    expect(balance(state, FARM)).toEqual({ NAT: 150_000n, wheat: 1200n });
    expect(balance(state, BAKERY)).toEqual({ NAT: 25_000n });
    expect(balance(state, QUARRY)).toEqual({ NAT: 25_000n });
    expect(balance(state, PEDDLER)).toEqual({ NAT: 200_000n });
    expect(balance(state, TOWN)).toEqual({ NAT: 150_000n, wheat: 300n });
    expect(state.market.merchant?.id).toBe(PEDDLER);
  });

  it('issues the money of the rules, and no more later', () => {
    const issued = (state: Readonly<ShardState>): bigint =>
      -(state.ledger.balances['ext:issue']?.['NAT'] ?? 0n);
    expect(issued(founded().rt.state)).toBe(start.total_issue);
    expect(issued(run(new Script(townBody()).advance(at(3, 0)).inputs).rt.state)).toBe(start.total_issue);
  });

  it('keeps the fund for newcomers out of what the town can spend', () => {
    const { gov: own, ledger } = founded().rt.state;
    expect(own.town).toEqual({ id: TOWN, name: 'Testville', acc: acc(N + 1), newcomer_hold: 'hld_10001' });
    expect(ledger.holds['hld_10001']).toMatchObject({ acc: acc(N + 1), asset: 'NAT', left: 30_000n, purpose: 'newcomer_fund', ref: TOWN });
  });

  it('has the laws of the rules, and no minimum wage', () => {
    expect(founded().rt.state.gov.values).toEqual({
      income_tax_bp: 2000,
      sales_tax_bp: 0,
      minimum_hourly_wage: null,
      rent_per_parcel_season: 0n,
      reserve_release: { relief_count_at_least: 3, bread_ref_at_least_bp: 13000, wheat_kg_per_day: 5 },
    });
  });

  it('gives everybody the same part of three businesses without managers', () => {
    const { orgs: own } = founded().rt.state.orgs;
    expect(Object.values(own).map((o) => [o.id, o.kind, o.name])).toEqual([
      [FARM, 'farm', 'Farm'],
      [BAKERY, 'bakery', 'Bakery'],
      [QUARRY, 'quarry', 'Quarry'],
    ]);
    const all = Object.fromEntries(Array.from({ length: N }, (_, i) => [per(i + 1), 10]));
    for (const o of Object.values(own)) {
      expect(o.shares).toEqual(all);
      expect(o.payees).toEqual(all);
      expect(o).toMatchObject({ status: 'active', manager: null, payout_bp: null, payout_next_bp: null, manager_pay_cap: null });
    }
  });

  it('asks the owners of each business at once who shall manage it', () => {
    const { meetings } = founded().rt.state.orgs;
    const roll = Object.fromEntries(Array.from({ length: N }, (_, i) => [per(i + 1), 10]));
    expect(Object.values(meetings)).toMatchObject(
      [FARM, BAKERY, QUARRY].map((org_id) => ({ org_id, motion: { topic: 'elect_manager', candidates: [] }, roll, votes: {}, reopened: 0 })),
    );
  });

  it('has land for the farm, two free parcels, an oven and a quarry', () => {
    const { land, production } = founded().rt.state;
    expect(Object.values(land.parcels).map((p) => p.holder)).toEqual([...Array(10).fill(FARM), null, null]);
    expect(Object.values(production.facilities).map((f) => [f.kind, f.owner])).toEqual([['oven', BAKERY], ['quarry', QUARRY]]);
  });

  it('shows nobody else the money, the goods and the list of shares of a business', () => {
    const { events } = founded();
    const endowed = events.filter((e) => e.type === 'org.endowed@1');
    expect(endowed.map((e) => e.visibility)).toEqual([FARM, BAKERY, QUARRY].map((id) => `org:${id}`));
    const open = events.filter((e) => e.visibility === 'public' && e.type.startsWith('org.'));
    expect(open).toHaveLength(3);
    for (const e of open) {
      expect(Object.keys(e.data).sort()).toEqual(['acc', 'alloc', 'id', 'kind', 'ledger', 'name']);
      expect(e.data['ledger']).toEqual([{ op: 'open', acc: e.data['acc'], owner: e.data['id'], kind: 'entity' }]);
    }
    expect(events.find((e) => e.type === 'market.peddler_opened@1')?.visibility).toBe('admin');
    expect(events.find((e) => e.type === 'gov.town_founded@1')?.visibility).toBe('public');
    expect(events.every((e) => e.cause.kind === 'genesis')).toBe(true);
  });

  it('happens once', () => {
    const { events, rt } = founded();
    const again = (type: string) => () => {
      const event = events.find((e) => e.type === type) as (typeof events)[number];
      const state = decodeState(encodeState(rt.state)) as ShardState;
      if (type.startsWith('gov.')) gov.appliers[type]?.(state.gov, event, state);
      else orgs.appliers[type]?.(state.orgs, event, state);
    };
    expect(again('gov.town_founded@1')).toThrow('the town is gov_10001 already');
    expect(again('org.founded@1')).toThrow('exists already');
    expect(again('org.endowed@1')).toThrow('has shares already');
  });

  it('does not share its laws and lists with the events', () => {
    const { events, rt } = founded();
    const state = decodeState(encodeState(rt.state)) as ShardState;
    Object.assign(state.gov, { town: null, values: null });
    state.orgs.orgs = {};
    const event = (type: string) => events.find((e) => e.type === type) as (typeof events)[number];
    for (const type of ['org.founded@1', 'org.endowed@1']) orgs.appliers[type]?.(state.orgs, event(type), state);
    gov.appliers['gov.town_founded@1']?.(state.gov, event('gov.town_founded@1'), state);
    const farm = state.orgs.orgs[FARM];
    expect(farm?.shares).toEqual(event('org.endowed@1').data['shares']);
    expect(new Set([farm?.shares, farm?.payees, event('org.endowed@1').data['shares']]).size).toBe(3);
    const { values } = event('gov.town_founded@1').data as { values: { reserve_release: unknown } };
    expect(state.gov.values?.reserve_release).toEqual(values.reserve_release);
    expect(state.gov.values?.reserve_release).not.toBe(values.reserve_release);
  });

  it('may have rules without a fund for newcomers, or with a business without money', () => {
    const genesis = { ...start, cash: { ...start.cash, bakery: 0n, town: start.cash.town + start.cash.newcomer_fund, newcomer_fund: 0n } };
    const opt = options({ rules: { ...rules, economy: { ...rules.economy, genesis } } });
    const { events, rt } = run(new Script(townBody()).inputs, opt);
    const { state } = rt;
    expect(state.gov.town?.newcomer_hold).toBeNull();
    expect(Object.values(state.ledger.holds).filter((h) => h.purpose === 'newcomer_fund')).toEqual([]);
    expect([balance(state, TOWN)['NAT'], balance(state, BAKERY)]).toEqual([150_000n, {}]);
    const endowed = events.find((e) => e.visibility === `org:${BAKERY}` && e.type === 'org.endowed@1');
    expect(endowed?.data['ledger'] ?? []).toEqual([]);
  });

  it('goes on after a stop at every transaction, and does not depend on the steps of the clock', () => {
    const { inputs } = new Script(townBody()).advance(at(1, 2));
    const done = run(inputs);
    expect(crashEverywhere(inputs)).toBe(done.txs.length);
    replayOnly(done);
    advanceShapes(townBody(), at(2, 0), [], [97, 700, 10_000]);
  });
});

describe('the body of the genesis', () => {
  const people = townBody().people;

  it('cannot change what the rules say about a town', () => {
    expect(tryGenesis({})).not.toThrow();
    expect(tryGenesis({ people: people.slice(1) })).toThrow('starts with 30 people, not 29');
    expect(tryGenesis({ people: [...people, { name: 'One more' }] })).toThrow('starts with 30 people, not 31');
    expect(tryGenesis({ people: [{ name: 'Rich', nat: '2000' }, ...people.slice(1)] })).toThrow('Rich: the rules say');
    expect(tryGenesis({ people: [...people.slice(1), { name: 'Fed', goods: {} }] })).toThrow('Fed: the rules say');
    expect(tryGenesis({ town: { farm: 'F', bakery: 'B' } as never })).toThrow('bad genesis');
    expect(tryGenesis({ town: { farm: 'F', bakery: 'B', quarry: 'Q', bank: 'X' } as never })).toThrow('bad genesis');
  });

  it('may leave out the town: then there are only people, with nothing unless it is said', () => {
    const { state } = run(new Script([{ name: 'A' }, { nat: '5', goods: { bread: 2, wheat: 1 } }]).inputs).rt;
    expect([state.gov.town, state.gov.values, state.orgs.orgs, state.land.parcels, state.market.merchant]).toEqual([null, null, {}, {}, null]);
    expect(balance(state, per(2))).toEqual({ NAT: 5n, wheat: 1n, 'bread:0': 2n });
    const { town: _, ...bare } = townBody();
    const poor = processNext(createRuntime(options()), { input_no: 1, game_time: 0, kind: 'genesis', body: { ...bare, people: [{ name: 'A' }] } });
    expect(JSON.stringify(poor.tx.events)).not.toContain('"post"');
  });

  it('is refused with a debt or goods that do not exist', () => {
    const without = (person: object) => () => run(new Script([person]).inputs);
    expect(without({ nat: '-1' })).toThrow('starts with -1');
    expect(without({ goods: { gold: 1 } })).toThrow('unknown goods: gold');
  });
});

describe('invariants', () => {
  const broken = (module: { invariants(s: ShardState): string[] }, damage: (state: any) => void): string => {
    const state = decodeState(encodeState(founded().rt.state)) as any;
    expect(module.invariants(state)).toEqual([]);
    damage(state);
    return module.invariants(state).join('\n');
  };

  it('notice a damaged town', () => {
    expect(broken(gov, (s) => (s.gov.town = null))).toContain('laws and no town');
    expect(broken(gov, (s) => (s.gov.values = null))).toContain('has no laws');
    expect(broken(gov, (s) => (s.gov.town.acc = acc(1)))).toContain('is not the account of');
    expect(broken(gov, (s) => delete s.ledger.holds['hld_10001'])).toContain('is not the fund');
    expect(broken(gov, (s) => (s.ledger.holds['hld_10001'].purpose = 'order'))).toContain('is not the fund');
    expect(broken(gov, (s) => (s.ledger.holds['hld_10001'].acc = acc(1)))).toContain('is not the fund');
    expect(broken(gov, (s) => ((s.gov.town.newcomer_hold = null), delete s.ledger.holds['hld_10001']))).toBe('');
  });

  it('notice a damaged business', () => {
    const farm = (change: (org: any) => void) => broken(orgs, (s) => change(s.orgs.orgs[FARM]));
    expect(farm((o) => (o.id = BAKERY))).toContain('is stored as');
    expect(farm((o) => (o.acc = acc(1)))).toContain('is not the account of');
    expect(farm((o) => (o.shares = {}))).toContain('nobody has shares');
    for (const n of [0, -1, 1.5]) {
      expect(farm((o) => (o.shares[per(1)] = n))).toContain(`has ${n} in the shares`);
      expect(farm((o) => (o.payees[per(1)] = n))).toContain(`has ${n} in the payees`);
    }
    expect(farm((o) => (o.shares[per(N + 1)] = 1))).toContain('does not exist');
    expect(farm((o) => (o.payees[QUARRY] = 1))).toContain('does not exist');
    // 町は持分を持てる（organizations.md §2）
    expect(farm((o) => (o.shares[TOWN] = 1))).toBe('');
  });
});
