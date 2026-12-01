// Shared pieces of the release tooling (Prompt XXXV): which files a deployment contains, and a fingerprint of the tree that a suite's log is tied to.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const releaseDir = path.join(root, '.release');

/** Every file the next commit would contain (tracked, plus untracked files that are not ignored), relative to the project root. */
export function candidateFiles() {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
  return [...new Set(out.split('\0').filter(Boolean))].filter((f) => fs.existsSync(path.join(root, f)) && fs.statSync(path.join(root, f)).isFile()).sort();
}

/** The patterns of .vercelignore as predicates over a project-relative path (the subset of gitignore syntax the file uses: anchored paths and basename globs). */
export function vercelIgnore(text = fs.readFileSync(path.join(root, '.vercelignore'), 'utf8')) {
  const rules = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('!')) throw new Error(`.vercelignore negation is not handled by the release tooling: ${line}`);
    const glob = (g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);
    if (line.startsWith('/')) {
      const p = line.slice(1).replace(/\/$/, '');
      const re = glob(p);
      rules.push({ line, test: (f) => re.test(f) || f.split('/').some((_, i, a) => re.test(a.slice(0, i + 1).join('/'))) });
    } else {
      const re = glob(line.replace(/\/$/, ''));
      rules.push({ line, test: (f) => f.split('/').some((seg) => re.test(seg)) });
    }
  }
  return { rules, ignored: (f) => rules.some((r) => r.test(f)), why: (f) => (rules.find((r) => r.test(f)) || {}).line || null };
}

/** The static files of a deployment: the candidate files minus .vercelignore. */
export function deploySet() {
  const ig = vercelIgnore();
  const all = candidateFiles();
  return { files: all.filter((f) => !ig.ignored(f)), excluded: all.filter((f) => ig.ignored(f)).map((f) => ({ file: f, rule: ig.why(f) })), ignore: ig };
}

/** A hash of every file that can change behaviour (documentation and the release directory excluded): a suite's log counts only for this fingerprint. */
export function fingerprint(files = candidateFiles()) {
  const h = crypto.createHash('sha256');
  for (const f of files) {
    if (f.startsWith('docs/') || f.endsWith('.md') || f.startsWith('.release/')) continue;
    h.update(f); h.update('\0'); h.update(fs.readFileSync(path.join(root, f))); h.update('\0');
  }
  return h.digest('hex').slice(0, 16);
}

/** Patterns of credentials. A match is reported with its file and line, never with the value. */
export const SECRET_PATTERNS = [
  ['Anthropic API key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI-style key', /\bsk-[A-Za-z0-9]{32,}\b/],
  ['GitHub token', /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{36}\b|github_pat_[A-Za-z0-9_]{40,}/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Slack token', /\bxox[abposr]-[0-9A-Za-z-]{20,}/],
  ['private key block', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/],
  ['JWK private member', /"d"\s*:\s*"[A-Za-z0-9_-]{40,}"/],
  ['Vercel token', /\bvercel_[A-Za-z0-9]{24,}\b/i],
];

export function scanSecrets(files, base = root) {
  const hits = [];
  for (const f of files) {
    const p = path.join(base, f);
    const st = fs.statSync(p);
    if (st.size > 8 * 1024 * 1024) continue;
    const buf = fs.readFileSync(p);
    if (buf.includes(0) && !/\.(json|js|mjs|lua|txt|md|html|css|py)$/.test(f)) continue;     // binary (images, fonts): no text secrets
    const text = buf.toString('latin1');
    for (const [kind, re] of SECRET_PATTERNS) {
      const m = re.exec(text);
      if (m) hits.push({ file: f, kind, line: text.slice(0, m.index).split('\n').length });
    }
  }
  return hits;
}

export const readJson = (p) => JSON.parse(fs.readFileSync(path.isAbsolute(p) ? p : path.join(root, p), 'utf8'));
