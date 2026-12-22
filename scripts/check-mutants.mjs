// Breaks the engine on purpose, one place at a time, and expects the engine tests to notice.
// Not part of `npm run check` (it runs the engine tests once per mutant): use it after changing the
// kernel or the harness. Works on copies in a temporary directory; the sources are never touched.
//   node scripts/check-mutants.mjs [-j N] [part of a name]
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const K = 'kernel/';
/** [name, file in packages/engine/src, exact text (must occur once), replacement] */
const MUTANTS = [
  // Indexes and the plan
  ['index: people out of order', 'state/people.ts', "insertSorted(index.ids, data<Created>(event).person_id, compareId)", "void index.ids.unshift(data<Created>(event).person_id)"],
  ['index: people not updated', 'state/people.ts', "(index, event) => insertSorted(index.ids, data<Created>(event).person_id, compareId)", "() => {}"],
  ['index: entry shared with the event', K + 'apply.ts', "  const entry = { ...e };\n  state.schedule.entries", "  const entry = e as ScheduleEntry;\n  state.schedule.entries"],
  ['index: planned entry appended', K + 'apply.ts', "insertSorted(derived.schedule, entry, compareEntry)", "derived.schedule.push(entry)"],
  ['index: removed entry stays', K + 'apply.ts', "  removeSorted(derived.schedule, entry, compareEntry);\n", ""],
  ['index: deadline appended', K + 'apply.ts', "insertSorted(derived.uptime, entry, compareUptime)", "derived.uptime.push(entry)"],
  ['sched: cancel ignored', K + 'apply.ts', "for (const no of s.cancel ?? [])", "for (const no of [] as number[])"],
  ['sched: done not required', K + 'runtime.ts', "if (occ.planned && ", "if (false && "],
  ['sched: the past is allowed', K + 'tx.ts', "if (compareKey(key, place.key) <= 0 ||", "if (false &&"],
  ['sched: number not counted', K + 'apply.ts', "  state.schedule.next_no = no + 1;\n", ""],
  ['sched: due a minute early', K + 'runtime.ts', "compareKey(key, last) > 0 ? to : to + 1", "compareKey(key, last) > 0 ? to : to"],
  // Order
  ['next: target excluded', K + 'next.ts', "if (planned.minute > target) return null;", "if (planned.minute >= target) return null;"],
  ['next: recurring before planned', K + 'next.ts', "compareKey(planned, key) < 0)) {", "planned.minute < key.minute)) {"],
  ['next: group ignored', K + 'next.ts', "if (compareKey(at(after.minute), after) > 0)", "if (row.rank > after.rank)"],
  ['next: condition ignored', K + 'next.ts', "(row.open?.(state, key.minute) ?? true)", "true"],
  ['next: only one part', K + 'next.ts', "after.no + 1 < (row.parts?.(state) ?? 1)", "after.no + 1 < 1"],
  ['table: buyback on any last day', K + 'occurrence-table.ts', "state.land.last_harvest_day === toGameTime(minute).day", "state.land.last_harvest_day !== null"],
  ['table: release after its day', K + 'occurrence-table.ts', "r.day === toGameTime(minute).day && ", ""],
  ['table: release of nothing', K + 'occurrence-table.ts', " && r.left_kg > 0", ""],
  ['table: emergency for ever', K + 'occurrence-table.ts', "state.market.bread_short_at === minute", "state.market.bread_short_at !== null"],
  ['parts: one too few', K + 'person-parts.ts', "+ PART - 1, PART)", ", PART)"],
  ['parts: wrong part of a person', K + 'person-parts.ts', "idiv(serial - 1, PART)", "idiv(serial, PART)"],
  // Registry
  ['registry: slice without an owner', K + 'registry.ts', " && !free.has(s)) throw", " && !free.has(s) && false) throw"],
  ['registry: ownerless with an owner', K + 'registry.ts', "for (const s of free) if (slices.has(s))", "for (const s of free) if (false)"],
  // Progress, clock, replay
  ['clock: outage counts as uptime', K + 'runtime.ts', "!p.paused && passed <= rules.time.clock.outage_gap_ms", "!p.paused"],
  ['clock: pause counts as uptime', K + 'runtime.ts', "!p.paused && passed <= rules", "passed <= rules"],
  ['clock: goes backwards', K + 'runtime.ts', "const real_time = Math.max(before, reading);", "const real_time = reading;"],
  ['progress: last not kept', K + 'runtime.ts', "progress: { now: key.minute, last: key } });", "progress: { now: key.minute } });"],
  ['progress: target not kept', K + 'runtime.ts', "progress: { ...clock, target: to },", "progress: { ...clock },"],
  ['progress: seq off', K + 'runtime.ts', "seq: old.seq + tx.events.length,", "seq: old.seq + Math.min(1, tx.events.length),"],
  ['replay: progress not restored', K + 'runtime.ts', "    state.progress = { ...p };\n", "    state.progress = { ...state.progress, tx_no: p.tx_no, seq };\n"],
  ['replay: state changed outside events', 'flows/needs.ts', "      changeHunger(ctx, changes);\n", "      for (const [id, h] of changes) (ctx.state.people.persons[id] as Person).hunger = h;\n"],
  ['replay: the ledger is skipped', K + 'apply.ts', "  if (ledger) applyOps(", "  if (ledger && state.progress.tx_no % 7 !== 5) applyOps("],
  ['hidden state in the flow', 'flows/needs.ts', "const today = (ctx: ReadCtx): number => toGameTime(ctx.now).day;", "let calls = 0;\nconst today = (ctx: ReadCtx): number => toGameTime(ctx.now).day + (++calls % 50 === 0 ? 1 : 0);"],
  ['draws: phase without the occurrence', K + 'tx.ts', "phase: place.phase,", "phase: 'x',"],
  ['draws: game day ignored', K + 'tx.ts', "gameDay: toGameTime(place.now).day,", "gameDay: 0,"],
  ['draws: seed ignored', K + 'tx.ts', "worldSeed: state.world.seed,", "worldSeed: 'x',"],
  // Commands
  ['command: check may emit', K + 'commands.ts', "  tx.readOnly(true);\n", ""],
  ['command: stale binding accepted', K + 'commands.ts', "binding.active && binding.person_id === person_id", "binding.active"],
  ['command: inactive binding accepted', K + 'commands.ts', "binding.active && ", ""],
  ['command: free of charge', K + 'kernel-events.ts', "    use[used.budget] += used.cost;\n", ""],
  ['command: once is not remembered', K + 'kernel-events.ts', "      use.once.push(used.once);\n", ""],
  ['command: refusal shows to nobody', K + 'commands.ts', "visibility: valid ? `self:${person_id}` : 'admin',", "visibility: 'admin',"],
  ['command: own events of others listed', K + 'commands.ts', "valid && visibleTo(person_id, e.visibility)", "valid"],
  ['quota: never cleared', K + 'kernel-events.ts', "    state.quota = {};\n", ""],
  ['quota: one more', K + 'quota.ts', "return Math.max(0, limit - ", "return Math.max(0, limit + 1 - "],
  // Data
  ['data: fractions allowed', K + 'data.ts', "if (!Number.isSafeInteger(value) || Object.is(value, -0))", "if (false)"],
  ['data: not frozen', K + 'data.ts', "return Object.freeze(out);", "return out;"],
  // Eating
  ['meal: not eaten counts as eaten', 'flows/needs.ts', "p.last_ate_day === day - 1", "p.last_ate_day !== null"],
  ['meal: youngest lot first', 'flows/needs.ts', "of ctx.ledger.lots(acc, 'bread'))", "of [...ctx.ledger.lots(acc, 'bread')].reverse())"],
  ['meal: held bread is eaten', 'flows/needs.ts', "lot.available < need ? lot.available : need", "lot.balance < need ? lot.balance : need"],
  ['meal: by hand does not move it', 'flows/needs.ts', "planned ? { cancel", "false ? { cancel"],
  ['meal: twice a day by hand', 'flows/needs.ts', "if (p.last_ate_day === today(ctx))", "if (false)"],
  ['meal: change moves today', 'flows/needs.ts', "day > today(ctx) ? moved : {}", "moved"],
  ['meal: time is public', 'state/people.ts', "type: 'person.meal_time_set@1',\n    visibility: `self:${person_id}`", "type: 'person.meal_time_set@1',\n    visibility: 'public'"],
  ['meal: day 0 is judged', 'flows/needs.ts', "if (day === 0) return;", "if (day < 0) return;"],
  // Mail
  ['mail: gap or copy taken', 'state/mail.ts', "  if (no !== expected) throw new Error(`${mail_id} has arrived", "  if (false) throw new Error(`${mail_id} has arrived"],
  ['mail: letter for another shard taken', 'state/mail.ts', "  if (to !== event.shard_id || from === to) throw", "  if (false) throw"],
  ['mail: own letter taken', 'state/mail.ts', "  if (to !== event.shard_id || from === to) throw", "  if (to !== event.shard_id) throw"],
  ['mail: letter to itself', 'state/mail.ts', "to !== to_shard || from === to) throw", "to !== to_shard) throw"],
  ['mail: arrival not counted', 'state/mail.ts', "  own.received[from] = no;\n", "  own.received[from] ??= 0;\n"],
  ['mail: sending not counted', 'state/mail.ts', "      own.next_no[to] = no + 1;\n", "      own.next_no[to] ??= 2;\n"],
  ['mail: one count for all shards', 'state/mail.ts', "${ctx.state.mail.next_no[to_shard] ?? 1}`", "${Math.max(1, ...Object.values(ctx.state.mail.next_no))}`"],
  ['mail: answered twice', 'state/mail.ts', "  if (!own.waiting[mail_id]) throw new Error(`${mail_id} does not wait for an answer`);\n  delete own.waiting[mail_id];", "  delete own.waiting[mail_id === '' ? '' : ''];"],
  ['mail: transit not checked', 'state/mail.ts', "if (has !== waits)", "if (false)"],
  ['mail: transit more than letters', 'state/mail.ts', "new Set([...sums.keys(), ...Object.keys(transit)])", "new Set([...sums.keys()])"],
  ['mail: transit less than letters', 'state/mail.ts', "new Set([...sums.keys(), ...Object.keys(transit)])", "new Set(Object.keys(transit))"],
  ['mail: ID of a waiting letter not checked', 'state/mail.ts', "if (p.id !== id || id !== `", "if (false && id !== `"],
  ['mail: number of a waiting letter not checked', 'state/mail.ts', "if (p.no >= (next_no[p.to_shard] ?? 1))", "if (false)"],
  ['mail: amount of a waiting letter not checked', 'state/mail.ts', "if (p.amount <= 0n)", "if (p.amount < 0n)"],
  ['mail: home of a waiting letter not checked', 'state/mail.ts', "if (state.ledger.accounts[p.from_acc]?.kind !== 'entity')", "if (!state.ledger.accounts[p.from_acc])"],
  ['mail: counters not checked', 'state/mail.ts', "no < least) out.push", "false) out.push"],
  ['mail: counter of itself', 'state/mail.ts', "!isShardId(shard) || shard === here ||", "!isShardId(shard) ||"],
  ['mail: bad letter sent', 'state/mail.ts', "  if (!isLetter.Check(letter)) throw", "  if (false) throw"],
  ['mail: bad letter read', 'state/mail.ts', "  if (!isLetter.Check(body)) throw", "  if (false) throw"],
  ['mail: receipt sent by hand', 'state/mail.ts', "  if (letter.kind === RECEIPT) throw", "  if (false) throw"],
  ['mail: who sent is public', 'state/mail.ts', "visibility: parcel ? audience(ctx, parcel.from_acc) : 'admin'", "visibility: 'public'"],
  ['mail: organization cannot see its parcel', 'state/mail.ts', "return `org:${owner}`", "return 'admin'"],
  ['mail: town cannot see its parcel', 'state/mail.ts', "`gov:${owner}`", "'admin'"],
  ['mail: parcel without an account', 'state/mail.ts', "  if ((parcel === undefined) !== (acc === null)) throw", "  if (false) throw"],
  ['mail: no answer to a refusal', 'state/mail.ts', "  answer(ctx, letter, { result: 'rejected', reason });\n", ""],
  ['mail: no answer to a delivery', 'state/mail.ts', "  answer(ctx, letter, { result: 'delivered' });\n", ""],
  ['mail: reason lost', 'state/mail.ts', "answer(ctx, letter, { result: 'rejected', reason })", "answer(ctx, letter, { result: 'rejected', reason: 'refused' })"],
  ['mail: receipt: other amount', 'state/mail.ts', " || sent.amount !== BigInt(receipt.amount)", ""],
  ['mail: receipt: other asset', 'state/mail.ts', " || sent.asset !== receipt.asset", ""],
  ['mail: receipt: other shard', 'state/mail.ts', "sent.to_shard !== letter.from_shard || ", ""],
  ['mail: receipt: shape not checked', 'state/mail.ts', "  if (!isReceipt.Check(receipt)) throw", "  if (false) throw"],
  ['mail: settled out of nowhere', 'state/mail.ts', "post(sent.asset, String(sent.amount), TRANSIT, EXT.clearing)", "post(sent.asset, String(sent.amount), TRANSIT, EXT.issue)"],
  ['mail: returned to clearing', 'state/mail.ts', "post(sent.asset, String(sent.amount), TRANSIT, acc)", "post(sent.asset, String(sent.amount), EXT.clearing, acc)"],
  ['mail: delivered from the issue', 'state/mail.ts', "post(parcel.asset, parcel.amount, EXT.clearing, acc)", "post(parcel.asset, parcel.amount, EXT.issue, acc)"],
  ['mail: carrier loses the parcel', 'state/mail.ts', "body: { kind, body, ...(parcel ? { parcel } : {}) } };", "body: { kind, body } };"],
  ['mail: unknown kind breaks', 'flows/mail.ts', "Object.hasOwn(kinds, letter.kind) ? kinds[letter.kind] : undefined", "kinds[letter.kind]"],
  ['mail: refusal of the flow ignored', 'flows/mail.ts', "if (reason !== null) return", "if (false) return"],
  ['mail: lost letter not noticed', 'flows/mail.ts', "  if (ctx.state.mail.received[letter.from_shard] === before) throw", "  if (false) throw"],
  ['mail: refused counts as delivered', 'flows/mail.ts', "receipt.result === 'delivered'", "receipt.result !== undefined"],
  ['mail: sender gone is ignored', 'flows/mail.ts', "if (people.persons[owner] || ", "if (owner || "],
  ['mail: sender is never found', 'flows/mail.ts', "people.persons[owner] || ", ""],
  ['mail: organization is never found', 'flows/mail.ts', " || orgs.orgs[owner]", ""],
  ['mail: no town is ignored', 'flows/mail.ts', "  if (!gov.town) throw new Error(`the owner of ${acc} is gone, and there is no town`);\n  return gov.town.acc;", "  return gov.town?.acc ?? acc;"],
  // Numbers of the people
  ['persons: everybody in every part', 'flows/persons.ts', "if (partOfPerson(id) !== occ.key.no) continue;", ""],
  ['persons: a day too late', 'flows/persons.ts', "const day = today - 1;", "const day = today;"],
  ['persons: same draws for all', 'flows/persons.ts', "ctx.rng('person.traits', id)", "ctx.rng('person.traits')"],
  ['persons: skills without the switch', 'flows/persons.ts', "if (!h.skills.enabled) return undefined;", ""],
  ['persons: body without the switch', 'flows/persons.ts', "if (!h.body.enabled) return null;", ""],
  ['persons: rules never checked', 'kernel/runtime.ts', "  for (const check of options.registry.ruleChecks) check(options.rules);", ""],
  ['persons: switch without its facts', 'flows/persons.ts', "if (on && !given) throw", "if (false) throw"],
  ['persons: bread does not feed', 'flows/persons.ts', "if (ateOn(p, day)) body = eat(", "if (false) body = eat("],
  ['persons: work does not tire', 'flows/persons.ts', "body = addWork(body, w.minutes, w.kind, h);", "body = addWork(body, 0, w.kind, h);"],
  ['persons: last work of a kind only', 'flows/persons.ts', "(used.get(w.kind) ?? 0) + w.used_slots", "w.used_slots"],
  ['persons: unused slots practise', 'flows/persons.ts', "      if (slots === 0) continue;\n", ""],
  ['persons: hunger is not felt', 'flows/persons.ts', "...(ateOn(p, day) ? [] : (['hungry'] as const))", ""],
  ['persons: same mood is written', 'flows/persons.ts', "if (mood !== old.mood) out.mood", "out.mood"],
  ['persons: second life event of a kind', 'flows/persons.ts', "[...new Map([...old.life, ...life].map((e) => [e.kind, e])).values()]", "[...old.life, ...life]"],
  ['persons: grows every day', 'flows/persons.ts', "for (let y = old.years + 1; y <= years; y++)", "for (let y = years; y <= years; y++)"],
  ['persons: promises of one party only', 'flows/persons.ts', "by.set(other, [...(by.get(other) ?? []), result])", "by.set(other, [result])"],
  ['persons: old promises forgotten', 'flows/persons.ts', "const start = old ?? newPromiseRecord(day);", "const start = newPromiseRecord(day);"],
  ['persons: old relations forgotten', 'flows/persons.ts', "updateBook(own?.relations ?? {", "updateBook({"],
  ['persons: nobody dies', 'flows/persons.ts', "if (cause) deaths.push([id, cause]);", ""],
  ['numbers: public', 'state/people.ts', "type: 'person.numbers_drawn@1', visibility: 'admin'", "type: 'person.numbers_drawn@1', visibility: 'public'"],
  ['numbers: day is public', 'state/people.ts', "type: 'person.day_passed@1', visibility: 'admin'", "type: 'person.day_passed@1', visibility: 'public'"],
  ['numbers: persona replaced', 'state/people.ts', "{ ...human.persona, ...persona }", "{ ...persona } as PersonaState"],
  ['death: still listed', 'state/people.ts', "(index, event) => removeSorted(index.ids, data<Died>(event).person_id, compareId)", "() => {}"],
  ['death: still listed after a restart', 'state/people.ts', ".filter((p) => !p.died)", ""],
  ['death: bindings stay', 'state/people.ts', "if (b.person_id === person_id) b.active = false;", "void b;"],
  ['death: all bindings go', 'state/people.ts', "if (b.person_id === person_id) b.active = false;", "b.active = false;"],
  ['death: trip stays planned', 'state/people.ts', "...(p.trip ? [p.trip.no] : [])", ""],
  ['social: public', 'state/social.ts', "visibility: 'admin'", "visibility: 'public'"],
  ['social: out of order', 'state/social.ts', ".sort((a, b) => compareId(a.other, b.other))", ""],
  ['social: dropped row stays', 'state/social.ts', "...(change.drop ?? []), ", ""],
  ['social: same rows are written', 'state/social.ts', "return !o || o.s !== r.s || o.last_day !== r.last_day;", "return true;"],
  ['social: dropping is not written', 'state/social.ts', "...(drop.length > 0 ? { drop } : {})", ""],
  // Travel
  ['travel: anywhere', 'flows/persons.ts', "if (!isPlace(ctx, to))", "if (false)"],
  ['travel: a second trip', 'flows/persons.ts', "if (p.trip) return refuse", "if (false) return refuse"],
  ['travel: to where one is', 'flows/persons.ts', "p.place === to ? refuse", "false ? refuse"],
  ['travel: no time on the way', 'flows/persons.ts', "ctx.now + ctx.rules.time.daily.town_travel_minutes", "ctx.now + 1"],
  ['travel: trip is public', 'state/people.ts', "type: 'person.trip_planned@1',\n    visibility: `self:${person_id}`", "type: 'person.trip_planned@1',\n    visibility: 'public'"],
  ['travel: never over', 'state/people.ts', "      p.place = place;\n      delete p.trip;\n", "      p.place = place;\n"],
  // The market
  ['market: every auction draws the same lots', 'flows/market.ts', 'const window = batchId(market, ctx.now);', 'const window = batchId(market, 60);'],
  ['market: lots of another purpose', 'flows/market.ts', "'market_tiebreak', id, 0)", "'market_tiebreak', id, 1)"],
  ['market: the peddler is one actor', 'flows/market.ts', "o.side === 'buy' ? merchant.acc : o.owner", "o.side === 'buy' ? o.owner : o.owner"],
  ['market: orders of the same minute take part', 'flows/market.ts', 'o.accepted_at < ctx.now', 'o.accepted_at <= ctx.now'],
  ['market: orders that have ended take part', 'flows/market.ts', 'o.expires_at > ctx.now', 'o.expires_at > 0'],
  ['market: three acts by hand', 'state/market.ts', 'if (n >= max) {', 'if (n > max) {'],
  ['market: acts by hand are not counted within a command', 'state/market.ts', 'this.#hands.set(key, n + 1);', ''],
  ['market: acts by hand never start again', 'state/market.ts', 'if (marketOfHands(key) === d.market) delete own.hands[key];', 'if (key === \'\') delete own.hands[key];'],
  ['market: orders of a plan count as acts by hand', 'state/market.ts', '  if (by !== \'hand\') return;\n', '  if (by === null) return;\n'],
  ['market: the difference stays on hold', 'state/market.ts', 'if (back > 0n) ops.push', 'if (back < 0n) ops.push'],
  ['market: the youngest lots are sold first', 'state/market.ts', 'const lots = free(this.#ledger, r.acc, r.market);', 'const lots = free(this.#ledger, r.acc, r.market).reverse();'],
  ['market: wheat for baking is for sale', 'state/market.ts', 'ledger.lots(acc, good).filter((l) => l.asset !== WHEAT_TO_BAKE && l.available > 0n)', 'ledger.lots(acc, good).filter((l) => l.available > 0n)'],
  ['market: a person may buy and sell', 'state/market.ts', 'o.market === r.market && o.side !== r.side && o.expires_at > next', 'o.market === r.market && o.side !== r.side && o.expires_at < 0'],
  ['market: both sides pass within one command', 'state/market.ts', '[...mine, ...this.#placed].find', '[...mine].find'],
  ['market: orders that end block the other side', 'state/market.ts', 'o.side !== r.side && o.expires_at > next', 'o.side !== r.side && o.expires_at > 0'],
  ['market: a change may add quantity', 'state/market.ts', 'if (r.to && r.to.qty > o.left) {', 'if (r.to && r.to.qty < 0) {'],
  ['market: orders of others can be changed', 'state/market.ts', 'if (!o || o.owner !== r.owner)', 'if (!o)'],
  ['market: a change of an order that ends', 'state/market.ts', 'if (o.expires_at <= nextAuction(now)) return refuse', 'if (o.expires_at < 0) return refuse'],
  ['market: what an earlier change put aside stays on hold', 'state/market.ts', 'if (earlier?.extra_hold) ops.push', 'if (earlier === null) ops.push'],
  ['market: a change is not paid for', 'state/market.ts', 'if (more > this.#ledger.available(o.acc, NAT)) return', 'if (more < 0n) return'],
  ['market: a cancel leaves the order', 'state/market.ts', 'if (!d.to) return dropOrder(own, d.order_id);', 'if (!d.to) return void delete own.changes[d.order_id];'],
  ['market: a change keeps its old number', 'state/market.ts', '      o.accept_no = d.accept_no;\n', ''],
  ['market: the oldest lots go back first', 'state/market.ts', 'for (const h of holdsOf(o).reverse()) {', 'for (const h of holdsOf(o)) {'],
  ['market: money without cover', 'state/market.ts', 'if (this.#ledger.available(r.acc, NAT) < total) return', 'if (total < 0n) return'],
  ['market: orders are public', 'state/market.ts', '      type: \'market.order_placed@1\',\n      visibility: scopeOf(r.owner),', '      type: \'market.order_placed@1\',\n      visibility: \'public\','],
  ['market: the settlement is public', 'state/market.ts', '      type: \'market.settled@1\',\n      visibility: \'admin\',', '      type: \'market.settled@1\',\n      visibility: \'public\','],
  ['market: fills are public', 'state/market.ts', '        type: \'market.filled@1\',\n        visibility: scopeOf(owner),', '        type: \'market.filled@1\',\n        visibility: \'public\','],
  ['market: the last price is forgotten', 'state/market.ts', 'ctx.state.market.goods[good]?.last_price ?? ctx.rules', 'ctx.rules'],
  ['market: the window of the reference price is one minute longer', 'state/market.ts', 'const window = (ctx.state.market.goods[good]?.window ?? []).filter((w) => w.minute > window_from);', 'const window = (ctx.state.market.goods[good]?.window ?? []).filter((w) => w.minute >= window_from);'],
  ['market: the state keeps old trades', 'state/market.ts', '(before?.window ?? []).filter((w) => w.minute > window_from)', '(before?.window ?? []).filter((w) => w.minute > 0)'],
  ['market: the numbers of the day go on', 'state/market.ts', 'for (const g of Object.values(own.goods)) g.today =', 'for (const g of Object.values(own.goods).slice(9)) g.today ='],
  ['market: the peddler never starts again', 'state/market.ts', '      own.peddler = {};\n', ''],
  ['market: day.stats at minute 0', 'state/market.ts', 'if (day < 0) return; // no day', 'if (day < -1) return; // no day'],
  ['market: the highest price is the lowest', 'state/market.ts', 'price > today.high) today.high', 'price < today.high) today.high'],
  ['market: the peddler forgets what he has sold', 'state/market.ts', 'const room = cap - done - out;', 'const room = cap - out;'],
  ['market: the peddler forgets his open orders', 'state/market.ts', 'const room = cap - done - out;', 'const room = cap - done;'],
  ['market: the odd ones come late', 'state/market.ts', '(round < rest ? 1 : 0)', '(round >= ROUNDS_PER_DAY - rest ? 1 : 0)'],
  ['market: the peddler keeps what he bought', 'state/market.ts', 'for (const l of free(ctx.ledger, acc, good)) {', 'for (const l of free(ctx.ledger, acc, good).slice(9)) {'],
  ['market: the peddler buys on credit', 'state/market.ts', 'affordable < BigInt(qty) ? Number(affordable) : qty', 'qty'],
  ['market: bread of the peddler hides a shortage', 'state/market.ts', 'if (o.side === \'sell\' && o.owner !== merchant) for_sale', 'if (o.side === \'sell\') for_sale'],
  ['market: bread is short while some is offered', 'state/market.ts', 'unfilled.buy > 0 && for_sale === 0', 'unfilled.buy > 0'],
  ['market: a shortage never ends', 'state/market.ts', 'own.bread_short_at = d.short ? d.minute : null;', 'if (d.short) own.bread_short_at = d.minute;'],
  ['market: a fixed price of the town counts as a trade', 'state/market.ts', 'prices: m === good ? pricesAfter', 'prices: m !== null ? pricesAfter'],
  ['market: the release is not used up', 'state/market.ts', 'if (d.release_left !== null && own.release) own.release.left_kg = d.release_left;', ''],
  ['market: released wheat may be sold again', 'state/market.ts', 'to: WHEAT_TO_BAKE, amt: all });\n    ops.push({ op: \'post\', asset: WHEAT_TO_BAKE,', 'to: WHEAT_TO_BAKE, amt: all });\n    ops.push({ op: \'relabel\', acc, from: WHEAT_TO_BAKE, to: \'wheat\', amt: all });\n    ops.push({ op: \'post\', asset: \'wheat\','],
  ['market: wheat is released to everybody', 'flows/market.ts', 'o.side === \'buy\' && ctx.state.orgs.orgs[o.owner]?.kind === \'bakery\'', 'o.side === \'buy\''],
  ['market: more is released than the town has', 'flows/market.ts', 'release.left_kg < stock ? release.left_kg : stock', 'release.left_kg'],
  ['market: orders last from today, not from the next auction', 'flows/market.ts', 'toGameTime(nextAuction(ctx.now)).day + days', 'toGameTime(ctx.now).day + days'],
  ['market: orders last eight days', 'flows/market.ts', 'return Math.min(first, last) * MINUTES_PER_DAY;', 'return first * MINUTES_PER_DAY;'],
  ['market: eight days may be asked for', 'flows/market.ts', 'if (days > max) return refuse', 'if (days > max + 1) return refuse'],
  ['market: one bad part does not stop the command', 'flows/market.ts', 'if (!tried.ok) return tried;', 'if (!tried.ok) break;'],
  ['market: a command costs one action', 'flows/market.ts', 'cost: (p) => p.orders.length,\n      check: (ctx, cmd) => {', 'cost: () => 1,\n      check: (ctx, cmd) => {'],
  ['market: a spoiled lot stays in the order', 'state/market.ts', 'filter((h) => ctx.ledger.hold(h).asset === asset)', 'filter((h) => ctx.ledger.hold(h).asset === null)'],
  ['market: closing forgets the change', 'state/market.ts', 'for (const h of extra ? [...holdsOf(o), extra] : holdsOf(o)) ledger.push', 'for (const h of holdsOf(o)) ledger.push'],
  ['market: the index keeps filled orders', 'state/market.ts', 'for (const f of d.fills) if (!state.market.orders[f.order_id]) unindex', 'for (const f of d.fills) if (state.market.orders[f.order_id] === null) unindex'],
  ['market: holds without an order pass', 'state/market.ts', '&& !used.has(id)) bad(', '&& used.has(\'\')) bad('],
  // Jobs and applications
  ['job: anybody offers for a business', 'flows/labor.ts', "if (speaksFor(ctx.state, employer) !== person_id) return", "if (false) return"],
  ['job: a business that is being closed offers', 'flows/labor.ts', "if (org && org.status !== 'active') return", "if (false) return"],
  ['job: offer below the minimum wage', 'flows/labor.ts', "wage < 1n || wage < minimum", "wage < 1n"],
  ['job: offer for a start that is over', 'flows/labor.ts', "p.start_day * MINUTES_PER_DAY + p.start_minute <= ctx.now", "p.start_day * MINUTES_PER_DAY + p.start_minute < ctx.now"],
  ['job: town outside of its programme', 'flows/labor.ts', "p.start_day + p.days - 1 > programme.until_day", "p.start_day > programme.until_day"],
  ['job: town pays out of its account', 'flows/labor.ts', "payer = programme.hold;", "void programme.hold;"],
  ['job: public works by lot', 'flows/labor.ts', "rule: public_works ? 'spread' : 'lottery'", "rule: 'lottery'"],
  ['job: old offers stay open', 'flows/labor.ts', "if (startOf(job) < ctx.now) closeJob", "if (false) closeJob"],
  ['job: lower than a new minimum wage', 'flows/labor.ts', "minimum !== null && job.hourly_wage < minimum", "false"],
  ['job: full and still open', 'flows/labor.ts', "if (job.filled >= job.openings) closeJob(ctx, job_id, 'filled');", ""],
  ['job: applications to a closed job stay', 'state/labor.ts', "for (const person of Object.keys(own.applications)) forgetJob(own, person, job_id);", ""],
  ['job: anybody takes an offer back', 'flows/labor.ts', "if (speaksFor(ctx.state, offer.job.employer) !== person_id)", "if (false)"],
  ['apply: to a job of your own', 'flows/labor.ts', "if (job.employer === person) return false;", ""],
  ['apply: manager above his limit', 'flows/labor.ts', "return job.hourly_wage <= (org.manager_pay_cap ??", "return true || job.hourly_wage <= (org.manager_pay_cap ??"],
  ['apply: manager without a limit gets nothing', 'flows/labor.ts', "(org.manager_pay_cap ?? medianWage(paidWork(ctx.state), ctx.rules.economy))", "(org.manager_pay_cap ?? 0n)"],
  ['apply: manager and the wages of the week', 'flows/labor.ts', "medianWage(paidWork(ctx.state),", "medianWage([],"],
  ['apply: any number', 'flows/labor.ts', "if (payload.applications.length > max)", "if (false)"],
  ['apply: a wish for the work is ignored', 'flows/labor.ts', "(w.work === null || w.work === work) &&", ""],
  ['apply: a wish for the wage is ignored', 'flows/labor.ts', "(w.min_hourly_wage === null || job.hourly_wage >= w.min_hourly_wage) &&", ""],
  ['apply: a wish for the start is ignored', 'flows/labor.ts', "job.start_minute <= w.start_between[1]", "true"],
  ['apply: others see it', 'state/labor.ts', "type: 'job.applied@1',\n    visibility: `self:${person_id}`", "type: 'job.applied@1',\n    visibility: 'public'"],
  // The matching
  ['match: persons in the order of their applications', 'flows/labor.ts', "tiebreakKey(ctx.state.world.seed, id,", "tiebreakKey('', id,"],
  ['match: other days of a contract are free', 'flows/labor.ts', "for (let d = Math.max(c.first_day, day + 1); d < lastDay(c); d++)", "for (let d = 0; d < 0; d++)"],
  ['match: slots worked today are free', 'flows/labor.ts', "if (worked > 0) out.push(", "if (false) out.push("],
  ['match: hunger is ignored', 'flows/labor.ts', "capacity[person_id] ?? ctx.rules.economy.labor.slots_per_day", "ctx.rules.economy.labor.slots_per_day"],
  ['match: who had work today is not seen', 'flows/labor.ts', "assigned_today: shifts.some((s) => s.day === day) || workedToday(ctx, person_id, day) > 0", "assigned_today: false"],
  ['match: relief is ignored', 'flows/labor.ts', "relieved: relief?.day === day &&", "relieved: false &&"],
  ['match: bought bread is relief', 'flows/labor.ts', "relief.eligible.includes(person_id)", "(relief.eligible.includes(person_id) || relief.kept[person_id] !== undefined)"],
  ['match: relief of another day', 'flows/labor.ts', "relieved: relief?.day === day &&", "relieved: relief !== null &&"],
  ['match: income counts tomorrow', 'flows/labor.ts', "    if (s.day > day) continue;\n", ""],
  ['match: income without the wages paid', 'flows/labor.ts', "sum += wage;", "sum += wage * 0n;"],
  ['match: former employer is forgotten', 'state/labor.ts', "own.previous_employer[d.person] = d.employer;", ""],
  ['match: first day is not held', 'flows/labor.ts', "planShift(ctx, c, c.first_day, true)", "planShift(ctx, c, c.first_day, false)"],
  // Shifts and wages
  ['shift: starts without the wage', 'flows/labor.ts', "if (wageToHold(ctx, s) > fundsOf(ctx, c.payer))", "if (false)"],
  ['shift: a day without wage ends the contract', 'flows/shared/labor.ts', "  dropShift(ctx, s, reason, sched);\n  follow(ctx, c, s.day);", "  dropShift(ctx, s, reason, sched);\n  endWhenOver(ctx, c);"],
  ['shift: a held shift is held again', 'state/labor.ts', "(s.wage_hold === null ? wageOf(ctx, contractOf(ctx, s), s.slots) : 0n)", "wageOf(ctx, contractOf(ctx, s), s.slots)"],
  ['shift: one day more than agreed', 'flows/shared/labor.ts', "if (next < lastDay(c) &&", "if (next <= lastDay(c) &&"],
  ['shift: ends before the wage is paid', 'flows/shared/labor.ts', "  payWage(ctx, s, worked, (paid) => taxOf(ctx, paid));\n  endWhenOver(ctx, c);", "  payWage(ctx, s, worked, (paid) => taxOf(ctx, paid));"],
  ['shift: outsiders see it', 'state/labor.ts', "return other === null || other === person ? `self:${person}`", "return true ? 'public'"],
  ['shift: work of yesterday uses slots of today', 'state/labor.ts', "if (d.day !== toGameTime(event.game_time).day || d.worked === 0) return;", "if (d.worked === 0) return;"],
  ['shift: worked slots are not counted', 'state/labor.ts', "(own.worked[d.person] ?? 0) + d.worked", "(own.worked[d.person] ?? 0)"],
  ['wage: early leave is paid in full', 'state/labor.ts', "const due = wageOf(ctx, c, worked);", "const due = wageOf(ctx, c, s.slots);"],
  ['wage: early leave lowers the income', 'state/labor.ts', "counted: `${wageOf(ctx, c, s.slots)}`", "counted: `${gross}`"],
  ['wage: tax is not taken', 'flows/shared/labor.ts', "incomeTax(paid, values.income_tax_bp).tax", "0n"],
  ['wage: tax is taken and not told', 'state/labor.ts', "tax: `${tax}`,", "tax: '0',"],
  ['wage: rest stays held', 'state/labor.ts', "if (held > gross) ledger.push(", "if (false) ledger.push("],
  ['wage: unpaid is forgotten', 'state/labor.ts', "unpaid: `${due - gross}`", "unpaid: '0'"],
  ['wage: paid work of slots that nobody worked', 'state/labor.ts', "(at[d.hourly_wage] ?? 0) + d.worked", "(at[d.hourly_wage] ?? 0) + 16"],
  ['wage: paid work of one shift only', 'state/labor.ts', "(at[d.hourly_wage] ?? 0) + d.worked", "d.worked"],
  ['wage: work without pay is counted', 'state/labor.ts', "if (BigInt(d.gross) > 0n) {", "if (true) {"],
  ['wage: paid work is kept for ever', 'state/labor.ts', "if (Number(d) < wages_from) delete own.paid7[d];", "void d;"],
  ['wage: paid work of too many days is not noticed', 'state/labor.ts', "if (days > WAGE_DAYS) out.push(", "if (false) out.push("],
  ['wage: paid work of no slots is not noticed', 'state/labor.ts', "if (slots < 1) out.push(", "if (false) out.push("],
  ['wage: absence lowers the income', 'state/labor.ts', "reason === 'absent' ? `${wageOf(ctx, c, s.slots)}` : '0'", "'0'"],
  ['wage: hunger counts as absence', 'state/labor.ts', "reason === 'absent' ? `${wageOf(ctx, c, s.slots)}` : '0'", "`${wageOf(ctx, c, s.slots)}`"],
  ['wage: dropped shift stays held', 'state/labor.ts', "ledger: s.wage_hold === null ? [] : [{ op: 'close', hold: s.wage_hold }],", "ledger: [],"],
  ['wage: income of 8 days', 'state/labor.ts', "income_window_days + 1;", "income_window_days;"],
  ['wage: more days are asked for than kept', 'flows/labor.ts', "if (days > WAGE_DAYS) throw", "if (false) throw"],
  // Hunger
  ['hunger: later shifts first', 'flows/labor.ts', "for (const s of shiftsOf(ctx, person)) {\n    if (s.day !== day) continue;", "for (const s of [...shiftsOf(ctx, person)].reverse()) {\n    if (s.day !== day) continue;"],
  ['hunger: shifts of tomorrow too', 'flows/labor.ts', "    if (s.day !== day) continue;\n    if (left === 0)", "    if (left === 0)"],
  ['hunger: slots are not used up', 'flows/labor.ts', "left = Math.max(0, left - s.slots);", ""],
  ['hunger: ends at the old time', 'state/labor.ts', "      s.end = d.end;\n      s.wage_hold = d.wage_hold;", "      s.wage_hold = d.wage_hold;"],
  ['hunger: cut shift stays held in full', 'state/labor.ts', "ledger: over > 0n ? [", "ledger: false ? ["],
  ['hunger: limit of yesterday stays', 'state/labor.ts', "own.capacity = Object.fromEntries(reduced);", "Object.assign(own.capacity, Object.fromEntries(reduced));"],
  // The end of a contract
  ['end: anybody quits for you', 'flows/labor.ts', "checkEnd(ctx, cmd, (c) => c.person === cmd.person_id)", "checkEnd(ctx, cmd, () => true)"],
  ['end: anybody dismisses', 'flows/labor.ts', "checkEnd(ctx, cmd, (c) => speaksFor(ctx.state, c.employer) === cmd.person_id)", "checkEnd(ctx, cmd, () => true)"],
  ['end: twice', 'flows/labor.ts', "if (c.ends_day !== null) return", "if (false) return"],
  ['end: works on after the notice', 'flows/shared/labor.ts', "working.day + 1);", "working.day + 2);"],
  ['end: shift of tomorrow stays', 'flows/shared/labor.ts', "for (const s of shifts) if (s !== working) dropShift(ctx, s, why);", "if (!working) for (const s of shifts) dropShift(ctx, s, why);"],
  ['labor: index in the wrong order', 'state/labor.ts', "(a, b) => byStart(of(a), of(b)))", "() => -1)"],
  ['labor: contract stays in the index', 'state/labor.ts', "      take(index.staff_of, employer, contract_id);\n", ""],
  ['labor: overlap is not noticed', 'state/labor.ts', "if (before && before.end > s.start)", "if (false)"],
  ['labor: too much work is not noticed', 'state/labor.ts', "if (slots > limit) out.push(", "if (false) out.push("],
  ['labor: contract without a shift is not noticed', 'state/labor.ts', "if (!working.has(id)) out.push(", "if (false) out.push("],
  ['labor: wrong hold is not noticed', 'state/labor.ts', "if (!h || h.ref !== s.id || h.acc !== acc)", "if (!h)"],
  // Production and construction
  ['bake: wheat for everything first', 'state/production.ts', "const WHEAT_LOTS = ['wheat:bake', 'wheat'];", "const WHEAT_LOTS = ['wheat', 'wheat:bake'];"],
  ['bake: more than the oven can', 'state/production.ts', "qty > roomOf(f, shift.day)", "qty > f.cap_per_day"],
  ['bake: the limit does not start again', 'state/production.ts', "f.cap_per_day - (f.today === day ? f.today_qty : 0)", "f.cap_per_day - f.today_qty"],
  ['bake: what was not made stays counted', 'state/production.ts', "if (f.today === d.day) f.today_qty -= d.qty - d.made;", ""],
  ['bake: given back to the wrong day', 'state/production.ts', "if (f.today === d.day) f.today_qty -=", "f.today_qty -="],
  ['bake: all the wheat is used', 'state/production.ts', "qtyToAmt(made * ctx.rules.economy.production.bake.wheat_kg)", "qtyToAmt(r.qty * ctx.rules.economy.production.bake.wheat_kg)"],
  ['bake: bread of the day before', 'state/production.ts', "`bread:${toGameTime(ctx.now).day}`", "`bread:${r.day}`"],
  ['build: takes work before it begins', 'state/production.ts', "(c.no === null ? c.slots_needed - c.slots_done : 0)", "c.slots_needed - c.slots_done"],
  ['build: always a minute later', 'state/production.ts', "compareKey(ctx.key, end) < 0 ? ctx.now : ctx.now + 1", "ctx.now + 1"],
  ['build: the material comes back', 'state/production.ts', "ledger: [{ op: 'use', hold: c.hold, legs: [[EXT.consume, `${ctx.ledger.holdLeft(c.hold)}`]] }],", "ledger: [{ op: 'close', hold: c.hold }],"],
  ['spoil: held goods are not lost', 'state/production.ts', "...held.map(({ hold, amt }): LedgerOp => ({ op: 'use', hold, legs: [[EXT.spoil, amt]] })),", ""],
  ['production: everybody sees the store', 'state/production.ts', "return owner.startsWith('org_') ? `org:${owner}` : `self:${owner}`;", "return 'public';"],
  ['production: run without a shift is not noticed', 'state/production.ts', "if (s?.status !== 'working' || s.day !== r.day)", "if (false)"],
  ['production: wrong hold is not noticed', 'state/production.ts', "if (!h || h.ref !== id || ledger.accounts[h.acc]?.owner !== r.owner)", "if (!h)"],
  // What a shift makes
  ['work: no run', 'flows/labor.ts', "    beginWork(ctx, s);\n", ""],
  ['work: early by one slot', 'flows/labor.ts', "finishShift(ctx, s, s.slots,", "finishShift(ctx, s, s.slots - 1,"],
  ['work: stone at the oven', 'flows/shared/work.ts', "work === 'bake' ? 'oven' : 'quarry'", "'oven'"],
  ['work: the first equipment always', 'flows/shared/work.ts', "best && room(best) >= room(f) ? best : f", "best ?? f"],
  ['work: the last equipment', 'flows/shared/work.ts', "room(best) >= room(f)", "room(best) > room(f)"],
  ['work: equipment of others', 'flows/shared/work.ts', "f.owner === owner && f.kind === kind", "f.kind === kind"],
  ['work: any equipment', 'flows/shared/work.ts', "f.owner === owner && f.kind === kind", "f.owner === owner"],
  ['work: no wheat stops the clock', 'flows/shared/work.ts', "    qty = Math.min(qty, idiv(amtToQty(bakingWheat(ctx, employer)), wheat_kg));\n", "    void wheat_kg;\n"],
  ['work: a run of nothing', 'flows/shared/work.ts', "  if (qty > 0) startRun(", "  startRun("],
  ['work: more than the room', 'flows/shared/work.ts', "let qty = Math.min(most, roomOf(facility, s.day));", "let qty = most;"],
  ['work: no room for the rest of others', 'flows/shared/work.ts', "slotsPerUnit(ctx, recipe) * FULL_BP * FULL_BP - 1, s.slots", "0, s.slots"],
  ['work: origin of the shift is lost', 'flows/shared/work.ts', "qty, s.origin)", "qty, null)"],
  ['work: the rest of others is ignored', 'flows/shared/work.ts', "produce(ctx, run.recipe, carried, worked, run.qty)", "produce(ctx, run.recipe, 0, worked, run.qty)"],
  ['work: all the slots of an early leave', 'flows/shared/work.ts', "produce(ctx, run.recipe, carried, worked, run.qty)", "produce(ctx, run.recipe, carried, s.slots, run.qty)"],
  ['work: more than the run took', 'flows/shared/work.ts', "carried, worked, run.qty)", "carried, worked, Number.MAX_SAFE_INTEGER)"],
  ['work: the rest is lost', 'flows/shared/work.ts', "finishRun(ctx, s.id, units, acc);", "finishRun(ctx, s.id, units, 0);"],
  ['work: the rest is not kept', 'state/production.ts', "      f.work_acc = d.work_acc;\n", ""],
  ['work: land of others', 'flows/shared/work.ts', "filter((p) => p.holder === holder)", "filter((p) => p.holder !== null)"],
  ['work: nothing is sown', 'flows/shared/work.ts', "  for (const id of own) sow(ctx, id, day);\n", ""],
  ['work: the day of the end', 'flows/shared/work.ts', "farm(ctx, c.employer, s.day, worked)", "farm(ctx, c.employer, Math.floor(ctx.now / 1440), worked)"],
  ['work: no more than a usual day', 'flows/shared/work.ts', "of [tend_slots_per_day, tend_slots_max_per_day]", "of [tend_slots_per_day]"],
  ['work: the most for the first crop', 'flows/shared/work.ts', "of [tend_slots_per_day, tend_slots_max_per_day]", "of [tend_slots_max_per_day]"],
  ['work: care of this day is forgotten', 'flows/shared/work.ts', "goal - tendedOn(crop, day)", "goal"],
  ['work: crop of a later day', 'flows/shared/work.ts', "if (!crop || day < crop.sown_day) continue;", "if (!crop) continue;"],
  ['work: slots used twice on the land', 'flows/shared/work.ts', "if (want > 0) left -= tend(", "if (want > 0) tend("],
  ['work: buildings of others', 'flows/shared/work.ts', "c.owner === owner ? Math.min(left, slotsWanted(c)) : 0", "Math.min(left, slotsWanted(c))"],
  ['work: slots used twice on buildings', 'flows/shared/work.ts', "    left -= slots;\n", ""],
  ['work: no slots, but the seed', 'flows/shared/work.ts', "  if (worked === 0) return;\n", ""],
  // Land
  ['land: weather for everybody', 'state/land.ts', "type: 'weather.rolled@1', visibility: 'admin'", "type: 'weather.rolled@1', visibility: 'public'"],
  ['land: harvest for everybody', 'state/land.ts', "    type: 'crop.harvested@1',\n    visibility: seenBy(holder),", "    type: 'crop.harvested@1',\n    visibility: 'public',"],
  ['land: forecast for nobody', 'state/land.ts', "type: 'weather.forecast@1', visibility: 'public'", "type: 'weather.forecast@1', visibility: 'admin'"],
  ['land: crop changes hands', 'state/land.ts', "if (p?.crop) throw", "if (false) throw"],
  ['land: seed stays with the parcel', 'state/land.ts', "ledger: p?.seed_hold ? [{ op: 'close', hold: p.seed_hold }] : [],", "ledger: [],"],
  ['land: same holder again', 'state/land.ts', "  if (p && p.holder === holder) return p.id;\n", ""],
  ['land: sown at any time', 'state/land.ts', " || !canSow(day, economy)", ""],
  ['land: sown twice', 'state/land.ts', "if (p.holder === null || p.crop || ", "if (p.holder === null || "],
  ['land: free wheat before the seed', 'state/land.ts', "if (p.seed_hold !== null) {\n    ledger", "if (false) {\n    ledger"],
  ['land: seed of any wheat', 'state/land.ts', "ctx.ledger.available(acc, WHEAT) < amt", "ctx.ledger.goodAvailable(acc, WHEAT) < amt"],
  ['land: seed for nothing', 'state/land.ts', "if (ctx.ledger.available(acc, WHEAT) < amt) return false;", "if (ctx.ledger.available(acc, WHEAT) < amt) ctx.peek('hld');"],
  ['land: harvest a day late', 'state/land.ts', "calendarOf(day).day_of_season + DAYS_PER_SEASON", "calendarOf(day).day_of_season + DAYS_PER_SEASON + 1"],
  ['land: no limit for the day before', 'state/land.ts', "crop.today_slots : crop.day_before_slots;", "crop.today_slots : 0;"],
  ['land: day before after a gap', 'state/land.ts', "day === crop.today + 1 ? crop.today_slots : 0", "crop.today_slots"],
  ['land: day before forgotten', 'state/land.ts', "day === crop.today + 1 ? crop.today_slots : 0", "0"],
  ['land: old work accepted', 'state/land.ts', "if (day < crop.today - 1) throw", "if (false) throw"],
  ['land: all work helps', 'state/land.ts', "const useful = slots < room ? slots : room;", "const useful = slots;"],
  ['land: event for no work', 'state/land.ts', "  if (useful <= 0) return 0;\n", ""],
  ['land: lost wheat stored', 'state/land.ts', "qtyToAmt(h.kg - h.lost_kg)", "qtyToAmt(h.kg)"],
  ['land: last harvest unknown', 'state/land.ts', "      own.last_harvest_day = day;\n", ""],
  ['farming: weather every season', 'flows/farming.ts', "if (season === 'spring') rollWeather", "if (season !== 'winter') rollWeather"],
  ['farming: forecast of spring', 'flows/farming.ts', "forecast(coef, ctx.rng", "forecast(ctx.state.land.weather?.coef_bp.spring ?? 0, ctx.rng"],
  ['farming: weather of spring', 'flows/farming.ts', "calendarOf(sown_day).season", "'spring'"],
  ['farming: one store for all', 'flows/farming.ts', "&& ofTown(a.owner) === town) stock", ") stock"],
  ['farming: outside is a store', 'flows/farming.ts', "a.kind === 'entity' && a.owner", "a.owner"],
  ['farming: wheat of the peddler takes room', 'flows/farming.ts', "a.owner !== market.merchant?.id && ", ""],
  ['farming: baking wheat needs no room', 'flows/farming.ts', "ctx.ledger.goodBalance(acc, 'wheat')", "ctx.ledger.balance(acc, 'wheat')"],
  ['farming: any granary', 'flows/farming.ts', "f.kind === 'granary' && ofTown(f.owner) === town", "f.kind === 'granary'"],
  ['farming: any building', 'flows/farming.ts', "f.kind === 'granary' && ofTown", "ofTown"],
  ['farming: town with the private room', 'flows/farming.ts', "town ? e.genesis.town_wheat_capacity_kg : e", "false ? e.genesis.town_wheat_capacity_kg : e"],
  ['farming: no seed kept', 'flows/farming.ts', ">= qtyToAmt(seed) ? seed : 0", ">= qtyToAmt(seed) ? 0 : 0"],
  ['farming: seed only of the harvest', 'flows/farming.ts', "free + qtyToAmt(stored) >=", "qtyToAmt(stored) >="],
  ['farming: seed only above 15 kg', 'flows/farming.ts', "free + qtyToAmt(stored) >=", "free + qtyToAmt(stored) >"],
  // Relief
  ['relief: second piece', 'state/relief.ts', "  if (rations.got[person_id]) return false;\n", ""],
  ['relief: no limit of imports', 'state/relief.ts', "    if ((rations.imported + 1) * qty > economy.relief.emergency_import_cap_per_day) return false;\n", ""],
  ['relief: one import too many', 'state/relief.ts', "(rations.imported + 1) * qty >", "rations.imported * qty >"],
  ['relief: imports not counted', 'state/relief.ts', "      if (source === 'emergency_import') own.rations.imported += 1;\n", ""],
  ['relief: stock counts as import', 'state/relief.ts', "if (source === 'emergency_import') own.rations", "own.rations"],
  ['relief: newest bread first', 'state/relief.ts', "ctx.ledger.lots(acc, 'bread').find(", "[...ctx.ledger.lots(acc, 'bread')].reverse().find("],
  ['relief: day not opened', 'state/relief.ts', "  dayOf(ctx.state.relief, day);\n", ""],
  ['relief: opened twice', 'state/relief.ts', "if (own.today) throw", "if (false) throw"],
  ['relief: base price', 'state/relief.ts', "economy.prices.cap.bread * amt", "economy.prices.base.bread * amt"],
  ['relief: the town pays for all', 'state/relief.ts', "const bySelf = source === 'emergency_import' && buy?.payer === 'person';", "const bySelf = false;"],
  ['relief: held money is free', 'state/relief.ts', "if (rest > ctx.ledger.available(acc, NAT)) return null;", "if (rest > ctx.ledger.balance(acc, NAT)) return null;"],
  ['relief: money set aside unused', 'state/relief.ts', "if (buy.hold !== undefined) {", "if (false) {"],
  ['relief: money of others', 'state/relief.ts', "if (hold?.acc !== acc || hold.asset !== NAT) throw", "if (!hold) throw"],
  ['relief: goods as money', 'state/relief.ts', "if (hold?.acc !== acc || hold.asset !== NAT) throw", "if (hold?.acc !== acc) throw"],
  ['relief: buyer counts as in need', 'state/relief.ts', "if (free) addEligible(", "addEligible("],
  ['relief: served is not in need', 'state/relief.ts', "      if (free) addEligible(today, person_id);\n", ""],
  ['relief: still short with bread', 'state/relief.ts', "      delete today.short[person_id];\n", ""],
  ['relief: the short are not in need', 'state/relief.ts', "      addEligible(today, person_id);\n    },", "    },"],
  ['relief: list in the order given', 'state/relief.ts', "eligible: [...eligible].sort(compareId)", "eligible: [...eligible]"],
  ['relief: names for everybody', 'state/relief.ts', "    type: 'relief.allocated@1',\n    visibility: self(person_id),", "    type: 'relief.allocated@1',\n    visibility: 'public',"],
  ['relief: shortfall for everybody', 'state/relief.ts', "    type: 'relief.shortfall@1',\n    visibility: self(person_id),", "    type: 'relief.shortfall@1',\n    visibility: 'public',"],
  ['relief: gifts for everybody', 'state/relief.ts', "    type: 'relief.transfer_recorded@1',\n    visibility: self(person_id),", "    type: 'relief.transfer_recorded@1',\n    visibility: 'public',"],
  ['relief: list for everybody', 'state/relief.ts', "    type: 'relief.assessed@1',\n    visibility: 'admin',", "    type: 'relief.assessed@1',\n    visibility: 'public',"],
  ['relief: closed with bread kept', 'state/relief.ts', "if (Object.keys(open.kept).length > 0) throw", "if (false) throw"],
  ['relief: yesterday forgotten', 'state/relief.ts', "own.yesterday = dayOf(own, day);", "dayOf(own, day);"],
  ['relief: rations go on', 'state/relief.ts', "own.rations = { day: next_day, imported: 0, got: {} };", "own.rations = { ...own.rations, day: next_day };"],
  ['relief: gifts replace each other', 'state/relief.ts', "(days[day] ?? 0n) + BigInt(value)", "BigInt(value)"],
  ['relief: gift of nothing', 'state/relief.ts', "  if (value === 0n) return;\n", ""],
  ['relief: gifts dropped a day early', 'state/relief.ts', "today(ctx) - ctx.rules.economy.relief.addback_days;", "today(ctx) - ctx.rules.economy.relief.addback_days + 1;"],
  ['relief: gifts never dropped', 'state/relief.ts', "if (Number(day) < before) delete days[day];", "void 0;"],
  ['relief: person without gifts stays', 'state/relief.ts', "if (Object.keys(days).length === 0) delete own.transfers[id];", ""],
  ['relief: event for nothing dropped', 'state/relief.ts', "  if (old) ctx.emit", "  ctx.emit"],
  ['land: harvest not planned, not checked', 'state/land.ts', "plan?.kind !== HARVEST || plan.ref !== id", "false"],
  ['land: seed for nobody, not checked', 'state/land.ts', "h.purpose === SEED && parcels", "false && parcels"],
  ['land: seed of others, not checked', 'state/land.ts', "accounts[h.acc]?.owner !== p.holder", "false"],
  ['relief: number of imports, not checked', 'state/relief.ts', "rations.imported !== imported", "false"],
  ['relief: bread for nobody, not checked', 'state/relief.ts', "h.purpose === RATION && today", "false && today"],
  ['relief: bread of others, not checked', 'state/relief.ts', "owner !== id && owner !== state.gov.town?.id", "false"],
  // Genesis: the town, the businesses and what everybody starts with
  ['town: founded twice', 'state/gov.ts', "if (own.town) throw", "if (false) throw"],
  ['town: no wage is a wage of zero', 'state/gov.ts', "v.minimum_hourly_wage === null ? null : BigInt(v.minimum_hourly_wage)", "BigInt(v.minimum_hourly_wage ?? 0)"],
  ['town: rules shared with the state', 'state/gov.ts', "reserve_release: thaw(v.reserve_release)", "reserve_release: v.reserve_release"],
  ['town: seen by the owner alone', 'state/gov.ts', "visibility: 'public'", "visibility: 'admin'"],
  ['town: fund not issued', 'state/gov.ts', "`-${nat + fund}`], [acc, `${nat + fund}`]", "`-${nat}`], [acc, `${nat}`]"],
  ['town: fund can be spent', 'state/gov.ts', "  if (fund > 0n) ledger.push({ op: 'hold', id: hld, acc, asset: NAT, amt: `${fund}`, purpose: NEWCOMERS, ref: id });\n", ""],
  ['town: a hold of nothing', 'state/gov.ts', "  if (fund > 0n) ledger.push(", "  if (true) ledger.push("],
  ['town: no fund, but its name', 'state/gov.ts', "newcomer_hold: fund > 0n ? hld : null", "newcomer_hold: hld"],
  ['town: hold not counted', 'state/gov.ts', "alloc: fund > 0n ? [id, acc, hld] : [id, acc]", "alloc: [id, acc]"],
  ['town: laws without a town, not checked', 'state/gov.ts', "own.values ? ['gov: there are laws and no town'] : []", "[]"],
  ['town: no laws, not checked', 'state/gov.ts', "if (!own.values) out.push", "if (false) out.push"],
  ['town: account of others, not checked', 'state/gov.ts', "ledger.accounts[town.acc]?.owner !== town.id", "false"],
  ['town: fund on another account, not checked', 'state/gov.ts', "h?.acc !== town.acc || h.purpose !== NEWCOMERS", "h?.purpose !== NEWCOMERS"],
  ['town: fund for something else, not checked', 'state/gov.ts', "h?.acc !== town.acc || h.purpose !== NEWCOMERS", "h?.acc !== town.acc"],
  ['town: sales tax as income tax', 'state/gov.ts', "income_tax_bp: laws.income_tax_bp", "income_tax_bp: laws.sales_tax_bp"],
  ['org: founded twice', 'state/orgs.ts', "if (own.orgs[id]) throw", "if (false) throw"],
  ['org: endowed twice', 'state/orgs.ts', "if (Object.keys(org.shares).length) throw", "if (false) throw"],
  ['org: nobody is paid', 'state/orgs.ts', "      org.payees = { ...shares };\n", ""],
  ['org: two lists in one', 'state/orgs.ts', "org.payees = { ...shares };", "org.payees = org.shares;"],
  ['org: list shared with the event', 'state/orgs.ts', "org.shares = { ...shares };", "org.shares = shares;"],
  ['org: list for everybody', 'state/orgs.ts', "visibility: `org:${org_id}`", "visibility: 'public'"],
  ['org: seen by nobody', 'state/orgs.ts', "visibility: 'public'", "visibility: 'admin'"],
  ['org: under another name, not checked', 'state/orgs.ts', "if (org.id !== id) out.push", "if (false) out.push"],
  ['org: account of others, not checked', 'state/orgs.ts', "ledger.accounts[org.acc]?.owner !== id", "false"],
  ['org: no shares, not checked', 'state/orgs.ts', "Object.keys(org.shares).length === 0", "false"],
  ['org: payees not checked', 'state/orgs.ts', "for (const [what, roll] of [['shares', org.shares], ['payees', org.payees]] as const)", "for (const [what, roll] of [['shares', org.shares]] as const)"],
  ['org: part of a share, not checked', 'state/orgs.ts', "!Number.isSafeInteger(n) || n < 1", "n < 1"],
  ['org: no share, not checked', 'state/orgs.ts', "!Number.isSafeInteger(n) || n < 1", "!Number.isSafeInteger(n)"],
  ['org: shares of strangers, not checked', 'state/orgs.ts', "!people.persons[holder] && gov.town?.id !== holder", "false"],
  ['org: the town may not have shares', 'state/orgs.ts', " && gov.town?.id !== holder", ""],
  ['org: money of nothing', 'state/orgs.ts', "amount === '0' ? [] : ", ""],
  ['genesis: any number of people', 'flows/genesis.ts', "if (town && count !== start.population) throw", "if (false) throw"],
  ['genesis: number of people without a town', 'flows/genesis.ts', "if (town && count !== start.population) throw", "if (count !== start.population) throw"],
  ['genesis: rich in a town', 'flows/genesis.ts', "(p.nat !== undefined || p.goods)", "p.goods"],
  ['genesis: fed in a town', 'flows/genesis.ts', "(p.nat !== undefined || p.goods)", "p.nat !== undefined"],
  ['genesis: starts in debt', 'flows/genesis.ts', "if (nat.startsWith('-')) throw", "if (false) throw"],
  ['genesis: goods dropped without a word', 'flows/genesis.ts', "if (unknown.length) throw", "if (false) throw"],
  ['genesis: bread of no age', 'flows/genesis.ts', "spoil_days === null ? good : `${good}:0`", "good"],
  ['genesis: farm without wheat', 'flows/genesis.ts', "{ wheat: start.private_wheat_kg }", "{}"],
  ['genesis: town without wheat', 'flows/genesis.ts', "wheat_kg: start.town_wheat_kg", "wheat_kg: 0"],
  ['genesis: farm has all the land', 'flows/genesis.ts', "i < parcels.leased_to_farm ? farm : null", "farm"],
  ['genesis: too few parcels', 'flows/genesis.ts', "i < parcels.total", "i < parcels.leased_to_farm"],
  ['genesis: no oven', 'flows/genesis.ts', "business('bakery', cash.bakery, {}, 'oven')", "business('bakery', cash.bakery, {})"],
  ['genesis: no peddler', 'flows/genesis.ts', "  openPeddler(ctx, cash.merchant);\n", ""],
  ['genesis: nobody can enter', 'flows/genesis.ts', "    createBinding(ctx, id);\n", ""],
  // Old goods, and what ends with the day
  ['spoilage: wheat as well', 'flows/spoilage.ts', ".spoil_days !== null)", ".spoil_days !== undefined)"],
  ['spoilage: a day late', 'flows/spoilage.ts', "Number(lotOf(asset) ?? NaN), day,", "Number(lotOf(asset) ?? NaN), day - 1,"],
  ['spoilage: a day early', 'flows/spoilage.ts', "Number(lotOf(asset) ?? NaN), day,", "Number(lotOf(asset) ?? NaN), day + 1,"],
  ['spoilage: bread without a day is old', 'flows/spoilage.ts', "lotOf(asset) ?? NaN", "lotOf(asset) ?? 0"],
  ['spoilage: what is held stays', 'flows/spoilage.ts', ".held(acc, asset) > 0n ?", ".held(acc, asset) < 0n ?"],
  ['spoilage: holds of others are taken', 'flows/spoilage.ts', "h.acc === acc && h.asset === asset", "h.asset === asset"],
  ['spoilage: holds on other lots are taken', 'flows/spoilage.ts', "h.acc === acc && h.asset === asset", "h.acc === acc"],
  ['spoilage: parents before children', 'flows/spoilage.ts', "compareId(b, a))", "compareId(a, b))"],
  ['spoilage: parcels on the way are lost', 'flows/spoilage.ts', "      if (owner === null) return [];\n", ""],
  ['spoilage: accounts in the order of the ledger', 'flows/spoilage.ts', "    .sort(([a], [b]) => compareId(a, b))\n", ""],
  ['spoilage: orders keep the lot', 'flows/spoilage.ts', "  for (const asset of new Set(stores.flatMap((s) => s.lots))) shrinkOrders(ctx, asset);\n", ""],
  ['spoilage: only what was made here is forgotten', 'flows/spoilage.ts', "EXTERNAL_ACCOUNTS.filter((acc) => ", "EXTERNAL_ACCOUNTS.filter((acc) => acc === 'ext:produce' && "],
  ['spoilage: a lot on the way is forgotten', 'flows/spoilage.ts', " && ctx.ledger.holders(asset) === 0", ""],
  ['spoilage: good without a lot is forgotten', 'flows/spoilage.ts', "lotOf(asset) !== null && ", ""],
  ['spoilage: lots forgotten in any order', 'flows/spoilage.ts', "gone.sort(compareAsset)", "gone.sort()"],
  ['spoilage: nothing is forgotten', 'flows/spoilage.ts', "      clearAway(ctx, goods);\n", ""],
  ['spoilage: forgotten without the ledger', 'state/production.ts', "assets.map((asset): LedgerOp => ({ op: 'retire', asset }))", "[]"],
  ['plans: orders never end', 'flows/plans.ts', "      closeOrders(ctx, over.map((o) => o.id), 'expired');\n", ""],
  ['plans: orders end a day late', 'flows/plans.ts', "o.expires_at <= ctx.now", "o.expires_at < ctx.now"],
  ['plans: all orders end', 'flows/plans.ts', "o.expires_at <= ctx.now", "o.expires_at > 0"],
  ['plans: orders end for another reason', 'flows/plans.ts', "'expired'", "'guard'"],
];

