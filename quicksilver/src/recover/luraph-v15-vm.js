// Luraph v15 VM lifter: from the protected file to Lua source, without running the protected program.
//
// How a Luraph v15 file works (read from the samples' own code, not from any other tool):
//
//   - the file is `return setmetatable({ ...methods... }, {}):ENTRY(...)`. Its methods are the VM *bootstrap*: a deserializer that reads the
//     program from a byte buffer (in v15.2 that buffer is first decompressed by a range decoder, src/recover/luraph-v152.js) and builds one
//     table of parallel arrays per function prototype: an opcode array and three operand arrays (which array holds the opcode depends on
//     the prototype's *dispatch mode*, one of four), plus four "constant views" over the same arrays whose __index decodes an operand into
//     a constant on first use;
//   - three or four methods are *interpreter makers*: `function(vm, proto fields...) return function(keyA, keyB, upvalues, ...) return
//     function(...) <register file>; if mode == M1 then <dispatch loop> ... end end end`. The innermost function is the interpreter: a
//     `while true do local op = OPS[pc] <binary if-tree on op> pc = pc + 1 end` per dispatch mode, ~200 inline handlers each;
//   - closures are made by a CLOSURE handler that decodes a constant (the child's interpreter maker, already bound to the child's arrays)
//     and calls it with the captured upvalues; the bodies of child functions sit encrypted in the buffer and are decrypted by dedicated
//     instructions just before they are needed; some instructions are themselves encrypted and decrypt in place when first reached, with
//     a key that the program keeps in two VM-level registers.
//
// What this module does:
//
//   1. capture (decoder emulation): run the file's own bootstrap in QuickSilver's no-network sandbox and stop at the first entry into an
//      interpreter function. Nothing of the program has run at that point; the main function's interpreter closure, with its prototype
//      arrays, is in memory. No executor, HWID or environment probe is supplied: if the bootstrap needs one, capture fails and says so.
//   2. lift: a partial evaluator walks the *interpreter's own handler code* for each instruction with the operands known and the registers
//      symbolic. A handler like `D[A[pc]] = D[B[pc]] == C[pc]` with A=4, B=2, C=7 becomes `r4 = r2 == 7`. Control flow comes from what the
//      handler writes to the program counter. Self-decrypting instructions and buffer-decrypting instructions are carried out on the
//      captured arrays (they are part of the format, not of the program). Constants are decoded by the file's own constant decoder
//      (the views' __index), which is decoding, not interpretation. The interpreter loop itself is never called: a guard halts the
//      sandbox if anything tries to enter it.
//   3. structure: each function's instruction graph goes through src/decompile/cfg.js (the same structurer the flattening readers use).
//
// Honesty rules: an operation the evaluator cannot express (a VM-internal value reaching program code, an unresolved key, an unstructurable
// graph) is reported in `blockers` and the function is marked incomplete in the output; nothing is invented to fill the gap.

import { structure, CfgError } from '../decompile/cfg.js';
import { parse as parseLua } from '../core/parser.js';
import { scopeLocals, spillLocals } from './scope-locals.js';

// ---- small AST helpers ----------------------------------------------------------------------------------------------------------------

const N = {
  num: (v) => (v < 0 || Object.is(v, -0) ? { type: 'Unary', op: '-', arg: { type: 'Number', value: -v, raw: null } } : { type: 'Number', value: v, raw: null }),
  str: (v) => ({ type: 'String', value: v, raw: null }),
  name: (n) => ({ type: 'Name', name: n }),
  nil: () => ({ type: 'Nil' }),
  bool: (b) => ({ type: b ? 'True' : 'False' }),
  index: (obj, key) => ({ type: 'Index', obj, key, dot: false }),
  call: (fn, args) => ({ type: 'Call', fn, args }),
  bin: (op, left, right) => ({ type: 'Binary', op, left, right }),
  un: (op, arg) => ({ type: 'Unary', op, arg }),
  assign: (targets, values) => ({ type: 'Assign', targets, values }),
  local: (names, values) => ({ type: 'Local', ids: names.map((n) => ({ type: 'Id', name: n })), values }),
  callStmt: (call) => ({ type: 'CallStmt', call }),
};
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KEYWORDS = new Set('and break do else elseif end false for function goto if in local nil not or repeat return then true until while continue'.split(' '));
const isIdent = (s) => typeof s === 'string' && IDENT.test(s) && !KEYWORDS.has(s);

function dottedName(path) {
  const parts = path.split('.');
  let e = N.name(parts[0]);
  for (let i = 1; i < parts.length; i++) e = { type: 'Index', obj: e, key: N.str(parts[i]), dot: true };
  return e;
}

// ---- symbolic values -----------------------------------------------------------------------------------------------------------------

/** A value known only as an expression of the program (a register, a call result, ...). */
class Sym { constructor(e, multi = false) { this.e = e; this.multi = multi; } }
/** A frame's register file (the interpreter's `D`). */
class RegFile { constructor(fn) { this.fn = fn; } }
/** The program counter after a two-way handler: `cond and a or b`. */
class Choice { constructor(cond, a, b) { this.cond = cond; this.a = a; this.b = b; } }
/** `coroutine.wrap(o.Ov)`: the VM's generic-for runner; `start` holds the iterator triple once it is started. */
class CoIter { constructor(fn) { this.fn = fn; this.start = null; } }
/** Written once at the top of a lifted program that has a generic for: the VM's own iteration mechanism, as Lua. */
const FOR_HELPER = `local function LURAPH_FOR(f, s, c)
\treturn coroutine.wrap(function()
\t\tfor k, v in f, s, c do coroutine.yield(true, k, v) end
\tend)
end`;
/** The function environment table (globals). */
class EnvTable {}
/** `...` of the lifted function. */
const VARARGS = new Sym({ type: 'Vararg' }, true);
const ENV = new EnvTable();

export class LiftError extends Error {}
const fail = (why) => { throw new LiftError(why); };
class DispatchFound { constructor(loop, env, pcVar, opsVar) { this.loop = loop; this.env = env; this.pcVar = pcVar; this.opsVar = opsVar; } }
class ReturnSig { constructor(values) { this.values = values; } }
class BreakSig {}
class RestartSig {}
/** Static evaluation met control flow that depends on a program value: the enclosing statement is emitted as code instead. */
class DynamicSig { constructor(why) { this.why = why; } }

// ---- identify interpreter functions --------------------------------------------------------------------------------------------------

function countIfs(node) {
  let n = 0;
  const walk = (x) => {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) { for (const y of x) walk(y); return; }
    if (x.type === 'Func') return;
    if (x.type === 'If') n++;
    for (const k in x) if (k !== 'line') walk(x[k]);
  };
  walk(node.body);
  return n;
}

/**
 * Is this function node a Luraph interpreter: vararg, its body holds `while true do local op = OPS[pc] ...` dispatch loops and a large
 * if-tree? The deserializer's state machines are also `while` loops with if-trees, but they are not vararg, do not read `X[pc]` as the
 * first statement, and are an order of magnitude smaller (under 150 ifs in every sample; interpreters have 400+).
 */
function isInterpreterNode(node, cache) {
  let r = cache.get(node);
  if (r !== undefined) return r;
  r = false;
  if (node.vararg && node.params.length === 0) {
    const ifs = countIfs(node);
    if (ifs >= 250) {
      let loop = false;
      const walk = (x) => {
        if (loop || !x || typeof x !== 'object') return;
        if (Array.isArray(x)) { for (const y of x) walk(y); return; }
        if (x.type === 'Func') return;
        if (x.type === 'While' && x.cond.type === 'True' && x.body[0] && x.body[0].type === 'Local' && x.body[0].values.length === 1
          && x.body[0].values[0].type === 'Index' && x.body[0].values[0].obj.type === 'Name' && x.body[0].values[0].key.type === 'Name') loop = true;
        for (const k in x) if (k !== 'line') walk(x[k]);
      };
      walk(node.body);
      r = loop;
    }
  }
  cache.set(node, r);
  return r;
}

// ---- 1. capture ----------------------------------------------------------------------------------------------------------------------

const DATATYPE_GLOBALS = ['UDim', 'UDim2', 'Vector2', 'Vector3', 'CFrame', 'Color3', 'Rect', 'NumberRange', 'NumberSequence',
  'NumberSequenceKeypoint', 'ColorSequence', 'ColorSequenceKeypoint', 'BrickColor', 'Region3', 'Ray', 'PhysicalProperties',
  'Vector3int16', 'Vector2int16', 'Faces', 'Axes', 'TweenInfo', 'Font', 'FloatCurveKey', 'RotationCurveKey', 'Path2DControlPoint'];

/**
 * Run the file's bootstrap until it first enters an interpreter. Returns the sandbox machine (kept alive: the lifter decodes constants
 * with the file's own decoder in it) and the main function's interpreter closure.
 * @param {string} source
 * @param {{createMachine:Function, compileSource:Function, callValue:Function, value:object}} sb
 */
export function captureLuraphV15(source, sb, opts = {}) {
  const V = sb.value;
  const m = sb.createMachine({ dialect: 'luau', fuel: opts.fuel ?? 4e9, timeMs: opts.timeMs ?? 240000, maxDepth: 400 });
  m.chunkName = 'lph';
  let inert;
  const makeInert = () => {
    if (inert) return inert;
    inert = new V.LuaTable();
    const mt = new V.LuaTable();
    mt.set('__index', new V.NativeFunction('inert.__index', () => [inert]));
    mt.set('__call', new V.NativeFunction('inert', () => [inert]));
    inert.meta = mt;
    return inert;
  };
  for (const g of DATATYPE_GLOBALS) {
    if (m.globals.get(g) !== undefined) continue;
    const t = new V.LuaTable(); const mt = new V.LuaTable();
    mt.set('__index', new V.NativeFunction(`${g}.__index`, () => [makeInert()]));
    t.meta = mt;
    m.globals.set(g, t);
  }
  const globalsRead = new Set();
  {
    const g = m.globals; const og = g.get.bind(g); const os = g.getStr.bind(g);
    g.get = (k) => { globalsRead.add(String(k)); return og(k); };
    g.getStr = (k) => { globalsRead.add(String(k)); return os(k); };
  }
  const loads = [];
  m.hooks.onLoad = (s, name) => { loads.push({ len: s.length, name: name || null }); };
  const cache = new WeakMap();
  let captured = null;
  m.hooks.onEnter = (fn) => {
    if (isInterpreterNode(fn.proto.node, cache)) { captured = fn; throw new V.SandboxLimit('halt', 'interpreter'); }
  };
  const t0 = Date.now();
  let error = null;
  try {
    const f = sb.compileSource(m, source, 'lph', m.globals);
    sb.callValue(m, f, [], '');
  } catch (e) {
    if (!(e instanceof V.SandboxLimit && e.kind === 'halt')) error = e;
  }
  const ms = Date.now() - t0;
  // from now on the interpreter must never be entered: anything that tries (a constant decoder calling into it) stops the sandbox
  m.hooks.onEnter = (fn) => { if (isInterpreterNode(fn.proto.node, cache)) throw new V.SandboxLimit('halt', 'interpreter-guard'); };
  m.hooks.onLoad = () => { throw new V.SandboxLimit('halt', 'load-guard'); };
  const describeError = (e) => (e instanceof V.LuaError ? (typeof e.value === 'string' ? e.value : 'error object') : String(e && e.message || e));
  return {
    ok: !!captured,
    machine: m,
    main: captured,
    isInterpreter: (node) => isInterpreterNode(node, cache),
    stats: { ms, loads, fuelUsed: null, globalsRead: [...globalsRead] },
    error: captured ? null : (error ? describeError(error).slice(0, 240) : 'the bootstrap finished without entering an interpreter'),
  };
}

// ---- 2. partial evaluator ------------------------------------------------------------------------------------------------------------

const PURE_NATIVES = new Set(['bit32.bxor', 'bit32.band', 'bit32.bor', 'bit32.bnot', 'bit32.lshift', 'bit32.rshift', 'bit32.arshift',
  'bit32.lrotate', 'bit32.rrotate', 'bit32.extract', 'bit32.replace', 'bit32.btest', 'bit32.countlz', 'bit32.countrz', 'bit32.byteswap',
  'math.floor', 'math.ceil', 'math.abs', 'math.max', 'math.min', 'math.fmod', 'math.modf', 'math.sqrt', 'math.huge',
  'string.sub', 'string.byte', 'string.char', 'string.len', 'string.lower', 'string.upper', 'string.rep', 'string.reverse', 'string.format',
  'select', 'type', 'tonumber', 'tostring', 'rawget', 'rawequal', 'rawlen', 'next', 'unpack', 'table.unpack', 'table.pack',
  'table.move', 'table.insert', 'table.concat', 'buffer.readu8', 'buffer.readi8', 'buffer.readu16', 'buffer.readi16', 'buffer.readu32',
  'buffer.readi32', 'buffer.readf32', 'buffer.readf64', 'buffer.writeu8', 'buffer.writeu32', 'buffer.writei32', 'buffer.writeu16',
  'buffer.len', 'buffer.tostring', 'buffer.readstring']);

