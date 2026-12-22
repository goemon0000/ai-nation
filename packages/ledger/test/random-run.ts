// Thousands of random operations (fixed seeds). After each one: all invariants, the indexes, the
// trial against the real result, and the effect on the available amount computed separately.
// One test file per seed, so that they run at the same time.
import { Prng, stateHash } from '@ai-nation/core';
import { expect } from 'vitest';
import {
  EXTERNAL_ACCOUNTS,
  LedgerError,
  applyOps,
  deriveLedger,
  goodOf,
  startTrial,
  type LedgerOp,
  type LedgerView,
} from '../src/index.ts';
import { ANN, BOB, TOWN, expectSound, town, hld } from './helpers.ts';

const STEPS = 3000;
const PEOPLE = [ANN, BOB, TOWN];
const INSIDE = [...PEOPLE, 'transit'];
const ASSETS = ['NAT', 'NAT', 'wheat', 'wheat:bake', 'bread:9', 'bread:10', 'bread:12'];
/** Only rareLotOp makes these: the other lots are hardly ever gone from the town. */
const RARE_LOTS = ['bread:1', 'bread:2', 'bread:3'];
const PURPOSES = ['public_works', 'public_works', 'relief_reserve', 'order', 'wage'];

const pick = <T>(rng: Prng, items: readonly T[]): T => items[rng.int(items.length)] as T;
/** Mostly possible amounts, sometimes one too many, often exactly everything. */
const amount = (rng: Prng, limit: bigint): bigint => {
  const n = Number(limit);
  const k = rng.int(10);
  if (k === 0) return limit + 1n;
  if (k <= 3 || n <= 1) return limit > 0n ? limit : 1n;
  return BigInt(rng.range(1, n));
};

/** Bake, eat or retire: a lot goes round and round, now and then retired too early. */
function rareLotOp(rng: Prng, view: LedgerView, asset: string): LedgerOp {
  const n = view.balance(ANN, asset);
  const baked = view.balance('ext:produce', asset);
  if (rng.int(4) === 0 || (n === 0n && baked !== 0n)) return { op: 'retire', asset };
  if (n === 0n) return { op: 'post', asset, legs: [['ext:produce', '-3'], [ANN, '3']] };
  return { op: 'post', asset, legs: [[ANN, `-${n}`], ['ext:consume', `${n}`]] };
}

function randomOp(rng: Prng, view: LedgerView, holds: string[], nextHold: string): LedgerOp {
  const acc = pick(rng, INSIDE);
  const asset = pick(rng, ASSETS);
  const kind = rng.int(100);
  if (holds.length > 0 && kind < 60) {
    const id = pick(rng, holds);
    const h = view.hold(id);
    if (kind < 22) {
      const n = amount(rng, h.left);
      const [a, b] = rng.shuffle([...INSIDE, 'ext:clearing', 'ext:spoil']) as [string, string];
      if (n < 2n || rng.int(2) === 0) return { op: 'use', hold: id, legs: [[a, `${n}`]] };
      const first = BigInt(rng.range(1, Number(n) - 1));
      return { op: 'use', hold: id, legs: [[a, `${first}`], [b, `${n - first}`]] };
    }
    if (kind < 34) return { op: 'release', hold: id, amt: `${amount(rng, h.left)}` };
    if (kind < 41) return { op: 'close', hold: id };
    return {
      op: 'hold', id: nextHold, acc: h.acc, asset: h.asset, amt: `${amount(rng, h.left)}`, purpose: pick(rng, PURPOSES), parent: id,
    };
  }
  if (kind < 75) return { op: 'hold', id: nextHold, acc, asset, amt: `${amount(rng, view.available(acc, asset))}`, purpose: pick(rng, PURPOSES) };
  if (kind < 80) {
    // Mostly within the good, sometimes to anything.
    const to = pick(rng, rng.int(4) === 0 ? ASSETS : ASSETS.filter((x) => goodOf(x) === goodOf(asset)));
    return { op: 'relabel', acc, from: asset, to, amt: `${amount(rng, view.available(acc, asset))}` };
  }
  if (kind < 90) {
    const n = rng.range(1, 200);
    return { op: 'post', asset, legs: [[asset === 'NAT' ? 'ext:issue' : 'ext:produce', `-${n}`], [acc, `${n}`]] };
  }
  const to = pick(rng, [...INSIDE, ...EXTERNAL_ACCOUNTS]);
  const n = amount(rng, view.available(acc, asset));
  return { op: 'post', asset, legs: [[acc, `-${n}`], [to, `${n}`]] };
}

