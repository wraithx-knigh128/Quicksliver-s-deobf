// IronBrew-1 register-VM -> Lua lifter.
//
// IronBrew 1 (`-- this file was generated using ironbrew1`) virtualises a Lua 5.1 chunk into a register machine: an
// Ascii85 payload is deserialised into one prototype whose instruction stream is stored column-major (8 parallel
// arrays, permuted per build), dispatched by a binary-search tree on an opcode column. Each opcode value selects a
// concrete micro-handler written in ordinary Lua over a register array `ys`, a constant pool `xj`, the script
// environment `wz`, and a handful of VM primitives. Control flow inside a prototype is the program counter `yx`:
// a handler that assigns `yx` is a jump, one wrapped in `if ... then yx = N end` is a conditional branch, and a
// `return` handler ends the function.
//
// This module takes the *already-recovered* per-prototype data — the opcode/operand columns, the constant pool, the
// dispatcher's handler leaves (keyed by opcode value) and the prototype header — and lifts it back to Lua:
//
//   1. For each instruction it renders its handler leaf with the instruction's operands substituted, parses that
//      concrete Lua, and rewrites it: the register array `ys[k]` becomes `reg[k]`, VM primitives get readable names,
//      and any assignment to the pc `yx` is lifted out as the instruction's control-flow terminator.
//   2. The instructions become basic blocks (split at jump targets and after branches/returns) whose terminators feed
//      `src/decompile/cfg.js` `structure()`, which recovers `if` / `while` / `break` from the jump graph.
//   3. The structured statements are printed as a Lua function body.
//
// What it does NOT do, and cannot from a static sample: materialise the prototype's *child* functions. IronBrew 1
// decrypts a child prototype only when its CLOSURE instruction executes (the resolver returns nil when called cold),
// so the nested user functions exist only as encrypted payload until the interpreter runs. Recovering them needs the
// VM to be driven (a dynamic / dumper technique), which is outside QuickSilver's static boundary. CLOSURE sites are
// therefore emitted as explicit, labelled placeholders, never invented.
//
// The lifter interprets handler bodies; it never executes the protected program, authentication, HWID or network code.

import { parse } from '../core/parser.js';
import { print } from '../core/printer.js';
import { structure, CfgError } from '../decompile/cfg.js';

// Readable names for IronBrew-1 VM primitives seen in handler bodies.
const PRIM_NAMES = {
  ys: 'reg', // the register array
  wz: 'env', // the script environment (getfenv result)
  xj: 'K', // the constant pool
  xk: 'aux', // auxiliary constant table (used by CALL / CLOSURE handlers)
  xb: 'upvals', // captured upvalue table
  xx: 'upvalrefs', // upvalue-reference bookkeeping
  xd: 'upvalbase', // upvalue base offset
  xi: '__ib1_resolve_child', // child-prototype resolver (lazy; nil when cold)
  bl: '__ib1_newarray', // sized-array allocator
  o: '__ib1_select', // vararg select helper: o('#', ...) / o(k, ...)
  bo: '__ib1_vararg', // packed varargs
};

const COLS = ['yf', 'yb', 'yc', 'xz', 'yg', 'yd', 'ya', 'xy'];

/**
 * Render a handler leaf's text with this instruction's operands substituted. Column reads `COL[yx]` become the
 * concrete operand value; a bare `yx` (the pc, read as a value) becomes the pc number; the pc *assignment* `yx = ...`
 * is left intact so the transform can lift it as a jump.
 */
function renderLeaf(text, i, cols, pcShift = 0) {
  let s = text;
  // the operand columns: IronBrew 1's own eight, or the virtual columns src/recover/regvm-layout.js gives any other layout
  const names = [...new Set([...COLS, ...Object.keys(cols)])];
  for (const c of names) {
    const arr = cols[c];
    if (!arr && !COLS.includes(c)) continue;
    const re = new RegExp('\\b' + c + '\\[yx\\]', 'g');
    s = s.replace(re, () => formatNum(arr ? arr[i] : 0));
  }
  // A bare `yx` used as a value (not an assignment target) -> the pc literal. Assignments `yx =` are preserved. A loop that advances the
  // counter before the handler runs it with the counter already at i + 1 (pcShift).
  s = s.replace(/\byx\b(?!\s*=[^=])/g, String(i + pcShift));
  return s;
}

function formatNum(v) {
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return '(0/0)';
    if (v === Infinity) return '(1/0)';
    if (v === -Infinity) return '(-1/0)';
    return String(v);
  }
  if (typeof v === 'string') return luaString(v);
  // a table or a function as an operand cannot be written as a literal: this makes the instruction fail to parse, so it is reported as
  // unresolved instead of being lifted with a wrong value
  return '@operand-not-a-literal';
}

