// IronBrew-1-style register VM: from the script itself to the data the lifter needs (src/recover/ironbrew1-vm.js), then to Lua.
//
// The lifter takes the opcode/operand columns, the constant pool and the dispatcher's handler leaves and turns them into structured Lua. This
// module finds all of that in a script, without knowing the generator's names in advance, and in stages:
//
//   1 identify    the dispatcher: a loop whose first statement reads the opcode from a column indexed by the program counter
//                 (`local OP = COL[PC]`), followed by a decision tree on OP (a binary search of `if OP <= n` / `OP == n` tests).
//                 Whether the loop advances the counter after the handler (`PC = PC + 1`) decides where a jump lands.
//   2 roles       the names the handlers use, by what they do: columns are the names indexed by PC; the register file is the most-indexed
//                 name that is also written; the constant pool and the environment are the pair of the `ENV[POOL[...]]` pattern (the pool
//                 is never written); the child-prototype resolver is the function called with PC. They are mapped to the lifter's
//                 canonical names (yf / yb … for columns, yx for the pc, ys, xj, wz, xi); any other name that would collide is renamed.
//   3 opcodes     the handler leaves, each with the opcode values that reach it (the decision tree read as integer ranges).
//   4 bytecode    the decoded columns and constants, read with the file's own deserialiser in the sandbox: a capture call is inserted
//                 immediately before the dispatch loop and stops the run there, so the deserialiser has run and no instruction has.
//                 Nothing of the program executes. This reaches the main prototype only: IronBrew 1 decrypts a child prototype when its
//                 CLOSURE instruction runs, which this never lets happen.
//   5 lift        src/recover/ironbrew1-vm.js liftPrototype (instructions -> IR -> basic blocks -> structured control flow),
//   6 generate    then src/recover/ironbrew1-readable.js (registers to locals, constants inlined) for readable Lua.
//
// Every stage either understands what it looks at or throws Ib1ExtractError with the reason; the caller keeps the original tree.

import { walk, clone } from '../core/walk.js';
import { print } from '../core/printer.js';
import { createMachine } from '../sandbox/sandbox.js';
import { compileAst, callValue } from '../sandbox/interp.js';
import { LuaTable, NativeFunction, SandboxLimit } from '../sandbox/value.js';
import { liftPrototype } from './ironbrew1-vm.js';
import { reconstructReadable } from './ironbrew1-readable.js';

export class Ib1ExtractError extends Error {}
const fail = (m) => { throw new Ib1ExtractError(m); };
const unparen = (e) => { while (e && e.type === 'Paren') e = e.expr; return e; };
const isName = (e, n) => { const x = unparen(e); return !!x && x.type === 'Name' && (n === undefined || x.name === n); };

// the lifter's canonical names (src/recover/ironbrew1-vm.js renderLeaf / transformBody / PRIM_NAMES)
const OPCODE_COL = 'yf';
const OPERAND_COLS = ['yb', 'yc', 'xz', 'yg', 'yd', 'ya', 'xy'];
const CANON = { pc: 'yx', reg: 'ys', pool: 'xj', env: 'wz', resolver: 'xi' };
const PRIMS = new Set(['ys', 'wz', 'xj', 'xk', 'xb', 'xx', 'xd', 'xi', 'bl', 'o', 'bo', 'yx', OPCODE_COL, ...OPERAND_COLS, 'K', 'env', 'reg']);

// ---- stage 1: the dispatcher -------------------------------------------------------------------------------------------------------------

/** Statement lists with the function each belongs to, in source order. */
function blocksWithFunc(chunk) {
  const out = [];
  const visit = (node, func) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const n of node) visit(n, func); return; }
    const f = node.type === 'Func' ? node : func;
    const lists = [];
    switch (node.type) {
      case 'Chunk': case 'Do': case 'While': case 'Repeat': case 'NumFor': case 'GenFor': case 'Func': lists.push(node.body); break;
      case 'If': for (const c of node.clauses) lists.push(c.body); if (node.orelse) lists.push(node.orelse); break;
      default: break;
    }
    for (const l of lists) out.push({ block: l, func: f });
    for (const k of Object.keys(node)) {
      if (k === 'comments' || k === 'trailing') continue;
      const v = node[k];
      if (v && typeof v === 'object') visit(v, f);
    }
  };
  visit(chunk, null);
  return out;
}

