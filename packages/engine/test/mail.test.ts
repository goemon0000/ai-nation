// 区画をまたぐ便（engine.md §5）。便を足す口は runtime にまだ無いので、試験だけのコマンドで通す。
import { canonicalJson, encodeState, stateHash, type CommandEnvelope, type EventEnvelope } from '@ai-nation/core';
import { EXT, NAT, TRANSIT, type LedgerOp } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { genesis, GenesisBody } from '../src/flows/genesis.ts';
import { needs } from '../src/flows/needs.ts';
import {
  brokenInvariants,
  createRuntime,
  letterOf,
  OWNERLESS,
  PENDING,
  processNext,
  restoreRuntime,
  takeMail,
  type EngineInput,
  type EngineTransaction,
  type Runtime,
  type ShardState,
} from '../src/index.ts';
import { accept, defineCommand, refuse, type Ctx, type Flow } from '../src/kernel/module.ts';
import { buildRegistry } from '../src/kernel/registry.ts';
import { acceptMail, mail, sendMail, type LetterBody, type MailKinds } from '../src/state/mail.ts';
import { people } from '../src/state/people.ts';
import { acc, crashEverywhere, genesisBody, options, per, replayOnly, run, Script } from './harness.ts';

/** 試験の中だけの種類。gift = 送り先の人物の口座へ、hello = 中身だけ、lost = 受け取り忘れる不具合。 */
const KINDS: MailKinds = {
  gift: {
    check: (ctx, { parcel }) => (!parcel ? 'empty' : ctx.state.people.persons[parcel.to] ? null : 'nobody'),
    run: (ctx, letter) => acceptMail(ctx, letter, ctx.state.people.persons[letter.parcel?.to ?? '']?.acc ?? null),
  },
  hello: { check: () => null, run: (ctx, letter) => acceptMail(ctx, letter, null) },
  lost: { check: () => null, run: () => {} },
  no_account: { check: () => null, run: (ctx, letter) => acceptMail(ctx, letter, null) },
};

const Any = Type.Record(Type.String(), Type.Unknown());
const act = (run: (ctx: Ctx, payload: any) => void) =>
  defineCommand(Any, { budget: 'action', check: () => accept(null), run: (ctx, _, cmd) => run(ctx, cmd.payload) });
const postman: Flow = {
  name: 'postman',
  occurrences: {},
  commands: {
    'test.take': act((ctx, p) => takeMail(ctx, p, KINDS)),
    'test.send': defineCommand(Any, {
      budget: 'action',
      check: (ctx, { payload }) => {
        const p = (payload as unknown as LetterBody).parcel;
        const enough = !p || ctx.ledger.available(p.from_acc, p.asset) >= BigInt(p.amount);
        return enough ? accept(null) : refuse('INSUFFICIENT_FUNDS', 'not enough');
      },
      run: (ctx, _, { payload }) => void sendMail(ctx, payload as any),
    }),
    /** 事業体・町の口座。持ち主の区分がまだ無いので台帳にだけ作る。 */
    'test.open': act((ctx, p) => {
      const id = ctx.peek('acc');
      const ledger: LedgerOp[] = [
        { op: 'open', acc: id, owner: p.owner, kind: 'entity' },
        { op: 'post', asset: NAT, legs: [[EXT.issue, '-500'], [id, '500']] },
      ];
      ctx.emit({ type: 'test.noted@1', visibility: 'admin', data: {}, alloc: [id], ledger });
    }),
  },
};
const opt = options({
  registry: buildRegistry({
    modules: [{ ...people, appliers: { ...people.appliers, 'test.noted@1': () => {} } }, mail],
    flows: [needs, postman],
    genesis,
    mail: (ctx, input) => takeMail(ctx, input, KINDS),
    genesisBody: GenesisBody,
    pending: PENDING,
    ownerless: OWNERLESS.filter((s) => s !== 'mail'),
  }),
});

