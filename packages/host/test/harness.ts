// host の試験の共通の道具。エンジンの試験の道具に、便を出す・壊れるコマンドと、手で進める時計を足す。
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stateHash, type EventEnvelope } from '@ai-nation/core';
import { engineParts, takeMail, type GenesisBody, type RuntimeOptions } from '@ai-nation/engine';
import { NAT } from '@ai-nation/ledger';
import { Type } from '@sinclair/typebox';
import { accept, defineCommand, type Ctx, type Flow } from '../../engine/src/kernel/module.ts';
import { buildRegistry } from '../../engine/src/kernel/registry.ts';
import { acceptMail, sendMail, type MailKinds } from '../../engine/src/state/mail.ts';
import { DAY, genesisBody, options, type PersonInput } from '../../engine/test/harness.ts';
import { ShardHost, submit, World, type Notice, type WorldOptions } from '../src/index.ts';

export const WORLD = 'test';

const KINDS: MailKinds = {
  gift: {
    check: (ctx, { parcel }) => (!parcel ? 'empty' : ctx.state.people.persons[parcel.to] ? null : 'nobody'),
    run: (ctx, letter) => acceptMail(ctx, letter, ctx.state.people.persons[letter.parcel?.to ?? '']?.acc ?? null),
  },
  hello: { check: () => null, run: (ctx, letter) => acceptMail(ctx, letter, null) },
};

/** `boom` = 試験だけのコマンドが例外を投げる回数。 */
export const fault = { boom: 0 };

const act = (run: (ctx: Ctx, payload: any) => void) =>
  defineCommand(Type.Record(Type.String(), Type.Unknown()), {
    budget: 'action',
    check: () => accept(null),
    run: (ctx, _, cmd) => run(ctx, cmd.payload),
  });
const testFlow: Flow = {
  name: 'postman',
  occurrences: {},
  commands: {
    'test.send': act((ctx, p) => void sendMail(ctx, p)),
    'test.boom': act(() => {
      if (fault.boom > 0) {
        fault.boom--;
        throw new Error('boom');
      }
    }),
  },
};
const parts = engineParts();
export const engine: RuntimeOptions = options({
  registry: buildRegistry({ ...parts, flows: [...parts.flows, testFlow], mail: (ctx, input) => takeMail(ctx, input, KINDS) }),
});

export const PEOPLE: PersonInput[] = [{ nat: '1000', goods: { bread: 5, wheat: 10 } }, { nat: '1000' }, { nat: '0' }];
export const body = (shard_id = 'shd_1', people: PersonInput[] = PEOPLE): GenesisBody => ({ ...genesisBody(people), shard_id });
/** 番号の末尾は区画の番号。 */
export const idOf = (kind: 'per' | 'acc' | 'bnd', n: number, shard: string): string => `${kind}_${n}000${shard.slice(4)}`;
/** 人物 1 から、相手の区画の人物 2 へ。 */
export const gift = (from: string, to_shard: string, amount: string, to = idOf('per', 2, to_shard)) => ({
  to_shard,
  kind: 'gift',
  body: null,
  parcel: { asset: NAT, amount, from_acc: idOf('acc', 1, from), to },
});

let actions = 0;
export const text = (type: string, payload: unknown = {}, action_id = `act-${++actions}`): string =>
  JSON.stringify({ schema_version: '1', action_id, type, payload });
export const who = (n: number, shard = 'shd_1') => ({ binding_id: idOf('bnd', n, shard), person_id: idOf('per', n, shard) });

/** 手で進める現実の時計。 */
export class Hand {
  ms = 1_800_000_000_000;
  readonly read = (): number => this.ms;
}

const dirs: string[] = [];
const open: { close(): void }[] = [];
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ai-nation 世界-'));
  dirs.push(dir);
  return dir;
}
/** afterEach で呼ぶ。 */
export function cleanUp(): void {
  fault.boom = 0;
  for (const o of open.splice(0)) o.close();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    if (existsSync(dir)) throw new Error(`could not delete ${dir}`);
  }
}
const track = <T extends { close(): void }>(o: T): T => {
  open.push(o);
  return o;
};

export class Notes {
  readonly list: Notice[] = [];
  readonly log = (n: Notice): void => void this.list.push(n);
  get kinds(): string[] {
    return this.list.map((n) => n.kind);
  }
}

export const shardAt = (dir: string, create = false, notes = new Notes(), more: Partial<RuntimeOptions> = {}): ShardHost =>
  track(new ShardHost({ file: join(dir, 'shd_1.sqlite'), world_id: WORLD, shard_id: 'shd_1', engine: { ...engine, ...more }, log: notes.log }, create));

export const worldOptions = (dir: string, hand = new Hand(), notes = new Notes()): WorldOptions => ({
  dir,
  world_id: WORLD,
  engine,
  clock: hand.read,
  log: notes.log,
});
export const create = (o: WorldOptions, bodies: GenesisBody[]): World => track(World.create(o, bodies));
export const reopen = (o: WorldOptions, ids: string[]): World => track(World.open(o, ids));

export const hashOf = (s: ShardHost): string => stateHash(s.state);
/** 記録の全部。番号の抜けも見る。 */
export function logOf(s: ShardHost): EventEnvelope[] {
  const all: EventEnvelope[] = [];
  for (const e of (s as unknown as { store: { events(r: object): Iterable<EventEnvelope> } }).store.events({ from_seq: 1 })) all.push(e);
  return all;
}

export const T0 = 1_800_000_000_000;
let real = T0;
export const advance = (s: ShardHost, to: number): void => {
  real += 15_000;
  s.append({ kind: 'advance', advance_no: s.lastAdvanceNo + 1, body: { to, real_time: real } }, real);
};
/** 1 日と少し。人が動く入力と、日をまたぐ大きな刻み。 */
export function fill(s: ShardHost, founding = body()): void {
  real = T0;
  s.append({ kind: 'genesis', body: founding }, real);
  advance(s, 5);
  submit(s, who(1), text('person.eat', {}, 'a1'), real);
  submit(s, who(1), text('market.place', { orders: [{ market: 'bread', side: 'sell', price: '10', qty: 2 }] }, 'a2'), real);
  submit(s, who(2), text('market.place', { orders: [{ market: 'bread', side: 'buy', price: '12', qty: 1 }] }, 'a3'), real);
  submit(s, who(1), text('test.send', gift('shd_1', 'shd_2', '70'), 'a4'), real);
  for (let t = 60; t <= DAY + 120; t += 60) advance(s, t);
}
