// 便が区画の間を行き来する。どこで落ちても、無くならず、二度届かない（engine.md §5）。
import '../../engine/test/no-substitute.ts';
import { NAT, TRANSIT } from '@ai-nation/ledger';
import { ShardStore } from '@ai-nation/store';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { submit, type World } from '../src/index.ts';
import { body, cleanUp, create, fault, gift, Hand, hashOf, idOf, logOf, Notes, reopen, tempDir, text, who, worldOptions } from './harness.ts';

afterEach(() => {
  vi.restoreAllMocks();
  cleanUp();
});

const has = (w: World, shard: string, owner: number | typeof TRANSIT): bigint =>
  w.shard(shard).state.ledger.balances[typeof owner === 'number' ? idOf('acc', owner, shard) : owner]?.[NAT] ?? 0n;
const waiting = (w: World) => [...w.shards.values()].flatMap((s) => Object.keys(s.state.mail.waiting));
const count = (w: World, shard: string, type: string) => logOf(w.shard(shard)).filter((e) => e.type === type).length;
const hello = (to_shard: string) => ({ to_shard, kind: 'hello', body: { text: 'hi' } });

/** 1 刻みごとに便を出しながら 6 刻み。`work` は列を空にする（途中で落ちてもよい）。 */
function play(w: World, hand: Hand, letters: readonly (readonly [string, unknown])[], work: (w: World) => World): World {
  for (let i = 0; i < 6; i++) {
    w.scheduler.tick();
    hand.ms += w.scheduler.interval;
    const l = letters[i];
    if (l) submit(w.shard(l[0]), who(1, l[0]), text('test.send', l[1], `send-${i}`), hand.ms);
    w = work(w);
  }
  return w;
}
const drain = (w: World): World => {
  w.drain();
  return w;
};