const PEOPLE = [{ nat: '1000', goods: { bread: 5, wheat: 10 } }, { nat: '1000' }, { nat: '0' }];
const parcel = (asset: string, amount: string, to = 'per_10002', from = 1) => ({ asset, amount, from_acc: acc(from), to });
const gift = (amount: string, more: Partial<LetterBody> & { to?: string; asset?: string; from?: number } = {}) => ({
  to_shard: 'shd_2',
  kind: more.kind ?? 'gift',
  body: more.body ?? null,
  parcel: parcel(more.asset ?? NAT, amount, more.to, more.from),
});
const hello = { to_shard: 'shd_2', kind: 'hello', body: { text: 'hi' } };
const receipt = (no: number, more: Record<string, unknown> = {}) => ({
  kind: 'receipt',
  body: { mail_id: `shd_1:shd_2:${no}`, asset: NAT, amount: '300', result: 'delivered', ...more },
});
const rejected = (no: number) => receipt(no, { result: 'rejected', reason: 'nobody' });

/** 区画 1。`send` は人物 1、`take` は人物 3（1 日の行動の数を分ける）。 */
class One extends Script {
  constructor() {
    super(PEOPLE);
    this.advance(5);
  }
  send(letter: unknown): this {
    return this.command(1, 'test.send', letter);
  }
  take(no: number, body: unknown, from = 'shd_2', to = 'shd_1'): this {
    this.inputs.push({ input_no: this.inputs.length + 1, game_time: this.now, kind: 'mail', mail_id: `${from}:${to}:${no}`, body });
    return this;
  }
  run() {
    return run(this.inputs, opt);
  }
}
const one = () => new One();
const has = (rt: Runtime, account: string, asset: string = NAT): bigint => rt.state.ledger.balances[account]?.[asset] ?? 0n;
/** コマンドの跡（行動の数・進行）を除いた状態。 */
const world = (state: ShardState): string => canonicalJson(JSON.parse(encodeState({ ...state, progress: null, quota: null })));
const mailEvents = (events: readonly EventEnvelope[]) => events.filter((e) => e.type.startsWith('mail.'));
const last = <T>(list: readonly T[]): T => list[list.length - 1] as T;

describe('sending', () => {
  it('moves the parcel into transit and waits for the answer', () => {
    const { rt, events } = one().send(gift('300')).run();
    const [sent] = mailEvents(events);
    expect(sent).toMatchObject({
      type: 'mail.sent@1',
      visibility: `self:${per(1)}`,
      data: {
        mail_id: 'shd_1:shd_2:1',
        to_shard: 'shd_2',
        kind: 'gift',
        parcel: { asset: NAT, amount: '300', from_acc: acc(1), to: 'per_10002' },
        ledger: [{ op: 'post', asset: NAT, legs: [[acc(1), '-300'], [TRANSIT, '300']] }],
      },
    });
    expect([has(rt, acc(1)), has(rt, TRANSIT)]).toEqual([700n, 300n]);
    expect(rt.state.mail).toEqual({
      waiting: {
        'shd_1:shd_2:1': { id: 'shd_1:shd_2:1', to_shard: 'shd_2', no: 1, kind: 'gift', asset: NAT, amount: 300n, from_acc: acc(1), to: 'per_10002', sent_at: 5 },
      },
      next_no: { shd_2: 2 },
      received: {},
    });
  });

  it('numbers the letters to each shard without gaps, with and without a parcel', () => {
    const { rt, events } = one().send(hello).send(gift('1')).send({ ...hello, to_shard: 'shd_3' }).send(hello).run();
    expect(mailEvents(events).map((e) => e.data.mail_id)).toEqual(['shd_1:shd_2:1', 'shd_1:shd_2:2', 'shd_1:shd_3:1', 'shd_1:shd_2:3']);
    expect(rt.state.mail.next_no).toEqual({ shd_2: 4, shd_3: 2 });
    expect(Object.keys(rt.state.mail.waiting)).toEqual(['shd_1:shd_2:2']);
    expect(mailEvents(events)[0]?.visibility).toBe('admin');
  });

  it('gives the carrier exactly what the other shard reads', () => {
    const { events } = one().send(gift('3', { body: { a: [1] } })).send(hello).run();
    expect(events.map(letterOf).filter((l) => l !== null)).toEqual([
      { to_shard: 'shd_2', mail_id: 'shd_1:shd_2:1', body: { kind: 'gift', body: { a: [1] }, parcel: parcel(NAT, '3') } },
      { to_shard: 'shd_2', mail_id: 'shd_1:shd_2:2', body: { kind: 'hello', body: { text: 'hi' } } },
    ]);
  });

  it('shows the parcel of an organization or the town to its own people', () => {
    const { events } = one()
      .command(1, 'test.open', { owner: 'org_10001' })
      .command(1, 'test.open', { owner: 'gov_10001' })
      .send(gift('5', { from: 4 }))
      .send(gift('5', { from: 5 }))
      .run();
    expect(mailEvents(events).map((e) => e.visibility)).toEqual(['org:org_10001', 'gov:gov_10001']);
  });

  it('changes nothing when the command is refused', () => {
    const before = one().run();
    const after = one().send(gift('1001')).run();
    expect(after.results[0]).toMatchObject({ status: 'rejected', error: { code: 'INSUFFICIENT_FUNDS' } });
    expect(world(after.rt.state)).toBe(world(before.rt.state));
  });

  it('stops on what the other shard could never read', () => {
    const sending = (letter: unknown) => () => one().send(letter).run();
    expect(sending({ ...hello, to_shard: 'shd_1' })).toThrow('cannot go to shd_1');
    expect(sending({ ...hello, to_shard: 'shd_0' })).toThrow('bad mail id');
    expect(sending({ ...hello, to_shard: 'shd_2:3' })).toThrow('bad mail id');
    expect(sending({ ...hello, kind: 'Hello' })).toThrow('bad letter at /kind');
    expect(sending({ ...hello, kind: 'receipt' })).toThrow('only acceptMail and rejectMail');
    expect(sending({ ...hello, more: 1 })).toThrow('bad letter at /more');
    expect(sending({ ...hello, parcel: { ...parcel(NAT, '1'), to: 'town' } })).toThrow('bad letter at /parcel/to');
  });
});