function luaString(v) {
  let out = '"';
  for (const ch of v) {
    const c = ch.codePointAt(0);
    if (ch === '"' || ch === '\\') out += '\\' + ch;
    else if (ch === '\n') out += '\\n';
    else if (c < 32 || c === 127) out += '\\' + String(c).padStart(3, '0');
    else if (c > 255) out += [...new TextEncoder().encode(ch)].map((b) => '\\' + String(b).padStart(3, '0')).join('');
    else if (c > 126) out += '\\' + String(c).padStart(3, '0');
    else out += ch;
  }
  return out + '"';
}

/**
 * Transform a parsed handler body. Returns { body: Stmt[], term } where term is a CFG terminator
 * ({kind:'goto'|'branch'|'return'}) or null for fallthrough. Register and primitive names are rewritten in place.
 */
function transformBody(stmts, i, nextPc, opts = {}) {
  const { kget = null, readable = false, jumpBias = 0 } = opts;
  let term = null;

  // Rewrite Name nodes for primitives, and detect/strip pc assignments.
  function isPc(node) {
    return node && node.type === 'Name' && node.name === 'yx';
  }
  const isIdent = (s) => typeof s === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);
  function constLiteral(v) {
    if (v === null || v === undefined) return { type: 'Nil' };
    if (v === true) return { type: 'True' };
    if (v === false) return { type: 'False' };
    if (typeof v === 'number') return { type: 'Number', value: v };
    if (typeof v === 'string') return { type: 'String', value: v };
    return null; // table / unresolved constant: leave the K[...] read in place
  }
  // Numeric locals bound within this handler body (e.g. `local dun = 233`), so a constant-pool read indexed through
  // that local (`xj[dun]`) can still be resolved.
  const localNums = new Map();
  for (const st of stmts) {
    if (st.type === 'Local' && st.ids.length === 1 && st.values.length === 1 && st.values[0] && st.values[0].type === 'Number') {
      localNums.set(st.ids[0].name, st.values[0].value);
    }
  }
  function rewriteExpr(e) {
    if (!e || typeof e !== 'object') return e;
    if (Array.isArray(e)) return e.map(rewriteExpr);
    if (kget && e.type === 'Name' && localNums.has(e.name)) return { type: 'Number', value: localNums.get(e.name) };
    if (e.type === 'Name' && PRIM_NAMES[e.name]) return { ...e, name: PRIM_NAMES[e.name] };
    if (kget && e.type === 'Index') {
      const obj = e.obj;
      const asNum = (node) => (node && node.type === 'Number' ? node.value : node && node.type === 'Name' && localNums.has(node.name) ? localNums.get(node.name) : null);
      const isPool = (node) => node && node.type === 'Name' && (node.name === 'xj' || node.name === 'K');
      // constant-pool read: xj[N] / K[N] (N literal or a numeric local)  ->  the literal value
      if (isPool(obj)) {
        const n = asNum(e.key);
        if (n != null) { const lit = constLiteral(kget(n)); if (lit) return lit; }
      }
      // global read: wz[xj[N]] / env[K[N]] where the name resolves to an identifier  ->  the bare global name
      if (obj && obj.type === 'Name' && (obj.name === 'wz' || obj.name === 'env')) {
        let nameStr = null;
        const key = e.key;
        if (key && key.type === 'String') nameStr = key.value;
        else if (key && key.type === 'Index' && isPool(key.obj)) { const n = asNum(key.key); if (n != null) { const v = kget(n); if (typeof v === 'string') nameStr = v; } }
        if (nameStr != null && isIdent(nameStr)) return { type: 'Name', name: nameStr, __global: true };
      }
    }
    const out = {};
    for (const k in e) out[k] = k === 'type' ? e[k] : rewriteExpr(e[k]);
    // constant-fold literal integer arithmetic (e.g. register index `136 + 1` -> 137)
    if (kget && out.type === 'Binary' && out.left && out.left.type === 'Number' && out.right && out.right.type === 'Number') {
      const a = out.left.value, b = out.right.value;
      const v = out.op === '+' ? a + b : out.op === '-' ? a - b : out.op === '*' ? a * b : out.op === '%' ? a % b : out.op === '/' && b !== 0 ? a / b : null;
      if (v != null && Number.isFinite(v)) return { type: 'Number', value: v };
    }
    // field access: t["Ident"] -> t.Ident (purely syntactic; reads the same field)
    if (out.type === 'Index' && out.key && out.key.type === 'String' && isIdent(out.key.value)) out.dot = true;
    return out;
  }
  // In readable mode, VM upvalue-reference bookkeeping (upvalrefs[...] = ...) is interpreter internal, not program
  // logic; drop it once the surrounding semantics are reconstructed.
  function isScaffold(st) {
    if (!readable) return false;
    // interpreter upvalue bookkeeping: writes to xx (upvalrefs). Checked on the pre-rewrite names.
    if (st.type === 'Assign' && st.targets.length === 1) {
      let t = st.targets[0];
      while (t && t.type === 'Index') t = t.obj;
      if (t && t.type === 'Name' && (t.name === 'xx' || t.name === 'upvalrefs')) return true;
    }
    // a `local n = <number>` (a constant-pool index): rewriteExpr inlines every use of n to its literal, so the
    // declaration is dead -> drop it.
    if (kget && st.type === 'Local' && st.ids.length === 1 && st.values.length === 1 && st.values[0] && st.values[0].type === 'Number') return true;
    return false;
  }

  // Extract a jump target from an expression that assigns yx. Returns a number, or null if not statically resolvable.
  // IronBrew renders the target through a numeric local (`local dvp = <col>; ... yx = dvp`), so resolve those too.
  // jumpBias: a dispatcher that advances the counter after every handler (`yx = yx + 1` at the end of the loop) continues a jump to n at
  // n + 1 (src/recover/ironbrew1-extract.js reads which kind the loop is)
  function jumpTarget(valueExpr) {
    if (valueExpr && valueExpr.type === 'Number') return valueExpr.value + jumpBias;
    if (valueExpr && valueExpr.type === 'Name' && localNums.has(valueExpr.name)) return localNums.get(valueExpr.name) + jumpBias;
    return null;
  }

  const out = [];
  for (const st of stmts) {
    // top-level `yx = EXPR` -> unconditional jump
    if ((st.type === 'Assign') && st.targets.length === 1 && isPc(st.targets[0])) {
      const t = jumpTarget(st.values[0]);
      term = t === null ? { kind: 'goto', to: null, dynamic: true } : { kind: 'goto', to: t };
      continue;
    }
    // `if COND then yx = N end` (no elseif/else, single assign body) -> conditional branch
    if (st.type === 'If' && st.clauses.length === 1 && (!st.orelse || !st.orelse.length)) {
      const body = st.clauses[0].body;
      if (body.length === 1 && body[0].type === 'Assign' && body[0].targets.length === 1 && isPc(body[0].targets[0])) {
        const t = jumpTarget(body[0].values[0]);
        if (t !== null) {
          term = { kind: 'branch', cond: rewriteExpr(st.clauses[0].cond), t, f: nextPc };
          continue;
        }
      }
    }
    // `do return end` / `return ...`
    if (st.type === 'Return') { term = { kind: 'return', values: (st.values || []).map(rewriteExpr) }; continue; }
    if (st.type === 'Do' && st.body.length === 1 && st.body[0].type === 'Return') {
      term = { kind: 'return', values: (st.body[0].values || []).map(rewriteExpr) };
      continue;
    }
    if (isScaffold(st)) continue;
    out.push(rewriteExpr(st));
  }
  return { body: out, term };
}

