// Test 11: the IronBrew-1 register-VM -> Lua lifter (src/recover/ironbrew1-vm.js).
//
// The authorised Test 11 sample is git-ignored, so these cases drive the lifter with a small synthetic IronBrew-1-shaped
// prototype built by hand: the same column-major instruction layout and concrete per-opcode handler leaves the real VM
// uses (register array `ys`, constant pool `xj`, environment `wz`, pc `yx`). They check that the lifter classifies every
// instruction, rewrites registers/primitives, lifts pc assignments to control flow, structures the graph, and marks
// CLOSURE sites as lazily-decrypted child prototypes rather than inventing their bodies. A guarded case additionally
// exercises the real sample end-to-end when it is present.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { liftPrototype } from '../src/recover/ironbrew1-vm.js';
import { reconstructReadable } from '../src/recover/ironbrew1-readable.js';

// Build columns (1-indexed; index 0 unused) from a list of {op, b, c, z, g} instruction operand rows.
function columns(rows) {
  const cols = { yf: [0], yb: [0], yc: [0], xz: [0], yg: [0], yd: [0], ya: [0], xy: [0] };
  for (const r of rows) {
    cols.yf.push(r.op);
    cols.yb.push(r.b || 0);
    cols.yc.push(r.c || 0);
    cols.xz.push(r.z || 0);
    cols.yg.push(r.g || 0);
    cols.yd.push(0); cols.ya.push(0); cols.xy.push(0);
  }
  return cols;
}

// Handler leaves, keyed by opcode value, written exactly as IronBrew-1 emits them (concrete Lua over ys/xj/wz/yx).
const LEAVES = [
  { lo: 10, hi: 10, text: 'ys[yc[yx]] = xj[xz[yx]]' }, // LOADK
  { lo: 11, hi: 11, text: 'ys[xz[yx]] = ys[yb[yx]] + ys[yc[yx]]' }, // ADD
  { lo: 12, hi: 12, text: 'if ys[yc[yx]] then yx = yb[yx] end' }, // conditional jump
  { lo: 13, hi: 13, text: 'yx = yc[yx]' }, // unconditional jump
  { lo: 14, hi: 14, text: 'do return end' }, // RETURN
  { lo: 15, hi: 15, text: 'ys[yg[yx]] = wz[xj[xz[yx]]]' }, // GETGLOBAL
  { lo: 16, hi: 16, text: 'local eaj, eak = yg[yx], yb[yx] local eal = xi(eak, yx, yw) ys[eaj] = eal(nil, wz, nil, ys, xb)' }, // CLOSURE
  { lo: 20, hi: 20, text: 'ys[yg[yx]] = ys[yb[yx]][ys[yc[yx]]]' }, // GETTABLE
  { lo: 21, hi: 21, text: 'ys[yg[yx]] = ys[yb[yx]](ys[yc[yx]])' }, // CALL (1 arg)
];
const leafFor = (op) => LEAVES.find((L) => op >= L.lo && op <= L.hi) || null;

test('ironbrew1 lifter: loads, arithmetic, a branch and a return become structured Lua', () => {
  const rows = [
    { op: 10, c: 1, z: 1 }, // reg[1] = K[1]
    { op: 10, c: 2, z: 2 }, // reg[2] = K[2]
    { op: 11, b: 1, c: 2, z: 3 }, // reg[3] = reg[1] + reg[2]
    { op: 12, c: 3, b: 6 }, // if reg[3] then goto 6
    { op: 14 }, // return
    { op: 14 }, // return
  ];
  const { source, stats } = liftPrototype({ cols: columns(rows), leafFor, meta: { params: 0, vararg: 0, nregs: 4 }, index: 0 });
  assert.equal(stats.instructions, 6);
  assert.equal(stats.lifted, 6, 'every instruction classified');
  assert.equal(stats.unresolved, 0);
  assert.equal(stats.structured, true, 'control flow structured without falling back to goto');
  assert.match(source, /reg\[1\] = K\[1\]/);
  assert.match(source, /reg\[3\] = reg\[1\] \+ reg\[2\]/);
  assert.match(source, /if reg\[3\] then/, 'the conditional jump became an if on the tested register');
  assert.match(source, /\breturn\b/);
  assert.doesNotMatch(source, /\byx\b/, 'the program counter is gone from the output');
  assert.doesNotMatch(source, /\bys\b/, 'the raw register array name is rewritten');
});