describe('receiving', () => {
  const incoming = (more: Partial<LetterBody> = {}): LetterBody => ({
    kind: 'gift',
    body: null,
    parcel: { asset: NAT, amount: '40', from_acc: 'acc_10002', to: per(2) },
    ...more,
  });

  it('books the parcel and answers in the same transaction', () => {
    const { rt, txs } = one().take(1, incoming()).run();
    const [delivered, answer] = last(txs).events;
    expect(delivered).toMatchObject({
      type: 'mail.delivered@1',
      visibility: `self:${per(2)}`,
      data: {
        mail_id: 'shd_2:shd_1:1',
        kind: 'gift',
        arrived_at: 5,
        ledger: [{ op: 'post', asset: NAT, legs: [[EXT.clearing, '-40'], [acc(2), '40']] }],
      },
    });
    expect(answer).toMatchObject({ type: 'mail.sent@1', visibility: 'admin' });
    expect(answer?.data).toEqual({
      mail_id: 'shd_1:shd_2:1',
      to_shard: 'shd_2',
      kind: 'receipt',
      body: { mail_id: 'shd_2:shd_1:1', result: 'delivered', asset: NAT, amount: '40' },
    });
    expect([has(rt, acc(2)), has(rt, EXT.clearing)]).toEqual([1040n, -40n]);
    expect(rt.state.mail).toEqual({ waiting: {}, next_no: { shd_2: 2 }, received: { shd_2: 1 } });
  });

  it('refuses a kind that nobody knows, and says so to the sender', () => {
    // 'constructor' は、種類の表の側に無いのに JavaScript の物には在る名前
    for (const kind of ['migration', 'constructor']) {
      const before = one().run().rt.state;
      const { rt, txs } = one().take(1, incoming({ kind })).run();
      const [refusal, answer] = last(txs).events;
      expect(refusal).toMatchObject({ type: 'mail.rejected@1', visibility: 'admin' });
      expect(refusal?.data).toEqual({ mail_id: 'shd_2:shd_1:1', kind, arrived_at: 5, reason: 'unknown_kind' });
      expect(answer?.data.body).toEqual({ mail_id: 'shd_2:shd_1:1', result: 'rejected', reason: 'unknown_kind', asset: NAT, amount: '40' });
      // 連番のほかは何も変わらない
      expect(world({ ...rt.state, mail: before.mail })).toBe(world(before));
      expect(rt.state.mail).toEqual({ waiting: {}, next_no: { shd_2: 2 }, received: { shd_2: 1 } });
    }
  });

  it('refuses with the reason of the flow', () => {
    const { rt, txs } = one().take(1, incoming({ parcel: { asset: NAT, amount: '40', from_acc: 'acc_10002', to: per(9) } })).run();
    expect(last(txs).events.slice(0, 2).map((e) => e.data)).toMatchObject([{ reason: 'nobody' }, { body: { result: 'rejected', reason: 'nobody' } }]);
    expect(has(rt, EXT.clearing)).toBe(0n);
  });

  it('answers only letters with a parcel', () => {
    const { events, rt } = one().take(1, { kind: 'hello', body: 1 }).take(2, { kind: 'mystery', body: 1 }).run();
    expect(mailEvents(events).map((e) => [e.type, e.visibility])).toEqual([['mail.delivered@1', 'admin'], ['mail.rejected@1', 'admin']]);
    expect(rt.state.mail).toEqual({ waiting: {}, next_no: {}, received: { shd_2: 2 } });
  });

  it('counts the letters of each shard for itself', () => {
    const { rt } = one().take(1, incoming()).take(1, incoming(), 'shd_3').take(2, incoming()).run();
    expect(rt.state.mail.received).toEqual({ shd_2: 2, shd_3: 1 });
    expect(rt.state.mail.next_no).toEqual({ shd_2: 3, shd_3: 2 });
  });

  it('stops on a gap, a second copy and a letter for somebody else', () => {
    expect(() => one().take(2, incoming()).run()).toThrow('number 1 comes next');
    expect(() => one().take(1, incoming()).take(3, incoming()).run()).toThrow('number 2 comes next');
    expect(() => one().take(1, incoming()).take(1, incoming()).run()).toThrow('number 2 comes next');
    expect(() => one().take(2, { kind: 'mystery', body: 1 }).run()).toThrow('number 1 comes next');
    expect(() => one().take(1, incoming(), 'shd_2', 'shd_3').run()).toThrow('is not for shd_1');
    expect(() => one().take(1, incoming(), 'shd_1', 'shd_1').run()).toThrow('is not for shd_1');
  });

  it('stops on a bad shape and on a flow that loses the letter or its parcel', () => {
    expect(() => one().take(1, { kind: 'gift' }).run()).toThrow('bad letter at /body');
    expect(() => one().take(1, incoming({ parcel: { ...parcel(NAT, '1'), amount: '-1' } })).run()).toThrow('bad letter at /parcel/amount');
    expect(() => one().take(1, incoming({ kind: 'lost' })).run()).toThrow('nobody took the letter');
    expect(() => one().take(1, incoming({ kind: 'no_account' })).run()).toThrow('go together');
  });
});

