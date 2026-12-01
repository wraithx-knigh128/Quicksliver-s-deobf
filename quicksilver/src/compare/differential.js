// Differential comparison of a reconstruction against a reference, with the differences named.
//
// src/core/metrics.js scores a result (structure F1, semantic fidelity, residual indicators). A score says how far two programs are; it does not
// say *what* is different, or whether the difference matters. This module does the second job: given a reference (the authorised original, or any
// other result being compared) and a candidate (QuickSilver's output, or another tool's), it lists
//
//   functions     functions of the reference with no counterpart in the candidate, and the reverse, by a name-independent signature
//   calls         calls to globals (the program's observable operations) missing or added, and whether they happen in the same order
//   strings       string values missing or added (an unresolved string shows up as a value the candidate does not have)
//   numbers       numeric constants missing or added, compared by value (0x10 and 16 are the same constant)
//   control flow  counts of if / while / repeat / for / return / break / goto (a flattened or state-machine rewrite changes them)
//   wrappers      indirection the candidate carries that the reference does not: immediately-invoked functions, loadstring layers, bit32 identity
//                 chains a safe simplifier would remove, double negation
//   residual      what the detector still finds of an obfuscator in the candidate (src/core/metrics.js residualIndicators)
//
// and separates *cosmetic* differences (identifier names, comments, layout, number radix, parentheses: provably without effect) from *content*
// differences (a function, call, value or branch the other program does not have). A content difference MAY change behaviour or may not: a lifted VM
// function can have a different shape from the original and still behave the same, and a recovered program can print the same as an obfuscated script
// whose own strings were damaged. Which it is, is decided by a behaviour run, never by this module; where one exists the caller passes it in and it
// is carried unchanged. Both programs are put in the same normal form first (constant expressions folded), so `60 * 60` against `3600` is not reported.
//
// Appearance is never a measure: a shorter or more readable candidate is not better, and a candidate with the same shape is not thereby equivalent.

import crypto from 'node:crypto';
import { parse } from '../core/parser.js';
import { walk } from '../core/walk.js';
import { analyze } from '../core/scope.js';
import { treeEdges, structureScore, residualIndicators } from '../core/metrics.js';
import { foldPass } from '../passes/fold.js';
import { simplifyBit32Identities } from '../passes/bit32id.js';

export const COMPARATOR_VERSION = 1;

const META = new Set(['line', 'pos', 'endPos', 'endLine', 'comments', 'trailing', 'endComments', 'features', 'raw', 'dot', 'long', 'blankBefore']);
const sha = (s) => crypto.createHash('sha256').update(s, 'latin1').digest('hex');
const unparen = (e) => { while (e && e.type === 'Paren') e = e.expr; return e; };
const bump = (m, k, by = 1) => m.set(k, (m.get(k) || 0) + by);

/** Parse and put in the normal form the comparison is made in. */
function normalForm(source) {
  const ast = parse(source);
  try { foldPass(ast, { foldCalls: 'obfuscation' }); } catch { /* an unfoldable tree is compared as it is */ }
  return ast;
}

/** `a.b.c` for a callee made of names and dotted fields, `:m` for a method call on one, null for anything else. */
function calleePath(e) {
  const x = unparen(e);
  if (!x) return null;
  if (x.type === 'Name') return x.name;
  if (x.type === 'Index' && x.dot && x.key && x.key.type === 'String') { const o = calleePath(x.obj); return o ? `${o}.${x.key.value}` : null; }
  return null;
}
function rootName(path) { return path.split(/[.:]/)[0]; }

