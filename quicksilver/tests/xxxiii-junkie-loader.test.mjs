// Prompt XXXIII: the Junkie UI-loader form (X:LaunchJunkie{...} + a cdn.jnkie.com UI library + an appended anti-tamper guard).
//
// The two supplied samples are Junkie UI loaders: a readable configuration block (the user's own source), a UI library loaded from
// cdn.jnkie.com, a :LaunchJunkie{Service, Identifier, Provider} call, and a do...end anti-tamper guard. The protected script is delivered at
// run time by LaunchJunkie behind the loader's key/HWID check and is not in the file. These tests pin the recognition and the honest
// classification. Everything is static; nothing is executed, and the anti-tamper guard is identified, never decoded or bypassed.
//
// The real samples live in tests/corpus/user-local/junkie/ (git-ignored, like tests/uploads.test.mjs); the tests that use them skip with a
// reason when they are absent. The synthetic tests build their own inputs and always run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { analyzeJunkie, validateContent } from '../src/loader/junkie.js';
import { analyzeLoader } from '../src/loader/analyze.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const localPath = (name) => path.join(here, 'corpus/user-local/junkie', name);
const read = (name) => fs.readFileSync(localPath(name)).toString('latin1');
const missing = (...names) => (names.every((n) => fs.existsSync(localPath(n))) ? false : `tests/corpus/user-local/junkie/${names.join(', ')} is not present (scripts supplied for analysis are not stored in the repository)`);

// a synthetic UI loader with the same structure as the supplied samples (no third-party identifiers)
const uiLoader = (lib = 'ExampleUI.lua', withGuard = true) => [
  '-- Docs',
  `local UI = loadstring(game:HttpGet("https://cdn.jnkie.com/${lib}"))()`,
  'UI.Appearance = { Title = "Example", Subtitle = "Enter your key" }',
  'UI.Links.Discord = "discord.gg/example"',
  'UI.Shop = { Enabled = true, Title = "Get Premium", Link = "jnkie.com" }',
  'UI:LaunchJunkie({ Service = "example-service", Identifier = "1000000", Provider = "example-provider" })',
  withGuard ? 'do local _guard = "JNKIE Loader - Unauthorized tampering or debugging of protected scripts is strictly prohibited" local _ = _guard end' : '',
].filter(Boolean).join('\n');

// --- synthetic recognition (always runs) -------------------------------------------------------------------------------------------------

test('a UI loader is recognised: ui-library, launch, anti-tamper; config extracted', () => {
  const j = analyzeJunkie(uiLoader());
  assert.ok(j && j.ok);
  assert.equal(j.uiLoader, true);
  assert.equal(j.antiTamper, true);
  const kinds = j.references.map((r) => r.kind);
  assert.ok(kinds.includes('ui-library') && kinds.includes('launch') && kinds.includes('anti-tamper'));
  assert.deepEqual(j.config, { Service: 'example-service', Identifier: '1000000', Provider: 'example-provider' });
});

test('a UI loader classifies the payload as runtime-delivered, not retrievable', () => {
  const j = analyzeJunkie(uiLoader());
  assert.equal(j.retrieval.possible, false);
  assert.equal(j.retrieval.route, 'none');
  assert.match(j.retrieval.reason, /run time|runtime|LaunchJunkie/i);
  // the UI library is not mistaken for a retrievable user payload
  assert.equal(j.targets.length, 0);
});

test('the cdn UI library is told apart from the content-addressed download object', () => {
  // a <sha256>.lua CDN object (the public download target) is NOT a ui-library reference
  const j = analyzeJunkie(`local X = loadstring(game:HttpGet("https://cdn.jnkie.com/${'a'.repeat(64)}.lua"))()\nX:LaunchJunkie({ Service = "s", Identifier = "1", Provider = "p" })`);
  assert.ok(j);
  assert.equal(j.references.some((r) => r.kind === 'ui-library'), false);
});

test('a UI loader without the guard is still recognised, antiTamper=false', () => {
  const j = analyzeJunkie(uiLoader('ExampleUI.lua', false));
  assert.equal(j.uiLoader, true);
  assert.equal(j.antiTamper, false);
});

test('analyzeLoader attaches the Junkie analysis for a Junkie loader only', () => {
  const a = analyzeLoader(uiLoader());
  assert.ok(a.junkie, 'junkie analysis attached');
  assert.equal(a.junkie.uiLoader, true);
  assert.equal(a.junkie.antiTamper, true);
  const gh = analyzeLoader('loadstring(game:HttpGet("https://raw.githubusercontent.com/a/b/main/c.lua"))()');
  assert.equal(gh.junkie, undefined);
});

test('the analysis never modifies the source content', () => {
  const src = uiLoader();
  const before = crypto.createHash('sha256').update(src, 'latin1').digest('hex');
  analyzeJunkie(src);
  analyzeLoader(src);
  const after = crypto.createHash('sha256').update(src, 'latin1').digest('hex');
  assert.equal(before, after);
});

test('a bare mention of jnkie with no loader structure is not a Junkie loader', () => {
  assert.equal(analyzeJunkie('-- see jnkie.com for keys\nlocal x = 1'), null);
});

// --- the two supplied samples (skip when absent) -----------------------------------------------------------------------------------------

for (const name of ['SakuraUI_loader.lua', 'ArqelUI_loader.lua']) {
  test(`supplied sample ${name}: recognised as a Junkie UI loader with an anti-tamper guard`, (t) => {
    const skip = missing(name);
    if (skip) return t.skip(skip);
    const src = read(name);
    const j = analyzeJunkie(src);
    assert.ok(j && j.ok, 'recognised as Junkie');
    assert.equal(j.uiLoader, true, 'UI loader');
    assert.equal(j.antiTamper, true, 'anti-tamper guard present');
    assert.ok(j.config && j.config.Service && j.config.Identifier && j.config.Provider, 'Service/Identifier/Provider config extracted');
    assert.equal(j.retrieval.possible, false, 'the protected payload is runtime-delivered, not retrievable');
    assert.equal(j.references.some((r) => r.kind === 'ui-library'), true, 'loads a cdn.jnkie.com UI library');
    // the analysis must not alter the bytes
    const before = crypto.createHash('sha256').update(src, 'latin1').digest('hex');
    analyzeLoader(src);
    assert.equal(crypto.createHash('sha256').update(src, 'latin1').digest('hex'), before, 'source bytes unchanged');
  });

  test(`supplied sample ${name}: the retrieved payload validates as a Lua script (not an API error)`, (t) => {
    const skip = missing(name);
    if (skip) return t.skip(skip);
    const v = validateContent(read(name), 'text/plain; charset=utf-8');
    assert.equal(v.ok, true);
    assert.equal(v.kind, 'script');
  });
}
