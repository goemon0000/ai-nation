// Mail between shards: every event that changes it (slice in kernel/slices/mail.ts, engine.md §5).
import { EntityIdString, isShardId, type EventEnvelope } from '@ai-nation/core';
import { AmountString, AssetName, EXT, TRANSIT, type LedgerOp } from '@ai-nation/ledger';
import { Type, type Static } from '@sinclair/typebox';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import type { Ctx, ReadCtx, StateModule } from '../kernel/module.ts';
import type { MailSlice, Parcelled } from '../kernel/slices/mail.ts';

/** The answer to a letter with a parcel. It uses the same numbers, and gets no answer itself. */
export const RECEIPT = 'receipt';

const closed = { additionalProperties: false };
const MailId = Type.String({ pattern: '^shd_[1-9][0-9]{0,3}:shd_[1-9][0-9]{0,3}:[1-9][0-9]{0,14}$' });
const Name = Type.String({ pattern: '^[a-z][a-z0-9_]{0,63}$' });

/** Money or goods in a letter. The amount is a decimal string. */
export const Parcel = Type.Object(
  {
    asset: AssetName,
    amount: AmountString,
    /** Account in the town of the sender. It gets the parcel back when the letter is refused. */
    from_acc: Type.String({ pattern: '^acc_[1-9][0-9]{0,14}$' }),
    /** Who it is for, in the other town. */
    to: EntityIdString,
  },
  closed,
);
export type Parcel = Static<typeof Parcel>;

/** What travels: the body of the input of kind `mail`. */
export const LetterBody = Type.Object({ kind: Name, body: Type.Unknown(), parcel: Type.Optional(Parcel) }, closed);
export type LetterBody = Static<typeof LetterBody>;

const about = { mail_id: MailId, asset: AssetName, amount: AmountString };
export const ReceiptBody = Type.Union([
  Type.Object({ ...about, result: Type.Literal('delivered') }, closed),
  Type.Object({ ...about, result: Type.Literal('rejected'), reason: Name }, closed),
]);
export type ReceiptBody = Static<typeof ReceiptBody>;

const isLetter = TypeCompiler.Compile(LetterBody);
const isReceipt = TypeCompiler.Compile(ReceiptBody);

/** A letter that has arrived. */
export interface Letter extends LetterBody {
  readonly mail_id: string;
  readonly from_shard: string;
}

/** What a flow does with one kind of letter. */
export interface MailKind {
  /** Why the letter is refused (a short code), or null. */
  check(ctx: ReadCtx, letter: Letter): string | null;
  /** Cannot refuse. Calls `acceptMail` once. */
  run(ctx: Ctx, letter: Letter): void;
}
export type MailKinds = Readonly<Record<string, MailKind>>;

interface Sent extends LetterBody { mail_id: string; to_shard: string }
interface Delivered { mail_id: string; kind: string; arrived_at: number }
interface Rejected extends Delivered { reason: string }
interface Settled { mail_id: string; receipt_id: string }
interface Returned extends Settled { reason: string }

const data = <T>(event: EventEnvelope): T => event.data as T;

function parts(mail_id: string): { from: string; to: string; no: number } {
  const [from, to, no, more] = mail_id.split(':');
  if (!isShardId(from) || !isShardId(to) || no === undefined || !/^[1-9][0-9]{0,14}$/.test(no) || more !== undefined) {
    throw new Error(`bad mail id: ${mail_id}`);
  }
  return { from, to, no: Number(no) };
}

/** The host keeps the order and drops what comes twice, so anything else here is a defect. */
function take(own: MailSlice, event: EventEnvelope): void {
  const { mail_id } = data<Delivered>(event);
  const { from, to, no } = parts(mail_id);
  if (to !== event.shard_id || from === to) throw new Error(`${mail_id} is not for ${event.shard_id}`);
  const expected = (own.received[from] ?? 0) + 1;
  if (no !== expected) throw new Error(`${mail_id} has arrived, but number ${expected} comes next`);
  own.received[from] = no;
}

function finish(own: MailSlice, event: EventEnvelope): void {
  const { mail_id } = data<Settled>(event);
  if (!own.waiting[mail_id]) throw new Error(`${mail_id} does not wait for an answer`);
  delete own.waiting[mail_id];
}

