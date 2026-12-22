// Where commands come in (time.md §2): text from outside becomes a line in the queue, or an error
// that says why not. Who is speaking was found out before (binding and person), never here.
import {
  CanonicalError,
  canonicalJson,
  CommandEnvelope,
  MAX_COMMAND_BYTES,
  type AcceptReceipt,
  type ErrorCode,
  type SubmitResult,
} from '@ai-nation/core';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import type { ShardHost } from './shard.ts';

export interface Identity {
  readonly binding_id: string;
  readonly person_id: string;
}

export type GateReply =
  /** Stored. `result` is there when the command was processed before: a resend. */
  | { readonly receipt: AcceptReceipt; readonly result: SubmitResult | null }
  /** Not stored. `action_id` is null when the text has none that can be read. */
  | { readonly action_id: string | null; readonly error: { readonly code: ErrorCode; readonly message: string; readonly retryable: boolean } };

const isEnvelope = TypeCompiler.Compile(CommandEnvelope);

/**
 * Half of a surrogate pair. It would reach others in what they read, and in some languages a
 * client dies of it. JSON.stringify writes nothing else as \ud800 to \udfff; `.` steps over \\.
 */
const halfCharacter = (canonical: string): boolean => (canonical.match(/\\(?:u....|.)/g) ?? []).some((e) => /^\\ud[89a-f]/.test(e));

const no = (action_id: string | null, code: ErrorCode, message: string): GateReply => ({ action_id, error: { code, message, retryable: false } });

/** Throws only when nothing can be stored now (HostError `stopped`, StoreError): the caller may send the same again. */
export function submit(shard: ShardHost, who: Identity, text: string, received_at: number): GateReply {
  if (Buffer.byteLength(text, 'utf8') > MAX_COMMAND_BYTES) return no(null, 'PAYLOAD_TOO_LARGE', `a command has at most ${MAX_COMMAND_BYTES} bytes`);
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    return no(null, 'SCHEMA_INVALID', 'not JSON');
  }
  if (!isEnvelope.Check(envelope)) {
    const first = isEnvelope.Errors(envelope).First();
    return no(null, 'SCHEMA_INVALID', `${first?.path || '/'}: ${first?.message ?? 'bad command'}`.slice(0, 500));
  }
  const { action_id } = envelope;
  try {
    if (halfCharacter(canonicalJson(envelope))) return no(action_id, 'SCHEMA_INVALID', 'the text has half a character (a lone surrogate)');
  } catch (e) {
    if (!(e instanceof CanonicalError)) throw e;
    return no(action_id, 'SCHEMA_INVALID', e.message.slice(0, 500));
  }
  const { outcome, input_no, game_time, status, result } = shard.append({ kind: 'command', ...pick(who), envelope }, received_at);
  if (outcome === 'conflict') return no(action_id, 'IDEMPOTENCY_CONFLICT', `${action_id} was used before for another command`);
  return { receipt: { action_id, input_no, game_time }, result: status === 'done' ? (result as SubmitResult) : null };
}

const pick = ({ binding_id, person_id }: Identity): Identity => ({ binding_id, person_id });
