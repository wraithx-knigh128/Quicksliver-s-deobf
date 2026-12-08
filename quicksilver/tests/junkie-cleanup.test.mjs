// Junkie text cleanup and the static reversal of Junkie's protected loader (QUICKSILVER: BYTECODE DEVIRTUALIZATION & JUNKIE CLEANUP).
//
// Cleanup is cosmetic: branding comments, banners and statements with no effect are removed and listed; executable code, and above all the key
// read, the delivery request, the denial handling and the kick, are never touched. The protected loader is reversed statically: constants folded,
// every name as shipped, every stage labelled from its structure. Nothing is run and the delivery route is never called; the program it would
// fetch is not in the file, so the verdict stays "payload unavailable".
//
// Fixtures are synthetic (tests/corpus/junkie/published-synthetic.lua, tests/corpus/antitamper/junkie-loader-synthetic.lua): the documented
// structure, placeholder values, no real Junkie bytes.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/core/parser.js';
import { print } from '../src/core/printer.js';
import { walk } from '../src/core/walk.js';
import { junkieCleanup, isBrandingLine, mentionsJunkie } from '../src/recover/junkie-cleanup.js';
import { reverseProtectedLoader, findProtectedLoader, looksLikeJunkieLoader } from '../src/recover/junkie.js';
import { recover } from '../src/recover/pipeline.js';
import { recoverSource } from '../src/api.js';
import { runSource } from '../src/sandbox/sandbox.js';
import { deobfuscate, unifiedMarkdown } from '../src/pipeline/unified.js';
import { analyzeLoader } from '../src/loader/analyze.js';
import { decodePayload } from '../src/loader/payload.js';
import { detect } from '../src/detect/detect.js';
import { analyzeAntiTamper } from '../src/antitamper/analyze.js';
import { headerOf, detailsText } from './helpers/report-text.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const corpus = (rel) => fs.readFileSync(path.join(here, 'corpus', rel), 'latin1');
const PUBLISHED = corpus('junkie/published-synthetic.lua');
const enc = (s) => Uint8Array.from([...s].map((c) => c.charCodeAt(0) & 255));
const clean = (src) => { const ast = parse(src); const r = junkieCleanup(ast); return { ast, r, out: print(ast) }; };
const code = (src) => print(parse(src), { comments: false, blankLines: 'none' });

// ---- what counts as branding ----------------------------------------------------------------------------------------------------------------

test('branding lines: the vendor’s banners are recognised, the author’s sentences that mention Junkie are not', () => {
  for (const s of ['Protected by Junkie', ' This script was obfuscated with jnkie.com v2 ', '== JNKIE Loader ==', 'https://jnkie.com', 'jnkie.com', 'Key system by Junkie', 'discord.gg/junkie',
    'JNKIE Loader - Unauthorized tampering or debugging of protected scripts is strictly prohibited']) assert.equal(isBrandingLine(s), true, s);
  for (const s of ['uses the junkie key UI, set your key first', 'adrenaline junkie mode: faster tweens', 'local x = 1', 'Example Hub by alice', '']) assert.equal(isBrandingLine(s), false, s);
  assert.equal(mentionsJunkie('print(1)'), false);
  assert.equal(mentionsJunkie('-- jnkie'), true);
});

// ---- comments ---------------------------------------------------------------------------------------------------------------------------------

test('comments: a banner box goes whole, a branding line inside the author’s text goes alone, the author’s words stay', () => {
  const { out, r } = clean(`-- written by alice
-- ==========
-- Protected by Junkie
-- ==========
--[[
  Junkie Loader v2
  my notes stay
]]
-- uses the junkie key UI
local a = 1
print(a) -- jnkie.com
`);
  assert.doesNotMatch(out, /Protected by Junkie|Junkie Loader v2|jnkie\.com|==========/);
  for (const keep of ['written by alice', 'my notes stay', 'uses the junkie key UI']) assert.ok(out.includes(keep), keep);
  assert.ok(r.removed.every((x) => x.kind === 'branding-comment'));
  assert.ok(r.kept.some((x) => x.kind === 'comment' && /junkie key UI/.test(x.text)), 'the mention is listed as kept');
  assert.equal(code(out), code('local a = 1 print(a)'), 'the program is unchanged');
});

// ---- statements -------------------------------------------------------------------------------------------------------------------------------

