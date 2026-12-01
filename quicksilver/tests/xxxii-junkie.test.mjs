// Prompt XXXII: the Junkie (jnkie.com) public-source adapter.
//
// Junkie's public script-download endpoint is a documented, credential-free route (docs.jnkie.com/roblox-sdk; endpoint behaviour verified
// 2026-11-30 — see docs/research/junkie.md). These tests cover recognition of the documented loader forms, token extraction/validation,
// canonical URL building, secret redaction, content validation, and the generic loader analyzer's classification of a Junkie loader. No
// network: every fixture is synthetic, and the fetch-path test uses a mock fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeJunkie, extractToken, buildDownloadUrl, validateToken, validateContent, DOWNLOAD_HOST, CDN_HOST } from '../src/loader/junkie.js';
import { analyzeLoader, FETCHABLE_HOSTS } from '../src/loader/analyze.js';
import { ALLOWED_HOSTS } from '../api/_lib/safe-fetch.js';
import { createHandler } from '../api/fetch.js';

const TOKEN = 'a'.repeat(64);
const otherToken = '0123456789abcdef'.repeat(4);   // a synthetic 64-hex token: no supplied token is kept in the repository

const sdkLoader = `local Junkie = loadstring(game:HttpGet("https://jnkie.com/sdk/library.lua"))()
Junkie.script_id = "${TOKEN}"
getgenv().SCRIPT_KEY = "SECRET-KEY-1234"
Junkie.load_script()`;

const urlLoader = `loadstring(game:HttpGet("https://${DOWNLOAD_HOST}/api/v1/luascripts/public/${TOKEN}/download"))()`;

const keyUi = `local J = loadstring(game:HttpGet("https://jnkie.com/sdk/library.lua"))()
J.service = "svc"; J.identifier = "123"; J.provider = "work.ink"
local ok, res = pcall(J.check_key, "USER-KEY-9999")
local link = J.get_key_link()`;

// --- token validation / URL building -----------------------------------------------------------------------------------------------------

test('validateToken accepts documented token shapes and rejects unsafe ones', () => {
  assert.equal(validateToken(TOKEN), true);
  assert.equal(validateToken('abc'), false);                 // too short
  assert.equal(validateToken('abc/def' + 'x'.repeat(8)), false); // slash
  assert.equal(validateToken('a b' + 'c'.repeat(8)), false);  // space
  assert.equal(validateToken('../etcpasswd'), false);         // traversal
  assert.equal(validateToken('x'.repeat(200)), false);        // too long
});

test('buildDownloadUrl builds the canonical URL and refuses a bad token', () => {
  assert.equal(buildDownloadUrl(TOKEN), `https://${DOWNLOAD_HOST}/api/v1/luascripts/public/${TOKEN}/download`);
  assert.throws(() => buildDownloadUrl('../etc'));
  assert.throws(() => buildDownloadUrl('short'));
});

test('extractToken reads a bare token or a download URL/path', () => {
  assert.equal(extractToken(TOKEN), TOKEN);
  assert.equal(extractToken(`https://${DOWNLOAD_HOST}/api/v1/luascripts/public/${TOKEN}/download`), TOKEN);
  assert.equal(extractToken(`/api/v1/luascripts/public/${otherToken}/download`), otherToken);
  assert.equal(extractToken('https://example.com/not-junkie'), null);
  assert.equal(extractToken(''), null);
});

// --- recognition of the documented loader forms ------------------------------------------------------------------------------------------

test('sdk-load_script: token extracted, SCRIPT_KEY redacted, retrieval possible', () => {
  const a = analyzeJunkie(sdkLoader);
  assert.ok(a && a.ok);
  assert.equal(a.sdkLoaded, true);
  assert.equal(a.secretsRedacted, 1);                      // the SCRIPT_KEY literal is not returned
  assert.equal(a.targets.length, 1);
  assert.equal(a.targets[0].token, TOKEN);
  assert.equal(a.targets[0].url, buildDownloadUrl(TOKEN));
  assert.equal(a.retrieval.possible, true);
  assert.equal(a.retrieval.route, 'link-fetcher');
  // the key value never appears anywhere in the returned analysis
  assert.ok(!JSON.stringify(a).includes('SECRET-KEY-1234'));
});

test('download-url: the screenshot form resolves to the same target', () => {
  const a = analyzeJunkie(urlLoader);
  assert.ok(a && a.ok);
  assert.equal(a.targets.length, 1);
  assert.equal(a.targets[0].token, TOKEN);
  assert.equal(a.retrieval.possible, true);
});

test('key-only UI has no retrievable payload (check_key/get_key_link are not retrieval)', () => {
  const a = analyzeJunkie(keyUi);
  assert.ok(a && a.ok);
  assert.equal(a.targets.length, 0);
  assert.equal(a.retrieval.possible, false);
  assert.ok(a.references.some((r) => r.kind === 'key-call'));
  assert.ok(!JSON.stringify(a).includes('USER-KEY-9999'));  // the submitted key is redacted
});

