// The twelve release gates (Prompt XXXV; docs/RELEASE.md). Exit 0 only when every gate passes on THIS tree.
//
//   node tools/release/gates.mjs [--json] [--skip-audit]
//
// A gate that could not be evaluated is "not run", which is not a pass. Suite logs (gates 6-8) count only when they were written for the current
// fingerprint by tools/release/verify.sh, so a green log from an earlier tree never passes a gate.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { root, releaseDir, fingerprint, readJson, deploySet } from './lib.mjs';
import { build } from './build.mjs';

const asJson = process.argv.includes('--json');
const skipAudit = process.argv.includes('--skip-audit');

export async function evaluate() {
  const fp = fingerprint();
  const logs = path.join(releaseDir, 'logs', fp);
  const gates = [];
  const gate = (n, name, status, evidence) => gates.push({ n, name, status, evidence });
  const manifest = readJson('tools/release/manifest.json');
  const b = build();
  const byId = Object.fromEntries(b.checks.map((c) => [c.id, c]));
  const { files } = deploySet();

  // 1 licences of distributed engines
  {
    const dirs = [...new Set(files.filter((f) => f.startsWith('api/_engine/')).map((f) => f.split('/').slice(0, 3).join('/')))];
    const problems = [];
    for (const d of dirs) {
      const e = manifest.engines.find((x) => x.path === d);
      const own = files.filter((f) => f.startsWith(`${d}/`)).every((f) => manifest.ownAdapters.some((a) => a.path === f));
      if (!e && !own) problems.push(`${d} is distributed but not cleared in the manifest`);
      else if (e && !files.includes(e.licenceFile)) problems.push(`${d}: licence file ${e.licenceFile} is not distributed`);
      else if (e && !(e.verified && e.upstream && e.evidence)) problems.push(`${d}: no verified upstream evidence`);
    }
    for (const nd of manifest.notDistributed) if (files.some((f) => f === nd.path || f.startsWith(`${nd.path}/`))) problems.push(`${nd.path} is in the deploy set (${nd.reason})`);
    gate(1, 'Licence clearance for every distributed third-party engine', problems.length ? 'fail' : 'pass',
      problems.length ? problems.join('; ') : `${manifest.engines.map((e) => `${e.path} (${e.licence}, verified ${e.verified})`).join('; ')}; not distributed: ${manifest.notDistributed.filter((x) => x.path.startsWith('api/')).map((x) => x.path).join(', ')}`);
  }
  // 2 authorised test material
  gate(2, 'Authorised test material only in public distribution', byId.samples.ok && byId['forbidden-files'].ok ? 'pass' : 'fail', `${byId.samples.detail}; ${byId['forbidden-files'].detail}`);
  // 3 secrets
  gate(3, 'No exposed secrets or credentials', byId.secrets.ok ? 'pass' : 'fail', byId.secrets.detail);
  // 4 vulnerabilities
  {
    const open = manifest.securityFindings.filter((f) => f.status === 'open' && ['critical', 'high'].includes(f.severity));
    let audit = null;
    if (!skipAudit) {
      try {
        const out = execFileSync('npm', ['audit', '--json'], { cwd: root, timeout: 120_000, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
        audit = JSON.parse(out).metadata.vulnerabilities;
      } catch (e) {
        try { audit = JSON.parse(String(e.stdout || '')).metadata.vulnerabilities; } catch { audit = null; }
      }
    }
    const status = !audit ? 'not-run' : audit.high || audit.critical || open.length ? 'fail' : 'pass';
    gate(4, 'No unresolved critical security vulnerabilities', status,
      `${audit ? `npm audit: ${audit.critical} critical, ${audit.high} high, ${audit.moderate} moderate, ${audit.low} low` : 'npm audit could not be run'}; audit findings: ${manifest.securityFindings.map((f) => `${f.id} ${f.severity} ${f.status}`).join(', ')}`);
  }
  // 5 classification invariants
  {
    const { classifyOutcome, validationStageStatus, deliveryStageStatus, OUTCOMES } = await import('../../src/validate/outcome.js');
    const lua = { kind: 'lua', parses: true };
    const cases = {
      unavailable: classifyOutcome({ retrieval: { status: 'not-found', reason: 'HTTP 404' } }),
      notInFile: classifyOutcome({ input: lua, remote: { only: true, notInFile: true, places: [], why: 'not in the file' }, recovery: { output: 'x()', parses: true } }),
      auth: classifyOutcome({ retrieval: { status: 'unauthorized' } }),
      unverified: classifyOutcome({ input: lua, obfuscated: true, recovery: { output: 'print(1)', parses: true, residual: [], unresolved: 0, level: 'high' } }),
      noparse: classifyOutcome({ input: lua, obfuscated: true, recovery: { output: 'x(', parses: false } }),
      validated: classifyOutcome({ input: lua, obfuscated: true, recovery: { output: 'print(1)', parses: true, residual: [], unresolved: 0, level: 'high' }, behaviour: { verdict: 'identical', against: 'original', coverage: 1 } }),
    };
    const v = [];
    for (const [k, r] of Object.entries(cases)) if (r.success !== (r.outcome === 'validated')) v.push(`${k}: success=${r.success} for ${r.outcome}`);
    for (const k of ['unavailable', 'notInFile', 'auth']) {
      const r = cases[k];
      if (validationStageStatus(r) === 'failed' || deliveryStageStatus(r, false) === 'failed') v.push(`${k}: a stage reads "failed" for ${r.outcome}`);
      if (r.facets.failed.value === true) v.push(`${k}: "Reconstruction failed" for ${r.outcome}`);
    }
    if (validationStageStatus(cases.unverified) === 'done' || deliveryStageStatus(cases.unverified, true) === 'done') v.push('an unverified result reads "done"');
    if (validationStageStatus(cases.noparse) !== 'failed' || cases.noparse.facets.failed.value !== true) v.push('a reconstruction whose output does not parse is not reported as failed');
    if (validationStageStatus(cases.validated) !== 'done') v.push('a validated result does not read "done"');
    if (Object.keys(OUTCOMES).length < 8) v.push('outcome classes missing');
    gate(5, 'Correct result classification', v.length ? 'fail' : 'pass', v.length ? v.join('; ') : `${Object.keys(cases).length} cases: unavailable/not-in-file/unauthorised never "failed"; unverified never "done"; success only when validated`);
  }
  // 6-8 suite logs for this fingerprint
  const logGate = (n, name, entries) => {
    const parts = [];
    let status = 'pass';
    for (const [file, label] of entries) {
      const p = path.join(logs, file);
      if (!fs.existsSync(p)) { status = status === 'fail' ? 'fail' : 'not-run'; parts.push(`${label}: no log for this tree`); continue; }
      const t = fs.readFileSync(p, 'utf8');
      const exit = (t.match(/^exit (\d+)$/m) || [])[1];
      const tap = t.match(/^# tests (\d+)[\s\S]*?^# pass (\d+)[\s\S]*?^# fail (\d+)(?:[\s\S]*?^# skipped (\d+))?/m);
      const differ = t.match(/(\d+) fixture\(s\) (?:checked|re-measured)[^;]*; (\d+) differ/);
      const ok = exit === '0' && (!tap || tap[3] === '0') && (!differ || differ[2] === '0');
      if (!ok) status = 'fail';
      parts.push(`${label}: ${tap ? `${tap[1]} tests, ${tap[2]} pass, ${tap[3]} fail${tap[4] ? `, ${tap[4]} skipped` : ''}` : differ ? `${differ[1]} checked, ${differ[2]} differ` : ''} (exit ${exit ?? '?'})`);
    }
    gate(n, name, status, parts.join('; '));
  };
  logGate(6, 'Passing unit tests', [['unit.log', 'npm test']]);
  logGate(7, 'Passing browser tests', [['e2e.log', 'browser suite (development tree)'], ['e2e-prod.log', 'browser suite (staged production set)']]);
  logGate(8, 'Passing regression checks', [['records.log', 'per-fixture records'], ['bench.log', 'differential benchmark']]);
  // 9 build
  gate(9, 'Successful production build', b.ok ? 'pass' : 'fail', `${b.files} files, ${(b.bytes / 1048576).toFixed(1)} MiB; ${b.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`).join('; ') || b.checks.map((c) => c.id).join(', ') + ' pass'}`);
  // 10 environment configuration
  {
    const doc = fs.readFileSync(path.join(root, 'docs/RELEASE.md'), 'utf8');
    const read = new Set();
    for (const f of files.filter((x) => /^api\/.*\.(js|py)$/.test(x) || x === 'src/license/config.js')) {
      const t = fs.readFileSync(path.join(root, f), 'utf8');
      for (const m of t.matchAll(/(?:process\.env|env)\.([A-Z][A-Z0-9_]+)|environ\.get\("([A-Z][A-Z0-9_]+)"/g)) read.add(m[1] || m[2]);
    }
    const ignore = new Set(['NODE_ENV', 'PATH', 'HOME', 'VERCEL', 'VERCEL_ENV', 'VERCEL_URL', 'DEOBF_BIN_DIR', 'LANG', 'PYTHONIOENCODING']);
    const undocumented = [...read].filter((x) => !ignore.has(x) && !doc.includes(x));
    const problems = [byId.functions.ok ? null : byId.functions.detail, byId.headers.ok ? null : byId.headers.detail, undocumented.length ? `read but not documented in docs/RELEASE.md: ${undocumented.join(', ')}` : null].filter(Boolean);
    gate(10, 'Verified environment configuration', problems.length ? 'fail' : 'pass', problems.length ? problems.join('; ') : `vercel.json functions and includes resolve; security headers set; ${read.size} environment variables read by the server, all documented`);
  }
  // 11 error handling (in-process; no network)
  {
    const problems = [];
    const call = async (mod, opts, req) => {
      const { createHandler } = await import(`../../api/${mod}`);
      const h = createHandler({ ...opts, fetchImpl: async () => { throw new Error('no network in the gate'); } });
      const res = { statusCode: 200, headers: {}, body: '', setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, writeHead(s, hd) { this.statusCode = s; Object.assign(this.headers, hd || {}); }, end(b) { this.body = b ? String(b) : ''; } };
      const chunks = req.body ? [Buffer.from(req.body)] : [];
      const r = Object.assign((async function* () { for (const c of chunks) yield c; })(), { method: req.method, url: req.url, headers: req.headers || {}, query: req.query, socket: { remoteAddress: '127.0.0.1' } });
      await h(r, res);
      return res;
    };
    const expect = async (label, mod, opts, req, status) => {
      try {
        const res = await call(mod, opts, req);
        const ok = (Array.isArray(status) ? status.includes(res.statusCode) : res.statusCode === status);
        let body = null; try { body = JSON.parse(res.body); } catch { /* not JSON */ }
        if (!ok) problems.push(`${label}: HTTP ${res.statusCode}, expected ${status}`);
        else if (res.statusCode >= 400 && !body) problems.push(`${label}: error body is not JSON`);
        else if (/\bat .*\.(m?js|py):\d+/.test(res.body)) problems.push(`${label}: the body carries a stack trace`);
      } catch (e) { problems.push(`${label}: threw ${e.message}`); }
    };
    await expect('fetch: POST', 'fetch.js', { env: {} }, { method: 'POST', url: '/api/fetch' }, 405);
    await expect('fetch: not a link', 'fetch.js', { env: {} }, { method: 'GET', url: '/api/fetch?url=nonsense' }, 400);
    await expect('fetch: host not allowed', 'fetch.js', { env: {} }, { method: 'GET', url: '/api/fetch?url=https://169.254.169.254/latest' }, 400);
    await expect('fetch: upstream unreachable', 'fetch.js', { env: {} }, { method: 'GET', url: '/api/fetch?url=https://raw.githubusercontent.com/a/b/main/x.lua' }, 502);
    await expect('engine: GET capabilities', 'engine.js', { env: {} }, { method: 'GET', url: '/api/engine' }, 200);
    await expect('engine: malformed body', 'engine.js', { env: {} }, { method: 'POST', url: '/api/engine', headers: { 'content-type': 'application/json' }, body: '{not json' }, [400, 402, 403, 413]);
    await expect('github: not a GitHub link', 'github.js', { env: {} }, { method: 'POST', url: '/api/github', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://example.com/x' }) }, [400, 422]);
    await expect('retrieve: off by default', 'retrieve.js', { env: {} }, { method: 'POST', url: '/api/retrieve', headers: { 'content-type': 'application/json' }, body: '{}' }, [400, 403, 404, 501, 503]);   // 501 is the project's 'not configured on this deployment'
    await expect('license: wrong method', 'license.js', { env: {} }, { method: 'POST', url: '/api/license' }, 405);
    gate(11, 'Working error handling', problems.length ? 'fail' : 'pass', problems.length ? problems.join('; ') : '9 refused or malformed requests across 5 endpoints: each answered with the expected status and a JSON body, no stack trace');
  }
  // 12 rollback documented
  {
    const doc = fs.readFileSync(path.join(root, 'docs/RELEASE.md'), 'utf8');
    const sec = doc.split(/^## /m).find((s) => s.startsWith('Rollback'));
    gate(12, 'Documented rollback procedure', sec && /Instant rollback/i.test(sec) && /revert/.test(sec) ? 'pass' : 'fail', sec ? 'docs/RELEASE.md: instant rollback, feature switches, fix forward, recording' : 'docs/RELEASE.md has no Rollback section');
  }
  return { fingerprint: fp, at: new Date().toISOString(), gates, ok: gates.every((g) => g.status === 'pass') };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const r = await evaluate();
  fs.mkdirSync(releaseDir, { recursive: true });
  fs.writeFileSync(path.join(releaseDir, 'gates.json'), `${JSON.stringify(r, null, 1)}\n`);
  if (asJson) console.log(JSON.stringify(r, null, 1));
  else {
    console.log(`release gates for tree ${r.fingerprint}: ${r.ok ? 'ALL PASS' : 'NOT READY'}`);
    for (const g of r.gates) console.log(`  ${String(g.n).padStart(2)} ${g.status.toUpperCase().padEnd(8)} ${g.name}\n             ${g.evidence}`);
  }
  process.exit(r.ok ? 0 : 1);
}
