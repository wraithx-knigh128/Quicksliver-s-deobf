// Devirtualisation of IronBrew-1-style register VMs, end to end (src/recover/ironbrew1-extract.js -> ironbrew1-vm.js -> ironbrew1-readable.js),
// and its place in the production pipeline (step ironbrew1.vm).
//
// The fixtures are generated (tests/helpers/ib1-synth.mjs): a deserialiser decodes a payload string into column-major instruction arrays, an
// interpreter dispatches through a binary-search tree of `if OP <= n` tests, and every name and every opcode number is chosen per seed. The
// programs are this project's own, so they can be run: each lifted program is compared with the VM it came from, output for output, in the
// sandbox (no network, no files). That is the behavioural-equivalence reference the task asks for where a reference exists.

import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/core/parser.js';
import { findDispatchers, surveyDispatchers, readLeaves, inferRoles, captureBytecode, liftIronBrew1, canonicalLeafText } from '../src/recover/ironbrew1-extract.js';
import { recoverSource } from '../src/api.js';
import { recover } from '../src/recover/pipeline.js';
import { runSource } from '../src/sandbox/sandbox.js';
import { buildIb1Vm, SUM_PROGRAM, TABLE_PROGRAM, CLOSURE_PROGRAM, PRINT_FIRST } from './helpers/ib1-synth.mjs';

const run = (src) => { const r = runSource(src, { timeMs: 4000 }); assert.ok(r.ok, `${r.error}\n${src.slice(0, 400)}`); return r.output; };
const ADVERSARIAL = { reg: 'o', pool: 'ys', env: 'zz', pc: 'jg', op: 'jt', resolver: 'yb_', cols: ['ix', 'yb', 'q', 'xj'] };

// ---- stage 1: identify ------------------------------------------------------------------------------------------------------------------------

test('identify: the dispatcher, its opcode variable, program counter and opcode column are found by shape, whatever they are called', () => {
  for (const names of [{}, ADVERSARIAL]) {
    const vm = buildIb1Vm(SUM_PROGRAM.program, SUM_PROGRAM.constants, { seed: 4, names });
    const ds = findDispatchers(parse(vm.source));
    assert.equal(ds.length, 1);
    assert.equal(ds[0].pc, vm.names.pc);
    assert.equal(ds[0].op, vm.names.op);
    assert.equal(ds[0].opCol, vm.columns.opcode);
    assert.equal(ds[0].bias, 1, 'the loop advances the counter after the handler, so a jump to n continues at n + 1');
  }
  assert.equal(findDispatchers(parse('local t = {} for i = 1, 10 do t[i] = i end while x do local y = t[i] print(y) end')).length, 0, 'an ordinary loop is not a dispatcher');
});

// ---- stage 3: opcode semantics ---------------------------------------------------------------------------------------------------------------

test('opcodes: the decision tree is read into one handler per opcode, each reached by exactly the opcode values that select it', () => {
  const vm = buildIb1Vm(TABLE_PROGRAM.program, TABLE_PROGRAM.constants, { seed: 11 });
  const d = findDispatchers(parse(vm.source))[0];
  const leaves = readLeaves(d.tree, d.op);
  assert.equal(leaves.length, Object.keys(vm.opcodes).length);
  for (const [name, value] of Object.entries(vm.opcodes)) {
    const hits = leaves.filter((l) => l.ranges.some(([lo, hi]) => value >= lo && value <= hi));
    assert.equal(hits.length, 1, `${name} (${value}) reaches exactly one handler`);
  }
});

// ---- stage 2: roles --------------------------------------------------------------------------------------------------------------------------

test('roles: columns, registers, constant pool, environment and child resolver are inferred from what the handlers do, not from their names', () => {
  const vm = buildIb1Vm(CLOSURE_PROGRAM.program, CLOSURE_PROGRAM.constants, { seed: 6, names: ADVERSARIAL });
  const d = findDispatchers(parse(vm.source))[0];
  const roles = inferRoles(d, readLeaves(d.tree, d.op));
  assert.equal(roles.reg, 'o');
  assert.equal(roles.pool, 'ys');
  assert.equal(roles.env, 'zz');
  assert.equal(roles.resolver, 'yb_');
  assert.deepEqual([...roles.columns].sort(), ['ix', 'q', 'xj', 'yb']);
  assert.equal(roles.columns[0], 'ix', 'the opcode column comes first');
});