/** What the operation does to the available amount of the account of its hold, from the definitions. */
function expectedGain(view: LedgerView, op: LedgerOp): { acc: string; asset: string; gain: bigint } | null {
  const free = (id: string): boolean => {
    for (let up = view.hold(id).parent; up !== undefined; up = view.hold(up).parent) if (!view.hold(up).closing) return false;
    return true;
  };
  switch (op.op) {
    case 'use': {
      const { acc, asset } = view.hold(op.hold);
      return { acc, asset, gain: op.legs.reduce((s, [a, n]) => (a === acc ? s + BigInt(n) : s), 0n) };
    }
    case 'release':
    case 'close': {
      const h = view.hold(op.hold);
      return { acc: h.acc, asset: h.asset, gain: !free(op.hold) ? 0n : op.op === 'close' ? h.left : BigInt(op.amt) };
    }
    case 'hold':
      return { acc: op.acc, asset: op.asset, gain: op.parent === undefined ? -BigInt(op.amt) : 0n };
    default:
      return null;
  }
}

export function randomRun(seed: string): void {
  const rng = Prng.stream({ worldSeed: `ledger-${seed}`, gameDay: 0, phase: 'test', purpose: 'ops' });
  const { state, derived, view } = town();
  const start = structuredClone(state);
  const log: LedgerOp[] = [];
  const done: Record<string, number> = {};
  const refused: Record<string, number> = {};
  let deepest = 0;
  let waiting = 0;
  let next = 1;
  let hash = stateHash(state);
  for (let i = 0; i < STEPS; i++) {
    const op =
      i % 20 === 0
        ? rareLotOp(rng, view, pick(rng, RARE_LOTS))
        : randomOp(rng, view, Object.keys(state.holds), hld(next));
    const trial = startTrial(view);
    try {
      trial.apply([op]);
    } catch (e) {
      if (!(e instanceof LedgerError)) throw e;
      refused[e.code] = (refused[e.code] ?? 0) + 1;
      expectSound(state, derived);
      expect(stateHash(state)).toBe(hash); // the refused trial changed nothing
      continue;
    }
    expect(stateHash(state)).toBe(hash); // nor did the accepted one
    const effect = expectedGain(view, op);
    const before = effect ? view.available(effect.acc, effect.asset) : 0n;
    applyOps(state, derived, [op]);
    hash = stateHash(state);
    log.push(op);
    done[op.op] = (done[op.op] ?? 0) + 1;
    if (op.op === 'hold') next++;

    expectSound(state, derived);
    if (effect) expect(view.available(effect.acc, effect.asset) - before, JSON.stringify(op)).toBe(effect.gain);
    for (const acc of INSIDE) {
      for (const good of ['NAT', 'wheat', 'bread']) expect(trial.lots(acc, good)).toEqual(view.lots(acc, good));
    }
    for (const asset of [...ASSETS, ...RARE_LOTS]) expect(trial.holders(asset)).toBe(view.holders(asset));
    for (const id of Object.keys(state.holds)) {
      expect(trial.findHold(id)).toEqual(view.hold(id));
      let depth = 1;
      for (let up = view.hold(id).parent; up !== undefined; up = view.hold(up).parent) depth++;
      deepest = Math.max(deepest, depth);
      if (view.hold(id).closing) waiting++;
    }
  }
  // The run must have reached the interesting places.
  for (const k of ['post', 'relabel', 'hold', 'use', 'release', 'close', 'retire']) expect(done[k], k).toBeGreaterThan(10);
  for (const k of ['INSUFFICIENT', 'HOLD_CLOSING', 'NOT_A_PARENT', 'LOT_IN_USE']) expect(refused[k], k).toBeGreaterThan(5);
  expect(log.length).toBeGreaterThan(STEPS / 2);
  expect(deepest).toBeGreaterThanOrEqual(3);
  expect(waiting).toBeGreaterThan(50);

  // Replaying the log in one call gives the same ledger.
  const replayed = structuredClone(start);
  const index = deriveLedger(replayed);
  applyOps(replayed, index, JSON.parse(JSON.stringify(log)) as LedgerOp[]);
  expect(stateHash(replayed)).toBe(stateHash(state));
  expect(index).toEqual(derived);
}
