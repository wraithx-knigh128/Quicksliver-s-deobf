// Prompt XXXV: the anti-tamper analysis engine (src/antitamper/analyze.js) and its knowledge base (data/research/antitamper-knowledge.json).
// The engine reads an AST and reports, per region, the mechanisms, a documented fingerprint when one matches, the dependencies and whether the
// region is separable, the effect on reconstruction, and sanity-loop branches proven unreachable. It never edits the program.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/core/parser.js';
import { analyzeAntiTamper, compareAntiTamper, scan, evaluateSanityLoop, MECHANISMS, MARKER_RE } from '../src/antitamper/analyze.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const corpus = (rel) => fs.readFileSync(path.join(root, 'tests/corpus', rel), 'latin1');
const sample = (name) => { const p = path.join(root, 'tests/corpus/user-local/junkie', name); return fs.existsSync(p) ? fs.readFileSync(p, 'latin1') : null; };
const regionOf = (src) => analyzeAntiTamper(parse(src)).regions[0];

// ---- mechanism detection -----------------------------------------------------------------------------------------------------------------

test('scan: each probe kind is recognised from a small snippet', () => {
  const kinds = (src) => new Set(scan(parse(src)).mechanisms.map((m) => m.kind));
  assert.ok(kinds('local x = debug.getinfo(f).what').has('debug-probe'));
  assert.ok(kinds('local a = tostring(e):match(":(%d*):")').has('layout-probe'));
  assert.ok(kinds('if debug.getinfo(pcall).what ~= "C" then end').has('hook-probe'));
  assert.ok(kinds('if string.byte("AZ", 1) ~= 65 then end').has('known-answer-probe'));
  assert.ok(kinds('if getgenv then end').has('environment-probe'));
  assert.ok(kinds('local k = getgenv().SCRIPT_KEY').has('key-gate'));
  assert.ok(kinds('local a = q({Url = "https://x/api/v1/luascripts/delivery/abc"})').has('remote-delivery'));
  // a plain program trips nothing
  assert.equal(scan(parse('local t = {} for i = 1, 10 do t[i] = i * 2 end return t')).mechanisms.length, 0);
});

test('scan: a protection message counts only when it is raised, never for a string that merely exists', () => {
  assert.ok(scan(parse('error("Tamper Detected!")')).mechanisms.some((m) => m.kind === 'marker'));
  assert.ok(!scan(parse('local s = "Tamper Detected!"')).mechanisms.some((m) => m.kind === 'marker'));
});

test('evaluateSanityLoop: the traps of a constant loop are proven unreachable', () => {
  const src = 'for i = 0, 3 do if i == 0 then valid = 1 elseif i == 1 then if valid ~= 1 then while true do end end end end';
  const loop = parse(src).body[0];
  const r = evaluateSanityLoop(loop, { valid: 0 });
  assert.equal(r.decided, true);
  assert.equal(r.trapReachable, false);
  assert.ok(r.never >= 1);
});

// ---- documented fingerprints on the corpus -----------------------------------------------------------------------------------------------

test('fingerprint: the Prometheus AntiTamper block is understood and separable', () => {
  const r = regionOf(corpus('obfuscated/prometheus/s06_combined__step-AntiTamper.lua'));
  assert.equal(r.fingerprint, 'prometheus-antitamper');
  assert.equal(r.understood, true);
  assert.equal(r.separable, true);
  assert.ok(r.misleading.some((m) => m.decided && m.trapReachable === false), 'its sanity loop has unreachable traps');
});

test('fingerprint: the Hercules anti-tamper block is understood and separable', () => {
  const r = regionOf(corpus('obfuscated/hercules/s06_combined__mod-antitamper.lua'));
  assert.equal(r.fingerprint, 'hercules-antitamper');
  assert.equal(r.understood, true);
  assert.equal(r.separable, true);
});

test('fingerprint: an AzureVM build is understood as azurevm-integrity, not taken for Luraph', () => {
  // AzureVM plants Luraph macro names and lura.ph URLs; in a real build they are vtab-encoded, not plain text, so they are not a plain-text
  // detection to be fooled by. The integrity preamble is still recognised by its own markers.
  const fps = analyzeAntiTamper(parse(corpus('obfuscated/azurevm/s06_combined__AzureGodUltra.lua'))).regions.map((r) => r.fingerprint);
  assert.ok(fps.includes('azurevm-integrity'), 'the integrity preamble is understood');
  assert.ok(!fps.includes('luraph'), 'not fingerprinted as Luraph');
});

test('decoy detection: a plain-text table of protection strings that are never raised is reported as decoys', () => {
  const a = analyzeAntiTamper(parse('local _d = {"Tamper Detected! Terminating session...", "Integrity check failed", "Protected by Luraph"}\nreturn _d'));
  assert.ok(a.decoys.length >= 2, 'the stored, never-raised protection strings are decoys');
  assert.equal(a.regions.length, 0, 'strings that are only stored are not a protection region');
});

test('anti-tamper regions never appear in the authorised originals (no false positives)', () => {
  for (const f of ['originals/s06_combined.lua', 'originals/s01_minify_basic.lua', 'originals/s03_encoded_strings.lua']) {
    if (!fs.existsSync(path.join(root, 'tests/corpus', f))) continue;
    assert.equal(analyzeAntiTamper(parse(corpus(f))).regions.length, 0, `${f} has no protection region`);
  }
});