describe('settling', () => {
  it('lets a delivered parcel leave the shard', () => {
    const { rt, txs } = one().send(gift('300')).take(1, receipt(1)).run();
    expect(mailEvents(last(txs).events)).toMatchObject([
      { type: 'mail.delivered@1', visibility: 'admin', data: { mail_id: 'shd_2:shd_1:1', kind: 'receipt' } },
      { type: 'mail.settled@1', visibility: `self:${per(1)}`, data: { mail_id: 'shd_1:shd_2:1', receipt_id: 'shd_2:shd_1:1' } },
    ]);
    expect([has(rt, acc(1)), has(rt, TRANSIT), has(rt, EXT.clearing)]).toEqual([700n, 0n, 300n]);
    // receipt への receipt は出さない
    expect(rt.state.mail).toEqual({ waiting: {}, next_no: { shd_2: 2 }, received: { shd_2: 1 } });
  });

  it('gives a refused parcel back', () => {
    const { rt, txs } = one().send(gift('300')).take(1, rejected(1)).run();
    expect(last(txs).events[1]).toMatchObject({
      type: 'mail.returned@1',
      visibility: `self:${per(1)}`,
      data: { mail_id: 'shd_1:shd_2:1', receipt_id: 'shd_2:shd_1:1', reason: 'nobody' },
    });
    expect([has(rt, acc(1)), has(rt, TRANSIT), has(rt, EXT.clearing)]).toEqual([1000n, 0n, 0n]);
    expect(rt.state.mail.waiting).toEqual({});
  });

  it('takes the answers in any order', () => {
    const { rt } = one().send(gift('300')).send(gift('300')).take(1, receipt(2)).take(2, rejected(1)).run();
    expect([has(rt, acc(1)), has(rt, TRANSIT), has(rt, EXT.clearing)]).toEqual([700n, 0n, 300n]);
  });

  it('stops on an answer that does not agree with what was sent', () => {
    const answered = (body: unknown, from = 'shd_2') => () => one().send(hello).send(gift('300')).take(1, body, from).run();
    expect(answered(receipt(2))).not.toThrow();
    expect(answered(receipt(3))).toThrow('shd_1:shd_2:3 does not wait for an answer');
    expect(answered(receipt(1))).toThrow('shd_1:shd_2:1 does not wait for an answer'); // 資産の無い便
    expect(answered(receipt(2, { amount: '299' }))).toThrow('does not agree');
    expect(answered(receipt(2, { asset: 'wheat' }))).toThrow('does not agree');
    expect(answered(receipt(2), 'shd_3')).toThrow('does not agree');
    expect(answered(receipt(2, { result: 'rejected' }))).toThrow('bad receipt'); // 理由が無い
    expect(answered(receipt(2, { result: 'maybe' }))).toThrow('bad receipt');
    expect(() => one().send(gift('300')).take(1, receipt(1)).take(2, rejected(1)).run()).toThrow('does not wait for an answer');
  });

  it('gives the parcel to the town when the sender is gone', () => {
    // 人物を消すイベントも町を作るイベントもまだ無いので、状態を直に変える（検査は止める）
    const s = one().send(gift('300'));
    const waiting = (change: (state: ShardState) => void) => {
      const off = { ...opt, checks: 'off' as const };
      const { rt } = run(s.inputs, off);
      change(rt.state);
      return () => run(one().send(gift('300')).take(1, rejected(1)).inputs.slice(s.inputs.length), off, rt);
    };
    const gone = (state: ShardState): void => void delete state.people.persons[per(1)];
    const town = (state: ShardState): void => void (state.gov.town = { id: 'gov_10001', name: 'T', acc: acc(2) });
    expect(waiting(gone)).toThrow('there is no town');
    const { rt, events } = waiting((state) => (gone(state), town(state)))();
    expect([has(rt, acc(1)), has(rt, acc(2)), has(rt, TRANSIT)]).toEqual([700n, 1300n, 0n]);
    expect(events.find((e) => e.type === 'mail.returned@1')?.visibility).toBe(`self:${per(2)}`);
    // 本人が居れば町へは行かない
    expect(has(waiting(town)().rt, acc(1))).toBe(1000n);
  });

  it('gives the parcel back to an organization and to the town itself', () => {
    const off = { ...opt, checks: 'off' as const };
    for (const owner of ['org_10001', 'gov_10001']) {
      const sent = () => one().command(1, 'test.open', { owner }).send(gift('300', { from: 4 }));
      const { rt } = run(sent().inputs, off);
      if (owner === 'org_10001') rt.state.orgs.orgs[owner] = { id: owner, acc: acc(4) } as never;
      rt.state.gov.town = { id: 'gov_10001', name: 'T', acc: owner === 'gov_10001' ? acc(4) : acc(2) };
      run(sent().take(1, rejected(1)).inputs.slice(sent().inputs.length), off, rt);
      expect(has(rt, acc(4))).toBe(500n);
    }
  });
});

