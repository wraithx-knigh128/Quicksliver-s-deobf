// Prompt XXXIV: the structured Junkie knowledge base (data/research/junkie-knowledge.json).
//
// The point of a knowledge base is that a later session can rely on it, so the file is held to a contract: every entry says what kind of knowledge it is,
// how well it is established, and where the evidence is; a rule cannot rest on an inference; every repository file it cites exists; and it holds no
// third-party script content, token or identifier.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'data/research/junkie-knowledge.json');
const raw = fs.readFileSync(file, 'utf8');
const kb = JSON.parse(raw);

const KINDS = new Set(['architecture', 'fingerprint', 'rule', 'failure-pattern', 'test-case', 'reference', 'open-question']);
const STATUSES = new Set(['verified', 'documented', 'inferred', 'unverified', 'unknown']);
const EVIDENCE = new Set(['doc', 'observation', 'source', 'test']);

test('the file has a schema, a topic, a date and a how-to-read note that defines every status', () => {
  assert.equal(kb.schema, 1);
  assert.equal(kb.topic, 'junkie');
  assert.match(kb.updated, /^\d{4}-\d{2}-\d{2}$/);
  for (const s of STATUSES) assert.ok(kb.howToRead.includes(s), `howToRead defines "${s}"`);
});

test('every entry has an id, a kind, a status, a title, a claim, evidence, an applicability and a reproducibility', () => {
  const ids = new Set();
  assert.ok(Array.isArray(kb.entries) && kb.entries.length >= 25);
  for (const e of kb.entries) {
    assert.match(e.id, /^[a-z0-9][a-z0-9-]*$/, `id ${e.id}`);
    assert.ok(!ids.has(e.id), `duplicate id ${e.id}`);
    ids.add(e.id);
    assert.ok(KINDS.has(e.kind), `${e.id}: kind ${e.kind}`);
    assert.ok(STATUSES.has(e.status), `${e.id}: status ${e.status}`);
    for (const k of ['title', 'claim', 'applicability']) assert.ok(typeof e[k] === 'string' && e[k].length > 10, `${e.id}: ${k}`);
    assert.ok(Array.isArray(e.evidence) && e.evidence.length >= 1, `${e.id}: evidence`);
    for (const ev of e.evidence) { assert.ok(EVIDENCE.has(ev.type), `${e.id}: evidence type ${ev.type}`); assert.ok(typeof ev.ref === 'string' && ev.ref.length > 3, `${e.id}: evidence ref`); }
    assert.ok(e.reproducible === true || e.reproducible === false || e.reproducible === 'partial', `${e.id}: reproducible`);
  }
});

test('status discipline: rules, fingerprints and test cases are verified; inferred, unverified and unknown entries are never presented as established', () => {
  for (const e of kb.entries) {
    if (['rule', 'fingerprint', 'test-case'].includes(e.kind)) assert.equal(e.status, 'verified', `${e.id}: a ${e.kind} must be verified`);
    if (e.kind === 'open-question') assert.ok(['unknown', 'unverified'].includes(e.status), `${e.id}: an open question is unknown or unverified`);
    if (e.status === 'unknown') assert.equal(e.reproducible, false, `${e.id}: an unknown cannot be reproducible`);
    // a verified or documented entry must point at something that can be checked
    if (e.status === 'verified') assert.ok(e.evidence.some((x) => ['observation', 'test', 'source'].includes(x.type)), `${e.id}: verified needs an observation, a test or a source`);
    if (e.status === 'documented') assert.ok(e.evidence.some((x) => x.type === 'doc'), `${e.id}: documented needs a document`);
  }
});

test('every repository file an entry cites exists', () => {
  const pathLike = /^((?:src|tests|docs|tools|data)\/[\w./-]+\.\w+)/;
  let checked = 0;
  for (const e of kb.entries) for (const ev of e.evidence) {
    const m = ev.ref.match(pathLike);
    if (!m) continue;
    assert.ok(fs.existsSync(path.join(root, m[1])), `${e.id}: ${m[1]} does not exist`);
    checked++;
  }
  assert.ok(checked >= 15, `only ${checked} repository references were checked`);
});

test('the knowledge base holds no third-party script content, token, hash or identifier', () => {
  assert.doesNotMatch(raw, /[0-9a-f]{32,}/i, 'no run of 32 or more hex digits (a token or a content hash)');
  assert.doesNotMatch(raw, /\b(Service|Identifier|Provider)\s*=\s*"/, 'no loader configuration values');
  assert.doesNotMatch(raw, /rbxassetid:\/\/\d+/, 'no asset ids');
  assert.doesNotMatch(raw, /discord\.gg\/\w+/i, 'no invite links');
  // every URL it mentions is a documentation or code-hosting address, never a script download with an identifier
  for (const u of raw.match(/https?:\/\/[^\s"\\]+/g) || []) assert.doesNotMatch(u, /luascripts\/public\/[^<\s]/, `a download address with an identifier: ${u}`);
});

test('the knowledge base records what it does not know: open questions state the smallest artefact that would resolve them', () => {
  const open = kb.entries.filter((e) => e.kind === 'open-question');
  assert.ok(open.length >= 4);
  for (const e of open.filter((x) => x.id !== 'q-per-build-field')) assert.match(e.applicability, /artefact|supplying|supplied|owner/i, `${e.id}: says what would resolve it`);
});
