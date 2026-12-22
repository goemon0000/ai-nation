// Businesses: every event that changes them (slice in kernel/slices/orgs.ts).
import type { EventEnvelope } from '@ai-nation/core';
import { EXT, NAT, type LedgerOp } from '@ai-nation/ledger';
import type { CommonData } from '../kernel/apply.ts';
import type { Ctx, StateModule } from '../kernel/module.ts';
import type { Org, OrgKind } from '../kernel/slices/orgs.ts';
import type { ShardState } from '../kernel/state.ts';

type OrgFounded = Pick<Org, 'id' | 'name' | 'kind' | 'acc'>;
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
  },
  derive: () => null,
  invariants: (state) => Object.entries(state.orgs.orgs).flatMap(([id, org]) => brokenOrg(state, id, org)),
};

function brokenOrg({ people, gov, ledger }: Readonly<ShardState>, id: string, org: Org): string[] {
  const out: string[] = [];
  if (org.id !== id) out.push(`orgs: ${org.id} is stored as ${id}`);
  if (ledger.accounts[org.acc]?.owner !== id) out.push(`orgs: ${org.acc} is not the account of ${id}`);
  if (Object.keys(org.shares).length === 0) out.push(`orgs: nobody has shares of ${id}`);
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