test('the deterrent marker is removed only when the string library is the standard one', () => {
  const marker = '("JNKIE Loader - Unauthorized tampering or debugging of protected scripts is strictly prohibited"):sub(1, 1)';
  const a = clean(`do\n  ${marker}\n  local k = getgenv().SCRIPT_KEY\nend`);
  assert.deepEqual(a.r.removed.map((x) => x.kind), ['deterrent-marker']);
  assert.doesNotMatch(a.out, /JNKIE Loader/);
  assert.match(a.out, /getgenv\(\)\.SCRIPT_KEY/);
  // the file replaces string.sub: the call may have an effect, so it stays, and the report says why
  const b = clean(`string.sub = function(...) print("hooked") end\n${marker}`);
  assert.equal(b.r.removed.length, 0);
  assert.match(b.out, /JNKIE Loader/);
  assert.ok(b.r.kept.some((x) => x.kind === 'statement' && /string library may be replaced/.test(x.why)));
  // a metatable or hooking call on a string: also kept
  assert.equal(clean(`hookmetamethod("", "__index", function() end)\n${marker}`).r.removed.length, 0);
});

test('a banner local goes only when nothing reads it; a console banner only when print is the environment’s own', () => {
  const a = clean('local _ = "Protected by Junkie"\nlocal used = "Protected by Junkie"\nprint(used)');
  assert.deepEqual(a.r.removed.map((x) => x.kind), ['banner-local']);
  assert.match(a.out, /local used = "Protected by Junkie"/, 'the one the program reads stays');
  const b = clean('print("Protected by Junkie")\nprint("hello")');
  assert.deepEqual(b.r.removed.map((x) => x.kind), ['console-banner']);
  assert.match(b.out, /print\("hello"\)/);
  // print redefined by the file: printing is the program's own logic then
  assert.equal(clean('print = function(s) sendToServer(s) end\nprint("Protected by Junkie")').r.removed.length, 0);
  // a local print is the program's too
  assert.equal(clean('local print = rconsoleprint\nprint("Protected by Junkie")').r.removed.length, 0);
});

test('executable Junkie text is never removed: Kick messages, prompt titles, request URLs and LaunchJunkie configuration stay and are listed', () => {
  const src = `local UI = loadstring(game:HttpGet("https://cdn.jnkie.com/ExampleUI.lua"))()
UI:LaunchJunkie({ Service = "svc", Identifier = "1", Provider = "p" })
game.Players.LocalPlayer:Kick("Protected by Junkie")
prompt.Title.Text = "JNKIE"
warn("Protected by Junkie: " .. reason)`;
  const { out, r } = clean(src);
  assert.equal(r.removed.length, 0);
  assert.equal(code(out), code(src));
  for (const t of ['https://cdn.jnkie.com/ExampleUI.lua', 'JNKIE']) assert.ok(r.kept.some((x) => x.kind === 'executable-string' && x.text === t), t);
});

test('comments on a removed statement move to the next one, and an emptied do ... end is removed as residue', () => {
  const { out, r } = clean('local a = 1\n-- the author explains the next line\nprint("Protected by Junkie")\nprint(a)\ndo ("JNKIE Loader - tampering or debugging of protected scripts"):sub(1, 1) end');
  assert.match(out, /-- the author explains the next line\nprint\(a\)/);
  assert.ok(r.removed.some((x) => x.kind === 'residue'));
  assert.doesNotMatch(out, /\bdo\b/);
});

test('cleanup is idempotent: a second run removes nothing', () => {
  const once = clean(PUBLISHED).out;
  const twice = clean(once);
  assert.equal(twice.r.removed.length, 0);
  assert.equal(twice.out, once);
});

test('behaviour: the cleaned program prints exactly what the original printed, minus the banner (run in the sandbox, no network)', () => {
  const src = `-- ==========================
-- Protected by Junkie
-- ==========================
print("Protected by Junkie")
local _ = "Secured with jnkie.com"
do ("JNKIE Loader - Unauthorized tampering or debugging of protected scripts"):sub(1, 1) end
local function fib(n) if n < 2 then return n end return fib(n - 1) + fib(n - 2) end
local t = {}
for i = 1, 10 do t[#t + 1] = fib(i) end
print(table.concat(t, ","))
print(("JNKIE"):lower() .. " stays: the program uses it")`;
  const before = runSource(src, { timeMs: 4000 });
  const after = runSource(clean(src).out, { timeMs: 4000 });
  assert.ok(before.ok && after.ok);
  assert.equal(after.output, before.output.replace('Protected by Junkie\n', ''), 'only the banner line is gone');
  assert.match(after.output, /^1,1,2,3,5,8,13,21,34,55\njnkie stays/);
});

// ---- the protected loader ---------------------------------------------------------------------------------------------------------------------

