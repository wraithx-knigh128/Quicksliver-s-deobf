// Computed-state control-flow flattening, taken apart statically (Test 11).
//
// src/recover/moonveil-cff.js reads one flattening style: one state variable, a `while true` loop that is the last statement, leaves of plain
// assignments that end in `S = cond and A or B`. Panda's Kryptic obfuscator (and the IronBrew-1-bannered VM it ships) flattens every function
// into a more general form, and so may others:
//
//     local bi = { -11214, -3729838, ... }                      -- a literal table nothing ever writes (read as bi[k] in the state arithmetic)
//     bf = 0
//     c, bf = (bi[2827] - bf), ((bf + -1593)) % 4096           -- the state is a TUPLE (c, bf); its start is computed, not written as a literal
//     repeat                                                   -- repeat ... until <test on the state>, or while <test> / while true
//       if c == 1008 then break end                            -- optional exit checks before the tree
//       if c >= 1438 then ... elseif c == 1576 then            -- a decision tree on ONE of the variables (the dispatch variable)
//         local x = ...                                        -- a leaf is ordinary code: locals, calls, loops, nested functions ...
//         if x < 128 then c, bf = bi[1264] - bf, ... continue  -- ... and branches whose arms write the next state and `continue`
//         else c = bi[1268] - c continue end
//       else c = 1588 end                                      -- a default leaf that writes the exit state
//     until c == 1588
//
// The method is the MoonVeil one, generalised: because every write to the state is arithmetic on the state itself, numbers and the constant
// table, a concrete state tuple plus the leaf it selects determine every successor. The graph is walked from the start tuple without running
// anything; each leaf becomes basic blocks (split at its branches); src/decompile/cfg.js structures the graph back into if / while.
//
// Nothing here guesses. A state write that is not computable, a dispatch test that is not `var op number`, a state with no leaf, a graph the
// structurer will not accept, or too many states leaves the function exactly as it was and says why. Luau has no `goto`, so there is no
// goto fallback: an unstructurable function stays flattened.
//
// Leaf locals: in the flattened form a leaf's `local` is scoped to that leaf; once leaves are laid out one after another their scopes can meet.
// A leaf local whose name is used anywhere else in the function is renamed to a fresh name, so nothing can be captured by the wrong variable.

import { walk } from '../core/walk.js';
import { analyze } from '../core/scope.js';
import { structure, CfgError } from '../decompile/cfg.js';
import { optimizeCfg } from './cfg-opt.js';

export class StateCffBail extends Error {}
const bail = (why) => { throw new StateCffBail(why); };

const strip = (e) => { while (e && e.type === 'Paren') e = e.expr; return e; };
const CMP = new Set(['<', '<=', '>', '>=', '==', '~=']);
const LOOPS = new Set(['While', 'Repeat', 'NumFor', 'GenFor']);
const num = (value) => ({ type: 'Number', value, raw: null });
const holds = (op, a, b) => (op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : op === '>=' ? a >= b : op === '==' ? a === b : a !== b);
const negate = (c) => (c.type === 'Unary' && c.op === 'not' ? c.arg : { type: 'Unary', op: 'not', arg: c.type === 'Binary' ? { type: 'Paren', expr: c } : c });
const clone = (n) => (n && typeof n === 'object' ? (Array.isArray(n) ? n.map(clone) : Object.fromEntries(Object.entries(n).map(([k, v]) => [k, k === 'line' || k === 'pos' ? v : clone(v)]))) : n);

// ---- constant tables ------------------------------------------------------------------------------------------------------------------

/**
 * `local T = { literal, literal, ... }` that is never written, never written through, and only ever read as T[k]: the values, by Var.
 * @returns {Map<string, (number|string)[]>} name -> values (index 0 is T[1]); only names that are unambiguous in the chunk
 */
