/** Relations and kept promises (human-model.md §7). Owner: `social`. */
import type { PromiseRecord, RelationBook } from '@ai-nation/rules';

export interface Social {
  /** Seen from this person only: the other side has a row of its own. */
  relations: RelationBook;
  /** Other party -> what this person promised and kept. */
  promises: Record<string, PromiseRecord>;
}

/** Person -> relations. No entry = nobody yet. */
export type SocialSlice = Record<string, Social>;
export const emptySocial = (): SocialSlice => ({});
