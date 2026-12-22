import '../../engine/test/no-substitute.ts';
import { MAX_COMMAND_BYTES } from '@ai-nation/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { submit, type GateReply, type Identity } from '../src/index.ts';
import { body, cleanUp, shardAt, T0, tempDir, text, who } from './harness.ts';

afterEach(cleanUp);

const start = () => {
  const s = shardAt(tempDir(), true);
  s.append({ kind: 'genesis', body: body() }, T0);
  s.work();
  return s;
};
const code = (r: GateReply): string => ('error' in r ? r.error.code : 'stored');

describe('the gate', () => {
  it('answers with a receipt at once and with the result to a resend', () => {
    const s = start();
    const eat = text('person.eat', {}, 'eat');
    const first = submit(s, who(1), eat, T0);
    expect(first).toEqual({ receipt: { action_id: 'eat', input_no: 2, game_time: 0 }, result: null });
    expect(submit(s, who(1), eat, T0 + 1)).toEqual(first);
    s.work();
    expect(submit(s, who(1), eat, T0 + 2)).toMatchObject({ receipt: { input_no: 2, game_time: 0 }, result: { action_id: 'eat', status: 'committed' } });
    // 鍵の順や空白が違っても同じコマンド
    const other = '{ "payload": {}, "type": "person.eat", "action_id": "eat", "schema_version": "1" }';
    expect(submit(s, who(1), other, T0 + 3)).toMatchObject({ receipt: { input_no: 2 } });
    // 同じ番号でも、別の人のものは別
    expect(submit(s, who(2), eat, T0 + 4)).toMatchObject({ receipt: { input_no: 3 }, result: null });
  });

  it('refuses another command under a used id', () => {
    const s = start();
    submit(s, who(1), text('person.eat', {}, 'x'), T0);
    const r = submit(s, who(1), text('person.eat', { a: 1 }, 'x'), T0);
    expect(r).toEqual({ action_id: 'x', error: { code: 'IDEMPOTENCY_CONFLICT', message: 'x was used before for another command', retryable: false } });
    expect(s.idle).toBe(false);
    s.work();
    expect(s.idle).toBe(true);
  });

  const deep = (n: number) => `${'['.repeat(n)}${']'.repeat(n)}`;
  const raw = (payload: string) => `{"schema_version":"1","action_id":"a","type":"person.eat","payload":${payload}}`;
  it.each([
    ['too large', raw(`{"x":"${'x'.repeat(MAX_COMMAND_BYTES)}"}`), 'PAYLOAD_TOO_LARGE'],
    ['too large in bytes, not in characters', raw(`{"x":"${'あ'.repeat(MAX_COMMAND_BYTES / 2)}"}`), 'PAYLOAD_TOO_LARGE'],
    ['nothing', '', 'SCHEMA_INVALID'],
    ['not JSON', '{', 'SCHEMA_INVALID'],
    ['null', 'null', 'SCHEMA_INVALID'],
    ['a list', '[]', 'SCHEMA_INVALID'],
    ['no payload', '{"schema_version":"1","action_id":"a","type":"person.eat"}', 'SCHEMA_INVALID'],
    ['a payload that is a list', raw('[]'), 'SCHEMA_INVALID'],
    ['an unknown field', '{"schema_version":"1","action_id":"a","type":"person.eat","payload":{},"person_id":"per_20001"}', 'SCHEMA_INVALID'],
    ['another version', '{"schema_version":"2","action_id":"a","type":"person.eat","payload":{}}', 'SCHEMA_INVALID'],
    ['a bad id', '{"schema_version":"1","action_id":"a b","type":"person.eat","payload":{}}', 'SCHEMA_INVALID'],
    ['a fraction', raw('{"x":1.5}'), 'SCHEMA_INVALID'],
    ['a number that is too large', raw('{"x":9007199254740993}'), 'SCHEMA_INVALID'],
    ['half a character', raw('{"x":"\\ud800"}'), 'SCHEMA_INVALID'],
    ['the other half', raw('{"x":["a\\\\\\udc00"]}'), 'SCHEMA_INVALID'],
    ['half a character in a name', raw('{"\\ud83d":1}'), 'SCHEMA_INVALID'],
  ])('refuses %s and stores nothing', (_, sent, expected) => {
    const s = start();
    expect(code(submit(s, who(1), sent, T0))).toBe(expected);
    expect(s.idle).toBe(true);
  });

  it.each([
    ['a whole pair', raw('{"x":"\\ud83d\\ude00 😀"}')],
    ['the text of an escape', raw('{"x":"\\\\ud800"}')],
    ['control characters', raw('{"x":"\\u0000\\n\\\\"}')],
    ['very deep nesting', raw(`{"x":${deep(4000)}}`)],
  ])('stores %s, and the engine answers', (_, sent) => {
    const s = start();
    expect(code(submit(s, who(1), sent, T0))).toBe('stored');
    expect(s.work()).toBe(false);
    expect(s.stopped).toBeNull();
    expect(s.commandStatus('bnd_10001', 'a')?.status).toBe('done');
  });

  it('takes a command of exactly the greatest size', () => {
    const s = start();
    const fits = raw(`{"x":"${'x'.repeat(MAX_COMMAND_BYTES - raw('{"x":""}').length)}"}`);
    expect(Buffer.byteLength(fits)).toBe(MAX_COMMAND_BYTES);
    expect(code(submit(s, who(1), fits, T0))).toBe('stored');
  });

  it('stores nothing about the caller but the two ids', () => {
    const s = start();
    const spy = vi.spyOn(s, 'append');
    submit(s, { ...who(1), token: 'secret' } as Identity, text('person.eat', {}, 'eat'), T0);
    expect(Object.keys(spy.mock.calls[0]?.[0] ?? {}).sort()).toEqual(['binding_id', 'envelope', 'kind', 'person_id']);
  });

  it('leaves it to the engine who may act', () => {
    const s = start();
    for (const [id, w] of [
      ['stale', { binding_id: 'bnd_990001', person_id: 'per_10001' }],
      ['other', { binding_id: 'bnd_20001', person_id: 'per_10001' }],
    ] as const) {
      expect(code(submit(s, w, text('person.eat', {}, id), T0))).toBe('stored');
      s.work();
      expect(s.commandStatus(w.binding_id, id)).toMatchObject({ status: 'done', result: { status: 'rejected' } });
    }
    submit(s, who(1), text('no.such', {}, 'n'), T0);
    submit(s, who(1), raw('{"__proto__":{"x":1}}'), T0);
    s.work();
    expect(s.commandStatus('bnd_10001', 'n')).toMatchObject({ result: { status: 'rejected' } });
    expect(s.stopped).toBeNull();
  });
});