export function constantTables(chunk) {
  const info = analyze(chunk);
  const byName = new Map();
  const dup = new Set();
  const parentOf = new WeakMap();
  walk(chunk, (n, p) => { parentOf.set(n, p); return undefined; });
  walk(chunk, (n) => {
    if (n.type !== 'Local' || n.ids.length !== 1 || n.values.length !== 1) return undefined;
    const t = strip(n.values[0]);
    if (!t || t.type !== 'Table' || !t.fields.length) return undefined;
    const vals = [];
    for (const f of t.fields) {
      const v = strip(f.value || f);
      if (f.key) return undefined;                                         // positional only
      const lit = literalValue(v);
      if (lit === undefined) return undefined;
      vals.push(lit);
    }
    const v = info.varOf.get(n.ids[0]);
    if (!v || v.writes.length) return undefined;
    for (const r of v.reads) {
      const p = parentOf.get(r);
      if (!p || p.type !== 'Index' || p.obj !== r) return undefined;     // passed, called, aliased: not a plain constant table
      const pp = parentOf.get(p);
      if (pp && pp.type === 'Assign' && pp.targets.includes(p)) return undefined;
      if (pp && pp.type === 'CompoundAssign' && pp.target === p) return undefined;
    }
    if (byName.has(n.ids[0].name)) dup.add(n.ids[0].name);
    byName.set(n.ids[0].name, vals);
    return undefined;
  });
  for (const d of dup) byName.delete(d);
  return byName;
}

function literalValue(e) {
  e = strip(e);
  if (!e) return undefined;
  if (e.type === 'Number') return e.value;
  if (e.type === 'String') return e.value;
  if (e.type === 'Unary' && e.op === '-') { const v = literalValue(e.arg); return typeof v === 'number' ? -v : undefined; }
  return undefined;
}

// ---- evaluation of state arithmetic ---------------------------------------------------------------------------------------------------

/** The number an expression has given the state env and the constant tables, or undefined when it depends on anything else. */
function evalNum(e, env, tables) {
  e = strip(e);
  if (!e) return undefined;
  switch (e.type) {
    case 'Number': return e.value;
    case 'Name': return env.has(e.name) ? env.get(e.name) : undefined;
    case 'Index': {
      const o = strip(e.obj);
      if (o.type !== 'Name' || !tables.has(o.name) || env.has(o.name)) return undefined;
      const k = evalNum(e.key, env, tables);
      if (typeof k !== 'number' || !Number.isInteger(k)) return undefined;
      const v = tables.get(o.name)[k - 1];
      return typeof v === 'number' ? v : undefined;
    }
    case 'Unary': { if (e.op !== '-') return undefined; const v = evalNum(e.arg, env, tables); return v === undefined ? undefined : -v; }
    case 'Binary': {
      if (!['+', '-', '*', '/', '%', '//'].includes(e.op)) return undefined;
      const a = evalNum(e.left, env, tables);
      const b = evalNum(e.right, env, tables);
      if (a === undefined || b === undefined) return undefined;
      switch (e.op) {
        case '+': return a + b;
        case '-': return a - b;
        case '*': return a * b;
        case '/': return a / b;
        case '//': return Math.floor(a / b);
        default: return b === 0 ? NaN : a - Math.floor(a / b) * b;           // Lua's %: the sign of the divisor
      }
    }
    default: return undefined;
  }
}

/** A truth value decided by the state alone, or null when it depends on the program's data. */
function evalTruth(e, env, tables, stateVars) {
  e = strip(e);
  if (!e) return null;
  if (e.type === 'True') return true;
  if (e.type === 'False' || e.type === 'Nil') return false;
  if (e.type === 'Unary' && e.op === 'not') { const t = evalTruth(e.arg, env, tables, stateVars); return t === null ? null : !t; }
  if (e.type === 'Binary' && (e.op === 'and' || e.op === 'or')) {
    const a = evalTruth(e.left, env, tables, stateVars);
    const b = evalTruth(e.right, env, tables, stateVars);
    if (e.op === 'and') { if (a === false || b === false) return a === false ? false : (a === null ? null : false); return a === true && b === true ? true : null; }
    if (a === true) return true;
    if (a === false) return b;
    return b === true && a === null ? null : null;
  }
  if (e.type === 'Binary' && CMP.has(e.op)) {
    if (!readsOnly(e, stateVars, tables)) return null;
    const a = evalNum(e.left, env, tables);
    const b = evalNum(e.right, env, tables);
    if (a === undefined || b === undefined) return null;
    return holds(e.op, a, b);
  }
  return null;
}