/**
 * Part of a name before the colon -> the test file most likely to notice. That one runs first, alone;
 * all others run only when it has noticed nothing, so the verdict is the same as with all of them.
 */
const LIKELY = {
  apply: 'labor',
  bake: 'production',
  build: 'production',
  death: 'persons',
  end: 'labor',
  farming: 'farming',
  genesis: 'genesis',
  hunger: 'labor',
  job: 'labor',
  labor: 'labor',
  land: 'farming',
  mail: 'mail',
  market: 'market',
  match: 'labor',
  meal: 'needs',
  numbers: 'persons',
  persons: 'persons',
  plans: 'spoilage',
  org: 'genesis',
  production: 'production',
  relief: 'relief',
  shift: 'labor',
  social: 'persons',
  spoil: 'production',
  spoilage: 'spoilage',
  town: 'genesis',
  travel: 'persons',
  wage: 'labor',
  work: 'work',
};

const args = process.argv.slice(2);
const j = args.indexOf('-j');
const jobs = j < 0 ? Math.max(1, Math.min(12, Math.floor(availableParallelism() / 3))) : Number(args.splice(j, 2)[1]);
const wanted = MUTANTS.filter(([name]) => name.includes(args[0] ?? ''));
if (!(jobs >= 1) || wanted.length === 0) {
  console.error('check-mutants: nothing to do');
  process.exit(2);
}