/**
 * One lifted function. Holds the interpreter closure (with this prototype's arrays in its upvalues) and the per-function register naming.
 */
class FuncLift {
  constructor(lifter, closure, depth, id) {
    this.L = lifter;
    this.closure = closure;
    this.depth = depth;
    this.id = id;
    this.regs = new RegFile(this);
    this.regNames = new Map();
    this.temps = new Set();
    this.tempN = 0;
    this.locals = new Set();
    this.incomplete = [];
    this.regKinds = new Map(); this.ctrlRegs = new Set(); this.addrRegs = new Set(); this.widened = new Set();
  }
  reg(k) {
    let n = this.regNames.get(k);
    if (!n) { n = `r${this.id}_${k}`; this.regNames.set(k, n); this.locals.add(n); }
    return n;
  }
  temp() { const n = `t${this.id}_${++this.tempN}`; this.locals.add(n); return n; }
}

export class LuraphV15Lifter {
  constructor(capture, sb, opts = {}) {
    this.cap = capture;
    this.sb = sb;
    this.V = sb.value;
    this.m = capture.machine;
    this.maxInstr = opts.maxInstr ?? 400000;
    this.timeBudget = opts.timeBudgetMs ?? 180000;
    this.deadline = Date.now() + this.timeBudget;
    this.maxFuncs = opts.maxFuncs ?? 2000;
    this.blockers = [];
    this.trace = opts.trace || null;
    this.debugKeys = opts.debugKeys || null;
    this.opts = opts;
    this.stateN = 0;
    this.closureSerial = 0;
    this.pendingClosures = new Map();
    this.funcs = [];
    this.stats = { instructions: 0, decrypted: 0, regions: 0, functions: 0, constants: 0 };
    this.nativeNames = new Map();     // NativeFunction -> global path, from the sandbox's own globals
    for (const [k, v] of (this.m.globals.hash || new Map())) {
      if (v instanceof this.V.NativeFunction) this.nativeNames.set(v, String(k));
      else if (v instanceof this.V.LuaTable && typeof k === 'string' && k !== '_G' && v.hash) {
        for (const [k2, v2] of v.hash) if (v2 instanceof this.V.NativeFunction && typeof k2 === 'string') this.nativeNames.set(v2, `${k}.${k2}`);
      }
    }
  }

  nativeName(f) { return this.nativeNames.get(f) || f.name; }

  isEnvTable(t) {
    return t === this.m.globals || (t instanceof this.V.LuaTable && t.hash && t.hash.get('_G') === t);
  }

  // value -> expression in the lifted program
  expr(v, F) {
    const V = this.V;
    if (v instanceof Sym) return v.e;
    if (v === undefined || v === null) return N.nil();
    if (typeof v === 'number') return N.num(v);
    if (typeof v === 'string') return N.str(v);
    if (typeof v === 'boolean') return N.bool(v);
    if (v instanceof V.NativeFunction) return dottedName(this.nativeName(v));
    if (v === ENV || (v instanceof V.LuaTable && this.isEnvTable(v))) return N.call(N.name('getfenv'), []);
    if (v instanceof FreshTable) return this.tableLiteral(v, F);
    if (v instanceof Choice) return { type: 'IfExpr', cond: v.cond, then: this.expr(v.a, F), orelse: this.expr(v.b, F) };
    // a VM-internal value (a table or function of the VM itself) reaching program code: say so, do not invent
    const what = v instanceof V.LuaTable ? 'table' : v instanceof V.LuaFunction ? 'function' : v instanceof RegFile ? 'register file' : typeof v;
    if (F) F.incomplete.push(`a VM-internal ${what} reached the program`);
    return N.name(`LURAPH_VM_${what.replace(/\W+/g, '_').toUpperCase()}`);
  }

  /** A handler-built table reaching the program: its name once it has one, else a literal of what it holds. */
  tableLiteral(ft, F) {
    if (ft.name) return N.name(ft.name);
    const t = ft.t;
    const fields = [];
    let n = 0;
    while (t.get(n + 1) !== undefined || (n < t.arr.length && n + 1 <= t.arr.length)) { if (n >= t.arr.length && t.get(n + 1) === undefined) break; n++; }
    for (let i = 1; i <= n; i++) fields.push({ kind: 'item', value: this.expr(t.get(i), F) });
    if (t.hash) for (const [k, v] of t.hash) {
      if (typeof k === 'number' && Number.isInteger(k) && k >= 1 && k <= n) continue;
      fields.push(typeof k === 'string' && isIdent(k) ? { kind: 'named', key: k, value: this.expr(v, F) } : { kind: 'keyed', key: this.expr(k, F), value: this.expr(v, F) });
    }
    return { type: 'Table', fields };
  }

  // ---- lifting a whole program ----

  liftProgram() {
    const main = this.newFunc(this.cap.main, 0);
    const body = this.liftFunc(main);
    if (this.usesFor) body.unshift(...parseLua(FOR_HELPER, { dialect: 'luau' }).body);
    return { type: 'Chunk', body, endComments: [], features: {} };
  }

  newFunc(closure, depth) {
    if (this.funcs.length >= this.maxFuncs) fail(`more than ${this.maxFuncs} functions`);
    const F = new FuncLift(this, closure, depth, this.funcs.length);
    this.funcs.push(F);
    this.stats.functions++;
    return F;
  }

  /**
   * Interpreter variables that a handler steps by themselves (`B += n`, `B = B - n`): the numeric-for counter, which the generic for
   * reuses for its iterator. They carry program state from one instruction to the next, so they are written out as program variables
   * and never folded to a constant (that would unroll or cut the loop).
   */
  loopVarsOf(F) {
    const cache = this.loopVarCache || (this.loopVarCache = new Map());
    if (cache.has(F.node)) return cache.get(F.node);
    const out = new Set();
    const varOf = (x) => (x && x.type === 'Name' ? F.info.varOf.get(x) : null);
    const refs = (value, v) => { let r = false; JSON.stringify(value, (k, x) => { if (x && x.type === 'Name' && F.info.varOf.get(x) === v) r = true; return x; }); return r; };
    // a variable steps itself (`B += n`, `B = B - n`) before anything on that path assigns it: it carries state between instructions.
    // A handler's scratch variable is assigned first (`X = p[h] + 1 ... X = X + 1`) and is not.
    const block = (stmts, assigned) => {
      const seen = new Set(assigned);
      for (const st of stmts || []) {
        if (!st || typeof st !== 'object') continue;
        if (st.type === 'CompoundAssign' && /^[+-]$/.test(st.op)) { const v = varOf(st.target); if (v && !seen.has(v)) out.add(v); }
        if (st.type === 'Assign' && st.targets.length === 1 && st.values.length === 1 && st.values[0].type === 'Binary' && /^[+-]$/.test(st.values[0].op)) {
          const v = varOf(st.targets[0]); if (v && !seen.has(v) && refs(st.values[0], v)) out.add(v);
        }
        // nested blocks see what was assigned before them
        for (const k of ['body', 'orelse']) if (Array.isArray(st[k])) block(st[k], seen);
        if (Array.isArray(st.clauses)) for (const c of st.clauses) block(c.body, seen);
        if (st.type === 'Assign') for (const t of st.targets) { const v = varOf(t); if (v) seen.add(v); }
        if (st.type === 'CompoundAssign') { const v = varOf(st.target); if (v) seen.add(v); }
        if (st.type === 'Local') for (const n of st.names || []) { const v = varOf(typeof n === 'string' ? null : n); if (v) seen.add(v); }
      }
    };
    block(F.node.body, new Set());
    // the dispatch counter steps itself too; it is not program state
    for (const li of F.loops ? F.loops.values() : []) out.delete(li.pcVar);
    cache.set(F.node, out);
    if (this.opts.debugLoopVars) this.opts.debugLoopVars([...out].map((v) => v.name));
    return out;
  }

  /** Lift one function to a statement list (its body). */
  liftFunc(F) {
    const closure = F.closure;
    const node = closure.proto.node;
    const info = closure.proto.info;
    if (!info) fail('the sandbox did not keep scope information for the interpreter');
    F.info = info;
    F.node = node;
    F.loops = new Map();    // dispatch While node -> { idx, loop, pcVar }
    // upvalues of the interpreter closure: Var -> value
    const env = new Map();
    closure.proto.upvals.forEach((u, i) => {
      const b = closure.upvals[i];
      let v = b && typeof b === 'object' && 'v' in b && b.constructor.name === 'Box' ? b.v : b;
      if (v instanceof this.V.LuaTable && this.isEnvTable(v)) v = ENV;
      env.set(u.var, v);
    });
    // run the prologue to the first dispatch loop
    const ctx = this.ctx(F, null);
    let found;
    try {
      this.execBlock(node.body, env, ctx);
      fail('the interpreter returned before reaching a dispatch loop');
    } catch (e) {
      if (!(e instanceof DispatchFound)) throw e;
      found = e;
    }
    if (ctx.ir.length) fail('the interpreter prologue produced program statements');
    found.env.regConst = ctx.regConst;
    return this.liftLoop(F, found);
  }

  ctx(F, pcVar, regConst = new Map()) { return { F, pcVar, ir: [], mutated: false, regConst }; }

  loopInfo(F, found) {
    let li = F.loops.get(found.loop);
    if (!li) { li = { idx: F.loops.size, loop: found.loop, pcVar: found.pcVar }; F.loops.set(found.loop, li); }
    return li;
  }

  /**
   * Where a dispatch loop sits in the interpreter body: the statement lists that enclose it, innermost last. Used to carry on after a
   * handler breaks out of its loop (a change of dispatch mode: the handler writes the mode and `break`s; the interpreter falls through to
   * the section of the next mode).
   */
  pathOf(F, loopNode) {
    if (!F.paths) F.paths = new Map();
    if (F.paths.has(loopNode)) return F.paths.get(loopNode);
    let found = null;
    const visit = (list, trail) => {
      for (let i = 0; i < list.length && !found; i++) {
        const st = list[i];
        const here = [...trail, { list, index: i, stmt: st }];
        if (st === loopNode) { found = here; return; }
        if (st.type === 'If') { for (const c of st.clauses) visit(c.body, here); if (st.orelse) visit(st.orelse, here); }
        else if (st.type === 'Do') visit(st.body, here);
        else if (st.type === 'While' || st.type === 'Repeat' || st.type === 'NumFor' || st.type === 'GenFor') visit(st.body, [...here, { loop: true }]);
      }
    };
    visit(F.node.body, []);
    if (!found) fail('a dispatch loop is not in the interpreter body');
    F.paths.set(loopNode, found);
    return found;
  }

  /** Run what follows a dispatch loop after a handler leaves it. Ends in another dispatch loop (DispatchFound) or the function's end. */
  continueAfter(F, loopNode, env, ctx) {
    const path = this.pathOf(F, loopNode);
    if (path.some((p) => p.loop)) fail('a dispatch loop nested in another loop');
    const c2 = { ...ctx, pcVar: null };
    for (let i = path.length - 1; i >= 0; i--) {
      const { list, index } = path[i];
      this.execBlock(list.slice(index + 1), env, c2);
    }
    ctx.ir.push(...c2.ir.slice(ctx.ir.length));
    return null;
  }

  // ---- the dispatch loops: discover the instruction graph, then emit ----

  liftLoop(F, found) {
    // Luraph keeps shared code blocks that are entered with a return address in a register and left with `pc = D[k]` (an in-program
    // subroutine). Such registers are found as the lifter meets them; the graph is then keyed by (loop, pc, return addresses), which lifts
    // a shared block once per call site. Discovery restarts whenever a new address register is found (the format's own decryption steps
    // already carried out stay done: a decrypted instruction is rewritten in place, exactly as the VM leaves it).
    // Registers that decide a branch and hold a constant on some path (Luraph's opaque predicates compare such a register with a fixed
    // number) are keyed the same way, so the predicate folds per path. A pc reached in too many such contexts is widened (those
    // registers are left out of its key), which keeps loops over a counter from unrolling.
    F.addrRegs = F.addrRegs || new Set();
    F.ctrlRegs = F.ctrlRegs || new Set();
    F.widened = F.widened || new Set();
    F.regKinds = F.regKinds || new Map();
    F.pendingCtrl = new Set();
    F.pendingAddr = new Set();
    // The format decrypts instruction blocks in place and turns each decrypting instruction into a no-op. A discovery attempt that is
    // abandoned may have taken a branch the next attempt folds away, so its rewrites (and the constants decoded from them) are undone.
    const code = this.snapshotCode(F);
    for (let attempt = 0; ; attempt++) {
      if (attempt > 64) fail('discovery restarted more than 64 times');
      const locals = new Set(F.locals); const tempN = F.tempN;
      try { return this.liftLoopOnce(F, found); } catch (e) {
        if (!(e instanceof RestartSig)) throw e;
        F.locals = locals; F.tempN = tempN; code.restore();
        this.stats.restarts = (this.stats.restarts || 0) + 1;
        if (this.opts.debugRestart) this.opts.debugRestart(F, { addr: [...F.addrRegs], ctrl: [...F.ctrlRegs], widened: F.widened.size, snapshot: code.size, instructions: this.stats.instructions });
      }
    }
  }