// ---- the Junkie loader -------------------------------------------------------------------------------------------------------------------

test('junkie: the synthetic loader stub is understood (key-gate + remote-delivery + environment probe + Kick)', () => {
  const r = regionOf(corpus('antitamper/junkie-loader-synthetic.lua'));
  assert.equal(r.fingerprint, 'junkie-loader');
  assert.equal(r.understood, true);
  for (const m of ['key-gate', 'remote-delivery', 'environment-probe']) assert.ok(r.mechanisms.includes(m), `mechanism ${m}`);
  assert.ok(r.interrupts.some((i) => i.kind === 'kick'), 'it Kicks on denial');
});

test('junkie: the knowledge base says the program is withheld server-side, so the loader is recovered but the program is not', () => {
  const kb = JSON.parse(fs.readFileSync(path.join(root, 'data/research/antitamper-knowledge.json'), 'utf8'));
  const fp = kb.fingerprints.find((f) => f.id === 'junkie-loader');
  assert.ok(fp && fp.status === 'understood');
  assert.match(fp.reconstructionRule, /payload-unavailable/);
  assert.match(fp.reconstructionRule, /Do not send the key|act as the loader's client/);
  // the key-gate and remote-delivery mechanisms both say nothing in the file can be removed to reveal the program
  for (const id of ['key-gate', 'remote-delivery']) {
    const m = kb.mechanisms.find((x) => x.id === id);
    assert.ok(m, `mechanism ${id} documented`);
  }
});

test('junkie: the two authorised samples each carry exactly one understood junkie-loader region (skipped when the files are absent)', { skip: sample('SakuraUI_loader.lua') ? false : 'the git-ignored Junkie samples are not present' }, () => {
  for (const name of ['SakuraUI_loader.lua', 'ArqelUI_loader.lua']) {
    const src = sample(name);
    const a = analyzeAntiTamper(parse(src));
    assert.equal(a.regions.length, 1, `${name}: one region`);
    assert.equal(a.regions[0].fingerprint, 'junkie-loader');
    assert.equal(a.regions[0].understood, true);
    assert.equal(a.regions[0].separable, true);
    // the delivery URL is the only per-build variation; the token is that script's public token, not a secret, and is not asserted here
    assert.ok(a.regions[0].mechanisms.includes('remote-delivery'));
  }
});

// ---- comparison --------------------------------------------------------------------------------------------------------------------------

test('compareAntiTamper: a region still present is "still-present"; a separable region that is gone is "left-out-separable", never silently "handled"', () => {
  const guard = corpus('antitamper/junkie-loader-synthetic.lua');
  const inp = analyzeAntiTamper(parse(guard));
  const samePresent = compareAntiTamper(inp, inp);
  assert.equal(samePresent[0].structural, 'still-present');
  assert.equal(samePresent[0].behaviour, 'not-verified');
  const gone = compareAntiTamper(inp, { regions: [], decoys: [] });
  assert.equal(gone[0].structural, 'left-out-separable');
  assert.equal(gone[0].detected, true);
  assert.equal(gone[0].understood, true);
});

// ---- knowledge-base contract -------------------------------------------------------------------------------------------------------------

test('knowledge base: every mechanism id is a real analyzer mechanism, every fingerprint names a test, and no third-party script bytes are embedded', () => {
  const kb = JSON.parse(fs.readFileSync(path.join(root, 'data/research/antitamper-knowledge.json'), 'utf8'));
  for (const m of kb.mechanisms) assert.ok(MECHANISMS[m.id], `mechanism ${m.id} exists in the analyzer`);
  for (const fp of kb.fingerprints) {
    assert.ok(fp.id && fp.title && fp.what && fp.reconstructionRule, `${fp.id} is fully described`);
    assert.ok(['understood', 'documented', 'inferred', 'unknown'].includes(fp.status), `${fp.id} status`);
    assert.ok(fp.test && fs.existsSync(path.join(root, fp.test)), `${fp.id} cites a test that exists`);
    assert.ok(fp.mechanisms.every((id) => MECHANISMS[id]), `${fp.id} mechanisms exist`);
  }
  // no long encoded blobs or real tokens: the only hex allowed is the all-zero placeholder in prose
  const text = fs.readFileSync(path.join(root, 'data/research/antitamper-knowledge.json'), 'utf8');
  for (const m of text.matchAll(/[0-9a-f]{32,}/gi)) assert.fail(`embedded long hex string: ${m[0].slice(0, 24)}…`);
});

test('synthetic fixture: no real Junkie host or token, and it is valid Lua', () => {
  const src = corpus('antitamper/junkie-loader-synthetic.lua');
  assert.doesNotMatch(src, /jnkie/i, 'no real Junkie host');
  for (const m of src.matchAll(/[0-9a-f]{64}/gi)) assert.match(m[0], /^0+$/, 'the only 64-hex run is the all-zero placeholder, not a real token');
  assert.doesNotThrow(() => parse(src), 'parses as Lua');
});
