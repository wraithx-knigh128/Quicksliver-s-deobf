// Prompt XXXIV: what the Junkie samples revealed about the engine (docs/research/junkie-mechanism.md).
//
// A published Junkie script is the creator's `UI Source` followed by Junkie's protected loader; the creator's program (`Original Code`) is held
// server-side and handed over after authentication (docs.jnkie.com/roblox-sdk/inline-ui, /public-sdk). Running the two supplied samples through the
// production pipeline showed three defects in the engine, each pinned here:
//   1. the protected loader was reconstructed by the generic passes as if it were the user's obfuscated program (renamed, folded, unwrapped), and the
//      verdict read "partially reconstructed" because of its local names;
//   2. the pipeline tried to fetch the service's client runtime (the UI library) as an ordinary dependency;
//   3. a hub's own script address behind a Junkie key gate was a candidate for automatic retrieval.
// Everything is static and offline: the network is a recording stub. The real samples live in tests/corpus/user-local/junkie/ (git-ignored); the
// tests that need them skip with a reason when they are absent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/core/parser.js';
import { print } from '../src/core/printer.js';
import { walk } from '../src/core/walk.js';
import { recover } from '../src/recover/pipeline.js';
import { recoverSource } from '../src/api.js';
import { findProtectedLoader, holdOutProtectedLoader, restoreProtectedLoader, looksLikeJunkieLoader } from '../src/recover/junkie.js';
import { analyzeJunkie, retrievalPolicy } from '../src/loader/junkie.js';
import { analyzeLoader } from '../src/loader/analyze.js';
import { decodePayload } from '../src/loader/payload.js';
import { detect } from '../src/detect/detect.js';
import { deobfuscate } from '../src/pipeline/unified.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const localPath = (name) => path.join(here, 'corpus/user-local/junkie', name);
const read = (name) => fs.readFileSync(localPath(name)).toString('latin1');
const missing = (...names) => (names.every((n) => fs.existsSync(localPath(n))) ? false : `tests/corpus/user-local/junkie/${names.join(', ')} is not present (scripts supplied for analysis are not stored in the repository)`);
const enc = (s) => Uint8Array.from([...s].map((c) => c.charCodeAt(0) & 255));
const strip = (t) => t.replace(/^\s*--.*\n/gm, '');
const printStmt = (s) => print({ type: 'Chunk', body: [s] }).trim();
// the stub's code, without the leading comments (OMEGA-NEXUS adds region labels in front of it; the statements themselves must not change)
const printCode = (s) => print({ type: 'Chunk', body: [s] }, { comments: false }).trim();

const WARNING = 'JNKIE Loader - Unauthorized tampering or debugging of protected scripts is strictly prohibited';
// a synthetic protected loader: valid Lua, carries the template, and has constant expressions the generic passes would fold and locals they would rename
const stub = `do
  local _w = "${WARNING}"
  local a, b = 1 + 2, "x" .. "y"
  local function f(c) return c .. a .. b end
  local _ = f(_w)
end`;
const uiLoader = (extra = '') => `local UI = loadstring(game:HttpGet("https://cdn.jnkie.com/ExampleUI.lua"))()
UI.Appearance = { Title = "Example" }
UI.Links.Discord = "discord.gg/example"
UI.Storage.FileName = "example_key"
UI.Theme.Accent = Color3.fromRGB(1, 2, 3)
UI.Theme.Text = Color3.fromRGB(4, 5, 6)
UI.Shop = { Enabled = true, Title = "Get Premium" }
UI:LaunchJunkie({ Service = "svc", Identifier = "1000000", Provider = "prov" })
${stub}
${extra}`;
// the smallest possible Junkie loader: no configuration of its own, so the file has no "program of its own" and the pipeline treats it as a pure loader
const minimalLoader = `local UI = loadstring(game:HttpGet("https://cdn.jnkie.com/ExampleUI.lua"))()
UI:LaunchJunkie({ Service = "svc", Identifier = "1", Provider = "p" })
${stub}`;

// --- 1. the protected loader is held out of the generic passes ------------------------------------------------------------------------------------

test('the protected loader is recognised by its template, only when the template is present', () => {
  assert.equal(looksLikeJunkieLoader(uiLoader()), true);
  assert.equal(looksLikeJunkieLoader('local x = 1 + 2'), false);
  const found = findProtectedLoader(parse(uiLoader()));
  assert.ok(found && found.node.type === 'Do');
});

