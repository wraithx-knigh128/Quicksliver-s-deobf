// OMEGA-NEXUS: the site's "param" output.
//
// Origin, traced engine -> API -> frontend: the only writer of the names `param`, `param1`, … is the engine's rename pass
// (src/passes/rename.js, the parameter fallback in pick()), renumbered by functionForms (src/passes/idioms.js) when a first parameter becomes
// `self`. The API (src/api.js recoverSource, the worker) and the page (src/app/deob-page.js renders R.final.output verbatim) pass the text
// through. The defect: when more than half of a script's names were machine made, the pass treated *every* local as renamable — including
// readable parameters the author wrote and the obfuscator or decompiler kept — and, with no other evidence, wrote `param`, `param1`, … over
// them. Now an authored name is kept; a machine-made parameter is named from where the program passes it (the documented parameter of the
// API it reaches) when that is known, and keeps the placeholder only when nothing in the program says what it is.

import test from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parse } from '../src/core/parser.js';
import { print } from '../src/core/printer.js';
import { analyze } from '../src/core/scope.js';
import { renamePass, authoredName, nameFromSinks, handlerName } from '../src/passes/rename.js';
import { recoverSource } from '../src/api.js';
import { deobfuscate } from '../src/pipeline/unified.js';
import { analyzeLoader } from '../src/loader/analyze.js';
import { decodePayload } from '../src/loader/payload.js';
import { detect } from '../src/detect/detect.js';

const rename = (src, opts = {}) => { const ast = parse(src); renamePass(ast, opts); return print(ast); };
const paramNames = (out) => analyze(parse(out)).vars.filter((v) => v.kind === 'param').map((v) => v.name);

// machine-made locals outnumber the author's: the case that used to switch the pass to "rename everything"
const MOSTLY_MACHINE = `local IlIlIlIl = {}
local lIlIIlIl = {}
local IIlIlIlI = 5
local llIIlIlI = "x"
local lIIIlllI = 7
local IIIIllll = 9
local IlllIIlI = 10
local function lIIlIllI(player, reason, onDone)
  print(player, reason)
  onDone()
end
local function IllIlIII(targetPart, damageAmount)
  return targetPart, damageAmount
end
return lIIlIllI, lIlIIlIl, IIlIlIlI, llIIlIlI, lIIIlllI, IIIIllll, IllIlIII, IlIlIlIl, IlllIIlI`;

test('param: authored parameters survive when most other names are machine made (the defect)', () => {
  const out = rename(MOSTLY_MACHINE);
  assert.deepEqual(paramNames(out), ['player', 'reason', 'onDone', 'targetPart', 'damageAmount']);
  assert.doesNotMatch(out, /\bparam\d*\b/, 'no authored parameter is traded for a placeholder');
  assert.doesNotMatch(out, /\bIlIlIlIl\b|\blIIlIllI\b/, 'the machine-made names are still renamed');
});

test('param: the same through the site pipeline (NEXUS) and the unified Deobfuscate orchestrator', async () => {
  for (const nexus of [false, true]) {
    const r = recoverSource(MOSTLY_MACHINE, { nexus });
    for (const p of ['player', 'reason', 'onDone', 'targetPart', 'damageAmount']) assert.match(r.output, new RegExp(`\\b${p}\\b`), `nexus=${nexus}: ${p} kept`);
    assert.doesNotMatch(r.output, /\bparam\d*\b/);
  }
  const deps = { analyze: analyzeLoader, decode: decodePayload, detect, recover: (t) => recoverSource(t, { nexus: true }), fetchLink: async () => ({ ok: false, error: 'offline' }) };
  const R = await deobfuscate({ text: MOSTLY_MACHINE, name: 'mostly-machine.lua' }, deps, {});
  assert.ok(R.final && R.final.output, 'delivered');
  assert.match(R.final.output, /function \w+\(player, reason, onDone\)/);
  assert.doesNotMatch(R.final.output, /\bparam\d*\b/, 'the page shows R.final.output verbatim: nothing downstream adds placeholders');
});

test('param: a machine-made parameter is named from the documented API it is passed to', () => {
  const out = rename(`local IlIlIlIl, lIlIIlIl, IIlIlIlI, llIIlIlI, lIIIlllI = 1, 2, 3, 4, 5
local function IlllIIlI(lIllIIlI)
  warn(lIllIIlI)
  game:GetService("Players").LocalPlayer:Kick(lIllIIlI)
end
local function llllIIII(IlIIlIII, lIIIIlII) task.delay(IlIIlIII, lIIIIlII) end
local function IIIIlIll(lllIIlII) return lllIIlII() end
local function lIlIlIlI(IllIIIlI, lIIlIIII) return Instance.new(IllIIIlI, lIIlIIII) end
local function IlIlIIII(lIlIlllI) return game:GetService(lIlIlllI) end
return IlllIIlI, llllIIII, IIIIlIll, lIlIlIlI, IlIlIIII, IlIlIlIl, lIlIIlIl, IIlIlIlI, llIIlIlI, lIIIlllI`);
  assert.deepEqual(paramNames(out), ['message', 'duration', 'callback', 'callback', 'className', 'parent', 'serviceName']);
});

