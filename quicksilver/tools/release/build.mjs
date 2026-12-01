// The production build, reproduced and inspected (Prompt XXXV, gate 9).
//
//   node tools/release/build.mjs [--quiet]
//
// QuickSilver has no build step: Vercel deploys the project's files minus .vercelignore, plus the functions in api/. This stages exactly that file
// set into .release/site/ (git-ignored), so it can be inspected and the browser suite can be run against it (QS_E2E_SITE_ROOT=.release/site),
// and checks what a release must and must not contain. Writes .release/build-report.json; exits 1 when a check fails.

import fs from 'node:fs';
import path from 'node:path';
import { root, releaseDir, deploySet, fingerprint, scanSecrets, readJson } from './lib.mjs';

const quiet = process.argv.includes('--quiet');
const site = path.join(releaseDir, 'site');

export function build() {
  const { files, excluded } = deploySet();
  fs.rmSync(site, { recursive: true, force: true });
  for (const f of files) { const to = path.join(site, f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(root, f), to); }
  const checks = [];
  const check = (id, ok, detail) => checks.push({ id, ok: !!ok, detail });
  const has = (f) => files.includes(f);

  // 1. required assets: the page, everything the page loads, and the module graph of the scripts it starts
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const refs = [...html.matchAll(/\b(?:src|href)="([^"#?]+)/g)].map((m) => m[1]).filter((r) => !/^(?:https?:|data:|mailto:|\/\/)/.test(r)).map((r) => r.replace(/^\.?\//, ''));
  const missingRefs = refs.filter((r) => r && !has(r));
  check('page-assets', has('index.html') && !missingRefs.length, missingRefs.length ? `index.html references files not in the build: ${missingRefs.join(', ')}` : `index.html and its ${refs.length} local references`);
  const seen = new Set();
  const missingImports = [];
  const queue = refs.filter((r) => /\.(m?js)$/.test(r));
  while (queue.length) {
    const f = queue.shift();
    if (seen.has(f)) continue;
    seen.add(f);
    if (!has(f)) { missingImports.push(f); continue; }
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    for (const m of text.matchAll(/(?:import|export)\s[^'"`;]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)|new Worker\(\s*new URL\(\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const rel = m[1] || m[2] || m[3];
      queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(f), rel)));
    }
  }
  check('module-graph', !missingImports.length, missingImports.length ? `modules imported but not in the build: ${missingImports.join(', ')}` : `${seen.size} modules reachable from the page, all present`);

  // 2. samples: every indexed sample and every licence the manifest names is present; nothing else sits in the directory
  const manifest = readJson('tools/release/manifest.json');
  const idx = readJson('data/samples/index.json');
  const indexed = new Set(idx.groups.flatMap((g) => (g.items || []).map((e) => `data/samples/${e.file}`)));
  const inDir = files.filter((f) => f.startsWith('data/samples/'));
  const stray = inDir.filter((f) => !indexed.has(f) && f !== 'data/samples/index.json' && !f.startsWith('data/samples/LICENSES/'));
  const missingSamples = [...indexed].filter((f) => !has(f));
  const unknownGroups = idx.groups.map((g) => g.label).filter((l) => !manifest.samples.groups[l]);
  const missingLicences = Object.values(manifest.samples.groups).map((g) => g.licenceFile).filter((l) => l && !has(l));
  check('samples', !stray.length && !missingSamples.length && !unknownGroups.length && !missingLicences.length,
    [stray.length && `not in the index: ${stray.join(', ')}`, missingSamples.length && `indexed but missing: ${missingSamples.join(', ')}`, unknownGroups.length && `groups without provenance in the manifest: ${unknownGroups.join(', ')}`, missingLicences.length && `licence files missing: ${missingLicences.join(', ')}`].filter(Boolean).join('; ') || `${indexed.size} samples in ${idx.groups.length} groups, each group's provenance in the manifest, ${Object.values(manifest.samples.groups).filter((g) => g.licenceFile).length} tool licences shipped`);

  // 3. what must not be there
  const forbidden = [
    [/^api\/_engine\/luraph\/(deobf|notes|fixtures)\//, 'the unlicensed Luraph engine'],
    [/(^|\/)(local|user-local|obfuscated-local)\//, 'material supplied for analysis'],
    [/^(tests|tools|docs|license|node_modules)\//, 'development files'],
    [/\.map$/, 'a source map'],
    [/(^|\/)\.env/, 'an environment file'],
    [/(^|\/)__pycache__\//, 'compiled Python caches'],
    [/\.(pem|key|p12|pfx)$/, 'a key file'],
  ];
  const bad = files.map((f) => [f, (forbidden.find(([re]) => re.test(f)) || [])[1]]).filter(([, why]) => why);
  check('forbidden-files', !bad.length, bad.length ? bad.slice(0, 20).map(([f, w]) => `${f} (${w})`).join(', ') : 'no engine without a licence, supplied material, development file, source map, environment or key file');

  // 4. secrets
  const secrets = scanSecrets(files);
  check('secrets', !secrets.length, secrets.length ? secrets.map((s) => `${s.file}:${s.line} ${s.kind}`).join(', ') : `${files.length} files scanned, no credential pattern`);

  // 5. functions: each one exists and each includeFiles pattern finds files (the patterns are matched against the repository, with node_modules)
  const vc = readJson('vercel.json');
  const fnProblems = [];
  const fnInfo = [];
  for (const [fn, cfg] of Object.entries(vc.functions || {})) {
    if (!has(fn)) fnProblems.push(`${fn} is not in the build`);
    const inc = cfg.includeFiles ? cfg.includeFiles.replace(/^\{|\}$/g, '').split(',') : [];
    for (const pat of inc) {
      const base = pat.replace(/\/\*\*$/, '');
      const exists = fs.existsSync(path.join(root, base));
      const shipped = files.some((f) => f === base || f.startsWith(`${base}/`)) || base.startsWith('node_modules/');
      if (!exists) fnProblems.push(`${fn}: includeFiles ${pat} matches nothing`);
      fnInfo.push(`${fn} ⊃ ${pat}${exists ? '' : ' (missing)'}${!shipped && exists ? ' (excluded by .vercelignore: not deployed)' : ''}`);
    }
  }
  check('functions', !fnProblems.length, fnProblems.length ? fnProblems.join('; ') : `${Object.keys(vc.functions || {}).length} functions present; ${fnInfo.filter((x) => /excluded/.test(x)).join('; ') || 'every include deployed'}`);

  // 6. headers
  const headers = (vc.headers || []).flatMap((h) => h.headers.map((x) => x.key.toLowerCase()));
  const wantHeaders = ['content-security-policy', 'x-content-type-options', 'x-frame-options', 'referrer-policy'];
  const missingHeaders = wantHeaders.filter((x) => !headers.includes(x));
  check('headers', !missingHeaders.length, missingHeaders.length ? `missing: ${missingHeaders.join(', ')}` : wantHeaders.join(', '));

  const bytes = files.reduce((s, f) => s + fs.statSync(path.join(root, f)).size, 0);
  const report = {
    schema: 1, fingerprint: fingerprint(), at: new Date().toISOString(), files: files.length, bytes, excludedCount: excluded.length,
    excludedRoots: Object.entries(excluded.reduce((m, e) => { m[e.rule] = (m[e.rule] || 0) + 1; return m; }, {})).map(([rule, n]) => ({ rule, files: n })),
    checks, ok: checks.every((c) => c.ok), site: path.relative(root, site),
  };
  fs.mkdirSync(releaseDir, { recursive: true });
  fs.writeFileSync(path.join(releaseDir, 'build-report.json'), `${JSON.stringify(report, null, 1)}\n`);
  return report;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const r = build();
  if (!quiet) {
    console.log(`production build ${r.ok ? 'OK' : 'FAILED'}: ${r.files} files, ${(r.bytes / 1024 / 1024).toFixed(1)} MiB, staged in ${r.site} (fingerprint ${r.fingerprint})`);
    for (const c of r.checks) console.log(`  ${c.ok ? 'pass' : 'FAIL'}  ${c.id.padEnd(16)} ${c.detail}`);
    console.log(`  excluded by .vercelignore: ${r.excludedRoots.map((e) => `${e.rule} (${e.files})`).join(', ')}`);
  }
  process.exit(r.ok ? 0 : 1);
}