describe('invariants', () => {
  const broken = (change: (state: ShardState) => void): string => {
    const { rt } = one().send(gift('300')).send(gift('2', { asset: 'wheat' })).take(1, { kind: 'hello', body: 1 }).run();
    expect(brokenInvariants(rt)).toEqual([]);
    change(rt.state);
    return brokenInvariants(rt).filter((b) => b.startsWith('mail:')).join('\n');
  };
  const first = (state: ShardState) => state.mail.waiting['shd_1:shd_2:1'] as NonNullable<ShardState['mail']['waiting'][string]>;

  it('transit holds exactly what the waiting letters carry', () => {
    expect(broken((s) => void (first(s).amount = 299n))).toBe('mail: 300 NAT in transit, but 299 in letters');
    expect(broken((s) => void delete s.mail.waiting['shd_1:shd_2:2'])).toBe('mail: 2 wheat in transit, but 0 in letters');
    expect(broken((s) => void delete s.ledger.balances[TRANSIT]?.[NAT])).toBe('mail: 0 NAT in transit, but 300 in letters');
  });

  it('letters and numbers belong together', () => {
    expect(broken((s) => void (first(s).id = 'shd_1:shd_2:7'))).toContain('is stored as');
    expect(broken((s) => void (first(s).no = 7))).toContain('is stored as');
    expect(broken((s) => void (first(s).to_shard = 'shd_3'))).toContain('is stored as');
    expect(broken((s) => void (s.mail.next_no.shd_2 = 2))).toBe('mail: shd_1:shd_2:2 waits, but was never sent');
    expect(broken((s) => void (first(s).amount = 0n))).toContain('carries 0');
    expect(broken((s) => void (first(s).from_acc = EXT.issue))).toContain('comes from ext:issue');
    expect(broken((s) => void (s.mail.next_no.shd_3 = 1))).toBe('mail: the next number for shd_3 is 1');
    expect(broken((s) => void (s.mail.received.shd_2 = 0))).toBe('mail: the last number of shd_2 is 0');
    expect(broken((s) => void (s.mail.received.shd_1 = 1))).toBe('mail: the last number of shd_1 is 1');
    expect(broken((s) => void (s.mail.received.town = 1))).toBe('mail: the last number of town is 1');
  });

  it('stop the engine', () => {
    expect(() => {
      const { rt } = one().send(gift('300')).run();
      first(rt.state).amount = 1n;
      restoreRuntime(opt, rt.state, []);
    }).toThrow('300 NAT in transit, but 1 in letters');
  });
});

