// Mail between shards (engine.md §5). The log of the sender is the outbox and the queue of the
// receiver is the inbox, so a crash at any place only means that a letter is carried again.
import { HostError, messageOf, type Log } from './errors.ts';
import type { ShardHost } from './shard.ts';

/** Carries what is there and returns the number of letters. Letters for a stopped or unknown shard wait. */
export function carry(shards: ReadonlyMap<string, ShardHost>, received_at: number, log?: Log): number {
  let carried = 0;
  for (const from of shards.values()) {
    for (const [to_shard, letters] of from.letters) {
      const to = shards.get(to_shard);
      if (!to || to.stopped) continue;
      let taken = 0;
      try {
        for (const { no, mail_id, body } of letters) {
          const last = to.lastMail(from.shard_id);
          if (no > last + 1) {
            to.fail(new HostError('defect', `${mail_id} is next in the outbox, but only ${last} letters of ${from.shard_id} have arrived`));
            break;
          }
          if (no === last + 1) {
            to.append({ kind: 'mail', mail_id, body }, received_at);
            carried++;
          }
          taken++;
        }
      } catch (e) {
        log?.({ shard_id: to_shard, kind: 'append_failed', message: messageOf(e) });
      }
      letters.splice(0, taken);
    }
  }
  return carried;
}
