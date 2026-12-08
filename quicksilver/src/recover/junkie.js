// Junkie protected-loader stub: hold it out of the generic passes and put it back exactly as shipped.
//
// A script published through Junkie (docs.jnkie.com, "Inline UI" / "External Loader") is delivered as the creator's `UI Source` followed by
// Junkie's own *protected loader*: "Junkie already places UI Source before the protected loader", and "the downloaded protected loader
// performs its own authentication" (docs.jnkie.com/roblox-sdk/inline-ui, /public-sdk). The protected loader is a `do ... end` block that
// carries a tamper warning (src/loader/junkie.js ANTITAMPER_RE). It is the vendor's delivery client for the creator's `Original Code`, which
// is held server-side and handed over after authentication; the program is therefore not in the file (see docs/research/junkie-mechanism.md).
//
// What this module does, and why:
//   * The generic passes (constant folding, renaming, unwrapping) used to run over the stub as if it were an obfuscated program of the user's.
//     That made the verdict read "partially reconstructed" because of the stub's local names, and it expanded the vendor's delivery client into
//     readable code — which reconstructs a protection mechanism the owner of the script never wrote and does not need to recover.
//   * The stub is now taken out of the tree before the passes run and put back, unchanged, before the result is printed. The rest of the file
//     (the creator's UI configuration, which is plain Lua) goes through the normal pipeline.
//   * It is held out only when that cannot change what the program means: the stub must read no name that the rest of the file declares as a
//     top-level local or assigns as a global, because a pass might then rename or drop the declaration the stub reads. When it does read such a
//     name, nothing is held out and the file is processed as before (the step says so).
//   * Nothing is run, nothing is removed from the program's meaning, and the stub is not decoded, simplified or renamed.

import { walk } from '../core/walk.js';
import { analyze } from '../core/scope.js';
import { print } from '../core/printer.js';
import { parse } from '../core/parser.js';
import { describeProtectedLoader, protectedLoaderSentence, isProtectedLoaderStmt, hasProtectedLoaderText } from '../loader/junkie.js';

/** Cheap test on the source text: does it carry Junkie's tamper-warning template at all? */
export function looksLikeJunkieLoader(source) {
  return hasProtectedLoaderText(source);
}

/** The top-level `do ... end` statement that carries the template, searched from the end (it is appended after the creator's UI Source). */
export function findProtectedLoader(ast) {
  const body = ast && ast.body;
  if (!Array.isArray(body)) return null;
  for (let i = body.length - 1; i >= 0; i--) {
    const s = body[i];
    if (isProtectedLoaderStmt(s)) return { index: i, node: s };
  }
  return null;
}

/**
 * Take the protected loader out of `ast.body`.
 *
 * Safety is judged on the names the stub reads *free* (not the ones it declares for itself, which are in its own scope and cannot collide with
 * anything outside): it must not read a local declared outside it, and must not read a global that the rest of the file assigns. Either would let a
 * pass rename or drop a declaration the stub depends on.
 * @returns {{held: object|null, skipped?: string, info?: object}}
 */
export function holdOutProtectedLoader(ast) {
  const found = findProtectedLoader(ast);
  if (!found) return { held: null, skipped: 'the tamper-warning template is in the file, but not in a top-level do ... end block' };
  const body = ast.body;
  const scope = analyze(ast);
  const inside = new Set();
  walk(found.node, (n) => { inside.add(n); return undefined; });
  const outerLocals = new Set();
  const globalsRead = new Set();
  let namesRead = 0;
  walk(found.node, (n) => {
    if (n.type !== 'Name') return undefined;
    namesRead++;
    const v = scope.varOf.get(n);
    if (!v) return undefined;
    if (v.isGlobal) globalsRead.add(n.name);
    else if (!(v.decl && inside.has(v.decl))) outerLocals.add(n.name);   // a local the stub reads but does not declare
    return undefined;
  });
  const assigned = new Set();
  body.forEach((s, i) => {
    if (i === found.index) return;
    walk(s, (n) => {
      if (n.type === 'Assign') for (const t of n.targets || []) { const v = t.type === 'Name' ? scope.varOf.get(t) : null; if (v && v.isGlobal) assigned.add(t.name); }
      if (n.type === 'Function' && n.target && n.target.type === 'Name') { const v = scope.varOf.get(n.target); if (v && v.isGlobal) assigned.add(n.target.name); }
      return undefined;
    });
  });
  const shared = [...outerLocals, ...[...globalsRead].filter((g) => assigned.has(g))];
  if (shared.length) return { held: null, skipped: `the stub reads ${shared.length} name(s) that the rest of the file declares or assigns (${shared.slice(0, 4).join(', ')}), so a pass could change what it reads; the file is processed as a whole` };
  const [node] = body.splice(found.index, 1);
  return { held: { node, fromEnd: body.length - found.index }, info: { statements: node.body ? node.body.length : 0, namesRead } };
}