// ---- 2 つの区画 ----

/** 区画の store（入力の列と取引。止まっても残る）と、その場のランタイム（止まると消える）。 */
class Town {
  readonly inputs: EngineInput[] = [];
  readonly txs: EngineTransaction[] = [];
  rt = createRuntime(opt);
  private now = 0;
  private actions = 0;
  private advances = 0;
  readonly no: 1 | 2;
  readonly shard: string;

  constructor(no: 1 | 2) {
    this.no = no;
    this.shard = `shd_${no}`;
    this.inputs.push({ input_no: 1, game_time: 0, kind: 'genesis', body: { ...genesisBody(PEOPLE), shard_id: this.shard } });
  }
  private get next() {
    return { input_no: this.inputs.length + 1, game_time: this.now };
  }
  id(prefix: 'per' | 'acc' | 'bnd', n: number): string {
    return `${prefix}_${n}000${this.no}`;
  }
  command(person: number, type: string, payload: unknown): void {
    const envelope = { schema_version: '1', action_id: `act-${++this.actions}`, type, payload } as CommandEnvelope;
    this.inputs.push({ ...this.next, kind: 'command', binding_id: this.id('bnd', person), person_id: this.id('per', person), envelope });
  }
  advance(minutes: number): void {
    this.now += minutes;
    const body = { to: this.now, real_time: 1_000_000 + this.now * 15_000 };
    this.inputs.push({ ...this.next, kind: 'advance', advance_no: ++this.advances, body });
  }
  /** 次に要る便だけを列に入れる。2 度目と、前が抜けている物は入れない（store と運び手の仕事）。 */
  offer(letter: Letter): boolean {
    const came = this.inputs.flatMap((i) => (i.kind === 'mail' ? [i as unknown as Letter] : []));
    const from = (id: string): string => id.split(':', 1)[0] as string;
    const same = came.filter((l) => from(l.mail_id) === from(letter.mail_id));
    if (Number(letter.mail_id.split(':')[2]) !== same.length + 1) return false;
    this.inputs.push({ ...this.next, kind: 'mail', mail_id: letter.mail_id, body: letter.body });
    return true;
  }
  /** 確定した記録から読める便の全部。 */
  outbox(): Letter[] {
    const events = (JSON.parse(JSON.stringify(this.txs)) as EngineTransaction[]).flatMap((t) => t.events);
    return events.flatMap((e) => letterOf(e) ?? []);
  }
  restart(): void {
    this.rt = restoreRuntime(opt, null, JSON.parse(JSON.stringify(this.txs)) as EngineTransaction[]);
  }
}
type Letter = { mail_id: string; body: LetterBody };
type Towns = readonly [Town, Town];
type Step = (a: Town, b: Town) => void;

