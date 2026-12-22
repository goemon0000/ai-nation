// Fails if a file of the engine imports against the layers of docs/spec/engine.md §2, a flow
// writes an event itself, or a state module writes an event of another one. Cheap text scan.
//   1 kernel -> 2 views -> 3 state/* -> 4 flows/* -> 5 index.ts
// Files of state/ do not know each other; nor do those of flows/, except flows/shared/.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';

const PACKAGES = new Set(['@ai-nation/core', '@ai-nation/ledger', '@ai-nation/rules', '@sinclair/typebox', '@sinclair/typebox/compiler']);
const LAYERS = ['kernel', 'views', 'state', 'flows'];
const EVENT = /'([a-z_]+\.[a-z_]+@[0-9]+)'/g;

/** Path relative to src -> layer 1 to 5. */
function layerOf(path) {
  const i = LAYERS.indexOf(path.split('/')[0]);
  if (i >= 0) return i + 1;
  return path === 'index.ts' ? 5 : 0;
}

/** Module of state/ or flows/: the first name below, without .ts. */
const unitOf = (path) => path.split('/')[1]?.replace(/\.ts$/, '');

function problemsOf(path, text, exists = () => true) {
  const out = [];
  const at = (index) => text.slice(0, index).split('\n').length;
  const layer = layerOf(path);
  if (layer === 0) return [`1: ${path} belongs to no layer`];

  for (const m of text.matchAll(/\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
    const spec = m[1];
    const say = (why) => out.push(`${at(m.index)}: imports ${spec}: ${why}`);
    if (!spec.startsWith('.')) {
      if (!PACKAGES.has(spec)) say('not a package the engine may use');
      continue;
    }
    const target = posix.normalize(posix.join(posix.dirname(path), spec));
    const other = layerOf(target);
    if (other === 0 || !exists(target)) say('no such file in a layer');
    else if (other > layer) say(`layer ${other} from layer ${layer}`);
    else if (other === layer && layer >= 3 && layer < 5 && unitOf(target) !== unitOf(path) && !(layer === 4 && unitOf(target) === 'shared')) {
      say(`files of ${LAYERS[layer - 1]}/ do not use each other`);
    }
  }

  if (layer === 4) {
    for (const m of text.matchAll(/\bemit\b/g)) out.push(`${at(m.index)}: a flow must change things through a state module, not emit`);
  }
  if (layer === 3) {
    const own = new Set();
    for (const block of text.matchAll(/^ {2}appliers: \{\n([\s\S]*?)^ {2}\},/gm)) {
      for (const m of block[1].matchAll(/^ {4}'([a-z_]+\.[a-z_]+@[0-9]+)':/gm)) own.add(m[1]);
    }
    for (const m of text.matchAll(EVENT)) if (!own.has(m[1])) out.push(`${at(m.index)}: ${m[1]} is not an event of this module`);
  }
  return out;
}

function* walk(dir) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (p.endsWith('.ts')) yield p;
  }
}

/** Does the check see anything at all? Each sample must give a problem, the last two none. */
const SAMPLES = [
  ['kernel/a.ts', "import { x } from '../state/people.ts';", 1],
  ['kernel/a.ts', "import { readFileSync } from 'node:fs';", 1],
  ['kernel/a.ts', "import { x } from '@ai-nation/store';", 1],
  ['state/a.ts', "import {\n  x,\n} from './b.ts';", 1],
  ['state/a.ts', "import { x } from '../flows/b.ts';", 1],
  ['flows/a.ts', "export { x } from './b.ts';", 1],
  ['flows/shared/a.ts', "import { x } from '../b.ts';", 1],
  ['flows/a.ts', "  ctx.emit({});", 1],
  ['state/a.ts', "  appliers: {\n    'a.done@1': () => {},\n  },\n  ctx.emit({ type: 'b.done@1' })", 1],
  ['other/a.ts', '', 1],
  ['state/a.ts', "import { x } from '../kernel/b.ts';\n  appliers: {\n    'a.done@1': () => {},\n  },\n  ctx.emit({ type: 'a.done@1' })", 0],
  ['flows/a.ts', "import { x } from './shared/b.ts';\nimport { y } from '../state/c.ts';\nimport { Type } from '@sinclair/typebox';", 0],
];
for (const [path, text, expected] of SAMPLES) {
  const found = problemsOf(path, text);
  if (found.length !== expected) {
    console.error(`check-layers: does not see ${JSON.stringify(text)} in ${path}: ${found.join('; ')}`);
    process.exit(2);
  }
}

const ROOT = 'packages/engine/src';
let bad = 0;
let files = 0;
for (const f of existsSync(ROOT) ? walk(ROOT) : []) {
  files++;
  const path = relative(ROOT, f).split(sep).join('/');
  for (const p of problemsOf(path, readFileSync(f, 'utf8').replaceAll('\r\n', '\n'), (t) => existsSync(join(ROOT, t)))) {
    console.error(`${ROOT}/${path}:${p}`);
    bad++;
  }
}
if (files === 0) {
  console.error('check-layers: scanned 0 files — root wrong?');
  process.exit(2);
}
console.log(`check-layers: ${files} files, ${bad} violations`);
process.exit(bad ? 1 : 0);
