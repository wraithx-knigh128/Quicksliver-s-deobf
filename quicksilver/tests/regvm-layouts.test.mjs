// Register-VM devirtualisation across dispatch layouts (src/recover/regvm-layout.js -> src/recover/ironbrew1-extract.js -> ironbrew1-vm.js
// -> ironbrew1-readable.js), on VMs this project generates (tests/helpers/regvm-synth.mjs): decision trees and handler tables, column and record
// instruction layouts, counters advanced before or after the handler, opcodes decoded after the fetch, nested functions from prototype records,
// decoy loops, and names that collide with the tool's own. Every lifted program is compared with what its VM prints, in QuickSilver's sandbox
// and (when the reference runtime is configured) on PUC Lua 5.1.

import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/core/parser.js';
import { liftIronBrew1, surveyDispatchers, findDispatchers } from '../src/recover/ironbrew1-extract.js';
import { recoverSource } from '../src/api.js';
import { runSource } from '../src/sandbox/sandbox.js';
import { buildRegVm, SUM, TABLES, CLOSURES, PRINT_FIRST, LABELS } from './helpers/regvm-synth.mjs';
import { buildIb1Vm, SUM_PROGRAM } from './helpers/ib1-synth.mjs';
import { available as oracleAvailable, runLua, stopOracle } from './helpers/lua-oracle.mjs';
import { headerOf, detailsText } from './helpers/report-text.mjs';

const run = (src) => { const r = runSource(src, { timeMs: 5000 }); return r.ok ? r.output : `ERROR ${r.error}`; };
const lift = (src) => liftIronBrew1(parse(src));
const PROGRAMS = { SUM, TABLES, CLOSURES };
// names the lifter uses for itself (registers, pool, environment, columns, upvalues, primitives): a file may use any of them for anything
const ADVERSARIAL = { env: 'reg', pool: 'env', reg: 'o', pc: 'xj', op: 'yx', upv: 'upvals', resolver: 'xi', wrap: 'bl', ptab: 'ys', handlers: 'wz', ins: 'yf', code: 'xb', cols: ['yb', 'yc', 'xz', 'bo'] };

function* layouts() {
  for (const layout of ['tree', 'handlers']) for (const record of [false, true]) for (const advance of ['after', 'before']) for (const fetch of ['plain', 'affine']) {
    yield { layout, record, advance, fetch };
  }
}

// ---- every layout, every program -------------------------------------------------------------------------------------------------------------

test('every layout: the lifted program prints exactly what its VM prints (16 layouts x 3 programs x 4 variants x 2 seeds)', () => {
  let n = 0;
  for (const base of layouts()) {
    for (const [name, P] of Object.entries(PROGRAMS)) {
      const protos = name === 'CLOSURES' ? 'table' : 'single';
      const variants = [{}, { decoy: true }, { names: ADVERSARIAL }, base.layout === 'handlers' ? { handlerArgs: true, handlerBuild: 'constructor' } : { names: ADVERSARIAL, decoy: true }];
      for (const extra of variants) for (const seed of [4, 13]) {
        const o = { ...base, protos, ...extra, seed };
        const vm = buildRegVm(P, o);
        assert.equal(run(vm.source), LABELS[name], `the VM itself works: ${JSON.stringify(o)}`);
        const r = lift(vm.source);
        assert.deepEqual(r.blockers, [], JSON.stringify(o));
        const v = r.vms[0];
        assert.equal(v.stats.totalUnresolved, 0, JSON.stringify(o));
        assert.equal(v.stats.structured, true, JSON.stringify(o));
        assert.equal(v.printed, '', 'nothing of the program ran while its bytecode was read');
        assert.equal(run(`${v.source}\nproto_0()`), LABELS[name], `${name} ${JSON.stringify(o)}\n${v.source}`);
        n++;
      }
    }
  }
  assert.equal(n, 16 * 3 * 4 * 2);
});