  /** The operand fields of one instruction slot, in every instruction array. */
  readSlot(F, pc) { this.isProtoArray(F, null); return [...F.protoArrays].map((t) => t.get(pc)); }
  writeSlot(F, pc, vals) { [...F.protoArrays].forEach((t, i) => { if (t.get(pc) !== vals[i]) t.set(pc, vals[i]); }); }

  /**
   * A restorable copy of everything the function's dispatch can change in place: every table, buffer and upvalue cell reachable from
   * its upvalues (the instruction arrays, the constant views and their caches, the decoder's buffer and state), not the globals.
   */
  snapshotCode(F) {
    const V = this.V;
    const seen = new Set(); const tables = []; const buffers = []; const boxes = [];
    const stack = [];
    const push = (x) => { if (x && typeof x === 'object' && !seen.has(x)) { seen.add(x); stack.push(x); } };
    for (const b of F.closure.upvals) push(b);
    while (stack.length) {
      if (seen.size > 400000) fail('the function state is too large to snapshot');
      const x = stack.pop();
      if (x instanceof V.LuaTable) {
        if (this.isEnvTable(x)) continue;
        tables.push([x, x.arr.slice(), x.hash ? new Map(x.hash) : null, x.meta]);
        for (const v of x.arr) push(v);
        if (x.hash) for (const [k, v] of x.hash) { push(k); push(v); }
        push(x.meta);
      } else if (x instanceof V.LuaBuffer) buffers.push([x, x.bytes.slice()]);
      else if (x instanceof V.LuaFunction) { for (const b of x.upvals || []) push(b); }
      else if (x instanceof V.NativeFunction) continue;
      else if ('v' in x && Object.keys(x).length === 1) { boxes.push([x, x.v]); push(x.v); }
    }
    return {
      size: seen.size,
      restore: () => {
        for (const [t, arr, hash, meta] of tables) { t.arr = arr.slice(); t.hash = hash ? new Map(hash) : null; t.meta = meta; t.keyCache = null; t.keyPos = null; }
        for (const [b, by] of buffers) b.bytes.set(by);
        for (const [b, v] of boxes) b.v = v;
      },
    };
  }

  nodeKey(F, li, pc, regConst) {
    const base = `${li.idx}:${pc}`;
    const widened = F.widened.has(base);
    const regs = widened || !F.ctrlRegs.size ? [...F.addrRegs] : [...new Set([...F.addrRegs, ...F.ctrlRegs])];
    if (!regs.length) return base;
    const codeLen = F.codeLen || (F.codeLen = Math.max(0, ...[...(F.protoArrays || [])].map((t) => t.arr.length)));
    return base + '|' + regs.sort((a, b) => a - b).map((k) => {
      if (!regConst || !regConst.has(k)) return '?';
      const v = regConst.get(k);
      if (F.addrRegs.has(k) && !F.ctrlRegs.has(k)) return Number.isInteger(v) && v >= 0 && v <= codeLen ? keyText(v) : '?';   // only a code address
      return widened ? '?' : keyText(v);
    }).join(',');
  }

  /**
   * A branch whose condition is not known: find the registers it reads (through the defining statements of this instruction and the
   * straight-line instructions before it) that are not redefined there. Those that hold a constant on some discovered path are keyed.
   */
  noteControlRegs(F, key, r, irOf, predOf, entry) {
    const want = new Set();
    const namesIn = (node, out) => JSON.stringify(node, (k, v) => { if (v && v.type === 'Name' && typeof v.name === 'string') out.add(v.name); return v; });
    const cond = r.term.cond && r.term.cond.e ? r.term.cond.e : r.term.cond;
    namesIn(cond, want);
    // one backward pass over the assignments (nested residual statements flattened in source order)
    const defsIn = (stmts) => {
      const flat = [];
      JSON.stringify(stmts, (k, v) => { if (v && (v.type === 'Assign' || v.type === 'Local' || v.type === 'CompoundAssign')) flat.push(v); return v; });
      for (let i = flat.length - 1; i >= 0; i--) {
        const v = flat[i];
        if (v.type === 'CompoundAssign') { if (v.target && v.target.type === 'Name' && want.has(v.target.name)) namesIn(v.value, want); continue; }
        const tg = v.type === 'Assign' ? v.targets : (v.names || []).map((n) => (typeof n === 'string' ? { type: 'Name', name: n } : n));
        if (!tg.some((t) => t && t.type === 'Name' && want.has(t.name))) continue;
        for (const t of tg) if (t && t.type === 'Name') want.delete(t.name);
        namesIn(v.values || v.exprs || [], want);
      }
    };
    defsIn(r.ir);
    let k = key;
    for (let depth = 0; depth < 96; depth++) {
      k = predOf.get(k);
      if (k === undefined || !irOf.has(k)) break;
      defsIn(irOf.get(k));
    }
    const re = new RegExp(`^r${F.id}_(\\d+)$`);
    const found = [];
    for (const n of want) {
      const m = re.exec(n); if (!m) continue;
      const reg = Number(m[1]);
      if (F.addrRegs.has(reg) || F.ctrlRegs.has(reg)) continue;
      if (F.pendingCtrl.has(reg)) continue;
      const here = entry.get(key);
      if (here && here.lost.has(reg)) found.push(reg);
    }
    // collected for the whole round: discovery restarts once at its fixed point with every register found
    for (const reg of found) F.pendingCtrl.add(reg);
  }

  liftLoopOnce(F, found) {
    const li0 = this.loopInfo(F, found);
    const env0 = found.env;
    const pc0 = env0.get(li0.pcVar);
    if (typeof pc0 !== 'number') fail('the program counter does not start at a known instruction');
    // pass 1: discovery to a fixed point. A node's entry register constants are the intersection over every predecessor found so far;
    // when that shrinks, the node is evaluated again (a branch folded on a constant may open up). The format's own decryption steps are
    // carried out on first evaluation, in program order along each path.
    const succ = new Map();      // key -> successor keys
    const nodeOf = new Map();    // key -> { li, pc }
    const entry = new Map();     // key -> { env, rc }
    const k0 = this.nodeKey(F, li0, pc0, env0.regConst);
    nodeOf.set(k0, { li: li0, pc: pc0 });
    entry.set(k0, { env: env0, rc: new Map(env0.regConst || []), lost: new Set() });
    const queue = [k0];
    const queued = new Set([k0]);
    const deferred = new Map();  // key -> LiftError from its latest evaluation
    const irOf = new Map();      // key -> statements of its latest evaluation
    const predOf = new Map();    // key -> the predecessor it was first reached from
    const perPc = new Map();     // loop:pc -> number of distinct keys
    const resultOf = new Map();  // key -> its latest evaluation (at the fixed point: the one made from its final entry state)
    const keyOf = (x, env) => { const k = this.nodeKey(F, x.li, x.pc, env.regConst); nodeOf.set(k, x); return k; };
    let n = 0;
    const pendingWiden = new Set();
    while (queue.length) {
      const key = queue.shift();
      queued.delete(key);
      ++this.stats.instructions;
      if (++n > this.maxInstr) fail(`a discovery round needs more than ${this.maxInstr} instruction evaluations`);
      if ((n & 1023) === 0 && Date.now() > this.deadline) fail(`the lift exceeded its time budget of ${Math.round(this.timeBudget / 1000)} s`);
      if (this.opts && this.opts.debugDiscovery && n % 50000 === 0) this.opts.debugDiscovery(F, n, entry, nodeOf, queue.length);
      const st = entry.get(key);
      const envIn = new Map(st.env); envIn.regConst = new Map(st.rc); envIn.regLost = st.lost;
      let r;
      try { r = this.stepInstr(F, nodeOf.get(key), envIn, { discover: true }); } catch (e) {
        // an evaluation with the entry constants known so far can fail where the fixed point would not (a register still holding the
        // value from the first path found). Keep the error; it stands only if the node's entry state no longer changes.
        if (!(e instanceof LiftError)) throw e;
        deferred.set(key, e); succ.set(key, []); continue;
      }
      deferred.delete(key);
      irOf.set(key, r.ir);
      resultOf.set(key, r);
      if (r.term && r.term.kind === 'unknown') {
        this.noteControlRegs(F, key, r, irOf, predOf, entry);
        const e = new LiftError(r.term.message); e.located = true;
        deferred.set(key, e); succ.set(key, []); continue;
      }
      if (r.term && r.term.kind === 'branch') this.noteControlRegs(F, key, r, irOf, predOf, entry);
      const keys = r.succ.map((x) => keyOf(x, r.env));
      succ.set(key, keys);
      // registers whose constant was dropped where paths merge, and not written since
      const lostOut = new Set([...st.lost].filter((k) => !r.written.has(k)));
      for (const s of keys) {
        const out = r.env.regConst || new Map();
        const cur = entry.get(s);
        if (!cur) {
          const x = nodeOf.get(s); const base = `${x.li.idx}:${x.pc}`;
          const n2 = (perPc.get(base) || 0) + 1; perPc.set(base, n2);
          // too many contexts at one pc: collect it (and every other such pc this round), drop the extra context, restart once
          if (n2 > 256 && F.ctrlRegs.size && !F.widened.has(base)) { pendingWiden.add(base); continue; }
          entry.set(s, { env: r.env, rc: new Map(out), lost: new Set(lostOut) });
          predOf.set(s, key);
          if (!queued.has(s)) { queue.push(s); queued.add(s); }
          continue;
        }
        const met = intersectConst(cur.rc, out);
        let grew = false;
        for (const k of [...cur.rc.keys()].filter((k) => !met.has(k)).concat([...lostOut])) if (!cur.lost.has(k)) { cur.lost.add(k); grew = true; }
        if (met.size < cur.rc.size || grew) {
          cur.rc = met;
          if (!queued.has(s)) { queue.push(s); queued.add(s); }
        }
      }
    }
    if (pendingWiden.size) {
      if (this.opts.debugWiden) this.opts.debugWiden(F, pendingWiden, nodeOf, entry);
      for (const b of pendingWiden) F.widened.add(b);
      throw new RestartSig();
    }
    if (F.pendingCtrl.size || F.pendingAddr.size) {
      for (const reg of F.pendingCtrl) F.ctrlRegs.add(reg);
      for (const reg of F.pendingAddr) F.addrRegs.add(reg);
      F.pendingCtrl.clear(); F.pendingAddr.clear();
      throw new RestartSig();
    }
    // predecessors from the final graph (only nodes reachable from the entry)
    const reach = new Set([k0]); const stack = [k0]; const order = [];
    while (stack.length) { const k = stack.pop(); order.push(k); for (const s of succ.get(k) || []) if (!reach.has(s)) { reach.add(s); stack.push(s); } }
    // what is still unknown at the fixed point is written out as a stop: the lifted program raises an error there rather than
    // continuing somewhere invented, and the function is reported incomplete with the reason
    const stops = new Map();
    for (const [k, e] of deferred) if (reach.has(k)) {
      if (e.decoder || /next program counter is not known|calls|a register|handler|known only at run time/.test(e.message)) stops.set(k, e.message);
      else throw e;
    }
    if (this.opts.debugStops) this.opts.debugStops(F, stops, reach.size);
    if (stops.size > Math.max(64, reach.size / 20)) throw deferred.get([...stops.keys()][0]);
    const preds = new Map();
    for (const k of reach) for (const s of succ.get(k) || []) { if (!preds.has(s)) preds.set(s, new Set()); preds.get(s).add(k); }
    // coverage: distinct instructions reached against the function's instruction count
    {
      const pcs = new Set([...reach].map((k) => nodeOf.get(k).pc));
      const len = F.codeLen || Math.max(0, ...[...(F.protoArrays || [])].map((t) => t.arr.length));
      this.stats.pcsReached = (this.stats.pcsReached || 0) + pcs.size;
      this.stats.codeLength = (this.stats.codeLength || 0) + len;
      this.stats.stops = (this.stats.stops || 0) + stops.size;
    }
    // leaders: the entry, every node with more or less than one predecessor, every successor of a branch
    const leaders = new Set([k0, ...stops.keys()]);
    for (const key of order) {
      const p = preds.get(key);
      if (!p || p.size !== 1) leaders.add(key);
      const s = succ.get(key);
      if (s.length > 1) for (const x of s) leaders.add(x);
    }
    // pass 2: emission, one basic block per leader, from the fixed-point entry state
    const blocks = new Map();
    for (const lead of leaders) {
      if (!succ.has(lead)) continue;
      if (stops.has(lead)) {
        const why = stops.get(lead).replace(/^function \d+, /, '');
        F.incomplete.push(`not recovered: ${why}`);
        blocks.set(lead, { stmts: [{ type: 'CallStmt', call: N.call(N.name('error'), [N.str(`LURAPH_UNRECOVERED: ${why}`)]) }], term: { kind: 'return', values: [] } });
        continue;
      }
      // the statements are those of each node's evaluation at the fixed point (made from its final entry state). Running the
      // instructions again would find the format's decoder state as the whole discovery left it, not as this path had it.
      const stmts = [];
      let key = lead;
      for (let guard = 0; ; guard++) {
        if (guard > 200000) fail('a basic block does not end');
        const r = resultOf.get(key);
        if (!r) fail(`instruction ${nodeOf.get(key).pc} has no evaluation at the fixed point`);
        stmts.push(...r.ir);
        const keys = succ.get(key);
        if (r.term) {
          const term = r.term.kind === 'branch' ? { ...r.term, t: keys[0], f: keys[1] } : r.term;
          blocks.set(lead, { stmts, term });
          break;
        }
        const nx = keys[0];
        if (leaders.has(nx) || !succ.has(nx)) { blocks.set(lead, { stmts, term: { kind: 'goto', to: nx } }); break; }
        key = nx;
      }
    }
    let body;
    try {
      // Luraph's flattening and the per-context copies of shared code leave cycles with more than one entry, which no structured
      // loop expresses. Each such cycle is written as a small state machine of its own (a local dispatch loop); the rest of the
      // function is structured as usual. The behaviour is unchanged.
      const newVar = () => { const v = `state${F.id}_${++this.stateN}`; F.locals.add(v); return v; };
      let c = collapseMultiEntry(blocks, k0, newVar);
      this.stats.dispatchLoops = (this.stats.dispatchLoops || 0) + c.collapsed;
      this.stats.dispatchBlocks = (this.stats.dispatchBlocks || 0) + c.blocks;
      // a loop the structurer cannot express (exits to many unrelated places) is written the same way; a block that two structured
      // paths both need is copied for each of them (bounded)
      let copied = 0; const copyBudget = Math.max(400, blocks.size);
      for (let round = 0; ; round++) {
        try {
          body = structure(blocks, c.entry, { negate: (x) => negateExpr(x), makeReturn: (values) => ({ type: 'Return', values: values || [] }) });
          break;
        } catch (e) {
          if (!(e instanceof CfgError) || round >= 2000) throw e;
          if (e.block !== undefined && blocks.has(e.block) && copied < copyBudget) {
            const n = splitBlock(blocks, e.block);
            if (n) { copied += n; this.stats.copiedBlocks = (this.stats.copiedBlocks || 0) + n; continue; }
          }
          const c2 = collapseMultiEntry(blocks, c.entry, newVar, { cycle: e.loopNodes || null });
          if (!c2.collapsed) throw e;
          c = c2;
          this.stats.dispatchLoops += c2.collapsed; this.stats.dispatchBlocks += c2.blocks;
        }
      }
    } catch (e) {
      if (!(e instanceof CfgError)) throw e;
      F.incomplete.push(`control flow not structured: ${e.message}`);
      body = flatFallback(blocks, k0);
    }
    this.stats.blocks = (this.stats.blocks || 0) + blocks.size;
    this.fillClosures(F, body);
    // each register and temporary is declared in the innermost block that holds all its uses where that is safe (Lua allows 200
    // active locals per function); the rest at the head of the function
    const own = new RegExp(`^(?:(?:r|t|state)${F.id}_\\d+|L${F.id}_\\w+)$`);
    const head = scopeLocals(body, (n) => own.test(n));
    const spillName = `spill${F.id}`;
    const sp = spillLocals(body, head, spillName);
    const decl = sp.keep.sort(naturalCmp);
    this.stats.headLocals = Math.max(this.stats.headLocals || 0, decl.length);
    this.stats.spilledLocals = (this.stats.spilledLocals || 0) + sp.spilled.length;
    const out = [];
    if (sp.spilled.length) out.push(N.local([spillName], [{ type: 'Table', fields: [] }]));
    for (let i = 0; i < decl.length; i += 60) out.push(N.local(decl.slice(i, i + 60), []));
    if (F.incomplete.length) out.unshift({ type: 'CallStmt', call: N.call(N.name('LURAPH_INCOMPLETE'), [N.str([...new Set(F.incomplete)].join('; '))]) });
    return [...out, ...body];
  }

