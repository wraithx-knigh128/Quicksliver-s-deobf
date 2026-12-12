// Register VMs (IronBrew 1 and VMs laid out like it): from the script itself to the data the lifter needs (src/recover/ironbrew1-vm.js),
// then to Lua. Nothing here depends on the generator's names or opcode numbers; every stage reads what the code does.
//
//   1 identify    src/recover/regvm-layout.js finds the interpreter loop by structure (fetch and decode prologue, decision tree or handler
//                 table, column or record instruction layout, counter advanced before or after the handler), ranks the candidates by
//                 register-VM evidence and refuses the others with the reason. The handlers are normalised so that every read of the current
//                 instruction's data is a virtual operand column.
//   2 roles       the names the handlers use, by what they do: the register file is the most-indexed name that is also written; the
//                 constant pool and the environment are the pair of the `ENV[POOL[...]]` pattern (the pool is never written); a lazy child
//                 resolver is the function called with the counter; the VM's own closure builder is an enclosing function of the loop that a
//                 handler calls (its parameters say which argument is the prototype and which the upvalue table).
//   3 opcodes     each handler with the opcode values that reach it (a tree read as integer ranges, or a table's keys).
//   4 bytecode    the file's own decoder, in the sandbox: a capture call inserted before the dispatch loop (in a copy of the tree) receives a
//                 replay closure built from the loop's own prologue. The replay walks every instruction and runs only the prologue (the fetch
//                 and its decode) and records what each handler would read: the decoded opcode, every operand, the counter. No handler runs,
//                 so no instruction of the program executes. When the VM keeps its prototypes as records it built up front, a CLOSURE
//                 instruction's prototype is found by evaluating the instruction's own prototype operand (a table read, never a call) and the
//                 same replay is run on that record: nested functions whose data is in the file are read like the main one. A child that a
//                 resolver decrypts only when CLOSURE runs (IronBrew 1's own) is not in reach and stays `__ib1_resolve_child(...)`.
//   5 validate    the decoded program is checked before it is believed: the share of instructions that select a handler, jump targets inside
//                 the program, and the counter offset the replay saw. A capture that fails these is refused with the numbers, not lifted.
//   6 lift        src/recover/ironbrew1-vm.js liftPrototype (instructions -> IR -> basic blocks -> structured control flow), nested
//                 functions inserted where the VM builds them (their upvalues are the parent's registers, by reference, as in the VM);
//   7 generate    src/recover/ironbrew1-readable.js (registers to locals, constants inlined, nested functions named by scope).
//
// Every stage either understands what it looks at or throws Ib1ExtractError with the reason; the caller keeps the original tree.

import { walk, clone } from '../core/walk.js';
import { parse } from '../core/parser.js';
import { createMachine } from '../sandbox/sandbox.js';
import { compileAst, callValue } from '../sandbox/interp.js';
import { LuaTable, LuaFunction, NativeFunction, SandboxLimit } from '../sandbox/value.js';
import { liftPrototype } from './ironbrew1-vm.js';
import { reconstructReadable } from './ironbrew1-readable.js';
import {
  Ib1ExtractError, fail, unparen, isName, textOf, VC,
  readLeaves, loopsInContext, surveyDispatchers, findDispatchers, normaliseLeaves, vmEvidence, statementsBefore, describeLayout, someLeafAdvances,
} from './regvm-layout.js';

export { Ib1ExtractError, readLeaves, findDispatchers, surveyDispatchers, describeLayout };

// the lifter's canonical names (src/recover/ironbrew1-vm.js renderLeaf / transformBody / PRIM_NAMES)
const OPCODE_COL = 'yf';
const OPERAND_COLS = ['yb', 'yc', 'xz', 'yg', 'yd', 'ya', 'xy'];
const CANON = { pc: 'yx', reg: 'ys', pool: 'xj', env: 'wz', resolver: 'xi', wrap: '__qs_wrap', upv: 'xb' };
const PRIMS = new Set(['ys', 'wz', 'xj', 'xk', 'xb', 'xx', 'xd', 'xi', 'bl', 'o', 'bo', 'yx', OPCODE_COL, ...OPERAND_COLS, 'K', 'env', 'reg', 'upvals', CANON.wrap]);
const operandCol = (k) => (k < OPERAND_COLS.length ? OPERAND_COLS[k] : `qc${k + 1}`);
const MAX_PROTOS = 400;