/** Does the expression read nothing but numbers, state variables and constant tables? */
function readsOnly(e, stateVars, tables) {
  let ok = true;
  walk(e, (n) => {
    if (!ok) return false;
    if (n.type === 'Name' && !stateVars.has(n.name) && !tables.has(n.name)) ok = false;
    if (n.type === 'Call' || n.type === 'MethodCall' || n.type === 'Func' || n.type === 'Vararg' || n.type === 'String') ok = false;
    return undefined;
  });
  return ok;
}

// ---- the machine ----------------------------------------------------------------------------------------------------------------------

/** `S op number` / `number op S` with S a name: [S, op, number] with S on the left. */
function dispatchTest(cond) {
  const c = strip(cond);
  if (!c || c.type !== 'Binary' || !CMP.has(c.op)) return null;
  const l = strip(c.left);
  const r = strip(c.right);
  if (l.type === 'Name' && r.type === 'Number') return [l.name, c.op, r.value];
  if (r.type === 'Name' && l.type === 'Number') return [r.name, { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '==': '==', '~=': '~=' }[c.op], l.value];
  return null;
}

const isTreeOn = (st, S) => st && st.type === 'If' && st.clauses.length && st.clauses.every((cl) => { const t = dispatchTest(cl.cond); return t && t[0] === S; });

/** `if S == K then break end` / `if S == K then return ... end` before the tree. */
function exitCheck(st, S) {
  if (!st || st.type !== 'If' || st.clauses.length !== 1 || st.orelse) return null;
  const t = dispatchTest(st.clauses[0].cond);
  if (!t || t[0] !== S) return null;
  const b = st.clauses[0].body;
  if (b.length !== 1) return null;
  if (b[0].type === 'Break') return { op: t[1], k: t[2], kind: 'break' };
  if (b[0].type === 'Return') return { op: t[1], k: t[2], kind: 'return', values: b[0].values };
  return null;
}

/** A flattened loop at body[i]: { loop, S, tree, checks, kind }. */
function machineAt(body, i) {
  const loop = body[i];
  if (!loop || (loop.type !== 'Repeat' && loop.type !== 'While') || !loop.body.length) return null;
  const tree = loop.body[loop.body.length - 1];
  if (!tree || tree.type !== 'If' || !tree.clauses.length) return null;
  const first = dispatchTest(tree.clauses[0].cond);
  if (!first) return null;
  const S = first[0];
  if (!isTreeOn(tree, S)) return null;
  const checks = [];
  for (const st of loop.body.slice(0, -1)) { const c = exitCheck(st, S); if (!c) return null; checks.push(c); }
  return { loop, S, tree, checks };
}

/** The leaf the tree selects for a concrete value of the dispatch variable. */
function leafFor(tree, S, s) {
  let node = tree;
  for (;;) {
    let body = null;
    for (const cl of node.clauses) {
      const t = dispatchTest(cl.cond);
      if (!t || t[0] !== S) bail('a branch of the tree does not test the dispatch variable against a number');
      if (holds(t[1], s, t[2])) { body = cl.body; break; }
    }
    if (!body) body = node.orelse;
    if (!body) return [];                       // no leaf: the iteration does nothing (the loop test then decides)
    if (body.length === 1 && isTreeOn(body[0], S)) { node = body[0]; continue; }
    return body;
  }
}