/** Does this If test the opcode variable in its first clause (a decision-tree node)? */
function testsOp(s, op) {
  if (!s || s.type !== 'If') return false;
  return !!rangeOfCond(s.clauses[0].cond, op);
}

/**
 * Find the register-VM dispatchers of a chunk.
 * @returns {{loop, block, index, func, pc, op, opCol, tree, bias}[]}
 */
export function findDispatchers(chunk) {
  const found = [];
  for (const { block, func } of blocksWithFunc(chunk)) {
    block.forEach((s, index) => {
      if (s.type !== 'While' && s.type !== 'Repeat') return;
      const body = s.body;
      if (!body.length) return;
      const first = body[0];
      let op = null; let read = null;
      if (first.type === 'Local' && first.ids.length === 1 && first.values.length === 1) { op = first.ids[0].name; read = unparen(first.values[0]); }
      else if (first.type === 'Assign' && first.targets.length === 1 && isName(first.targets[0]) && first.values.length === 1) { op = unparen(first.targets[0]).name; read = unparen(first.values[0]); }
      if (!read || read.type !== 'Index' || !isName(read.obj) || !isName(read.key)) return;
      const opCol = unparen(read.obj).name;
      const pc = unparen(read.key).name;
      if (opCol === pc || op === pc) return;
      const treeAt = body.findIndex((x, i) => i > 0 && testsOp(x, op));
      if (treeAt < 0) return;
      // where a jump lands: after the tree, `PC = PC + 1` advances the counter (a jump to n continues at n + 1)
      let bias = 0; let advanceBefore = false;
      const isAdvance = (x) => x.type === 'Assign' && x.targets.length === 1 && isName(x.targets[0], pc) && x.values.length === 1 && (() => {
        const v = unparen(x.values[0]);
        return v.type === 'Binary' && v.op === '+' && ((isName(v.left, pc) && v.right.type === 'Number' && v.right.value === 1) || (isName(v.right, pc) && v.left.type === 'Number' && v.left.value === 1));
      })();
      for (let i = treeAt + 1; i < body.length; i++) if (isAdvance(body[i])) bias = 1;
      for (let i = 1; i < treeAt; i++) if (isAdvance(body[i])) advanceBefore = true;
      found.push({ loop: s, block, index, func, pc, op, opCol, tree: body[treeAt], bias, advanceBefore });
    });
  }
  return found;
}

// ---- stage 3: the handler leaves ---------------------------------------------------------------------------------------------------------

const INF = Number.POSITIVE_INFINITY;
// integer intervals [lo, hi]
const meet = (a, b) => { const out = []; for (const [l1, h1] of a) for (const [l2, h2] of b) { const l = Math.max(l1, l2); const h = Math.min(h1, h2); if (l <= h) out.push([l, h]); } return out; };
const complement = (a) => { const s = [...a].sort((x, y) => x[0] - y[0]); const out = []; let lo = -INF; for (const [l, h] of s) { if (l > lo) out.push([lo, l - 1]); lo = Math.max(lo, h + 1); } if (lo <= INF) out.push([lo, INF]); return out.filter(([l, h]) => l <= h); };

/** The opcode values a comparison of OP with a number lets through, as integer intervals; null when it is not such a comparison. */
function rangeOfCond(cond, op) {
  const c = unparen(cond);
  if (!c || c.type !== 'Binary') return null;
  let { op: rel } = c; let num = null;
  const l = unparen(c.left); const r = unparen(c.right);
  const numOf = (x) => (x && x.type === 'Number' && Number.isFinite(x.value) ? x.value : x && x.type === 'Unary' && x.op === '-' && unparen(x.arg).type === 'Number' ? -unparen(x.arg).value : null);
  if (isName(l, op) && numOf(r) != null) num = numOf(r);
  else if (isName(r, op) && numOf(l) != null) { num = numOf(l); rel = { '<': '>', '>': '<', '<=': '>=', '>=': '<=', '==': '==', '~=': '~=' }[rel]; }
  else return null;
  switch (rel) {
    case '<': return [[-INF, Math.ceil(num) - 1]];
    case '<=': return [[-INF, Math.floor(num)]];
    case '>': return [[Math.floor(num) + 1, INF]];
    case '>=': return [[Math.ceil(num), INF]];
    case '==': return Number.isInteger(num) ? [[num, num]] : [];
    case '~=': return Number.isInteger(num) ? complement([[num, num]]) : [[-INF, INF]];
    default: return null;
  }
}

