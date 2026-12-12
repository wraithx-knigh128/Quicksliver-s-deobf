// Register-VM dispatch layouts: find the interpreter loop of a register VM by its structure and normalise what its handlers read, whatever
// the generator called things and however it lays out its instructions.
//
// A dispatcher is a loop whose body is, in order:
//
//   prologue   statements that only bind names: the opcode fetch, then any per-instruction decode of it and of the operands. Recognised:
//                column fetch   `local OP = OPS[PC]`                       (one table per instruction field, indexed by the counter)
//                record fetch   `local I = CODE[PC]; local OP = I[k]`      (one record per instruction)
//                decode         `OP = OP - 3`, `OP = f(OP, KEY)`, ...      (any later assignment the opcode depends on)
//                prefetch       `local A, B = COL[PC], I[2]`               (operands read into locals before the handler)
//                advance        `PC = PC + 1`                               (the counter moves before the handler)
//   dispatch   either a decision tree on OP (`if OP <= n` / `OP == n` tests; the leaves are the handlers), or a call through a table of
//              handler functions `H[OP](args)`, possibly as `local DONE, V = H[OP](...)` followed by `if DONE then return V end`
//   epilogue   `PC = PC + 1` (the counter moves after the handler), and the exit test of a handler-table dispatch; nothing else.
//
// The counter must move by exactly one per instruction, before or after the handler. Everything else is refused with the reason.
//
// The handlers are normalised so that every read of the current instruction's data (`OPS2[PC]`, `I[3]`, a prefetched local, a handler
// parameter bound to one of those) becomes a reference to a virtual operand column, `__qs_vcN[PC]`. The value each virtual column has for
// each instruction is not computed here: src/recover/ironbrew1-extract.js replays the file's own prologue in the sandbox, per instruction,
// and records exactly what a handler would read. A handler that reads instruction data after moving the counter, writes to it, or returns
// in a way the loop does not define is kept as a problem leaf (its instructions stay unresolved, with the reason) rather than guessed.
//
// A candidate is accepted as a register VM only on evidence from its handlers: at least two of them, at least one that writes a table slot
// selected by an operand (a register file), and at least one that moves the counter (a jump) or leaves the VM (a return). A loop that
// decodes data by a type tag (fetch, tree, advance, but no register writes and no jumps) has the same shape and is rejected by this.

import { walk, clone } from '../core/walk.js';
import { print } from '../core/printer.js';

export class Ib1ExtractError extends Error {}
export const fail = (m) => { throw new Ib1ExtractError(m); };
export const unparen = (e) => { while (e && e.type === 'Paren') e = e.expr; return e; };
export const isName = (e, n) => { const x = unparen(e); return !!x && x.type === 'Name' && (n === undefined || x.name === n); };
export const VC = '__qs_vc';

