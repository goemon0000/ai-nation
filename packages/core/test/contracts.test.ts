import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import {
  AcceptReceipt,
  CONTRACTS,
  CanonicalError,
  EventEnvelope,
  SubmitResult,
  batchId,
  commandHash,
  type CommandEnvelope,
} from '../src/index.ts';

describe('SubmitResult and AcceptReceipt', () => {
  const rejected = (error: object) => ({
    action_id: 'a1',
    status: 'rejected',
    error: { message: 'no', retryable: false, ...error },
  });
  it('accepts the errors that the spec describes', () => {
    for (const e of [
      { code: 'IDEMPOTENCY_CONFLICT' },
      { code: 'MARKET_OPS_EXCEEDED' },
      { code: 'QUOTA_EXCEEDED', retryable: true, retry_after: 1440 },
      { code: 'RULE_VIOLATION', rule: 'org.self_dealing' },
      { code: 'RULE_VIOLATION', rule: 'law_30001' },
      { code: 'FORBIDDEN', required: 'council.vote@gov_10001', reason: 'residency' },
    ]) {
      expect(Value.Check(SubmitResult, rejected(e)), JSON.stringify(e)).toBe(true);
    }
    for (const e of [
      { code: 'NOPE' },
      { code: 'QUOTA_EXCEEDED', retry_after: 1.5 },
      { code: 'QUOTA_EXCEEDED', retry_after: -1 },
      { code: 'RULE_VIOLATION', rule: 'self dealing' },
      { code: 'RULE_VIOLATION', rule: 'org.' },
      { code: 'FORBIDDEN', reason: 'Not a code' },
    ]) {
      expect(Value.Check(SubmitResult, rejected(e)), JSON.stringify(e)).toBe(false);
    }
  });
  it('checks a receipt', () => {
    const receipt = { action_id: 'a1', input_no: 1, game_time: 0 };
    expect(Value.Check(AcceptReceipt, receipt)).toBe(true);
    const batch_ids = [batchId('wheat', 660), batchId('bread_emergency', 0)];
    expect(Value.Check(AcceptReceipt, { ...receipt, batch_ids })).toBe(true);
    for (const bad of [{ input_no: 0 }, { game_time: -1 }, { batch_ids: [] }, { batch_ids: ['bat_wheat_060'] }]) {
      expect(Value.Check(AcceptReceipt, { ...receipt, ...bad }), JSON.stringify(bad)).toBe(false);
    }
  });
  it('lets readers meet fields added by a later version', () => {
    expect(Value.Check(AcceptReceipt, { action_id: 'a1', input_no: 1, game_time: 0, later: 1 })).toBe(true);
    expect(Value.Check(SubmitResult, { action_id: 'a1', status: 'accepted', later: 1 })).toBe(true);
  });
});

describe('EventEnvelope', () => {
  const ev = {
    seq: 1,
    world_id: 'w',
    shard_id: 'shd_1',
    game_time: 0,
    type: 'world.created@1',
    rules_version: 'first-town@0.1.0',
    cause: { kind: 'genesis' },
    actor: null,
    visibility: 'gov:gov_10001',
    data: {},
  };
  it('requires a reason for a repair', () => {
    expect(Value.Check(EventEnvelope, ev)).toBe(true);
    expect(Value.Check(EventEnvelope, { ...ev, cause: { kind: 'command', id: 'a1' } })).toBe(true);
    expect(Value.Check(EventEnvelope, { ...ev, cause: { kind: 'admin', reason: 'fix' } })).toBe(true);
    expect(Value.Check(EventEnvelope, { ...ev, cause: { kind: 'admin' } })).toBe(false);
    expect(Value.Check(EventEnvelope, { ...ev, cause: { kind: 'other' } })).toBe(false);
  });
});

describe('commandHash', () => {
  const cmd: CommandEnvelope = {
    schema_version: '1',
    action_id: 'a1',
    type: 'market.place_order',
    payload: { side: 'buy', item: 'wheat', qty: 20 },
  };
  it('ignores key order and sees any change of content', () => {
    const reordered = { payload: { qty: 20, item: 'wheat', side: 'buy' }, type: cmd.type, action_id: 'a1', schema_version: '1' };
    expect(commandHash(reordered as CommandEnvelope)).toBe(commandHash(cmd));
    expect(commandHash(cmd)).toMatch(/^[0-9a-f]{64}$/);
    for (const change of [
      { payload: { ...cmd.payload, qty: 21 } },
      { payload: { ...cmd.payload, qty: '20' } },
      { type: 'market.replace_order' },
      { public_reason: 'x' },
      { observed: { shard_id: 'shd_1', seq: 3 } },
    ]) {
      expect(commandHash({ ...cmd, ...change }), JSON.stringify(change)).not.toBe(commandHash(cmd));
    }
  });
  it('takes any participant JSON except non-integer numbers', () => {
    expect(commandHash({ ...cmd, payload: JSON.parse('{"$b":"1","__proto__":null}') })).toMatch(/^[0-9a-f]{64}$/);
    expect(() => commandHash({ ...cmd, payload: { qty: 0.5 } })).toThrow(CanonicalError);
  });
});

describe('contracts/*.schema.json', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const gen = (...args: string[]) =>
    spawnSync(process.execPath, [join(root, 'scripts/gen-contracts.mjs'), ...args], { encoding: 'utf8' });

  it('are up to date', () => {
    const r = gen('--check');
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
  it('have the expected form', () => {
    const files = readdirSync(join(root, 'contracts')).filter((f) => f.endsWith('.schema.json'));
    expect(files.sort()).toEqual(Object.keys(CONTRACTS).sort().map((n) => `${n}.schema.json`));
    for (const f of files) {
      const text = readFileSync(join(root, 'contracts', f), 'utf8');
      expect(text.endsWith('}\n') && !text.includes('\r'), f).toBe(true);
      const doc = JSON.parse(text);
      expect(doc.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
      expect(doc.$id).toBe(`urn:ai-nation:contract:1:${f.replace('.schema.json', '')}`);
    }
  });
  it('--check notices a changed, a missing and an extra file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'contracts-'));
    try {
      expect(gen('--dir', dir).status).toBe(0);
      expect(gen('--dir', dir, '--check').status).toBe(0);
      const money = join(dir, 'Money.schema.json');
      const text = readFileSync(money, 'utf8');
      writeFileSync(money, text.replaceAll('\n', '\r\n'));
      rmSync(join(dir, 'Qty.schema.json'));
      writeFileSync(join(dir, 'Old.schema.json'), text);
      const r = gen('--dir', dir, '--check');
      expect(r.status).toBe(1);
      for (const s of ['Money.schema.json: out of date', 'Qty.schema.json: missing', 'Old.schema.json: no such contract']) {
        expect(r.stderr).toContain(s);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