/**
 * Read the decision tree into leaves: each with the opcode intervals that reach it and its statements.
 * @returns {{ranges: number[][], body: object[]}[]}
 */
export function readLeaves(tree, op) {
  const out = [];
  const block = (stmts, ranges) => {
    if (!ranges.length) return;   // unreachable arm
    if (stmts.length === 1 && stmts[0].type === 'If' && stmts[0].clauses.every((c) => rangeOfCond(c.cond, op))) return node(stmts[0], ranges);
    out.push({ ranges, body: stmts });
  };
  const node = (s, ranges) => {
    let rest = ranges;
    for (const c of s.clauses) {
      const t = rangeOfCond(c.cond, op);
      block(c.body, meet(rest, t));
      rest = meet(rest, complement(t));
    }
    block(s.orelse || [], rest);
  };
  node(tree, [[-INF, INF]]);
  return out;
}

// ---- stage 2: roles ----------------------------------------------------------------------------------------------------------------------

/** Which of the file's names plays which part, read from the handlers. */
export function inferRoles(d, leaves) {
  const indexedByPc = new Map();
  const indexCount = new Map();
  const written = new Set();
  const pairs = new Map();
  const called = new Map();
  const assignedNames = new Set();
  for (const leaf of leaves) {
    walk(leaf.body, (n) => {
      if (n.type === 'Index' && isName(n.obj)) {
        const o = unparen(n.obj).name;
        if (isName(n.key, d.pc)) indexedByPc.set(o, (indexedByPc.get(o) || 0) + 1);
        indexCount.set(o, (indexCount.get(o) || 0) + 1);
        const k = unparen(n.key);
        if (k.type === 'Index' && isName(k.obj)) { const key = `${o}\u0000${unparen(k.obj).name}`; pairs.set(key, (pairs.get(key) || 0) + 1); }
      }
      if (n.type === 'Assign') for (const t of n.targets) {
        const x = unparen(t);
        if (x.type === 'Index' && isName(x.obj)) written.add(unparen(x.obj).name);
        if (x.type === 'Name') assignedNames.add(x.name);
      }
      if (n.type === 'Call' && isName(n.fn) && (n.args || []).some((a) => isName(a, d.pc))) { const f = unparen(n.fn).name; called.set(f, (called.get(f) || 0) + 1); }
      return undefined;
    });
  }
  const columns = [d.opCol, ...[...indexedByPc.keys()].filter((c) => c !== d.opCol)];
  if (columns.length > 1 + OPERAND_COLS.length) fail(`the handlers index ${columns.length} different names by the program counter; at most ${1 + OPERAND_COLS.length} operand columns are supported`);
  const isCol = (n) => columns.includes(n);
  const regCands = [...indexCount.entries()].filter(([n]) => !isCol(n) && n !== d.pc && written.has(n)).sort((a, b) => b[1] - a[1]);
  const reg = regCands.length ? regCands[0][0] : null;
  let pool = null; let env = null;
  const pairCands = [...pairs.entries()].map(([k, c]) => [k.split('\u0000'), c]).filter(([[e, p]]) => p !== reg && e !== reg && !isCol(p) && !isCol(e) && !written.has(p)).sort((a, b) => b[1] - a[1]);
  if (pairCands.length) [[env, pool]] = pairCands[0];
  const resolverCands = [...called.entries()].filter(([n]) => !isCol(n) && n !== reg).sort((a, b) => b[1] - a[1]);
  const resolver = resolverCands.length ? resolverCands[0][0] : null;
  return { pc: d.pc, op: d.op, columns, reg, pool, env, resolver };
}

