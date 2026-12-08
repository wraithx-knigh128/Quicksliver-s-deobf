// What the output is made of (src/recover/provenance.js): every recovery says which parts came exactly from the file's own data, which were
// chosen by QuickSilver, which could not be recovered (with what is missing and what that does to the output), and what was removed as cosmetic.
// The status travels with the result (recover().status), into the report in front of the code, the unified run (R.status), and its Markdown.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recoveryStatus, statusHeader } from '../src/recover/provenance.js';
import { headerOf } from './helpers/report-text.mjs';
import { recover } from '../src/recover/pipeline.js';
import { recoverSource } from '../src/api.js';
import { deobfuscate, unifiedMarkdown } from '../src/pipeline/unified.js';
import { analyzeLoader } from '../src/loader/analyze.js';
import { decodePayload } from '../src/loader/payload.js';
import { detect } from '../src/detect/detect.js';
import { buildIb1Vm, SUM_PROGRAM, CLOSURE_PROGRAM } from './helpers/ib1-synth.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLISHED = fs.readFileSync(path.join(here, 'corpus', 'junkie', 'published-synthetic.lua'), 'utf8');
const enc = (s) => new TextEncoder().encode(s);
const banner = (src) => `-- this file was generated using ironbrew1\n${src}`;

test('a devirtualised VM: instructions and constants are recovered, statements reconstructed, nested functions unresolved with their effect', () => {
  const vm = buildIb1Vm(CLOSURE_PROGRAM.program, CLOSURE_PROGRAM.constants, { seed: 5 });
  const r = recoverSource(banner(vm.source), { nexus: true });
  const S = r.status;
  assert.ok(S, 'the NEXUS result carries the status too');
  assert.ok(S.exact.some((x) => /ironbrew1 VM program: its instructions/.test(x.what) && x.exact));
  assert.ok(S.reconstructed.some((x) => /statements, expression nesting and control flow/.test(x.what)));
  const kid = S.unresolved.find((x) => /nested function/.test(x.what));
  assert.ok(kid, 'the nested function is listed as unresolved');
  assert.match(kid.missing, /decrypts a nested function only when its CLOSURE instruction runs/);
  assert.match(kid.effect, /__ib1_resolve_child/);
  assert.equal(S.complete, false);
  // said once: the report's own line about the same nested function is not repeated as a second item
  assert.equal(S.unresolved.filter((x) => /nested function/i.test(x.what)).length, 1);
  // the header is four lines and names the four kinds briefly; the full wording is in the status, the page and the Markdown export
  const head = headerOf(r.output).trimEnd().split('\n');
  assert.equal(head.length, 4);
  assert.match(head[0], /^-- QuickSilver recovery report: /);
  assert.match(head[1], /^-- Exact: the ironbrew1 VM program \(instructions and constants\); its globals, strings and numbers \| Reconstructed: statements and control flow/);
  assert.match(head[2], /^-- Unresolved: 1 nested function built at run time \(__ib1_resolve_child\).* \| Cosmetic: none$/);
  assert.equal(head[3], '-- (end of report)');
});

test('a devirtualised VM with no nested function has no unresolved VM item', () => {
  const vm = buildIb1Vm(SUM_PROGRAM.program, SUM_PROGRAM.constants, { seed: 3 });
  const S = recoverSource(banner(vm.source), { nexus: true }).status;
  assert.ok(!S.unresolved.some((x) => /nested function|instruction|VM program/.test(x.what)), JSON.stringify(S.unresolved));
  assert.ok(S.exact.length >= 2);
});