test('param: nothing is invented — no evidence or disagreeing evidence keeps the placeholder', () => {
  const out = rename(`local IlIlIlIl, lIlIIlIl, IIlIlIlI, llIIlIlI, lIIIlllI = 1, 2, 3, 4, 5
local function IlllIIlI(lIllIIlI, IIlIIlII) print(lIllIIlI, IIlIIlII) end
local function llllIIII(IlIIlIII) error(IlIIlIII) Instance.new(IlIIlIII) end
local function IIIIlIll(lllIIlII) lllIIlII() pcall(print, lllIIlII) end
local function lIlIlIlI(IllIIIlI) IllIIIlI = IllIIIlI or "x" error(IllIIIlI) end
return IlllIIlI, llllIIII, IIIIlIll, lIlIlIlI, IlIlIlIl, lIlIIlIl, IIlIlIlI, llIIlIlI, lIIIlllI`);
  const names = paramNames(out);
  // print takes anything; error(message) vs Instance.new(className) disagree; "called" but also passed elsewhere; reassigned
  assert.deepEqual(names, ['param', 'param1', 'param', 'param', 'param']);
});

test('param: property sinks name a parameter, documented arguments win over them', () => {
  const out = rename(`local IlIlIlIl, lIlIIlIl, IIlIlIlI, llIIlIlI, lIIIlllI = 1, 2, 3, 4, 5
local function IlllIIlI(lIllIIlI, IIlIIlII) lIllIIlI.Text = IIlIIlII end
local function llllIIII(IlIIlIII, IIllIIll) IlIIlIII.Text = IIllIIll IlIIlIII.Parent = IIllIIll end
local function IIIIlIll(lllIIlII) local p = game:GetService("CoreGui").X p.Text = lllIIlII game.Players.LocalPlayer:Kick(lllIIlII) end
return IlllIIlI, llllIIII, IIIIlIll, IlIlIlIl, lIlIIlIl, IIlIlIlI, llIIlIlI, lIIIlllI`);
  assert.deepEqual(paramNames(out), ['param', 'text', 'param', 'param1', 'message']);
});

test('param: a plain module keeps every name its author wrote, short or long (Prompt XXVIII regression)', () => {
  const src = 'local M = {}\nfunction M.add(a, b) return a + b end\nfunction M.clamp(value, low, high) return math.max(low, math.min(high, value)) end\nreturn M';
  const out = rename(src);
  assert.deepEqual(paramNames(out), ['a', 'b', 'value', 'low', 'high']);
});

test('param: mode "all" (the person asked to rename every local) still renames authored names', () => {
  const out = rename(MOSTLY_MACHINE, { mode: 'all' });
  assert.doesNotMatch(out, /\bonDone\b|\btargetPart\b/);
});

test('param: a word-list name generator\'s decoy names are not protected as authored', () => {
  // several locals named after standard globals: the signature of Prometheus' "confuse" generator, not an author
  const out = rename(`local IlIlIlIl, lIlIIlIl, IIlIlIlI, llIIlIlI, lIIIlllI, IIIIllll = 1, 2, 3, 4, 5, 6
local function lIIlIllI(print, pcall, string, loadfile) return print + pcall + string + loadfile end
return lIIlIllI, IlIlIlIl, lIlIIlIl, IIlIlIlI, llIIlIlI, lIIIlllI, IIIIllll`);
  assert.deepEqual(paramNames(out), ['param', 'param1', 'param2', 'param3']);
});

test('param: authoredName separates a person\'s names from machine and placeholder shapes', () => {
  for (const n of ['player', 'targetPart', 'onDone', 'humanoidRootPart', 'reason', 'cframe', 'hit', 'msg', 'remote_event']) assert.equal(authoredName(n), true, n);
  for (const n of ['a', 'xy', 'IlIlIl', 'lIIlIllI', '_0x1f', 'v12', '_r3', 'a1', 'param', 'param2', 'value1', 'tbl', 'xqz', 'bcdf']) assert.equal(authoredName(n), false, n);
  assert.equal(nameFromSinks(null), null);
  assert.equal(nameFromSinks({ args: new Set(['message', 'className']), props: new Set(), called: false, other: false }), null, 'disagreement names nothing');
});

