/** Goods and money on the way to another shard (ADR-0014 §5). Owner: `mail`. */

/** Sent, and no answer yet. The value stays in the transit account until then. */
export interface Parcelled {
  /** `<from>:<to>:<no>` */
  id: string;
  to_shard: string;
  no: number;
  kind: string;
  asset: string;
  amount: bigint;
  /** Gets it back when the other side refuses. */
  from_acc: string;
  to: string;
  sent_at: number;
}

export interface MailSlice {
  waiting: Record<string, Parcelled>;
  /** Shard -> number of the next letter to it. */
  next_no: Record<string, number>;
  /** Shard -> last letter taken from it. They are taken in order, each once. */
  received: Record<string, number>;
}
export const emptyMail = (): MailSlice => ({ waiting: {}, next_no: {}, received: {} });
