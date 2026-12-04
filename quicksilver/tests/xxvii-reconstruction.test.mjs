// Prompt XXVII Part I/III: reconstruction intelligence — masked strings read back by evidence, names recovered from the program's own
// expressions (never invented), and placeholder names counted in the evidence of every result.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rankReadings, textCost, KNOWN_NAMES } from '../src/recover/keysearch.js';
import { liftZarthaVm, repairZarthaSource } from '../src/recover/zartha-vm.js';
import { renamePass, looksObfuscated, SIGNAL_PARAMS } from '../src/passes/rename.js';
import { namingEvidence } from '../src/validate/evidence.js';
import { parse } from '../src/core/parser.js';
import { print } from '../src/core/printer.js';
import { recoverSource } from '../src/api.js';
import * as oracle from './helpers/lua-oracle.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const zdir = path.join(here, 'corpus', 'obfuscated', 'zartha');
const read = (p) => fs.readFileSync(p, 'utf8');
const xor = (s, k) => [...s].map((c) => String.fromCharCode(c.charCodeAt(0) ^ k)).join('');
test.after(() => oracle.stopOracle?.());

// ---- key search ------------------------------------------------------------------------------------------------------------------------

test('key search: a name the runtime defines decides a masked global or method on its own', () => {
  for (const [plain, k, role] of [['game', 3, 'global'], ['pcall', 16, 'global'], ['setmetatable', 27, 'global'], ['GetService', 9, 'method'], ['WaitForChild', 21, 'method'], ['Players', 10, 'field']]) {
    const r = rankReadings(xor(plain, k), { role });
    assert.equal(r.decided, true, `${plain}: ${r.why}`);
    assert.equal(r.text, plain);
    assert.equal(r.key, k);
    assert.match(r.why, /name the runtime defines/);
  }
});

test('key search: ordinary text is decided by being far more word-like than every other reading; patterns and formats by their shape', () => {
  for (const [plain, k] of [['Tamper detected', 19], ['configured', 23], ['heartbeat done', 24], ['QuickSilver', 18], ['hello', 7]]) {
    const r = rankReadings(xor(plain, k), { role: 'value' });
    assert.equal(r.text, plain, `${plain}: ${r.why} ${r.ranked.slice(0, 3).map((x) => x.text)}`);
  }
  assert.equal(rankReadings(xor('%d+', 13), { role: 'pattern' }).text, '%d+');
  assert.equal(rankReadings(xor('%5.2f|%-6s|%03d', 14), { role: 'value' }).text, '%5.2f|%-6s|%03d');
  assert.equal(rankReadings(xor('#', 5), { role: 'select' }).text, '#', "select() takes only '#' or a number");
  assert.ok(textCost('the quick brown fox') < textCost('qhb rvdcm atpbf zps'));
});

test('key search: what the evidence cannot settle is left undecided, never guessed', () => {
  assert.equal(rankReadings(xor('ab', 5)).decided, false, 'two letters fit many keys');
  assert.equal(rankReadings(xor('.', 9)).decided, false);
  const twoNames = rankReadings('Y', { role: 'global' });
  assert.equal(twoNames.decided, false, 'several readings are runtime names');
  // a plain string (key 0) competes on the same evidence: an unmasked name stays as it is
  assert.equal(rankReadings('WaitForChild', { role: 'method' }).key, 0);
  assert.ok(KNOWN_NAMES.has('HttpGet') && !KNOWN_NAMES.has('foxtrot'));
});

test('zartha constant protection: every string decided by key search is a string of the original program (or one the generator adds)', () => {
  const generator = new Set(['Tamper detected', '_OBFUSCATED', '%d+', '_CRASH']);
  let decided = 0; let undecided = 0;
  for (const f of fs.readdirSync(zdir).filter((x) => /__(constants|all)\.lua$/.test(x))) {
    const orig = read(path.join(here, 'corpus', 'originals', `${f.split('__')[0]}.lua`));
    let src = read(path.join(zdir, f));
    try { parse(src); } catch { src = repairZarthaSource(src).source; }
    globalThis.__zdump = [];
    const r = liftZarthaVm(parse(src));
    const dump = globalThis.__zdump; delete globalThis.__zdump;
    const half = dump.length / 2;
    const first = dump.slice(0, half); const fin = dump.slice(half);
    fin.forEach((d, i) => d.constants.forEach((c, j) => {
      if (typeof c !== 'string' || c === first[i].constants[j]) return;
      assert.ok(orig.includes(c) || KNOWN_NAMES.has(c) || generator.has(c), `${f}: decided ${JSON.stringify(c)} is in neither the original nor the runtime`);
    }));
    decided += r.stats.keysearch.decided;
    undecided += r.stats.keysearch.ambiguous.length;
  }
  assert.ok(decided >= 380, `decided ${decided}`);
  assert.ok(undecided <= 90, `undecided ${undecided}`);
});

