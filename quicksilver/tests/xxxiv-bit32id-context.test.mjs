// Prompt XXXIV: parent-context-aware bit32 identity simplification (KNOWN-ISSUES #119, src/passes/bit32id.js).
//
// A wrapper that reduces to a bare operand may not be replaced where it stands (a bare variable need not be a uint32), but it may when the call
// around it coerces that operand to uint32 itself. Luau's source (VM/src/lbitlib.cpp) says which positions coerce; this file pins both directions:
// the rewrites that become possible, and the positions where the wrapper must stay (a shift count, an arithmetic parent, a plain call).
//
// Every positive case is also checked against an independent reference — the project's Lua sandbox, Luau dialect — on negative, boundary and
// above-2^32 inputs, so the test does not rely on the pass's own evaluator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/core/parser.js';
import { print } from '../src/core/printer.js';
import { simplifyBit32Identities } from '../src/passes/bit32id.js';
import { runSource } from '../src/sandbox/sandbox.js';

const simp = (expr) => {
  const ast = parse(`return ${expr}`);
  const n = simplifyBit32Identities(ast);
  return { n, out: print(ast).trim().replace(/^return\s+/, '') };
};

const VECTORS = [[0, 0, 0], [1, 2, 3], [255, 256, 65535], [4294967295, 1, 2], [4294967296, 4294967297, 5], [-1, -2, -3], [2147483648, 2147483647, 0], [123456789, 987654321, 42], [305419896, 4026531840, 85]];
function run(expr, a, b, c) {
  const r = runSource(`local a, b, c = ${a}, ${b}, ${c}\nprint(${expr})`, { dialect: 'luau', fuel: 5_000_000 });
  assert.ok(r.ok, `sandbox error for ${expr}: ${JSON.stringify(r.error && (r.error.message || r.error))}`);
  return r.output;
}
/** Simplify, expect the exact result, and check the original and the result print the same on every input vector. */
function rewrites(expr, expected) {
  const { out } = simp(expr);
  assert.equal(out, expected, `${expr}  ->  ${out}`);
  for (const [a, b, c] of VECTORS) assert.equal(run(out, a, b, c), run(expr, a, b, c), `a=${a} b=${b} c=${c}: ${expr}  vs  ${out}`);
}
/** The expression must come back unchanged (and the pass must report no change). */
function stays(expr) {
  const { n, out } = simp(expr);
  assert.equal(n, 0, `${expr} was changed to ${out}`);
}

// --- the case KNOWN-ISSUES #119 named ---------------------------------------------------------------------------------------------------------

test('#119: nested identity wrappers whose inner results are bare operands now reduce (the whole expression is 0)', () => {
  rewrites('bit32.bxor(bit32.bor(a, 0), bit32.band(a, 4294967295))', '0');
});

// --- operands of a call that coerces every operand --------------------------------------------------------------------------------------------

test('a wrapper that is an operand of band/bor/bxor is replaced by its bare operand', () => {
  rewrites('bit32.band(bit32.bor(a, 0), 255)', 'bit32.band(a, 255)');
  rewrites('bit32.bxor(b, bit32.band(a, a, 4294967295))', 'bit32.bxor(b, a)');
  rewrites('bit32.bor(bit32.bxor(a, 0), bit32.bxor(b, 0))', 'bit32.bor(a, b)');
});

test('three deep: each level is resolved by the one around it', () => {
  rewrites('bit32.band(bit32.bor(bit32.bxor(a, 0), 0), bit32.bnot(bit32.bnot(b)))', 'bit32.band(a, b)');
});

test('bnot coerces its operand too', () => {
  rewrites('bit32.bnot(bit32.bor(a, 0))', 'bit32.bnot(a)');
});

// --- positions that coerce, and the ones that do not -------------------------------------------------------------------------------------------

test('shifts and rotates coerce their first operand only: the wrapper goes there, and stays in the count', () => {
  rewrites('bit32.lshift(bit32.bor(a, 0), 3)', 'bit32.lshift(a, 3)');
  rewrites('bit32.rshift(bit32.band(a, 4294967295), 4)', 'bit32.rshift(a, 4)');
  rewrites('bit32.lrotate(bit32.bxor(a, 0), 5)', 'bit32.lrotate(a, 5)');
  // the second operand is a count read with luaL_checkinteger, not a uint32: lifting the wrapper there would change what is shifted by
  stays('bit32.lshift(a, bit32.bor(b, 0))');
  stays('bit32.rshift(a, bit32.band(b, 4294967295))');
});

test('replace coerces its first two operands, not the field and width', () => {
  rewrites('bit32.replace(bit32.bor(a, 0), bit32.bor(b, 0), 4, 8)', 'bit32.replace(a, b, 4, 8)');
  stays('bit32.replace(a, b, bit32.bor(c, 0), 8)');
  stays('bit32.replace(a, b, 4, bit32.bor(c, 0))');
});

test('extract and countlz coerce their first operand', () => {
  rewrites('bit32.extract(bit32.bor(a, 0), 4, 8)', 'bit32.extract(a, 4, 8)');
  rewrites('bit32.countlz(bit32.band(a, 4294967295))', 'bit32.countlz(a)');
});

// --- contexts that do NOT re-coerce: nothing may change ---------------------------------------------------------------------------------------

test('a parent that is not a coercing bit32 call keeps the wrapper (the wrapper is what makes the value a uint32)', () => {
  stays('bit32.bor(a, 0) + 1');                    // arithmetic parent
  stays('bit32.band(a, a, 4294967295)');           // top level: a bare `a` could be negative or >= 2^32
  stays('tostring(bit32.bor(a, 0))');              // an ordinary call
  stays('{ bit32.bor(a, 0) }');                    // a table constructor
  stays('bit32.bor(a, 0) == a');                   // a comparison
});

test('an impure operand is never touched, whatever its parent', () => {
  stays('bit32.band(bit32.bor(f(), 0), 255)');
  stays('bit32.band(bit32.bor(t.x, 0), 255)');
});

test('rewrites the pass already made keep working, and clean code is left alone', () => {
  rewrites('bit32.band(bit32.bxor(bit32.bxor(a, b), 0), 4294967295)', 'bit32.bxor(a, b)');
  stays('bit32.bxor(a, b)');
  stays('bit32.lshift(a, 3)');
});

test('the pass is idempotent: running it again changes nothing', () => {
  const ast = parse('return bit32.band(bit32.bor(bit32.bxor(a, 0), 0), bit32.bnot(bit32.bnot(b)))');
  simplifyBit32Identities(ast);
  assert.equal(simplifyBit32Identities(ast), 0);
});