test('the protected loader is still found once its warning marker is gone: key read + delivery route identify it', () => {
  const noMarker = PUBLISHED.replace(/^\s*\("JNKIE Loader[^\n]*\n/m, '');
  assert.doesNotMatch(noMarker, /JNKIE Loader/);
  assert.equal(looksLikeJunkieLoader(noMarker), true);
  assert.ok(findProtectedLoader(parse(noMarker)));
  // the antitamper engine still fingerprints it as Junkie's loader from its mechanisms
  assert.ok(analyzeAntiTamper(parse(noMarker)).regions.some((x) => x.fingerprint === 'junkie-loader'));
  // a do-block with the delivery route but no key read is not taken for it
  assert.equal(looksLikeJunkieLoader('do local r = request({ Url = "https://x/api/v1/luascripts/delivery/abc" }) end'), false);
});

test('reverseProtectedLoader: every stage of the stub is labelled from its structure, no name changes, no logic removed', () => {
  const ast = parse(corpus('antitamper/junkie-loader-synthetic.lua'));
  const stub = ast.body[0];
  const ids = (n) => { const o = []; walk(n, (x) => { if (x.type === 'Id') o.push(x.name); return undefined; }); return o; };
  const namesBefore = ids(stub);
  const shipped = print({ type: 'Chunk', body: [stub] }, { comments: false, blankLines: 'none' });
  const r = reverseProtectedLoader(stub);
  assert.deepEqual(ids(stub), namesBefore, 'identifiers exactly as shipped');
  assert.equal(print({ type: 'Chunk', body: [stub] }, { comments: false, blankLines: 'none' }), shipped, 'every statement exactly as shipped: nothing folded, renamed or removed');
  assert.deepEqual(r.stages.map((s) => s.stage), ['key read', 'failure handler', 'request function probe', 'guard: no key', 'guard: no request function', 'timed request wrapper',
    'delivery request', 'denial check', 'denial handling', 'link follow', 'final check', 'compile the delivered body', 'compile check', 'run']);
  assert.match(r.stages.find((s) => s.stage === 'timed request wrapper').what, /15 seconds/);
  // nothing is folded away: the deterrent marker is still a statement of the stub here (removing it is the cleanup step's, reported as cosmetic)
  assert.equal(r.noOps.length, 0);
  assert.equal(r.folded, 0);
  assert.match(print(ast), /Loader - Unauthorized tampering/);
  const out = print(ast);
  for (const k of ['getgenv().SCRIPT_KEY', 'Method = "POST"', ':Kick(h)', 'loadstring(b)', 'LDR%-DENIED', 'os.clock() - s > 15']) assert.ok(out.includes(k), k);
  // with the source, the loader is the supplied text itself: byte for byte, only the label comment lines added
  const src = corpus('antitamper/junkie-loader-synthetic.lua');
  const ast2 = parse(src);
  const r2 = reverseProtectedLoader(ast2.body[0], src);
  assert.equal(r2.verbatim, true);
  assert.equal(ast2.body[0].verbatim.split('\n').filter((l) => !/^\s*-- \[Junkie loader\]/.test(l)).join('\n'), src.slice(ast2.body[0].pos, ast2.body[0].endPos));
  // labels are added once, even when the reversal runs again on its own output (the site pipeline re-enters recovery)
  const again = parse(out);
  reverseProtectedLoader(again.body[0]);
  assert.equal((print(again).match(/\[Junkie loader\] 1\. key read/g) || []).length, 1);
  assert.equal(print(again), print(parse(print(again))), 'prints back identically');
});

test('pipeline: cleanup and reversal are separate, reported steps; the verdict stays payload unavailable', () => {
  const r = recoverSource(PUBLISHED, { nexus: true });
  assert.equal(r.outcome.outcome, 'payload-unavailable');
  const cleanup = r.steps.find((s) => s.id === 'junkie.cleanup');
  const rev = r.steps.find((s) => s.id === 'junkie.protected-loader');
  assert.equal(cleanup.status, 'applied');
  assert.equal(cleanup.detail.cosmetic, true);
  assert.deepEqual([...new Set(cleanup.detail.removed.map((x) => x.kind))].sort(), ['branding-comment', 'console-banner', 'deterrent-marker']);
  assert.equal(rev.detail.reversed, true);
  assert.equal(rev.detail.programInFile, false);
  assert.equal(rev.detail.stages.length, 14, 'all 14 loader stages are found');
  assert.equal(rev.detail.verbatim, true);
  for (const st of rev.detail.stages) assert.ok(r.output.includes(`[Junkie loader] ${st.n}. ${st.stage}`), `stage ${st.n} (${st.stage}) is labelled in the output`);
  // the header says which work is cosmetic and which is reconstruction: the cleanup is under Cosmetic, never among the reconstruction steps
  assert.match(headerOf(r.output), /^-- Unresolved: .* \| Cosmetic: 4 branding or boilerplate items removed$/m);
  const steps = r.report.details.find((d) => d.title === 'Steps that changed the code');
  assert.ok(!steps || !steps.items.some((x) => /junkie\.cleanup/.test(x)));
  assert.ok(r.report.details.some((d) => d.title === 'Cosmetic cleanup, no program logic changed' && d.items.some((x) => /^junkie\.cleanup: removed 4/.test(x))));
  // the author's identifiers are kept (UI is not renamed after the library URL)
  assert.match(r.output, /^local UI = loadstring\(game:HttpGet\("https:\/\/cdn\.jnkie\.com\/ExampleUI\.lua"\)\)\(\)$/m);
  assert.doesNotMatch(r.output, /Protected by Junkie|Junkie Loader v2|JNKIE Loader - Unauthorized/);
  for (const k of ['getgenv().SCRIPT_KEY', 'luascripts/delivery/', ':Kick(h)', 'loadstring(b)']) assert.ok(r.output.includes(k), k);
  assert.ok(r.ok, 'the output parses and prints back identically');
});

test('pipeline: the cleanup can be turned off, and a file with no Junkie text gets no cleanup step', () => {
  const off = recover(PUBLISHED, { annotate: false, junkieCleanup: false });
  assert.equal(off.steps.some((s) => s.id === 'junkie.cleanup'), false);
  assert.match(off.output, /Protected by Junkie/);
  const plain = recover('local a = 1\nprint(a)', { annotate: false });
  assert.equal(plain.steps.some((s) => s.id === 'junkie.cleanup'), false);
});

// ---- a loadstring of a Junkie script, end to end --------------------------------------------------------------------------------------------

function deps(servedUrl, body) {
  const fetched = [];
  return {
    fetched,
    analyze: (s, o) => analyzeLoader(s, o),
    decode: (b, m) => decodePayload(b, m),
    detect: (t) => detect(t),
    recover: (t) => recoverSource(t, { nexus: true }),
    fetchLink: async (url) => { fetched.push(url); return url === servedUrl ? { ok: true, status: 200, bytes: enc(body), name: 'script.lua' } : { ok: false, status: 0, error: 'refused by the test stub' }; },
  };
}

test('loadstring(HttpGet(<Junkie public download>)): the published file is retrieved, cleaned and reversed; nothing else is fetched', async () => {
  const token = '0'.repeat(64);
  const url = `https://api.jnkie.com/api/v1/luascripts/public/${token}/download`;
  const text = `loadstring(game:HttpGet("${url}"))()\n`;
  const d = deps(url, PUBLISHED);
  const R = await deobfuscate({ text, name: 'loader.lua', bytes: enc(text) }, d);
  assert.deepEqual(d.fetched, [url], 'only the documented public download: never the UI library, never the delivery route');
  assert.equal(R.verdict.outcome, 'payload-unavailable');
  const out = R.final.output;
  // reversed: every stage of the loader is labelled, and its authentication logic is all still there
  assert.match(out, /-- \[Junkie loader\] 1\. key read: `k` is the user's licence key/);
  assert.match(out, /-- \[Junkie loader\] \d+\. delivery request: POST the key as the request body to\s*\n?\s*-- \[Junkie loader\]\s+api\.jnkie\.com\/api\/v1\/luascripts\/delivery\/<script id>|delivery request: POST the key as the request body to api\.jnkie\.com/);
  for (const k of ['getgenv().SCRIPT_KEY', 'Method = "POST"', ':Kick(h)', 'loadstring(b)']) assert.ok(out.includes(k), k);
  // cleaned: no branding left, and the cleanup is reported apart from the reconstruction
  assert.doesNotMatch(out, /Protected by Junkie|JNKIE Loader - Unauthorized/);
  assert.equal(R.cosmetic.length, 1);
  assert.ok(R.cosmetic[0].removed.length >= 3);
  assert.match(R.stages.find((s) => s.id === 'transform').detail, /cosmetic cleanup, no program logic changed/);
  const md = unifiedMarkdown(R, { name: 'loader.lua' });
  assert.match(md, /## Cosmetic cleanup \(no program logic changed\)/);
  assert.match(md, /removed \*\*deterrent-marker\*\*/);
});