test('the layout is described from what was read: tree or handler table, column or record, when the counter moves, the decode', () => {
  const v = lift(buildRegVm(SUM, { layout: 'handlers', record: true, advance: 'before', fetch: 'affine', seed: 6 }).source).vms[0];
  assert.match(v.layout, /^handler table, one record per instruction, counter advanced before the handler, opcode decoded after the fetch \(.*OP = OP - \d\)$/);
  assert.equal(v.stats.pcShift, 1, 'the handlers see the counter one past their instruction');
  assert.equal(v.stats.jumpBias, 0, 'a jump to n continues at n');
  const t = lift(buildRegVm(SUM, { seed: 6 }).source).vms[0];
  assert.equal(t.layout, 'decision tree, one column per field, counter advanced after the handler');
  assert.equal(t.stats.jumpBias, 1);
  const rt = lift(buildRegVm(SUM, { layout: 'handlers', handlerBuild: 'loop', seed: 6 }).source).vms[0];
  assert.match(rt.layout, /^handler table built at run time/, 'a table filled by a loop is read as the file leaves it when the VM starts');
});

test('opcode numbers and names are not assumed: the same program under 12 seeds lifts to the same behaviour with different opcode tables', () => {
  const seen = new Set();
  for (let seed = 1; seed <= 12; seed++) {
    const vm = buildRegVm(TABLES, { layout: seed % 2 ? 'tree' : 'handlers', fetch: seed % 3 ? 'plain' : 'affine', seed, names: seed % 4 ? {} : ADVERSARIAL });
    seen.add(JSON.stringify(vm.opcodes));
    assert.equal(run(`${lift(vm.source).vms[0].source}\nproto_0()`), LABELS.TABLES);
  }
  assert.ok(seen.size >= 10, 'the opcode tables really differ');
});

// ---- Test 11: the decoder boundary -----------------------------------------------------------------------------------------------------------

test('Test 11 regression: an opcode decoded after the fetch is decoded per instruction by the file’s own code, not read raw', () => {
  // the mechanism found while tracing the Test 11 mismatch: the extractor read the opcode at the fetch and ignored the statement between the
  // fetch and the tree that changes it; it then reported 14/14 instructions lifted and delivered a program that does nothing
  for (const delta of [1, 3, 7]) {
    const vm = buildIb1Vm(SUM_PROGRAM.program, SUM_PROGRAM.constants, { seed: 4 });
    // re-encode every stored opcode as op + delta and decode it after the fetch
    let src = vm.source.replace(/\("([0-9,;-]+)"\):gmatch/, (_, payload) => `("${payload.split(';').filter(Boolean).map((rec) => { const f = rec.split(','); f[0] = String(Number(f[0]) + delta); return f.join(','); }).join(';')};"):gmatch`);
    src = src.replace(/(local OP = C1\[PC\]\n)/, `$1      OP = OP - ${delta}\n`);
    assert.equal(run(src), 'sum: 55\n', 'the re-encoded VM still works');
    const v = lift(src).vms[0];
    assert.deepEqual(v.decode, [`OP = OP - ${delta}`], 'the statement after the fetch is reported as the decode');
    assert.equal(run(`${v.source}\nproto_0()`), 'sum: 55\n', `delta ${delta}`);
  }
});

test('validation: a capture whose opcodes do not select the handlers is refused with the numbers, never lifted as if it were right', () => {
  // corrupt the stored opcodes of a handler-table VM without telling the loop: no handler key matches any more
  const vm = buildRegVm(SUM, { layout: 'handlers', seed: 3 });
  const bad = vm.source.replace(/\("([0-9,;-]+)"\):gmatch/, (_, payload) => `("${payload.split(';').filter(Boolean).map((rec) => { const f = rec.split(','); f[0] = String(Number(f[0]) + 1); return f.join(','); }).join(';')};"):gmatch`);
  const r = lift(bad);
  assert.equal(r.vms.length, 0);
  assert.match(r.blockers[0], /only \d+ of 14 instructions select a handler/);
  // corrupt a jump operand of a tree VM: the target leaves the program
  const tvm = buildRegVm(SUM, { seed: 3 });
  const jmp = tvm.opcodes.JMP;
  const broken = tvm.source.replace(/\("([0-9,;-]+)"\):gmatch/, (_, payload) => `("${payload.split(';').filter(Boolean).map((rec) => { const f = rec.split(','); if (Number(f[0]) === jmp) f[1] = f[2] = f[3] = '900'; return f.join(','); }).join(';')};"):gmatch`);
  const r2 = lift(broken);
  assert.equal(r2.vms.length, 0);
  assert.match(r2.blockers[0], /jump target\(s\) fall outside the program/);
});