/** Print an expression or a statement list as Lua text. */
export function textOf(node) {
  if (Array.isArray(node)) return print({ type: 'Chunk', body: node }, { comments: false }).trim();
  if (node && /^(Local|Assign|CallStmt|If|While|Repeat|Do|Return|NumFor|GenFor|LocalFunction|Function|CompoundAssign|Break)$/.test(node.type)) return print({ type: 'Chunk', body: [node] }, { comments: false }).trim();
  return print({ type: 'Chunk', body: [{ type: 'Return', values: [node] }] }, { comments: false }).trim().replace(/^return\s+/, '');
}
const short = (node, n = 90) => { const t = textOf(node).replace(/\s+/g, ' '); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// ---- the decision tree -------------------------------------------------------------------------------------------------------------------

const INF = Number.POSITIVE_INFINITY;
const meet = (a, b) => { const out = []; for (const [l1, h1] of a) for (const [l2, h2] of b) { const l = Math.max(l1, l2); const h = Math.min(h1, h2); if (l <= h) out.push([l, h]); } return out; };
const complement = (a) => { const s = [...a].sort((x, y) => x[0] - y[0]); const out = []; let lo = -INF; for (const [l, h] of s) { if (l > lo) out.push([lo, l - 1]); lo = Math.max(lo, h + 1); } if (lo <= INF) out.push([lo, INF]); return out.filter(([l, h]) => l <= h); };

/** The opcode values a comparison of OP with a number lets through, as integer intervals; null when it is not such a comparison. */
export function rangeOfCond(cond, op) {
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

/** Read a decision tree into leaves: each with the opcode intervals that reach it and its statements. */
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

// ---- loops in context --------------------------------------------------------------------------------------------------------------------

/** The name a function value is bound to by the statement that holds it, if any. */
function bindingOf(stmt, func) {
  if (!stmt) return null;
  if (stmt.type === 'LocalFunction' && stmt.func === func) return stmt.id.name;
  if (stmt.type === 'Function' && stmt.func === func && isName(stmt.target)) return unparen(stmt.target).name;
  if (stmt.type === 'Local') { const k = stmt.values.indexOf(func); if (k >= 0 && stmt.ids[k]) return stmt.ids[k].name; }
  if (stmt.type === 'Assign') { const k = stmt.values.indexOf(func); if (k >= 0 && isName(stmt.targets[k])) return unparen(stmt.targets[k]).name; }
  return null;
}

/**
 * Every While/Repeat loop, in source order, with: the block and index that hold it, the enclosing functions (innermost first, each with the
 * name it is bound to), and the enclosing blocks with the index of the statement on the way to the loop (outermost first).
 */
export function loopsInContext(chunk) {
  const out = [];
  const funcs = [];
  const frames = [];
  const visitNode = (node, stmt) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const n of node) visitNode(n, stmt); return; }
    if (node.type === 'Func') {
      funcs.push({ func: node, name: bindingOf(stmt, node), params: node.params.map((p) => p.name) });
      visitBlock(node.body);
      funcs.pop();
      return;
    }
    for (const k of Object.keys(node)) {
      if (k === 'comments' || k === 'trailing') continue;
      const v = node[k];
      if (v && typeof v === 'object') visitNode(v, stmt);
    }
  };
  const visitStmt = (s) => {
    switch (s.type) {
      case 'Do': case 'While': case 'Repeat': case 'NumFor': case 'GenFor':
        if (s.type === 'While') visitNode(s.cond, s);
        if (s.type === 'NumFor') { visitNode(s.start, s); visitNode(s.stop, s); visitNode(s.step, s); }
        if (s.type === 'GenFor') visitNode(s.exprs, s);
        visitBlock(s.body);
        if (s.type === 'Repeat') visitNode(s.cond, s);
        return;
      case 'If':
        for (const c of s.clauses) { visitNode(c.cond, s); visitBlock(c.body); }
        if (s.orelse) visitBlock(s.orelse);
        return;
      case 'LocalFunction': case 'Function':
        visitNode(s.func, s);
        return;
      default:
        visitNode(s, s);
    }
  };
  const visitBlock = (block) => {
    block.forEach((s, i) => {
      frames.push({ block, index: i });
      if (s.type === 'While' || s.type === 'Repeat') out.push({ loop: s, block, index: i, funcs: funcs.slice().reverse(), frames: frames.slice() });
      visitStmt(s);
      frames.pop();
    });
  };
  visitBlock(chunk.body);
  out.forEach((x, i) => { x.ordinal = i; });
  return out;
}

/** Statements that run before the loop in its enclosing blocks, nearest first, stopping at the outermost function boundary given. */
export function statementsBefore(ctx, { withinFuncs = 1 } = {}) {
  const out = [];
  const limitFunc = ctx.funcs[withinFuncs - 1] ? ctx.funcs[withinFuncs - 1].func : null;
  for (let f = ctx.frames.length - 1; f >= 0; f--) {
    const { block, index } = ctx.frames[f];
    for (let i = index - 1; i >= 0; i--) out.push(block[i]);
    if (limitFunc && limitFunc.body === block) break;
  }
  return out;
}

// ---- the prologue --------------------------------------------------------------------------------------------------------------------------

const isAdvanceOf = (s, pc) => {
  if (s.type === 'CompoundAssign') return isName(s.target, pc) && s.op === '+' && unparen(s.value).type === 'Number' && unparen(s.value).value === 1;
  if (s.type !== 'Assign' || s.targets.length !== 1 || !isName(s.targets[0], pc) || s.values.length !== 1) return false;
  const v = unparen(s.values[0]);
  return v.type === 'Binary' && v.op === '+' && ((isName(v.left, pc) && unparen(v.right).type === 'Number' && unparen(v.right).value === 1) || (isName(v.right, pc) && unparen(v.left).type === 'Number' && unparen(v.left).value === 1));
};