// ---- stage 2: roles ----------------------------------------------------------------------------------------------------------------------

/** The normalised leaves of a dispatcher (computed once; raw leaves from readLeaves are accepted too). */
function normOf(d, leaves) {
  if (leaves && leaves.length && leaves[0].normalised) return d.norm && d.norm.leaves === leaves ? d.norm : { leaves, vcols: (d.norm && d.norm.vcols) || [], columns: (d.norm && d.norm.columns) || [] };
  if (d.norm && (!leaves || leaves === d.rawLeaves)) return d.norm;
  d.norm = normaliseLeaves(d, leaves || d.rawLeaves || readLeaves(d.tree, d.op));
  return d.norm;
}

/** Which of the file's names plays which part, read from the handlers. */
export function inferRoles(d, leaves) {
  const norm = normOf(d, leaves);
  const L = norm.leaves.filter((l) => !l.problem);
  const isVc = (n) => n.startsWith(VC);
  const indexCount = new Map();
  const byOperand = new Map();
  const written = new Set();
  const pairs = new Map();
  const called = new Map();
  for (const leaf of L) {
    walk(leaf.body, (n) => {
      if (n.type === 'Func') return false;
      if (n.type === 'Index' && isName(n.obj)) {
        const o = unparen(n.obj).name;
        indexCount.set(o, (indexCount.get(o) || 0) + 1);
        let operandKey = false;
        walk(n.key, (k) => { if (k.type === 'Index' && isName(k.obj) && isVc(unparen(k.obj).name)) operandKey = true; return undefined; });
        if (operandKey) byOperand.set(o, (byOperand.get(o) || 0) + 1);
        const k = unparen(n.key);
        if (k.type === 'Index' && isName(k.obj)) { const key = `${o}\u0000${unparen(k.obj).name}`; pairs.set(key, (pairs.get(key) || 0) + 1); }
      }
      if (n.type === 'Assign') for (const t of n.targets) { const x = unparen(t); if (x.type === 'Index' && isName(x.obj)) written.add(unparen(x.obj).name); }
      if (n.type === 'Call' && isName(n.fn)) {
        const f = unparen(n.fn).name;
        const withPc = (n.args || []).some((a) => isName(a, d.pc));
        called.set(f, { pc: ((called.get(f) || {}).pc || 0) + (withPc ? 1 : 0), all: ((called.get(f) || {}).all || 0) + 1 });
      }
      return undefined;
    });
  }
  const columnsFile = [d.layout === 'record' ? d.code : d.opCol, ...norm.columns.filter((c) => c !== d.opCol)];
  const skip = new Set([d.pc, ...columnsFile]);
  const isOther = (name) => !isVc(name) && !skip.has(name);
  const regCands = [...indexCount.entries()].filter(([n]) => isOther(n) && written.has(n) && byOperand.has(n)).sort((a, b) => b[1] - a[1]);
  const reg = regCands.length ? regCands[0][0] : null;
  // the VM's own closure builder: an enclosing function of the loop that a handler calls
  const enclosing = new Map(d.funcs.map((f, depth) => [f.name, { ...f, depth }]).filter(([name]) => name));
  let wrap = null;
  for (const [name] of called) if (enclosing.has(name)) { wrap = name; break; }
  const wrapParams = wrap ? enclosing.get(wrap).params : [];
  // the upvalue table: a parameter of the closure builder the handlers index
  const upv = wrapParams.find((p) => indexCount.has(p) && p !== reg) || null;
  let pool = null; let env = null;
  const pairCands = [...pairs.entries()].map(([k, c]) => [k.split('\u0000'), c])
    .filter(([[e, p]]) => p !== reg && e !== reg && isOther(p) && isOther(e) && !written.has(p) && p !== upv && e !== upv).sort((a, b) => b[1] - a[1]);
  if (pairCands.length) [[env, pool]] = pairCands[0];
  if (!pool) {
    const poolCands = [...byOperand.entries()].filter(([n]) => isOther(n) && n !== reg && n !== upv && !written.has(n) && !wrapParams.includes(n)).sort((a, b) => b[1] - a[1]);
    if (poolCands.length) pool = poolCands[0][0];
  }
  const resolverCands = [...called.entries()].filter(([n, c]) => c.pc > 0 && isOther(n) && n !== reg && n !== wrap).sort((a, b) => b[1].pc - a[1].pc);
  const resolver = resolverCands.length ? resolverCands[0][0] : null;
  return { pc: d.pc, op: d.op, columns: columnsFile, operands: norm.vcols.map((v) => v.text), reg, pool, env, resolver, wrap, upv };
}

