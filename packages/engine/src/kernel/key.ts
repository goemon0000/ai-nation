// Order of everything the engine does: (game minute, rank, group, number) — engine.md §3.

export interface OccurrenceKey {
  readonly minute: number;
  readonly rank: number;
  readonly group: number;
  readonly no: number;
}

/** Rank of participants' commands (time.md §2). Occurrences use 1 to 9. */
export const COMMAND_RANK = 10;
/** Rank of the position of a finished `clock.advance`: after everything of its minute. */
export const FINISHED_RANK = 11;

export function compareKey(a: OccurrenceKey, b: OccurrenceKey): number {
  return a.minute - b.minute || a.rank - b.rank || a.group - b.group || a.no - b.no;
}

export const commandKey = (minute: number): OccurrenceKey => ({ minute, rank: COMMAND_RANK, group: 0, no: 0 });
export const finishedKey = (minute: number): OccurrenceKey => ({ minute, rank: FINISHED_RANK, group: 0, no: 0 });
/** Before every occurrence of the world. */
export const GENESIS_KEY: OccurrenceKey = { minute: 0, rank: 0, group: 0, no: 0 };