// Drop a self-advancing dispatcher's per-handler `pc = pc + 1` from a leaf body, recursing into branches. A plain handler then has no
// counter write (it falls through to the next instruction, like the loop-advance form); a conditional jump `if c then pc = t else pc = pc + 1
// end` loses its else and becomes `if c then pc = t end`. An `if` whose only effect was the advance is dropped whole. Returns a new list; the
// input is not mutated. If a branch would become an else-only shape (advance in the `then`, a jump in the `else`), the advance is kept so the
// leaf stays a refused handler rather than being rewritten into something this reader cannot express — the lift is never silently wrong.
function stripAdvances(stmts, pc) {
  const out = [];
  for (const s of stmts) {
    if (isAdvanceOf(s, pc)) continue;
    if (s.type === 'If') {
      const clauses = s.clauses.map((c) => ({ ...c, body: stripAdvances(c.body, pc) }));
      const orelse = s.orelse ? stripAdvances(s.orelse, pc) : s.orelse;
      const emptiedThen = clauses.some((c, i) => c.body.length === 0 && s.clauses[i].body.length > 0);
      if (emptiedThen && orelse && orelse.length) { out.push(s); continue; }   // else-only would result: keep as-is (stays refused)
      const kept = clauses.filter((c) => c.body.length);
      if (!kept.length && !(orelse && orelse.length)) continue;
      out.push({ ...s, clauses: kept, orelse: orelse && orelse.length ? orelse : null });
    } else if (s.type === 'Do') {
      const body = stripAdvances(s.body, pc);
      if (body.length) out.push({ ...s, body });
    } else out.push(s);
  }
  return out;
}
const hasFunc = (node) => { let f = false; walk(node, (n) => { if (n.type === 'Func') { f = true; return false; } return undefined; }); return f; };
const hasCall = (node) => { let f = false; walk(node, (n) => { if (n.type === 'Call' || n.type === 'MethodCall') f = true; if (n.type === 'Func') return false; return undefined; }); return f; };

/** The dispatch statement of a loop body: its index and kind, or null. */
function dispatchOf(body) {
  for (let k = 0; k < body.length; k++) {
    const s = body[k];
    if (s.type === 'If' && s.clauses.length && (() => { const c = unparen(s.clauses[0].cond); return c && c.type === 'Binary' && ((isName(c.left) && rangeOfCond(c, unparen(c.left).name)) || (isName(c.right) && rangeOfCond(c, unparen(c.right).name))); })()) {
      const c = unparen(s.clauses[0].cond);
      const op = isName(c.left) && rangeOfCond(c, unparen(c.left).name) ? unparen(c.left).name : unparen(c.right).name;
      return { at: k, kind: 'tree', op, tree: s };
    }
    const callOf = (e) => { const x = unparen(e); return x && x.type === 'Call' && unparen(x.fn).type === 'Index' && isName(unparen(x.fn).obj) && isName(unparen(x.fn).key) ? x : null; };
    if (s.type === 'CallStmt' && callOf(s.call)) { const call = callOf(s.call); return { at: k, kind: 'table', op: unparen(unparen(call.fn).key).name, table: unparen(unparen(call.fn).obj).name, call, results: [] }; }
    if ((s.type === 'Local' || s.type === 'Assign') && s.values.length === 1 && callOf(s.values[0])) {
      const names = s.type === 'Local' ? s.ids.map((x) => x.name) : s.targets.every((t) => isName(t)) ? s.targets.map((t) => unparen(t).name) : null;
      if (names) { const call = callOf(s.values[0]); return { at: k, kind: 'table', op: unparen(unparen(call.fn).key).name, table: unparen(unparen(call.fn).obj).name, call, results: names }; }
    }
  }
  return null;
}

/**
 * Analyse one loop as a dispatcher candidate.
 * @returns {null | {reject: string} | object}  null: not dispatcher-shaped at all; {reject}: shaped like one but refused, with the reason
 */