/** One pass over a tree collecting everything the comparison needs. */
function collect(ast) {
  const scope = analyze(ast);
  const isGlobalRoot = (node) => { const v = scope.varOf.get(node); return !!v && v.isGlobal; };
  const out = {
    functions: [],                  // signatures
    calls: new Map(),               // external callee path -> count
    callOrder: [],                  // external callee paths in source order
    strings: new Map(), numbers: new Map(),
    flow: new Map(),
    localNames: [],
    comments: 0,
    wrappers: { iife: 0, loadstring: 0, doubleNot: 0, emptyDo: 0 },
  };
  const rootOf = (e) => { let x = unparen(e); while (x && x.type === 'Index') x = unparen(x.obj); return x; };
  walk(ast, (n, parent) => {
    for (const k of ['comments', 'trailing', 'endComments']) if (Array.isArray(n[k])) out.comments += n[k].length;
    switch (n.type) {
      case 'Func': {
        const edges = [...treeEdges(n).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}*${v}`).join(';');
        out.functions.push(`${n.params.length}${n.vararg ? 'v' : ''}${n.isMethod ? 'm' : ''}|${sha(edges).slice(0, 10)}`);
        break;
      }
      case 'Id': out.localNames.push(n.name); break;
      case 'String': if (!(parent && parent.type === 'Index' && parent.dot && parent.key === n)) bump(out.strings, JSON.stringify(n.value)); break;
      case 'Number': bump(out.numbers, String(n.value)); break;
      case 'If': case 'While': case 'Repeat': case 'NumFor': case 'GenFor': case 'Return': case 'Break': case 'Goto': case 'Continue':
        bump(out.flow, n.type, n.type === 'If' ? (n.clauses || []).length : 1);
        break;
      case 'Call': {
        const path = calleePath(n.fn);
        const root = rootOf(n.fn);
        if (path && root && root.type === 'Name' && isGlobalRoot(root)) { bump(out.calls, path); out.callOrder.push(path); }
        const fn = unparen(n.fn);
        if (fn && fn.type === 'Func') out.wrappers.iife++;
        if (path === 'loadstring' || path === 'load') out.wrappers.loadstring++;
        break;
      }
      case 'MethodCall': {
        const root = rootOf(n.obj);
        const objPath = calleePath(n.obj);
        if (root && root.type === 'Name' && isGlobalRoot(root)) { const p = `${objPath || '?'}:${n.name}`; bump(out.calls, p); out.callOrder.push(p); }
        break;
      }
      case 'Unary': if (n.op === 'not' && unparen(n.arg) && unparen(n.arg).type === 'Unary' && unparen(n.arg).op === 'not') out.wrappers.doubleNot++; break;
      case 'Do': if (!n.body || n.body.length === 0) out.wrappers.emptyDo++; break;
      default: break;
    }
    return undefined;
  });
  return out;
}

/** Entries of `a` that `b` has fewer of (multiset difference), as { key: surplus }. */
function surplus(a, b) {
  const out = {};
  for (const [k, v] of a) { const d = v - (b.get(k) || 0); if (d > 0) out[k] = d; }
  return out;
}
const total = (o) => Object.values(o).reduce((s, v) => s + v, 0);
const top = (o, n = 6) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => (v > 1 ? `${k} ×${v}` : k));

/** 2·LCS / (n + m) of two sequences, capped so a very long program cannot make this slow. */
function sequenceSimilarity(a, b, cap = 3000) {
  a = a.slice(0, cap); b = b.slice(0, cap);
  if (!a.length && !b.length) return 1;
  let prev = new Uint32Array(b.length + 1);
  let cur = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    [prev, cur] = [cur, prev];
  }
  return (2 * prev[b.length]) / (a.length + b.length);
}

/** bit32 identity chains a safe simplifier would remove from this text. */
function bit32IdentityCount(source) {
  try { return simplifyBit32Identities(parse(source)); } catch { return 0; }
}

function functionMultiset(list) { const m = new Map(); for (const s of list) bump(m, s); return m; }

/**
 * Compare a candidate against a reference.
 * @param {string} reference binary string: the authorised original, or the result being compared against
 * @param {string} candidate binary string
 * @param {{behaviour?: object|null, normalize?: boolean}} [opts] `behaviour` is a caller-supplied run comparison, carried unchanged
 */
export function compareToReference(reference, candidate, { behaviour = null, normalize = true } = {}) {
  const meta = (s) => ({ sha256: sha(s), bytes: s.length, lines: s.split('\n').length });
  const out = { comparatorVersion: COMPARATOR_VERSION, reference: meta(reference), candidate: meta(candidate) };
  let ra; let ca;
  try { ra = normalize ? normalForm(reference) : parse(reference); } catch (e) { return { ...out, comparable: false, verdict: 'not-comparable', reason: `the reference does not parse: ${e.message}` }; }
  try { ca = normalize ? normalForm(candidate) : parse(candidate); } catch (e) { return { ...out, comparable: false, verdict: 'not-comparable', reason: `the candidate does not parse: ${e.message}` }; }
  const R = collect(ra);
  const C = collect(ca);
  const differences = [];   // content
  const cosmetic = [];

  const fR = functionMultiset(R.functions); const fC = functionMultiset(C.functions);
  const fMissing = surplus(fR, fC); const fExtra = surplus(fC, fR);
  const functions = { reference: R.functions.length, candidate: C.functions.length, matched: R.functions.length - total(fMissing), missing: total(fMissing), extra: total(fExtra) };
  if (functions.missing || functions.extra) differences.push({ kind: 'functions', detail: `${functions.missing} function(s) of the reference have no counterpart with the same parameters and body shape in the candidate; ${functions.extra} candidate function(s) have none in the reference` });

  const cMissing = surplus(R.calls, C.calls); const cExtra = surplus(C.calls, R.calls);
  const orderSimilarity = sequenceSimilarity(R.callOrder, C.callOrder);
  const calls = { reference: total(Object.fromEntries(R.calls)), candidate: total(Object.fromEntries(C.calls)), missing: cMissing, extra: cExtra, orderSimilarity: Number(orderSimilarity.toFixed(4)), sameOrder: !total(cMissing) && !total(cExtra) && orderSimilarity === 1 };
  if (total(cMissing) || total(cExtra)) differences.push({ kind: 'calls', detail: `calls to globals: ${total(cMissing)} missing (${top(cMissing).join(', ') || '-'}), ${total(cExtra)} added (${top(cExtra).join(', ') || '-'})` });
  else if (orderSimilarity < 1) differences.push({ kind: 'evaluation-order', detail: `the same calls to globals, in a different order (order similarity ${orderSimilarity.toFixed(3)})` });

  const sMissing = surplus(R.strings, C.strings); const sExtra = surplus(C.strings, R.strings);
  const strings = { reference: total(Object.fromEntries(R.strings)), candidate: total(Object.fromEntries(C.strings)), missing: sMissing, extra: sExtra };
  if (total(sMissing) || total(sExtra)) differences.push({ kind: 'strings', detail: `${total(sMissing)} string value(s) missing (${top(sMissing, 4).join(', ') || '-'}), ${total(sExtra)} added (${top(sExtra, 4).join(', ') || '-'})` });

  const nMissing = surplus(R.numbers, C.numbers); const nExtra = surplus(C.numbers, R.numbers);
  const numbers = { reference: total(Object.fromEntries(R.numbers)), candidate: total(Object.fromEntries(C.numbers)), missing: nMissing, extra: nExtra };
  if (total(nMissing) || total(nExtra)) differences.push({ kind: 'numbers', detail: `${total(nMissing)} numeric constant(s) missing (${top(nMissing, 4).join(', ') || '-'}), ${total(nExtra)} added (${top(nExtra, 4).join(', ') || '-'})` });

  const flowKinds = [...new Set([...R.flow.keys(), ...C.flow.keys()])].sort();
  const flow = { reference: Object.fromEntries(R.flow), candidate: Object.fromEntries(C.flow), differs: flowKinds.filter((k) => (R.flow.get(k) || 0) !== (C.flow.get(k) || 0)) };
  if (flow.differs.length) differences.push({ kind: 'control-flow', detail: flow.differs.map((k) => `${k}: ${R.flow.get(k) || 0} → ${C.flow.get(k) || 0}`).join('; ') });

  const rb = bit32IdentityCount(reference); const cb = bit32IdentityCount(candidate);
  const wrappers = { reference: { ...R.wrappers, bit32Identity: rb }, candidate: { ...C.wrappers, bit32Identity: cb } };
  wrappers.introduced = Object.fromEntries(Object.keys(wrappers.candidate).map((k) => [k, Math.max(0, wrappers.candidate[k] - wrappers.reference[k])]).filter(([, v]) => v > 0));
  if (Object.keys(wrappers.introduced).length) differences.push({ kind: 'wrappers', detail: `indirection the candidate carries beyond the reference: ${Object.entries(wrappers.introduced).map(([k, v]) => `${k} ×${v}`).join(', ')}` });

  let residual = [];
  try { residual = residualIndicators(candidate); } catch { residual = []; }
  if (residual.length) differences.push({ kind: 'residual-obfuscation', detail: `the detector still finds in the candidate: ${residual.join(', ')}` });

  // cosmetic: names, comments, layout, number radix and parentheses are not compared above, and are reported so that they are not mistaken for content
  const nm = (a) => [...new Set(a)].sort().join(',');
  if (nm(R.localNames) !== nm(C.localNames)) cosmetic.push({ kind: 'identifiers', detail: `${new Set(R.localNames).size} distinct local name(s) in the reference, ${new Set(C.localNames).size} in the candidate` });
  if (R.comments !== C.comments) cosmetic.push({ kind: 'comments', detail: `${R.comments} comment(s) in the reference, ${C.comments} in the candidate` });
  if (out.reference.lines !== out.candidate.lines) cosmetic.push({ kind: 'layout', detail: `${out.reference.lines} line(s) against ${out.candidate.lines}` });

  const f1 = (() => { try { return Number(structureScore(reference, candidate).toFixed(4)); } catch { return null; } })();
  const verdict = differences.length ? 'content-differences' : (cosmetic.length ? 'cosmetic-only' : 'same-shape');
  return {
    ...out, comparable: true, verdict,
    structure: { f1 },
    functions, calls, strings, numbers, controlFlow: flow, wrappers, residual,
    content: differences, cosmetic,
    behaviour: behaviour || null,
    // what the comparison can and cannot say
    note: 'A comparison of shape and content, not a proof of equivalence: same-shape means no difference was found in the categories above; a content difference may or may not change behaviour; behaviour is established only where `behaviour` carries a run comparison.',
  };
}

/**
 * Compare two builds of the same template: are they the same program with different data? Reports whether the trees have the same structure and,
 * if so, how many leaf values (strings, numbers, names) differ. Nothing about the values themselves is reported.
 */
export function compareBuilds(a, b) {
  const A = parse(a); const B = parse(b);
  const acc = { structural: 0, strings: 0, stringChars: 0, numbers: 0, names: 0 };
  const tot = { strings: 0, numbers: 0, names: 0 };
  const lock = (x, y) => {
    if (x === null || typeof x !== 'object' || y === null || typeof y !== 'object') return;
    if (Array.isArray(x) || Array.isArray(y)) {
      if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) { acc.structural++; return; }
      x.forEach((v, i) => lock(v, y[i]));
      return;
    }
    if (x.type !== y.type) { acc.structural++; return; }
    if (x.type === 'String') { tot.strings++; if (x.value !== y.value) { acc.strings++; acc.stringChars += Math.max(x.value.length, y.value.length); } return; }
    if (x.type === 'Number') { tot.numbers++; if (x.value !== y.value) acc.numbers++; return; }
    if (x.type === 'Name' || x.type === 'Id') { tot.names++; if (x.name !== y.name) acc.names++; return; }
    for (const k of Object.keys(x)) if (!META.has(k) && typeof x[k] === 'object') lock(x[k], y[k]);
  };
  lock(A, B);
  const edgesA = treeEdges(A); const edgesB = treeEdges(B);
  let same = edgesA.size === edgesB.size;
  if (same) for (const [k, v] of edgesA) if (edgesB.get(k) !== v) { same = false; break; }
  return {
    sameStructure: acc.structural === 0 && same,
    differing: { strings: acc.strings, stringCharacters: acc.stringChars, numbers: acc.numbers, names: acc.names },
    totals: tot,
    identical: acc.structural === 0 && !acc.strings && !acc.numbers && !acc.names,
  };
}