/** Every name the leaves write together with the dispatch variable, closed over: the state tuple. */
function stateVariables(tree, S, initStmts, tables) {
  const vars = new Set([S]);
  let grew = true;
  const consider = (st) => {
    // Only a MULTI-TARGET assignment whose targets already include a state variable can extend the state: the obfuscator writes the whole
    // control tuple at once (`c, bf = <arith>, <arith>`). A variable written on its own is program data (a loop counter `i = i + 1`), never
    // control state, even when its value happens to be arithmetic — pulling such a counter in would make the symbolic walk enumerate every
    // value it ever takes and never terminate.
    if (st.type === 'Assign' && st.targets.length >= 2) {
      const names = st.targets.filter((t) => t.type === 'Name').map((t) => t.name);
      if (!names.some((n) => vars.has(n))) return;
      st.targets.forEach((t, k) => {
        if (t.type !== 'Name' || vars.has(t.name) || k >= st.values.length) return;
        const v = st.values[k];
        let ok = true;
        walk(v, (n) => { if (n.type === 'Name' && !vars.has(n.name) && !tables.has(n.name) && n.name !== t.name) ok = false; if (['Call', 'MethodCall', 'Func', 'String', 'Vararg', 'Table'].includes(n.type)) ok = false; return undefined; });
        if (ok) { vars.add(t.name); grew = true; }
      });
    }
  };
  while (grew) {
    grew = false;
    walkStatements(tree, consider);
    for (const st of initStmts) consider(st);
  }
  // A real state variable is written ONLY as part of a control tuple (`c, bf = ...`); if a candidate is ever written on its own, by a compound
  // assignment, or by a local declaration, it is program data that merely got co-written once, and keeping it in the state would let its value
  // grow without bound. Drop such candidates (S itself is exempt: it is the dispatch variable and may be written alone, `c = bi[k] - c`).
  const writes = new Map([...vars].map((v) => [v, []]));
  const record = (node) => walkStatements(node, (st) => {
    if (st.type === 'Assign') for (const t of st.targets) if (t.type === 'Name' && writes.has(t.name)) writes.get(t.name).push(st.targets.length >= 2 ? 'tuple' : 'alone');
    if (st.type === 'CompoundAssign' && st.target.type === 'Name' && writes.has(st.target.name)) writes.get(st.target.name).push('alone');
    if (st.type === 'Local') for (const id of st.ids) if (writes.has(id.name)) writes.get(id.name).push('alone');
  });
  record(tree);                 // only writes INSIDE the dispatcher count: the init may set a state var up alone (`bf = 0` then `c, bf = ...`)
  let changed = true;
  while (changed) {
    changed = false;
    for (const v of [...vars]) {
      if (v === S) continue;
      if ((writes.get(v) || []).some((w) => w === 'alone')) { vars.delete(v); changed = true; }
    }
  }
  return vars;
}

/** Every statement of a subtree, not entering nested functions. */
function walkStatements(node, fn) {
  walk(node, (n) => { if (n.type === 'Func') return false; if (n.type && /Assign|Local|CallStmt|If|While|Repeat|NumFor|GenFor|Do|Return|Break|Continue/.test(n.type)) fn(n); return undefined; });
}

// ---- lowering a leaf into blocks -------------------------------------------------------------------------------------------------------

/** Does a statement hold anything that leaves or continues THIS loop, or writes the state (not looking into nested loops or functions)? */
function isControl(st, stateVars) {
  let hit = false;
  const visit = (n) => {
    if (hit || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach((x) => visit(x)); return; }
    if (n.type === 'Func') return;
    if (LOOPS.has(n.type)) {
      // a nested loop owns its own break / continue, but a state write inside it still escapes
      walk(n, (m) => { if (m.type === 'Func') return false; if (writesState(m, stateVars)) hit = true; return undefined; });
      return;
    }
    if (n.type === 'Continue' || n.type === 'Break') { hit = true; return; }
    if (writesState(n, stateVars)) { hit = true; return; }
    for (const [k, v] of Object.entries(n)) if (k !== 'line' && k !== 'pos' && v && typeof v === 'object') visit(v);
  };
  visit(st);
  return hit;
}