function analyseLoop(ctx) {
  const body = ctx.loop.body;
  const disp = dispatchOf(body);
  if (!disp) return null;
  const prologue = body.slice(0, disp.at);
  const epilogue = body.slice(disp.at + 1);
  const where = `loop ${ctx.ordinal + 1}`;
  // names bound in the prologue, in order
  const defs = [];   // {name, expr, at, local}
  for (let i = 0; i < prologue.length; i++) {
    const s = prologue[i];
    if (s.type === 'Local') {
      if (hasFunc(s)) return { reject: `${where}: the loop defines a function before dispatch (${short(s)})` };
      if (s.values.length < s.ids.length && s.values.length && hasCall(s.values[s.values.length - 1])) return { reject: `${where}: a prologue statement binds several names from one call (${short(s)})` };
      s.ids.forEach((id, k) => defs.push({ name: id.name, expr: s.values[k] || { type: 'Nil' }, at: i, local: true }));
    } else if (s.type === 'Assign' || s.type === 'CompoundAssign') {
      const targets = s.type === 'Assign' ? s.targets : [s.target];
      if (!targets.every((t) => isName(t))) return { reject: `${where}: the loop writes to a table before dispatch (${short(s)})` };
      if (hasFunc(s)) return { reject: `${where}: the loop defines a function before dispatch (${short(s)})` };
      if (s.type === 'Assign' && s.values.length < s.targets.length && s.values.length && hasCall(s.values[s.values.length - 1])) return { reject: `${where}: a prologue statement binds several names from one call (${short(s)})` };
      targets.forEach((t, k) => {
        const name = unparen(t).name;
        const expr = s.type === 'Assign' ? (s.values[k] || { type: 'Nil' }) : { type: 'Binary', op: s.op, left: { type: 'Name', name }, right: s.value };
        defs.push({ name, expr, at: i, local: false });
      });
    } else {
      return { reject: `${where}: the loop runs a ${s.type === 'CallStmt' ? 'call' : `${s.type} statement`} before dispatch (${short(s)}), so the handler is not the only thing each step does` };
    }
  }
  const lastDef = (name, before) => { for (let j = defs.length - 1; j >= 0; j--) if (defs[j].name === name && defs[j].at < before) return defs[j]; return null; };
  const boundHere = new Set(defs.map((x) => x.name));
  // trace the opcode back to its fetch
  const traceFetch = (name, before, depth = 0) => {
    if (depth > 12) return null;
    const def = lastDef(name, before);
    if (!def) return null;
    let found = null;
    walk(def.expr, (n) => {
      if (found) return false;
      if (n.type === 'Func') return false;
      if (n.type === 'Index' && isName(n.obj) && isName(n.key) && !boundHere.has(unparen(n.obj).name)) { found = { layout: 'column', opCol: unparen(n.obj).name, pc: unparen(n.key).name, fetchAt: def.at }; return false; }
      if (n.type === 'Index' && isName(n.obj) && boundHere.has(unparen(n.obj).name) && unparen(n.key).type === 'Number') {
        const ins = unparen(n.obj).name;
        const r = lastDef(ins, def.at + (def.name === ins ? 0 : 1));
        const e = r && unparen(r.expr);
        if (e && e.type === 'Index' && isName(e.obj) && isName(e.key) && !boundHere.has(unparen(e.obj).name)) { found = { layout: 'record', code: unparen(e.obj).name, ins, opKey: unparen(n.key).value, pc: unparen(e.key).name, fetchAt: r.at }; return false; }
      }
      return undefined;
    });
    if (found) return found;
    const deps = [];
    walk(def.expr, (n) => { if (n.type === 'Func') return false; if (n.type === 'Name' && boundHere.has(n.name)) deps.push(n.name); return undefined; });
    for (const dep of deps) { const r = traceFetch(dep, dep === name ? def.at : def.at + 1, depth + 1); if (r) return r; }
    return null;
  };
  const fetch = traceFetch(disp.op, prologue.length);
  if (!fetch) return { reject: `${where}: the value it dispatches on (${disp.op}) is not read from the instruction data by a counter` };
  const { pc } = fetch;
  // the counter: advanced by one, before or after the handler, and bound nowhere else in the loop's own steps
  const before = prologue.filter((s) => isAdvanceOf(s, pc)).length;
  const after = epilogue.filter((s) => isAdvanceOf(s, pc)).length;
  if (defs.some((x) => x.name === pc && !isAdvanceOf(prologue[x.at], pc))) return { reject: `${where}: the counter ${pc} is set before dispatch by something other than \`${pc} = ${pc} + 1\`` };
  // A self-advancing dispatcher moves the counter inside its handlers, not in the loop body, so `before + after === 0` is not decided here: the
  // canonical `while true do local OP = C[PC] ... end` interpreter (Lua's own luaV_execute is one), where each handler does `${pc} = ${pc} + 1`
  // to fall through to the next instruction or `${pc} = <target>` to jump. We only record that the loop itself carries no advance; surveyDispatchers
  // confirms it once the handler leaves are read (the decision tree's leaves, or the handler-table functions) and some handler carries the
  // advance — otherwise the loop genuinely never moves the counter and is refused. Such a dispatcher lifts with bias 0 (jumps absolute) once
  // normaliseLeaves drops the per-handler advance, reducing it to the loop-advance form.
  const noLoopAdvance = before + after === 0;
  if (before + after > 1) return { reject: `${where}: the loop advances the counter ${pc} ${before + after} times per step` };
  // the epilogue: the advance, and the exit test of a handler table; nothing else
  let exit = null;
  for (const s of epilogue) {
    if (isAdvanceOf(s, pc)) continue;
    if (disp.kind === 'table' && disp.results.length && s.type === 'If' && s.clauses.length === 1 && !(s.orelse && s.orelse.length) && isName(s.clauses[0].cond, disp.results[0])
      && s.clauses[0].body.length === 1 && s.clauses[0].body[0].type === 'Return' && !exit) { exit = { values: s.clauses[0].body[0].values || [] }; continue; }
    return { reject: `${where}: the loop runs \`${short(s)}\` after the handler, which this reader does not model` };
  }
  if (disp.kind === 'table' && disp.results.length && !exit) return { reject: `${where}: the handler's results (${disp.results.join(', ')}) are kept but never tested for leaving the VM` };
  const prologueNames = new Set(defs.map((x) => x.name).filter((n) => n !== pc));
  const decode = defs.filter((x) => x.at > fetch.fetchAt && (x.name === disp.op || (fetch.layout === 'record' && x.name === fetch.ins))).map((x) => textOf(prologue[x.at]));
  return {
    ...ctx,
    func: ctx.funcs[0] ? ctx.funcs[0].func : null,
    pc, op: disp.op, layout: fetch.layout,
    opCol: fetch.opCol || null, code: fetch.code || null, ins: fetch.ins || null, opKey: fetch.opKey ?? null,
    prologue, epilogue, defs, prologueNames, decode,
    advanceBefore: before === 1, bias: after, noLoopAdvance,
    dispatch: disp.kind,
    tree: disp.kind === 'tree' ? disp.tree : null,
    table: disp.kind === 'table' ? { name: disp.table, call: disp.call, args: disp.call.args || [], results: disp.results, exit } : null,
  };
}

