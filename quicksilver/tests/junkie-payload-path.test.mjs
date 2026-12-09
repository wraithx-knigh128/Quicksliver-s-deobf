// QUICKSILVER — JUNKIE: the complete path from loader data to reconstructed program, and the one authorized input it still needs.
//
// A Junkie-published file is the creator's UI Source plus Junkie's protected-loader stub. The creator's actual program ("Original Code") is NOT
// in the file: the service holds it and delivers it to the loader at run time, after the loader authenticates (docs/research/junkie-mechanism.md,
// verified on three real files). So static analysis of the published file reports "payload unavailable" — correctly, not as a failure.
//
// This test documents, with runnable evidence, the whole path and exactly where the one authorized input enters:
//
//   published file ──analyzeJunkie──▶ composition recognised, creator source reconstructed, stub kept verbatim, verdict: program not in file
//        │
//        ▼  (the one step no static analysis can do: obtain the delivered Original Code — owner-supplied, or captured in an authorized
//        │   environment. Never fetched from the service here.)
//   delivered Original Code ──recoverSource──▶ family detected, devirtualised, structured readable Lua, behaviourally validated
//
// The second leg is exercised here with AUTHORIZED program material: a VM-protected program this project generates (tests/helpers/regvm-synth),
// standing in for whatever the service would deliver. It proves the pipeline reconstructs a delivered payload immediately once the payload is
// present — including the self-advancing and handler-table dispatch shapes added this round.

import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeJunkie } from '../src/loader/junkie.js';
import { recoverSource } from '../src/api.js';
import { runSource } from '../src/sandbox/sandbox.js';
import { buildRegVm, SUM, TABLES, CLOSURES, LABELS } from './helpers/regvm-synth.mjs';

const run = (src) => { const r = runSource(src, { timeMs: 5000 }); return r.ok ? r.output : `ERROR ${r.error}`; };

// A synthetic Junkie-published file: the creator's own code, then the protected-loader stub (no real service bytes).
const PUBLISHED = `-- Docs
-- https://github.com/example/ExampleUI
local UI = loadstring(game:HttpGet("https://cdn.jnkie.com/ExampleUI.lua"))()
UI.Appearance = { Title = "Example", Subtitle = "Enter your key" }
UI:LaunchJunkie({ Service = "example-svc", Identifier = "123", Provider = "ExampleHub" })

do
  ("JNKIE Loader - Unauthorized tampering or debugging of protected scripts is strictly prohibited and may result in a global blacklist from JNKIE protected scripts."):sub(1, 1)
  local k = getgenv().SCRIPT_KEY or SCRIPT_KEY
  local r = (type(request) == "function" and request)
  if type(k) ~= "string" then return end
  local a, x = pcall(r, { Url = "https://api.jnkie.com/api/v1/luascripts/delivery/${'ab'.repeat(32)}?v=2", Method = "POST", Body = k })
  if a and type(x) == "table" and x.StatusCode == 200 then loadstring(x.Body)() end
end`;

test('leg 1 — the published file: QuickSilver recognises the loader and reports the program is not in the file (not a failure)', () => {
  const j = analyzeJunkie(PUBLISHED);
  assert.ok(j && j.ok, 'the Junkie loader is recognised');
  assert.equal(j.program.inFile, false, 'the delivered program is not in the published file');
  assert.match(j.program.reason, /delivered at run time|not in this file/i);
  // the creator's own region is readable; the service loader is identified, not run or fetched
  assert.ok(j.regions.some((r) => r.role === 'creator'));
  assert.ok(j.regions.some((r) => r.role === 'service-loader'));
  assert.equal(j.retrieval.possible, false, 'nothing is fetched from the service');
});

// leg 2 — once the delivered Original Code is supplied (the authorized input), the standard pipeline reconstructs it. Exercised with authorized
// VM-protected program material in the dispatch shapes this engine supports, including the ones added this round.
for (const [name, P, shape] of [
  ['SUM', SUM, { layout: 'tree', advance: 'handler' }],                 // self-advancing decision tree
  ['TABLES', TABLES, { layout: 'handlers', advance: 'handler' }],       // self-advancing handler table
  ['CLOSURES', CLOSURES, { layout: 'handlers', advance: 'after', record: true }], // handler table, records, nested functions
]) {
  test(`leg 2 — a delivered VM-protected "${name}" program reconstructs through recoverSource to readable Lua that behaves like it`, () => {
    const protos = name === 'CLOSURES' ? 'table' : 'single';
    const delivered = buildRegVm(P, { ...shape, protos, seed: 19 }).source;
    const rec = recoverSource(delivered, {});
    assert.match(rec.output, /recovery report: (RECOVERED|MOSTLY RECOVERED)/, `${name}: the delivered program is reconstructed`);
    assert.equal(run(rec.output), LABELS[name], `${name}: the reconstruction behaves exactly like the delivered program`);
    // the reconstruction is readable structured Lua, not a register dump
    assert.doesNotMatch(rec.output, /\breg\[\d/, `${name}: registers became locals`);
  });
}

test('the gap is exactly one authorized input: the delivered Original Code bytes; everything on both sides of it is automated here', () => {
  // leg 1 is automatic from the public file; leg 2 is automatic from the delivered bytes. The only step between them — obtaining those bytes —
  // is the service's authenticated delivery, which is out of scope and never performed. This assertion records that boundary as the contract.
  const j = analyzeJunkie(PUBLISHED);
  assert.equal(j.program.inFile, false);
  const delivered = buildRegVm(SUM, { layout: 'tree', advance: 'handler', seed: 19 }).source;
  assert.equal(run(recoverSource(delivered, {}).output), LABELS.SUM);
});