function writesState(n, stateVars) {
  if (n.type === 'Assign') return n.targets.some((t) => t.type === 'Name' && stateVars.has(t.name));
  if (n.type === 'CompoundAssign') return n.target.type === 'Name' && stateVars.has(n.target.name);
  if (n.type === 'Local') return n.ids.some((id) => stateVars.has(id.name));
  return false;
}

/** Replace reads of state variables by their concrete values (the obfuscator may use the state as a constant in ordinary code). */
function substituteState(node, env) {
  const sub = (n) => {
    if (!n || typeof n !== 'object') return n;
    if (Array.isArray(n)) return n.map(sub);
    if (n.type === 'Name' && env.has(n.name)) return num(env.get(n.name));
    if (n.type === 'Func') return n;                                     // nested functions keep their own names (and their own machines)
    const copy = { ...n };
    for (const k of Object.keys(copy)) if (k !== 'line' && k !== 'pos' && copy[k] && typeof copy[k] === 'object') copy[k] = sub(copy[k]);
    return copy;
  };
  return sub(node);
}

/** Rename a leaf local throughout the leaf's remaining statements (not into nested scopes that redeclare it). */
function renameIn(node, from, to) {
  const visit = (n) => {
    if (!n || typeof n !== 'object') return n;
    if (Array.isArray(n)) return n.map(visit);
    if (n.type === 'Name' && n.name === from) return { ...n, name: to };
    if (n.type === 'Func' && n.params.some((p) => p.name === from)) return n;
    const copy = { ...n };
    for (const k of Object.keys(copy)) if (k !== 'line' && k !== 'pos' && copy[k] && typeof copy[k] === 'object') copy[k] = visit(copy[k]);
    return copy;
  };
  return visit(node);
}

/**
 * Lower a leaf's statements under a concrete state env.
 * @returns {Seq} { stmts, term } with term { kind: 'next', env } | { kind: 'branch', cond, t: Seq, f: Seq } | { kind: 'break' } | { kind: 'return', values }
 */