// ---- handler leaves -------------------------------------------------------------------------------------------------------------------------

/**
 * The handler table's entries, when the file builds it with literal keys: a constructor `{[n] = function ... end}` or assignments
 * `H[n] = function ... end` (or a local function's name) before the loop. Null when it is built some other way (it is then read at run time).
 */
export function staticHandlerTable(d) {
  const name = d.table.name;
  const before = statementsBefore(d, { withinFuncs: d.funcs.length || 1 });
  const fnByName = new Map();
  for (const s of before) if (s.type === 'LocalFunction') fnByName.set(s.id.name, s.func);
  const entries = new Map();
  const asFunc = (v) => { const x = unparen(v); return x.type === 'Func' ? x : x.type === 'Name' && fnByName.has(x.name) ? fnByName.get(x.name) : null; };
  let declared = false; let other = false;
  for (const s of [...before].reverse()) {
    if (s.type === 'Local' && s.ids.some((x) => x.name === name)) {
      declared = true;
      const v = unparen(s.values[s.ids.findIndex((x) => x.name === name)] || { type: 'Nil' });
      if (v.type !== 'Table') { other = true; continue; }
      let auto = 1;   // Lua array part: positional items take consecutive integer keys from 1, independent of any [k]= fields
      for (const f of v.fields) {
        const fn = asFunc(f.value);
        let key;
        if (f.kind === 'item') key = auto++;                                               // `{ fn0, fn1, ... }` → keys 1, 2, ...
        else if (f.kind === 'keyed' && unparen(f.key).type === 'Number') key = unparen(f.key).value;
        else { other = true; continue; }                                                   // a named field, or a key that is not a literal number
        if (!fn || entries.has(key)) { other = true; continue; }                           // non-function, or a key written twice (do not guess the winner)
        entries.set(key, fn);
      }
      continue;
    }
    if (s.type === 'Assign') {
      s.targets.forEach((t, k) => {
        const x = unparen(t);
        if (x.type === 'Index' && isName(x.obj, name)) {
          if (unparen(x.key).type === 'Number' && asFunc(s.values[k] || { type: 'Nil' })) entries.set(unparen(x.key).value, asFunc(s.values[k]));
          else other = true;
        }
      });
    }
  }
  // any other write to the table (a loop, a call that fills it) means the literal entries may not be all of it
  walk(before, (n) => {
    if (n.type === 'Func' && [...entries.values()].includes(n)) return false;
    if ((n.type === 'Call' || n.type === 'MethodCall') && (n.args || []).some((a) => isName(a, name))) other = true;
    return undefined;
  });
  if (!declared || other || entries.size < 2) return null;
  return [...entries.entries()].sort((a, b) => a[0] - b[0]).map(([key, func]) => ({ ranges: [[key, key]], func }));
}

const isPcExpr = (e, pc) => { const x = unparen(e); if (isName(x, pc)) return true; return x && x.type === 'Binary' && (x.op === '+' || x.op === '-') && isName(x.left, pc) && unparen(x.right).type === 'Number'; };

