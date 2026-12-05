// Luraph v15 inner-VM lifter (src/recover/luraph-v15-vm.js) and the scoping pass it uses (src/recover/scope-locals.js).
//
// The authorised Luraph samples are git-ignored, so the always-on cases exercise the parts that do not need one: declaring lifted
// variables where they are used (Lua's 200-local limit), spilling the overflow into a table, and writing a cycle with several
// entries as a local state machine. A guarded case lifts the real v15.2 sample when it is present (decoder emulation only: the
// sandbox runs the file's decoders and is stopped at the interpreter; the VM loop is never run).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parse } from '../src/core/parser.js';
import { print } from '../src/core/printer.js';
import { structure } from '../src/decompile/cfg.js';
import { scopeLocals, spillLocals, maxNestedLocals } from '../src/recover/scope-locals.js';
import { collapseMultiEntry, liftLuraphV15 } from '../src/recover/luraph-v15-vm.js';
import { foldPass } from '../src/passes/fold.js';

const own = (n) => /^t0_\d+$/.test(n);

test('scopeLocals: a value written and read inside one branch becomes a local of that branch', () => {
  const ast = parse('while true do\n if s == 1 then t0_2 = f() g(t0_2) s = 2 else g(t0_3) break end\nend');
  const head = scopeLocals(ast.body, own);
  const out = print(ast);
  assert.match(out, /local t0_2 = f\(\)/);
  assert.deepEqual(head, ['t0_3'], 'a name read where nothing in the same block wrote it stays at the head');
});

test('scopeLocals: a value carried from one loop iteration to the next is not moved into the loop', () => {
  const ast = parse('while c do\n if a then use(t0_1) end\n t0_1 = 1\nend');
  const head = scopeLocals(ast.body, own);
  assert.deepEqual(head, ['t0_1']);
  assert.doesNotMatch(print(ast), /local t0_1/);
});

test('scopeLocals: the first mention must be a plain write, otherwise the declaration is hoisted', () => {
  const ast = parse('if x then\n t0_1 = t0_1 + 1\n g(t0_1)\nend');
  assert.deepEqual(scopeLocals(ast.body, own), ['t0_1'], '`t = t + 1` reads the name first');
});

test('spillLocals: past the limit the least used names become fields of one table, and the code still parses', () => {
  const names = Array.from({ length: 300 }, (_, i) => `t0_${i + 1}`);
  const src = names.map((n, i) => `${n} = ${i}`).join('\n') + '\nprint(t0_1, t0_1, t0_2)';
  const ast = parse(src);
  const sp = spillLocals(ast.body, names, 'spill0');
  assert.ok(sp.keep.length + maxNestedLocals(ast.body) < 200, 'fewer than 200 active locals');
  assert.equal(sp.keep.length + sp.spilled.length, 300);
  assert.ok(sp.keep.includes('t0_1') && sp.keep.includes('t0_2'), 'the most used names stay locals');
  const text = print(ast);
  assert.match(text, /spill0\.t0_300 = 299/);
  parse(text);
});

test('collapseMultiEntry: a cycle entered at two blocks becomes one local dispatch loop, and the graph structures', () => {
  const N = (n) => ({ type: 'Name', name: n });
  const call = (f) => ({ type: 'CallStmt', call: { type: 'Call', fn: N(f), args: [] } });
  const blocks = new Map([
    ['E', { stmts: [call('e')], term: { kind: 'branch', cond: N('p'), t: 'A', f: 'B' } }],
    ['A', { stmts: [call('a')], term: { kind: 'branch', cond: N('q'), t: 'B', f: 'X' } }],
    ['B', { stmts: [call('b')], term: { kind: 'goto', to: 'A' } }],
    ['X', { stmts: [call('x')], term: { kind: 'return', values: [] } }],
  ]);
  let k = 0;
  const c = collapseMultiEntry(blocks, 'E', () => `state0_${++k}`);
  assert.equal(c.collapsed, 1);
  assert.equal(c.blocks, 2, 'the two blocks of the cycle');
  const body = structure(blocks, c.entry, { negate: (x) => ({ type: 'Unary', op: 'not', arg: x }), makeReturn: (values) => ({ type: 'Return', values: values || [] }) });
  const text = print({ type: 'Chunk', body });
  assert.match(text, /while true do/);
  assert.match(text, /state0_1 == 1/);
  assert.match(text, /a\(\)/); assert.match(text, /b\(\)/); assert.match(text, /x\(\)/);
  parse(text);
});

test('fold: a pure call statement that folds to a constant is removed, not left as a bare constant (lifted VM code has many)', () => {
  const ast = parse('tonumber(0.02644301172572283)\ntostring(1)\nprint(tonumber("3"))');
  foldPass(ast);
  const text = print(ast);
  parse(text);
  assert.equal(text.trim(), 'print(3)');
});

const SAMPLE = new URL('../local/test8b/message-7.lua', import.meta.url);
test('Luraph v15.2 sample (guarded): the VM functions lift, parse, and mark what it could not recover', { skip: !fs.existsSync(SAMPLE) && 'the authorised sample is not present', timeout: 600000 }, async () => {
  const sandbox = await import('../src/sandbox/sandbox.js');
  const interp = await import('../src/sandbox/interp.js');
  const value = await import('../src/sandbox/value.js');
  const sb = { createMachine: sandbox.createMachine, compileSource: interp.compileSource, callValue: interp.callValue, index: interp.index, interp, value };
  const r = liftLuraphV15(fs.readFileSync(SAMPLE, 'latin1'), sb, {});
  assert.equal(r.ok, true, r.blockers.join('; '));
  assert.ok(r.functions > 1 && r.stats.closures > 0, 'closures the main function creates are lifted too');
  assert.ok(r.stats.pcsReached > 0 && r.stats.pcsReached <= r.stats.codeLength, 'coverage is reported');
  const text = print(r.chunk);
  const ast = parse(text, { dialect: 'luau' });
  const head = ast.body.filter((s) => s.type === 'Local' && !s.values.length).reduce((a, s) => a + s.ids.length, 0);
  assert.ok(head < 200, `head locals ${head}`);
  // honesty: every stop is written as an explicit error and listed
  const stops = (text.match(/LURAPH_UNRECOVERED/g) || []).length;
  assert.ok(stops > 0 && r.incomplete.some((x) => /not recovered/.test(x)));
  assert.match(text, /LURAPH_INCOMPLETE/);
});
