// Differential benchmark (Prompt XXXIV): QuickSilver's output against the authorised original, for the corpus pairs that have one, with the
// differences named (src/compare/differential.js) rather than scored.
//
//   node tools/compare/bench.mjs [--per-set 10] [--sets prometheus,hercules] [--out data/benchmarks/differential.json]
//                                [--engine-root <checkout>] [--check]
//
// One compact row per fixture: input hash prefix, verdict (same-shape | cosmetic-only | content-differences | not-comparable), structure F1, functions
// matched/total, the categories of content and cosmetic difference, and the time. Deterministic: fixtures are taken in sorted order, `--per-set` per set.
//
// --engine-root measures the ENGINE of another checkout (a git worktree of an earlier commit, with node_modules linked in) while using THIS tree's comparator,
// so two commits are compared by the same instrument: run once per commit with different --out files, then `--check` or compare the files.
// --check re-measures and exits 1 when any row differs from the committed file (the differences are printed): a regression gate for the engine and the comparator.
//
// The corpus is committed (tests/corpus); nothing third-party is read, kept or written.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { fixtures } from '../regress/records.mjs';
import { compareToReference, COMPARATOR_VERSION } from '../../src/compare/differential.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const arg = (k, d = null) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const check = process.argv.includes('--check');
const perSet = Number(arg('--per-set', 10));
const onlySets = arg('--sets') ? arg('--sets').split(',') : null;
const outPath = path.resolve(arg('--out', path.join(root, 'data/benchmarks/differential.json')));
const engineRoot = path.resolve(arg('--engine-root', root));

const { recoverSource, ENGINE_VERSION } = await import(pathToFileURL(path.join(engineRoot, 'src/api.js')).href);

export function selectPairs() {
  const bySet = new Map();
  for (const f of fixtures()) {
    if (!f.sample || f.diverged || !fs.existsSync(f.sample)) continue;     // a pair needs an authorised original that the obfuscated script is supposed to equal
    if (onlySets && !onlySets.includes(f.set)) continue;
    if (!bySet.has(f.set)) bySet.set(f.set, []);
    bySet.get(f.set).push(f);
  }
  const out = [];
  for (const [set, list] of [...bySet].sort(([a], [b]) => (a < b ? -1 : 1))) out.push(...list.sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, perSet));
  return out;
}

function row(fx) {
  const input = fs.readFileSync(fx.file, 'latin1');
  const reference = fs.readFileSync(fx.sample, 'latin1');
  const t0 = performance.now();
  let output = null;
  let threw = null;
  try { output = recoverSource(input, { nexus: true, annotate: false }).output; } catch (e) { threw = String(e && e.message || e).slice(0, 120); }
  const ms = Math.round(performance.now() - t0);
  const base = { id: fx.id, sha: crypto.createHash('sha256').update(Buffer.from(input, 'latin1')).digest('hex').slice(0, 16) };
  if (output == null) return { ...base, verdict: 'not-comparable', reason: threw ? `recovery threw: ${threw}` : 'no output', ms };
  const c = compareToReference(reference, output);
  if (!c.comparable) return { ...base, verdict: 'not-comparable', reason: c.reason, ms };
  return {
    ...base, verdict: c.verdict, f1: c.structure.f1,
    fn: [c.functions.matched, c.functions.reference],
    content: c.content.map((d) => d.kind), cosmetic: c.cosmetic.map((d) => d.kind), ms,
  };
}

function measure() {
  const rows = selectPairs().map(row);
  const count = (key, fn) => rows.reduce((m, r) => { const k = fn(r); m[k] = (m[k] || 0) + 1; return m; }, {});
  const kinds = {};
  for (const r of rows) for (const k of r.content || []) kinds[k] = (kinds[k] || 0) + 1;
  return {
    schema: 1, comparatorVersion: COMPARATOR_VERSION, engineVersion: ENGINE_VERSION || null, perSet,
    summary: { fixtures: rows.length, verdicts: count('v', (r) => r.verdict), contentKinds: kinds, meanF1: Number((rows.filter((r) => typeof r.f1 === 'number').reduce((s, r) => s + r.f1, 0) / Math.max(1, rows.filter((r) => typeof r.f1 === 'number').length)).toFixed(4)) },
    rows,
  };
}

const strip = (r) => { const { ms, ...rest } = r; return rest; };   // time is not part of the comparison
const t0 = Date.now();
const result = measure();
if (!check) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(result, null, 1)}\n`);
  console.log(`${result.rows.length} fixture(s) compared in ${Math.round((Date.now() - t0) / 1000)} s -> ${path.relative(process.cwd(), outPath)}`);
  console.log(JSON.stringify(result.summary));
} else {
  const committed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  const old = new Map(committed.rows.map((r) => [r.id, strip(r)]));
  const differ = [];
  for (const r of result.rows) { const o = old.get(r.id); if (!o) { differ.push(`${r.id}: not in the committed file`); continue; } if (JSON.stringify(strip(r)) !== JSON.stringify(o)) differ.push(`${r.id}: ${JSON.stringify(o)} -> ${JSON.stringify(strip(r))}`); }
  console.log(`${result.rows.length} fixture(s) re-measured in ${Math.round((Date.now() - t0) / 1000)} s; ${differ.length} differ from ${path.relative(process.cwd(), outPath)}`);
  for (const d of differ) console.log(`  ${d}`);
  process.exit(differ.length ? 1 : 0);
}