/**
 * Turn raw handler leaves into normalised ones: handler-table parameters bound to the call's arguments, the return protocol rewritten to
 * the VM's own exit, every read of the current instruction's data replaced by a virtual operand column. A leaf that cannot be read
 * faithfully keeps a `problem` (its instructions stay unresolved).
 * @param {object} d  a dispatcher from findDispatchers
 * @param {{ranges: number[][], body?: object[], func?: object}[]} raw
 */
export function normaliseLeaves(d, raw) {
  const pc = d.pc;
  const vcols = [];   // {name, text}
  const vcolOf = new Map();
  const columns = new Set(d.layout === 'column' ? [d.opCol] : []);
  // names indexed by the counter (operand columns), in the prologue and the handlers
  const scanColumns = (node) => walk(node, (n) => {
    if (n.type === 'Index' && isName(n.obj) && isPcExpr(n.key, pc) && !d.prologueNames.has(unparen(n.obj).name) && unparen(n.obj).name !== d.code) columns.add(unparen(n.obj).name);
    return undefined;
  });
  // every column first (a leaf may read a column no earlier leaf read): the prologue, the handler table's arguments, every handler
  scanColumns(d.prologue);
  if (d.table) scanColumns(d.table.args);
  for (const leaf of raw) scanColumns(leaf.func ? leaf.func.body : leaf.body);
  const operandRead = (n) => {
    const x = unparen(n);
    if (!x) return false;
    if (x.type === 'Index' && isName(x.obj) && columns.has(unparen(x.obj).name) && isPcExpr(x.key, pc)) return true;
    if (x.type === 'Index' && isName(x.obj) && d.prologueNames.has(unparen(x.obj).name) && unparen(x.key).type === 'Number') return true;
    if (d.code && x.type === 'Index' && unparen(x.obj).type === 'Index' && isName(unparen(x.obj).obj, d.code) && isPcExpr(unparen(x.obj).key, pc) && unparen(x.key).type === 'Number') return true;
    if (x.type === 'Name' && d.prologueNames.has(x.name)) return true;
    return false;
  };
  const vcolFor = (n) => {
    const text = textOf(n);
    if (!vcolOf.has(text)) { const v = { name: `${VC}${vcols.length + 1}`, text, expr: clone(unparen(n)) }; vcols.push(v); vcolOf.set(text, v); }
    return vcolOf.get(text);
  };
  const out = [];
  for (const leaf of raw) {
    let problem = null;
    let body;
    if (leaf.func) {
      const f = leaf.func;
      const params = f.params.map((p) => p.name);
      const args = d.table.args;
      body = clone(f.body);
      let usesVararg = false; const assignedParams = new Set();
      walk(body, (n) => {
        if (n.type === 'Func') return false;
        if (n.type === 'Vararg') usesVararg = true;
        if (n.type === 'Assign') for (const t of n.targets) if (isName(t) && params.includes(unparen(t).name)) assignedParams.add(unparen(t).name);
        if (n.type === 'Local') for (const id of n.ids) if (params.includes(id.name)) assignedParams.add(id.name);
        return undefined;
      });
      if (f.vararg && usesVararg) problem = 'the handler reads its varargs';
      else if (assignedParams.size) problem = `the handler assigns its parameter ${[...assignedParams][0]}`;
      // bind the parameters to the call's arguments (a parameter with no argument is nil)
      const bind = (node) => {
        if (!node || typeof node !== 'object') return node;
        if (Array.isArray(node)) return node.map(bind);
        if (node.type === 'Func') return node;
        if (node.type === 'Name' && params.includes(node.name)) { const k = params.indexOf(node.name); return k < args.length ? clone(args[k]) : { type: 'Nil' }; }
        const o = {};
        for (const k of Object.keys(node)) o[k] = (k === 'comments' || k === 'trailing') ? node[k] : bind(node[k]);
        return o;
      };
      if (!problem) body = bind(body);
      // the return protocol
      if (!problem) {
        let nested = false;
        const visit = (stmts, top) => {
          for (const s of stmts) {
            if (s.type === 'Func') continue;
            if (s.type === 'Return' && !top) nested = true;
            if (s.type === 'Do') visit(s.body, top && s.body.length === 1 && s.body[0].type === 'Return');
            else if (s.type === 'If') { for (const c of s.clauses) visit(c.body, false); if (s.orelse) visit(s.orelse, false); }
            else if (['While', 'Repeat', 'NumFor', 'GenFor'].includes(s.type)) visit(s.body, false);
          }
        };
        visit(body, true);
        const lastIdx = body.length - 1;
        const last = body[lastIdx];
        const retOf = (s) => (s && s.type === 'Return' ? s : s && s.type === 'Do' && s.body.length === 1 && s.body[0].type === 'Return' ? s.body[0] : null);
        const earlyReturn = body.slice(0, -1).some((s) => retOf(s));
        if (nested || earlyReturn) problem = 'the handler returns from the middle of its body';
        else if (retOf(last)) {
          const values = retOf(last).values || [];
          if (!d.table.exit) {
            if (values.some((v) => hasCall(v))) problem = 'the handler returns a call whose result the loop discards';
            else body = body.slice(0, -1);
          } else {
            const flag = values.length ? unparen(values[0]) : { type: 'Nil' };
            if (flag.type === 'False' || flag.type === 'Nil') body = body.slice(0, -1);
            else if (flag.type === 'True' || flag.type === 'Number' || flag.type === 'String') {
              const results = d.table.results;
              const sub = (node) => {
                if (!node || typeof node !== 'object') return node;
                if (Array.isArray(node)) return node.map(sub);
                if (node.type === 'Name' && results.includes(node.name)) { const k = results.indexOf(node.name); return k < values.length ? clone(values[k]) : { type: 'Nil' }; }
                const o = {};
                for (const k of Object.keys(node)) o[k] = sub(node[k]);
                return o;
              };
              body = [...body.slice(0, -1), { type: 'Do', body: [{ type: 'Return', values: d.table.exit.values.map((v) => sub(clone(v))) }] }];
            } else problem = 'the handler decides at run time whether the VM ends';
          }
        }
      }
    } else body = clone(leaf.body);
    if (!problem) {
      // operand reads -> virtual columns; writes to instruction data and reads after moving the counter are refused
      let movedAt = -1;
      body.forEach((s, i) => {
        if (problem) return;
        let assignsPc = false;
        walk(s, (n) => {
          if (n.type === 'Func') return false;
          if (n.type === 'Assign') for (const t of n.targets) {
            if (isName(t, pc)) assignsPc = true;
            if (operandRead(t) || (isName(t) && columns.has(unparen(t).name))) problem = `the handler writes to the instruction data (${short(t, 40)})`;
          }
          if (n.type === 'Local') for (const id of n.ids) if (d.prologueNames.has(id.name) || id.name === pc) problem = `the handler declares a local that hides ${id.name}`;
          return undefined;
        });
        let reads = false;
        walk(s, (n) => { if (n.type === 'Func') return false; if (operandRead(n)) { reads = true; return false; } return undefined; });
        if (reads && movedAt >= 0) problem = 'the handler reads instruction data after moving the counter';
        if (assignsPc && movedAt < 0) movedAt = i;
      });
    }
    if (!problem) {
      const rewrite = (node, isTarget = false) => {
        if (!node || typeof node !== 'object') return node;
        if (Array.isArray(node)) return node.map((x) => rewrite(x));
        if (node.type === 'Func') return node;
        if (!isTarget && operandRead(node)) return { type: 'Index', obj: { type: 'Name', name: vcolFor(node).name }, key: { type: 'Name', name: pc } };
        const o = {};
        for (const k of Object.keys(node)) {
          if (k === 'comments' || k === 'trailing') { o[k] = node[k]; continue; }
          o[k] = rewrite(node[k]);
        }
        return o;
      };
      body = rewrite(body);
    }
    if (!problem && d.selfAdvance) body = stripAdvances(body, pc);
    out.push({ ranges: leaf.ranges, body, problem, normalised: true });
  }
  return { leaves: out, vcols, columns: [...columns] };
}