function lower(stmts, env, ctx) {
  const out = [];
  env = new Map(env);
  for (let i = 0; i < stmts.length; i++) {
    let st = stmts[i];
    if (st.type === 'Continue') return { stmts: out, term: { kind: 'next', env } };
    if (st.type === 'Break') return { stmts: out, term: { kind: 'break' } };
    if (st.type === 'Return') return { stmts: out, term: { kind: 'return', values: substituteState(st.values, env) } };
    if (st.type === 'Assign' && st.targets.some((t) => t.type === 'Name' && ctx.stateVars.has(t.name))) {
      // all values first (Lua evaluates the list before assigning)
      const vals = st.values.map((v) => evalNum(v, env, ctx.tables));
      const keepT = [];
      const keepV = [];
      const next = new Map(env);
      st.targets.forEach((t, k) => {
        if (t.type === 'Name' && ctx.stateVars.has(t.name)) {
          if (k >= st.values.length || vals[k] === undefined || !Number.isFinite(vals[k])) bail(`a write to the state variable ${t.name} is not computable`);
          next.set(t.name, vals[k]);
        } else { keepT.push(t); if (k < st.values.length) keepV.push(substituteState(st.values[k], env)); }
      });
      // values past the targets, or ones whose targets were state, are still evaluated by Lua: only constants may be dropped
      st.values.forEach((v, k) => { if (k >= st.targets.length && !readsOnly(v, ctx.stateVars, ctx.tables)) bail('a state write carries an extra value with effects'); });
      if (keepT.length) out.push({ ...st, targets: keepT, values: keepV });
      env = next;
      continue;
    }
    if (st.type === 'CompoundAssign' && st.target.type === 'Name' && ctx.stateVars.has(st.target.name)) {
      const v = evalNum({ type: 'Binary', op: st.op, left: st.target, right: st.value }, env, ctx.tables);
      if (v === undefined) bail('a compound write to the state is not computable');
      env.set(st.target.name, v);
      continue;
    }
    if (st.type === 'Local' && st.ids.some((id) => ctx.stateVars.has(id.name))) bail('a leaf redeclares a state variable');
    if (st.type === 'If' && isControl(st, ctx.stateVars)) {
      const rest = stmts.slice(i + 1);
      const [first, ...more] = st.clauses;
      const elseBody = more.length ? [{ type: 'If', clauses: more, orelse: st.orelse, line: st.line }] : (st.orelse || []);
      const truth = evalTruth(first.cond, env, ctx.tables, ctx.stateVars);
      if (truth === true) return prepend(out, lower([...first.body, ...rest], env, ctx));
      if (truth === false) return prepend(out, lower([...elseBody, ...rest], env, ctx));
      if (++ctx.splits > 20000) bail('a leaf splits into too many paths');
      return { stmts: out, term: { kind: 'branch', cond: substituteState(first.cond, env), t: lower([...first.body, ...rest], env, ctx), f: lower([...elseBody, ...rest], env, ctx) } };
    }
    if (st.type === 'Do' && isControl(st, ctx.stateVars)) { stmts = [...stmts.slice(0, i), ...st.body, ...stmts.slice(i + 1)]; i--; continue; }
    if (isControl(st, ctx.stateVars)) bail(`a ${st.type} in a leaf changes the state or leaves the loop from inside it`);
    // a leaf local: give it a fresh name when the name is used anywhere else in the function
    if ((st.type === 'Local' || st.type === 'LocalFunction') && ctx.renameLocals) {
      const ids = st.type === 'Local' ? st.ids : [st.id];
      let rest = stmts.slice(i + 1);
      let cur = st;
      for (const id of ids) {
        if ((ctx.nameUses.get(id.name) || 0) <= (ctx.leafUses.get(id.name) || 0)) continue;   // used only inside this leaf: nothing to capture
        if (ctx.stateVars.has(id.name)) bail('a leaf redeclares a state variable');
        let fresh = `${id.name}_${ctx.nextLocal++}`;
        while (ctx.nameUses.has(fresh)) fresh = `${id.name}_${ctx.nextLocal++}`;
        cur = cur.type === 'Local' ? { ...cur, ids: cur.ids.map((x) => (x.name === id.name ? { ...x, name: fresh } : x)) } : { ...cur, id: { ...cur.id, name: fresh }, func: renameIn(cur.func, id.name, fresh) };
        rest = renameIn(rest, id.name, fresh);
      }
      stmts = [...stmts.slice(0, i), cur, ...rest];
      st = cur;
    }
    out.push(substituteState(st, env));
  }
  return { stmts: out, term: { kind: 'next', env } };
}

const prepend = (stmts, seq) => ({ stmts: [...stmts, ...seq.stmts], term: seq.term });

// ---- one machine ----------------------------------------------------------------------------------------------------------------------

const keyOf = (env, order) => order.map((v) => env.get(v)).join(',');

/**
 * Unflatten the machine at body[i] of a function body. Returns the new statements for body[0..i] (the initial state writes are taken out) or bails.
 */
