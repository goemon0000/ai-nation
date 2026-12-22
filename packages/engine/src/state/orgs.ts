// Businesses: every event that changes them (slice in kernel/slices/orgs.ts).
import type { EventEnvelope } from '@ai-nation/core';
import { EXT, NAT, type LedgerOp } from '@ai-nation/ledger';
import type { CommonData } from '../kernel/apply.ts';
import type { Ctx, StateModule } from '../kernel/module.ts';
import type { Org, OrgKind } from '../kernel/slices/orgs.ts';
import type { ShardState } from '../kernel/state.ts';

type OrgFounded = Pick<Org, 'id' | 'name' | 'kind' | 'acc'>;
interface ManagerSeen { org_id: string; manager: string; uptime_ms: number }
interface ManagerTraded { org_id: string; manager: string; market: string; minute: number }
interface OrgEndowed { org_id: string; shares: Record<string, number> }

const data = <T>(event: EventEnvelope): T & CommonData => event.data as T & CommonData;

export const orgs: StateModule<'orgs'> = {
  slice: 'orgs',
  appliers: {
    'org.founded@1': (own, event) => {
      const { id, name, kind, acc } = data<OrgFounded>(event);
      if (own.orgs[id]) throw new Error(`${id} exists already`);
      own.orgs[id] = {
        id,
        name,
        kind,
        acc,
        status: 'active',
        manager: null,
        shares: {},
        payout_bp: null,
        payout_next_bp: null,
        manager_pay_cap: null,
        payees: {},
        approvals: [],
        manager_seen_ms: 0,
        dismissal_rest: null,
        broke_since_day: null,
      };
    },
    'org.endowed@1': (own, event) => {
      const { org_id, shares } = data<OrgEndowed>(event);
      const org = own.orgs[org_id];
      if (!org) throw new Error(`there is no ${org_id}`);
      if (Object.keys(org.shares).length) throw new Error(`${org_id} has shares already`);
      org.shares = { ...shares };
      org.payees = { ...shares };
    },
    'org.manager_seen@1': (own, event) => {
      const { org_id, manager, uptime_ms } = data<ManagerSeen>(event);
      const org = own.orgs[org_id];
      if (org?.manager !== manager) throw new Error(`${manager} does not manage ${org_id}`);
      org.manager_seen_ms = uptime_ms;
    },
    // For the owners to read.
    'org.manager_traded@1': () => {},
  },
  derive: () => null,
  invariants: (state) => Object.entries(state.orgs.orgs).flatMap(([id, org]) => brokenOrg(state, id, org)),
};

function brokenOrg({ people, gov, ledger, progress }: Readonly<ShardState>, id: string, org: Org): string[] {
  const out: string[] = [];
  if (org.id !== id) out.push(`orgs: ${org.id} is stored as ${id}`);
  if (ledger.accounts[org.acc]?.owner !== id) out.push(`orgs: ${org.acc} is not the account of ${id}`);
  if (Object.keys(org.shares).length === 0) out.push(`orgs: nobody has shares of ${id}`);
  if (org.manager !== null && !people.persons[org.manager]) out.push(`orgs: ${org.manager} manages ${id}, but does not exist`);
  if (org.manager_seen_ms > progress.uptime_ms) out.push(`orgs: the manager of ${id} acts in the future`);
  for (const { person, hourly_wage } of org.approvals) {
    if (hourly_wage < 1n || (person !== null && !people.persons[person])) out.push(`orgs: ${id} has a bad approval of ${hourly_wage}`);
  }
  for (const [what, roll] of [['shares', org.shares], ['payees', org.payees]] as const) {
    for (const [holder, n] of Object.entries(roll)) {
      if (!Number.isSafeInteger(n) || n < 1) out.push(`orgs: ${holder} has ${n} in the ${what} of ${id}`);
      if (!people.persons[holder] && gov.town?.id !== holder) out.push(`orgs: ${holder}, in the ${what} of ${id}, does not exist`);
    }
  }
  return out;
}

/** A business with an empty account. `endowOrg` must follow in the same transaction: no business without shares. */
export function foundOrg(ctx: Ctx, kind: OrgKind, name: string): string {
  const id = ctx.peek('org');
  const acc = ctx.peek('acc');
  ctx.emit({
    type: 'org.founded@1',
    visibility: 'public',
    data: { id, name, kind, acc } satisfies OrgFounded,
    ledger: [{ op: 'open', acc, owner: id, kind: 'entity' }],
    alloc: [id, acc],
  });
  return id;
}

/** The manager has just acted for the business: the time without one starts anew. Nothing to do for a person or the town. */
export function managerSeen(ctx: Ctx, owner: string): void {
  const org = ctx.state.orgs.orgs[owner];
  const { uptime_ms } = ctx.state.progress;
  if (!org || org.manager === null || org.manager_seen_ms === uptime_ms) return;
  ctx.emit({
    type: 'org.manager_seen@1',
    visibility: `org:${owner}`,
    data: { org_id: owner, manager: org.manager, uptime_ms } satisfies ManagerSeen,
  });
}

/**
 * The owners hear of it when the manager and the business both had fills in one auction (organizations.md
 * §6). Only that it happened: how much the manager traded is not for them to see.
 */
export function tellOfManagerTrades(ctx: Ctx, market: string, traders: ReadonlySet<string>): void {
  for (const org_id of traders) {
    const manager = ctx.state.orgs.orgs[org_id]?.manager;
    if (!manager || !traders.has(manager)) continue;
    ctx.emit({
      type: 'org.manager_traded@1',
      visibility: `org:${org_id}`,
      data: { org_id, manager, market, minute: ctx.now } satisfies ManagerTraded,
    });
  }
}

/** What a business has at the genesis; amounts in decimal, assets as in the ledger. */
export interface Endowment {
  nat: string;
  goods: readonly { asset: string; amount: string }[];
  /** Holder -> number of shares. */
  shares: Record<string, number>;
}

/** New money and goods, and the first list of shares. For the genesis only. An event of its own: only the business may see it. */
export function endowOrg(ctx: Ctx, org_id: string, { nat, goods, shares }: Endowment): void {
  const acc = ctx.state.orgs.orgs[org_id]?.acc;
  if (acc === undefined) throw new Error(`there is no ${org_id}`);
  const give = (asset: string, amount: string, from: string): LedgerOp[] =>
    amount === '0' ? [] : [{ op: 'post', asset, legs: [[from, `-${amount}`], [acc, amount]] }];
  ctx.emit({
    type: 'org.endowed@1',
    visibility: `org:${org_id}`,
    data: { org_id, shares } satisfies OrgEndowed,
    ledger: [...give(NAT, nat, EXT.issue), ...goods.flatMap((g) => give(g.asset, g.amount, EXT.produce))],
  });
}