/**
 * Put the held statement back where it was (counted from the end, because the passes may add or remove statements before it), and label the two
 * parts of the file so a reader can tell loader code from program logic (OMEGA-NEXUS): the creator's code above, Junkie's delivery client below.
 * Only comments are added; the statements themselves are exactly as shipped.
 */
export function restoreProtectedLoader(ast, held) {
  if (!held || !held.node) return false;
  const at = Math.max(0, ast.body.length - held.fromEnd);
  // the loader goes back as the text it was supplied in (its stage labels added as comment lines) when that text is known and proven to be
  // the same statements; otherwise as its statements, printed
  const v = held.node.verbatim;
  const stmt = v ? { type: 'Verbatim', text: v, line: held.node.line, comments: held.node.comments } : held.node;
  ast.body.splice(at, 0, stmt);
  labelRegions(ast, at, held.node);
  if (v) stmt.comments = held.node.comments;
  return true;
}

/**
 * The loader's own source text, exactly as supplied, with the stage labels inserted as comment lines in front of the statements they describe.
 * Statements and comments the cleanup step removed (a proven no-op deterrent marker, branding) are cut out of the text, whole lines only.
 * Earlier labels of ours are dropped first (the site pipeline re-enters recovery on its own output). The result is parsed back and compared,
 * statement by statement, with the loader as it stands; null when the text is not available or does not match.
 */