function unflattenAt(body, i, m, tables, ctx) {
  const { loop, S, tree, checks } = m;
  const initStmts = body.slice(0, i);
  const stateVars = stateVariables(tree, S, initStmts, tables);
  ctx.stateVars = stateVars;
  const order = [...stateVars].sort();

  // the start: the statements before the loop that write the state, evaluated in order
  const env = new Map();
  const head = [];
  for (const st of initStmts) {
    if (st.type === 'Assign' && st.targets.some((t) => t.type === 'Name' && stateVars.has(t.name))) {
      const vals = st.values.map((v) => evalNum(v, env, tables));
      const keepT = [];
      const keepV = [];
      st.targets.forEach((t, k) => {
        if (t.type === 'Name' && stateVars.has(t.name)) {
          if (vals[k] === undefined) bail(`the start of the state variable ${t.name} is not computable`);
          env.set(t.name, vals[k]);
        } else { keepT.push(t); if (k < st.values.length) keepV.push(st.values[k]); }
      });
      if (keepT.length) head.push({ ...st, targets: keepT, values: keepV });
      continue;
    }
    if (st.type === 'Local' && st.ids.some((id) => stateVars.has(id.name))) {
      const ids = [];
      const values = [];
      st.ids.forEach((id, k) => {
        if (stateVars.has(id.name)) {
          if (k < st.values.length) { const v = evalNum(st.values[k], env, tables); if (v === undefined) bail(`the start of ${id.name} is not computable`); env.set(id.name, v); }
        } else { ids.push(id); if (k < st.values.length) values.push(st.values[k]); }
      });
      if (ids.length) head.push({ ...st, ids, values: values.length > ids.length ? values.slice(0, ids.length) : values });
      continue;
    }
    if (isControlRead(st, stateVars)) bail('a statement before the loop reads the state');
    head.push(st);
  }
  for (const v of stateVars) if (!env.has(v)) bail(`the state variable ${v} has no start value`);
  walk(loop, (n) => {
    if (n.type !== 'Func') return undefined;
    walk(n.body, (x) => { if (x.type === 'Name' && stateVars.has(x.name)) bail(`a function inside the machine reads the state variable ${x.name}`); return undefined; });
    return false;
  });

  const loopTest = (e) => {
    // Repeat: the until-condition, after an iteration. While: the while-condition, before one.
    const t = evalTruth(loop.cond, e, tables, stateVars);
    if (t === null) bail('the loop condition depends on more than the state');
    return t;
  };
  const EXIT = '__exit__';
  const blocks = new Map();
  const queue = [];
  let synthetic = 0;
  const nodeFor = (e) => {
    const k = keyOf(e, order);
    if (!blocks.has(k) && !queue.some((q) => q.k === k)) queue.push({ k, env: new Map(e) });
    return k;
  };
  // after an iteration ends with this env: leave the loop or start the next iteration
  const afterIteration = (e) => {
    if (loop.type === 'Repeat') return loopTest(e) ? EXIT : nodeFor(e);
    return loopTest(e) ? nodeFor(e) : EXIT;
  };
  const emit = (seq) => {
    const id = `s${synthetic++}`;
    const block = { stmts: seq.stmts, term: null };
    blocks.set(id, block);
    const t = seq.term;
    if (t.kind === 'next') block.term = { kind: 'goto', to: afterIteration(t.env) };
    else if (t.kind === 'break') block.term = { kind: 'goto', to: EXIT };
    else if (t.kind === 'return') block.term = { kind: 'return', values: t.values && t.values.length ? t.values : null };
    else block.term = { kind: 'branch', cond: t.cond, t: emit(t.t), f: emit(t.f) };
    return id;
  };

  let entry;
  if (loop.type === 'While' && !loopTest(env)) entry = EXIT;
  else entry = nodeFor(env);
  let guard = 0;
  while (queue.length) {
    const { k, env: e } = queue.shift();
    if (blocks.has(k)) continue;
    if (++guard > ctx.maxStates) bail(`more than ${ctx.maxStates} states`);
    blocks.set(k, { stmts: [], term: { kind: 'exit' } });               // reserve: a state may lead back to itself
    const s = e.get(S);
    const check = checks.find((c) => holds(c.op, s, c.k));
    if (check) {
      blocks.set(k, check.kind === 'break' ? { stmts: [], term: { kind: 'goto', to: EXIT } } : { stmts: [], term: { kind: 'return', values: check.values.length ? check.values : null } });
      continue;
    }
    const leaf = leafFor(tree, S, s);
    ctx.leafUses = new Map();
    walk({ type: 'Do', body: leaf }, (n) => { if (n.type === 'Name' || n.type === 'Id') ctx.leafUses.set(n.name, (ctx.leafUses.get(n.name) || 0) + 1); return undefined; });
    const seq = lower(leaf, e, ctx);
    const id = emit(seq);
    blocks.set(k, { stmts: [], term: { kind: 'goto', to: id } });
  }

  // after the loop: the rest of the function body
  const tail = body.slice(i + 1);
  for (const st of tail) if (isControlRead(st, stateVars)) bail('a statement after the loop reads the state');
  const last = tail[tail.length - 1];
  if (last && last.type === 'Return') blocks.set(EXIT, { stmts: tail.slice(0, -1), term: { kind: 'return', values: last.values.length ? last.values : null } });
  else blocks.set(EXIT, { stmts: tail, term: { kind: 'exit' } });

  const { entry: e2 } = optimizeCfg(blocks, entry);
  let structured;
  try {
    structured = structure(blocks, e2, { negate, makeReturn: (values) => ({ type: 'Return', values: values || [] }) });
  } catch (err) {
    if (err instanceof CfgError) bail(`the state graph cannot be structured: ${err.message}`);
    throw err;
  }
  return { body: [...head, ...structured], states: guard };
}