test('zartha constant protection: the Roblox program is recovered whole and runs like the original (reference Lua)', { skip: !oracle.available && 'QS_LUA_PYTHON not set' }, async () => {
  for (const f of ['s07_roblox_style__constants.lua', 's07_roblox_style__all.lua']) {
    const r = recoverSource(read(path.join(zdir, f)), {});
    assert.match(r.output, /game:GetService\("Players"\)/);
    assert.match(r.output, /:WaitForChild\("Humanoid"\)/);
    const want = await oracle.runLua(read(path.join(here, 'corpus', 'originals', 's07_roblox_style.lua')), 'lua51');
    const got = await oracle.runLua(r.output, 'lua51');
    assert.ok(want.ok && got.ok, got.error);
    assert.equal(got.stdout, want.stdout, f);
  }
  assert.equal(recoverSource(read(path.join(zdir, 's07_roblox_style__constants.lua')), {}).outcome.outcome, 'syntax-valid-unverified');
});

// ---- names from evidence ---------------------------------------------------------------------------------------------------------------

const renamed = (code) => { const ast = parse(code); renamePass(ast, { mode: 'all' }); return print(ast); };

test('names: the decompiler\'s register temporaries are machine names and get the name their value states', () => {
  for (const n of ['_r3', '_r1_4', '_r3_c1_1', '_r12_c1_1', 'a1', 'up0', 'L_12']) assert.equal(looksObfuscated(n), true, n);
  const out = renamed('local _r3_c1_1 = game:GetService("Players")\nlocal _r4_c1_1 = _r3_c1_1.LocalPlayer\nprint(_r4_c1_1.Name)');
  assert.match(out, /local Players = game:GetService\("Players"\)/);
  assert.match(out, /local localPlayer = Players\.LocalPlayer/);
});

