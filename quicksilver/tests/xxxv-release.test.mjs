// Prompt XXXV: release integrity. The unlicensed engine is not distributed and says so; samples carry their provenance and licences; the
// stage statuses say what happened (unavailable and unverified are not failed and not done); the link fetcher is rate limited; the release
// build and gates work on the real tree.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classifyOutcome, validationStageStatus, deliveryStageStatus, STAGE_STATUS, FACETS } from '../src/validate/outcome.js';
import { createHandler as fetchHandler } from '../api/fetch.js';
import { vercelIgnore, scanSecrets } from '../tools/release/lib.mjs';
import { stageCounts } from '../src/app/deob-page.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const hasPython = spawnSync('python3', ['-V']).status === 0;
const lua = { kind: 'lua', parses: true };

// ---- 1. the Luraph engine is not distributed ---------------------------------------------------------------------------------------------

test('licence: the Luraph engine files are not tracked, are ignored, and are excluded from deployments', () => {
  const tracked = execFileSync('git', ['ls-files', 'api/_engine/luraph'], { cwd: root }).toString().trim().split('\n').filter(Boolean);
  assert.deepEqual(tracked.sort(), ['api/_engine/luraph/NOTICE.md', 'api/_engine/luraph/service.py'], 'only QuickSilver’s adapter and the notice are tracked');
  const ig = vercelIgnore();
  for (const d of ['deobf/deob.py', 'notes/LURAPH.md', 'fixtures/001_vm_like_dispatch.lua']) {
    assert.ok(ig.ignored(`api/_engine/luraph/${d}`), `${d} is excluded from deployments`);
    const r = spawnSync('git', ['check-ignore', '-q', `api/_engine/luraph/${d}`], { cwd: root });
    assert.equal(r.status, 0, `${d} is git-ignored`);
  }
  const notice = fs.readFileSync(path.join(root, 'api/_engine/luraph/NOTICE.md'), 'utf8');
  assert.match(notice, /no grant found — not distributed/);
  assert.match(notice, /A public repository is not permission/);
});

test('licence: the restore script refuses to run without the explicit acknowledgement', () => {
  const r = spawnSync('sh', [path.join(root, 'tools/engines/restore-luraph.sh')], { cwd: root });
  assert.equal(r.status, 2);
  assert.match(r.stdout.toString(), /no licence grant/);
});

async function serveReconstruct(env) {
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const child = spawn('python3', ['-I', path.join(root, 'api/reconstruct.py'), '--serve', String(port)], { stdio: 'ignore', env: { PATH: process.env.PATH, ...env } });
  for (let i = 0; i < 60; i++) {
    const up = await new Promise((r) => { const q = http.get({ host: '127.0.0.1', port, path: '/api/reconstruct' }, (x) => { x.resume(); r(true); }); q.on('error', () => r(false)); });
    if (up) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const req = (method, p, body) => new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const q = http.request({ host: '127.0.0.1', port, path: p, method, headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
    });
    q.on('error', reject); if (data) q.write(data); q.end();
  });
  return { req, stop: () => child.kill() };
}

test('licence: without the engine, the endpoint reports "not installed" with the reason and runs nothing', { skip: hasPython ? false : 'python3 is not available', timeout: 60_000 }, async () => {
  const s = await serveReconstruct({ QS_LURAPH_ENGINE_DIR: path.join(root, 'no-such-engine-dir') });
  try {
    const check = await s.req('GET', '/api/reconstruct?check=1');
    assert.equal(check.status, 200);
    assert.equal(check.body.installed, false);
    assert.deepEqual(check.body.capabilities.engine.missing, ['deob.py', 'cli.py', 'bin/luau', 'bin/luau-ast']);
    assert.equal(check.body.selfTest.ran, false);
    const post = await s.req('POST', '/api/reconstruct', { source_b64: Buffer.from('print(1)').toString('base64'), attest: true });
    assert.equal(post.status, 503);
    assert.equal(post.body.error.code, 'engine_not_installed');
    assert.match(post.body.error.message, /without a licence grant/);
  } finally { s.stop(); }
});

// ---- 2. samples -------------------------------------------------------------------------------------------------------------------------