/** The rename map from the file's names to the lifter's canonical names, and the canonical names that must be moved out of the way. */
function canonicalMap(roles) {
  const map = new Map();
  map.set(roles.pc, CANON.pc);
  roles.columns.forEach((c, i) => map.set(c, i === 0 ? OPCODE_COL : OPERAND_COLS[i - 1]));
  if (roles.reg) map.set(roles.reg, CANON.reg);
  if (roles.pool) map.set(roles.pool, CANON.pool);
  if (roles.env) map.set(roles.env, CANON.env);
  if (roles.resolver) map.set(roles.resolver, CANON.resolver);
  // a file already written with the canonical names (IronBrew 1 itself) keeps its other primitives (`o`, `bl`, `xb` …), which the lifter
  // knows; in any other file a name that happens to be one of them is an ordinary name and must not be read as that primitive
  const native = roles.pc === CANON.pc && roles.columns[0] === OPCODE_COL;
  return { map, native };
}

/** A handler leaf as canonical text: the file's role names replaced, colliding names moved aside. */
export function canonicalLeafText(body, canon) {
  const copy = clone({ type: 'Chunk', body });
  const taken = new Set(canon.map.values());
  const rename = (name) => {
    if (canon.map.has(name)) return canon.map.get(name);
    if (taken.has(name) || (!canon.native && PRIMS.has(name))) { let n = `${name}_`; while (taken.has(n) || PRIMS.has(n)) n += '_'; return n; }
    return name;
  };
  walk(copy, (n) => {
    if (n.type === 'Name' || n.type === 'Id') n.name = rename(n.name);
    return undefined;
  });
  return print(copy, { comments: false }).trim();
}

// ---- stage 4: the decoded columns and constants (decoder only) ---------------------------------------------------------------------------

const CAPTURE = '__qs_ib1_capture';

function columnOf(v) {
  if (!(v instanceof LuaTable)) return null;
  let max = v.arr.length;
  if (v.hash) for (const k of v.hash.keys()) if (typeof k === 'number' && Number.isInteger(k) && k > max) max = k;
  const out = new Array(max + 1).fill(null);
  out[0] = 0;
  for (let i = 1; i <= max; i++) {
    const x = v.get(i);
    out[i] = typeof x === 'number' || typeof x === 'boolean' ? x : x === undefined ? null : typeof x === 'bigint' ? Number(x) : null;
  }
  return out;
}