test('names: a local declared empty is named after its first assignment; a call result after what the function returns', () => {
  const out = renamed(`local value1
value1 = workspace.ChildAdded:Connect(function(p) print(p) end)
local function fn(param)
  local humanoid = param:WaitForChild("Humanoid")
  return humanoid
end
local value = fn(game.Players.LocalPlayer.Character)
print(value.Health)`);
  assert.match(out, /local connection\n/);
  assert.match(out, /connection = workspace\.ChildAdded:Connect\(function\(child\)/, 'the documented parameter of ChildAdded');
  assert.match(out, /local function fn\(character\)/, 'every call passes something named Character');
  assert.match(out, /local humanoid = fn\(/, 'fn returns its local humanoid');
});

test('names: nothing is invented — without evidence a placeholder stays a placeholder, and call sites that disagree name nothing', () => {
  const out = renamed('local function f(a1) return a1 + 1 end\nprint(f(1), f(x.Count))');
  assert.doesNotMatch(out, /function \w+\(count\)/, 'one call site with a name and one without: no name');
  const sig = renamed('game.Players.PlayerAdded:Connect(function(a1) print(a1.Name) end)');
  assert.match(sig, /function\(player\)/);
  assert.deepEqual(SIGNAL_PARAMS.Heartbeat, ['deltaTime']);
});

test('evidence: every result counts its placeholder names, and the outcome says so without changing the class', () => {
  const n = namingEvidence(parse('local _r1 = 1 local a1 = 2 local Players = game:GetService("Players") local value = 3 print(_r1, a1, Players, value)'));
  assert.deepEqual(n, { locals: 4, placeholders: 3, params: 0, placeholderParams: 0 });
  // the note is stated exactly when half or more of the locals are placeholders; which fixture crosses that line moves as naming improves
  // (OMEGA-NEXUS: s05's `memoize(fn)` / `map(list, fn)` parameters are now `callback`, from being called, and it fell to 17 of 35)
  let noted = 0;
  for (const f of ['s05_nested_functions__default.lua', 's04_control_flow__default.lua', 's01_minify_basic__default.lua']) {
    const r = recoverSource(read(path.join(zdir, f)), {});
    const n = r.outcome.evidence.recovery.naming;
    assert.ok(n.locals > 0);
    const says = r.outcome.met.some((m) => /local names are placeholders/.test(m));
    assert.equal(says, n.locals >= 4 && n.placeholders * 2 >= n.locals, `${f}: ${n.placeholders} of ${n.locals} placeholders, note ${says}`);
    if (says) noted++;
    assert.equal(r.outcome.outcome, 'syntax-valid-unverified', 'names do not change what the program does, so they do not change the class');
  }
  assert.equal(noted, 0, 'none of these crosses the line any more');
  // a minified module whose parameters nothing in the program describes: mostly placeholders, and the outcome says so
  const m = recoverSource('local _0x1a={} local _0x2b=function(_0x3c,_0x4d,_0x5e) return _0x3c.._0x4d.._0x5e end local _0x6f=function(_0x7a,_0x8b) return _0x7a*_0x8b end _0x1a.a=_0x2b _0x1a.b=_0x6f return _0x1a', {});
  assert.deepEqual(m.outcome.evidence.recovery.naming, { locals: 8, placeholders: 5, params: 5, placeholderParams: 5 });
  assert.ok(m.outcome.met.some((x) => /5 of 8 local names are placeholders/.test(x)), 'a reconstruction that is mostly placeholders says so');
  assert.equal(m.outcome.outcome, 'syntax-valid-unverified');
});

// ---- the site's pipeline (NEXUS) classes a lifted program as the plain pipeline does ---------------------------------------------------

test('site mode: a program a VM lifter rebuilt is not called "not deobfuscated" because its global names were encrypted in the input', () => {
  // Prompt XXVII defect: NEXUS (always on in the page) marked lifted programs whose globals are named only in the VM's data as "inconsistent",
  // which lowered them to minimal: 49 Zartha, 30 AzureVM, 7 LuaXen and 4 FusGato builds were shown as not deobfuscated
  const dirs = { zartha: 54, azurevm: 30, fusgato: 4, luaxen: 7 };
  let checked = 0;
  for (const [t, max] of Object.entries(dirs)) {
    const d = path.join(here, 'corpus', 'obfuscated', t);
    for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.lua')).slice(0, max)) {
      const src = read(path.join(d, f));
      const plain = recoverSource(src, {});
      const site = recoverSource(src, { nexus: true });
      assert.equal(site.outcome.outcome, plain.outcome.outcome, `${t}/${f}: site ${site.outcome.outcome} (${(site.confidence && site.confidence.loweredBy || []).join('; ')}), plain ${plain.outcome.outcome}`);
      checked++;
    }
  }
  assert.ok(checked >= 90, `checked ${checked}`);
});

test('site mode: an input that parses only after a documented repair goes to the plain pipeline, not to "invalid input"', () => {
  const r = recoverSource(read(path.join(zdir, 's06_combined__default.lua')), { nexus: true });
  assert.notEqual(r.outcome.outcome, 'invalid-input');
  assert.ok(r.outcome.met.some((m) => /after a documented repair/.test(m)));
  assert.equal(recoverSource('local x = = 1', { nexus: true }).outcome.outcome, 'invalid-input', 'a broken input is still invalid');
});

test('detection: Luraph\'s build-flag macros are not evidence that a file was obfuscated by Luraph (false positive found in Prompt XXVII)', async () => {
  const { detect } = await import('../src/detect/detect.js');
  const top = (src) => (detect(src).families || []).find((f) => f.confidence >= 0.5);
  // a decompiler's plain output that defines fallback stubs for the macros (the user's Test 8 comparison file has exactly this)
  assert.equal(top('loadstring([[\n    function LPH_NO_VIRTUALIZE(f) return f end;\n]])()\nlocal x = LPH_NO_VIRTUALIZE(function() return 1 end)\nprint(x())'), undefined);
  assert.equal(top('if not LPH_OBFUSCATED then LPH_JIT_MAX = function(...) return ... end end\nprint(1)'), undefined);
  // source written for Luraph, using the macros without stubs: a hint below the threshold, not a detection
  assert.equal(top('local f = LPH_NO_VIRTUALIZE(function() print("x") end)\nf()'), undefined);
  // the banner still decides
  assert.equal(top('-- This file was protected using Luraph Obfuscator v14.4.1 [https://lura.ph/]\nprint(1)').id, 'luraph');
});