test('ironbrew1 lifter: GETGLOBAL reads through the environment', () => {
  const rows = [
    { op: 15, g: 1, z: 1 }, // reg[1] = env[K[1]]
    { op: 14 },
  ];
  const { source } = liftPrototype({ cols: columns(rows), leafFor, meta: { params: 0, vararg: 0, nregs: 2 }, index: 0 });
  assert.match(source, /reg\[1\] = env\[K\[1\]\]/);
});

test('ironbrew1 lifter: a CLOSURE site is marked as a lazily-decrypted child prototype, not invented', () => {
  const rows = [
    { op: 16, g: 5, b: 7 }, // closure: dest reg 5, child index 7
    { op: 14 },
  ];
  const { source, stats } = liftPrototype({ cols: columns(rows), leafFor, meta: { params: 0, vararg: 0, nregs: 8 }, index: 0 });
  assert.equal(stats.closureSites, 1);
  assert.deepEqual(stats.childProtos, [7], 'the child prototype index is recovered');
  assert.match(source, /__ib1_resolve_child/, 'the resolver call is preserved, not replaced with a fabricated body');
  assert.match(source, /NOT statically recoverable/, 'the output states the child is not statically recoverable');
});

test('ironbrew1 lifter: an unresolved opcode is reported, never silently dropped or invented', () => {
  const rows = [
    { op: 10, c: 1, z: 1 },
    { op: 99 }, // no leaf
    { op: 14 },
  ];
  const { source, stats } = liftPrototype({ cols: columns(rows), leafFor, meta: { params: 0, vararg: 0, nregs: 2 }, index: 0 });
  assert.equal(stats.unresolved, 1);
  assert.match(source, /error\("IB1_UNRESOLVED: opcode 99: handler not resolved/, 'the gap is an explicit stop in the output');
});

test('ironbrew1 readable layer: registers, constants and a method call become developer-style Lua', () => {
  // r1 = game (GETGLOBAL); r2 = "Destroy" (LOADK); r3 = r1[r2] (GETTABLE); r4 = r3(r1) (CALL) -> game:Destroy()
  const rows = [
    { op: 15, g: 1, z: 1 }, // r1 = env[K[1]]  (K[1] = "game")
    { op: 10, c: 2, z: 2 }, // r2 = K[2]        (K[2] = "Destroy")
    { op: 20, g: 3, b: 1, c: 2 }, // r3 = r1[r2]
    { op: 21, g: 4, b: 3, c: 1 }, // r4 = r3(r1)
    { op: 14 },
  ];
  const constants = { $h: { 1: 'game', 2: 'Destroy' } };
  const { body, stats } = liftPrototype({ cols: columns(rows), leafFor, meta: { params: 0, vararg: 0, nregs: 5 }, index: 0, constants, readable: true });
  const src = reconstructReadable(body, meta_(5), stats, 0);
  assert.match(src, /game:Destroy\(\)/, 'global + field + self-call fold to a method call on the resolved global');
  assert.doesNotMatch(src, /\breg\[/, 'no raw register-array access remains');
  assert.doesNotMatch(src, /\bK\[|\benv\[|\bxj\[|\bwz\[/, 'constant-pool and environment reads are resolved');
});
function meta_(nregs) { return { params: 0, vararg: 0, nregs }; }

// Guarded end-to-end check on the real authorised sample, when the decoded columns/leaves are present on disk.
const DATA = process.env.IB1_T11_DATA;
test('ironbrew1 lifter: real Test 11 main prototype (guarded; needs IB1_T11_DATA)', { skip: !DATA ? 'IB1_T11_DATA is not set (the Test 11 sample is not in the repository)' : !fs.existsSync(DATA) ? `IB1_T11_DATA points to ${DATA}, which is not present` : false }, () => {
  const { cols, leaves, meta } = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const lf = (op) => { for (const L of leaves) if (op >= L.lo && op <= L.hi) return L; return null; };
  const { stats } = liftPrototype({ cols, leafFor: lf, meta, index: 0 });
  assert.ok(stats.lifted / stats.instructions > 0.98, 'at least 98% of instructions lift');
  assert.equal(stats.structured, true);
  assert.ok(stats.closureSites >= 1, 'the main prototype has CLOSURE sites');
});
