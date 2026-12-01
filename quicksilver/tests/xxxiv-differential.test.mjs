// Prompt XXXIV: the differential comparison (src/compare/differential.js).
//
// A score says how far two programs are; this module says what is different and whether it can matter. The tests pin both directions: every
// category of difference is reported when it is introduced, and none of the cosmetic changes (names, comments, layout, number radix, parentheses,
// a constant written folded or unfolded) is reported as content. A calibration block runs real authorised original/obfuscated pairs from the corpus
// and agrees with the committed per-fixture records, which were produced by a different path (behaviour runs), not by this module.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareToReference, compareBuilds, COMPARATOR_VERSION } from '../src/compare/differential.js';
import { recoverSource } from '../src/api.js';

const REF = `local function add(a, b) return a + b end
local function greet(name)
  print("hello, " .. name)
  return #name
end
local total = 0
for i = 1, 10 do total = add(total, i) end
if total > 50 then print("big", total) else print("small", total) end
local t = { 60 * 60, "x" }
print(greet("world"), t[1])
`;
const verdict = (cand, opts) => compareToReference(REF, cand, opts);
const kinds = (c) => c.content.map((d) => d.kind);

// --- the same program -------------------------------------------------------------------------------------------------------------------------

test('a program against itself: same shape, structure 1, nothing reported', () => {
  const c = verdict(REF);
  assert.equal(c.comparable, true);
  assert.equal(c.verdict, 'same-shape');
  assert.equal(c.structure.f1, 1);
  assert.deepEqual(c.content, []);
  assert.deepEqual(c.cosmetic, []);
  assert.equal(c.calls.sameOrder, true);
  assert.equal(c.comparatorVersion, COMPARATOR_VERSION);
});

test('hashes and sizes of both sides are carried, so a comparison can be reproduced', () => {
  const c = verdict(REF);
  assert.match(c.reference.sha256, /^[0-9a-f]{64}$/);
  assert.equal(c.reference.sha256, c.candidate.sha256);
  assert.equal(c.reference.bytes, REF.length);
});

// --- cosmetic changes are not content ------------------------------------------------------------------------------------------------------

test('renamed locals, comments, layout, number radix, parentheses and a folded constant are cosmetic only', () => {
  const cand = `-- a comment the original did not have
local function plus(x, y) return (x + y) end
local function hello(n)
    print("hello, " .. n)

    return #n
end
local sum = 0x0
for k = 0x1, 0xA do sum = plus(sum, k) end
if (sum > 50) then print("big", sum) else print("small", sum) end
local tt = { 3600, "x" }
print(hello("world"), tt[1])
`;
  const c = verdict(cand);
  assert.deepEqual(c.content, [], JSON.stringify(c.content));
  assert.equal(c.verdict, 'cosmetic-only');
  assert.ok(c.cosmetic.some((d) => d.kind === 'identifiers'));
  assert.ok(c.cosmetic.some((d) => d.kind === 'comments'));
  assert.equal(c.structure.f1, 1);
});

// --- each category of content difference --------------------------------------------------------------------------------------------------

test('a missing function is reported with the calls, strings and values that went with it', () => {
  const c = verdict(REF.replace(/local function greet[\s\S]*?\nend\n/, '').replace('print(greet("world"), t[1])', 'print(t[1])'));
  assert.equal(c.verdict, 'content-differences');
  assert.ok(kinds(c).includes('functions'));
  assert.equal(c.functions.missing, 1);
  assert.ok(Object.keys(c.strings.missing).includes('"hello, "'));
});

test('a changed numeric constant and a changed string are both named', () => {
  const c = verdict(REF.replace('total > 50', 'total > 51').replace('"small"', '"smol"'));
  assert.deepEqual(kinds(c).sort(), ['numbers', 'strings']);
  assert.deepEqual(Object.keys(c.numbers.missing), ['50']);
  assert.deepEqual(Object.keys(c.numbers.extra), ['51']);
  assert.deepEqual(Object.keys(c.strings.missing), ['"small"']);
});

test('the same calls in a different order are an evaluation-order difference, not a missing call', () => {
  const a = 'warn("first")\nprint("second")\n';
  const b = 'print("second")\nwarn("first")\n';
  const c = compareToReference(a, b);
  assert.deepEqual(c.content.map((d) => d.kind), ['evaluation-order']);
  assert.equal(c.calls.sameOrder, false);
  assert.ok(c.calls.orderSimilarity < 1);
  assert.deepEqual(c.calls.missing, {});
});

test('a flattened rewrite is a control-flow difference', () => {
  const flat = `local state, total = 1, 0
local i = 1
while true do
  if state == 1 then total = total + i; i = i + 1; if i > 10 then state = 2 end
  elseif state == 2 then break end
end
print(total)`;
  const c = compareToReference('local total = 0\nfor i = 1, 10 do total = total + i end\nprint(total)', flat);
  assert.ok(kinds(c).includes('control-flow'));
  assert.deepEqual(c.controlFlow.differs.includes('NumFor') && c.controlFlow.differs.includes('While'), true);
});