/** The rename map from the file's names to the lifter's canonical names, and the canonical names that must be moved out of the way. */
function canonicalMap(roles, norm) {
  const map = new Map();
  map.set(roles.pc, CANON.pc);
  norm.vcols.forEach((v, k) => map.set(v.name, operandCol(k)));
  if (roles.reg) map.set(roles.reg, CANON.reg);
  if (roles.pool) map.set(roles.pool, CANON.pool);
  if (roles.env) map.set(roles.env, CANON.env);
  if (roles.resolver) map.set(roles.resolver, CANON.resolver);
  if (roles.wrap) map.set(roles.wrap, CANON.wrap);
  if (roles.upv) map.set(roles.upv, CANON.upv);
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
  return textOf(copy.body);
}

/**
 * The VM's prototype records, when it has them: how the interpreter binds its instruction data from the prototype its closure builder is
 * given (`local OPS, A, B, K = P[4], P[3], P[2], P[5]`), which argument of the builder is that prototype and which the upvalue table.
 * Returns null when the handlers never call an enclosing function; {reason} when they do but the data is not bound that way.
 */
function prototypeRecords(d, roles, norm) {
  if (!roles.wrap) return null;
  const depth = d.funcs.findIndex((f) => f.name === roles.wrap);
  const params = d.funcs[depth].params;
  const data = [...new Set([...(d.layout === 'record' ? [d.code] : [d.opCol]), ...norm.columns, ...(roles.pool ? [roles.pool] : [])])];
  const before = statementsBefore(d, { withinFuncs: depth + 1 });
  const rebind = [];
  let recordParam = null;
  for (const name of data) {
    let found = null;
    for (const s of before) {
      if (s.type !== 'Local') continue;
      const k = s.ids.findIndex((x) => x.name === name);
      if (k < 0) continue;
      const v = unparen(s.values[k] || { type: 'Nil' });
      if (v.type === 'Index' && isName(v.obj) && params.includes(unparen(v.obj).name) && ['Number', 'String'].includes(unparen(v.key).type)) found = { name, param: unparen(v.obj).name, key: textOf(unparen(v.key)) };
      break;
    }
    if (!found) return { reason: `the interpreter does not read ${name} from the prototype its builder ${roles.wrap} is given` };
    if (recordParam && recordParam !== found.param) return { reason: `the interpreter reads its data from two different parameters of ${roles.wrap}` };
    recordParam = found.param;
    rebind.push(found);
  }
  const recordIdx = params.indexOf(recordParam);
  const upvIdx = roles.upv ? params.indexOf(roles.upv) : -1;
  const extra = params.filter((p, i) => i !== recordIdx && i !== upvIdx);
  if (extra.length) return { reason: `the closure builder ${roles.wrap} takes parameters this reader cannot map (${extra.join(', ')})` };
  return { recordParam, recordIdx, upvIdx, rebind };
}

/** Does the interpreter start its register file from its arguments (`local R = {...}`)? */
function registersFromArgs(d, roles) {
  if (!roles.reg) return false;
  for (const s of statementsBefore(d, { withinFuncs: 1 })) {
    if (s.type !== 'Local') continue;
    const k = s.ids.findIndex((x) => x.name === roles.reg);
    if (k < 0) continue;
    const v = unparen(s.values[k] || { type: 'Nil' });
    return v.type === 'Table' && v.fields.length === 1 && v.fields[0].kind === 'item' && unparen(v.fields[0].value).type === 'Vararg';
  }
  return false;
}

// ---- stage 4: the decoder, replayed in the sandbox -----------------------------------------------------------------------------------------

const CAPTURE = '__qs_capture';
const REC = '__qs_rec';
const LEN = '__qs_len';
const GRAB = '__qs_grab';

const plain = (x) => (typeof x === 'bigint' ? Number(x) : x);

function maxIndex(t) {
  if (!(t instanceof LuaTable)) return 0;
  let max = t.arr.length;
  if (t.hash) for (const k of t.hash.keys()) { const n = plain(k); if (typeof n === 'number' && Number.isInteger(n) && n > max) max = n; }
  return max;
}