function isControlRead(st, stateVars) {
  let hit = false;
  walk(st, (n) => { if (n.type === 'Func') return false; if (n.type === 'Name' && stateVars.has(n.name)) hit = true; return undefined; });
  return hit;
}

// ---- driver ---------------------------------------------------------------------------------------------------------------------------

/**
 * Unflatten every computed-state machine of the chunk (innermost functions first). A machine that is not understood is left as it was and
 * its reason recorded.
 * @param {object} chunk
 * @param {{maxStates?: number, renameLocals?: boolean}} [options]
 * @returns {{changed: number, machines: number, states: number, notUnderstood: string[]}}
 */
export function unflattenComputedState(chunk, options = {}) {
  const tables = constantTables(chunk);
  const funcs = [];
  walk(chunk, (n) => { if (n.type === 'Func') funcs.push(n); return undefined; });
  funcs.reverse();                                                       // innermost first: a leaf then holds already-readable functions
  const bodies = [...funcs.map((f) => ({ owner: f, key: 'body' })), { owner: chunk, key: 'body' }];
  let machines = 0;
  let states = 0;
  const notUnderstood = [];
  let nextLocal = 1;
  for (const b of bodies) {
    let body = b.owner[b.key];
    for (let i = 0; i < body.length; i++) {
      const m = machineAt(body, i);
      if (!m) continue;
      const nameUses = new Map();
      walk({ type: 'Do', body }, (n) => { if (n.type === 'Name' || n.type === 'Id') nameUses.set(n.name, (nameUses.get(n.name) || 0) + 1); return undefined; });
      const ctx = { tables, stateVars: null, splits: 0, maxStates: options.maxStates || 20000, renameLocals: options.renameLocals !== false, nameUses, leafUses: new Map(), nextLocal };
      try {
        const r = unflattenAt(body, i, m, tables, ctx);
        nextLocal = ctx.nextLocal;
        const after = body.slice(i + 1);
        // unflattenAt folded the statements after the loop into its exit block
        void after;
        body = r.body;
        b.owner[b.key] = body;
        machines++;
        states += r.states;
        i = -1;                                                           // the body changed: look again from the top
      } catch (err) {
        if (!(err instanceof StateCffBail)) throw err;
        notUnderstood.push(err.message);
      }
    }
  }
  return { changed: machines, machines, states, notUnderstood };
}