/**
 * Lift one IronBrew-1 prototype to Lua.
 *
 * @param {object} proto
 * @param {{yf:number[],yb:number[],yc:number[],xz:number[],yg:number[],yd:number[],ya:number[],xy:number[]}} proto.cols
 *        operand columns, 1-indexed by pc (index 0 unused)
 * @param {(op:number)=>({text:string}|null)} proto.leafFor  map an opcode value to its handler leaf
 * @param {{params:number,vararg:number,nregs:number}} proto.meta
 * @param {number} [proto.index]  prototype index (for labelling)
 * @returns {{ source:string, stats:object }}
 */
export function liftPrototype({ cols, leafFor, meta, index = 0, constants = null, readable = false, jumpBias = 0, pcShift = 0, closures = null }) {
  const yf = cols.yf;
  const n = yf.length; // instruction count + 1 (1-indexed)
  const insts = new Array(n);
  const stats = { instructions: n - 1, lifted: 0, closureSites: 0, nestedLifted: 0, dynamicJumps: 0, unresolved: 0, childProtos: new Set(), unresolvedReasons: {} };
  const parseErrors = [];
  const kget = constants ? (idx) => (constants.$h ? constants.$h[String(idx)] : constants[idx]) : null;
  const why = (reason) => { stats.unresolvedReasons[reason] = (stats.unresolvedReasons[reason] || 0) + 1; };

  for (let i = 1; i < n; i++) {
    const op = yf[i];
    const leaf = leafFor(op);
    if (!leaf) { stats.unresolved++; why('no handler for the opcode'); insts[i] = { body: [unresolvedStmt(i, `opcode ${op}: handler not resolved`)], term: null }; continue; }
    if (leaf.problem) { stats.unresolved++; why(leaf.problem); insts[i] = { body: [unresolvedStmt(i, `opcode ${op}: not lifted, ${leaf.problem}`)], term: null }; continue; }
    let ast;
    try {
      ast = parse(renderLeaf(leaf.text, i, cols, pcShift));
    } catch (e) {
      why(/@operand-not-a-literal/.test(String(e.message)) || /@operand-not-a-literal/.test(renderLeaf(leaf.text, i, cols, pcShift)) ? 'an operand is a table or a function, not a literal' : 'the handler text does not parse once its operands are filled in');
      stats.unresolved++;
      parseErrors.push(`pc ${i} op ${op}: ${e.message}`);
      insts[i] = { body: [unresolvedStmt(i, `opcode ${op}: the handler could not be read with its operands (${leaf.text.replace(/\s+/g, ' ').slice(0, 80)})`)], term: null };
      continue;
    }
    const { body, term } = transformBody(ast.body, i, i + 1, { kget, readable, jumpBias });
    // a nested prototype the VM builds with its own wrapper (src/recover/ironbrew1-extract.js): the lifted child function when its data was
    // in the file, otherwise the explicit unresolved marker with the call's own arguments
    substituteClosures(body, i, closures, stats);
    // CLOSURE detection: a call to the child resolver
    annotateClosures(body, stats);
    if (term && term.kind === 'goto' && term.dynamic) stats.dynamicJumps++;
    insts[i] = { body, term };
    stats.lifted++;
  }

  // Build basic blocks. A new block starts at pc 1, at any jump target, and after any branch/return/jump.
  const targets = new Set([1]);
  for (let i = 1; i < n; i++) {
    const t = insts[i].term;
    if (!t) continue;
    if (t.kind === 'goto' && t.to != null) targets.add(t.to);
    if (t.kind === 'branch') { targets.add(t.t); targets.add(t.f); }
  }
  // a jump outside the program (past one beyond its end) means the operands were not read as the handlers read them
  stats.jumpsOutOfRange = 0;
  for (let i = 1; i < n; i++) {
    const t = insts[i].term;
    if (!t) continue;
    const ts = t.kind === 'goto' && t.to != null ? [t.to] : t.kind === 'branch' ? [t.t] : [];
    for (const x of ts) if (!(Number.isInteger(x) && x >= 1 && x <= n)) stats.jumpsOutOfRange++;
  }
  // leaders: targets, and the instruction after any terminator
  const leaders = new Set([1]);
  for (const t of targets) if (t >= 1 && t < n) leaders.add(t);
  for (let i = 1; i < n; i++) {
    const t = insts[i].term;
    if (t && i + 1 < n) leaders.add(i + 1);
  }

  const blocks = new Map();
  const sortedLeaders = [...leaders].filter((l) => l >= 1 && l < n).sort((a, b) => a - b);
  for (let li = 0; li < sortedLeaders.length; li++) {
    const start = sortedLeaders[li];
    const end = li + 1 < sortedLeaders.length ? sortedLeaders[li + 1] : n;
    const stmts = [];
    let term = { kind: 'goto', to: end < n ? end : null };
    for (let i = start; i < end; i++) {
      const inst = insts[i];
      stmts.push(...inst.body);
      if (inst.term) {
        if (inst.term.kind === 'return') term = { kind: 'return', values: inst.term.values && inst.term.values.length ? inst.term.values : null };
        else if (inst.term.kind === 'goto') term = inst.term.dynamic ? { kind: 'exit' } : { kind: 'goto', to: inst.term.to };
        else if (inst.term.kind === 'branch') term = { kind: 'branch', cond: inst.term.cond, t: inst.term.t, f: inst.term.f };
        break; // terminator ends the block
      }
    }
    if (term.kind === 'goto' && term.to === null) term = { kind: 'exit' };
    blocks.set(start, { stmts, term });
  }

  // instructions no path from the entry reaches (dead code the compiler left, or a sign of a wrong decode when there are many)
  {
    const seen = new Set();
    const stack = [1];
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id) || !blocks.has(id)) continue;
      seen.add(id);
      const t = blocks.get(id).term;
      for (const s of (t.kind === 'goto' ? [t.to] : t.kind === 'branch' ? [t.t, t.f] : [])) if (s != null) stack.push(s);
    }
    stats.unreachable = 0;
    for (let li = 0; li < sortedLeaders.length; li++) {
      if (seen.has(sortedLeaders[li])) continue;
      const end = li + 1 < sortedLeaders.length ? sortedLeaders[li + 1] : n;
      stats.unreachable += end - sortedLeaders[li];
    }
  }
  // Registers a nested function reads or writes (its upvalues are this function's registers, by reference) must keep every store and
  // must not be copied forward: the nested function can run at any call and see, or change, them.
  const captured = new Set();
  for (let i = 1; i < n; i++) if (insts[i]) walkFuncs(insts[i].body, (f) => regReads(f.body, captured));
  // the register table itself passed somewhere (an unresolved nested function given `reg` as its upvalues): any register may be read or
  // changed by code this lift cannot see, so every register is treated as captured
  let escapes = false;
  for (let i = 1; i < n && !escapes; i++) if (insts[i]) escapes = regTableEscapes(insts[i].body) || (insts[i].term && regTableEscapes(insts[i].term));
  if (escapes) for (let i = 1; i < n; i++) if (insts[i]) { regReads(insts[i].body, captured); collectWrites(insts[i].body, captured); if (insts[i].term) regReads(insts[i].term, captured); }
  stats.registerTableEscapes = escapes;
  stats.capturedRegisters = [...captured].sort((a, b) => a - b);
  // Liveness over the register CFG: the registers live at entry are the ones read before any write (the function's inputs).
  const live = computeLiveness(blocks);
  stats.liveAtEntry = [...(live.liveIn.get(1) || [])].sort((a, b) => a - b);
  // Readable mode: sound copy-propagation + dead-store elimination over the register CFG, so single-use temporaries
  // fold into their uses and dead scratch writes disappear, before the graph is structured.
  if (readable) optimizeBlocks(blocks, captured, live);

  // Structure the control-flow graph.
  let bodyStmts;
  let structured = true;
  const helpers = {
    negate: (c) => (c.type === 'Unary' && c.op === 'not' ? c.arg : { type: 'Unary', op: 'not', arg: c.type === 'Binary' ? { type: 'Paren', expr: c } : c }),
    makeReturn: (values) => ({ type: 'Return', values: values || [] }),
  };
  const r = structureBlocks(blocks, 1, helpers);
  if (r.ok) bodyStmts = r.stmts;
  else { structured = false; bodyStmts = linearFallback(blocks, sortedLeaders); }
  stats.structured = structured;
  stats.parseErrors = parseErrors.length;
  stats.childProtos = [...stats.childProtos];

  const source = emitFunction(bodyStmts, meta, stats, index);
  return { source, stats, body: bodyStmts };
}

