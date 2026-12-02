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

/** reg[k] -> Name r_k throughout. */
function renameRegisters(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(renameRegisters);
  if (isReg(node)) return { type: 'Name', name: 'r' + node.key.value };
  const out = {};
  for (const k in node) out[k] = k === 'type' ? node[k] : renameRegisters(node[k]);
  return out;
}

function collectLocals(stmts) {
  const names = new Set();
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n.type === 'Name' && /^r\d+$/.test(n.name)) names.add(n.name);
    for (const k in n) if (k !== 'type') walk(n[k]);
  })(stmts);
  return [...names].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

/**
 * Produce developer-readable Lua for one lifted prototype.
 * @param {object[]} body  structured statement AST from liftPrototype(... { readable:true, constants }).body
 * @param {{params:number,vararg:number,nregs:number}} meta
 * @param {object} stats   liftPrototype stats (for the header)
 * @param {number} index   prototype index
 */
export function reconstructReadable(body, meta, stats, index = 0) {
  let stmts = renameRegisters(foldMethods(body));
  const usedNames = collectLocals(stmts);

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
