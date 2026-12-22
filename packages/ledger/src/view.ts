// Reading the ledger, and the two places operations can write to: the real state and an overlay.

import { compareAsset, goodOf } from './assets.ts';
import { LedgerError } from './errors.ts';
import { inner, own, type Account, type Hold, type LedgerDerived, type LedgerState } from './state.ts';

export interface LotInfo {
  readonly asset: string;
  readonly balance: bigint;
  readonly held: bigint;
  readonly available: bigint;
}

/** Read-only questions. Accounts must exist (NO_ACCOUNT); an asset an account does not have counts 0. */
export abstract class LedgerView {
  /** Undefined when there is no such account. */
  abstract findAccount(acc: string): Account | undefined;
  /** The account of an entity (one per owner), or undefined. */
  abstract accountOf(owner: string): string | undefined;
  /** Undefined when it never existed or is finished. The object never changes afterwards. */
  abstract findHold(id: string): Hold | undefined;
  /** How many accounts inside the town (entities and transit) have a balance of the asset. */
  abstract holders(asset: string): number;
  protected abstract readBalance(acc: string, asset: string): bigint;
  protected abstract readHeld(acc: string, asset: string): bigint;
  /** Assets of a good with a balance, in compareAsset order. */
  protected abstract readLots(acc: string, good: string): readonly string[];

  account(acc: string): Account {
    const a = this.findAccount(acc);
    if (!a) throw new LedgerError('NO_ACCOUNT', acc);
    return a;
  }

  hold(id: string): Hold {
    const h = this.findHold(id);
    if (!h) throw new LedgerError('NO_HOLD', id);
    return h;
  }

  balance(acc: string, asset: string): bigint {
    this.account(acc);
    return this.readBalance(acc, asset);
  }

  /** Sum of what is left of the holds on one asset. */
  held(acc: string, asset: string): bigint {
    this.account(acc);
    return this.readHeld(acc, asset);
  }

  /** Balance minus holds. External accounts have no limit, so asking is a mistake. */
  available(acc: string, asset: string): bigint {
    if (this.account(acc).kind === 'external') {
      throw new LedgerError('BAD_ACCOUNT', `${acc} is external and has no available amount`);
    }
    return this.readBalance(acc, asset) - this.readHeld(acc, asset);
  }

  /** What is left of a hold; 0 when it is finished. */
  holdLeft(id: string): bigint {
    return this.findHold(id)?.left ?? 0n;
  }

  /** The lots of a good with a balance: no lot first, then from the oldest, then named lots. */
  lots(acc: string, good: string): LotInfo[] {
    this.account(acc);
    return this.readLots(acc, good).map((asset) => {
      const balance = this.readBalance(acc, asset);
      const held = this.readHeld(acc, asset);
      return { asset, balance, held, available: balance - held };
    });
  }

  /** Balance of a good over all lots. */
  goodBalance(acc: string, good: string): bigint {
    this.account(acc);
    return this.readLots(acc, good).reduce((sum, asset) => sum + this.readBalance(acc, asset), 0n);
  }

  /** Available amount of a good over all lots. */
  goodAvailable(acc: string, good: string): bigint {
    this.account(acc);
    return this.readLots(acc, good).reduce((sum, asset) => sum + this.available(acc, asset), 0n);
  }
}

/** What the operations write to. Not exported from the package. */
export abstract class LedgerStore extends LedgerView {
  abstract addAccount(acc: string, account: Account): void;
  protected abstract writeBalance(acc: string, asset: string, amount: bigint): void;
  protected abstract writeHeld(acc: string, asset: string, amount: bigint): void;
  /** Null removes the hold. */
  protected abstract writeHold(id: string, hold: Hold | null): void;

  addToBalance(acc: string, asset: string, delta: bigint): void {
    this.writeBalance(acc, asset, this.readBalance(acc, asset) + delta);
  }

  /** Adds or replaces a hold, or removes it (null). The index of held amounts follows. */
  setHold(id: string, next: Hold | null): void {
    const before = this.findHold(id);
    const at = next ?? before;
    if (!at) return;
    const delta = (next?.left ?? 0n) - (before?.left ?? 0n);
    if (delta !== 0n) this.writeHeld(at.acc, at.asset, this.readHeld(at.acc, at.asset) + delta);
    this.writeHold(id, next);
  }
}

/** The real state together with its indexes. */
export class StateStore extends LedgerStore {
  private readonly state: LedgerState;
  private readonly derived: LedgerDerived;

  constructor(state: LedgerState, derived: LedgerDerived) {
    super();
    this.state = state;
    this.derived = derived;
  }

  findAccount(acc: string): Account | undefined {
    return own(this.state.accounts, acc);
  }

  accountOf(owner: string): string | undefined {
    return this.derived.accountByOwner.get(owner);
  }

  findHold(id: string): Hold | undefined {
    return own(this.state.holds, id);
  }

  holders(asset: string): number {
    return this.derived.holders.get(asset) ?? 0;
  }

  protected readBalance(acc: string, asset: string): bigint {
    return own(own(this.state.balances, acc), asset) ?? 0n;
  }

  protected readHeld(acc: string, asset: string): bigint {
    return this.derived.held.get(acc)?.get(asset) ?? 0n;
  }

  protected readLots(acc: string, good: string): readonly string[] {
    return this.derived.lots.get(acc)?.get(good) ?? [];
  }

  addAccount(acc: string, account: Account): void {
    this.state.accounts[acc] = account;
    if (account.owner !== null) this.derived.accountByOwner.set(account.owner, acc);
  }