/**
 * Call structure(), and when it refuses a convergent block ("block X would be emitted twice"), tail-duplicate that
 * block into its predecessors and retry. This resolves the reducible join/short-circuit patterns IronBrew's control
 * flow produces (e.g. an environment-check chain whose failure arm every check jumps to) without touching the shared
 * structurer. Bounded; if duplication cannot help (a genuine loop multi-entry / irreducible graph) it gives up and the
 * caller falls back to a labelled-goto emission.
 */
function structureBlocks(blocksIn, entry, helpers) {
  let blocks = new Map([...blocksIn].map(([k, v]) => [k, { stmts: v.stmts, term: { ...v.term } }]));
  const MAX = 400;
  for (let attempt = 0; attempt < MAX; attempt++) {
    try {
      return { ok: true, stmts: structure(blocks, entry, helpers) };
    } catch (e) {
      if (!(e instanceof CfgError)) throw e;
      const m = /block (\S+) would be emitted twice/.exec(e.message);
      if (!m) return { ok: false };
      const idRaw = m[1];
      const id = blocks.has(idRaw) ? idRaw : blocks.has(Number(idRaw)) ? Number(idRaw) : idRaw;
      if (!duplicateForPreds(blocks, id, entry)) return { ok: false };
    }
  }
  return { ok: false };
}