  /** Register constants are only carried within a basic block; drop them at a leader. */
  cleanEnv(F, env) {
    const e = new Map(env);
    e.regConst = new Map();
    // return addresses are part of the node's identity: they are known exactly at every node
    if (env.regConst) for (const k of F.addrRegs) if (env.regConst.has(k)) e.regConst.set(k, env.regConst.get(k));
    return e;
  }

  /**
   * Evaluate one instruction: one pass through its dispatch loop's body with pc known.
   * @returns {{ succ:{li,pc}[], env:Map, ir:object[], term:object|null }}
   */
  stepInstr(F, node, envIn, { discover }) {
    let guard = 0;
    let { li, pc } = node;
    const written = new Set();
    const lost = envIn.regLost || new Set();
    for (;;) {
      const env = new Map(envIn);
      env.set(li.pcVar, pc);
      const ctx = this.ctx(F, li.pcVar, new Map(envIn.regConst || []));
      ctx.discover = discover; ctx.pc = pc; ctx.li = li; ctx.written = written; ctx.regLost = lost;
      let term = null;
      let next = null;
      try {
        this.execBlock(li.loop.body, env, ctx);
      } catch (e) {
        if (e instanceof this.V.LuaError || (e instanceof this.V.SandboxLimit && e.kind === 'memory')) {
          const what = e instanceof this.V.LuaError ? (typeof e.value === 'string' ? e.value : 'an error') : `a sandbox memory limit (${e.detail || e.message})`;
          const le = new LiftError(`the file's decoder raised: ${what}`);
          le.decoder = true; e = le;
        }
        if (e instanceof LiftError && !e.located) { e.located = true; e.message = `function ${F.id}, mode ${li.idx}, instruction ${pc}: ${e.message}`; }
        if (e instanceof LiftError && e.sym && discover) return { succ: [], env, ir: ctx.ir, written, term: { kind: 'unknown', cond: e.sym, message: e.message } };
        if (e instanceof ReturnSig) term = { kind: 'return', values: e.values.map((v) => this.expr(v, F)) };
        else if (e instanceof BreakSig) {
          // left the dispatch loop: a change of dispatch mode, or the end of the function
          try {
            this.continueAfter(F, li.loop, env, ctx);
            term = { kind: 'return', values: [] };
          } catch (e2) {
            if (e2 instanceof ReturnSig) term = { kind: 'return', values: e2.values.map((v) => this.expr(v, F)) };
            else if (e2 instanceof DispatchFound) { next = this.loopInfo(F, e2); this.stats.modeSwitches = (this.stats.modeSwitches || 0) + 1; }
            else throw e2;
          }
        } else throw e;
      }
      env.regConst = ctx.regConst;
      if (this.trace) this.trace(F, pc, env, ctx, term);
      if (term) return { succ: [], env, ir: ctx.ir, written, term };
      const nli = next || li;
      const nx = env.get(nli.pcVar);
      // a self-decrypting instruction rewrites itself and runs again at the same pc
      if (!next && nx === pc && ctx.mutated) {
        if (++guard > 8) fail(`instruction ${pc} keeps rewriting itself`);
        if (discover) this.stats.decrypted++;
        if (ctx.ir.length) fail(`instruction ${pc} rewrote itself after producing program statements`);
        envIn = env;
        continue;
      }
      if (typeof nx === 'number') return { succ: [{ li: nli, pc: nx }], env, ir: ctx.ir, written, term: null };
      if (nx instanceof Choice && typeof nx.a === 'number' && typeof nx.b === 'number') {
        if (nx.a === nx.b) return { succ: [{ li: nli, pc: nx.a }], env, ir: ctx.ir, written, term: null };
        return { succ: [{ li: nli, pc: nx.a }, { li: nli, pc: nx.b }], env, ir: ctx.ir, written, term: { kind: 'branch', cond: nx.cond, t: null, f: null } };
      }
      const msg = `function ${F.id}, mode ${li.idx}, instruction ${pc}: the next program counter is not known (${describe(nx)})`;
      // in discovery an unknown target is a question for the control-register slice (an encrypted jump `h = D[k ~ m]` whose operands
      // were merged away); it stands as an error only if it is still unknown at the fixed point
      if (discover && nx instanceof Sym) return { succ: [], env, ir: ctx.ir, written, term: { kind: 'unknown', cond: nx, message: msg } };
      fail(msg);
    }
  }

  // ---- statements ----

  execBlock(stmts, env, ctx) {
    for (const s of stmts) this.exec(s, env, ctx);
  }

  varOf(F, node) {
    const v = F.info.varOf.get(node);
    if (!v) fail(`no scope information for '${node.name}'`);
    return v;
  }

  exec(s, env, ctx) {
    const F = ctx.F;
    switch (s.type) {
      case 'Local': {
        if (ctx.pcVar === null && s.ids.length === 1 && s.values.length === 1 && s.values[0].type === 'Call' && !F.regsBound) {
          const fv = this.eval(s.values[0].fn, env, ctx);
          if (fv instanceof this.V.NativeFunction && this.nativeName(fv) === 'table.create') {
            F.regsBound = true;
            env.set(this.varOf(F, s.ids[0]), F.regs);
            return;
          }
        }
        const vals = this.evalList(s.values, env, ctx, s.ids.length);
        s.ids.forEach((id, i) => this.bindLocal(this.varOf(F, id), vals[i], env, ctx));
        return;
      }
      case 'Assign': {
        const via = ctx.pcVar !== null ? this.noteIndirectJump(s, env, ctx) : null;
        // evaluate all right-hand sides first, then targets' objects/keys, then assign left to right
        const targets = s.targets.map((t) => (t.type === 'Index' ? { t, obj: this.eval(t.obj, env, ctx), key: this.eval(t.key, env, ctx) } : { t }));
        const vals = this.evalList(s.values, env, ctx, s.targets.length);
        targets.forEach((tg, i) => this.assignTo(tg, vals[i], env, ctx));
        // a return address is consumed by the jump through it: keeping it would make every past call site a separate context.
        // A later jump through the same register without a new address then fails as an unknown program counter (never silently).
        if (via !== null && !this.keepAddr) ctx.regConst.delete(via);
        return;
      }
      case 'CompoundAssign': {
        const t = s.target;
        const tg = t.type === 'Index' ? { t, obj: this.eval(t.obj, env, ctx), key: this.eval(t.key, env, ctx) } : { t };
        const cur = tg.obj !== undefined ? this.indexValue(tg.obj, tg.key, ctx) : this.eval(t, env, ctx);
        const v = this.binop(s.op, cur, this.eval(s.value, env, ctx), ctx);
        this.assignTo(tg, v, env, ctx);
        return;
      }
      case 'CallStmt': {
        const r = this.evalCall(s.call, env, ctx, true);
        if (r instanceof Sym) { const st = exprStmt(r.e); if (st) ctx.ir.push(st); }
        return;
      }
      case 'If': {
        for (const c of s.clauses) {
          const snap = this.snapshot(env, ctx);
          const cv = this.eval(c.cond, env, ctx);
          if (cv instanceof Sym) {
            try { return this.symbolicIf(s, c, cv, env, ctx); } catch (e) {
              if (!(e instanceof DynamicSig) || ctx.inLoop) throw e;   // inside a handler loop: the whole loop becomes code
              this.restore(snap, env, ctx);
              const rest = s.clauses.slice(s.clauses.indexOf(c));
              ctx.ir.push(...this.residualStmt({ type: 'If', clauses: rest, orelse: s.orelse }, env, ctx));
              return;
            }
          }
          if (truthy(cv)) return this.execScoped(c.body, env, ctx);
        }
        if (s.orelse) this.execScoped(s.orelse, env, ctx);
        return;
      }
      case 'Do': return this.execScoped(s.body, env, ctx);
      case 'While': {
        // the dispatch loop?
        const f = s.body[0];
        if (s.cond.type === 'True' && f && f.type === 'Local' && f.values.length === 1 && f.values[0].type === 'Index'
          && f.values[0].obj.type === 'Name' && f.values[0].key.type === 'Name' && ctx.pcVar === null) {
          const pcVar = this.varOf(F, f.values[0].key);
          const ops = env.get(this.varOf(F, f.values[0].obj));
          if (typeof env.get(pcVar) === 'number' && ops instanceof this.V.LuaTable) {
            const e2 = new Map(env); e2.regConst = new Map(ctx.regConst);
            throw new DispatchFound(s, e2, pcVar, this.varOf(F, f.values[0].obj));
          }
        }
        return this.staticOrResidual(s, env, ctx, () => {
          let guard = 0;
          for (;;) {
            const cv = this.eval(s.cond, env, ctx);
            if (cv instanceof Sym) throw new DynamicSig('loop condition');
            if (!truthy(cv)) return;
            if (++guard > 100000) fail('a handler loop did not finish');
            try { this.execScoped(s.body, env, { ...ctx, inLoop: true }); } catch (e) { if (e instanceof BreakSig) return; throw e; }
          }
        });
      }
      case 'Repeat': {
        return this.staticOrResidual(s, env, ctx, () => {
          let guard = 0;
          for (;;) {
            if (++guard > 100000) fail('a handler loop did not finish');
            try { this.execBlock(s.body, env, { ...ctx, inLoop: true }); } catch (e) { if (e instanceof BreakSig) return; throw e; }
            const cv = this.eval(s.cond, env, ctx);
            if (cv instanceof Sym) throw new DynamicSig('loop condition');
            if (truthy(cv)) return;
          }
        });
      }
      case 'NumFor': {
        const a = this.eval(s.start, env, ctx); const b = this.eval(s.stop, env, ctx); const st = s.step ? this.eval(s.step, env, ctx) : 1;
        if (typeof a !== 'number' || typeof b !== 'number' || typeof st !== 'number') fail('a handler loop with bounds known only at run time');
        const v = this.varOf(F, s.id);
        let guard = 0;
        for (let i = a; st > 0 ? i <= b : i >= b; i += st) {
          if (++guard > 100000) fail('a handler loop did not finish');
          env.set(v, i);
          try { this.execScoped(s.body, env, ctx); } catch (e) { if (e instanceof BreakSig) return; throw e; }
        }
        return;
      }
      case 'GenFor': {
        const vals = this.evalList(s.exprs, env, ctx, 3);
        let [f, st, ctl] = vals;
        const ids = s.ids.map((id) => this.varOf(F, id));
        // `for k in next, T` over a table the VM keeps for itself (open upvalues): iterate it for real
        // `for k in next, T`: only the interpreter's own upvalue bookkeeping (closing captured registers when a scope ends). In the
        // lifted source a captured local is simply a local, so the loop has no counterpart; it is skipped.
        if (f instanceof this.V.NativeFunction && this.nativeName(f) === 'next') { this.stats.closeLoops = (this.stats.closeLoops || 0) + 1; return; }
        if (!(f instanceof this.V.NativeFunction) || !(st instanceof this.V.LuaTable)) fail('a handler iterates over something known only at run time');
        let guard = 0;
        for (;;) {
          if (++guard > 100000) fail('a handler loop did not finish');
          const r = this.sb.callValue(this.m, f, [st, ctl], '');
          if (r[0] === undefined) return;
          ctl = r[0];
          ids.forEach((v, i) => env.set(v, r[i]));
          try { this.execScoped(s.body, env, ctx); } catch (e) { if (e instanceof BreakSig) return; throw e; }
        }
      }
      case 'Return': {
        const vals = this.evalList(s.values, env, ctx, -1);
        throw new ReturnSig(vals);
      }
      case 'Break': throw new BreakSig();
      case 'LocalFunction': case 'Function': fail('a handler defines a function');
      default: fail(`unsupported statement in a handler: ${s.type}`);
    }
  }

