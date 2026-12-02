// IronBrew-1 readable-reconstruction layer.
//
// `liftPrototype(... { readable:true, constants })` already does the heavy lifting: it resolves constant-pool reads to
// literals and global names, folds `t["field"]` to `t.field`, drops interpreter bookkeeping, and runs a sound
// copy-propagation + dead-store elimination over the register CFG (so single-use temporaries fold into their uses and
// dead scratch writes disappear). Its `body` is structured Lua over a `reg[k]` register array.
//
// This layer finishes the job for human reading:
//   1. method-call folding: `obj.foo(obj, a)`  ->  `obj:foo(a)` (only when the receiver is side-effect-free);
//   2. the surviving registers become ordinary locals (reg[k] -> r_k), declared once at the top.
//
// Both transforms are semantics-preserving. Nothing is invented: identifiers come only from the constant pool the VM
// loads, and anything the lifter could not resolve is left exactly as it was.

import { print } from '../core/printer.js';

const CONTROL = new Set(['If', 'While', 'Repeat', 'NumFor', 'GenFor', 'Do']);
const isReg = (n) => n && n.type === 'Index' && n.obj && n.obj.type === 'Name' && n.obj.name === 'reg' && n.key && n.key.type === 'Number';

function hasCall(node) {
  let f = false;
  (function w(n) { if (f || !n || typeof n !== 'object') return; if (Array.isArray(n)) return n.forEach(w); if (n.type === 'Call' || n.type === 'MethodCall') { f = true; return; } for (const k in n) if (k !== 'type') w(n[k]); })(node);
  return f;
}

function sameExpr(a, b) {
  if (a === b) return true;
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === 'Name') return a.name === b.name;
  if (a.type === 'Number' || a.type === 'String') return a.value === b.value;
  if (a.type === 'Index') return sameExpr(a.obj, b.obj) && sameExpr(a.key, b.key) && !!a.dot === !!b.dot;
  return false;
}

/** Expression-level method-call fold: Call(Index(o,"m"), [o, ...rest]) -> MethodCall(o, "m", rest), when o is pure. */
function foldMethods(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(foldMethods);
  const out = {};
  for (const k in node) out[k] = k === 'type' ? node[k] : foldMethods(node[k]);
  if (out.type === 'Call' && out.fn && out.fn.type === 'Index' && out.fn.key && out.fn.key.type === 'String'
      && /^[A-Za-z_][A-Za-z0-9_]*$/.test(out.fn.key.value) && out.args.length >= 1
      && sameExpr(out.args[0], out.fn.obj) && !hasCall(out.fn.obj)) {
    return { type: 'MethodCall', obj: out.fn.obj, name: out.fn.key.value, args: out.args.slice(1) };
  }
  return out;
}

// Lower the leading letter (or leading uppercase acronym run) of an identifier: ScreenGui->screenGui, UIStroke->uiStroke.
function camelize(s) {
  s = String(s).replace(/[^A-Za-z0-9_]/g, '');
  if (!s) return '';
  const m = /^[A-Z]+/.exec(s);
  if (m && m[0].length > 1) { const run = m[0]; const keepLast = run.length < s.length; return run.slice(0, keepLast ? -1 : run.length).toLowerCase() + s.slice(keepLast ? run.length - 1 : run.length); }
  return s[0].toLowerCase() + s.slice(1);
}
const LUA_KW = new Set(['and','break','do','else','elseif','end','false','for','function','if','in','local','nil','not','or','repeat','return','then','true','until','while','game','workspace']);

// Roblox datatype globals whose .new(...) result is accurately named after the type.
const DATATYPES = new Set(['CFrame', 'Vector3', 'Vector2', 'UDim', 'UDim2', 'Color3', 'Rect', 'NumberRange', 'NumberSequence', 'ColorSequence', 'RotationCurveKey', 'FloatCurveKey', 'Region3', 'BrickColor', 'Ray', 'Path2DControlPoint']);

/**
 * Derive an evidence-based base name from an assigned expression, or null to leave it generic. Deliberately
 * conservative: only kinds that are *accurate regardless of how the register is later reused* (a boolean is a flag, a
 * number is n, Instance.new("Frame") is a frame, CFrame.new() is a cframe). Anything whose meaning depends on context
 * returns null, so the register stays a neutral v-name rather than carry a misleading identifier.
 */
function baseNameFromExpr(e) {
  if (!e) return null;
  if (e.type === 'True' || e.type === 'False') return 'flag';
  if (e.type === 'Binary' && ['==', '~=', '<', '>', '<=', '>=', 'and', 'or'].includes(e.op)) return 'flag';
  if (e.type === 'Unary' && e.op === 'not') return 'flag';
  if (e.type === 'Number') return 'n';
  // Instance.new("ClassName") -> className
  if (e.type === 'Call' && e.fn && e.fn.type === 'Index' && e.fn.obj && e.fn.obj.type === 'Name' && e.fn.obj.name === 'Instance'
      && e.fn.key && e.fn.key.value === 'new' && e.args[0] && e.args[0].type === 'String') return camelize(e.args[0].value);
  // KnownDatatype.new(...) -> datatype
  if (e.type === 'Call' && e.fn && e.fn.type === 'Index' && e.fn.obj && e.fn.obj.type === 'Name' && DATATYPES.has(e.fn.obj.name) && e.fn.key && e.fn.key.value === 'new') return camelize(e.fn.obj.name);
  return null;
}