test('roles: a file name that collides with one of the lifter’s own names is moved aside, never read as that primitive', () => {
  const vm = buildIb1Vm(SUM_PROGRAM.program, SUM_PROGRAM.constants, { seed: 2, names: ADVERSARIAL });
  const d = findDispatchers(parse(vm.source))[0];
  const leaves = readLeaves(d.tree, d.op);
  const roles = inferRoles(d, leaves);
  const map = new Map([[roles.pc, 'yx'], [roles.columns[0], 'yf'], [roles.reg, 'ys'], [roles.pool, 'xj'], [roles.env, 'wz']]);
  roles.columns.slice(1).forEach((c, i) => map.set(c, ['yb', 'yc', 'xz'][i]));
  const texts = leaves.map((l) => canonicalLeafText(l.body, { map, native: false }));
  // the file's register table `o` is the lifter's `ys`; nothing still says `o[` (the lifter would read `o` as its select helper)
  assert.ok(texts.some((t) => /\bys\[/.test(t)));
  assert.ok(texts.every((t) => !/\bo\[/.test(t)));
});

// ---- stage 4: bytecode, decoder only ------------------------------------------------------------------------------------------------------------

test('bytecode: the deserialiser runs and is stopped before the first instruction; nothing of the program executes', () => {
  const vm = buildIb1Vm(PRINT_FIRST.program, PRINT_FIRST.constants, { seed: 8 });
  assert.equal(run(vm.source), 'EXECUTED\n', 'run as a whole, the program prints');
  const ast = parse(vm.source);
  const d = findDispatchers(ast)[0];
  const roles = inferRoles(d, readLeaves(d.tree, d.op));
  const cap = captureBytecode(ast, d, roles);
  assert.equal(cap.printed, '', 'reading its bytecode prints nothing: the first instruction never ran');
  assert.equal(cap.cols.yf.length - 1, PRINT_FIRST.program.length, 'every instruction was decoded');
  assert.equal(cap.constants.$h['2'], 'EXECUTED', 'the constant pool came from the file’s own data');
  // the original tree is not touched by the capture (it works on a copy)
  assert.equal(findDispatchers(ast)[0].block.length, d.block.length);
});

// ---- stages 5-7: lift, generate, validate against the reference ----------------------------------------------------------------------------

for (const [name, P] of [['sum loop', SUM_PROGRAM], ['tables and a branch', TABLE_PROGRAM]]) {
  test(`behaviour: the lifted "${name}" program prints exactly what its VM prints, over 6 builds with different names and opcode numbers`, () => {
    for (let seed = 1; seed <= 6; seed++) {
      const vm = buildIb1Vm(P.program, P.constants, { seed, names: seed % 2 ? ADVERSARIAL : {} });
      const expected = run(vm.source);
      const r = liftIronBrew1(parse(vm.source));
      assert.deepEqual(r.blockers, []);
      const v = r.vms[0];
      assert.equal(v.stats.unresolved, 0);
      assert.equal(v.stats.lifted, P.program.length);
      assert.equal(v.stats.structured, true, `seed ${seed}: control flow structured`);
      assert.equal(v.readable, true);
      // readable: no register dump, no VM residue
      assert.doesNotMatch(v.source, /\breg\[|\bys\[|\bxj\[|\bwz\[|__ib1_note/);
      assert.equal(run(`${v.source}\nproto_0()`), expected, `seed ${seed}: same output as the VM`);
    }
  });
}

test('a nested function (CLOSURE) is marked as a child prototype that is not in reach, never invented', () => {
  const vm = buildIb1Vm(CLOSURE_PROGRAM.program, CLOSURE_PROGRAM.constants, { seed: 5 });
  const v = liftIronBrew1(parse(vm.source)).vms[0];
  assert.equal(v.stats.closureSites, 1);
  assert.deepEqual(v.stats.childProtos, [2]);
  assert.match(v.source, /__ib1_resolve_child\(2, 1\)/, 'the site stays, explicitly named');
  assert.match(v.source, /NOT statically recoverable/);
  assert.doesNotMatch(v.source, /child 2 got/, 'the child’s body is not made up');
});

test('an unsupported dispatcher shape is refused with the reason, not guessed', () => {
  const vm = buildIb1Vm(SUM_PROGRAM.program, SUM_PROGRAM.constants, { seed: 3 });
  // a call between the fetch and the dispatch: each step would do more than run its handler (advancing the counter before the handler, refused
  // here before, is now read; tests/regvm-layouts.test.mjs covers it)
  const moved = vm.source.replace(/(local OP = C1\[PC\]\n)/, '$1      audit(OP)\n');
  let msg = '';
  try { const r = liftIronBrew1(parse(moved)); assert.equal(r.vms.length, 0); msg = r.blockers.join(' | '); } catch (e) { msg = e.message; }
  assert.match(msg, /runs a call before dispatch \(audit\(OP\)\)/);
});

// ---- self-advancing dispatch loops --------------------------------------------------------------------------------------------------------
//
// The canonical interpreter shape is `while true do local OP = C[PC] ... end`, where the loop never advances the counter and every handler moves
// it itself: `PC = PC + 1` to fall through, `PC = <target>` to jump (Lua's own luaV_execute is one). The reader recognises this, drops the
// per-handler advance, and lifts it exactly like the loop-advance form (jumps are absolute, bias 0). These fixtures are the same programs as
// above with advance: 'handler', so the behavioural reference is the fixture itself, run in the sandbox.

for (const [label, P] of [['sum', SUM_PROGRAM], ['tables', TABLE_PROGRAM], ['print-first', PRINT_FIRST]]) {
  test(`behaviour: a self-advancing "${label}" VM (each handler moves the counter) is lifted and runs like its VM`, () => {
    for (let seed = 1; seed <= 4; seed++) {
      const vm = buildIb1Vm(P.program, P.constants, { seed, advance: 'handler', names: seed % 2 ? ADVERSARIAL : {} });
      const d = findDispatchers(parse(vm.source));
      assert.equal(d.length, 1, `${label} seed ${seed}: the self-advancing loop is recognised`);
      assert.equal(d[0].selfAdvance, true, `${label} seed ${seed}: recognised as self-advancing`);
      assert.equal(d[0].bias, 0, `${label} seed ${seed}: jumps are absolute (bias 0)`);
      const expected = run(vm.source);
      const r = liftIronBrew1(parse(vm.source));
      assert.deepEqual(r.blockers, []);
      const v = r.vms[0];
      assert.equal(v.stats.unresolved, 0, `${label} seed ${seed}: every instruction lifted`);
      assert.equal(v.stats.lifted, P.program.length);
      assert.equal(v.stats.structured, true, `${label} seed ${seed}: control flow structured`);
      assert.equal(run(`${v.source}\nproto_0()`), expected, `${label} seed ${seed}: same output as the VM`);
    }
  });
}

test('a self-advancing lift is identical to the loop-advance lift of the same program (the +1 is normalised away, not guessed)', () => {
  const loop = liftIronBrew1(parse(buildIb1Vm(SUM_PROGRAM.program, SUM_PROGRAM.constants, { seed: 2 }).source)).vms[0];
  const self = liftIronBrew1(parse(buildIb1Vm(SUM_PROGRAM.program, SUM_PROGRAM.constants, { seed: 2, advance: 'handler' }).source)).vms[0];
  assert.equal(self.source, loop.source, 'the reconstructed source does not depend on where the VM kept its counter advance');
});

test('a loop that genuinely never advances the counter is still refused (self-advance needs a real per-handler advance)', () => {
  // strip every per-handler `PC = PC + 1`: now nothing advances the counter, so it is not a dispatcher this reader can lift
  const vm = buildIb1Vm(SUM_PROGRAM.program, SUM_PROGRAM.constants, { seed: 2, advance: 'handler' });
  const stuck = vm.source.replace(/ PC = PC \+ 1/g, '');
  const rej = surveyDispatchers(parse(stuck)).rejected;
  assert.ok(rej.some((x) => /never advances the counter PC by one; handlers that move it themselves are not supported/.test(x.reason)),
    `still refused with the reason; got ${JSON.stringify(rej)}`);
});

// ---- the production pipeline ---------------------------------------------------------------------------------------------------------------

test('pipeline: an IronBrew-1-bannered VM is lifted by the ironbrew1.vm step; the result runs like the VM and is reported honestly', () => {
  for (const [P, seed] of [[SUM_PROGRAM, 7], [TABLE_PROGRAM, 8]]) {
    const vm = buildIb1Vm(P.program, P.constants, { seed, names: ADVERSARIAL });
    const src = `-- this file was generated using ironbrew1\n${vm.source}`;
    const r = recoverSource(src, { nexus: true });
    const st = r.steps.find((s) => s.id === 'ironbrew1.vm');
    assert.equal(st && st.status, 'applied');
    assert.equal(st.detail.mainPrototypeOnly, true);
    assert.equal(run(r.output), run(vm.source), 'the delivered program behaves like the VM');
    assert.doesNotMatch(r.output, /while true do\s+local jt = ix\[jg\]/, 'the interpreter is gone');
    assert.match(detailsText(r.report), /Virtual machine \(IronBrew 1 style\), main function lifted/);
    assert.match(headerOf(r.output), /^-- Exact: the ironbrew1 VM program/m);
    assert.notEqual(r.outcome.outcome, 'not-deobfuscated');
    assert.doesNotMatch(r.output, /NEXUS, check failed: The result uses global names/, 'globals that come from the VM’s constants are not flagged as invented');
  }
});

test('pipeline: with a nested function the verdict says the nested function is not recovered', () => {
  const vm = buildIb1Vm(CLOSURE_PROGRAM.program, CLOSURE_PROGRAM.constants, { seed: 5 });
  const r = recoverSource(`-- this file was generated using ironbrew1\n${vm.source}`, { nexus: true });
  const st = r.steps.find((s) => s.id === 'ironbrew1.vm');
  assert.deepEqual(st.detail.childPrototypes, [2]);
  assert.match(detailsText(r.report), /1 nested function is decrypted only when its CLOSURE runs and is not recovered/);
  // the code header names it among the unresolved items, briefly; the page and the Markdown carry what is missing and its effect
  assert.match(headerOf(r.output), /^-- Unresolved: 1 nested function built at run time \(__ib1_resolve_child\)/m);
  assert.match(r.output, /__ib1_resolve_child\(2, 1\)/, 'the site is kept in the delivered program');
  assert.ok(r.confidence.score < 0.85, 'not reported as fully recovered');
});

test('pipeline: a script with no dispatcher gets no ironbrew1.vm step, and the step can be turned off', () => {
  assert.equal(recover('local x = 1\nwhile x < 10 do x = x + 1 end\nprint(x)', { annotate: false }).steps.some((s) => s.id === 'ironbrew1.vm'), false);
  const vm = buildIb1Vm(SUM_PROGRAM.program, SUM_PROGRAM.constants, { seed: 1 });
  const off = recover(`-- this file was generated using ironbrew1\n${vm.source}`, { annotate: false, ironbrew1Vm: false });
  assert.equal(off.steps.some((s) => s.id === 'ironbrew1.vm'), false);
});

// ---- the same comparison on real Lua 5.1 (reference oracle; skipped, never passed, when it is not configured) -------------------------------

import { available as oracleAvailable, runLua, stopOracle } from './helpers/lua-oracle.mjs';
import { headerOf, detailsText } from './helpers/report-text.mjs';

test('behaviour on PUC Lua 5.1: each lifted program prints what its VM prints, the VM and the lift both run by the reference runtime', { skip: oracleAvailable ? false : 'QS_LUA_PYTHON is not set (reference Lua unavailable)' }, async () => {
  try {
    for (const P of [SUM_PROGRAM, TABLE_PROGRAM]) {
      for (const seed of [2, 5]) {
        const vm = buildIb1Vm(P.program, P.constants, { seed, names: seed % 2 ? ADVERSARIAL : {} });
        const ref = await runLua(vm.source, 'lua51');
        assert.ok(ref.ok, ref.error);
        assert.match(ref.stdout, /sum: 55|12\n/, 'the reference run printed the program’s output');
        const lifted = liftIronBrew1(parse(vm.source)).vms[0].source;
        const got = await runLua(`${lifted}\nproto_0()`, 'lua51');
        assert.ok(got.ok, got.error);
        assert.equal(got.stdout, ref.stdout, `seed ${seed}`);
        // and the program the website delivers (report, renaming and clean-up included)
        const site = recoverSource(`-- this file was generated using ironbrew1\n${vm.source}`, { nexus: true }).output;
        const viaSite = await runLua(site, 'lua51');
        assert.ok(viaSite.ok, viaSite.error);
        assert.equal(viaSite.stdout, ref.stdout, `seed ${seed}: delivered program`);
      }
    }
  } finally { stopOracle(); }
});