test('samples: every file is indexed under a group whose provenance the release manifest records, and the tools’ licences ship with them', () => {
  const idx = JSON.parse(fs.readFileSync(path.join(root, 'data/samples/index.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'tools/release/manifest.json'), 'utf8'));
  const indexed = new Set(idx.groups.flatMap((g) => g.items.map((e) => e.file)));
  const onDisk = fs.readdirSync(path.join(root, 'data/samples')).filter((f) => f.endsWith('.lua'));
  assert.deepEqual(onDisk.sort(), [...indexed].sort());
  for (const g of idx.groups) assert.ok(manifest.samples.groups[g.label], `provenance recorded for "${g.label}"`);
  for (const g of Object.values(manifest.samples.groups)) if (g.licenceFile) assert.ok(fs.existsSync(path.join(root, g.licenceFile)), g.licenceFile);
  // the constructed "credited" example uses placeholders, not a handle or invite code that could belong to someone
  const credited = fs.readFileSync(path.join(root, 'data/samples/origin__patchwork_credited.lua'), 'utf8');
  assert.match(credited, /ExampleAuthor/);
  assert.match(credited, /discord\.gg\/example-invite/);
  for (const g of idx.groups) for (const e of g.items) {
    const bytes = fs.readFileSync(path.join(root, 'data/samples', e.file));
    assert.equal(bytes.length, e.bytes, `${e.file}: size recorded`);
  }
});

// ---- 3. stage statuses and facets -------------------------------------------------------------------------------------------------------

test('statuses: an unavailable payload is "unavailable" at validation and delivery, never "failed"; and it is not a failed reconstruction', () => {
  for (const ev of [{ retrieval: { status: 'not-found', reason: 'HTTP 404' } }, { retrieval: { status: 'no-route' } }, { retrieval: { status: 'unauthorized' } },
    { input: lua, remote: { only: true, notInFile: true, places: [], why: 'The program is held by the service.' }, recovery: { output: 'x()', parses: true } }]) {
    const r = classifyOutcome(ev);
    assert.ok(['payload-unavailable', 'authorization-unavailable'].includes(r.outcome));
    assert.equal(validationStageStatus(r), 'unavailable');
    assert.equal(deliveryStageStatus(r, false), 'unavailable');
    assert.equal(deliveryStageStatus(r, true), 'unavailable', 'what is delivered is not the payload');
    assert.equal(r.facets.unavailable.value, true);
    assert.notEqual(r.facets.failed.value, true);
    assert.equal(r.success, false);
  }
});

test('statuses: unverified is its own status; syntax failure and empty reconstruction are failures; partial is a warning; validated is done', () => {
  const unverified = classifyOutcome({ input: lua, obfuscated: true, recovery: { output: 'print(1)', parses: true, residual: [], unresolved: 0, level: 'high' } });
  assert.equal(unverified.outcome, 'syntax-valid-unverified');
  assert.equal(validationStageStatus(unverified), 'unverified');
  assert.equal(deliveryStageStatus(unverified, true), 'unverified');
  assert.equal(unverified.success, false);
  const noparse = classifyOutcome({ input: lua, obfuscated: true, recovery: { output: 'x(', parses: false } });
  assert.equal(validationStageStatus(noparse), 'failed');
  assert.equal(noparse.facets.failed.value, true);
  assert.equal(noparse.facets.syntaxValid.value, false);
  assert.match(noparse.facets.syntaxValid.why, /syntax validation failed/);
  const nothing = classifyOutcome({ input: lua, obfuscated: true, recovery: { output: null, error: 'boom' } });
  assert.equal(validationStageStatus(nothing), 'skipped', 'nothing to validate');
  assert.equal(deliveryStageStatus(nothing, false), 'failed', 'a reconstruction ran and produced nothing');
  assert.equal(nothing.facets.attempted.value, true);
  const stillProtected = classifyOutcome({ input: lua, obfuscated: true, architecture: 'Example VM', recovery: { output: 'x()', parses: true, level: 'minimal' } });
  assert.equal(stillProtected.outcome, 'not-deobfuscated');
  assert.equal(stillProtected.facets.unsupported.value, true);
  assert.equal(validationStageStatus(stillProtected), 'warn');
  const partial = classifyOutcome({ input: lua, obfuscated: true, recovery: { output: 'x()', parses: true, residual: ['vm'], unresolved: 1, level: 'medium' } });
  assert.equal(validationStageStatus(partial), 'warn');
  assert.equal(partial.facets.incomplete.value, true);
  const validated = classifyOutcome({ input: lua, obfuscated: true, recovery: { output: 'print(1)', parses: true, residual: [], unresolved: 0, level: 'high' }, behaviour: { verdict: 'identical', against: 'original', coverage: 1 } });
  assert.equal(validationStageStatus(validated), 'done');
  assert.equal(deliveryStageStatus(validated, true), 'done');
  const unsupported = classifyOutcome({ input: { kind: 'luau-bytecode', error: 'Luau bytecode' } });
  assert.equal(unsupported.facets.unsupported.value, true);
  assert.equal(unsupported.facets.attempted.value, false);
  assert.equal(validationStageStatus(unsupported), 'skipped');
  // every status the pipeline can show has a definition, and every facet a label
  for (const s of ['done', 'warn', 'unverified', 'unavailable', 'skipped', 'failed']) assert.ok(STAGE_STATUS[s]);
  for (const k of ['unavailable', 'attempted', 'incomplete', 'unsupported', 'failed']) assert.ok(FACETS[k]);
  assert.equal(FACETS.failed, 'Reconstruction failed');
});

test('statuses: the page’s stage summary names unavailable and unverified separately', () => {
  const stages = [{ status: 'done' }, { status: 'done' }, { status: 'unverified' }, { status: 'unavailable' }, { status: 'skipped' }];
  assert.equal(stageCounts(stages), '2 done, 1 unverified, 1 unavailable, 1 skipped (of 5)');
  assert.doesNotMatch(stageCounts(stages), /failed/);
});

// ---- 4. the link fetcher's rate limit -------------------------------------------------------------------------------------------------

test('fetch: a client over its per-minute limit gets 429 without reaching the site; other clients are not affected; the table is bounded', async () => {
  let upstream = 0;
  let t = 1_000;
  const h = fetchHandler({ env: { QS_FETCH_RPM: '3' }, now: () => t, fetchImpl: async () => { upstream++; return new Response('print(1)', { status: 200, headers: { 'content-type': 'text/plain' } }); } });
  const call = async (ip) => { const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; } }; await h({ method: 'GET', url: '/api/fetch?url=https://raw.githubusercontent.com/a/b/main/x.lua', headers: { 'x-forwarded-for': ip } }, res); return res; };
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await call('10.0.0.1')).statusCode);
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
  assert.equal(upstream, 3, 'refused requests never reach the site');
  assert.equal((await call('10.0.0.2')).statusCode, 200);
  t += 61_000;
  assert.equal((await call('10.0.0.1')).statusCode, 200, 'the window moves on');
  const limited = await call('10.0.0.1'); await call('10.0.0.1'); const over = await call('10.0.0.1');
  assert.equal(limited.statusCode, 200);
  assert.equal(over.statusCode, 429);
  assert.equal(over.headers['Retry-After'], '30');
});