test('a script that merely mentions jnkie but has no loader structure is not a Junkie loader', () => {
  assert.equal(analyzeJunkie('-- uses jnkie.com for keys\nprint("hello")'), null);
  assert.equal(analyzeJunkie('local x = 1'), null);
});

test('a token with an unsafe shape in the URL is not turned into a target', () => {
  // the regex only matches a safe token charset, so a path with "../" never becomes a download URL
  const a = analyzeJunkie('loadstring(game:HttpGet("https://api.jnkie.com/api/v1/luascripts/public/../../etc/download"))()');
  assert.ok(a === null || a.targets.length === 0);
});

// --- content validation ------------------------------------------------------------------------------------------------------------------

test('validateContent rejects the documented JSON error and accepts a script', () => {
  const err = '{"error":{"code":"script_not_found","message":"errors:script_not_found"}}';
  const v1 = validateContent(err, 'application/json; charset=utf-8');
  assert.equal(v1.ok, false);
  assert.equal(v1.kind, 'api-error');
  assert.match(v1.reason, /script_not_found/);

  const v2 = validateContent('local a = 1\nprint(a)\n', 'text/plain');
  assert.equal(v2.ok, true);
  assert.equal(v2.kind, 'script');

  assert.equal(validateContent('<!DOCTYPE html><html></html>').kind, 'html');
  assert.equal(validateContent('').ok, false);
  assert.equal(validateContent('\x1bLua compiled').kind, 'bytecode');
});

// --- generic loader analyzer -------------------------------------------------------------------------------------------------------------

test('analyzeLoader recognises a Junkie download loader as public (case 2) and fetchable', () => {
  const a = analyzeLoader(urlLoader);
  assert.equal(a.isLoader, true);
  assert.equal(a.case.id, 'public');
  assert.ok(a.families.some((f) => f.id === 'junkie'));
  assert.equal(a.requests[0].family, 'junkie');
  assert.equal(a.requests[0].retrieval.possible, true);
});

test('the Junkie hosts are on both the page-side and server fetch lists', () => {
  assert.ok(FETCHABLE_HOSTS.has('api.jnkie.com') && FETCHABLE_HOSTS.has('cdn.jnkie.com'));
  assert.ok(ALLOWED_HOSTS.has('api.jnkie.com') && ALLOWED_HOSTS.has('cdn.jnkie.com'));
});

// --- the fetch endpoint, with a mock fetch (302 -> 200 Lua; and the 404 JSON error) -------------------------------------------------------

function mockFetch(map) {
  return async (url) => {
    const r = map[url];
    if (!r) return { ok: false, status: 404, headers: new Map([['content-type', 'application/json']]), body: null };
    const headers = new Map(Object.entries(r.headers || {}));
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: { get: (k) => headers.get(k.toLowerCase()) ?? null },
      body: r.body == null ? null : readable(r.body),
    };
  };
}
function readable(str) {
  const bytes = new TextEncoder().encode(str);
  let sent = false;
  return { getReader: () => ({ read: async () => (sent ? { done: true } : ((sent = true), { done: false, value: bytes })) }) };
}
function runHandler(handler, url) {
  return new Promise((resolve) => {
    const req = { method: 'GET', url: `/api/fetch?url=${encodeURIComponent(url)}`, headers: { 'sec-fetch-site': 'same-origin' }, query: { url } };
    const chunks = [];
    const res = {
      statusCode: 200, _headers: {},
      setHeader(k, v) { this._headers[k.toLowerCase()] = v; },
      end(b) { if (b) chunks.push(b); resolve({ status: this.statusCode, headers: this._headers, body: Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(String(c))))).toString('utf8') }); },
    };
    handler(req, res);
  });
}

test('fetch follows the 302 to the CDN and returns the script bytes', async () => {
  const dl = `https://${DOWNLOAD_HOST}/api/v1/luascripts/public/${TOKEN}/download`;
  const cdn = `https://${CDN_HOST}/${'f'.repeat(64)}.lua`;
  const body = 'local a = 1\nprint(a)\n';
  const handler = createHandler({ fetchImpl: mockFetch({
    [dl]: { status: 302, headers: { location: cdn } },
    [cdn]: { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(new TextEncoder().encode(body).length) }, body },
  }) });
  const r = await runHandler(handler, dl);
  assert.equal(r.status, 200);
  assert.equal(r.body, body);
});

test('fetch rejects a JSON API-error body from the download endpoint', async () => {
  const dl = `https://${DOWNLOAD_HOST}/api/v1/luascripts/public/${TOKEN}/download`;
  const errBody = '{"error":{"code":"script_not_found","message":"errors:script_not_found"}}';
  // simulate a 2xx that nonetheless carries the JSON error (defence-in-depth: a real 404 is already refused by safeGet)
  const handler = createHandler({ fetchImpl: mockFetch({
    [dl]: { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': String(errBody.length) }, body: errBody },
  }) });
  const r = await runHandler(handler, dl);
  assert.equal(r.status, 404);
  assert.match(r.body, /script_not_found/);
});
