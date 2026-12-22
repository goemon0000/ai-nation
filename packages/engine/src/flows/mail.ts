// Letters from other shards (engine.md §5): one input, one transaction.
import type { Ctx, ReadCtx } from '../kernel/module.ts';
import { acceptMail, readLetter, readReceipt, RECEIPT, rejectMail, returnMail, settleMail, type Letter, type MailKinds } from '../state/mail.ts';

/**
 * Takes the letter that comes next. `kinds` are the letters that some flow understands; all others
 * are refused, and their parcels go back. Throws on what only a defect can cause: a wrong number,
 * a bad shape, a receipt that does not agree with what was sent.
 */
export function takeMail(ctx: Ctx, input: { readonly mail_id: string; readonly body: unknown }, kinds: MailKinds): void {
  const letter = readLetter(input.mail_id, input.body);
  if (letter.kind === RECEIPT) return takeReceipt(ctx, letter);
  const kind = Object.hasOwn(kinds, letter.kind) ? kinds[letter.kind] : undefined;
  if (!kind) return rejectMail(ctx, letter, 'unknown_kind');
  const reason = kind.check(ctx, letter);
  if (reason !== null) return rejectMail(ctx, letter, reason);
  const before = ctx.state.mail.received[letter.from_shard];
  kind.run(ctx, letter);
  if (ctx.state.mail.received[letter.from_shard] === before) throw new Error(`${letter.mail_id}: nobody took the letter`);
}

function takeReceipt(ctx: Ctx, letter: Letter): void {
  const { sent, receipt } = readReceipt(ctx, letter);
  acceptMail(ctx, letter, null);
  if (receipt.result === 'delivered') settleMail(ctx, sent, letter.mail_id);
  else returnMail(ctx, sent, letter.mail_id, receipt.reason, homeOf(ctx, sent.from_acc));
}

/** The account itself, or that of the town when its owner is gone (or is the town). Accounts are never closed. */
function homeOf(ctx: ReadCtx, acc: string): string {
  const { people, orgs, gov } = ctx.state;
  const owner = ctx.ledger.account(acc).owner ?? '';
  if (people.persons[owner] || orgs.orgs[owner]) return acc;
  if (!gov.town) throw new Error(`the owner of ${acc} is gone, and there is no town`);
  return gov.town.acc;
}