const root = realpathSync.native(fileURLToPath(new URL('..', import.meta.url)));
const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'ai-nation-mutants-')));

/** A copy of the engine next to links to everything else. */
function prepare(n, mutant) {
  const dir = join(temp, String(n));
  mkdirSync(join(dir, 'packages'), { recursive: true });
  cpSync(join(root, 'packages/engine/src'), join(dir, 'packages/engine/src'), { recursive: true });
  cpSync(join(root, 'packages/engine/test'), join(dir, 'packages/engine/test'), { recursive: true });
  cpSync(join(root, 'packages/engine/package.json'), join(dir, 'packages/engine/package.json'));
  cpSync(join(root, 'package.json'), join(dir, 'package.json'));
  for (const name of ['node_modules', 'rules']) symlinkSync(join(root, name), join(dir, name), 'junction');
  if (mutant) {
    const [name, file, from, to] = mutant;
    const path = join(dir, 'packages/engine/src', file);
    const text = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
    if (text.split(from).length !== 2) throw new Error(`${name}: the text to replace occurs ${text.split(from).length - 1} times in ${file}`);
    writeFileSync(path, text.replace(from, () => to));
  }
  return dir;
}

/** `limit`: a mutant that never ends has been noticed; the tests themselves end far sooner. */
function runTests(dir, limit, file) {
  return new Promise((done) => {
    const p = spawn(
      process.execPath,
      ['node_modules/vitest/vitest.mjs', 'run', '--testTimeout=60000', '--maxWorkers=3', '--reporter=json', '--outputFile=out.json', file ? `packages/engine/test/${file}.test.ts` : 'packages/engine'],
      { cwd: dir, stdio: 'ignore', timeout: limit, killSignal: 'SIGKILL' },
    );
    p.on('close', (code, signal) => {
      let failed = [];
      let ran = 0;
      /** Test file -> number of its tests. */
      const files = {};
      try {
        const out = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
        ran = out.numTotalTests;
        for (const f of out.testResults) files[basename(f.name, '.test.ts')] = f.assertionResults.length;
        failed = out.testResults.flatMap((f) => f.assertionResults.filter((t) => t.status === 'failed').map((t) => t.title));
      } catch {
        // no report: shown as 0 tests
      }
      rmSync(join(dir, 'out.json'), { force: true }); // never taken for the report of the next run
      done({ code, ran, failed, files, hung: signal !== null });
    });
  });
}