describe('two shards', () => {
  const LETTERS = [
    ['shd_1', gift('shd_1', 'shd_2', '300')],
    ['shd_2', hello('shd_1')],
    ['shd_1', gift('shd_1', 'shd_2', '50', 'per_990001')],
    ['shd_2', gift('shd_2', 'shd_1', '7')],
  ] as const;
  const IDS = ['shd_1', 'shd_2'];
  const start = (hand: Hand, dir = tempDir(), notes = new Notes()) => {
    const o = worldOptions(dir, hand, notes);
    return { o, w: create(o, IDS.map((id) => body(id))) };
  };

  it('deliver, refuse and answer', () => {
    const hand = new Hand();
    const w = play(start(hand).w, hand, LETTERS, drain);
    expect(has(w, 'shd_1', 1)).toBe(700n); // 300 は届き、断られた 50 は戻った
    expect(has(w, 'shd_2', 2)).toBe(1300n);
    expect(has(w, 'shd_2', 1)).toBe(993n);
    expect(has(w, 'shd_1', 2)).toBe(1007n);
    expect([has(w, 'shd_1', TRANSIT), has(w, 'shd_2', TRANSIT)]).toEqual([0n, 0n]);
    expect(waiting(w)).toEqual([]);
    expect(w.work()).toBe(false);
    for (const s of w.shards.values()) expect([...s.letters.values()].flat()).toEqual([]);
  });

  it('a letter that was only written is sent after a restart', () => {
    const hand = new Hand();
    const { o, w } = start(hand);
    w.drain();
    submit(w.shard('shd_1'), who(1), text('test.send', gift('shd_1', 'shd_2', '300')), hand.ms);
    w.shard('shd_1').work(); // 書いたが、まだ運んでいない
    w.close();
    const again = reopen(o, IDS);
    again.drain();
    expect(has(again, 'shd_2', 2)).toBe(1300n);
  });

  it('a letter is in the outbox once, also after a failure', () => {
    const hand = new Hand();
    const { w } = start(hand);
    w.drain();
    const s = w.shard('shd_1');
    submit(s, who(1), text('test.send', hello('shd_2')), hand.ms);
    submit(s, who(1), text('test.boom'), hand.ms);
    fault.boom = 1;
    while (s.work());
    expect(s.idle).toBe(true);
    expect(s.letters.get('shd_2')?.map((l) => l.no)).toEqual([1]);
  });

  it('a letter for a shard that has stopped waits until it runs again', () => {
    const hand = new Hand();
    const notes = new Notes();
    const { w } = start(hand, tempDir(), notes);
    w.drain();
    submit(w.shard('shd_2'), who(1, 'shd_2'), text('test.boom'), hand.ms);
    fault.boom = Number.POSITIVE_INFINITY;
    w.drain();
    submit(w.shard('shd_1'), who(1), text('test.send', hello('shd_2')), hand.ms);
    w.drain();
    expect(notes.kinds).toEqual(['recovered', 'stopped']);
    expect(w.shard('shd_1').letters.get('shd_2')?.length).toBe(1);
    fault.boom = 0;
    w.shard('shd_2').restart();
    w.drain();
    expect(waiting(w)).toEqual([]);
  });

  it.each([1, 2, 3, 5])('end the same with a crash after every %i transactions', (k) => {
    const calm = new Hand();
    const expected = play(start(calm).w, calm, LETTERS, drain);
    const hand = new Hand();
    const { o, w } = start(hand);
    let crashes = 0;
    const end = play(w, hand, LETTERS, (now) => {
      while (now.work(k)) {
        now.close();
        now = reopen(o, IDS);
        crashes++;
      }
      return now;
    });
    expect(crashes).toBeGreaterThan(5);
    for (const id of IDS) {
      expect(hashOf(end.shard(id))).toBe(hashOf(expected.shard(id)));
      expect(logOf(end.shard(id))).toEqual(logOf(expected.shard(id)));
    }
  });

  it('a letter waits while the other shard does not take it', () => {
    const hand = new Hand();
    const notes = new Notes();
    const { w } = start(hand, tempDir(), notes);
    w.drain();
    submit(w.shard('shd_1'), who(1), text('test.send', gift('shd_1', 'shd_2', '300')), hand.ms);
    w.shard('shd_1').work();
    const spy = vi.spyOn(ShardStore.prototype, 'append').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(w.work()).toBe(false);
    expect(notes.list).toEqual([{ shard_id: 'shd_2', kind: 'append_failed', message: 'disk full' }]);
    spy.mockRestore();
    w.drain();
    expect(has(w, 'shd_2', 2)).toBe(1300n);
    expect(waiting(w)).toEqual([]);
  });

  it('a letter that is missing stops the receiver', () => {
    const hand = new Hand();
    const { w } = start(hand);
    w.drain();
    for (const i of [1, 2]) submit(w.shard('shd_1'), who(1), text('test.send', hello('shd_2'), `h${i}`), hand.ms);
    w.shard('shd_1').work();
    w.shard('shd_1').letters.get('shd_2')?.shift();
    expect(w.work()).toBe(false);
    expect(w.shard('shd_2').stopped?.message).toMatch(/shd_1:shd_2:2 is next in the outbox, but only 0 letters/);
    expect(w.shard('shd_1').stopped).toBeNull();
    // 時計は全部の区画で止まる
    expect(w.scheduler.tick()).toBe(false);
  });
});

describe('three shards', () => {
  const IDS = ['shd_1', 'shd_2', 'shd_3'];
  const LETTERS = [
    ['shd_1', gift('shd_1', 'shd_2', '300')],
    ['shd_2', gift('shd_2', 'shd_3', '20')],
    ['shd_3', gift('shd_3', 'shd_1', '5')],
    ['shd_1', gift('shd_1', 'shd_3', '9', 'per_990001')],
    ['shd_1', hello('shd_3')],
  ] as const;

  it.each([1, 4])('lose nothing with a crash after every %i transactions', (k) => {
    const hand = new Hand();
    const o = worldOptions(tempDir(), hand);
    const w = play(create(o, IDS.map((id) => body(id))), hand, LETTERS, (now) => {
      while (now.work(k)) {
        now.close();
        now = reopen(o, IDS);
      }
      return now;
    });
    expect(IDS.map((id) => [has(w, id, 1), has(w, id, 2), has(w, id, TRANSIT)])).toEqual([
      [700n, 1005n, 0n],
      [980n, 1300n, 0n],
      [995n, 1020n, 0n],
    ]);
    expect(waiting(w)).toEqual([]);
    // shd_1 が出したのは手紙 3 通と、shd_3 への返事 1 通
    expect(count(w, 'shd_1', 'mail.sent@1')).toBe(4);
  });
});