test('param: obfuscator alphabets that look like words are not protected as authored', () => {
  // Clyde: look-alike letters with one ordinary character on the end; Obscura's VM runtime names; Hercules' random-letter names in a script
  // whose machine-made names are random letters (strict)
  for (const n of ['_Ollv', '_I1Olf', '__0OOle', '__OllOs', '_Olll8', '_l0_Olc', '_Oll1p', '_tbl', '_src', '_fn']) assert.equal(authoredName(n), false, n);
  for (const n of ['iGUjwMBik', 'EkbzfOmz', 'fksIcxcVAxf']) assert.equal(authoredName(n, true), false, n);
  for (const n of ['player', 'targetPart', 'humanoidRootPart', 'deltaTime', 'getXPosition', 'Ollie', '_cache', 'msg']) assert.equal(authoredName(n, true), true, n);
  const out = rename(`local iGUjwMBikQ, EkbzfOmzWq, fksIcxcVAxfZ, qWpzXvbnTr = 1, 2, 3, 4
local function lIIlIllI(EkbzfOmz, player) return EkbzfOmz, player end
return lIIlIllI, iGUjwMBikQ, EkbzfOmzWq, fksIcxcVAxfZ, qWpzXvbnTr`);
  assert.doesNotMatch(out, /\bEkbzfOmz\b/, 'the generator\'s word-like name is renamed');
  assert.match(out, /\(\w+, player\)/, 'the author\'s name beside it is kept');
});

test('param: letter pairs, Clyde tails, the underscore scheme and a renamer\'s counter suffix', () => {
  // random letters that pass the word test but not English letter pairs (Obscura, Hercules), Clyde tails with two or three letters
  for (const n of ['_whhovvle', 'arlyoOcmqo', 'dfVavodyn', '_gckobdm', '__0IOdr', '_I0Oea', '_Olleg']) assert.equal(authoredName(n), false, n);
  for (const n of ['itemName', 'quantity', 'maxCarryWeight', 'keybind', 'webhook', 'backpack', 'offset', 'length', '_idx']) assert.equal(authoredName(n), true, n);
  // `<word>__<n>`: the word is the author's, the name is a renamer's; the word comes back when nothing better is known
  for (const n of ['radius__4', 'itemName__21']) assert.equal(authoredName(n), false, n);
  const out = rename(`local IlIlIlIl, lIlIIlIl, IIlIlIlI, llIIlIlI = 1, 2, 3, 4
local function lIIlIllI(name__2, weight__11) return name__2, weight__11 end
return lIIlIllI, IlIlIlIl, lIlIIlIl, IIlIlIlI, llIIlIlI`);
  assert.match(out, /\(name, weight\)/, 'the kept word is given back');
  // Obscura names every local `_` + lowercase letters: in such a script the underscore is the generator's scheme
  const ob = recoverSource(fs.readFileSync(new URL('./corpus/obfuscated/obscura-1.1.0/s05_nested_functions__level-2.lua', import.meta.url), 'latin1'), { nexus: true }).output;
  assert.doesNotMatch(ob, /\b_whhovvle\d*\b|\b_gckobdm\b/, 'the generator\'s names are renamed');
  assert.match(ob, /for i = #list, 1, -1 do/, 'a loop counter is named as one');
  // the same scheme in mixed case (`_YKcinggn`, `_rmiiMCBF`): one of its names reads like words by chance and is not kept
  const sh = recoverSource(fs.readFileSync(new URL('./corpus/obfuscated/simple_html/s07_roblox_style__default.lua', import.meta.url), 'latin1'), { nexus: true }).output;
  assert.doesNotMatch(sh, /\b_YKcinggn\b/);
  assert.match(sh, /local humanoid = character:WaitForChild\("Humanoid"\)/, 'named from what it holds, as the author did');
});

test('param: a local function connected to one signal by name is that signal\'s handler, with the documented parameters', () => {
  const out = rename(`local IlIlIlIl = game:GetService("Players")
local lIlIIlIl = game:GetService("RunService")
local function IIlIlIlI(llIIlIlI) print(llIIlIlI.Name) end
local function lIIIlllI(IIIIllll) print(IIIIllll) end
local function IlllIIlI(IlIIlIII, lIIIIlII) return IlIIlIII end
IlIlIlIl.PlayerAdded:Connect(IIlIlIlI)
lIlIIlIl.Heartbeat:Connect(lIIIlllI)
IlIlIlIl.PlayerAdded:Connect(IlllIIlI)
IlIlIlIl.PlayerRemoving:Connect(IlllIIlI)`);
  assert.match(out, /local function onPlayerAdded\(player\)/);
  assert.match(out, /local function onHeartbeat\(deltaTime\)/);
  assert.match(out, /Players\.PlayerAdded:Connect\(onPlayerAdded\)/);
  // connected to two different signals: no one handler name, and its parameters are not guessed from either
  assert.match(out, /local function fn\(param, param1\)/);
  assert.equal(handlerName(new Set(['Touched'])), 'onTouched');
  assert.equal(handlerName(new Set(['Touched', 'TouchEnded'])), null);
  assert.equal(handlerName(undefined), null);
});