  protected writeBalance(acc: string, asset: string, amount: bigint): void {
    const { balances } = this.state;
    const assets = own(balances, acc);
    const had = assets !== undefined && Object.hasOwn(assets, asset);
    if (amount !== 0n) {
      (assets ?? (balances[acc] = {}))[asset] = amount;
      if (!had) this.addLot(acc, asset);
    } else if (had) {
      delete assets[asset];
      this.removeLot(acc, asset);
      if (!this.derived.lots.has(acc)) delete balances[acc]; // that was the last asset
    }
  }

  private addHolder(acc: string, asset: string, n: 1 | -1): void {
    if (this.account(acc).kind === 'external') return;
    const count = this.holders(asset) + n;
    if (count > 0) this.derived.holders.set(asset, count);
    else this.derived.holders.delete(asset);
  }

  private addLot(acc: string, asset: string): void {
    this.addHolder(acc, asset, 1);
    const lots = inner(this.derived.lots, acc);
    const list = lots.get(goodOf(asset));
    if (!list) {
      lots.set(goodOf(asset), [asset]);
      return;
    }
    let i = list.length; // new lots are usually the youngest
    while (i > 0 && compareAsset(list[i - 1] as string, asset) > 0) i--;
    list.splice(i, 0, asset);
  }

  private removeLot(acc: string, asset: string): void {
    this.addHolder(acc, asset, -1);
    const lots = inner(this.derived.lots, acc);
    const rest = (lots.get(goodOf(asset)) ?? []).filter((x) => x !== asset);
    if (rest.length > 0) lots.set(goodOf(asset), rest);
    else lots.delete(goodOf(asset));
    if (lots.size === 0) this.derived.lots.delete(acc);
  }

  protected writeHeld(acc: string, asset: string, amount: bigint): void {
    const held = inner(this.derived.held, acc);
    if (amount !== 0n) held.set(asset, amount);
    else held.delete(asset);
    if (held.size === 0) this.derived.held.delete(acc);
  }

  protected writeHold(id: string, hold: Hold | null): void {
    if (hold) this.state.holds[id] = hold;
    else delete this.state.holds[id];
  }
}

/** Keeps only what differs from `base`, which it never changes. */
export class OverlayStore extends LedgerStore {
  private readonly base: LedgerView;
  private readonly accounts = new Map<string, Account>();
  private readonly owners = new Map<string, string>();
  private readonly balances = new Map<string, Map<string, bigint>>();
  private readonly heldAmounts = new Map<string, Map<string, bigint>>();
  private readonly holds = new Map<string, Hold | null>();

  constructor(base: LedgerView) {
    super();
    this.base = base;
  }

  findAccount(acc: string): Account | undefined {
    return this.accounts.get(acc) ?? this.base.findAccount(acc);
  }

  accountOf(owner: string): string | undefined {
    return this.owners.get(owner) ?? this.base.accountOf(owner);
  }

  findHold(id: string): Hold | undefined {
    const h = this.holds.get(id);
    return h === undefined ? this.base.findHold(id) : (h ?? undefined);
  }

  holders(asset: string): number {
    let n = this.base.holders(asset);
    for (const [acc, changed] of this.balances) {
      const amount = changed.get(asset);
      if (amount === undefined || this.account(acc).kind === 'external') continue;
      const before = this.inBase(acc) ? this.base.balance(acc, asset) : 0n;
      n += (amount === 0n ? 0 : 1) - (before === 0n ? 0 : 1);
    }
    return n;
  }

  protected readBalance(acc: string, asset: string): bigint {
    return this.balances.get(acc)?.get(asset) ?? (this.inBase(acc) ? this.base.balance(acc, asset) : 0n);
  }

  protected readHeld(acc: string, asset: string): bigint {
    return this.heldAmounts.get(acc)?.get(asset) ?? (this.inBase(acc) ? this.base.held(acc, asset) : 0n);
  }

  protected readLots(acc: string, good: string): readonly string[] {
    const base = this.inBase(acc) ? this.base.lots(acc, good).map((l) => l.asset) : [];
    const changed = this.balances.get(acc);
    if (!changed) return base;
    const names = new Set(base);
    for (const [asset, amount] of changed) {
      if (goodOf(asset) !== good) continue;
      if (amount === 0n) names.delete(asset);
      else names.add(asset);
    }
    return [...names].sort(compareAsset);
  }

  private inBase(acc: string): boolean {
    return this.base.findAccount(acc) !== undefined;
  }

  addAccount(acc: string, account: Account): void {
    this.accounts.set(acc, account);
    if (account.owner !== null) this.owners.set(account.owner, acc);
  }

  protected writeBalance(acc: string, asset: string, amount: bigint): void {
    inner(this.balances, acc).set(asset, amount);
  }

  protected writeHeld(acc: string, asset: string, amount: bigint): void {
    inner(this.heldAmounts, acc).set(asset, amount);
  }

  protected writeHold(id: string, hold: Hold | null): void {
    this.holds.set(id, hold);
  }

  /** Moves the differences into another overlay (its base). */
  protected mergeInto(target: OverlayStore): void {
    for (const [acc, a] of this.accounts) target.addAccount(acc, a);
    for (const [acc, m] of this.balances) for (const [asset, v] of m) target.writeBalance(acc, asset, v);
    for (const [acc, m] of this.heldAmounts) for (const [asset, v] of m) target.writeHeld(acc, asset, v);
    for (const [id, h] of this.holds) target.writeHold(id, h);
  }

  /** Runs `change` on a further overlay and keeps the result only if it does not throw. */
  attempt(change: (store: LedgerStore) => void): void {
    const next = new OverlayStore(this);
    change(next);
    next.mergeInto(this);
  }
}