/** Register-VM evidence from normalised leaves. */
export function vmEvidence(d, leaves) {
  let regWrites = 0; let jumps = 0; let exits = 0;
  const regNames = new Map();
  for (const l of leaves) {
    if (l.problem) continue;
    walk(l.body, (n) => {
      if (n.type === 'Func') return false;
      if (n.type === 'Assign') for (const t of n.targets) {
        const x = unparen(t);
        if (isName(x, d.pc)) jumps++;
        if (x.type === 'Index' && isName(x.obj) && !unparen(x.obj).name.startsWith(VC)) {
          let byOperand = false;
          walk(x.key, (k) => { if (k.type === 'Index' && isName(k.obj) && unparen(k.obj).name.startsWith(VC)) byOperand = true; return undefined; });
          if (byOperand) { regWrites++; regNames.set(unparen(x.obj).name, (regNames.get(unparen(x.obj).name) || 0) + 1); }
        }
      }
      if (n.type === 'Return') exits++;
      return undefined;
    });
  }
  if (d.table && d.table.exit) exits++;
  const handlers = leaves.filter((l) => !l.problem).length;
  const reasons = [];
  if (handlers < 2) {
    const problems = [...new Set(leaves.filter((l) => l.problem).map((l) => l.problem))];
    reasons.push(`it has ${handlers} readable handler(s)${problems.length ? ` (${problems.slice(0, 2).join('; ')})` : ''}`);
  }
  if (!regWrites) reasons.push('no handler writes a slot chosen by an operand (no register file)');
  if (!jumps && !exits) reasons.push('no handler moves the counter or leaves the loop');
  const score = handlers + 5 * Math.min(regWrites, 4) + 3 * Math.min(jumps, 4) + 2 * Math.min(exits, 2) + (d.decode.length ? 1 : 0);
  return { ok: !reasons.length, reasons, score, regWrites, jumps, exits, handlers };
}