test('indirection the candidate carries beyond the reference: an immediately-invoked function and a bit32 identity chain', () => {
  const a = 'local x = bit32.bxor(a, b)\nprint(x)';
  const b = '(function() local x = bit32.band(bit32.bxor(bit32.bxor(a, b), 0), 4294967295)\nprint(x) end)()';
  const c = compareToReference(a, b);
  assert.ok(kinds(c).includes('wrappers'));
  assert.equal(c.wrappers.introduced.iife, 1);
  assert.ok(c.wrappers.introduced.bit32Identity >= 1);
  // the reference carries none of it
  assert.equal(c.wrappers.reference.bit32Identity, 0);
});

test('behaviour is carried unchanged and never inferred', () => {
  const beh = { verdict: 'identical', against: 'original', coverage: 0.9 };
  assert.deepEqual(verdict(REF.replace('50', '51'), { behaviour: beh }).behaviour, beh);
  assert.equal(verdict(REF).behaviour, null);
});

test('something that does not parse is not comparable, and says which side', () => {
  const bad = compareToReference(REF, 'local = = 1');
  assert.equal(bad.comparable, false);
  assert.match(bad.reason, /candidate does not parse/);
  assert.match(compareToReference('local = =', REF).reason, /reference does not parse/);
});

// --- build against build ------------------------------------------------------------------------------------------------------------------------

test('two builds of one template: same structure, only leaf values differ, and only counts are reported', () => {
  const tpl = (id, n, msg) => `do local key = "${id}" local limit = ${n} local function f(x) return x .. "${msg}" end print(f(key), limit) end`;
  const b = compareBuilds(tpl('AAAA', 10, 'x'), tpl('BBBB', 25, 'y'));
  assert.equal(b.sameStructure, true);
  assert.equal(b.identical, false);
  assert.equal(b.differing.strings, 2);
  assert.equal(b.differing.numbers, 1);
  assert.equal(b.differing.names, 0);
  assert.equal(compareBuilds(tpl('A', 1, 'x'), tpl('A', 1, 'x')).identical, true);
  // a different structure is not "the same template"
  assert.equal(compareBuilds(tpl('A', 1, 'x'), 'print(1)').sameStructure, false);
});

// --- calibration on real authorised pairs, against the committed per-fixture records ----------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url));
const corpus = path.join(here, 'corpus');
const records = (() => { try { return JSON.parse(fs.readFileSync(path.join(here, '../data/regression/records.json'), 'utf8')).records; } catch { return null; } })();
const pair = (set, file, sample) => ({ ref: fs.readFileSync(path.join(corpus, 'originals', sample), 'latin1'), input: fs.readFileSync(path.join(corpus, 'obfuscated', set, file), 'latin1') });

test('calibration: a fixture the records call structurally reconstructed is not flagged, and one they call partial is', { skip: records ? false : 'data/regression/records.json is not present' }, () => {
  const rec = (id) => records.find((r) => r.id === id);
  // structurally reconstructed in the records -> structure 1 and no content difference
  const clean = pair('prometheus', 's01_minify_basic__Minify.lua', 's01_minify_basic.lua');
  assert.equal(rec('prometheus/s01_minify_basic__Minify.lua').structural, true);
  const c1 = compareToReference(clean.ref, recoverSource(clean.input, { nexus: true, annotate: false }).output);
  assert.equal(c1.structure.f1, 1);
  assert.deepEqual(c1.content, []);
  // partial in the records (structural false) -> content differences are named and the structure score is low
  const partial = pair('prometheus', 's01_minify_basic__Weak.lua', 's01_minify_basic.lua');
  assert.equal(rec('prometheus/s01_minify_basic__Weak.lua').structural, false);
  const c2 = compareToReference(partial.ref, recoverSource(partial.input, { nexus: true, annotate: false }).output);
  assert.equal(c2.verdict, 'content-differences');
  assert.ok(c2.structure.f1 < 0.9);
});

test('calibration: a VM lift can differ in function shape and still behave the same, which is why behaviour is separate from content', { skip: records ? false : 'data/regression/records.json is not present' }, () => {
  const id = 'ironbrew2/s01_minify_basic__default.lua';
  const rec = records.find((r) => r.id === id);
  assert.equal(rec.behavioural, true, 'the record says the recovered program behaves like the original');
  const p = pair('ironbrew2', 's01_minify_basic__default.lua', 's01_minify_basic.lua');
  const c = compareToReference(p.ref, recoverSource(p.input, { nexus: true, annotate: false }).output);
  assert.ok(c.structure.f1 > 0.9, 'a structurally close reconstruction');
  assert.equal(c.behaviour, null, 'this module does not claim behaviour');
});

test('calibration: content the behaviour check cannot see — an obfuscator that rewrote text inside string literals', { skip: records ? false : 'data/regression/records.json is not present' }, () => {
  const id = 'simple_html/s01_minify_basic__default.lua';
  assert.equal(records.find((r) => r.id === id).category, 'validated');
  const p = pair('simple_html', 's01_minify_basic__default.lua', 's01_minify_basic.lua');
  const c = compareToReference(p.ref, recoverSource(p.input, { nexus: true, annotate: false }).output);
  assert.equal(c.structure.f1, 1, 'the same program shape');
  assert.deepEqual(c.content.map((d) => d.kind), ['strings'], 'three string values differ from the original, which a run against the obfuscated input does not show');
});