function constantsOf(v) {
  if (!(v instanceof LuaTable)) return null;
  const h = {};
  const put = (k, x) => { if (typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean') h[String(k)] = x; else if (typeof x === 'bigint') h[String(k)] = Number(x); };
  v.arr.forEach((x, i) => put(i + 1, x));
  if (v.hash) for (const [k, x] of v.hash) if (typeof k === 'number') put(k, x);
  return { $h: h };
}

/**
 * Run the file's own deserialiser and stop immediately before the dispatch loop: returns the main prototype's columns and constants.
 * The capture call is inserted into a copy of the tree; the original is not touched.
 */
export function captureBytecode(chunk, d, roles, opts = {}) {
  const ast = clone(chunk);
  const copies = findDispatchers(ast).filter((x) => x.pc === d.pc && x.opCol === d.opCol && x.op === d.op);
  const target = copies.find((x) => x.index === d.index && x.block.length === d.block.length) || copies[0];
  if (!target) fail('the dispatcher was not found again in the copy of the tree');
  const names = [...roles.columns, roles.pool || 'nil'];
  const args = names.map((n) => (n === 'nil' ? { type: 'Nil' } : { type: 'Name', name: n }));
  target.block.splice(target.index, 0, { type: 'CallStmt', call: { type: 'Call', fn: { type: 'Name', name: CAPTURE }, args } });
  const m = createMachine({ dialect: opts.dialect || 'luau', fuel: opts.fuel ?? 400_000_000, timeMs: opts.timeMs ?? 30_000, maxDepth: 400 });
  // nothing the deserialiser may not reach: no network, no files; the sandbox has neither
  let captured = null;
  m.globals.set(CAPTURE, new NativeFunction(CAPTURE, (a) => { captured = a; throw new SandboxLimit('halt', 'ib1-capture'); }));
  const t0 = Date.now();
  try {
    callValue(m, compileAst(m, ast, 'ib1-decoder', m.globals), [], '');
  } catch (e) {
    if (!(e instanceof SandboxLimit && e.kind === 'halt')) {
      if (!captured) fail(`the deserialiser did not reach the dispatcher in the sandbox: ${String(e && e.message || e).slice(0, 200)}`);
    }
  }
  if (!captured) fail('the program finished without entering the dispatcher, so there is no main prototype to read');
  const cols = {};
  roles.columns.forEach((c, i) => { cols[i === 0 ? OPCODE_COL : OPERAND_COLS[i - 1]] = columnOf(captured[i]); });
  if (!cols[OPCODE_COL]) fail('the opcode column is not a table when the dispatcher starts');
  const n = cols[OPCODE_COL].length;
  for (const k of [OPCODE_COL, ...OPERAND_COLS]) {
    if (!cols[k]) cols[k] = new Array(n).fill(0);
    else if (cols[k].length < n) cols[k] = cols[k].concat(new Array(n - cols[k].length).fill(null));
  }
  const constants = roles.pool ? constantsOf(captured[roles.columns.length]) : null;
  // anything the run printed before the stop (an audit: nothing of the program may have run, so this is empty for a VM that prints)
  return { cols, constants, ms: Date.now() - t0, printed: m.output.join('') };
}

// ---- stages 5-6: lift --------------------------------------------------------------------------------------------------------------------

/**
 * Find, capture and lift every IronBrew-1-style dispatcher in `chunk` (normally one: the main prototype's interpreter).
 * @param {object} chunk
 * @param {{readable?: boolean, fuel?: number, timeMs?: number, dialect?: string}} [opts]
 * @returns {{vms: object[], blockers: string[]}}
 */
export function liftIronBrew1(chunk, opts = {}) {
  const ds = findDispatchers(chunk);
  if (!ds.length) fail('no register-VM dispatcher (a loop that reads an opcode by the program counter and branches on it) was found');
  const vms = [];
  const blockers = [];
  for (const d of ds) {
    try {
      if (d.advanceBefore) fail('the loop advances the program counter before the handler runs; handlers would read the next instruction’s operands, a shape this reader does not support');
      const leaves = readLeaves(d.tree, d.op);
      if (leaves.length < 2) fail('the decision tree on the opcode has fewer than two handlers');
      const roles = inferRoles(d, leaves);
      const canon = canonicalMap(roles);
      const handlers = leaves.map((l) => ({ ranges: l.ranges, text: canonicalLeafText(l.body, canon) }));
      const leafFor = (op) => handlers.find((h) => h.ranges.some(([lo, hi]) => op >= lo && op <= hi)) || null;
      const cap = captureBytecode(chunk, d, roles, opts);
      const meta = { params: 0, vararg: 1, nregs: '?' };
      const lifted = liftPrototype({ cols: cap.cols, leafFor, meta, index: vms.length, constants: cap.constants, readable: opts.readable !== false, jumpBias: d.bias });
      let source = lifted.source;
      let readable = false;
      if (opts.readable !== false) {
        try { const r = reconstructReadable(lifted.body, meta, lifted.stats, vms.length); if (r && typeof r === 'string') { source = r; readable = true; } } catch { readable = false; }
      }
      const opsUsed = new Set(); for (let i = 1; i < cap.cols[OPCODE_COL].length; i++) opsUsed.add(cap.cols[OPCODE_COL][i]);
      const unhandled = [...opsUsed].filter((op) => !leafFor(op));
      vms.push({
        stmt: d.index, block: d.block, source, readable,
        stats: { ...lifted.stats, handlers: handlers.length, opcodesUsed: opsUsed.size, unhandledOpcodes: unhandled.length, constants: cap.constants ? Object.keys(cap.constants.$h).length : 0, jumpBias: d.bias },
        roles: { ...roles, canonical: Object.fromEntries(canon.map) },
        handlers: handlers.length,
        captureMs: cap.ms,
      });
    } catch (e) {
      if (e instanceof Ib1ExtractError) blockers.push(e.message); else throw e;
    }
  }
  return { vms, blockers };
}