/**
 * True when at least one handler leaf moves the counter itself (`pc = pc + 1`), i.e. the loop is self-advancing. Accepts raw leaves from
 * readLeaves (`.body`), staticHandlerTable (`.func`) or runtimeHandlers (`.func`), so the same test serves the static and run-time paths.
 */
export function someLeafAdvances(raw, pc) {
  const advances = (body) => { let f = false; walk(body, (nd) => { if (isAdvanceOf(nd, pc)) { f = true; return false; } return undefined; }); return f; };
  return raw.some((leaf) => advances(leaf.func ? leaf.func.body : leaf.body));
}

/**
 * Find the register-VM dispatchers of a chunk, ranked by evidence (best first), and the dispatcher-shaped loops that were refused, each
 * with its reason.
 * @returns {{accepted: object[], rejected: {where: string, reason: string}[]}}
 */
export function surveyDispatchers(chunk) {
  const accepted = [];
  const rejected = [];
  for (const ctx of loopsInContext(chunk)) {
    const d = analyseLoop(ctx);
    if (!d) continue;
    if (d.reject) { rejected.push({ where: `loop ${ctx.ordinal + 1}`, reason: d.reject }); continue; }
    let raw = null;
    if (d.dispatch === 'tree') raw = readLeaves(d.tree, d.op);
    else {
      const st = staticHandlerTable(d);
      if (st) raw = st;
      // a run-time-built table (filled by a loop or computed keys) is materialised at lift time by running the loader's own setup to the loop;
      // a self-advancing one is confirmed there from those materialised handlers, so it is accepted here, not refused for being run-time.
      else { d.runtimeTable = true; d.evidence = { ok: true, pending: true, score: 1, reasons: [] }; accepted.push(d); continue; }
    }
    // self-advancing dispatcher (analyseLoop found no advance in the loop body): confirm a handler moves the counter itself, else refuse. Holds
    // for both layouts — the decision tree's leaves and the handler-table functions. Confirmed here, the per-handler advance is dropped by
    // normaliseLeaves and the lift runs with bias 0.
    if (d.noLoopAdvance) {
      if (!someLeafAdvances(raw, d.pc)) { rejected.push({ where: `loop ${ctx.ordinal + 1}`, reason: `loop ${ctx.ordinal + 1}: the loop never advances the counter ${d.pc} by one; handlers that move it themselves are not supported` }); continue; }
      d.selfAdvance = true;
    }
    const norm = normaliseLeaves(d, raw);
    const ev = vmEvidence(d, norm.leaves);
    d.rawLeaves = raw;
    d.norm = norm;
    d.evidence = ev;
    if (!ev.ok) { rejected.push({ where: `loop ${ctx.ordinal + 1}`, reason: `loop ${ctx.ordinal + 1} has a dispatcher's shape but is not a register VM: ${ev.reasons.join('; ')}` }); continue; }
    accepted.push(d);
  }
  accepted.sort((a, b) => b.evidence.score - a.evidence.score || a.ordinal - b.ordinal);
  return { accepted, rejected };
}

/** The accepted dispatchers, best first. */
export function findDispatchers(chunk) {
  return surveyDispatchers(chunk).accepted;
}

/** A one-line description of a dispatcher's layout, for reports. */
export function describeLayout(d) {
  const parts = [];
  parts.push(d.dispatch === 'tree' ? 'decision tree' : d.runtimeTable ? 'handler table built at run time' : 'handler table');
  parts.push(d.layout === 'record' ? 'one record per instruction' : 'one column per field');
  parts.push(d.advanceBefore ? 'counter advanced before the handler' : 'counter advanced after the handler');
  if (d.decode && d.decode.length) parts.push(`opcode decoded after the fetch (${d.decode.map((t) => t.replace(/\s+/g, ' ')).join('; ')})`);
  return parts.join(', ');
}