  execScoped(stmts, env, ctx) { this.execBlock(stmts, env, ctx); }

  /**
   * An `if` whose condition is a program value. Both arms are evaluated; if they differ only in where the program counter goes, the
   * instruction is a branch. If both arms produce program statements, the `if` itself is a program statement (with the counter equal).
   */
  symbolicIf(s, clause, cv, env, ctx) {
    const idx = s.clauses.indexOf(clause);
    const thenBody = clause.body;
    const rest = idx + 1 < s.clauses.length ? [{ type: 'If', clauses: s.clauses.slice(idx + 1), orelse: s.orelse }] : (s.orelse || []);
    const run = (body) => {
      const e = new Map(env);
      const c = { ...ctx, ir: [], mutated: false, regConst: new Map(ctx.regConst) };
      let sig = null;
      try { this.execBlock(body, e, c); } catch (x) { if (x instanceof ReturnSig || x instanceof BreakSig) sig = x; else throw x; }
      return { e, c, sig };
    };
    const A = run(thenBody);
    const B = run(rest);
    if (A.sig || B.sig) {
      // a conditional return: `if cond then return x end` inside a handler
      if (A.sig instanceof ReturnSig && !B.sig && !B.c.ir.length) {
        ctx.ir.push(...A.c.ir.length ? [{ type: 'If', clauses: [{ cond: cv.e, body: [...A.c.ir, { type: 'Return', values: A.sig.values.map((v) => this.expr(v, ctx.F)) }] }], orelse: null }]
          : [{ type: 'If', clauses: [{ cond: cv.e, body: [{ type: 'Return', values: A.sig.values.map((v) => this.expr(v, ctx.F)) }] }], orelse: null }]);
        for (const [k, v] of B.e) env.set(k, v);
        ctx.regConst = B.c.regConst;
        return;
      }
      throw new DynamicSig('a run-time condition guards a return or a break');
    }
    const pcA = A.e.get(ctx.pcVar); const pcB = B.e.get(ctx.pcVar);
    if (A.c.mutated || B.c.mutated) fail('an instruction rewrites itself under a condition known only at run time');
    // merge every interpreter variable: equal values stay; differing program counters become a Choice; anything else is materialised
    for (const [k, va] of A.e) {
      const vb = B.e.get(k);
      if (same(va, vb)) { env.set(k, va); continue; }
      if (k === ctx.pcVar) { env.set(k, new Choice(cv.e, pcA, pcB)); continue; }
      if (va instanceof Sym || vb instanceof Sym || isPlain(va) || isPlain(vb)) {
        const t = ctx.F.temp();
        A.c.ir.push(N.assign([N.name(t)], [this.expr(va, ctx.F)]));
        B.c.ir.push(N.assign([N.name(t)], [this.expr(vb, ctx.F)]));
        env.set(k, new Sym(N.name(t)));
        continue;
      }
      fail('two arms of a run-time condition leave the VM in different states');
    }
    ctx.regConst = intersectConst(A.c.regConst, B.c.regConst);
    if (A.c.ir.length || B.c.ir.length) {
      if (pcA !== pcB && !(typeof pcA === 'number' && typeof pcB === 'number')) fail('a handler branches and writes the program on the same condition');
      if (pcA !== pcB) {
        // statements on the arms and a branch: keep statements inside, then branch on the same (already evaluated) condition
        const t = ctx.F.temp();
        ctx.ir.push(N.assign([N.name(t)], [cv.e]));
        ctx.ir.push({ type: 'If', clauses: [{ cond: N.name(t), body: A.c.ir }], orelse: B.c.ir.length ? B.c.ir : null });
        env.set(ctx.pcVar, new Choice(N.name(t), pcA, pcB));
        return;
      }
      ctx.ir.push({ type: 'If', clauses: [{ cond: cv.e, body: A.c.ir }], orelse: B.c.ir.length ? B.c.ir : null });
    }
  }

  snapshot(env, ctx) { return { env: new Map(env), rc: new Map(ctx.regConst), ir: ctx.ir.length }; }
  restore(snap, env, ctx) { env.clear(); for (const [k, v] of snap.env) env.set(k, v); ctx.regConst = snap.rc; ctx.ir.length = snap.ir; }

  /** Evaluate a handler loop statically; if its control flow turns out to depend on program values, emit it as code instead. */
  staticOrResidual(s, env, ctx, run) {
    const snap = this.snapshot(env, ctx);
    try { return run(); } catch (e) {
      if (!(e instanceof DynamicSig)) throw e;
      this.restore(snap, env, ctx);
      ctx.ir.push(...this.residualStmt(s, env, ctx));
    }
  }

  /** Interpreter variables assigned inside a statement (not declared there): they must live in one program variable across its arms. */
  assignedVars(F, stmts) {
    const declared = new Set(); const assigned = new Set();
    const walk = (x) => {
      if (!x || typeof x !== 'object') return;
      if (Array.isArray(x)) { x.forEach(walk); return; }
      if (x.type === 'Func') return;
      if (x.type === 'Local') x.ids.forEach((id) => declared.add(this.varOf(F, id)));
      if (x.type === 'NumFor') declared.add(this.varOf(F, x.id));
      if (x.type === 'GenFor') x.ids.forEach((id) => declared.add(this.varOf(F, id)));
      if (x.type === 'Assign') x.targets.forEach((t) => { if (t.type === 'Name') assigned.add(this.varOf(F, t)); });
      if (x.type === 'CompoundAssign' && x.target.type === 'Name') assigned.add(this.varOf(F, x.target));
      for (const k in x) if (k !== 'line') walk(x[k]);
    };
    walk(stmts);
    return [...assigned].filter((v) => !declared.has(v) && v.kind !== 'global');
  }

  /**
   * Emit a handler statement as program code: operands and other known values folded in, registers named, interpreter variables turned
   * into program temporaries. Used for handler-internal control flow on program values (a NaN check, a loop over a value's digits ...).
   */
  residualStmt(s, env, ctx) {
    const F = ctx.F;
    // variables written inside get one program temporary each, holding their current value on entry
    const pre = [];
    for (const v of this.assignedVars(F, [s])) {
      if (v === ctx.pcVar) fail('the program counter is written under a condition known only at run time');
      const cur = env.get(v);
      if (cur instanceof Sym && cur.e.type === 'Name' && ctx.resTemps && ctx.resTemps.get(v) === cur.e.name) continue;
      const t = F.temp();
      if (cur !== undefined) pre.push(N.assign([N.name(t)], [this.expr(cur, F)]));
      env.set(v, new Sym(N.name(t)));
      (ctx.resTemps || (ctx.resTemps = new Map())).set(v, t);
    }
    const c = { ...ctx, ir: [], residual: true, resTemps: ctx.resTemps || new Map() };
    const out = this.residualOne(s, env, c);
    ctx.regConst = new Map();
    return [...pre, ...out];
  }

  residualBlock(stmts, env, ctx) {
    const out = [];
    for (const s of stmts) out.push(...this.residualOne(s, env, ctx));
    return out;
  }

  residualOne(s, env, ctx) {
    const F = ctx.F;
    const sub = { ...ctx, ir: [] };
    const tempFor = (v) => {
      let t = ctx.resTemps.get(v);
      if (!t) { t = F.temp(); ctx.resTemps.set(v, t); }
      return t;
    };
    switch (s.type) {
      case 'Local': {
        const vals = this.evalList(s.values, env, sub, s.ids.length);
        const out = [...sub.ir];
        s.ids.forEach((id, i) => {
          const v = this.varOf(F, id);
          const t = tempFor(v);
          out.push(N.assign([N.name(t)], [this.expr(vals[i], F)]));
          env.set(v, new Sym(N.name(t)));
        });
        return out;
      }
      case 'Assign': case 'CompoundAssign': {
        const targets = s.type === 'Assign' ? s.targets : [s.target];
        const tg = targets.map((t) => (t.type === 'Index' ? { t, obj: this.eval(t.obj, env, sub), key: this.eval(t.key, env, sub) } : { t }));
        let vals;
        if (s.type === 'Assign') vals = this.evalList(s.values, env, sub, targets.length);
        else {
          const cur = tg[0].obj !== undefined ? this.indexValue(tg[0].obj, tg[0].key, sub) : this.eval(s.target, env, sub);
          vals = [this.binop(s.op, cur, this.eval(s.value, env, sub), sub)];
        }
        const out = [...sub.ir];
        const c2 = { ...sub, ir: [] };
        tg.forEach((g, i) => {
          if (g.t.type === 'Name') {
            const v = this.varOf(F, g.t);
            if (v === ctx.pcVar) fail('the program counter is written inside code that depends on a run-time value');
            const t = tempFor(v);
            c2.ir.push(N.assign([N.name(t)], [this.expr(vals[i], F)]));
            env.set(v, new Sym(N.name(t)));
          } else {
            if (g.obj instanceof this.V.LuaTable && !(g.obj instanceof FreshTable)) fail('a VM table is written inside code that depends on a run-time value');
            this.assignTo(g, vals[i], env, c2);
          }
        });
        return [...out, ...c2.ir];
      }
      case 'CallStmt': {
        const r = this.evalCall(s.call, env, sub, true);
        const out = [...sub.ir];
        if (r instanceof Sym) { const st = exprStmt(r.e); if (st) out.push(st); }
        return out;
      }
      case 'Do': return [{ type: 'Do', body: this.residualBlock(s.body, env, ctx) }];
      case 'If': {
        const out = [];
        const clauses = [];
        for (const c of s.clauses) {
          const cv = this.eval(c.cond, env, sub);
          out.push(...sub.ir); sub.ir = [];
          if (!(cv instanceof Sym)) {
            if (truthy(cv)) {
              const body = this.residualBlock(c.body, env, ctx);
              if (!clauses.length) return [...out, ...body];
              return [...out, { type: 'If', clauses, orelse: body }];
            }
            continue;
          }
          clauses.push({ cond: cv.e, body: this.residualBlock(c.body, env, ctx) });
        }
        const orelse = s.orelse ? this.residualBlock(s.orelse, env, ctx) : null;
        if (!clauses.length) return [...out, ...(orelse || [])];
        return [...out, { type: 'If', clauses, orelse: orelse && orelse.length ? orelse : null }];
      }
      case 'While': {
        const cv = this.eval(s.cond, env, sub);
        const body = this.residualBlock(s.body, env, { ...ctx, inResidualLoop: true });
        return [...sub.ir, { type: 'While', cond: this.expr(cv, F), body }];
      }
      case 'Repeat': {
        const body = this.residualBlock(s.body, env, { ...ctx, inResidualLoop: true });
        const cv = this.eval(s.cond, env, sub);
        if (sub.ir.length) fail('a loop condition needs program statements');
        return [{ type: 'Repeat', body, cond: this.expr(cv, F) }];
      }
      case 'NumFor': {
        const a = this.eval(s.start, env, sub); const b = this.eval(s.stop, env, sub); const st = s.step ? this.eval(s.step, env, sub) : undefined;
        const v = this.varOf(F, s.id);
        const t = F.temp();
        env.set(v, new Sym(N.name(t)));
        const body = this.residualBlock(s.body, env, { ...ctx, inResidualLoop: true });
        return [...sub.ir, { type: 'NumFor', id: { type: 'Id', name: t }, start: this.expr(a, F), stop: this.expr(b, F), step: st === undefined ? null : this.expr(st, F), body }];
      }
      case 'Break':
        if (!ctx.inResidualLoop) fail('a handler leaves the dispatch loop under a condition known only at run time');
        return [{ type: 'Break' }];
      case 'Return': {
        const vals = this.evalList(s.values, env, sub, -1);
        return [...sub.ir, { type: 'Return', values: vals.map((x) => this.expr(x, F)) }];
      }
      default: fail(`a handler statement that cannot be emitted as code: ${s.type}`);
    }
  }