function termSuccs(t) { return t.kind === 'goto' ? [t.to] : t.kind === 'branch' ? [t.t, t.f] : []; }
function retargetTerm(t, from, to) {
  if (t.kind === 'goto' && t.to === from) t.to = to;
  else if (t.kind === 'branch') { if (t.t === from) t.t = to; if (t.f === from) t.f = to; }
}

/** Tail-duplicate block `id`: give every predecessor past the first its own private copy. Returns false if it can't help. */
function duplicateForPreds(blocks, id, entry) {
  const preds = [];
  for (const [pid, b] of blocks) for (const s of termSuccs(b.term)) if (s === id) preds.push(pid);
  if (preds.length <= 1) return false; // not actually multi-entry; cannot fix this way
  const target = blocks.get(id);
  if (!target) return false;
  // a self-reaching block (loop header) cannot be duplicated away safely
  if (termSuccs(target.term).includes(id)) return false;
  let copyN = 0;
  // keep the original for the first predecessor; clone for the rest
  for (let i = 1; i < preds.length; i++) {
    const pid = preds[i];
    const copyId = `${id}#${++copyN}`;
    blocks.set(copyId, { stmts: target.stmts.map((s) => s), term: { ...target.term } });
    retargetTerm(blocks.get(pid).term, id, copyId);
  }
  if (id === entry) return false; // never duplicate the entry
  return true;
}

// --- readable-mode register optimisation over the basic-block CFG ---------------------------------------------------