export const mail: StateModule<'mail'> = {
  slice: 'mail',
  appliers: {
    'mail.sent@1': (own, event) => {
      const { mail_id, to_shard, kind, parcel } = data<Sent>(event);
      const { from, to, no } = parts(mail_id);
      if (from !== event.shard_id || to !== to_shard || from === to) throw new Error(`${mail_id} cannot go to ${to_shard}`);
      const expected = own.next_no[to] ?? 1;
      if (no !== expected) throw new Error(`${mail_id} is sent, but number ${expected} comes next`);
      own.next_no[to] = no + 1;
      if (!parcel) return;
      const { asset, amount, from_acc, to: receiver } = parcel;
      const sent_at = event.game_time;
      own.waiting[mail_id] = { id: mail_id, to_shard, no, kind, asset, amount: BigInt(amount), from_acc, to: receiver, sent_at };
    },
    'mail.delivered@1': take,
    'mail.rejected@1': take,
    'mail.settled@1': finish,
    'mail.returned@1': finish,
  },
  derive: () => null,
  invariants: (state) => {
    const out: string[] = [];
    const { waiting, next_no, received } = state.mail;
    const here = state.world.shard_id;
    const sums = new Map<string, bigint>();
    for (const [id, p] of Object.entries(waiting)) {
      if (p.id !== id || id !== `${here}:${p.to_shard}:${p.no}`) out.push(`mail: ${p.id} to ${p.to_shard} is stored as ${id}`);
      if (p.no >= (next_no[p.to_shard] ?? 1)) out.push(`mail: ${id} waits, but was never sent`);
      if (p.amount <= 0n) out.push(`mail: ${id} carries ${p.amount}`);
      if (state.ledger.accounts[p.from_acc]?.kind !== 'entity') out.push(`mail: ${id} comes from ${p.from_acc}`);
      sums.set(p.asset, (sums.get(p.asset) ?? 0n) + p.amount);
    }
    const transit = state.ledger.balances[TRANSIT] ?? {};
    for (const asset of new Set([...sums.keys(), ...Object.keys(transit)])) {
      const [has, waits] = [transit[asset] ?? 0n, sums.get(asset) ?? 0n];
      if (has !== waits) out.push(`mail: ${has} ${asset} in transit, but ${waits} in letters`);
    }
    const numbers = (what: string, record: Readonly<Record<string, number>>, least: number): void => {
      for (const [shard, no] of Object.entries(record)) {
        if (!isShardId(shard) || shard === here || !Number.isSafeInteger(no) || no < least) out.push(`mail: ${what} ${shard} is ${no}`);
      }
    };
    numbers('the next number for', next_no, 2);
    numbers('the last number of', received, 1);
    return out;
  },
};

const post = (asset: string, amount: string, from: string, to: string): LedgerOp => ({
  op: 'post',
  asset,
  legs: [[from, `-${amount}`], [to, amount]],
});

/** Who may see what happens to the money or goods of an account. */
function audience(ctx: ReadCtx, acc: string): string {
  const owner = ctx.ledger.account(acc).owner ?? '';
  if (owner.startsWith('per_')) return `self:${owner}`;
  if (owner.startsWith('org_')) return `org:${owner}`;
  return owner.startsWith('gov_') ? `gov:${owner}` : 'admin';
}

export interface NewLetter extends LetterBody {
  to_shard: string;
}

/** Puts a letter into the outbox (the log itself), its parcel into transit. Returns the mail ID. */
export function sendMail(ctx: Ctx, letter: NewLetter): string {
  if (letter.kind === RECEIPT) throw new Error('only acceptMail and rejectMail send receipts');
  return send(ctx, letter);
}

function send(ctx: Ctx, { to_shard, ...letter }: NewLetter): string {
  // What the other side could not read would stop it for good.
  if (!isLetter.Check(letter)) throw new Error(`bad letter at ${isLetter.Errors(letter).First()?.path ?? '?'}`);
  const { parcel } = letter;
  const mail_id = `${ctx.state.world.shard_id}:${to_shard}:${ctx.state.mail.next_no[to_shard] ?? 1}`;
  ctx.emit({
    type: 'mail.sent@1',
    visibility: parcel ? audience(ctx, parcel.from_acc) : 'admin',
    data: { mail_id, to_shard, ...letter } satisfies Sent,
    ...(parcel ? { ledger: [post(parcel.asset, parcel.amount, parcel.from_acc, TRANSIT)] } : {}),
  });
  return mail_id;
}