let exit = 0;
try {
  const dirs = wanted.map((m, i) => prepare(i + 1, m));
  const begun = Date.now();
  const base = await runTests(prepare(0, null), 120_000);
  const limit = Math.max(20_000, 6 * (Date.now() - begun));
  if (base.code !== 0 || base.ran === 0) throw new Error(`the tests fail without a mutant (${base.ran} tests, ${base.failed.join('; ')})`);
  console.log(`unchanged: ${base.ran} tests pass`);
  let next = 0;
  let missed = 0;
  await Promise.all(
    Array.from({ length: Math.min(jobs, wanted.length) }, async () => {
      while (next < wanted.length) {
        const i = next++;
        const file = LIKELY[wanted[i][0].split(':')[0]];
        if (file && !base.files[file]) throw new Error(`no test file ${file}`);
        // A mutant that does not even load says nothing about the tests.
        const judge = (r, tests) => (r.hung ? 'noticed' : r.code === 0 ? 'MISSED ' : r.ran < tests ? 'BROKEN ' : 'noticed');
        let r = file && (await runTests(dirs[i], limit, file));
        let verdict = r && judge(r, base.files[file]);
        if (verdict !== 'noticed') {
          r = await runTests(dirs[i], limit);
          verdict = judge(r, base.ran);
        }
        if (verdict !== 'noticed') missed++;
        console.log(`${verdict} ${wanted[i][0]}${verdict === 'noticed' ? ` (${r.hung ? `did not end in ${limit} ms` : `${r.failed.length}: ${r.failed[0]}`})` : ''}`);
      }
    }),
  );
  console.log(`check-mutants: ${Math.round((Date.now() - begun) / 1000)} s, ${wanted.length} mutants, ${missed} not noticed`);
  if (missed) exit = 1;
} catch (e) {
  console.error(`check-mutants: ${e.message}`);
  exit = 2;
}
rmSync(temp, { recursive: true, force: true });
process.exit(exit);