const isRegNode = (x) => x && x.type === 'Index' && x.obj && x.obj.type === 'Name' && x.obj.name === 'reg' && x.key && x.key.type === 'Number';
const regOf = (x) => x.key.value;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// fold a single Binary(Number,Number) node, and tidy t["Ident"] -> t.Ident; otherwise return the node unchanged
function foldArith(o) {
  if (o && o.type === 'Binary' && o.left && o.left.type === 'Number' && o.right && o.right.type === 'Number') {
    const a = o.left.value, b = o.right.value;
    const v = o.op === '+' ? a + b : o.op === '-' ? a - b : o.op === '*' ? a * b : o.op === '%' ? ((a % b) + b) % b : o.op === '/' && b !== 0 ? a / b : null;
    if (v != null && Number.isFinite(v)) return { type: 'Number', value: v };
  }
  if (o && o.type === 'Index' && o.key && o.key.type === 'String' && IDENT_RE.test(o.key.value)) o.dot = true;
  return o;
}
const isSimple = (st) => st && (st.type === 'Assign' || st.type === 'CallStmt' || st.type === 'Local');
function plainDef(st) { // `reg[d] = rhs` -> d, else null
  if (st && st.type === 'Assign' && st.targets.length === 1 && isRegNode(st.targets[0]) && st.values.length === 1) return regOf(st.targets[0]);
  return null;
}
function hasCall(node) {
  let f = false;
  (function w(n) { if (f || !n || typeof n !== 'object') return; if (Array.isArray(n)) return n.forEach(w); if (n.type === 'Call' || n.type === 'MethodCall') { f = true; return; } for (const k in n) if (k !== 'type') w(n[k]); })(node);
  return f;
}
// register reads in a node; when isTarget, the outermost reg[k] is a write (skip), nested ones are reads
function regReads(node, out, isTarget = false) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) return node.forEach((n) => regReads(n, out, isTarget));
  if (isRegNode(node)) { if (!isTarget) out.add(regOf(node)); else regReads(node.key, out, false); return; }
  for (const k in node) if (k !== 'type') regReads(node[k], out, false);
}
// collect every register that is written (an assignment target reg[k]) anywhere inside a statement/subtree
function collectWrites(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) return node.forEach((n) => collectWrites(n, out));
  if (node.type === 'Assign') for (const t of node.targets) if (isRegNode(t)) out.add(regOf(t));
  if (node.type === 'Local') { /* locals are not registers */ }
  for (const k in node) if (k !== 'type') collectWrites(node[k], out);
}
function stmtReads(st) {
  const r = new Set();
  const d = plainDef(st);
  if (d != null) regReads(st.values[0], r);
  else {
    for (const t of (st.targets || [])) regReads(t, r, true);
    regReads(st.values || st, r);
    if (!st.targets) regReads(st, r);
  }
  return r;
}
function termReads(term) {
  const r = new Set();
  if (!term) return r;
  if (term.kind === 'branch') regReads(term.cond, r);
  if (term.kind === 'return' && term.values) regReads(term.values, r);
  return r;
}

function computeLiveness(blocks) {
  const ids = [...blocks.keys()];
  const succ = (b) => (b.term.kind === 'goto' ? [b.term.to] : b.term.kind === 'branch' ? [b.term.t, b.term.f] : []).filter((x) => x != null && blocks.has(x));
  // use/def per block (use = upward-exposed reads; terminator reads count as uses after the stmts)
  const useB = new Map(), defB = new Map();
  for (const [id, b] of blocks) {
    const use = new Set(), def = new Set();
    for (const st of b.stmts) {
      if (!isSimple(st)) {
        // opaque control statement (a handler's own loop/if): conservatively treat every reg it reads as an
        // upward-exposed use, and every reg it writes (assignment targets anywhere inside) as a def.
        const rd = new Set(); regReads(st, rd);
        for (const r of rd) if (!def.has(r)) use.add(r);
        collectWrites(st, def);
        continue;
      }
      for (const r of stmtReads(st)) if (!def.has(r)) use.add(r);
      const d = plainDef(st); if (d != null) def.add(d);
    }
    for (const r of termReads(b.term)) if (!def.has(r)) use.add(r);
    useB.set(id, use); defB.set(id, def);
  }
  // backward dataflow for liveOut
  const liveIn = new Map(), liveOut = new Map();
  for (const id of ids) { liveIn.set(id, new Set()); liveOut.set(id, new Set()); }
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of ids) {
      const b = blocks.get(id);
      const out = new Set();
      for (const s of succ(b)) for (const r of liveIn.get(s)) out.add(r);
      const inn = new Set(out);
      for (const r of defB.get(id)) inn.delete(r);
      for (const r of useB.get(id)) inn.add(r);
      if (inn.size !== liveIn.get(id).size || out.size !== liveOut.get(id).size) changed = true;
      liveIn.set(id, inn); liveOut.set(id, out);
    }
  }
  return { liveIn, liveOut };
}

function optimizeBlocks(blocks, captured = new Set(), live = computeLiveness(blocks)) {
  // per-block copy-prop + dead-store elimination
  for (const [id, b] of blocks) {
    b.stmts = copyPropBlock(b.stmts, b.term, live.liveOut.get(id), captured);
  }
}