  bindLocal(v, val, env, ctx) {
    if (val instanceof Sym && !isAtomic(val.e)) {
      const t = ctx.F.temp();
      ctx.ir.push(N.assign([N.name(t)], [val.e]));
      val = new Sym(N.name(t));
    } else if (val instanceof Sym && val.e.type === 'Name' && /^(r\d+_\d+|L\d+_\w+)$/.test(val.e.name)) {
      // a register read held in an interpreter variable: snapshot it, the register may change before the variable is read
      const t = ctx.F.temp();
      ctx.ir.push(N.assign([N.name(t)], [val.e]));
      val = new Sym(N.name(t));
    }
    env.set(v, val);
  }

  isLoopVar(F, v, ctx) {
    if (!ctx.pcVar) return false;            // only inside a dispatch loop (not the prologue)
    if (!F.loopVars) F.loopVars = this.loopVarsOf(F);
    return F.loopVars.has(v);
  }

  assignTo(tg, val, env, ctx) {
    const F = ctx.F;
    const t = tg.t;
    if (t.type === 'Name') {
      const v = this.varOf(F, t);
      if (v.kind === 'global') fail(`a handler assigns the global '${t.name}'`);
      if (v === ctx.pcVar) { env.set(v, val); return; }
      if (this.isLoopVar(F, v, ctx)) {
        const name = `L${F.id}_${v.name}`;
        F.locals.add(name);
        let e;
        if (val instanceof CoIter) {
          if (!val.start) fail('a generic for runner is stored before it is started');
          this.usesFor = true;
          e = N.call(N.name('LURAPH_FOR'), val.start.map((x) => this.expr(x, F)));
        } else e = this.expr(val, F);
        if (!(e.type === 'Name' && e.name === name)) ctx.ir.push(N.assign([N.name(name)], [e]));
        env.set(v, new Sym(N.name(name)));
        return;
      }
      if (!env.has(v) && !this.isUpvalueOf(F, v)) env.set(v, undefined);
      this.bindLocal(v, val, env, ctx);
      return;
    }
    const obj = tg.obj; const key = tg.key;
    if (obj instanceof RegFile) {
      if (typeof key !== 'number') fail('a register index known only at run time');
      if (obj.fn === F && ctx.written) ctx.written.add(key);
      if (obj.fn === F) {
        // what kinds of value each register receives: a register that only ever holds numbers written as constants is a candidate
        // control register (Luraph's opaque-predicate and state registers); one that also receives program values never is
        let kind = F.regKinds.get(key); if (!kind) { kind = { num: 0, other: 0 }; F.regKinds.set(key, kind); }
        if (typeof val === 'number') kind.num++;
        else {
          kind.other++;

        }
      }
      if (obj.fn === F && F.addrRegs && F.addrRegs.has(key) && typeof val === 'number') { ctx.regConst.set(key, val); return; }
      const name = obj.fn.reg(key);
      ctx.ir.push(N.assign([N.name(name)], [this.expr(val, F)]));
      if (val instanceof FreshTable && !val.name) val.name = name;   // later writes through the handler's reference go to the program's table
      if (obj.fn === F) { if (isPlain(val)) ctx.regConst.set(key, val); else ctx.regConst.delete(key); }
      return;
    }
    if (obj === ENV) {
      if (isIdent(key)) ctx.ir.push(N.assign([N.name(key)], [this.expr(val, F)]));
      else ctx.ir.push(N.assign([N.index(N.call(N.name('getfenv'), []), this.expr(key, F))], [this.expr(val, F)]));
      return;
    }
    if (obj instanceof Sym) {
      const k = this.expr(key, F);
      ctx.ir.push(N.assign([k.type === 'String' && isIdent(k.value) ? { type: 'Index', obj: obj.e, key: k, dot: true } : N.index(obj.e, k)], [this.expr(val, F)]));
      return;
    }
    if (obj instanceof FreshTable) {
      if (key instanceof Sym) {
        if (!obj.name) fail('a handler table written at a key known only at run time');
        ctx.ir.push(N.assign([N.index(N.name(obj.name), key.e)], [this.expr(val, F)]));
        return;
      }
      obj.t.set(key, val);
      if (obj.name) ctx.ir.push(N.assign([N.index(N.name(obj.name), this.expr(key, F))], [this.expr(val, F)]));
      return;
    }
    if (obj instanceof this.V.LuaTable) {
      if (key instanceof Sym) fail('a VM table written at a key known only at run time');
      if (this.isProtoArray(F, obj) && !isPlain(val)) {
        // an instruction decrypted with a key known only at run time (a key register merged away on this path)
        if (this.opts.debugSymKey) this.opts.debugSymKey(F, ctx, key, val);
        const e = new LiftError('an instruction is decrypted with a key known only at run time'); e.sym = val instanceof Sym ? val : null; throw e;
      }
      if (this.isProtoArray(F, obj)) { ctx.mutated = true; if (this.opts.debugWrite) this.opts.debugWrite(F, ctx, obj, key, val); }
      obj.set(key, val);
      return;
    }
    fail(`a handler writes into ${describe(obj)}`);
  }

  /** `pc = D[k]`: register k holds a return address. A new one restarts discovery with k in the node key. */
  noteIndirectJump(s, env, ctx) {
    const F = ctx.F;
    let via = null;
    s.targets.forEach((t, i) => {
      if (t.type !== 'Name' || i >= s.values.length) return;
      const v = F.info.varOf.get(t);
      if (v !== ctx.pcVar) return;
      const val = s.values[i];
      if (val.type !== 'Index' || val.obj.type !== 'Name') return;
      const rf = env.get(F.info.varOf.get(val.obj));
      if (!(rf instanceof RegFile) || rf.fn !== F) return;
      const k = this.eval(val.key, env, ctx);
      if (typeof k !== 'number') return;
      if (!F.addrRegs.has(k)) {
        // a register is taken as a return-address register only when its value at the jump was known on every incoming path but differs
        // between them (it was dropped where paths merge: a shared block entered from several call sites). A jump through a value
        // computed from program data (an encrypted jump keyed at run time) is not, and stays unknown.
        if (ctx.discover && !ctx.regConst.has(k) && ctx.regLost && ctx.regLost.has(k) && F.pendingAddr) F.pendingAddr.add(k);
        return;
      }
      via = k;
    });
    return via;
  }

  isUpvalueOf(F, v) { return F.closure.proto.upvals.some((u) => u.var === v); }

  isProtoArray(F, t) {
    if (!F.protoArrays) {
      F.protoArrays = new Set();
      F.closure.proto.upvals.forEach((u, i) => {
        const b = F.closure.upvals[i]; const v = b && b.v !== undefined ? b.v : b;
        if (v instanceof this.V.LuaTable && v.arr.length > 0 && v.arr.every((x) => typeof x === 'number')) F.protoArrays.add(v);
      });
    }
    return F.protoArrays.has(t);
  }

  // ---- expressions ----

  evalList(nodes, env, ctx, want) {
    const out = [];
    nodes.forEach((n, i) => {
      const last = i === nodes.length - 1;
      if (last && (n.type === 'Call' || n.type === 'MethodCall' || n.type === 'Vararg')) {
        const r = n.type === 'Vararg' ? this.evalVararg(env, ctx) : this.evalCall(n, env, ctx, false, true);
        if (Array.isArray(r)) out.push(...r);
        else if (r instanceof Sym && r.multi) {
          if (want === -1) out.push(r);
          else {
            const need = want - out.length;
            if (need <= 0) return;
            if (need === 1) out.push(new Sym(r.e.type === 'Vararg' ? r.e : r.e));
            else {
              const names = []; for (let j = 0; j < need; j++) names.push(ctx.F.temp());
              ctx.ir.push(N.assign(names.map(N.name), [r.e]));
              names.forEach((nm) => out.push(new Sym(N.name(nm))));
            }
          }
        } else out.push(r);
      } else out.push(this.eval(n, env, ctx));
    });
    if (want > 0) while (out.length < want) out.push(undefined);
    return out;
  }

  evalVararg(env, ctx) {
    const va = ctx.varargs;
    if (va) return va;
    return VARARGS;
  }

  eval(n, env, ctx) {
    const F = ctx.F;
    switch (n.type) {
      case 'Number': return n.value;
      case 'String': return n.value;
      case 'True': return true;
      case 'False': return false;
      case 'Nil': return undefined;
      case 'Paren': { const v = this.eval(n.expr, env, ctx); return v instanceof Sym && v.multi ? new Sym(v.e) : v; }
      case 'Vararg': { const v = this.evalVararg(env, ctx); return v instanceof Sym ? new Sym({ type: 'Paren', expr: v.e }) : v; }
      case 'Name': {
        const v = this.varOf(F, n);
        if (v.kind === 'global') {
          const g = this.m.globals.get(v.name);
          if (g === undefined) fail(`a handler reads the global '${v.name}'`);
          return g;
        }
        if (!env.has(v)) fail(`a handler reads '${n.name}' before it is set`);
        return env.get(v);
      }
      case 'Index': {
        const obj = this.eval(n.obj, env, ctx);
        const key = this.eval(n.key, env, ctx);
        return this.indexValue(obj, key, ctx);
      }
      case 'Call': case 'MethodCall': { const r = this.evalCall(n, env, ctx, false, false); return Array.isArray(r) ? r[0] : (r instanceof Sym && r.multi ? new Sym(r.e) : r); }
      case 'Binary': {
        if (n.op === 'and' || n.op === 'or') {
          const a = this.eval(n.left, env, ctx);
          if (!(a instanceof Sym)) {
            if (n.op === 'and') return truthy(a) ? this.eval(n.right, env, ctx) : a;
            return truthy(a) ? a : this.eval(n.right, env, ctx);
          }
          const b = this.eval(n.right, env, ctx);
          return new Sym(N.bin(n.op, a.e, this.expr(b, F)));
        }
        return this.binop(n.op, this.eval(n.left, env, ctx), this.eval(n.right, env, ctx), ctx);
      }
      case 'Unary': {
        const a = this.eval(n.arg, env, ctx);
        if (a instanceof Sym) return new Sym(N.un(n.op, a.e));
        if (n.op === 'not') return !truthy(a);
        if (n.op === '-') { if (typeof a === 'number') return -a; fail('negating a VM value'); }
        if (n.op === '#') {
          if (typeof a === 'string') return a.length;
          if (a instanceof this.V.LuaTable) return a.length ? a.length() : a.arr.length;
          fail('length of a VM value');
        }
        if (n.op === '~') { if (typeof a === 'number') return (~a) >>> 0; }
        fail(`unary ${n.op} on a VM value`);
      }
      case 'IfExpr': {
        const c = this.eval(n.cond, env, ctx);
        if (c instanceof Sym) {
          const a = this.eval(n.then, env, ctx); const b = this.eval(n.orelse, env, ctx);
          if (typeof a === 'number' && typeof b === 'number' && F && ctx.pcVar) return new Choice(c.e, a, b);
          return new Sym({ type: 'IfExpr', cond: c.e, then: this.expr(a, F), orelse: this.expr(b, F) });
        }
        return truthy(c) ? this.eval(n.then, env, ctx) : this.eval(n.orelse, env, ctx);
      }
      case 'Table': {
        // a table built by a handler: either a VM-internal record (an upvalue box, a capture list, loop state) or a program table (a
        // packed register range, `{...}`). It stays a FreshTable until it reaches program code, where it is written out as a literal.
        const t = new this.V.LuaTable();
        let pos = 1;
        for (let i = 0; i < n.fields.length; i++) {
          const f = n.fields[i];
          if (f.kind === 'item') {
            const last = i === n.fields.length - 1;
            if (last && (f.value.type === 'Call' || f.value.type === 'Vararg' || f.value.type === 'MethodCall')) {
              const r = f.value.type === 'Vararg' ? this.evalVararg(env, ctx) : this.evalCall(f.value, env, ctx, false, true);
              if (r instanceof Sym) {
                // an open-ended tail: only expressible as a literal
                const items = []; for (let j = 1; j < pos; j++) items.push({ kind: 'item', value: this.expr(t.get(j), F) });
                items.push({ kind: 'item', value: r.e });
                return new Sym({ type: 'Table', fields: items });
              }
              for (const x of (Array.isArray(r) ? r : [r])) t.set(pos++, x);
              continue;
            }
            t.set(pos++, this.snapshotMutable(this.eval(f.value, env, ctx), ctx));
          } else {
            const k = f.kind === 'named' ? f.key : this.eval(f.key, env, ctx);
            if (k instanceof Sym) fail('a handler builds a table with a key known only at run time');
            t.set(k, this.eval(f.value, env, ctx));
          }
        }
        return new FreshTable(t);
      }
      case 'Func': fail('a handler creates a function directly');
      default: fail(`unsupported expression in a handler: ${n.type}`);
    }
  }

