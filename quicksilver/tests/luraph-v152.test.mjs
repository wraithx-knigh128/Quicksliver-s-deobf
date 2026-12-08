// Luraph v15.2 outer-layer decoder (src/recover/luraph-v152.js), decoder-emulation only.
//
// The authorised v15.x samples are git-ignored, so the always-on cases use small synthetic scripts that exercise the
// module's contract: it runs the script's own decode in the no-network sandbox with load/loadstring hooked to capture
// the decoded chunk and halt before it runs; it supplies inert Roblox datatype stubs; and it refuses to satisfy an
// environment/executor read, reporting that as a blocker instead. A guarded case runs the real compressed samples when
// present and asserts the inner Luraph-v15 VM is recovered.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { peelLuraphV152 } from '../src/recover/luraph-v152.js';
import { runSource } from '../src/sandbox/sandbox.js';
import * as value from '../src/sandbox/value.js';

const deps = { runSource, value };

test('v15.2 peeler: captures the chunk the decode driver loadstrings, without running it', () => {
  // a stand-in "outer wrapper": builds a string and loadstrings it, like the real decode driver's final step
  const src = `local parts = {"re","turn ","1 + ","1"}\nlocal s = table.concat(parts)\nreturn loadstring(s)()`;
  const r = peelLuraphV152(src, deps);
  assert.equal(r.ok, true, 'a chunk was captured');
  assert.equal(r.chunks.length, 1);
  assert.equal(r.chunks[0].text, 'return 1 + 1', 'the exact decoded chunk is captured');
  // halted at the load: the captured chunk was never executed (no result side effects observed)
  assert.equal(r.stats.halted, true);
});

test('v15.2 peeler: supplies inert datatype stubs so a constant-building wrapper can decode', () => {
  // references a Roblox datatype while building its table, then loadstrings — must still capture
  const src = `local c = UDim2.new(0, 10, 0, 20).X.Offset\nreturn loadstring("return " .. "0")()`;
  const r = peelLuraphV152(src, deps);
  assert.equal(r.ok, true, 'datatype stubs let the wrapper build and decode');
  assert.equal(r.chunks[0].text, 'return 0');
});

test('v15.2 peeler: an environment-reading wrapper is reported as a blocker, not emulated', () => {
  const src = `local env = getfenv()\nlocal g = env.game.Players\nreturn loadstring("return 1")()`;
  const r = peelLuraphV152(src, deps);
  assert.equal(r.ok, false, 'getfenv() is not satisfied');
  assert.ok(r.blockers.length >= 1);
  assert.match(r.blockers.join(' '), /environment|executor|getfenv/, 'the blocker names the environment read');
});

test('v15.2 peeler: a plain script with no load decodes nothing and reports why', () => {
  const r = peelLuraphV152('local x = 1\nreturn x + 1', deps);
  assert.equal(r.ok, false);
  assert.equal(r.chunks.length, 0);
});

// Guarded: the real authorised compressed v15.x samples, when present on disk.
const SAMPLES = [
  process.env.LPH152_SAMPLE,
  path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'local', 'test8b', 'message-7.lua'),
].filter(Boolean);
const realSample = SAMPLES.find((p) => { try { return fs.existsSync(p); } catch { return false; } });

test('v15.2 peeler: real compressed sample -> decompressed inner Luraph-v15 VM (guarded)', { skip: realSample ? false : 'no compressed Luraph v15.2 sample is present (samples are kept locally only)' }, () => {
  const src = fs.readFileSync(realSample, 'latin1');
  const r = peelLuraphV152(src, deps, { timeMs: 240000 });
  assert.equal(r.ok, true, `peeled: ${r.blockers.join('; ')}`);
  const inner = r.chunks.sort((a, b) => b.len - a.len)[0];
  assert.ok(inner.len > 50000, `inner chunk is substantial (${inner.len} bytes)`);
  assert.match(inner.text.slice(0, 200), /setmetatable\(\{/, 'the inner chunk is the decompressed VM object');
});

// ---- OMEGA-NEXUS: the peeler as a live pipeline step (src/recover/pipeline.js `luraph.outer`) ------------------------------------------
import { looksLikeV15CompressedOuter } from '../src/recover/luraph-v152.js';
import { parse } from '../src/core/parser.js';
import { recoverSource } from '../src/api.js';

// a synthetic compressed-outer wrapper: one `return setmetatable({...}, ...):E()(...)`, a long encoded blob, the range decoder's constants
const INNER = 'local greeting = "hello from the inner chunk"\nprint(greeting)\n' + '-- pad\n'.repeat(10);
const BLOB = [...INNER].reverse().join('') + ' '.repeat(1100);
const WRAPPER = `-- This file was protected using Luraph Obfuscator v15.2 [https://lura.ph/]

return setmetatable({B=${JSON.stringify(BLOB)},N=${INNER.length},D=function(H)local X,T=4294967295,16777215 local b=buffer and nil return string.reverse(H.B:sub(1,H.N)) end,E=function(H)return loadstring(H:D()) end},{__index=function()end}):E()(...)`;

test('luraph.outer: the gate accepts only the compressed wrapper shape, never a VM under the same setmetatable shape', () => {
  assert.equal(looksLikeV15CompressedOuter(WRAPPER, parse(WRAPPER)).ok, true);
  // the same shape without a range decoder is the VM itself: running it would run the protected program
  const vmLike = WRAPPER.replace('4294967295', '1').replace('16777215', '2');
  assert.equal(looksLikeV15CompressedOuter(vmLike, parse(vmLike)).ok, false);
  const noBlob = WRAPPER.replace(JSON.stringify(BLOB), '"short"');
  assert.equal(looksLikeV15CompressedOuter(noBlob, parse(noBlob)).ok, false);
  const twoStatements = `local x = 1\n${WRAPPER}`;
  assert.equal(looksLikeV15CompressedOuter(twoStatements, parse(twoStatements)).ok, false);
});

test('luraph.outer: runs only with the sandbox switched on, and replaces the wrapper with what its own decoder produced', () => {
  const off = recoverSource(WRAPPER, { nexus: true });
  assert.ok(!(off.steps || []).some((s) => s.id === 'luraph.outer'), 'no sandbox: the step does not run');
  const on = recoverSource(WRAPPER, { nexus: true, sandbox: { enabled: true } });
  const step = (on.steps || []).find((s) => s.id === 'luraph.outer');
  assert.ok(step && step.status === 'applied', 'the layer was removed');
  assert.equal(step.detail.innerIsVm, false, 'a plain chunk is not called a VM');
  assert.match(on.output, /local greeting = "hello from the inner chunk"/);
  assert.doesNotMatch(on.output, /setmetatable/, 'the wrapper is gone');
});

test('luraph.outer: real compressed sample — the inner VM is shown and the verdict stays "not deobfuscated" (guarded)', { skip: realSample ? false : 'no compressed Luraph v15.2 sample is present (samples are kept locally only)' }, () => {
  const src = fs.readFileSync(realSample, 'latin1');
  const r = recoverSource(src, { nexus: true, sandbox: { enabled: true } });
  const step = (r.steps || []).find((s) => s.id === 'luraph.outer');
  assert.ok(step && step.status === 'applied');
  assert.equal(step.detail.innerIsVm, true, 'what the layer held is the Luraph VM');
  assert.equal(r.outcome.outcome, 'not-deobfuscated', 'peeling a layer is not a reconstruction');
  assert.doesNotMatch(r.output, /check failed: The result uses global names the input did not/, 'the decoded layer\'s globals come from the file\'s own data');
});