/**
 * Rename register names (r\d+) to evidence-based locals derived from what each register is assigned. A register is
 * named only when its assignments agree on a kind; otherwise it stays a neutral vN. Names come from the recovered
 * values (class names, properties, boolean/number kinds) — never invented.
 */
function nameRegisters(stmts) {
  const assigns = new Map(); // regName -> [baseName|null,...]
  (function scan(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(scan); return; }
    if (n.type === 'Assign' && n.targets.length === 1 && isReg(n.targets[0])) {
      const name = 'r' + n.targets[0].key.value;
      const arr = assigns.get(name) || []; arr.push(baseNameFromExpr(n.values[0])); assigns.set(name, arr);
    }
    for (const k in n) if (k !== 'type') scan(n[k]);
  })(stmts);

  // choose a base per register: the majority non-null kind, else generic 'v'
  const order = [...assigns.keys()].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const rename = new Map(); const used = new Map();
  const uniq = (base) => { const c = (used.get(base) || 0) + 1; used.set(base, c); return c === 1 ? base : base + c; };
  for (const reg of order) {
    const kinds = assigns.get(reg).filter(Boolean);
    const distinct = new Set(kinds);
    // name only when every assignment agrees on one accurate kind (no SSA here, so a reused register stays generic)
    let base = (distinct.size === 1) ? [...distinct][0] : 'v';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(base) || LUA_KW.has(base)) base = 'v';
    rename.set(reg, uniq(base));
  }
  return rename;
}

/** reg[k] -> Name (evidence-based local) throughout, using the rename map; unmapped registers fall back to r_k. */
function renameRegisters(node, rename) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((x) => renameRegisters(x, rename));
  if (isReg(node)) { const r = 'r' + node.key.value; return { type: 'Name', name: rename.get(r) || r }; }
  const out = {};
  for (const k in node) out[k] = k === 'type' ? node[k] : renameRegisters(node[k], rename);
  return out;
}

/** Collect the local names actually present in the renamed tree, given the set of names the rename produced. */
function collectLocals(stmts, localNameSet) {
  const names = new Set();
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n.type === 'Name' && (localNameSet.has(n.name) || /^r\d+$/.test(n.name))) names.add(n.name);
    for (const k in n) if (k !== 'type') walk(n[k]);
  })(stmts);
  return [...names];
}

/**
 * Produce developer-readable Lua for one lifted prototype.
 * @param {object[]} body  structured statement AST from liftPrototype(... { readable:true, constants }).body
 * @param {{params:number,vararg:number,nregs:number}} meta
 * @param {object} stats   liftPrototype stats (for the header)
 * @param {number} index   prototype index
 */
export function reconstructReadable(body, meta, stats, index = 0) {
  let stmts = foldMethods(body);
  const rename = nameRegisters(stmts);
  stmts = renameRegisters(stmts, rename);
  const usedNames = collectLocals(stmts, new Set(rename.values()));

  const params = [];
  for (let p = 1; p <= (meta.params || 0); p++) params.push('a' + p);
  if (meta.vararg) params.push('...');

  const chunk = { type: 'Chunk', body: stmts };
  let rendered;
  try { rendered = print(chunk); } catch (e) { rendered = `  -- (printer error: ${e.message})`; }
  rendered = rendered.replace(/__ib1_note\((".*?")\)/g, (_, s) => `-- note: ${JSON.parse(s)}`);
  const indented = rendered.split('\n').map((l) => (l ? '  ' + l : l)).join('\n');

  const childNote = stats && stats.childProtos && stats.childProtos.length
    ? `  -- CLOSURE builds child prototype(s) [${stats.childProtos.join(', ')}] via __ib1_resolve_child: decrypted lazily by\n  -- the interpreter at run time, NOT statically recoverable from the sample (the original nested functions live there).`
    : '';

  // Residual VM helpers that survive where their semantics were not safely reduced — preserved, not guessed.
  const residual = [];
  if (/\bzh\(/.test(rendered) || /\bbm\(/.test(rendered)) residual.push('zh/bm/yu/yv = the VM\'s vararg / multi-return call machinery (packing args before a call)');
  if (/\breg\[/.test(rendered)) residual.push('reg[<expr>] = a register whose index is computed (left as a table access)');
  if (/\b(?:env|K|xj|xx|yb|yc|xz|upvalrefs)\[/.test(rendered)) residual.push('env[K[..]] / column reads = an operand a superinstruction reads from the next instruction, not statically resolvable here');
  const legend = residual.length ? `  -- Unresolved VM scaffolding preserved below (semantics not safely reducible):\n${residual.map((r) => '  --   ' + r).join('\n')}` : '';

  return [
    `local function proto_${index}(${params.join(', ')})`,
    childNote,
    legend,
    usedNames.length ? `  local ${usedNames.join(', ')}` : '',
    indented,
    'end',
  ].filter((x) => x !== '').join('\n');
}
