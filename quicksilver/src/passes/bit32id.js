// bit32 identity simplification: remove the no-op bitwise wrappers that obfuscators leave around real operations.
//
// Linear-MBA simplification (passes/mba.js) turns `(a + b) - 2 * bit32.band(a, b)` into `bit32.bxor(a, b)`, but obfuscators also wrap an
// operation in neutral elements and involutions that survive that pass, e.g.
//     bit32.band(bit32.bxor(bit32.bxor(a, b), 0), 0xFFFFFFFF)   ==   bit32.bxor(a, b)
// This pass collapses those: xor/or with 0, and with 0xFFFFFFFF, and/or/xor of a repeated operand, double bnot, single-argument band/bor/bxor,
// and a wholly-constant call.
//
// Soundness. A bit32 call node is simplified only when the *whole* node is within the pure bit32 fragment — variables, integer literals,
// unary minus, + - *, and bit32.band/bor/bxor/bnot. Every operator in that fragment is a pure, total function on integers, so dropping or
// replacing a sub-expression can neither remove a side effect nor change error behaviour, and the operands are reduced mod 2^32 by the
// surrounding bit32 call. Each candidate rewrite is then *verified* to agree with the original mod 2^32 on all 0/1 corner inputs and on a
// batch of random/edge inputs (exact BigInt evaluation). A rewrite is accepted only if it is verified and strictly smaller. Verification
// makes the pass safe by construction: a mistake in a structural rule is rejected rather than applied. Nothing is executed.

import { transform } from '../core/walk.js';

const M = 1n << 32n;
const MASK = M - 1n;
const norm = (v) => ((v % M) + M) % M;
const BIT = new Set(['band', 'bor', 'bxor', 'bnot']);
const unparen = (e) => (e && e.type === 'Paren' ? unparen(e.expr) : e);

function bitFn(e) {
  const x = unparen(e);
  if (!x || x.type !== 'Call' || !x.fn || x.fn.type !== 'Index') return null;
  const o = unparen(x.fn.obj);
  if (!o || o.type !== 'Name' || o.name !== 'bit32' || !x.fn.key || x.fn.key.type !== 'String') return null;
  return BIT.has(x.fn.key.value) ? x.fn.key.value : null;
}

/** Is `e` within the pure bit32 fragment? Collects variable names; caps distinct vars so corner enumeration stays small. */
function pure(e, vars) {
  const x = unparen(e);
  if (!x) return false;
  switch (x.type) {
    case 'Number': return Number.isInteger(x.value) && Math.abs(x.value) <= Number.MAX_SAFE_INTEGER;
    case 'Name': if (x.name === 'bit32') return false; vars.add(x.name); return vars.size <= 8;
    case 'Unary': return x.op === '-' && pure(x.arg, vars);
    case 'Binary': return (x.op === '+' || x.op === '-' || x.op === '*') && pure(x.left, vars) && pure(x.right, vars);
    case 'Call': { const f = bitFn(x); if (!f || !x.args.length || (f === 'bnot' && x.args.length !== 1)) return false; return x.args.every((a) => pure(a, vars)); }
    default: return false;
  }
}

function evaluate(e, env) {
  const x = unparen(e);
  switch (x.type) {
    case 'Number': return BigInt(x.value);
    case 'Name': return env.get(x.name);
    case 'Unary': return -evaluate(x.arg, env);
    case 'Binary': { const a = evaluate(x.left, env); const b = evaluate(x.right, env); return x.op === '+' ? a + b : x.op === '-' ? a - b : a * b; }
    case 'Call': {
      const f = bitFn(x);
      const args = x.args.map((a) => norm(evaluate(a, env)));
      if (f === 'bnot') return MASK - args[0];
      if (f === 'band') return args.reduce((p, q) => p & q, MASK);
      if (f === 'bor') return args.reduce((p, q) => p | q, 0n);
      return args.reduce((p, q) => p ^ q, 0n);
    }
    default: throw new Error(`bit32id: unexpected ${x.type}`);
  }
}

const name = (n) => ({ type: 'Name', name: n });
// bit32 functions always return an unsigned 32-bit value (0 .. 2^32-1). A constant that becomes a bare result must therefore be written
// unsigned, or the observed Lua value changes (e.g. 0xFFFFFFFF would otherwise print as -1). 2^32-1 < 2^53, so the Number is exact.
const numNode = (v) => { const n = norm(v); return { type: 'Number', value: Number(n), raw: String(n) }; };
const call = (f, args) => ({ type: 'Call', fn: { type: 'Index', obj: name('bit32'), key: { type: 'String', value: f }, dot: true }, args });

// a stable textual key for structural equality of two pure sub-expressions (so `bit32.bxor(x, x)` and duplicate operands are detected)
function key(e) {
  const x = unparen(e);
  switch (x.type) {
    case 'Number': return `#${x.value}`;
    case 'Name': return `$${x.name}`;
    case 'Unary': return `-(${key(x.arg)})`;
    case 'Binary': return `(${key(x.left)}${x.op}${key(x.right)})`;
    case 'Call': return `${bitFn(x)}(${x.args.map(key).join(',')})`;
    default: return `?${x.type}`;
  }
}
const litVal = (e) => { const x = unparen(e); if (x.type === 'Number' && Number.isInteger(x.value)) return norm(BigInt(x.value)); if (x.type === 'Unary' && x.op === '-' && unparen(x.arg).type === 'Number') return norm(-BigInt(unparen(x.arg).value)); return null; };
const nodeSize = (e) => { const x = unparen(e); let s = 1; if (x.type === 'Unary') s += nodeSize(x.arg); else if (x.type === 'Binary') s += nodeSize(x.left) + nodeSize(x.right); else if (x.type === 'Call') for (const a of x.args) s += nodeSize(a); return s; };