const ASSETS = [NAT, 'wheat', 'bread:0'];
/** 両区画を合わせた、資産ごとの合計。 */
function sums(towns: Towns, asset: string) {
  const sum = (accs: (t: Town) => string[]): bigint =>
    towns.flatMap((t) => accs(t).map((a) => has(t.rt, a, asset))).reduce((x, y) => x + y, 0n);
  const issued = -sum(() => [EXT.issue, EXT.produce]);
  const owned = sum((t) => Object.entries(t.rt.state.ledger.accounts).flatMap(([a, x]) => (x.kind === 'entity' ? [a] : [])));
  return { issued, owned, transit: sum(() => [TRANSIT]), clearing: sum(() => [EXT.clearing]) };
}
const TOTALS: Record<string, bigint> = { [NAT]: 4000n, wheat: 20n, 'bread:0': 10n };
/** どの時点でも: 発行 = 持ち主の口座 + 輸送中。 */
function conserved(towns: Towns): void {
  if (towns.some((t) => t.txs.length === 0)) return;
  for (const asset of ASSETS) {
    const { issued, owned, transit, clearing } = sums(towns, asset);
    expect(issued).toBe(TOTALS[asset]);
    expect(owned + transit + clearing).toBe(issued);
    expect(transit + clearing >= 0n).toBe(true);
  }
}

interface Crash {
  /** 両区画を通して何番目の取引で止まるか。 */
  at: number;
  /** その取引が store に入る前か、入った後か。 */
  when: 'before' | 'after';
}

/** 台本の 1 歩ごとに、両区画の入力を全部処理する。 */
function play(steps: readonly Step[], crash: Crash | null = null) {
  const towns: Towns = [new Town(1), new Town(2)];
  let count = 0;
  const work = (t: Town): void => {
    for (;;) {
      const p = t.rt.state.progress;
      const input = t.inputs[p.input_done ? p.input_no : p.input_no - 1];
      if (!input) return;
      const { tx } = processNext(t.rt, input);
      const here = ++count === crash?.at;
      if (here && crash?.when === 'before') {
        t.restart();
        continue;
      }
      t.txs.push(tx);
      if (here) t.restart();
      conserved(towns);
    }
  };
  towns.forEach(work);
  for (const step of steps) {
    step(...towns);
    towns.forEach(work);
  }
  return { towns, count };
}

/** 着く順に関係なく同じになる物: 台帳と便。 */
const settled = (towns: Towns) => towns.map((t) => ({ ledger: stateHash(t.rt.state.ledger), mail: t.rt.state.mail }));
/** 進行まで含む全部。 */
const whole = (towns: Towns) => towns.map((t) => [stateHash(t.rt.state), stateHash({ events: JSON.parse(JSON.stringify(t.txs)) })]);

const send = (t: Town, letter: object): void => t.command(1, 'test.send', letter);
const to = (from: Town, other: Town, kind: string, asset: string, amount: string, person = 2) => ({
  to_shard: other.shard,
  kind,
  body: null,
  parcel: { asset, amount, from_acc: from.id('acc', 1), to: other.id('per', person) },
});
/** 運び手: 送り元の記録を頭から読み、送り先の列へ順に渡す。何も覚えない。 */
const carry = (from: Town, other: Town): void => {
  for (const l of from.outbox()) other.offer(l);
};
/** 双方から、受け取る便・断る便・知らない種類・資産の無い便。 */
const SENDS: Step[] = [
  (a, b) => send(a, to(a, b, 'gift', NAT, '300')),
  (a, b) => send(a, to(a, b, 'gift', 'bread:0', '2')),
  (a, b) => send(b, to(b, a, 'gift', NAT, '70')),
  (a, b) => send(a, to(a, b, 'gift', NAT, '11', 9)), // 居ない人
  (a, b) => send(b, to(b, a, 'migration', 'wheat', '4')), // 知らない種類
  (a, b) => send(a, { to_shard: b.shard, kind: 'hello', body: 1 }),
  (a, b) => send(b, { to_shard: a.shard, kind: 'mystery', body: 1 }),
  (a, b) => send(a, to(a, b, 'gift', 'wheat', '3')),
];
const both: Step = (a, b) => {
  carry(a, b);
  carry(b, a);
};
const clocks: Step = (a, b) => {
  a.advance(1);
  b.advance(7);
};
const QUIET: Step[] = [both, both, both];
const STORY: Step[] = [clocks, ...SENDS.slice(0, 3), (a, b) => carry(a, b), clocks, ...SENDS.slice(3, 6), both, clocks, ...SENDS.slice(6), ...QUIET];