  indexValue(obj, key, ctx) {
    const F = ctx.F;
    const V = this.V;
    if (obj instanceof FreshTable) {
      if (obj.name && !(key instanceof Sym) && obj.t.get(key) === undefined) return new Sym(N.index(N.name(obj.name), this.expr(key, F)));
      if (key instanceof Sym) { if (obj.name) return new Sym(N.index(N.name(obj.name), key.e)); fail('a handler table read at a key known only at run time'); }
      return obj.t.get(key);
    }
    if (obj instanceof RegFile) {
      if (typeof key !== 'number') fail('a register index known only at run time');
      if (obj.fn === F && ctx.regConst.has(key)) return ctx.regConst.get(key);
      return new Sym(N.name(obj.fn.reg(key)));
    }
    if (obj === ENV) {
      if (key instanceof Sym) return new Sym(N.index(N.call(N.name('getfenv'), []), key.e));
      return new Sym(isIdent(key) ? N.name(key) : N.index(N.call(N.name('getfenv'), []), this.expr(key, F)));
    }
    if (obj instanceof Sym) {
      const k = this.expr(key, F);
      return new Sym(k.type === 'String' && isIdent(k.value) ? { type: 'Index', obj: obj.e, key: k, dot: true } : N.index(obj.e, k));
    }
    if (obj instanceof V.LuaTable) {
      if (key instanceof Sym) fail('a VM table read at a key known only at run time');
      if (obj.get(key) === undefined && obj.meta) this.stats.constants++;
      const r = this.sb.index(this.m, obj, key);
      if (r instanceof V.LuaTable && this.isEnvTable(r)) return ENV;
      return r;
    }
    if (typeof obj === 'string') {
      // string methods through the string metatable (s:sub ...)
      const strlib = this.m.globals.get('string');
      return strlib.get(key);
    }
    fail(`a handler indexes ${describe(obj)}`);
  }

  binop(op, a, b, ctx) {
    const F = ctx.F;
    if (a instanceof Sym || b instanceof Sym) {
      if (a instanceof RegFile || b instanceof RegFile) fail('arithmetic on the register file');
      return new Sym(N.bin(op, this.expr(a, F), this.expr(b, F)));
    }
    if (a instanceof Choice && typeof b === 'number' && (op === '+' || op === '-')) return new Choice(a.cond, op === '+' ? a.a + b : a.a - b, op === '+' ? a.b + b : a.b - b);
    const I = this.sb.interp;
    switch (op) {
      case '==': return a === b || (I && I.equals(this.m, a, b));
      case '~=': return !(a === b || (I && I.equals(this.m, a, b)));
      case '<': return I.lessThan(this.m, a, b);
      case '<=': return I.lessEqual(this.m, a, b);
      case '>': return I.lessThan(this.m, b, a);
      case '>=': return I.lessEqual(this.m, b, a);
      case '..': return I.concat(this.m, a, b);
      default: return I.arith(this.m, op, a, b);
    }
  }

  /**
   * A call in a handler. Concrete pure natives run; the register-moving natives (unpack/table.move over the register file) become
   * register lists and assignments; the interpreter maker (CLOSURE) becomes a nested function; anything with a program value becomes a
   * program call.
   * @returns {any|any[]|Sym} a value, a list (multi-value concrete), or a Sym (multi when the call is in a list tail)
   */
  evalCall(n, env, ctx, isStmt, multi = false) {
    const F = ctx.F;
    const V = this.V;
    let fn; let args;
    if (n.type === 'MethodCall') {
      const obj = this.eval(n.obj, env, ctx);
      const rest = this.evalList(n.args, env, ctx, -1);
      if (obj instanceof Sym) return new Sym({ type: 'MethodCall', obj: obj.e, name: n.name, args: rest.map((x) => this.expr(x, F)) }, multi);
      fn = this.indexValue(obj, n.name, ctx);
      args = [obj, ...rest];
    } else {
      fn = this.eval(n.fn, env, ctx);
      args = this.evalList(n.args, env, ctx, -1);
    }
    const anySym = args.some((a) => a instanceof Sym || a instanceof RegFile || a === ENV);
    if (fn instanceof V.NativeFunction) {
      const name = this.nativeName(fn);
      const special = this.specialNative(name, args, ctx, multi);
      if (special !== NOT_SPECIAL) return special;
      if (!anySym && PURE_NATIVES.has(name)) {
        const r = this.sb.callValue(this.m, fn, args.map((a) => (a instanceof FreshTable ? a.t : a)), '');
        return multi ? r : r[0];
      }
      if (name === 'coroutine.wrap' && args[0] instanceof V.LuaFunction && this.isForRunner(args[0])) return new CoIter(args[0]);
      if (name === 'coroutine.wrap' || name === 'coroutine.create') fail('a handler starts a coroutine other than the generic-for runner');
      return new Sym(N.call(dottedName(name), args.map((a) => this.expr(a, F))), multi);
    }
    if (fn instanceof CoIter) {
      // the first call hands the runner its iterator triple (after the VM object); it yields nothing yet
      if (fn.start) fail('a generic for runner is resumed before it is stored');
      fn.start = args.slice(1, 4).map((x) => this.snapshotMutable(x, ctx));
      while (fn.start.length < 3) fn.start.push(undefined);
      return multi ? [] : undefined;
    }
    if (fn instanceof V.LuaFunction) {
      // the CLOSURE handler calls a child's interpreter maker
      if (this.isMaker(fn)) return this.makeClosure(fn, args, ctx);
      if (!anySym) {
        // a VM helper on known values only (decoding): run it, with the interpreter guarded
        const r = this.sb.callValue(this.m, fn, args.map((a) => (a instanceof FreshTable ? a.t : a)), '');
        return multi ? r : r[0];
      }
      fail('a handler calls a VM function with program values');
    }
    if (fn instanceof Sym) {
      const call = N.call(fn.e, args.map((a) => this.expr(a, F)));
      return new Sym(call, multi);
    }
    fail(`a handler calls ${describe(fn)}`);
  }

  /** `function(o, f, s, c) local y = o[..]; y(); for k, v in f, s, c do y(true, k, v) end end`: the VM's generic-for runner. */
  isForRunner(fn) {
    const node = fn.proto && fn.proto.node;
    if (!node || !node.body) return false;
    const params = (node.params || []).map((p) => (typeof p === 'string' ? p : p.name));
    if (params.length !== 4) return false;
    const gf = node.body.find((x) => x.type === 'GenFor');
    if (!gf || gf.exprs.length !== 3) return false;
    return gf.exprs.every((e, i) => e.type === 'Name' && e.name === params[i + 1]);
  }

  /** A program variable that later handlers overwrite (a loop variable): held in a handler table, it is copied first. */
  snapshotMutable(v, ctx) {
    if (v instanceof Sym && v.e.type === 'Name' && /^L\d+_\w+$/.test(v.e.name)) {
      const t = ctx.F.temp();
      ctx.ir.push(N.assign([N.name(t)], [v.e]));
      return new Sym(N.name(t));
    }
    return v;
  }

  specialNative(name, args, ctx, multi) {
    const F = ctx.F;
    if ((name === 'unpack' || name === 'table.unpack') && args[0] instanceof RegFile) {
      const [rf, a, b] = args;
      if (typeof a !== 'number' || typeof b !== 'number') fail('a register range known only at run time');
      const out = [];
      for (let i = a; i <= b; i++) out.push(this.indexValue(rf, i, ctx));
      return multi ? out : out[0];
    }
    if (name === 'table.move' && (args[0] instanceof RegFile || args[4] instanceof RegFile)) {
      const [src, a, b, t, dst] = args;
      if (typeof a !== 'number' || typeof b !== 'number' || typeof t !== 'number') fail('a register move known only at run time');
      const target = dst === undefined ? src : dst;
      if (src instanceof RegFile && target instanceof RegFile) {
        const vals = []; for (let i = a; i <= b; i++) vals.push(this.indexValue(src, i, ctx));
        vals.forEach((v, i) => this.assignTo({ t: { type: 'Index' }, obj: target, key: t + i }, v, null, ctx));
        return target;
      }
      if (target instanceof RegFile) {
        // from a packed table (a program value) into registers
        if (b < a) return target;
        const names = []; for (let i = 0; i <= b - a; i++) { names.push(N.name(target.fn.reg(t + i))); if (target.fn === F) { ctx.regConst.delete(t + i); if (ctx.written) ctx.written.add(t + i); } }
        ctx.ir.push(N.assign(names, [N.call(dottedName('table.unpack'), [this.expr(src, F), N.num(a), N.num(b)])]));
        return target;
      }
      if (src instanceof RegFile && target instanceof FreshTable) {
        for (let i = a; i <= b; i++) this.assignTo({ t: { type: 'Index' }, obj: target, key: t + i - a }, this.indexValue(src, i, ctx), null, ctx);
        return target;
      }
      if (src instanceof RegFile) {
        // registers into a table the program holds
        for (let i = a; i <= b; i++) ctx.ir.push(N.assign([N.index(this.expr(target, F), N.num(t + i - a))], [this.expr(this.indexValue(src, i, ctx), F)]));
        return target;
      }
    }
    return NOT_SPECIAL;
  }

  isMaker(fn) {
    // the level-2 function of an interpreter maker: `function(keyA, keyB, upvalues, x) ... return function(...) <interpreter> end end`
    const node = fn.proto.node;
    const last = node.body[node.body.length - 1];
    return !!(last && last.type === 'Return' && last.values.length === 1 && last.values[0].type === 'Func' && this.cap.isInterpreter(last.values[0]));
  }

  /**
   * The functions this one creates: each closure site found in discovery is lifted now, with the interpreter closure the file's own maker
   * builds for it (closure creation only; none of its instructions runs). A child that cannot be lifted is written as a function that
   * raises LURAPH_UNRECOVERED with the reason, and reported; its body is never invented.
   */
  fillClosures(F, body) {
    const sites = [];
    const seen = new Set();
    const walk = (n) => {
      if (!n || typeof n !== 'object' || seen.has(n)) return;
      seen.add(n);
      if (Array.isArray(n)) { for (const x of n) walk(x); return; }
      if (n.type === 'Func' && n.luraphPending) sites.push(n);
      for (const k in n) if (k !== 'type' && n[k] && typeof n[k] === 'object') walk(n[k]);
    };
    walk(body);
    const done = new Map();
    for (const site of sites) {
      const id = site.luraphPending; delete site.luraphPending;
      if (!done.has(id)) done.set(id, this.liftChild(F, this.pendingClosures.get(id)));
      site.body = structuredClone(done.get(id));
    }
    this.stats.closures = (this.stats.closures || 0) + done.size;
  }

  liftChild(F, p) {
    const unrecovered = (why) => {
      F.incomplete.push(`a function it creates was not lifted: ${why}`);
      this.stats.closuresUnrecovered = (this.stats.closuresUnrecovered || 0) + 1;
      return [{ type: 'CallStmt', call: N.call(N.name('error'), [N.str(`LURAPH_UNRECOVERED: function not lifted: ${why}`)]) }];
    };
    if (!p) return unrecovered('its closure site was not recorded');
    if (F.depth >= 24) return unrecovered('functions nested more than 24 deep');
    let child;
    try {
      const r = this.sb.callValue(this.m, p.maker, p.real.map((a) => (a instanceof Sym ? undefined : a)), '');
      child = r[0];
    } catch (e) {
      if (e instanceof this.V.LuaError || e instanceof this.V.SandboxLimit) return unrecovered(`its maker raised (${e instanceof this.V.LuaError ? String(e.value).slice(0, 120) : e.kind})`);
      throw e;
    }
    if (!(child instanceof this.V.LuaFunction)) return unrecovered('its maker did not return a function');
    const CF = this.newFunc(child, F.depth + 1);
    CF.parent = F;
    try { return this.liftFunc(CF); } catch (e) {
      if (e instanceof LiftError) return unrecovered(e.message.replace(/^function \d+, /, ''));
      if (e instanceof this.V.SandboxLimit || e instanceof this.V.LuaError) return unrecovered(`the file's decoder stopped (${e.kind || 'error'})`);
      throw e;
    }
  }

