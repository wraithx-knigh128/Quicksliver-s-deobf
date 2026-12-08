// OMEGA-NEXUS: Junkie loader code vs program logic.
//
// A Junkie script is the creator's own code (UI library bootstrap, key-UI configuration, any logic of theirs) followed by Junkie's protected
// loader, a `do ... end` delivery client that sends the user's key to the service and runs the program that comes back. The analysis now says
// which lines are which (`regions`), what the loader's delivery route is (read from its own literals, never called), and whether the program is
// in the file (`program`). The delivered output carries the same split as labels; the loader's statements stay exactly as shipped.
//
// The two authorised samples are git-ignored (local/junkie); this synthetic file has the same shape: a POST of getgenv().SCRIPT_KEY to the
// delivery endpoint, LDR-DENIED handling that kicks, a follow-up GET of the link in the response body, a redirect, and loadstring of the body.

import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeJunkie, describeProtectedLoader, protectedLoaderSentence, protectedLoaderDataFields } from '../src/loader/junkie.js';
import { recover } from '../src/recover/pipeline.js';
import { recoverSource } from '../src/api.js';
import { parse } from '../src/core/parser.js';
import { print } from '../src/core/printer.js';
import { findProtectedLoader } from '../src/recover/junkie.js';
import { headerOf, detailsText } from './helpers/report-text.mjs';

const ID = 'ab'.repeat(32);
const STUB = `do
  ("JNKIE Loader - Unauthorized tampering or debugging of protected scripts is strictly prohibited and may result in a global blacklist from JNKIE protected scripts."):sub(1, 1)
  local k = getgenv().SCRIPT_KEY or SCRIPT_KEY
  local m = "Could not load the script."
  local function v(h) warn(h) pcall(function() game:GetService("Players").LocalPlayer:Kick(h) end) end
  local r = (type(request) == "function" and request)
  if type(k) ~= "string" then v("No key provided.") return end
  local function q(o) local ok, res = pcall(r, o) return ok, res end
  local a, x = q({ Url = "https://api.jnkie.com/api/v1/luascripts/delivery/${ID}?v=2&errors=text", Method = "POST", Headers = { ["Content-Type"] = "text/plain" }, Body = k })
  if a and type(x) == "table" and x.StatusCode == 403 and x.Body == "LDR-DENIED" then v(x.Body) return end
  if a and type(x) == "table" and x.StatusCode == 200 and string.sub(x.Body, 1, 8) == "https://" then a, x = q({ Url = x.Body, Method = "GET" }) end
  if a and type(x) == "table" and x.StatusCode == 302 then local l = x.Headers.Location a, x = q({ Url = l, Method = "GET" }) end
  if not a then warn(m) return end
  local f = loadstring(x.Body)
  f()
end`;
const CREATOR = `-- Docs
-- https://github.com/example/ExampleUI
local UI = loadstring(game:HttpGet("https://cdn.jnkie.com/ExampleUI.lua"))()
UI.Appearance = { Title = "Example", Subtitle = "Enter your key" }
UI.Links.Discord = "discord.gg/example"
UI:LaunchJunkie({ Service = "example-svc", Identifier = "123", Provider = "ExampleHub" })`;
const SCRIPT = `${CREATOR}\n\n${STUB}\n`;

// A clearly synthetic, random-looking 129-character opaque literal (base64url alphabet) standing in for the stub's single per-build data field.
// It is NOT the decoded value of any real build — it is pseudo-random filler generated here only to exercise detection; nothing is decoded.
const OPAQUE = Array.from({ length: 129 }, (_, i) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[(i * 37 + 11) % 63]).join('');
const STUB_WITH_DATA = STUB.replace('local m = "Could not load the script."', `local m = "Could not load the script."\n  local d = "${OPAQUE}"`);
const SCRIPT_WITH_DATA = `${CREATOR}\n\n${STUB_WITH_DATA}\n`;

test('junkie regions: the creator\'s lines and the service loader\'s lines are told apart', () => {
  const j = analyzeJunkie(SCRIPT);
  assert.ok(j && j.ok);
  assert.equal(j.regions.length, 2);
  const [creator, loader] = j.regions;
  assert.equal(creator.role, 'creator');
  assert.equal(creator.from, 3, 'from the first statement (the header comments belong to it)');
  assert.equal(creator.to, 7);
  assert.equal(creator.statements, 4);
  assert.equal(loader.role, 'service-loader');
  assert.equal(loader.from, 8);
  assert.equal(j.program.inFile, false, 'the program is not in the file');
  assert.match(j.program.reason, /not fetched here/);
});

test('junkie regions: the delivery route is read from the request that names it, never called', () => {
  const d = describeProtectedLoader(findProtectedLoader(parse(SCRIPT)).node);
  assert.deepEqual(d, {
    deliveryHost: 'api.jnkie.com', deliveryPath: '/api/v1/luascripts/delivery/<script id>', scriptId: `${'ab'.repeat(6)}…`,
    method: 'POST', keyFrom: 'getgenv().SCRIPT_KEY', kicks: true, followsLink: true, followsRedirect: true, runs: 'loadstring',
  });
  const s = protectedLoaderSentence(d);
  assert.match(s, /reads getgenv\(\)\.SCRIPT_KEY and POSTs it to api\.jnkie\.com\/api\/v1\/luascripts\/delivery\/<script id>/);
  assert.match(s, /refused key kicks the player/);
  assert.match(s, /https link it then GETs \(following a redirect\)/);
  assert.match(s, /run with loadstring/);
  assert.doesNotMatch(s, new RegExp(ID), 'the full script id is not repeated');
});