/** Is the register table `reg` used as a value (not only indexed)? */
function regTableEscapes(node) {
  let found = false;
  (function w(n, parentIsIndexObj) {
    if (found || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach((x) => w(x, false)); return; }
    if (n.type === 'Func') return;
    if (n.type === 'Name' && n.name === 'reg' && !parentIsIndexObj) { found = true; return; }
    if (n.type === 'Index') { w(n.obj, true); w(n.key, false); return; }
    for (const k in n) if (k !== 'type') w(n[k], false);
  })(node, false);
  return found;
}

/** Call fn on every function expression in a subtree (not descending into it). */
function walkFuncs(node, fn) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((x) => walkFuncs(x, fn)); return; }
  if (node.type === 'Func') { fn(node); return; }
  for (const k in node) if (k !== 'type') walkFuncs(node[k], fn);
}

/** Replace the VM's own closure-building call (`__qs_wrap(...)`) with the nested function, or with the unresolved marker. */
function substituteClosures(body, i, closures, stats) {
  const visit = (node) => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) { for (let k = 0; k < node.length; k++) node[k] = visit(node[k]); return node; }
    if (node.type === 'Call' && node.fn && node.fn.type === 'Name' && node.fn.name === '__qs_wrap') {
      const child = closures ? closures(i, node) : null;
      if (child) { stats.nestedLifted++; return child; }
      return { type: 'Call', fn: { type: 'Name', name: '__ib1_resolve_child' }, args: node.args.map(visit) };
    }
    for (const k in node) if (k !== 'type' && node[k] && typeof node[k] === 'object') node[k] = visit(node[k]);
    return node;
  };
  visit(body);
}

function copyPropBlock(stmts, term, liveOut, captured = new Set()) {
  // count reads per reg within the block (incl terminator) and after each index
  const n = stmts.length;
  // readsAfter[i][r]: whether reg r is read at a statement index > i (or in terminator) before being redefined
  // We compute, for a def at i of reg d, the set of use indices of d after i until redef.
  const out = stmts.map((s) => s);
  const avail = new Map(); // reg -> { exprHolder, defIdx, se }
  const deleted = new Set();

  const usesAfter = (reg, from) => {
    const idxs = [];
    for (let j = from + 1; j < n; j++) {
      const st = out[j];
      if (!isSimple(st)) { const rr = new Set(); regReads(st, rr); if (rr.has(reg)) idxs.push(j); const d = plainDef(st); if (d === reg) return { idxs, redef: true }; continue; }
      const rd = stmtReads(st); if (rd.has(reg)) idxs.push(j);
      if (plainDef(st) === reg) return { idxs, redef: true };
    }
    const tr = termReads(term); if (tr.has(reg)) idxs.push('term');
    return { idxs, redef: false };
  };

  const isLit = (e) => e && (e.type === 'Number' || e.type === 'String' || e.type === 'True' || e.type === 'False' || e.type === 'Nil' || (e.type === 'Name' && e.__global));
  const clone = (e) => (e && typeof e === 'object' ? JSON.parse(JSON.stringify(e)) : e);
  const readsCaptured = (e) => { if (!captured.size) return false; const rr = new Set(); regReads(e, rr); for (const r of rr) if (captured.has(r)) return true; return false; };
  const inlineOK = (reg) => {
    const a = avail.get(reg);
    if (!a) return null;
    // a literal / global name is free to duplicate into every use; the dead def is removed afterwards
    if (isLit(a.expr)) return { lit: true, expr: clone(a.expr) };
    const { idxs, redef } = usesAfter(reg, a.defIdx);
    // otherwise inline only a single-use temporary whose value does not escape the block
    if (idxs.length !== 1) return null;
    if (!redef && liveOut.has(reg)) return null; // value escapes the block through this def
    return { lit: false, expr: a.expr, defIdx: a.defIdx };
  };

  function subReads(node) {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(subReads);
    if (isRegNode(node)) { const a = inlineOK(regOf(node)); if (a) { if (!a.lit) { deleted.add(a.defIdx); avail.delete(regOf(node)); } return a.expr; } return node; }
    const o = {};
    for (const k in node) o[k] = k === 'type' ? node[k] : subReads(node[k]);
    return foldArith(o);
  }

  for (let i = 0; i < n; i++) {
    let st = out[i];
    if (!isSimple(st)) { avail.clear(); continue; } // opaque control statement: barrier
    const d = plainDef(st);
    if (d != null) {
      const rhs = subReads(st.values[0]);
      out[i] = { ...st, values: [rhs] };
      const se = hasCall(rhs);
      if (se) for (const [r, a] of [...avail]) if (a.se) avail.delete(r);
      for (const [r, a] of [...avail]) { const rr = new Set(); regReads(a.expr, rr); if (rr.has(d)) avail.delete(r); }
      // a captured register is never copied forward, and a function expression is left where the VM built it
      if (!captured.has(d) && rhs.type !== 'Func') avail.set(d, { expr: rhs, defIdx: i, se: se || readsCaptured(rhs) });
    } else {
      out[i] = subReads(st);
      if (hasCall(out[i])) for (const [r, a] of [...avail]) if (a.se) avail.delete(r);
    }
  }
  // substitute into terminator (branch cond / return values)
  if (term && term.kind === 'branch') term.cond = subReads(term.cond);
  if (term && term.kind === 'return' && term.values) term.values = term.values.map(subReads);

  // dead-store elimination: drop a pure `reg[d]=rhs` with no later read in the block, when the register is either
  // overwritten later in the block (redef) or not live-out (so the value is genuinely dead).
  for (let i = 0; i < n; i++) {
    if (deleted.has(i)) continue;
    const st = out[i];
    const d = plainDef(st);
    if (d == null || hasCall(st.values[0]) || captured.has(d)) continue;
    const { idxs, redef } = usesAfter(d, i);
    if (idxs.length === 0 && (redef || !liveOut.has(d))) deleted.add(i);
  }
  return out.filter((_, i) => !deleted.has(i));
}