function constantsOf(v) {
  if (!(v instanceof LuaTable)) return null;
  const h = {};
  const put = (k, x) => { x = plain(x); if (typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean') h[String(plain(k))] = x; };
  v.arr.forEach((x, i) => put(i + 1, x));
  if (v.hash) for (const [k, x] of v.hash) if (typeof plain(k) === 'number') put(k, x);
  return { $h: h };
}

/** Run a copy of the chunk with `stmt` inserted just before the dispatch loop; natives are the capture's own functions. */
function runToLoop(chunk, d, stmtText, natives, opts) {
  const ast = clone(chunk);
  const target = loopsInContext(ast)[d.ordinal];
  if (!target || target.loop.type !== d.loop.type) fail('the dispatcher was not found again in the copy of the tree');
  const inserted = parse(stmtText).body;
  target.block.splice(target.index, 0, ...inserted);
  const m = createMachine({ dialect: opts.dialect || 'luau', fuel: opts.fuel ?? 400_000_000, timeMs: opts.timeMs ?? 30_000, maxDepth: 400 });
  // the sandbox has no network and no files; nothing the deserialiser does can leave it
  let stopped = false;
  for (const [name, fn] of Object.entries(natives)) {
    m.globals.set(name, new NativeFunction(name, (args) => {
      const r = fn(args, m, ast);
      if (r === 'halt') { stopped = true; throw new SandboxLimit('halt', 'regvm-capture'); }
      return r === undefined ? [] : [r];
    }));
  }
  const t0 = Date.now();
  let error = null;
  try { callValue(m, compileAst(m, ast, 'regvm-decoder', m.globals), [], ''); } catch (e) {
    if (!(e instanceof SandboxLimit && e.kind === 'halt')) error = e;
  }
  return { stopped, error, ms: Date.now() - t0, printed: m.output.join(''), ast };
}

/** Handler tables the file fills at run time: read the table as it stands when the loop starts, each entry back to its function's code. */
function runtimeHandlers(chunk, d, opts) {
  let grabbed = null;
  const r = runToLoop(chunk, d, `${GRAB}(${d.table.name})`, {
    [GRAB]: (args) => { grabbed = args[0]; return 'halt'; },
  }, opts);
  if (!grabbed) fail(`the handler table ${d.table.name} could not be read before the loop: ${r.error ? String(r.error.message || r.error).slice(0, 160) : 'the loop was never reached'}`);
  if (!(grabbed instanceof LuaTable)) fail(`${d.table.name} is not a table when the loop starts`);
  const out = [];
  const entries = [];
  grabbed.arr.forEach((v, i) => entries.push([i + 1, v]));
  if (grabbed.hash) for (const [k, v] of grabbed.hash) entries.push([plain(k), v]);
  for (const [k, v] of entries) {
    if (typeof k !== 'number' || !Number.isInteger(k)) continue;
    if (!(v instanceof LuaFunction) || !v.proto || !v.proto.node) continue;
    out.push({ ranges: [[k, k]], func: v.proto.node });
  }
  if (out.length < 2) fail(`the handler table ${d.table.name} holds ${out.length} function(s) when the loop starts`);
  return out.sort((a, b) => a.ranges[0][0] - b.ranges[0][0]);
}

/**
 * Replay the dispatch loop's own prologue over every instruction of the main prototype (and of every prototype record a CLOSURE refers to),
 * recording what the handlers would read. The capture call is inserted into a copy of the tree; the original is not touched.
 * @returns {{protos: object[], printed: string, ms: number}}
 */
function replayDecoder(chunk, d, roles, norm, leafIndexOf, records, opts) {
  const pc = d.pc;
  const vcTexts = norm.vcols.map((v) => v.text);
  const lenOf = d.layout === 'record' ? d.code : d.opCol;
  const lines = [];
  lines.push(`${CAPTURE}(function(__qs_r)`);
  if (records && !records.reason) {
    const names = records.rebind.map((x) => x.name);
    lines.push(`local ${names.join(', ')} = ${names.join(', ')}`);
    lines.push(`if __qs_r ~= nil then ${names.join(', ')} = ${records.rebind.map((x) => `__qs_r[${x.key}]`).join(', ')} end`);
  }
  const outer = [...new Set(d.defs.filter((x) => !x.local && x.name !== pc).map((x) => x.name))];
  lines.push(`local ${pc}`);
  if (outer.length) lines.push(`local ${outer.join(', ')}`);
  lines.push(`local __qs_n = ${LEN}(${lenOf})`);
  lines.push('for __qs_i = 1, __qs_n do');
  lines.push(`${pc} = __qs_i`);
  lines.push(textOf(d.prologue));
  lines.push(`${REC}(__qs_i, ${pc}, ${d.op}${vcTexts.length ? `, ${vcTexts.join(', ')}` : ''})`);
  lines.push('end');
  lines.push(`return ${roles.pool || 'nil'}`);
  lines.push('end');
  // the prototype a CLOSURE instruction refers to: the builder's prototype argument, evaluated with the instruction's operands
  const evalLeaves = [];
  if (records && !records.reason) {
    norm.leaves.forEach((l, li) => {
      if (l.problem) return;
      walk(l.body, (n) => {
        if (n.type === 'Func') return false;
        if (n.type === 'Call' && isName(n.fn, roles.wrap)) {
          const arg = n.args[records.recordIdx];
          if (!arg) return undefined;
          const bare = (node) => {
            if (!node || typeof node !== 'object') return node;
            if (Array.isArray(node)) return node.map(bare);
            if (node.type === 'Index' && isName(node.obj) && unparen(node.obj).name.startsWith(VC) && isName(node.key, pc)) return { type: 'Name', name: unparen(node.obj).name };
            const o = {}; for (const k of Object.keys(node)) o[k] = bare(node[k]); return o;
          };
          const expr = bare(clone(arg));
          // only a table read with the instruction's operands: never a call, never a register (a run-time value), never the counter
          const pure = (() => { let ok = true; walk(expr, (x) => { if (x.type === 'Call' || x.type === 'MethodCall' || x.type === 'Func' || isName(x, roles.reg) || isName(x, pc)) ok = false; return undefined; }); return ok; })();
          if (pure) evalLeaves.push({ li, text: textOf(expr) });
          return false;
        }
        return undefined;
      });
    });
  }
  const evalParams = ['__qs_leaf', ...norm.vcols.map((v) => v.name)];
  const evalText = evalLeaves.length
    ? `function(${evalParams.join(', ')})\n${evalLeaves.map((e) => `if __qs_leaf == ${e.li} then return ${e.text} end`).join('\n')}\nreturn nil\nend`
    : 'nil';
  const stmt = `${lines.join('\n')}, ${evalText}${records && !records.reason ? `, ${records.recordParam}` : ''})`;
  const protos = [];
  let current = null;
  const natives = {
    [LEN]: (args) => maxIndex(args[0]),
    [REC]: (args) => { if (current) current.push(args.map(plain)); return undefined; },
    [CAPTURE]: (args, m) => {
      const [replay, evaluator, mainRecord] = args;
      const seen = new Map();
      const run = (record) => {
        current = [];
        const ret = callValue(m, replay, record === undefined ? [] : [record], '');
        const rows = current; current = null;
        const pool = Array.isArray(ret) ? ret[0] : ret;
        return { rows, pool };
      };
      const main = run(undefined);
      protos.push({ record: mainRecord instanceof LuaTable ? mainRecord : null, ...main, sites: new Map() });
      if (mainRecord instanceof LuaTable) seen.set(mainRecord, 0);
      for (let p = 0; p < protos.length; p++) {
        if (!(evaluator instanceof LuaFunction)) break;
        for (const row of protos[p].rows) {
          const li = leafIndexOf(row[2]);
          if (li < 0 || !evalLeaves.some((e) => e.li === li)) continue;
          const i = row[0];
          let rec;
          try { const r = callValue(m, evaluator, [li, ...row.slice(3)], ''); rec = Array.isArray(r) ? r[0] : r; } catch (e) {
            protos[p].sites.set(i, { child: null, reason: `reading its prototype failed: ${String(e && e.message || e).slice(0, 120)}` });
            continue;
          }
          if (!(rec instanceof LuaTable)) { protos[p].sites.set(i, { child: null, reason: 'its prototype operand does not select a prototype record' }); continue; }
          if (seen.has(rec)) { protos[p].sites.set(i, { child: seen.get(rec) }); continue; }
          if (protos.length >= MAX_PROTOS) { protos[p].sites.set(i, { child: null, reason: `more than ${MAX_PROTOS} prototypes` }); continue; }
          try {
            const c = run(rec);
            seen.set(rec, protos.length);
            protos[p].sites.set(i, { child: protos.length });
            protos.push({ record: rec, ...c, sites: new Map(), parent: p });
          } catch (e) {
            if (e instanceof SandboxLimit) throw e;
            protos[p].sites.set(i, { child: null, reason: `its prototype record could not be decoded: ${String(e && e.message || e).slice(0, 120)}` });
          }
        }
      }
      return 'halt';
    },
  };
  const r = runToLoop(chunk, d, stmt, natives, opts);
  if (!protos.length) {
    if (r.error) fail(`the deserialiser did not reach the dispatcher in the sandbox: ${String(r.error && r.error.message || r.error).slice(0, 200)}`);
    fail('the program finished without entering the dispatcher, so there is no main prototype to read');
  }
  return { protos, printed: r.printed, ms: r.ms };
}

/** One prototype's replay rows as the lifter's columns (1-indexed; index 0 unused). */
function columnsOf(rows, norm) {
  const n = rows.length + 1;
  const cols = { [OPCODE_COL]: new Array(n).fill(null) };
  norm.vcols.forEach((_, k) => { cols[operandCol(k)] = new Array(n).fill(null); });
  for (const row of rows) {
    const i = row[0];
    cols[OPCODE_COL][i] = typeof row[2] === 'number' ? row[2] : null;
    norm.vcols.forEach((_, k) => {
      const v = row[3 + k];
      cols[operandCol(k)][i] = v === undefined ? null : (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') ? v : { nonLiteral: true };
    });
  }
  for (let k = 0; k < OPERAND_COLS.length; k++) if (!cols[OPERAND_COLS[k]]) cols[OPERAND_COLS[k]] = new Array(n).fill(0);
  cols[OPCODE_COL][0] = 0;
  return cols;
}

/**
 * The main prototype's decoded data (and every prototype record reachable from it), for one dispatcher.
 * @returns {{cols: object, constants: object|null, printed: string, ms: number, protos: object[], pcShift: number}}
 */
export function captureBytecode(chunk, d, roles, opts = {}) {
  const norm = normOf(d);
  roles = roles && roles.operands ? roles : inferRoles(d, norm.leaves);
  const records = prototypeRecords(d, roles, norm);
  const leafIndexOf = leafIndexer(norm.leaves);
  const cap = replayDecoder(chunk, d, roles, norm, leafIndexOf, records, opts);
  // the counter as the handlers see it, relative to the instruction's own index (1 when the loop advances before the handler)
  const shifts = new Set();
  for (const p of cap.protos) for (const row of p.rows) shifts.add(row[1] - row[0]);
  if (shifts.size > 1) fail(`the counter after the prologue is not the instruction's index plus a constant (offsets ${[...shifts].slice(0, 4).join(', ')})`);
  const pcShift = shifts.size ? [...shifts][0] : 0;
  const protos = cap.protos.map((p) => ({ ...p, cols: columnsOf(p.rows, norm), constants: constantsOf(p.pool) }));
  const main = protos[0];
  return { cols: main.cols, constants: main.constants, printed: cap.printed, ms: cap.ms, protos, pcShift, records };
}

function leafIndexer(leaves) {
  return (op) => {
    if (typeof op !== 'number') return -1;
    return leaves.findIndex((l) => l.ranges.some(([lo, hi]) => op >= lo && op <= hi));
  };
}

// ---- stages 5-7: validate, lift, generate --------------------------------------------------------------------------------------------------

/** Checks a decoded prototype must pass before its lift is believed. */
function validate(cols, leafIndexOf, lifted) {
  const n = cols[OPCODE_COL].length - 1;
  let selected = 0;
  for (let i = 1; i <= n; i++) if (leafIndexOf(cols[OPCODE_COL][i]) >= 0) selected++;
  const coverage = n ? selected / n : 0;
  const problems = [];
  if (n && coverage < 0.9) problems.push(`only ${selected} of ${n} instructions select a handler, so the decoded opcodes do not match this dispatcher (the opcode may be decoded somewhere this reader does not model)`);
  if (lifted && lifted.stats.jumpsOutOfRange) problems.push(`${lifted.stats.jumpsOutOfRange} jump target(s) fall outside the program, so the operands were not read as the handlers read them`);
  return { instructions: n, selected, coverage, jumpsOutOfRange: lifted ? lifted.stats.jumpsOutOfRange : 0, unreachable: lifted ? lifted.stats.unreachable : 0, problems };
}

const renameTable = (node, from, to) => {
  walk(node, (n) => { if (n.type === 'Name' && n.name === from) n.name = to; return undefined; });
  return node;
};
const usesVararg = (node) => {
  let f = false;
  walk(node, (n) => { if (n.type === 'Func') return false; if (n.type === 'Vararg') f = true; return undefined; });
  return f;
};

/**
 * Find, capture and lift the register VM in `chunk` (the best-ranked dispatcher first; the others, if any, after it).
 * @param {object} chunk
 * @param {{readable?: boolean, fuel?: number, timeMs?: number, dialect?: string}} [opts]
 * @returns {{vms: object[], blockers: string[], rejected: object[]}}
 */
export function liftIronBrew1(chunk, opts = {}) {
  const survey = surveyDispatchers(chunk);
  if (!survey.accepted.length) {
    const why = survey.rejected.length ? ` (${survey.rejected.map((r) => r.reason).join('; ')})` : '';
    fail(`no register-VM dispatcher (a loop that reads an opcode by the program counter and branches on it) was found${why}`);
  }
  const vms = [];
  const blockers = [];
  for (const d of survey.accepted) {
    try { vms.push(liftOne(chunk, d, opts, vms.length)); } catch (e) {
      if (e instanceof Ib1ExtractError) blockers.push(e.message); else throw e;
    }
  }
  return { vms, blockers, rejected: survey.rejected };
}

function liftOne(chunk, d, opts, vmIndex) {
  const readable = opts.readable !== false;
  if (d.runtimeTable) {
    const raw = runtimeHandlers(chunk, d, opts);
    // a run-time table whose loop body never advances the counter: confirm a materialised handler moves it itself (self-advancing), then the
    // per-handler advance is dropped by normaliseLeaves and the lift runs with bias 0 — the same model as a static self-advancing table.
    if (d.noLoopAdvance) {
      if (!someLeafAdvances(raw, d.pc)) fail(`the loop never advances the counter ${d.pc} by one; handlers that move it themselves are not supported`);
      d.selfAdvance = true;
    }
    d.rawLeaves = raw;
    d.norm = normaliseLeaves(d, raw);
    d.evidence = vmEvidence(d, d.norm.leaves);
    if (!d.evidence.ok) fail(`the handler table read at run time is not a register VM's: ${d.evidence.reasons.join('; ')}`);
  }
  const norm = normOf(d);
  const leaves = norm.leaves;
  if (leaves.filter((l) => !l.problem).length < 2) fail('the dispatcher has fewer than two readable handlers');
  const roles = inferRoles(d, leaves);
  if (!roles.reg) fail('no handler writes a register file the reader can identify');
  const canon = canonicalMap(roles, norm);
  const handlers = leaves.map((l) => (l.problem ? { ranges: l.ranges, problem: l.problem } : { ranges: l.ranges, text: canonicalLeafText(l.body, canon) }));
  const leafIndexOf = leafIndexer(leaves);
  const leafFor = (op) => { const k = leafIndexOf(op); return k < 0 ? null : handlers[k]; };
  const cap = captureBytecode(chunk, d, roles, opts);
  const regsFromArgs = registersFromArgs(d, roles);
  const records = cap.records && !cap.records.reason ? cap.records : null;
  const childReasons = [];
  const lifts = new Map();

  // lift one prototype (memoised); nested prototypes first, through the closures callback
  const liftProto = (p, path) => {
    if (lifts.has(p)) return lifts.get(p);
    const P = cap.protos[p];
    const closures = (i, call) => {
      const site = P.sites.get(i);
      const say = (reason) => { childReasons.push({ proto: p, pc: i, reason }); return null; };
      if (!records) return say(cap.records && cap.records.reason ? cap.records.reason : 'the VM builds this function lazily; its code is not in the file');
      if (!site) return say('no prototype was read for this instruction');
      if (site.child == null) return say(site.reason || 'its prototype was not read');
      if (path.includes(site.child) || site.child === p) return say('it refers back to an enclosing function');
      let kind = 'none';
      if (records.upvIdx >= 0) {
        const a = call.args[records.upvIdx];
        kind = a && a.type === 'Name' && a.name === 'reg' ? 'registers' : a && a.type === 'Name' && a.name === 'upvals' ? 'inherit' : 'unknown';
        if (kind === 'unknown') return say('its upvalues are not the parent’s registers or the parent’s own upvalues');
      }
      const child = liftProto(site.child, [...path, p]);
      if (!child.ok) return say(child.reason);
      if (child.argRegs === null) return say('it reads registers before writing them, and the VM does not start its registers from its arguments');
      const sep = readable ? '@' : '_';
      const table = `reg${sep}${site.child}`;
      const body = renameTable(clone(child.body), 'reg', table);
      if (kind === 'registers') walk(body, (n) => { if (n.type === 'Index' && isName(n.obj, 'upvals')) n.obj = { type: 'Name', name: 'reg' }; return undefined; });
      const vararg = usesVararg(body);
      if (readable) return { type: 'Func', params: [], vararg: true, body, __qsChild: { table, argRegs: child.argRegs, vararg } };
      return { type: 'Func', params: [], vararg: true, body: [{ type: 'Local', ids: [{ type: 'Id', name: table }], values: [{ type: 'Table', fields: [{ kind: 'item', value: { type: 'Vararg' } }] }] }, ...body] };
    };
    const meta = { params: 0, vararg: 1, nregs: '?', regsFromArgs };
    let lifted;
    try {
      lifted = liftPrototype({ cols: P.cols, leafFor, meta, index: p, constants: P.constants, readable, jumpBias: d.bias, pcShift: cap.pcShift, closures });
    } catch (e) {
      const r = { ok: false, reason: `lifting failed: ${String(e && e.message || e).slice(0, 160)}` };
      lifts.set(p, r);
      return r;
    }
    const check = validate(P.cols, leafIndexOf, lifted);
    const live = lifted.stats.liveAtEntry || [];
    const argRegs = !live.length ? [] : regsFromArgs ? Array.from({ length: Math.max(...live) }, (_, k) => k + 1) : null;
    const r = check.problems.length
      ? { ok: false, reason: check.problems.join('; '), check, lifted }
      : { ok: true, body: lifted.body, stats: lifted.stats, source: lifted.source, check, argRegs };
    lifts.set(p, r);
    return r;
  };

  const main = liftProto(0, []);
  if (!main.ok) fail(`the decoded program does not pass the checks: ${main.reason}`);
  const meta = { params: 0, vararg: 1, nregs: '?', regsFromArgs, argRegs: regsFromArgs ? (main.argRegs || []) : [] };
  let source = main.source;
  let readableOk = false;
  if (readable) {
    try {
      const r = reconstructReadable(main.body, meta, main.stats, vmIndex);
      if (r && typeof r === 'string') { source = r.replace(/\breg@(\d+)/g, 'reg_$1'); readableOk = true; }
    } catch { readableOk = false; }
  }
  // totals over every prototype that was lifted into the output
  const used = [...lifts.entries()].filter(([, r]) => r.ok);
  const sum = (f) => used.reduce((a, [, r]) => a + (r.stats[f] || 0), 0);
  const opsUsed = new Set(); for (let i = 1; i < cap.cols[OPCODE_COL].length; i++) opsUsed.add(cap.cols[OPCODE_COL][i]);
  const unhandled = [...opsUsed].filter((op) => !leafFor(op));
  const reasons = {};
  for (const [, r] of used) for (const [k, v] of Object.entries(r.stats.unresolvedReasons || {})) reasons[k] = (reasons[k] || 0) + v;
  return {
    stmt: d.index, block: d.block, source, readable: readableOk,
    stats: {
      ...main.stats,
      handlers: handlers.filter((h) => !h.problem).length,
      problemHandlers: handlers.filter((h) => h.problem).map((h) => h.problem),
      opcodesUsed: opsUsed.size, unhandledOpcodes: unhandled.length,
      constants: cap.constants ? Object.keys(cap.constants.$h).length : 0,
      jumpBias: d.bias, pcShift: cap.pcShift,
      prototypes: cap.protos.length,
      nestedLifted: used.length - 1,
      totalInstructions: used.reduce((a, [p]) => a + cap.protos[p].rows.length, 0),
      totalLifted: sum('lifted'),
      totalUnresolved: sum('unresolved'),
      unresolvedReasons: reasons,
      validation: main.check,
    },
    layout: describeLayout(d),
    decode: d.decode,
    roles: { ...roles, canonical: Object.fromEntries(canon.map) },
    children: { lifted: used.length - 1, unresolved: childReasons },
    handlers: handlers.length,
    captureMs: cap.ms,
    printed: cap.printed,
  };
}
