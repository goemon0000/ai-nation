import { join } from 'node:path';
import { commandHash } from '@ai-nation/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InputPayload, ShardStore } from '../src/index.ts';
import { cleanUp, codeOf, command, next, NOW, open, tamper, tempDir } from './helpers.ts';

let file: string;
let store: ShardStore;
beforeEach(() => {
  file = join(tempDir(), '区画.db');
  store = open(file, true);
});
afterEach(cleanUp);

const cmd = (action_id: string, payload: Record<string, unknown> = { n: 1 }, binding_id = 'bnd_1'): InputPayload => ({
  kind: 'command',
  binding_id,
  person_id: 'per_1',
  envelope: command(action_id, payload),
});
const advance = (advance_no: number, to: number): InputPayload => ({ kind: 'advance', advance_no, body: { to } });

describe('append', () => {
  it('numbers all kinds from 1 without gaps and returns them unchanged', () => {
    const inputs: InputPayload[] = [
      { kind: 'genesis', body: { seed: 'あいう' } },
      cmd('act_1', { 日本語: 'はい', $b: 'x', list: [1, null, true] }),
      advance(1, 660),
      { kind: 'mail', mail_id: 'shd_2:1', body: { to: 'per_1' } },
      { kind: 'paused', body: { reason: 'x' } },
      { kind: 'resumed', body: {} },
      cmd('act_2'),
    ];
    inputs.forEach((input, i) => {
      expect(store.append(input, NOW + i)).toEqual({
        outcome: 'added',
        input_no: i + 1,
        game_time: i < 2 ? 0 : 660,
        status: 'waiting',
        result: null,
      });
    });
    const expected = inputs.map((input, i) => ({ ...input, input_no: i + 1, game_time: i < 2 ? 0 : 660, received_at: NOW + i }));
    expect([...store.inputs()]).toEqual(expected);
    store.close();
    store = open(file);
    expect([...store.inputs()]).toEqual(expected);
    expect([...store.inputs(6)]).toEqual(expected.slice(5));
    expect(store.head()).toMatchObject({ last_input_no: 7, queue_time: 660 });
  });

  it('answers a resent command with the first number, then with its result', () => {
    store.append(cmd('act_1', { a: 1, b: 2 }), NOW);
    store.append(cmd('act_2'), NOW);
    const same = cmd('act_1', { b: 2, a: 1 });
    expect(store.append(same, NOW + 9)).toMatchObject({ outcome: 'duplicate', input_no: 1, status: 'waiting', result: null });
    store.commit(next(store, [1], { input_done: false }));
    expect(store.append(same, NOW + 9)).toMatchObject({ outcome: 'duplicate', status: 'processing', result: null });
    store.commit(next(store, [1], { result: { status: 'applied', seqs: [1, 2] } }));
    const done = { outcome: 'duplicate', input_no: 1, status: 'done', result: { status: 'applied', seqs: [1, 2] } };
    expect(store.append(same, NOW + 9)).toMatchObject(done);
    store.close();
    store = open(file);
    expect(store.append(same, NOW + 9)).toMatchObject(done);
    expect(store.commandStatus('bnd_1', 'act_1')).toMatchObject({ input_no: 1, status: 'done' });
    expect(store.commandStatus('bnd_1', 'act_9')).toBeNull();
    expect(store.inputStatus(3)).toBeNull();
    expect(store.head().last_input_no).toBe(2);
  });

  it('reports a conflict for the same action_id with other contents, per binding', () => {
    store.append(cmd('act_1', { n: 1 }), NOW);
    expect(store.append(cmd('act_1', { n: 2 }), NOW)).toMatchObject({ outcome: 'conflict', input_no: 1 });
    expect(store.append(cmd('act_1', { n: 2 }, 'bnd_2'), NOW)).toMatchObject({ outcome: 'added', input_no: 2 });
    expect([...store.inputs()].length).toBe(2);
  });

  it('stores the hash that commandHash gives', () => {
    const envelope = command('act_1', { z: 1, a: { $b: '1' } });
    store.append({ kind: 'command', binding_id: 'bnd_1', person_id: 'per_1', envelope }, NOW);
    store.close();
    // Any other hash in the row would make this constraint-like check fail.
    tamper(file, `CREATE TABLE probe AS SELECT 1 / (body_hash = '${commandHash(envelope)}') AS ok FROM inputs`);
    tamper(file, 'CREATE TABLE probe2 (ok NOT NULL); INSERT INTO probe2 SELECT ok FROM probe');
  });

  it('takes an advance, a mail and the genesis once', () => {
    expect(store.append({ kind: 'genesis', body: { v: 1 } }, NOW).outcome).toBe('added');
    expect(store.append({ kind: 'genesis', body: { v: 1 } }, NOW)).toMatchObject({ outcome: 'duplicate', input_no: 1 });
    expect(store.append({ kind: 'genesis', body: { v: 2 } }, NOW)).toMatchObject({ outcome: 'conflict', input_no: 1 });
    store.append(advance(1, 100), NOW);
    store.append(advance(2, 200), NOW);
    expect(store.append(advance(1, 100), NOW)).toMatchObject({ outcome: 'duplicate', input_no: 2, game_time: 100 });
    expect(store.append(advance(1, 101), NOW)).toMatchObject({ outcome: 'conflict', input_no: 2 });
    const mail: InputPayload = { kind: 'mail', mail_id: 'shd_9:1', body: { x: 1 } };
    for (const outcome of ['added', 'duplicate', 'duplicate']) expect(store.append(mail, NOW)).toMatchObject({ outcome, input_no: 4 });
    expect(store.append({ ...mail, body: { x: 2 } }, NOW)).toMatchObject({ outcome: 'conflict', input_no: 4 });
    expect(store.head().last_input_no).toBe(4);
    expect(store.lastInput('advance')).toMatchObject({ input_no: 3, advance_no: 2, game_time: 200 });
    expect(store.lastInput('paused')).toBeNull();
  });

  it('counts every pause', () => {
    for (const n of [1, 2]) expect(store.append({ kind: 'paused', body: {} }, NOW)).toMatchObject({ outcome: 'added', input_no: n });
  });

  it('refuses a clock that runs backwards and a late genesis', () => {
    store.append(advance(1, 500), NOW);
    expect(codeOf(() => store.append(advance(2, 499), NOW))).toBe('out_of_sequence');
    expect(codeOf(() => store.append({ kind: 'genesis', body: {} }, NOW))).toBe('out_of_sequence');
    expect(store.append(advance(2, 500), NOW)).toMatchObject({ outcome: 'added', input_no: 2 });
  });

  it('refuses what it could not give back', () => {
    expect(codeOf(() => store.append(cmd('act_1', { n: 0.5 }), NOW))).toBe('invalid');
    expect(codeOf(() => store.append(cmd('act_1', { n: 1n }), NOW))).toBe('invalid');
    expect(codeOf(() => store.append(cmd(''), NOW))).toBe('invalid');
    expect(codeOf(() => store.append(advance(1, -1), NOW))).toBe('invalid');
    expect(codeOf(() => store.append(cmd('act_1'), 1.5))).toBe('invalid');
    expect(codeOf(() => store.append({ kind: 'other', body: {} } as unknown as InputPayload, NOW))).toBe('invalid');
    expect(store.head().last_input_no).toBe(0);
  });

  it('notices a changed body', () => {
    store.append(cmd('act_1', { n: 1 }), NOW);
    store.close();
    tamper(file, `UPDATE inputs SET body = replace(body, '"n":1', '"n":2')`);
    store = open(file);
    expect(codeOf(() => [...store.inputs()])).toBe('corrupt');
  });
});

describe('pendingInputs', () => {
  it('starts with the input in progress, more than a page back', () => {
    for (let i = 1; i <= 600; i++) store.append(advance(i, i), NOW);
    store.commit(next(store, [1]));
    store.commit(next(store, [1], { input_done: false, progress: { done: ['market', 660] } }));
    store.close();
    store = open(file);
    expect(store.head()).toMatchObject({ input_no: 2, input_done: false });
    expect([...store.pendingInputs()].map((i) => i.input_no)).toEqual(Array.from({ length: 599 }, (_, i) => i + 2));
    store.commit(next(store, []));
    expect([...store.pendingInputs()][0]?.input_no).toBe(3);
  });
});