export function verbatimLoaderText(node, source) {
  if (!source || !node || node.type !== 'Do' || node.pos == null || node.endPos == null) return null;
  const text = source.slice(node.pos, node.endPos);
  let orig;
  try { orig = parse(text); } catch { return null; }
  const od = orig.body[0];
  if (!od || od.type !== 'Do' || orig.body.length !== 1) return null;
  // what the cleanup took out: statements no longer in the loader (by position), and comments it no longer carries (by line and text)
  const keepPos = new Set(node.body.map((s) => s.pos - node.pos));
  const cut = [];
  for (const s of od.body) if (!keepPos.has(s.pos)) cut.push([s.pos, s.endPos]);
  const commentsOf = (stmts) => { const out = new Set(); walk(stmts, (n) => { for (const c of [...(n.comments || []), ...(n.trailing ? [n.trailing] : [])]) out.add(`${c.text}`); return undefined; }); for (const c of stmts.endComments || []) out.add(`${c.text}`); return out; };
  const kept = commentsOf(node.body);
  const lineStart = (p) => text.lastIndexOf('\n', p - 1) + 1;
  const lineEnd = (p) => { const e = text.indexOf('\n', p); return e < 0 ? text.length : e; };
  // statement ranges widened to whole lines when nothing else is on them
  const ranges = [];
  for (const [a, b] of cut) {
    const ls = lineStart(a); const le = lineEnd(b);
    if (text.slice(ls, a).trim() === '' && text.slice(b, le).trim() === '') ranges.push([ls, Math.min(text.length, le + 1)]);
    else ranges.push([a, b]);
  }
  // comment lines that are not kept (removed branding) and our own earlier stage labels
  let p = 0;
  while (p < text.length) {
    const e = lineEnd(p);
    const line = text.slice(p, e);
    const m = /^\s*--(.*)$/.exec(line);
    if (m && !/^\s*--\[/.test(line) && (m[1].startsWith(` ${STAGE_TAG}`) || !kept.has(m[1]))) ranges.push([p, Math.min(text.length, e + 1)]);
    p = e + 1;
  }
  // stage labels go in front of their statements, at the statement's own indentation
  const inserts = [];
  for (const s of node.body) {
    const labels = (s.comments || []).filter((c) => isStageComment(c));
    if (!labels.length) continue;
    const rel = s.pos - node.pos;
    const ls = lineStart(rel);
    const indent = /^[ \t]*/.exec(text.slice(ls))[0];
    inserts.push([ls, labels.map((c) => `${indent}--${c.text}\n`).join('')]);
  }
  const edits = [...ranges.map(([a, b]) => ({ a, b, put: '' })), ...inserts.map(([a, put]) => ({ a, b: a, put }))].sort((x, y) => y.a - x.a || y.b - x.b);
  let out = text;
  let lastA = Infinity;
  for (const e of edits) {
    if (e.b > lastA) return null;   // overlapping edits: give up rather than guess
    out = out.slice(0, e.a) + e.put + out.slice(e.b);
    lastA = e.a;
  }
  // proof: the text is the same statements as the loader now holds
  let back;
  try { back = parse(out); } catch { return null; }
  const same = print({ type: 'Chunk', body: back.body }, { comments: false, blankLines: 'none' }) === print({ type: 'Chunk', body: [node] }, { comments: false, blankLines: 'none' });
  return same ? out : null;
}

// ASCII only (the output may be handled as a byte string), wrapped to the printer's width
const ascii = (s) => s.replace(/[‘’]/g, "'").replace(/…/g, '...').replace(/[^\x20-\x7e]/g, '');
function wrap(text, width = 112) {
  const out = []; let cur = '';
  for (const w of ascii(text).split(/\s+/)) { if (cur && cur.length + 1 + w.length > width) { out.push(cur); cur = w; } else cur = cur ? `${cur} ${w}` : w; }
  if (cur) out.push(cur);
  return out;
}
const comment = (text) => ({ kind: 'line', text: ` ${text}`, region: true });

/** The region comments for the creator's part and for the protected loader. */
export function regionComments(node) {
  const d = describeProtectedLoader(node);
  return {
    creator: [
      comment('==[ creator code ]================================================================================'),
      ...wrap('The script creator\'s own code: library bootstrap, key-UI configuration and any logic of theirs. Readable source, reconstructed like any script. The creator\'s protected program is NOT here (see the service loader below).').map(comment),
    ],
    loader: [
      comment('==[ Junkie protected loader: service code, not the creator\'s program ]==========================='),
      ...wrap(`Appended by Junkie. It ${protectedLoaderSentence(d)}. That program is held server-side behind the key, so it is not in this file: payload unavailable. Kept exactly as supplied below, each stage labelled [Junkie loader]. Its key check, request and kick logic are all still there; nothing was run and the delivery route was not called.`).map(comment),
    ],
  };
}

// idempotent: the site pipeline prints, re-parses and recovers again, so labels from an earlier round come back as ordinary comments; the
// labels are deterministic, so any comment whose text is one of them is the earlier label and is dropped before the new set goes in
function labelRegions(ast, at, node) {
  const c = regionComments(node);
  const ours = new Set([...c.creator, ...c.loader].map((x) => x.text));
  const strip = (list) => (list || []).filter((x) => !x.region && !(x.kind === 'line' && ours.has(x.text)));
  node.comments = [...c.loader, ...strip(node.comments)];
  if (at > 0 && ast.body[0]) ast.body[0].comments = [...c.creator, ...strip(ast.body[0].comments)];
}


// ---- static reversal of the protected loader --------------------------------------------------------------------------------------------------
//
// The stub is plain Lua (docs/research/junkie-antitamper.md): no VM, no encoded payload. Reversing it therefore means making it readable and saying
// what each part does, read from its own structure:
//   1. every statement is kept exactly as shipped: nothing is folded, renamed, reordered or removed (the deterrent marker, a proven no-op,
//      is the cleanup step's to remove and report as cosmetic);
//   2. each recognised stage gets a `[Junkie loader]` comment: key read, failure handler, request-function probe, guards, the timed request wrapper,
//      the delivery request, denial handling, the link/redirect follow, and the final load-and-run of the delivered body.
// Nothing is removed from its logic: the key read, the request, the denial handling and the kick all stay exactly as shipped. The program it
// fetches is not in the file and is not fetched.

const STAGE_TAG = '[Junkie loader]';
const stageComments = (n, title, what) => {
  const [first, ...rest] = wrap(`${STAGE_TAG} ${n}. ${title}: ${what}`, 108);
  const more = rest.length ? wrap(rest.join(' '), 108 - STAGE_TAG.length - 4) : [];
  return [first, ...more.map((l) => `${STAGE_TAG}    ${l}`)].map((l) => ({ kind: 'line', text: ` ${l}`, stage: true }));
};
const isStageComment = (c) => c && (c.stage || (c.kind === 'line' && typeof c.text === 'string' && c.text.startsWith(` ${STAGE_TAG}`)));
const J = (n) => JSON.stringify(n);
const localName = (s) => (s && (s.type === 'Local' || s.type === 'LocalFunction') ? (s.type === 'Local' ? s.ids.map((i) => i.name) : [s.id.name]) : []);
const readsName = (node, name) => { let hit = false; walk(node, (x) => { if (hit) return false; if (x.type === 'Name' && x.name === name) hit = true; return undefined; }); return hit; };
const returnsIn = (body) => Array.isArray(body) && body.some((s) => s.type === 'Return');
const callsName = (node, name) => { let hit = false; walk(node, (x) => { if (hit) return false; if (x.type === 'Call' && x.fn && x.fn.type === 'Name' && x.fn.name === name) hit = true; return undefined; }); return hit; };

/** Recognise the stages of the stub, top-level statement by statement. Each matcher reads structure only. */
function stagesOf(body, d) {
  const found = [];
  const names = {};
  for (let i = 0; i < body.length; i++) {
    const s = body[i];
    const js = J(s);
    let st = null;
    if (s.type === 'Local' && /"SCRIPT_KEY"/.test(js)) {
      names.key = localName(s)[0];
      st = ['key read', `\`${names.key}\` is the user's licence key, taken from getgenv().SCRIPT_KEY (or a SCRIPT_KEY global). Nothing in this file checks it: it is only sent to the service, which decides.`];
    } else if (s.type === 'LocalFunction' && /"name":"Kick"/.test(js)) {
      names.fail = localName(s)[0];
      st = ['failure handler', `\`${names.fail}(message)\` warns, then kicks the player with the message${/ErrorPrompt/.test(js) ? ' and fills in Roblox’s error prompt' : ''}. Every refusal below ends here.`];
    } else if (s.type === 'Local' && /"http_request"|"syn"/.test(js) && /"request"/.test(js)) {
      names.req = localName(s)[0];
      const probes = ['syn.request', 'request', 'http_request', 'http.request'].filter((p) => js.includes(`"${p.split('.').pop()}"`));
      st = ['request function probe', `\`${names.req}\` is the executor's HTTP request function, the first of ${probes.join(', ')} that exists. This is the only environment check: the loader needs an executor to make the request.`];
    } else if (s.type === 'If' && names.key && s.clauses.length === 1 && readsName(s.clauses[0].cond, names.key) && returnsIn(s.clauses[0].body)) {
      st = ['guard: no key', `without a string key it calls the failure handler and stops.`];
    } else if (s.type === 'If' && names.req && s.clauses.length === 1 && readsName(s.clauses[0].cond, names.req) && returnsIn(s.clauses[0].body)) {
      st = ['guard: no request function', 'without an executor request function it warns and stops.'];
    } else if (s.type === 'LocalFunction' && /"clock"/.test(js) && /"spawn"/.test(js)) {
      names.send = localName(s)[0];
      let limit = null;
      walk(s, (x) => { if (x.type === 'Binary' && x.op === '>' && x.right && x.right.type === 'Number') limit = x.right.value; return undefined; });
      st = ['timed request wrapper', `\`${names.send}(options)\` runs the request on its own task and gives up after ${limit != null ? `${limit} seconds` : 'a timeout'} (os.clock), so a hung request cannot hang the script.`];
    } else if (s.type === 'Local' && DELIVERY_URL_IN(js)) {
      const route = d.deliveryPath ? `${d.deliveryHost}${d.deliveryPath}` : 'the delivery route';
      st = ['delivery request', `${d.method || 'sends'} the key as the request body to ${route}${d.scriptId ? ` (script ${d.scriptId})` : ''}. This is where the service authenticates the key. It was not called here.`];
    } else if (s.type === 'Local' && names.send && callsName(s, names.send)) {
      st = ['request', `a request through \`${names.send}\`.`];
    } else if ((s.type === 'If' || s.type === 'Local') && /LDR(?:%-|-)DENIED/.test(js)) {
      st = ['denial handling', 'a 400/401/403 answer whose first line is LDR-DENIED or LDR-DENIED:REASON (with an optional message line, at most 512 bytes) is shown through the failure handler, and the loader stops.'];
    } else if (s.type === 'Local' && /"StatusCode"/.test(js) && /"Body"/.test(js) && i + 1 < body.length && /LDR(?:%-|-)DENIED/.test(J(body[i + 1]))) {
      st = ['denial check', 'reads the error body of a refused request (400, 401 or 403).'];
    } else if (s.type === 'If' && /"https:\/\/"/.test(js) && /"GET"/.test(js)) {
      st = ['link follow', 'a 200 answer whose body is an https:// link is fetched again with GET: the accepted key is answered with where the program is.'];
    } else if (s.type === 'If' && /"StatusCode"/.test(js) && returnsIn(s.clauses[0].body) && !/LDR/.test(js)) {
      st = ['final check', 'anything but a 200 with a non-empty body: warn and stop.'];
    } else if (s.type === 'Local' && (callsName(s, 'loadstring') || callsName(s, 'load'))) {
      names.fn = localName(s)[localName(s).length - 1];
      st = ['compile the delivered body', `\`${names.fn}\` = loadstring(body): the body the service returned, which is the creator's Original Code. It is not in this file.`];
    } else if (s.type === 'If' && names.fn && readsName(s.clauses[0].cond, names.fn) && returnsIn(s.clauses[0].body)) {
      st = ['compile check', 'if the body did not compile: warn and stop.'];
    } else if (s.type === 'CallStmt' && names.fn && s.call.type === 'Call' && s.call.fn.type === 'Name' && s.call.fn.name === names.fn) {
      st = ['run', `runs the delivered program. Everything after this point is the creator's program, which only the service holds.`];
    }
    if (st) found.push({ index: i, title: st[0], what: st[1], line: s.line || null });
  }
  return found;
}
const DELIVERY_URL_IN = (js) => /\/api\/v1\/luascripts\/delivery\//.test(js) && /"Url"/.test(js);

/**
 * Reverse the protected loader in place: label its stages; every statement stays exactly as shipped.
 * @param {object} node the stub's Do statement
 * @returns {{folded:number, noOps:object[], stages:object[]}}
 */
export function reverseProtectedLoader(node, source = null) {
  const out = { folded: 0, noOps: [], stages: [], exact: true, verbatim: false };
  if (!node || node.type !== 'Do' || !Array.isArray(node.body)) return out;
  // the key-checking loader is kept exactly as supplied: no folding, no renaming, no statement removed or rewritten. Only comments are added.
  // (The deterrent marker the cleanup step may remove before this is a proven no-op and is reported there, as cosmetic.)
  // stage labels: earlier labels (the site pipeline re-enters recovery) are dropped first, so each stage is labelled once
  for (const s of node.body) if (s.comments) s.comments = s.comments.filter((c) => !isStageComment(c));
  const d = describeProtectedLoader(node);
  const stages = stagesOf(node.body, d);
  stages.forEach((st, k) => {
    const s = node.body[st.index];
    s.comments = [...stageComments(k + 1, st.title, st.what), ...(s.comments || [])];
    if (st.index > 0) s.blankBefore = true;   // a labelled statement is printed after a blank line (and reads back that way)
    out.stages.push({ n: k + 1, stage: st.title, line: st.line, what: st.what });
  });
  // the supplied text itself, when the source is known: byte for byte, only the label comment lines added
  const v = verbatimLoaderText(node, source);
  if (v) { node.verbatim = v; out.verbatim = true; }
  return out;
}
