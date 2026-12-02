// Test 11: the computed-state control-flow unflattener (src/recover/statecff.js) and the constant-propagation fix it exposed in cfg-opt.
// Each case obfuscates by hand into the flattened form Panda Kryptic / IronBrew-1 use (a state tuple driven by arithmetic over a constant
// table, a repeat/while dispatcher, in-leaf branches) and checks the unflattened program behaves identically on the sandbox, and that the
// dispatcher loop is gone.

import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/core/parser.js';
import { print } from '../src/core/printer.js';
import { runSource } from '../src/sandbox/sandbox.js';
import { unflattenComputedState, constantTables } from '../src/recover/statecff.js';

function roundtrip(src, { expectMachines = 1, dialect = 'luau' } = {}) {
  const before = runSource(src, { dialect, fuel: 5e6 });
  assert.equal(before.ok, true, `the original runs: ${before.error || before.kind || ''}`);
  const ast = parse(src);
  const r = unflattenComputedState(ast);
  const out = print(ast);
  assert.doesNotThrow(() => parse(out), 'the unflattened output parses');
  const after = runSource(out, { dialect, fuel: 5e6 });
  assert.equal(after.ok, true, `the unflattened program runs: ${after.error || after.kind || ''}`);
  assert.equal(after.output, before.output, 'behaviour is identical');
  if (expectMachines != null) assert.equal(r.machines, expectMachines, `unflattened ${expectMachines} machine(s), got ${r.machines} (${r.notUnderstood.join('; ')})`);
  return { r, out, output: after.output };
}

test('statecff: a single-state while dispatcher with an in-leaf branch', () => {
  const src = `
local K = {13, 22, 12, 1588}
local function f(n)
  local s, i, a, b
  b = 0
  a, b = (K[1] - b) - 3, ((b + 7)) % 4096
  repeat
    if a == 9999 then break end
    if a >= 20 then
      if a == 20 then
        if i <= n then a, b = (b + K[2]), (b % 4096) continue else a, b = K[4], b continue end
      elseif a == 30 then
        if i % 2 == 0 then s = s + i else s = s - 1 end
        local t = i * 2
        s += t
        i += 1
        a, b = (b + K[3]), b
        continue
      else a = 9999 end
    else
      if a == 10 then s = 0 i = 1 a, b = b + 13, (b + 1) % 4096 continue else a = 9999 end
    end
  until a == 1588
  return s
end
local out = {}
for n = 0, 6 do out[#out + 1] = tostring(f(n)) end
print(table.concat(out, ","))`;
  const { output } = roundtrip(src);
  assert.equal(output.trim(), '0,1,7,12,24,33,51');
});

test('statecff: the dispatcher loop and the state variable are gone from the output', () => {
  const src = `
local K = {5, 10, 99}
local function g(x)
  local st = K[1] - 5 + 5
  while st ~= 99 do
    if st == 5 then x = x + 1 st = K[2] - 0
    elseif st == 10 then x = x * 2 st = K[3]
    else st = 99 end
  end
  return x
end
print(g(3), g(10))`;
  const { out, output } = roundtrip(src);
  assert.equal(output.trim(), '8\t22');
  const body = out.slice(out.indexOf('function g'), out.indexOf('print('));
  assert.doesNotMatch(body, /\bwhile\b|\brepeat\b/, 'no dispatcher loop remains');
  assert.doesNotMatch(body, /\bst\b/, 'the state variable is gone');
});

test('statecff: a tuple state (two variables) driven by table arithmetic', () => {
  const src = `
local K = {100, 3, 200, 10}
local function h(n)
  local acc = 0
  local c, d
  c, d = K[1] - 100, K[4] - 10
  repeat
    if c == 0 then acc = acc + d c = c + 3
    elseif c == 3 then if n <= 0 then c = K[3] else acc = acc + n n = n - 1 c = K[1] - 100 d = d + 1 end
    else c = K[3] end
  until c == 200
  return acc
end
print(h(0) .. "," .. h(1) .. "," .. h(5))`;
  const { output } = roundtrip(src);
  // traced by hand: c0 adds d(=10) once per pass to acc; c3 (n>0) adds n, decrements n, bumps d, returns to c0
  assert.equal(output.trim(), '0,2,30');
});

test('statecff: a leaf local whose name is reused elsewhere is renamed, not captured', () => {
  const src = `
local K = {1, 2, 99}
local shared = 1000
local function f()
  local total = 0
  local st = K[1] - 1 + 1
  while st ~= 99 do
    if st == 1 then local shared = 5 total = total + shared st = K[2]
    else st = 99 end
  end
  return total + shared
end
print(f())`;
  const { output } = roundtrip(src);
  assert.equal(output.trim(), '1005');
});

test('statecff: nested flattened functions are both unflattened (innermost first)', () => {
  const src = `
local K = {0, 99}
local function outer(a)
  local function inner(b)
    local st = K[1]
    local r = 0
    while st ~= 99 do
      if st == 0 then r = b + 1 st = K[2] else st = 99 end
    end
    return r
  end
  local st2 = K[1]
  local acc = 0
  while st2 ~= 99 do
    if st2 == 0 then acc = inner(a) + inner(a + 10) st2 = K[2] else st2 = 99 end
  end
  return acc
end
print(outer(5))`;
  const { output } = roundtrip(src, { expectMachines: 2 });
  assert.equal(output.trim(), '22');
});

test('statecff: a machine it cannot follow is left exactly as it was', () => {
  // the state is written from a call result, which is not computable: bail, change nothing
  const src = `
local function f(g)
  local st = 0
  while st ~= 99 do
    if st == 0 then st = g() else st = 99 end
  end
  return st
end
return f`;
  const ast = parse(src);
  const before = print(ast);
  const r = unflattenComputedState(ast);
  assert.equal(r.machines, 0);
  assert.ok(r.notUnderstood.length >= 1);
  assert.equal(print(ast), before, 'the function is unchanged');
});

test('constantTables: a positional literal table that is only read as T[k] is recognised; one that is written or passed is not', () => {
  const ok = constantTables(parse('local T = {10, 20, 30} return T[1] + T[2]'));
  assert.deepEqual([...ok.entries()], [['T', [10, 20, 30]]]);
  assert.equal(constantTables(parse('local T = {1, 2} T[1] = 9 return T[1]')).size, 0, 'written table is not constant');
  assert.equal(constantTables(parse('local T = {1, 2} f(T) return T[1]')).size, 0, 'passed table is not constant');
  assert.equal(constantTables(parse('local T = {a = 1} return T.a')).size, 0, 'keyed table is not positional');
});

test('cfg-opt regression: constant propagation must not carry a value across a later write (+=, local, for)', () => {
  // this is the bug the unflattener exposed: before the fix, `i` was treated as still 1 after `i += 1`, so the loop bound folded wrong.
  const src = `
local K = {1, 99}
local function count(n)
  local i, st, c
  i = 1
  c = 0
  st = K[1] - 1 + 1
  while st ~= 99 do
    if st == 1 then
      if i <= n then c = c + i i = i + 1 st = K[1] - 1 + 1 else st = K[2] end
    else st = 99 end
  end
  return c
end
local out = {} for n = 1, 5 do out[#out + 1] = tostring(count(n)) end print(table.concat(out, ","))`;
  const { output } = roundtrip(src);
  assert.equal(output.trim(), '1,3,6,10,15');
});