/**
 * An instruction that was not lifted. It is kept as an explicit stop, `error("IB1_UNRESOLVED: …")`, not as a comment: a comment is lost in the
 * later passes, and the instruction would vanish without trace (a loop whose step was not lifted would become an endless loop). Reaching the
 * stop raises with the reason, like Luraph's LURAPH_UNRECOVERED; nothing is guessed in its place.
 */
function unresolvedStmt(pc, text) {
  return { type: 'CallStmt', call: { type: 'Call', fn: { type: 'Name', name: 'error' }, args: [{ type: 'String', value: `IB1_UNRESOLVED: ${text} (instruction ${pc})` }] } };
}

function annotateClosures(body, stats) {
  // Track simple literal bindings in this handler body so a resolver call `__ib1_resolve_child(eak, ...)` whose index
  // is a local (e.g. `local eaj, eak = 9, 4`) can still be reported as a concrete child-prototype number.
  const consts = new Map();
  for (const st of body) {
    if (st.type === 'Local' && st.values && st.values.length) {
      st.ids.forEach((id, k) => { const v = st.values[k]; if (v && v.type === 'Number') consts.set(id.name, v.value); });
    }
  }
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.type === 'Call' && node.fn && node.fn.type === 'Name' && node.fn.name === '__ib1_resolve_child') {
      stats.closureSites++;
      const arg = node.args && node.args[0];
      if (arg && arg.type === 'Number') stats.childProtos.add(arg.value);
      else if (arg && arg.type === 'Name' && consts.has(arg.name)) stats.childProtos.add(consts.get(arg.name));
    }
    for (const k in node) if (k !== 'type') visit(node[k]);
  }
  visit(body);
}

/** Fallback when the graph is irreducible: emit blocks linearly with labels and explicit (commented) jumps. */
function linearFallback(blocks, order) {
  const out = [];
  for (const id of order) {
    const b = blocks.get(id);
    if (!b) continue;
    out.push({ type: 'Label', name: 'L' + id });
    out.push(...b.stmts);
    const t = b.term;
    if (t.kind === 'goto' && t.to != null) out.push({ type: 'Goto', label: 'L' + t.to });
    else if (t.kind === 'return') out.push({ type: 'Return', values: t.values || [] });
    else if (t.kind === 'branch') {
      out.push({ type: 'If', clauses: [{ cond: t.cond, body: [{ type: 'Goto', label: 'L' + t.t }] }], orelse: [{ type: 'Goto', label: 'L' + t.f }] });
    } else if (t.kind === 'exit') out.push({ type: 'Return', values: [] });
  }
  return out;
}

function emitFunction(bodyStmts, meta, stats, index) {
  // Render body, post-processing the __ib1_note markers into real Lua comments.
  const chunk = { type: 'Chunk', body: bodyStmts };
  let rendered;
  try {
    rendered = print(chunk);
  } catch (e) {
    rendered = `-- (printer error: ${e.message})`;
  }
  rendered = rendered.replace(/__ib1_note\((".*?")\)/g, (_, s) => `-- note: ${JSON.parse(s)}`);

  const params = [];
  for (let p = 1; p <= (meta.params || 0); p++) params.push('a' + p);
  if (meta.vararg) params.push('...');
  const head = `local function ib1_proto_${index}(${params.join(', ')})`;
  const regDecl = meta.regsFromArgs ? '  local reg = {...}         -- VM registers, the arguments first' : `  local reg = {}            -- ${meta.nregs} VM registers`;
  const childNote = stats.childProtos.length
    ? `  -- CLOSURE sites build child prototypes [${stats.childProtos.join(', ')}] via __ib1_resolve_child; these are\n  -- decrypted lazily by the interpreter at run time and are NOT statically recoverable from the sample.`
    : '';
  const indented = rendered.split('\n').map((l) => (l ? '  ' + l : l)).join('\n');
  return [head, regDecl, childNote, indented, 'end'].filter(Boolean).join('\n');
}