describe('two shards', () => {
  // 読み込みの時ではなく、最初に使う試験の中で動かす
  let played: ReturnType<typeof play> | undefined;
  const story = () => (played ??= play(STORY));

  it('end with every parcel at one owner and nothing under way', () => {
    const { towns } = story();
    const [a, b] = towns;
    const at = (t: Town, person: number) => ASSETS.map((asset) => has(t.rt, t.id('acc', person), asset));
    expect(at(a, 1)).toEqual([700n, 7n, 3n]);
    expect(at(a, 2)).toEqual([1070n, 0n, 0n]);
    expect(at(b, 1)).toEqual([930n, 10n, 5n]);
    expect(at(b, 2)).toEqual([1300n, 3n, 2n]);
    for (const asset of ASSETS) expect(sums(towns, asset)).toEqual({ issued: TOTALS[asset], owned: TOTALS[asset], transit: 0n, clearing: 0n });
    // 送った数 = 相手が受け取った数。自分の便 5 と 3、相手の資産の便への返事 2 と 4
    expect(a.rt.state.mail).toEqual({ waiting: {}, next_no: { shd_2: 8 }, received: { shd_2: 7 } });
    expect(b.rt.state.mail).toEqual({ waiting: {}, next_no: { shd_1: 8 }, received: { shd_1: 7 } });
  });

  it('end the same after a stop at any transaction of either side', () => {
    const { towns, count } = story();
    const expected = whole(towns);
    for (let at = 1; at <= count; at++) {
      for (const when of ['before', 'after'] as const) {
        const r = play(STORY, { at, when });
        expect(r.count, `${when} ${at}`).toBe(count + (when === 'before' ? 1 : 0));
        expect(whole(r.towns), `${when} ${at}`).toEqual(expected);
      }
    }
    expect(count).toBeGreaterThan(30);
  });

  it('go on from a snapshot, and from the log alone', () => {
    for (const t of story().towns) {
      expect(crashEverywhere(t.inputs, opt)).toBe(t.txs.length);
      replayOnly(run(t.inputs, opt), opt);
    }
  });

  it('do not depend on when, how often and in what order the letters arrive', () => {
    const expected = settled(story().towns);
    const seen = new Set<string>();
    let [late, twice, early] = [0, 0, 0];
    for (let seed = 1; seed <= 40; seed++) {
      let x = seed;
      const pick = (n: number): number => (x = (x * 48271) % 2147483647) % n;
      const seenIds = new Set<string>();
      // どれか 1 通が届こうとする。順番も回数も決まっていない
      const stray: Step = (a, b) => {
        const [from, other] = pick(2) ? [a, b] : [b, a];
        const box = from.outbox();
        const l = box[pick(Math.max(1, box.length))];
        if (!l) return;
        if (other.offer(l)) {
          if (box.length > 1) late++;
          seenIds.add(l.mail_id);
        } else if (seenIds.has(l.mail_id)) twice++;
        else early++;
      };
      const steps: Step[] = [];
      const waiting = [SENDS.filter((_, i) => [0, 1, 3, 5, 7].includes(i)), SENDS.filter((_, i) => [2, 4, 6].includes(i))];
      while (waiting.some((w) => w.length)) {
        const next = pick(3) === 0 ? waiting[pick(2)]?.shift() : pick(4) === 0 ? clocks : stray;
        if (next) steps.push(next);
      }
      const r = play([...steps, ...QUIET, both, both]);
      expect(settled(r.towns), `seed ${seed}`).toEqual(expected);
      seen.add(whole(r.towns).flat().join());
    }
    // 本当に違う順で試したか
    expect(seen.size).toBeGreaterThan(30);
    expect(Math.min(late, twice, early)).toBeGreaterThan(30);
  });

  it('keep the parcel in transit for as long as the answer is late', () => {
    const early = play([clocks, SENDS[0] as Step, (a, b) => carry(a, b), clocks, clocks]).towns;
    expect(sums(early, NAT)).toEqual({ issued: 4000n, owned: 4000n, transit: 300n, clearing: -300n });
    expect(Object.keys(early[0].rt.state.mail.waiting)).toEqual(['shd_1:shd_2:1']);
    const unsent = play([clocks, SENDS[0] as Step, clocks]).towns;
    expect(sums(unsent, NAT)).toEqual({ issued: 4000n, owned: 3700n, transit: 300n, clearing: 0n });
  });
});