test('junkie regions: an opaque per-build data field is reported by size, never decoded', () => {
  // the shipped synthetic stub carries only URLs and messages, so no opaque data field is reported
  assert.deepEqual(protectedLoaderDataFields(findProtectedLoader(parse(SCRIPT)).node), []);
  const plain = analyzeJunkie(SCRIPT).regions.find((r) => r.role === 'service-loader');
  assert.deepEqual(plain.dataFields, []);
  assert.doesNotMatch(plain.what, /opaque data field/);

  // a stub that additionally carries a 129-char opaque literal: reported by size only, its content never echoed, no decode attempted
  const node = findProtectedLoader(parse(SCRIPT_WITH_DATA)).node;
  assert.deepEqual(protectedLoaderDataFields(node), [{ chars: 129 }]);
  const j = analyzeJunkie(SCRIPT_WITH_DATA);
  const loader = j.regions.find((r) => r.role === 'service-loader');
  assert.deepEqual(loader.dataFields, [{ chars: 129 }]);
  assert.match(loader.what, /one opaque data field \(129 characters\)/);
  assert.match(loader.what, /not decoded here/);
  assert.ok(j.notes.some((n) => /encoded data; it was not decoded/.test(n)), 'the notes record that there is undecoded encoded data');
  // the opaque bytes themselves never appear anywhere in the analysis (reported by size, not content)
  assert.doesNotMatch(JSON.stringify(j), new RegExp(OPAQUE.slice(0, 48)), 'the opaque field content is never echoed');
});

test('junkie regions: the delivered output is labelled once per region and the loader is reversed, its logic intact', () => {
  for (const nexus of [false, true]) {
    const r = recoverSource(SCRIPT, { nexus });
    const out = r.output;
    assert.equal((out.match(/==\[ creator code \]/g) || []).length, 1, `nexus=${nexus}: one creator label`);
    assert.equal((out.match(/==\[ Junkie protected loader: service code, not the creator's program \]/g) || []).length, 1, `nexus=${nexus}: one loader label`);
    assert.ok(out.indexOf('==[ creator code ]') < out.indexOf(':LaunchJunkie') && out.indexOf(':LaunchJunkie') < out.indexOf('==[ Junkie protected loader'), 'labels sit in front of their regions');
    assert.match(out, /payload unavailable/);
    assert.match(out, /^-- QuickSilver recovery report: THE PROGRAM IS NOT IN THIS FILE/, `nexus=${nexus}: the report's headline says the program is absent`);
    assert.doesNotMatch(headerOf(out), /MOSTLY RECOVERED|report: RECOVERED/, `nexus=${nexus}: the creator's code being readable is not reported as the program recovered`);
    assert.match(headerOf(out), /^-- Unresolved: the program Junkie delivers \(payload unavailable\)/m);
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(out.slice(out.indexOf('==[ creator')), /[^\x00-\x7f]/, 'labels are ASCII');
    // kept exactly as supplied: the loader in the output is the shipped text, byte for byte, except the no-op tamper-warning marker line (which
    // the cleanup step removed and reported as cosmetic) and the stage-label comment lines added in front of the statements they describe
    const loaderOut = out.slice(out.indexOf('\ndo\n') + 1).split('\n').filter((l) => !/^\s*-- \[Junkie loader\]/.test(l)).join('\n').replace(/\s+$/, '');
    const loaderIn = SCRIPT.slice(SCRIPT.indexOf('\ndo\n') + 1).split('\n').filter((l) => !/^\s*\("JNKIE Loader/.test(l)).join('\n').replace(/\s+$/, '');
    assert.equal(loaderOut, loaderIn, `nexus=${nexus}: the loader is the supplied text, minus the no-op marker line`);
    const rv = r.steps.find((s) => s.id === 'junkie.protected-loader');
    assert.equal(rv.detail.verbatim, true);
    assert.ok(rv.detail.stages.length >= 8, 'every stage this shortened stub has is labelled (the full loader has 14: tests/junkie-cleanup.test.mjs)');
    for (const kept of ['getgenv().SCRIPT_KEY', 'Method = "POST"', ':Kick(h)', 'loadstring(x.Body)', 'LDR-DENIED']) assert.ok(out.includes(kept), `nexus=${nexus}: ${kept} is still there`);
    assert.match(out, /-- \[Junkie loader\] 1\. key read:/);
    assert.match(out, /-- \[Junkie loader\] \d+\. delivery request: POST the key/);
    const cleanup = r.steps.find((s) => s.id === 'junkie.cleanup');
    assert.ok(cleanup && cleanup.detail.removed.some((x) => x.kind === 'deterrent-marker'), `nexus=${nexus}: the marker's removal is reported`);
  }
});

test('junkie regions: a script with no protected loader has one creator region and no program verdict from the loader', () => {
  const j = analyzeJunkie(CREATOR);
  assert.equal(j.regions.length, 1);
  assert.equal(j.regions[0].role, 'creator');
  assert.equal(j.program, null);
  const r = recover(CREATOR, { annotate: false });
  assert.doesNotMatch(r.output, /==\[/, 'no labels without a protected loader');
});