  makeClosure(maker, args, ctx) {
    const F = ctx.F;
    // during discovery a closure is only a value; its function is lifted once, when the parent is emitted (every decryption step of the
    // parent has been carried out by then)
    if (ctx.discover) {
      // recorded with the maker and its arguments; the child is lifted after the parent's graph is final (fillClosures)
      const id = ++this.closureSerial;
      this.pendingClosures.set(id, { maker, real: args.map((a) => (a instanceof FreshTable ? a.t : a)) });
      return new Sym({ type: 'Func', params: [], vararg: true, body: [], isMethod: false, luraphPending: id });
    }
    // the upvalue list argument: the table holding capture boxes
    const real = args.map((a) => (a instanceof FreshTable ? a.t : a));
    // build the child's interpreter closure with the file's own maker (closure creation only; no instruction runs)
    const r = this.sb.callValue(this.m, maker, real.map((a) => (a instanceof Sym ? undefined : a)), '');
    const child = r[0];
    if (!(child instanceof this.V.LuaFunction)) fail('an interpreter maker did not return a function');
    const CF = this.newFunc(child, F.depth + 1);
    CF.parent = F;
    const body = this.liftFunc(CF);
    return new Sym({ type: 'Func', params: [], vararg: true, body, isMethod: false });
  }
}

const NOT_SPECIAL = Symbol('not special');
/** A table built by a handler. `name` is set once it is stored in a register (it is then the program's table). */
class FreshTable { constructor(t) { this.t = t; this.name = null; } }

function isEmptyTable(t) { return t.arr.length === 0 && (!t.hash || t.hash.size === 0) && !t.meta; }
function truthy(v) { return !(v === undefined || v === null || v === false); }
function isPlain(v) { return typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean' || v === undefined; }
function isAtomic(e) { return e.type === 'Name' || e.type === 'Number' || e.type === 'String' || e.type === 'Nil' || e.type === 'True' || e.type === 'False' || e.type === 'Vararg'; }
function same(a, b) { return a === b || (a instanceof Sym && b instanceof Sym && JSON.stringify(a.e) === JSON.stringify(b.e)); }
/** A constant as part of a node key (strings and numbers kept apart). */
function keyText(v) { return typeof v === 'string' ? JSON.stringify(v) : String(v); }

function intersectConst(a, b) { const r = new Map(); if (a && b) for (const [k, v] of a) if (b.has(k) && b.get(k) === v) r.set(k, v); return r; }
function describe(v) {
  if (v === undefined) return 'nil';
  if (v instanceof Sym) return 'a program value';
  if (v instanceof RegFile) return 'the register file';
  if (v instanceof Choice) return 'a two-way choice';
  if (v === ENV) return 'the environment';
  return typeof v === 'object' ? (v.constructor && v.constructor.name) || 'object' : `${typeof v} ${String(v).slice(0, 20)}`;
}
function negateExpr(c) {
  if (c.type === 'Unary' && c.op === 'not') return c.arg;
  const inv = { '==': '~=', '~=': '==' };
  if (c.type === 'Binary' && inv[c.op]) return { ...c, op: inv[c.op] };
  return { type: 'Unary', op: 'not', arg: c.type === 'Binary' ? { type: 'Paren', expr: c } : c };
}
function naturalCmp(a, b) { return a.localeCompare(b, 'en', { numeric: true }); }

/** An unstructurable graph is kept as an explicit state machine (correct, but flat), and the function is marked incomplete. */
function flatFallback(blocks, entry) {
  // a state machine over the basic blocks, numbered in order (block ids are internal keys, not Lua values)
  const pc = N.name('pc');
  const num = new Map(); for (const id of blocks.keys()) num.set(id, num.size + 1);
  const at = (id) => N.num(num.has(id) ? num.get(id) : 0);
  const clauses = [];
  for (const [id, b] of blocks) {
    const body = [...b.stmts];
    const t = b.term;
    if (t.kind === 'goto') body.push(N.assign([pc], [at(t.to)]));
    else if (t.kind === 'branch') body.push({ type: 'If', clauses: [{ cond: t.cond, body: [N.assign([pc], [at(t.t)])] }], orelse: [N.assign([pc], [at(t.f)])] });
    else body.push({ type: 'Return', values: t.values || [] });
    clauses.push({ cond: N.bin('==', pc, at(id)), body });
  }
  return [N.local(['pc'], [at(entry)]), { type: 'While', cond: { type: 'True' }, body: [{ type: 'If', clauses, orelse: null }] }];
}

/**
 * A call evaluated as a statement. When the call was already written out (its result held in a temporary), nothing is left to emit; an
 * expression that is not a call cannot stand as a Lua statement, so it is evaluated into a throwaway local.
 */
function exprStmt(e) {
  if (!e) return null;
  if (e.type === 'Call' || e.type === 'MethodCall') return N.callStmt(e);
  if (['Name', 'Number', 'String', 'Nil', 'True', 'False', 'Vararg', 'Function'].includes(e.type)) return null;
  return N.local(['_'], [e]);
}

/** Successor ids of a block from its terminator. */
function blockSuccs(b) {
  const t = b.term;
  if (t.kind === 'goto') return [t.to];
  if (t.kind === 'branch') return [t.t, t.f];
  return [];
}

/** Give every predecessor but the first its own copy of block `id` (same statements, same successors). Returns the copies made. */
function splitBlock(blocks, id) {
  const preds = [];
  for (const [p, b] of blocks) for (const x of blockSuccs(b)) if (x === id) preds.push(p);
  let made = 0;
  for (const p of preds.slice(1)) {
    const copy = `${id}#c${++splitSerial}`;
    blocks.set(copy, structuredClone(blocks.get(id)));
    const t = blocks.get(p).term;
    if (t.kind === 'goto' && t.to === id) t.to = copy;
    else if (t.kind === 'branch') { if (t.t === id) t.t = copy; else if (t.f === id) t.f = copy; }
    made++;
  }
  return made;
}
let splitSerial = 0;

/** Strongly connected components of the subgraph on `nodes` (Tarjan, iterative). */
function sccsOf(nodes, succOf) {
  let idx = 0; const index = new Map(); const low = new Map(); const on = new Set(); const st = []; const out = [];
  for (const root of nodes) {
    if (index.has(root)) continue;
    const work = [[root, 0]]; index.set(root, idx); low.set(root, idx); idx++; st.push(root); on.add(root);
    while (work.length) {
      const top = work[work.length - 1]; const v = top[0];
      const ss = succOf(v).filter((x) => nodes.has(x));
      if (top[1] < ss.length) {
        const w = ss[top[1]++];
        if (!index.has(w)) { index.set(w, idx); low.set(w, idx); idx++; st.push(w); on.add(w); work.push([w, 0]); } else if (on.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
      } else {
        work.pop();
        if (work.length) { const u = work[work.length - 1][0]; low.set(u, Math.min(low.get(u), low.get(v))); }
        if (low.get(v) === index.get(v)) { const c = new Set(); let w; do { w = st.pop(); on.delete(w); c.add(w); } while (w !== v); out.push(c); }
      }
    }
  }
  return out;
}

/**
 * Rewrite every cycle that is entered at more than one block as one block holding a local dispatch loop over its blocks (a state
 * variable selects the block; leaving the cycle sets a negative state and breaks; the exits follow as a chain of tests). Cycles with
 * one entry are searched for such cycles inside them (with their header taken out). Returns the (possibly new) entry block.
 */
export function collapseMultiEntry(blocks, entry, newVar, { cycle = null } = {}) {
  const reach = new Set([entry]); const stack = [entry];
  while (stack.length) { const n = stack.pop(); for (const x of blockSuccs(blocks.get(n))) if (blocks.has(x) && !reach.has(x)) { reach.add(x); stack.push(x); } }
  const preds = new Map([...reach].map((n) => [n, []]));
  for (const n of reach) for (const x of blockSuccs(blocks.get(n))) if (reach.has(x)) preds.get(x).push(n);
  const succOf = (n) => blockSuccs(blocks.get(n));
  const found = [];
  const search = (nodes) => {
    for (const c of sccsOf(nodes, succOf)) {
      if (c.size === 1) { const [v] = c; if (!succOf(v).includes(v)) continue; }
      const entries = [...c].filter((n) => n === entry || preds.get(n).some((p) => !c.has(p)));
      if (entries.length > 1) found.push(c);
      else if (c.size > 1) { const inner = new Set(c); inner.delete(entries[0]); search(inner); }
    }
  };
  if (cycle) {
    // the loop the structurer named; failing that, the largest cycle of all
    const named = new Set([...cycle].filter((n) => reach.has(n)));
    let best = named.size ? named : null;
    if (!best) for (const c of sccsOf(reach, succOf)) {
      if (c.size === 1) { const [v] = c; if (!succOf(v).includes(v)) continue; }
      if (!best || c.size > best.size) best = c;
    }
    if (best) found.push(best);
  } else search(reach);
  let blocksIn = 0; let newEntry = entry;
  for (const c of found) {
    const v = newVar(); const id = `dispatch#${v}`;
    const members = [...c]; const num = new Map(members.map((n, i) => [n, i + 1]));
    const exits = []; const exitNum = new Map();
    const goTo = (x) => {
      if (num.has(x)) return [N.assign([N.name(v)], [N.num(num.get(x))])];
      if (!exitNum.has(x)) { exits.push(x); exitNum.set(x, exits.length); }
      return [N.assign([N.name(v)], [N.num(-exitNum.get(x))]), { type: 'Break' }];
    };
    const clauses = members.map((n) => {
      const b = blocks.get(n); const t = b.term; const body = [...b.stmts];
      if (t.kind === 'goto') body.push(...goTo(t.to));
      else if (t.kind === 'branch') body.push({ type: 'If', clauses: [{ cond: t.cond, body: goTo(t.t) }], orelse: goTo(t.f) });
      else body.push({ type: 'Return', values: t.values || [] });
      return { cond: N.bin('==', N.name(v), N.num(num.get(n))), body };
    });
    const loop = { type: 'While', cond: { type: 'True' }, body: [{ type: 'If', clauses, orelse: null }] };
    // the exits: a chain of tests on the state variable
    let term;
    if (!exits.length) term = { kind: 'return', values: [] };
    else {
      term = exits.length === 1 ? { kind: 'goto', to: exits[0] } : null;
      if (!term) {
        let nextId = exits[exits.length - 1];
        for (let i = exits.length - 2; i >= 1; i--) {
          const cid = `${id}#x${i + 1}`;
          blocks.set(cid, { stmts: [], term: { kind: 'branch', cond: N.bin('==', N.name(v), N.num(-(i + 1))), t: exits[i], f: nextId } });
          nextId = cid;
        }
        term = { kind: 'branch', cond: N.bin('==', N.name(v), N.num(-1)), t: exits[0], f: nextId };
      }
    }
    blocks.set(id, { stmts: [loop], term });
    // entries: each edge from outside the cycle first sets the state
    const setter = new Map();
    const setterFor = (x) => {
      if (!setter.has(x)) { const sid = `${id}#e${num.get(x)}`; setter.set(x, sid); blocks.set(sid, { stmts: [N.assign([N.name(v)], [N.num(num.get(x))])], term: { kind: 'goto', to: id } }); }
      return setter.get(x);
    };
    // predecessors as the graph stands now (an earlier cycle's exit chain may be one)
    const now = new Map();
    for (const [p, b] of blocks) for (const x of blockSuccs(b)) if (c.has(x)) { if (!now.has(x)) now.set(x, []); now.get(x).push(p); }
    for (const n of members) for (const p of now.get(n) || []) {
      if (c.has(p)) continue;
      const t = blocks.get(p).term;
      if (t.kind === 'goto' && t.to === n) t.to = setterFor(n);
      if (t.kind === 'branch') { if (t.t === n) t.t = setterFor(n); if (t.f === n) t.f = setterFor(n); }
    }
    if (c.has(newEntry)) newEntry = setterFor(newEntry);
    for (const n of members) blocks.delete(n);
    blocksIn += members.length;
  }
  return { entry: newEntry, collapsed: found.length, blocks: blocksIn };
}

/**
 * Capture and lift. `sb` = { createMachine, compileSource, callValue, index, interp, value }.
 * @returns {{ ok:boolean, chunk:object|null, functions:number, incomplete:string[], blockers:string[], stats:object, capture:object }}
 */
export function liftLuraphV15(source, sb, opts = {}) {
  const cap = captureLuraphV15(source, sb, opts);
  if (!cap.ok) return { ok: false, chunk: null, functions: 0, incomplete: [], blockers: [`capture: ${cap.error}`], stats: { capture: cap.stats }, capture: cap };
  const L = new LuraphV15Lifter(cap, sb, opts);
  let chunk = null;
  const blockers = [];
  try {
    chunk = L.liftProgram();
  } catch (e) {
    if (e instanceof LiftError) blockers.push(`lift: ${e.message}`);
    else if (e instanceof sb.value.SandboxLimit) blockers.push(`lift: the sandbox stopped (${e.kind}) while decoding constants`);
    else if (e instanceof sb.value.LuaError) blockers.push(`lift: the file's decoder raised: ${typeof e.value === 'string' ? e.value : 'error'}`);
    else throw e;
  }
  const incomplete = L.funcs.flatMap((F) => F.incomplete.map((x) => `function ${F.id}: ${x}`));
  return { ok: !!chunk && !blockers.length, chunk, functions: L.funcs.length, incomplete, blockers, stats: { capture: cap.stats, ...L.stats }, capture: cap };
}