// ---- 5. release tooling ---------------------------------------------------------------------------------------------------------------

test('release: the .vercelignore matcher follows anchored paths and basename globs', () => {
  const ig = vercelIgnore('/tests\n*.log\n/data/research/experiments.jsonl\n# comment\n');
  assert.ok(ig.ignored('tests/a.mjs'));
  assert.ok(ig.ignored('tests'));
  assert.ok(!ig.ignored('src/tests.js'));
  assert.ok(!ig.ignored('src/tests/x.js'), 'anchored: only the top-level directory');
  assert.ok(ig.ignored('a/b/run.log'));
  assert.ok(ig.ignored('data/research/experiments.jsonl'));
  assert.ok(!ig.ignored('data/research/experiments.json'));
});

test('release: the secret scan finds credentials by pattern and reports the place, never the value', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-release-test-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), `const k = "${'sk-ant-'}${'x'.repeat(30)}";\n`);
    fs.writeFileSync(path.join(dir, 'b.js'), 'const fine = "nothing here";\n');
    const hits = scanSecrets(['a.js', 'b.js'], dir);
    assert.deepEqual(hits, [{ file: 'a.js', kind: 'Anthropic API key', line: 1 }]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('release: the production build of this tree passes its own checks', { timeout: 120_000 }, async () => {
  const { build } = await import('../tools/release/build.mjs');
  const r = build();
  for (const c of r.checks) assert.ok(c.ok, `${c.id}: ${c.detail}`);
  assert.ok(fs.existsSync(path.join(root, '.release/site/index.html')));
  assert.ok(!fs.existsSync(path.join(root, '.release/site/api/_engine/luraph/deobf')), 'the engine is not in the build');
  assert.ok(!fs.existsSync(path.join(root, '.release/site/tests')), 'tests are not in the build');
  assert.ok(fs.existsSync(path.join(root, '.release/site/data/samples/LICENSES/hercules-Apache-2.0.txt')));
});