/** For the host: the letter in an event of the log, as an input for the other shard. */
export function letterOf(event: EventEnvelope): { to_shard: string; mail_id: string; body: LetterBody } | null {
  if (event.type !== 'mail.sent@1') return null;
  const { mail_id, to_shard, kind, body, parcel } = data<Sent>(event);
  return { to_shard, mail_id, body: { kind, body, ...(parcel ? { parcel } : {}) } };
}

/** The input as a letter. Throws on a bad shape: letters are written by engines only. */
export function readLetter(mail_id: string, body: unknown): Letter {
  if (!isLetter.Check(body)) throw new Error(`${mail_id}: bad letter at ${isLetter.Errors(body).First()?.path ?? '?'}`);
  return { ...body, mail_id, from_shard: parts(mail_id).from };
}

function answer(ctx: Ctx, { mail_id, from_shard, parcel }: Letter, result: { result: 'delivered' } | { result: 'rejected'; reason: string }): void {
  if (!parcel) return;
  const body: ReceiptBody = { mail_id, asset: parcel.asset, amount: parcel.amount, ...result };
  send(ctx, { to_shard: from_shard, kind: RECEIPT, body });
}

/** Takes the letter; `acc` gets the parcel (null = there is none). The receipt goes out at once. */
export function acceptMail(ctx: Ctx, letter: Letter, acc: string | null): void {
  const { mail_id, kind, parcel } = letter;
  if ((parcel === undefined) !== (acc === null)) throw new Error(`${mail_id}: a parcel and an account go together`);
  ctx.emit({
    type: 'mail.delivered@1',
    visibility: acc === null ? 'admin' : audience(ctx, acc),
    data: { mail_id, kind, arrived_at: ctx.now } satisfies Delivered,
    ...(parcel && acc !== null ? { ledger: [post(parcel.asset, parcel.amount, EXT.clearing, acc)] } : {}),
  });
  answer(ctx, letter, { result: 'delivered' });
}

/** Refuses the letter. The parcel never enters this shard; the receipt sends it back. */
export function rejectMail(ctx: Ctx, letter: Letter, reason: string): void {
  const { mail_id, kind } = letter;
  ctx.emit({
    type: 'mail.rejected@1',
    visibility: 'admin',
    data: { mail_id, kind, arrived_at: ctx.now, reason } satisfies Rejected,
  });
  answer(ctx, letter, { result: 'rejected', reason });
}

/** The letter that a receipt is about. Throws when the two do not agree: value would be lost or made. */
export function readReceipt(ctx: ReadCtx, letter: Letter): { sent: Readonly<Parcelled>; receipt: ReceiptBody } {
  const receipt = letter.body;
  if (!isReceipt.Check(receipt)) throw new Error(`${letter.mail_id}: bad receipt`);
  const sent = ctx.state.mail.waiting[receipt.mail_id];
  if (!sent) throw new Error(`${letter.mail_id}: ${receipt.mail_id} does not wait for an answer`);
  if (sent.to_shard !== letter.from_shard || sent.asset !== receipt.asset || sent.amount !== BigInt(receipt.amount)) {
    throw new Error(`${letter.mail_id}: does not agree with ${receipt.mail_id}`);
  }
  return { sent, receipt };
}

/** The other side has the parcel: it leaves this shard. */
export function settleMail(ctx: Ctx, sent: Readonly<Parcelled>, receipt_id: string): void {
  ctx.emit({
    type: 'mail.settled@1',
    visibility: audience(ctx, sent.from_acc),
    data: { mail_id: sent.id, receipt_id } satisfies Settled,
    ledger: [post(sent.asset, String(sent.amount), TRANSIT, EXT.clearing)],
  });
}

/** The other side refused: the parcel goes to `acc`. */
export function returnMail(ctx: Ctx, sent: Readonly<Parcelled>, receipt_id: string, reason: string, acc: string): void {
  ctx.emit({
    type: 'mail.returned@1',
    visibility: audience(ctx, acc),
    data: { mail_id: sent.id, receipt_id, reason } satisfies Returned,
    ledger: [post(sent.asset, String(sent.amount), TRANSIT, acc)],
  });
}