test('held out of the generic passes, then kept exactly as supplied: nothing folded, every name as shipped, stages labelled', () => {
  const src = uiLoader('local folded = 10 * 10\nprint(folded)');
  const r = recover(src, { annotate: false });
  assert.equal(r.ok, true);
  const step = r.steps.find((s) => s.id === 'junkie.protected-loader');
  assert.equal(step.status, 'applied');
  assert.equal(step.detail.programInFile, false);
  assert.equal(step.detail.reversed, true);
  assert.equal(step.detail.verbatim, true);
  assert.equal(step.detail.folded, 0);
  // the key-checking loader is kept exactly as supplied: its constant expressions are NOT folded ...
  assert.ok(r.output.includes(stub), 'the stub text appears unchanged in the output');
  assert.match(r.output, /local a, b = 1 \+ 2, "x" \.\. "y"/);
  // ... and nothing is renamed (the generic rename pass never sees it): every local keeps the name Junkie shipped
  const before = findProtectedLoader(parse(src));
  const after = findProtectedLoader(parse(r.output));
  const names = (n) => { const out = []; walk(n, (x) => { if (x.type === 'Id') out.push(x.name); return undefined; }); return out; };
  assert.deepEqual(names(after.node), names(before.node), 'the stub declares exactly the same names, in the same order');
  // the tamper-warning string the stub uses is executable (it is passed to f), so it stays
  assert.ok(r.output.includes(WARNING));
  // labelled as the service's code, not the creator's program, once (the site pipeline re-enters recovery)
  assert.equal((r.output.match(/==\[ Junkie protected loader: service code, not the creator's program \]/g) || []).length, 1);
  assert.equal((r.output.match(/==\[ creator code \]/g) || []).length, 1);
  // the creator's own code is still processed as usual (folding is cosmetic there, and reported as such)
  assert.match(r.output, /print\(100\)|local folded = 100/);
});

test('without the template the same constants are folded (the hold-out is what protects the stub)', () => {
  const plain = uiLoader().replace(WARNING, 'some other text');
  const r = recover(plain, { annotate: false });
  assert.equal(r.steps.some((s) => s.id === 'junkie.protected-loader'), false);
  assert.doesNotMatch(r.output, /1 \+ 2/, 'folded when nothing holds the block out');
});

test('not held out when the stub reads a name the rest of the file declares: the file is processed as a whole, and the step says why', () => {
  const src = `local cfg = { n = 1 }\n${stub.replace('local _ = f(_w)', 'local _ = f(_w) .. tostring(cfg)')}`;
  const h = holdOutProtectedLoader(parse(src));
  assert.equal(h.held, null);
  assert.match(h.skipped, /cfg/);
  const r = recover(src, { annotate: false });
  const step = r.steps.find((s) => s.id === 'junkie.protected-loader');
  assert.equal(step.status, 'skipped');
});

test('the stub’s own locals may share names with the creator’s code: only names it reads free decide', () => {
  // the stub declares a, b, c, f itself; the creator's top level has a, b, c too, which the stub never reads
  const h = holdOutProtectedLoader(parse(`local a, b, c = 1, 2, 3\n${stub}\nprint(a, b, c)`));
  assert.ok(h.held, h.skipped);
});

test('not held out when the stub reads a global the creator assigns (a pass could drop the assignment as unread)', () => {
  const guarded = stub.replace('local _ = f(_w)', 'local _ = f(_w) .. tostring(SHARED_FLAG)');
  const h = holdOutProtectedLoader(parse(`SHARED_FLAG = true\n${guarded}`));
  assert.equal(h.held, null);
  assert.match(h.skipped, /SHARED_FLAG/);
  // a global the stub reads and nobody in the file assigns is fine (it is the environment's)
  assert.ok(holdOutProtectedLoader(parse(guarded)).held);
});

test('the stub is restored at its position counted from the end, even when statements are added or removed before it', () => {
  const make = () => parse(`local a = 1\n${stub}\nlocal b = 2\nlocal c = 3`);
  // two statements follow the stub originally
  let ast = make();
  const h = holdOutProtectedLoader(ast);
  assert.ok(h.held);
  assert.equal(h.held.fromEnd, 2);
  assert.deepEqual(ast.body.map((s) => s.type), ['Local', 'Local', 'Local'], 'the stub is out of the tree while the passes run');
  ast.body.splice(0, 1);                                   // a pass removed a statement before it
  restoreProtectedLoader(ast, h.held);
  assert.deepEqual(ast.body.map((s) => s.type), ['Do', 'Local', 'Local']);
  // and when a pass added statements before it
  ast = make();
  const h2 = holdOutProtectedLoader(ast);
  ast.body.unshift(parse('local x = 0\nlocal y = 0').body[0], parse('local z = 0').body[0]);
  restoreProtectedLoader(ast, h2.held);
  assert.equal(ast.body[ast.body.length - 3].type, 'Do', 'exactly two statements still follow it');
});

// --- the verdict ---------------------------------------------------------------------------------------------------------------------------------

test('the verdict says what is true: payload unavailable (the creator’s program is delivered at run time), not "partially reconstructed"', () => {
  const r = recoverSource(uiLoader(), { nexus: true });
  assert.equal(r.outcome.outcome, 'payload-unavailable');
  assert.match(r.outcome.reasons.join(' '), /delivers the creator’s program from the service/);
});

// --- 2 and 3. what the pipeline may retrieve -----------------------------------------------------------------------------------------------------

test('retrieval policy: the service client runtime is never fetched; the documented public download and its CDN object are', () => {
  const a = analyzeJunkie(uiLoader());
  const runtime = (host, url) => retrievalPolicy({ url, host, line: 1 }, a);
  assert.equal(runtime('cdn.jnkie.com', 'https://cdn.jnkie.com/ExampleUI.lua').possible, false);
  assert.equal(runtime('jnkie.com', 'https://jnkie.com/sdk/library.lua').route, 'none');
  assert.equal(runtime('api.jnkie.com', 'https://api.jnkie.com/api/v1/whitelist').possible, false);
  assert.equal(runtime('api.jnkie.com', `https://api.jnkie.com/api/v1/luascripts/public/${'a'.repeat(64)}/download`), null, 'the public download is left to the generic rules');
  assert.equal(runtime('cdn.jnkie.com', `https://cdn.jnkie.com/${'b'.repeat(64)}.lua`), null, 'a content-addressed object is left to the generic rules');
});

test('an address inside the key UI’s success callback is gated: owner route, never followed automatically', () => {
  const src = `local UI = loadstring(game:HttpGet("https://cdn.jnkie.com/ExampleUI.lua"))()
UI.Callbacks.OnSuccess = function()
  loadstring(game:HttpGet("https://raw.githubusercontent.com/alice/hub/main/main.lua"))()
end
UI:LaunchJunkie({ Service = "s", Identifier = "1", Provider = "p" })
local helper = loadstring(game:HttpGet("https://raw.githubusercontent.com/alice/hub/main/helper.lua"))()`;
  const a = analyzeLoader(src);
  const by = (needle) => a.requests.find((r) => String(r.url || r.template).includes(needle));
  assert.equal(by('main.lua').retrieval.route, 'owner');
  assert.equal(by('main.lua').retrieval.possible, false);
  assert.equal(by('ExampleUI').retrieval.route, 'none');
  assert.equal(by('helper.lua').retrieval.possible, true, 'an ordinary dependency outside the callback is still retrievable');
  assert.equal(a.junkie.gated.length, 1);
});

test('the OnSuccess field of a table is read the same way as an assignment', () => {
  const j = analyzeJunkie(`local UI = loadstring(game:HttpGet("https://cdn.jnkie.com/X.lua"))()
UI:Setup({ Callbacks = { OnSuccess = function() loadstring(game:HttpGet("https://example.com/s.lua"))() end } })
UI:LaunchJunkie({ Service = "s", Identifier = "1", Provider = "p" })`);
  assert.equal(j.gated.length, 1);
});

test('the library documentation the header names is extracted', () => {
  const j = analyzeJunkie(`-- Docs\n-- https://github.com/alice/ExampleUI/blob/main/README.md\n\nlocal UI = loadstring(game:HttpGet("https://cdn.jnkie.com/ExampleUI.lua"))()\nUI:LaunchJunkie({ Service = "s", Identifier = "1", Provider = "p" })`);
  assert.deepEqual(j.docs, ['https://github.com/alice/ExampleUI/blob/main/README.md']);
});

// --- the unified pipeline, network recorded -----------------------------------------------------------------------------------------------------

function deps(servedUrl, body) {
  const fetched = [];
  return {
    fetched,
    analyze: (s, o) => analyzeLoader(s, o),
    decode: (b, m) => decodePayload(b, m),
    detect: (t) => detect(t),
    recover: (t) => recoverSource(t, { nexus: true }),
    fetchLink: async (url) => { fetched.push(url); return url === servedUrl ? { ok: true, status: 200, bytes: enc(body), name: 'x.lua' } : { ok: false, status: 0, error: 'refused by the test stub' }; },
  };
}

// the real stubs are ~500 AST nodes, which is what makes the analyser call such a file "a program with a program of its own" (nodes > 400);
// the synthetic stub is padded to the same size so this test exercises that shape. The padding is not constant (the stub is reversed, and its
// constants are folded, before the file is examined again), like the real stub's statements, which are requests, tests and calls
const paddedLoader = () => uiLoader().replace('local _ = f(_w)', `${Array.from({ length: 70 }, (_, i) => `local pad${i} = f(tostring(game.PlaceId + ${i}))`).join('\n  ')}\n  local _ = f(_w)`);

test('unified pipeline, pasted: nothing is fetched, the verdict is payload unavailable, and stage 2 says what the file is made of', async () => {
  const text = paddedLoader();
  const d = deps('', '');
  const R = await deobfuscate({ text, name: 'hub.lua', bytes: enc(text) }, d);
  assert.deepEqual(d.fetched, [], 'the client runtime is not fetched');
  assert.equal(R.verdict.outcome, 'payload-unavailable');
  assert.match(R.stages.find((s) => s.id === 'loader').detail, /Junkie UI loader \(service svc\)/);
  assert.equal(R.stages.find((s) => s.id === 'retrieve').status, 'skipped');
});

test('unified pipeline, a minimal loader: still nothing fetched, and the retrieve stage names the real reason', async () => {
  const d = deps('', '');
  const R = await deobfuscate({ text: minimalLoader, name: 'min.lua', bytes: enc(minimalLoader) }, d);
  assert.deepEqual(d.fetched, []);
  assert.equal(R.verdict.outcome, 'payload-unavailable');
  assert.match(R.stages.find((s) => s.id === 'retrieve').detail, /client runtime/i);
});

test('unified pipeline, by URL: only the documented public download is fetched, then the same honest verdict', async () => {
  const token = 'c'.repeat(64);
  const url = `https://api.jnkie.com/api/v1/luascripts/public/${token}/download`;
  const d = deps(url, uiLoader());
  const R = await deobfuscate({ text: url, name: 'link' }, d);
  assert.deepEqual(d.fetched, [url]);
  assert.equal(R.verdict.outcome, 'payload-unavailable');
});

// --- the two supplied samples (skip when absent) -----------------------------------------------------------------------------------------------

for (const name of ['SakuraUI_loader.lua', 'ArqelUI_loader.lua']) {
  test(`supplied ${name}: the pipeline reverses the stub with its logic intact, leaves the creator’s statements unchanged, and says the program is not in the file`, (t) => {
    const skip = missing(name);
    if (skip) return t.skip(skip);
    const source = read(name);
    const r = recoverSource(source, { nexus: true });
    assert.equal(r.outcome.outcome, 'payload-unavailable');
    const a = parse(strip(source));
    const b = parse(strip(r.output));
    const ai = findProtectedLoader(a);
    const bi = findProtectedLoader(b);
    assert.ok(ai && bi, 'the stub is still recognisable in the output (the generic passes did not rewrite it)');
    // reversed, not rewritten: every name it declares is the shipped one, and its key read, request, kick and loadstring are all still there
    const names = (n) => { const o = []; walk(n, (x) => { if (x.type === 'Id') o.push(x.name); return undefined; }); return o; };
    assert.deepEqual(names(b.body[bi.index]), names(a.body[ai.index]), 'the stub declares the same names as the shipped one');
    const stubText = printStmt(b.body[bi.index]);
    for (const k of ['SCRIPT_KEY', 'luascripts/delivery/', ':Kick(', 'loadstring(']) assert.ok(stubText.includes(k), `${k} is still in the stub`);
    assert.equal(bi.index, ai.index, 'at the same position');
    const rest = (ast, skipAt) => ast.body.filter((_, i) => i !== skipAt).map(printStmt);
    assert.deepEqual(rest(b, bi.index), rest(a, ai.index), 'the creator’s statements print identically (comments are not recovered, by design)');
  });

  test(`supplied ${name}: a pasted run fetches nothing, and the library documentation named in the header is reported`, async (t) => {
    const skip = missing(name);
    if (skip) return t.skip(skip);
    const source = read(name);
    const d = deps('', '');
    const R = await deobfuscate({ text: source, name, bytes: enc(source) }, d);
    assert.deepEqual(d.fetched, []);
    assert.equal(R.verdict.outcome, 'payload-unavailable');
    const j = analyzeLoader(source).junkie;
    assert.ok(j.docs.length === 1 && /^https:\/\/github\.com\//.test(j.docs[0]));
  });
}