test('a Junkie script: the loader stub and the creator code are recovered as shipped, the delivered program is unresolved, branding is cosmetic', () => {
  const r = recover(PUBLISHED, {});
  const S = r.status;
  assert.ok(S.exact.some((x) => /Junkie’s key-checking loader, kept exactly as supplied/.test(x.what) && x.exact));
  assert.ok(S.exact.some((x) => /the rest of the file’s code, as shipped/.test(x.what)));
  const missing = S.unresolved.find((x) => /program the Junkie loader delivers/.test(x.what));
  assert.ok(missing);
  assert.match(missing.missing, /only at run time, to a valid key/);
  assert.equal(S.cosmetic.length, 1);
  assert.ok(S.cosmetic[0].removed >= 3);
  assert.ok(!S.exact.some((x) => /delivered|protected program/.test(x.what)), 'the protected program is never called recovered');
  // the four kinds in the code header, the cosmetic cleanup apart from the reconstruction
  const head = headerOf(r.output);
  assert.match(head, /^-- Exact: Junkie's loader, exactly as supplied \(14 stages labelled\)/m);
  assert.match(head, /^-- Unresolved: the program Junkie delivers \(payload unavailable\).* \| Cosmetic: 4 branding or boilerplate items removed$/m);
});

test('plain code: nothing to recover, and nothing is claimed', () => {
  const S = recover('local a = 1\nprint(a)', {}).status;
  assert.match(S.summary, /Nothing to recover/);
  assert.deepEqual([S.exact, S.reconstructed, S.unresolved, S.cosmetic], [[], [], [], []]);
  // the header, when the confidence shows one, says so in a line instead of claiming any category
  const head = headerOf(recover('local a = 1\nprint(a)', {}).output);
  if (head) assert.match(head, /^-- Nothing to recover: the input is plain code, delivered as it was\.$/m);
});

test('names, layout and simplified flow are reconstructed, never "recovered"; decoded strings are recovered', () => {
  const S = recoveryStatus({
    steps: [
      { id: 'evaluate', status: 'applied', changed: 12 },
      { id: 'simplify', status: 'applied', changed: 4 },
      { id: 'rename', status: 'applied', changed: 9 },
      { id: 'prometheus.antitamper', status: 'applied', changed: 1 },
      { id: 'idioms.loops', status: 'skipped', changed: 0 },
    ],
  });
  assert.ok(S.exact.some((x) => /12 string or number values computed back/.test(x.what)));
  assert.ok(S.reconstructed.some((x) => /9 local names chosen from how each variable is used/.test(x.what)));
  assert.ok(!S.exact.some((x) => /name/.test(x.what)));
  assert.ok(S.protectionRemoved.some((x) => /1 obfuscator-inserted check removed/.test(x.what)), 'removing a protection is listed, not hidden');
  assert.ok(!S.reconstructed.some((x) => /statement forms/.test(x.what)), 'a skipped step claims nothing');
});

test('Luraph v15: the lifted part is recovered; runtime-keyed stops, unlifted closures and unreached instructions are unresolved', () => {
  const S = recoveryStatus({ steps: [{ id: 'luraph.vm', status: 'applied', changed: 900, detail: { reached: 900, codeLength: 1000, constants: 40, stops: 3, closuresUnrecovered: 2 } }] });
  assert.ok(S.exact.some((x) => /Luraph v15 VM program: 900 of 1000 instructions reached/.test(x.what)));
  const keyed = S.unresolved.find((x) => /3 places where the next instruction or a decryption key is computed from program data/.test(x.what));
  assert.ok(keyed && /runtime-keyed/.test(keyed.missing) && /LURAPH_UNRECOVERED/.test(keyed.effect));
  // the header names runtime-dependent jump targets and keys as unresolved, with the marker the output carries
  const [, line2] = statusHeader(S);
  assert.match(line2, /^-- Unresolved: 3 runtime-keyed jump targets or keys \(LURAPH_UNRECOVERED\); 2 nested functions \(LURAPH_UNRECOVERED\); \+1 more \|/);
  assert.ok(S.unresolved.some((x) => /2 nested functions/.test(x.what)));
  assert.ok(S.unresolved.some((x) => /100 of 1000 instructions/.test(x.what)));
  assert.equal(S.complete, false);
});

test('a VM that was recognised but not lifted is unresolved', () => {
  const S = recoveryStatus({ steps: [], vm: { kind: 'luraph', lifted: false } });
  assert.ok(S.unresolved.some((x) => /the luraph VM program/.test(x.what) && /interpreter is still in the output/.test(x.effect)));
  assert.equal(S.exact.length, 0);
});

test('unified run: the delivered program carries the status, and the Markdown export lists it', async () => {
  const token = '0'.repeat(64);
  const url = `https://api.jnkie.com/api/v1/luascripts/public/${token}/download`;
  const text = `loadstring(game:HttpGet("${url}"))()\n`;
  const d = {
    analyze: (s, o) => analyzeLoader(s, o),
    decode: (b, m) => decodePayload(b, m),
    detect: (t) => detect(t),
    recover: (t) => recoverSource(t, { nexus: true }),
    fetchLink: async (u) => (u === url ? { ok: true, status: 200, bytes: enc(PUBLISHED), name: 'script.lua' } : { ok: false, status: 0, error: 'refused by the test stub' }),
  };
  const R = await deobfuscate({ text, name: 'loader.lua', bytes: enc(text) }, d);
  assert.ok(R.status && R.status.unresolved.some((x) => /program the Junkie loader delivers/.test(x.what)));
  const md = unifiedMarkdown(R, { name: 'loader.lua' });
  assert.match(md, /## What the output is made of/);
  assert.match(md, /\*\*Exact\*\* \(taken from the file’s own data\)/);
  assert.match(md, /\*\*Unresolved\*\* \(what is missing, and what that does to the output\)/);
  assert.match(md, /\*\*Cosmetic\*\* \(no program logic changed\)/);
  // the analysis the code header leaves out is in the Markdown
  assert.match(md, /## Analysis details/);
  assert.match(md, /### Steps that changed the code/);
  assert.ok(R.details.length > 0);
  // the retained Junkie items are listed with why they stay
  assert.match(md, /- kept \*\*/);
});