/** Structurally simplify a single bit32 call given its (already-simplified) arguments. Returns a candidate node or null. */
function simplifyCall(node) {
  const f = bitFn(node);
  if (!f) return null;
  let args = node.args.map(unparen);

  if (f === 'bnot') {
    // bnot(bnot(x)) -> x ; bnot(const) -> const
    const inner = args[0];
    if (bitFn(inner) === 'bnot' && inner.args.length === 1) return inner.args[0];
    const lv = litVal(inner); if (lv != null) return numNode(MASK - lv);
    return null;
  }

  // commutative, associative band/bor/bxor
  const ident = f === 'band' ? MASK : 0n;         // neutral element
  const annih = f === 'band' ? 0n : (f === 'bor' ? MASK : null); // absorbing element (bxor has none)
  // fold constant operands together and drop neutral ones
  let constAcc = null;
  const rest = [];
  for (const a of args) {
    const lv = litVal(a);
    if (lv != null) { constAcc = constAcc == null ? lv : (f === 'band' ? constAcc & lv : f === 'bor' ? constAcc | lv : constAcc ^ lv); }
    else rest.push(a);
  }
  // absorbing constant short-circuits the whole call
  if (annih != null && constAcc != null && constAcc === annih) return numNode(annih);
  // idempotence / self-cancellation among non-constant operands
  const seen = new Map();
  let out = [];
  for (const a of rest) {
    const k = key(a);
    if (f === 'bxor') { if (seen.get(k)) { out = out.filter((x) => key(x) !== k); seen.set(k, false); } else { seen.set(k, true); out.push(a); } }
    else { if (!seen.get(k)) { seen.set(k, true); out.push(a); } }      // band/bor idempotent: keep one
  }
  // re-add a surviving constant that is not the neutral element
  if (constAcc != null && constAcc !== ident) out.push(numNode(constAcc));
  if (out.length === 0) return numNode(f === 'band' ? MASK : 0n);        // empty band -> all-ones, empty bor/bxor -> 0
  if (out.length === 1) return out[0];                                   // single operand: the call is identity (operand is uint32 in-fragment)
  // only worth proposing if we actually reduced the operand count or folded constants
  if (out.length === args.length && constAcc == null) return null;
  return call(f, out);
}

function assignments(vars) { const out = []; for (let b = 0; b < 1 << vars.length; b++) out.push(new Map(vars.map((v, i) => [v, BigInt((b >> i) & 1)]))); return out; }
let seed = 0x1234567;
const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed; };
function randomInputs(vars, n = 128) {
  const edge = [0n, 1n, 2n, 3n, MASK, MASK - 1n, -1n, -2n, 1n << 31n, (1n << 31n) - 1n, 0x55555555n, 0xAAAAAAAAn, 123456789n];
  const out = [];
  for (let i = 0; i < n; i++) out.push(new Map(vars.map((v, k) => [v, i < edge.length ? edge[(i + k) % edge.length] : BigInt(rnd()) - (i % 4 === 0 ? (1n << 31n) : 0n)])));
  return out;
}
const agrees = (a, b, inputs) => inputs.every((env) => norm(evaluate(a, env)) === norm(evaluate(b, env)));

/**
 * Simplify bit32 identity residue in `ast`. Returns the number of verified rewrites.
 * Exported entry used by the pipeline.
 */
export function simplifyBit32Identities(ast, { budget = 600 } = {}) {
  let changed = 0;
  let tried = 0;
  transform(ast, {
    expr(e) {
      if (tried >= budget || !bitFn(e)) return undefined;
      const vars = new Set();
      if (!pure(e, vars)) return undefined;                   // whole node must be pure for the soundness argument
      tried++;
      const cand = simplifyCall(e);
      if (!cand) return undefined;
      // Soundness gate: a bit32 call returns an unsigned 32-bit value, so a replacement is accepted only when it is intrinsically uint32 —
      // another bit32 call, or an unsigned integer literal. A bare variable or arithmetic expression would lose the uint32 coercion the
      // original call applied (e.g. a free `a` could be negative or ≥ 2^32), so such a reduction is refused.
      if (!bitFn(cand) && unparen(cand).type !== 'Number') return undefined;
      if (nodeSize(cand) >= nodeSize(e)) return undefined;    // keep only genuine reductions
      const vlist = [...vars].sort();
      const tests = [...assignments(vlist.length <= 8 ? vlist : vlist.slice(0, 8)), ...randomInputs(vlist)];
      if (!agrees(e, cand, tests)) return undefined;          // safety net: reject any rewrite that is not provably equal here
      changed++;
      return cand;
    },
  });
  return changed;
}

// exported for tests
export { simplifyCall, pure as inPureFragment };
