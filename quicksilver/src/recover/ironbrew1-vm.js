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
function renderLeaf(text, i, cols) {
  let s = text;
  for (const c of COLS) {
    const arr = cols[c];
    const re = new RegExp('\\b' + c + '\\[yx\\]', 'g');
    s = s.replace(re, () => formatNum(arr ? arr[i] : 0));
  }
  // A bare `yx` used as a value (not an assignment target) -> the pc literal. Assignments `yx =` are preserved.
  s = s.replace(/\byx\b(?!\s*=[^=])/g, String(i));
  return s;
}

function formatNum(v) {
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (v === null || v === undefined) return 'nil';
  return String(v);
}

/**
 * Transform a parsed handler body. Returns { body: Stmt[], term } where term is a CFG terminator
 * ({kind:'goto'|'branch'|'return'}) or null for fallthrough. Register and primitive names are rewritten in place.
 */
function transformBody(stmts, i, nextPc) {
  let term = null;

  // Rewrite Name nodes for primitives, and detect/strip pc assignments.
  function isPc(node) {
    return node && node.type === 'Name' && node.name === 'yx';
  }
  function rewriteExpr(e) {
    if (!e || typeof e !== 'object') return e;
    if (Array.isArray(e)) return e.map(rewriteExpr);
    if (e.type === 'Name' && PRIM_NAMES[e.name]) return { ...e, name: PRIM_NAMES[e.name] };
    const out = {};
    for (const k in e) out[k] = k === 'type' ? e[k] : rewriteExpr(e[k]);
    return out;
  }

  // Extract a jump target from an expression that assigns yx. Returns a number, or null if not statically resolvable.
  function jumpTarget(valueExpr) {
    if (valueExpr && valueExpr.type === 'Number') return valueExpr.value;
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
export function liftPrototype({ cols, leafFor, meta, index = 0 }) {
  const yf = cols.yf;
  const n = yf.length; // instruction count + 1 (1-indexed)
  const insts = new Array(n);
  const stats = { instructions: n - 1, lifted: 0, closureSites: 0, dynamicJumps: 0, unresolved: 0, childProtos: new Set() };
  const parseErrors = [];

  for (let i = 1; i < n; i++) {
    const op = yf[i];
    const leaf = leafFor(op);
    if (!leaf) { stats.unresolved++; insts[i] = { body: [commentStmt(`opcode ${op}: handler not resolved`)], term: null }; continue; }
    let ast;
    try {
      ast = parse(renderLeaf(leaf.text, i, cols));
    } catch (e) {
      stats.unresolved++;
      parseErrors.push(`pc ${i} op ${op}: ${e.message}`);
      insts[i] = { body: [commentStmt(`opcode ${op}: ${leaf.text.replace(/\s+/g, ' ').slice(0, 80)}`)], term: null };
      continue;
    }
    const { body, term } = transformBody(ast.body, i, i + 1);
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

  // Structure the control-flow graph.
  let bodyStmts;
  let structured = true;
  const helpers = {
    negate: (c) => (c.type === 'Unary' && c.op === 'not' ? c.arg : { type: 'Unary', op: 'not', arg: c.type === 'Binary' ? { type: 'Paren', expr: c } : c }),
    makeReturn: (values) => ({ type: 'Return', values: values || [] }),
  };
  try {
    bodyStmts = structure(blocks, 1, helpers);
  } catch (e) {
    structured = false;
    if (!(e instanceof CfgError)) throw e;
    bodyStmts = linearFallback(blocks, sortedLeaders);
  }
  stats.structured = structured;
  stats.parseErrors = parseErrors.length;
  stats.childProtos = [...stats.childProtos];

  const source = emitFunction(bodyStmts, meta, stats, index);
  return { source, stats };
}

function commentStmt(text) {
  // represented as a call to a no-op marker so the printer renders it; rendered specially in emitFunction
  return { type: 'CallStmt', call: { type: 'Call', fn: { type: 'Name', name: '__ib1_note' }, args: [{ type: 'String', value: text }] } };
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
  const regDecl = `  local reg = {}            -- ${meta.nregs} VM registers`;
  const childNote = stats.childProtos.length
    ? `  -- CLOSURE sites build child prototypes [${stats.childProtos.join(', ')}] via __ib1_resolve_child; these are\n  -- decrypted lazily by the interpreter at run time and are NOT statically recoverable from the sample.`
    : '';
  const indented = rendered.split('\n').map((l) => (l ? '  ' + l : l)).join('\n');
  return [head, regDecl, childNote, indented, 'end'].filter(Boolean).join('\n');
}