test('decoys: a type-tag decoder loop with a dispatcher’s shape is rejected with the reason, and the register VM is the one lifted', () => {
  const vm = buildRegVm(SUM, { decoy: true, seed: 9 });
  const s = surveyDispatchers(parse(vm.source));
  assert.equal(s.accepted.length, 1);
  assert.equal(s.rejected.length, 1);
  assert.match(s.rejected[0].reason, /has a dispatcher's shape but is not a register VM/);
  assert.equal(findDispatchers(parse('local t = {} for i = 1, 10 do t[i] = i end while x do local y = t[i] print(y) end')).length, 0, 'an ordinary loop is not a dispatcher');
});

test('unsupported shapes are refused with the exact reason, and the original is kept', () => {
  const vm = buildRegVm(SUM, { seed: 5 });
  const cases = [
    [vm.source.replace(/(local OP = C1\[PC\]\n)/, '$1      check()\n'), /runs a call before dispatch \(check\(\)\)/],
    [vm.source.replace(/\n(\s*)PC = PC \+ 1\n(\s*)end\n(\s*)end\n(\s*)return Run/, '\n$2end\n$3end\n$4return Run'), /never advances the counter PC by one/],
    [vm.source.replace(/(local OP = C1\[PC\]\n)/, '$1      PC = PC + 1\n'), /advances the counter PC 2 times per step/],
  ];
  for (const [src, reason] of cases) {
    let msg = '';
    try { const r = lift(src); msg = r.blockers.join(' | '); assert.equal(r.vms.length, 0); } catch (e) { msg = e.message; }
    assert.match(msg, reason);
    // the pipeline keeps the file and says why
    const rr = recoverSource(`-- this file was generated using ironbrew1\n${src}`, { nexus: true });
    const st = rr.steps.find((x) => x.id === 'ironbrew1.vm');
    assert.equal(st.status, 'skipped');
    assert.match(String(st.detail), reason);
  }
});

// ---- nested functions ------------------------------------------------------------------------------------------------------------------------

test('nested functions from prototype records: lifted, sharing their parent’s variables by reference, never with invented bodies', () => {
  const vm = buildRegVm(CLOSURES, { protos: 'table', seed: 2 });
  const v = lift(vm.source).vms[0];
  assert.equal(v.children.lifted, 4, 'bump, twice, scaler, and the function scaler returns');
  assert.deepEqual(v.children.unresolved, []);
  assert.equal(v.stats.prototypes, 5);
  assert.doesNotMatch(v.source, /__ib1_resolve_child|__qs_wrap|reg\[|upvals\[/);
  // the nested function writes its parent's local: the shared variable is one Lua local captured by reference, as the VM shared its registers
  assert.match(v.source, /local n\b[\s\S]*= function\(a1\)[\s\S]*n = /);
  assert.equal(run(`${v.source}\nproto_0()`), LABELS.CLOSURES);
});

test('nested functions the VM builds lazily stay explicit __ib1_resolve_child(...) markers; their bodies are not made up', () => {
  const vm = buildRegVm([{ constants: ['print', 5], code: [{ op: 'CLOSURE', a: 1, b: 2 }, { op: 'LOADK', a: 2, b: 2 }, { op: 'CALLR', a: 3, b: 1, c: 2 }, { op: 'GETGLOBAL', a: 4, b: 1 }, { op: 'CALL1', a: 4, b: 3 }, { op: 'RETURN' }] }], { protos: 'single', seed: 3 });
  const v = lift(vm.source).vms[0];
  assert.match(v.source, /__ib1_resolve_child\(2, 1\)/);
  assert.doesNotMatch(v.source, /child 2 got/);
  assert.equal(v.children.lifted, 0);
});

test('a nested function whose upvalues are not the parent’s registers or upvalues is left as a marker with the reason', () => {
  const vm = buildRegVm(CLOSURES, { protos: 'table', seed: 2 });
  const src = vm.source.replace(/= W\(PT\[(\w+\[PC\])\], R\)/, '= W(PT[$1], {})');
  assert.notEqual(src, vm.source);
  const v = lift(src).vms[0];
  assert.ok(v.children.unresolved.length >= 1);
  assert.match(v.children.unresolved[0].reason, /upvalues are not the parent’s registers or the parent’s own upvalues/);
  assert.match(v.source, /__ib1_resolve_child\(/);
});

test('a handler that rewrites the instruction data (a self-modifying opcode slot) is not lifted: it stays an explicit IB1_UNRESOLVED stop', () => {
  // Test 11's VM rewrites opcode slots at run time (docs/REPORT-TEST-11.md). A static capture reads the stored value, so such an instruction is
  // never lifted as if the stored value were the one dispatched. It must not vanish either: a comment would be lost in the later passes, and a
  // loop whose step disappeared would run forever. It is an explicit stop that raises with the reason.
  const vm = buildRegVm(SUM, { seed: 5 });
  const src = vm.source.replace(/(\n\s*)(R\[\w+\[\w+\]\] = R\[\w+\[\w+\]\] \+ R\[\w+\[\w+\]\])/, '$1$2; C1[PC] = C1[PC]');
  assert.notEqual(src, vm.source);
  assert.equal(run(src), 'sum: 55\n', 'the patched VM still works');
  const v = lift(src).vms[0];
  assert.deepEqual(v.stats.unresolvedReasons, { 'the handler writes to the instruction data (C1[PC])': 2 });
  assert.match(v.source, /error\(\s*"IB1_UNRESOLVED: opcode \d+: not lifted, the handler writes to the instruction data \(C1\[PC\]\) \(instruction \d+\)"\s*\)/);
  assert.match(run(`${v.source}\nproto_0()`), /^ERROR .*IB1_UNRESOLVED: opcode \d+: not lifted, the handler writes to the instruction data/);
  // through the website pipeline: the stop survives every later pass, and the header lists it as unresolved
  const r = recoverSource(src, { nexus: true });
  assert.equal((r.output.match(/IB1_UNRESOLVED/g) || []).length, 2);
  assert.match(r.output, /^-- Unresolved: 2 instructions not lifted/m);
  assert.match(run(r.output), /IB1_UNRESOLVED/);
});

test('reading the bytecode never runs an instruction, in any layout (the first instruction prints)', () => {
  for (const base of layouts()) {
    const vm = buildRegVm(PRINT_FIRST, { ...base, seed: 8 });
    assert.equal(run(vm.source), 'EXECUTED\n');
    const v = lift(vm.source).vms[0];
    assert.equal(v.printed, '', JSON.stringify(base));
  }
});

// ---- the production pipeline -----------------------------------------------------------------------------------------------------------------

test('pipeline: a register VM with no banner is lifted with its nested functions; the status says what is exact and what is reconstructed', () => {
  const vm = buildRegVm(CLOSURES, { layout: 'handlers', record: true, advance: 'before', fetch: 'affine', protos: 'table', decoy: true, seed: 12 });
  const r = recoverSource(vm.source, { nexus: true });
  const st = r.steps.find((s) => s.id === 'ironbrew1.vm');
  assert.equal(st.status, 'applied');
  assert.equal(st.detail.nestedLifted, 4);
  assert.equal(st.detail.mainPrototypeOnly, false);
  assert.match(st.detail.layout, /handler table, one record per instruction/);
  assert.equal(run(r.output), LABELS.CLOSURES, 'the delivered program behaves like the VM');
  assert.ok(r.status.exact.some((x) => /4 nested functions: instructions and constants read from the prototype records/.test(x.what)));
  assert.match(headerOf(r.output), /^-- Exact: .*4 nested functions.* \| Reconstructed: .*upvalues and parameters of nested functions/m);
  assert.ok(r.status.reconstructed.some((x) => /upvalues/.test(x.what)));
  assert.ok(!r.status.unresolved.some((x) => /nested function/.test(x.what)));
});

// ---- self-advancing dispatch (the counter is moved inside each handler, not by the loop body) ----------------------------------------------
//
// The canonical `while true do local OP = C[PC] ... end` interpreter (Lua's own luaV_execute is one): the loop never advances the counter; each
// handler does `PC = PC + 1` to fall through or `PC = <target>` to jump. The reader recognises this for both layouts, drops the per-handler
// advance, and lifts with bias 0 (absolute jumps) — the same pipeline as the loop-advance form.

test('self-advancing dispatch: both layouts lift and run like their VM (2 layouts x 2 record x 2 fetch x 3 programs x 2 seeds)', () => {
  let n = 0;
  for (const layout of ['tree', 'handlers']) for (const record of [false, true]) for (const fetch of ['plain', 'affine']) {
    for (const [name, P] of Object.entries(PROGRAMS)) {
      const protos = name === 'CLOSURES' ? 'table' : 'single';
      for (const seed of [4, 13]) {
        const o = { layout, record, advance: 'handler', fetch, protos, seed };
        const vm = buildRegVm(P, o);
        assert.equal(run(vm.source), LABELS[name], `the VM itself works: ${JSON.stringify(o)}`);
        const r = lift(vm.source);
        assert.deepEqual(r.blockers, [], JSON.stringify(o));
        const v = r.vms[0];
        assert.equal(v.stats.totalUnresolved, 0, JSON.stringify(o));
        assert.equal(v.stats.structured, true, JSON.stringify(o));
        assert.equal(v.stats.jumpBias, 0, `self-advancing: jumps are absolute (${JSON.stringify(o)})`);
        assert.equal(v.printed, '', 'nothing of the program ran while its bytecode was read');
        assert.equal(run(`${v.source}\nproto_0()`), LABELS[name], `${name} ${JSON.stringify(o)}\n${v.source}`);
        n++;
      }
    }
  }
  assert.equal(n, 2 * 2 * 2 * 3 * 2);
});

test('self-advancing handler table: recognised across build styles (assign, constructor) and operand passing (shared upvalues, arguments)', () => {
  for (const handlerBuild of ['assign', 'constructor']) for (const handlerArgs of [false, true]) {
    const o = { layout: 'handlers', advance: 'handler', handlerBuild, handlerArgs, seed: 11 };
    const d = findDispatchers(parse(buildRegVm(SUM, o).source));
    assert.equal(d.length, 1, JSON.stringify(o));
    assert.equal(d[0].selfAdvance, true, `recognised as self-advancing: ${JSON.stringify(o)}`);
    assert.equal(d[0].bias, 0, `jumps absolute: ${JSON.stringify(o)}`);
    const r = lift(buildRegVm(SUM, o).source);
    assert.deepEqual(r.blockers, [], JSON.stringify(o));
    assert.equal(run(`${r.vms[0].source}\nproto_0()`), LABELS.SUM, JSON.stringify(o));
  }
});

test('handler table as an array constructor { fn0, fn1, ... }: read statically (not deferred as a run-time table) and lifted (3 programs x 2 record x 3 advance x 2 seeds)', () => {
  let n = 0;
  for (const [name, P] of Object.entries(PROGRAMS)) {
    const protos = name === 'CLOSURES' ? 'table' : 'single';
    for (const record of [false, true]) for (const advance of ['after', 'before', 'handler']) for (const seed of [4, 13]) {
      const o = { layout: 'handlers', handlerBuild: 'array', record, advance, protos, seed };
      const vm = buildRegVm(P, o);
      assert.equal(run(vm.source), LABELS[name], `the VM itself works: ${JSON.stringify(o)}`);
      const d = surveyDispatchers(parse(vm.source)).accepted;
      assert.equal(d.length, 1, JSON.stringify(o));
      assert.equal(d[0].dispatch, 'table', JSON.stringify(o));
      assert.ok(!d[0].runtimeTable, `an array constructor's keys are implicit 1..N, so it is read statically, never deferred as a run-time table: ${JSON.stringify(o)}`);
      if (advance === 'handler') { assert.equal(d[0].selfAdvance, true, JSON.stringify(o)); assert.equal(d[0].bias, 0, JSON.stringify(o)); }
      const r = lift(vm.source);
      assert.deepEqual(r.blockers, [], JSON.stringify(o));
      assert.equal(r.vms[0].stats.totalUnresolved, 0, JSON.stringify(o));
      assert.equal(r.vms[0].printed, '', 'nothing of the program ran while its bytecode was read');
      assert.equal(run(`${r.vms[0].source}\nproto_0()`), LABELS[name], JSON.stringify(o));
      n++;
    }
  }
  assert.equal(n, 3 * 2 * 3 * 2);
});

test('self-advancing refusal: a loop that genuinely never advances the counter (no handler advance either) is refused with the reason', () => {
  // strip every per-handler advance: now nothing moves the counter -> not a dispatcher this reader can lift
  const stuck = buildRegVm(SUM, { layout: 'tree', advance: 'handler', seed: 5 }).source.replace(/ PC = PC \+ 1/g, '');
  assert.ok(surveyDispatchers(parse(stuck)).rejected.some((x) => /never advances the counter PC by one; handlers that move it themselves are not supported/.test(x.reason)),
    'a genuinely stuck loop is refused');
});

test('self-advancing handler table built at run time: the table is materialised from the loader setup, confirmed self-advancing, and lifted (3 programs x 2 record x 2 seeds)', () => {
  let n = 0;
  for (const [name, P] of Object.entries(PROGRAMS)) {
    const protos = name === 'CLOSURES' ? 'table' : 'single';
    for (const record of [false, true]) for (const seed of [5, 12]) {
      const o = { layout: 'handlers', advance: 'handler', handlerBuild: 'loop', record, protos, seed };
      const vm = buildRegVm(P, o);
      assert.equal(run(vm.source), LABELS[name], `the run-time-table VM itself works: ${JSON.stringify(o)}`);
      const s = surveyDispatchers(parse(vm.source));
      assert.equal(s.accepted.length, 1, `accepted, not refused: ${JSON.stringify(o)} ${JSON.stringify(s.rejected)}`);
      assert.ok(s.accepted[0].runtimeTable, JSON.stringify(o));
      const r = lift(vm.source);
      assert.deepEqual(r.blockers, [], JSON.stringify(o));
      assert.equal(r.vms[0].stats.jumpBias, 0, `self-advancing: jumps are absolute: ${JSON.stringify(o)}`);
      assert.equal(r.vms[0].stats.totalUnresolved, 0, JSON.stringify(o));
      assert.equal(run(`${r.vms[0].source}\nproto_0()`), LABELS[name], JSON.stringify(o));
      n++;
    }
  }
  assert.equal(n, 3 * 2 * 2);
});

// ---- the same comparison on real Lua 5.1 (reference oracle; skipped, never passed, when it is not configured) -------------------------------

test('behaviour on PUC Lua 5.1: VM and lift agree for every layout and program', { skip: oracleAvailable ? false : 'QS_LUA_PYTHON is not set (reference Lua unavailable)' }, async () => {
  try {
    for (const base of layouts()) {
      for (const [name, P] of Object.entries(PROGRAMS)) {
        const vm = buildRegVm(P, { ...base, protos: name === 'CLOSURES' ? 'table' : 'single', decoy: base.fetch === 'affine', seed: 21 });
        const ref = await runLua(vm.source, 'lua51');
        assert.ok(ref.ok, ref.error);
        assert.equal(ref.stdout, LABELS[name]);
        const out = await runLua(`${lift(vm.source).vms[0].source}\nproto_0()`, 'lua51');
        assert.ok(out.ok, out.error);
        assert.equal(out.stdout, ref.stdout, `${name} ${JSON.stringify(base)}`);
      }
    }
    // handler table as an array constructor { fn0, fn1, ... }, column and record streams, loop-advance and self-advancing, on real Lua
    for (const [name, P] of Object.entries(PROGRAMS)) {
      for (const record of [false, true]) for (const advance of ['after', 'handler']) {
        const o = { layout: 'handlers', handlerBuild: 'array', record, advance, protos: name === 'CLOSURES' ? 'table' : 'single', seed: 21 };
        const vm = buildRegVm(P, o);
        const ref = await runLua(vm.source, 'lua51');
        assert.ok(ref.ok, ref.error);
        assert.equal(ref.stdout, LABELS[name]);
        const out = await runLua(`${lift(vm.source).vms[0].source}\nproto_0()`, 'lua51');
        assert.ok(out.ok, out.error);
        assert.equal(out.stdout, ref.stdout, `array ${name} ${JSON.stringify(o)}`);
      }
    }
    // handler table built at run time (loop-filled), loop-advance and self-advancing, materialised from the loader setup, on real Lua
    for (const [name, P] of Object.entries(PROGRAMS)) {
      for (const record of [false, true]) for (const advance of ['after', 'handler']) {
        const o = { layout: 'handlers', handlerBuild: 'loop', record, advance, protos: name === 'CLOSURES' ? 'table' : 'single', seed: 21 };
        const vm = buildRegVm(P, o);
        const ref = await runLua(vm.source, 'lua51');
        assert.ok(ref.ok, ref.error);
        assert.equal(ref.stdout, LABELS[name]);
        const out = await runLua(`${lift(vm.source).vms[0].source}\nproto_0()`, 'lua51');
        assert.ok(out.ok, out.error);
        assert.equal(out.stdout, ref.stdout, `runtime ${name} ${JSON.stringify(o)}`);
      }
    }
  } finally { stopOracle(); }
});
