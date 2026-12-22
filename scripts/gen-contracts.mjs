// Writes contracts/<name>.schema.json (JSON Schema draft 2020-12) from the TypeBox schemas in
// packages/core. The output depends only on the schemas: keywords sorted by code units, LF,
// trailing newline.
//   node scripts/gen-contracts.mjs            write
//   node scripts/gen-contracts.mjs --check    fail if the files on disk differ in any byte
//   ... --dir <path>                          use another directory (tests)
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CONTRACTS } from '../packages/core/src/index.ts';

const SUFFIX = '.schema.json';

/** How to copy each keyword. Anything else (a TypeBox-only keyword, say) stops the generator. */
const KEYWORDS = {
  type: 'value',
  const: 'value',
  pattern: 'value',
  description: 'value',
  minimum: 'value',
  maximum: 'value',
  minLength: 'value',
  maxLength: 'value',
  minItems: 'value',
  maxItems: 'value',
  uniqueItems: 'value',
  required: 'value',
  properties: 'schemaMap',
  patternProperties: 'schemaMap',
  items: 'schema',
  additionalProperties: 'schemaOrBoolean',
  anyOf: 'schemaList',
};

const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortedKeys = (o) => Object.keys(o).sort(byCodeUnit);

/** Plain copy. TypeBox keeps its own data under symbols, which Object.keys does not list. */
function plain(schema, at) {
  const out = {};
  for (const k of sortedKeys(schema)) {
    if (k === '$id') continue; // set once at the root
    const v = schema[k];
    const here = `${at}/${k}`;
    if (!Object.hasOwn(KEYWORDS, k)) throw new Error(`unexpected keyword at ${here}`);
    const how = KEYWORDS[k];
    if (how === 'schemaMap') {
      out[k] = Object.fromEntries(sortedKeys(v).map((p) => [p, plain(v[p], `${here}/${p}`)]));
    } else if (how === 'schemaList') {
      out[k] = v.map((s, i) => plain(s, `${here}/${i}`));
    } else if (how === 'schema' || (how === 'schemaOrBoolean' && typeof v !== 'boolean')) {
      out[k] = plain(v, here);
    } else {
      out[k] = k === 'required' ? [...v].sort(byCodeUnit) : v;
    }
  }
  return out;
}

function render(name) {
  const doc = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: `urn:ai-nation:contract:1:${name}`,
    title: name,
    ...plain(CONTRACTS[name], name),
  };
  return JSON.stringify(doc, null, 2) + '\n';
}

const { values: args } = parseArgs({ options: { check: { type: 'boolean' }, dir: { type: 'string' } } });
const dir = args.dir ?? fileURLToPath(new URL('../contracts', import.meta.url));
const files = new Map(sortedKeys(CONTRACTS).map((name) => [name + SUFFIX, Buffer.from(render(name), 'utf8')]));

const problems = [];
const present = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(SUFFIX)) : [];
for (const f of present.sort(byCodeUnit)) {
  if (!files.has(f)) problems.push(`${f}: no such contract in packages/core, delete the file`);
}
if (args.check) {
  for (const [f, bytes] of files) {
    if (!present.includes(f)) problems.push(`${f}: missing`);
    else if (!readFileSync(join(dir, f)).equals(bytes)) problems.push(`${f}: out of date`);
  }
} else {
  mkdirSync(dir, { recursive: true });
  for (const [f, bytes] of files) writeFileSync(join(dir, f), bytes);
}

for (const p of problems) console.error(p);
if (args.check && problems.length > 0) console.error('run: npm run gen:contracts');
console.log(`gen-contracts: ${files.size} contracts ${args.check ? 'checked' : 'written'}, ${problems.length} problems`);
process.exit(problems.length > 0 ? 1 : 0);
