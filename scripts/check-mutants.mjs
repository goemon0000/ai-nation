// Breaks the engine on purpose, one place at a time, and expects the engine tests to notice.
// Not part of `npm run check` (it runs the engine tests once per mutant): use it after changing the
// kernel or the harness. Works on copies in a temporary directory; the sources are never touched.
//   node scripts/check-mutants.mjs [-j N] [part of a name]
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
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
];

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
function runTests(dir, limit) {
  return new Promise((done) => {
    const p = spawn(
      process.execPath,
      ['node_modules/vitest/vitest.mjs', 'run', '--testTimeout=60000', '--maxWorkers=3', '--reporter=json', '--outputFile=out.json', 'packages/engine'],
      { cwd: dir, stdio: 'ignore', timeout: limit, killSignal: 'SIGKILL' },
    );
    p.on('close', (code, signal) => {
      let failed = [];
      let ran = 0;
      try {
        const out = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
        ran = out.numTotalTests;
        failed = out.testResults.flatMap((f) => f.assertionResults.filter((t) => t.status === 'failed').map((t) => t.title));
      } catch {
        // no report: shown as 0 tests
      }
      done({ code, ran, failed, hung: signal !== null });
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
        const r = await runTests(dirs[i], limit);
        // A mutant that does not even load says nothing about the tests.
        const verdict = r.hung ? 'noticed' : r.code === 0 ? 'MISSED ' : r.ran < base.ran ? 'BROKEN ' : 'noticed';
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
