export type HostErrorCode =
  | 'rules' // the rule files are not what their version says
  | 'stopped' // the shard has stopped after a failure; an operator must look
  | 'not_found' // no such shard in this world
  | 'invalid' // the caller asked for something that makes no sense
  | 'defect'; // memory and file, or two shards, contradict each other

export class HostError extends Error {
  readonly code: HostErrorCode;

  constructor(code: HostErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'HostError';
    this.code = code;
  }
}

/** What an operator should read. Nothing here is for participants or spectators. */
export interface Notice {
  readonly shard_id: string | null;
  readonly kind: 'recovered' | 'stopped' | 'snapshot_failed' | 'snapshot_skipped' | 'append_failed' | 'speed';
  readonly message: string;
}
export type Log = (notice: Notice) => void;

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
