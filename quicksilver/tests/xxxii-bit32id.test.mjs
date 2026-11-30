// Prompt XXXII: bit32 identity simplification (src/passes/bit32id.js).
//
// The MBA pass recovers the operation; this pass removes the neutral-element / involution wrappers obfuscators leave around it. Every rewrite
// is additionally checked here against an *independent* reference — the project's Lua sandbox — on concrete inputs, so the test does not rely
// on the pass's own internal verifier. A rewrite is accepted by the test only when the original and simplified programs print the same thing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/core/parser.js';
import { print } from '../src/core/printer.js';
import { simplifyBit32Identities, simplifyCall, inPureFragment } from '../src/passes/bit32id.js';
import { runSource } from '../src/sandbox/sandbox.js';

const simp = (src) => { const ast = parse(src); const n = simplifyBit32Identities(ast); return { n, code: print(ast).trim() }; };

// Run a program with concrete values for a,b,c and return its printed output (independent reference).
function out(exprSrc, a, b, c) {
  const prog = `local a, b, c = ${a}, ${b}, ${c}\nprint(${exprSrc})`;
  const r = runSource(prog, { dialect: 'luau', fuel: 5_000_000 });
  assert.ok(r.ok, `sandbox error for: ${exprSrc} -> ${JSON.stringify(r.error && (r.error.message || r.error))}`);
  return r.output;
}

// For an expression, assert the simplified form prints identically to the original across a battery of inputs.
function sameBehaviour(exprSrc) {
  const { code } = simp(`return ${exprSrc}`);
  const simplified = code.replace(/^return\s+/, '');
  const inputs = [[0, 0, 0], [1, 2, 3], [255, 256, 65535], [4294967295, 1, 2], [-1, -2, -3], [123456789, 987654321, 42], [2147483648, 2147483647, 0]];
  for (const [a, b, c] of inputs) assert.equal(out(simplified, a, b, c), out(exprSrc, a, b, c), `mismatch on a=${a} b=${b} c=${c} for ${exprSrc} -> ${simplified}`);
  return simplified;
}

test('xor/or with 0 and mask with 0xFFFFFFFF around a real op collapse to the op', () => {
  const s = sameBehaviour('bit32.band(bit32.bxor(bit32.bxor(a, b), 0), 4294967295)');
  assert.equal(s, 'bit32.bxor(a, b)');
});

test('an all-zero band and a self-xor fold to 0', () => {
  const s = sameBehaviour('bit32.bor(bit32.band(a, 0), bit32.bxor(c, c))');
  assert.equal(s, '0');
});

test('double bnot is removed', () => {
  const s = sameBehaviour('bit32.bnot(bit32.bnot(bit32.band(a, b)))');
  assert.equal(s, 'bit32.band(a, b)');
});

test('neutral 0 operands are dropped from bxor', () => {
  const s = sameBehaviour('bit32.bxor(a, 0, b, 0)');
  assert.equal(s, 'bit32.bxor(a, b)');
});

test('or with the all-ones mask is the unsigned constant 0xFFFFFFFF', () => {
  const s = sameBehaviour('bit32.bor(a, 4294967295)');
  assert.equal(s, '4294967295');            // not -1: bit32 returns an unsigned value
});

test('a constant-only bit32 expression folds to its unsigned value', () => {
  const s = sameBehaviour('bit32.bxor(bit32.band(4660, 255), 48)');
  assert.match(s, /^\d+$/);
});

// --- soundness refusals ------------------------------------------------------------------------------------------------------------------

test('a bare variable is never lifted out of its bit32 coercion', () => {
  // bit32.band(a, a, 0xFFFFFFFF) == coerce(a), which differs from bare `a` when a is negative or >= 2^32; the pass must leave it.
  const { n, code } = simp('local q = bit32.band(a, a, 4294967295)');
  assert.equal(n, 0);
  assert.equal(code, 'local q = bit32.band(a, a, 4294967295)');
});

test('an impure operand (a call) is never simplified away', () => {
  const { n } = simp('local x = bit32.band(f(), 0)');
  assert.equal(n, 0);                        // dropping f() could remove a side effect
});

test('already-clean bitwise code is left unchanged', () => {
  const { n, code } = simp('local k = bit32.bxor(a, b)');
  assert.equal(n, 0);
  assert.equal(code, 'local k = bit32.bxor(a, b)');
});

test('the pure-fragment predicate excludes non-bit32 constructs', () => {
  const vars = new Set();
  assert.equal(inPureFragment(parse('return bit32.bxor(a, b)').body[0].values[0], vars), true);
  assert.equal(inPureFragment(parse('return bit32.bxor(a, f())').body[0].values[0], new Set()), false);
  assert.equal(inPureFragment(parse('return a / b').body[0].values[0], new Set()), false);
});

test('simplifyCall returns null when nothing reduces', () => {
  assert.equal(simplifyCall(parse('return bit32.bxor(a, b)').body[0].values[0]), null);
});
