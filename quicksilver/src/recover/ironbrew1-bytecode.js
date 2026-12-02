// IronBrew-1 -> Lua 5.1 bytecode, so a lifted prototype can be handed to QuickSilver's bytecode decompiler
// (src/decompile/decompile.js) — the same backend that reconstructs Luraph/IronBrew-2/Obscura into named locals,
// real expressions and nested functions. This is what closes the quality gap with those formats for the part of an
// IronBrew-1 program that is statically present (the top-level prototype).
//
// It translates each recovered VM instruction to one or more Lua 5.1 instructions (registers ys[k] -> R[k-1],
// constants resolved from the VM's own pool), keeping a pc->index map so absolute VM jumps become relative Lua jumps.
// Value-producing comparisons (which Lua 5.1 has no single opcode for) expand to the standard EQ/JMP/LOADBOOL idiom.
// CLOSURE targets a stub child prototype (IronBrew-1's children are decrypted lazily at run time and are not
// statically available). Instructions whose exact Lua form is not recoverable (the VM's vararg/multi-return call
// machinery, a few anti-tamper opcodes) are emitted as a clearly-accounted placeholder, never guessed — the count is
// returned so the result can state how much of the prototype is faithfully bytecode-level reconstructed.

import { encode, maxStack } from './ironbrew.js';
import { dumpChunk51 } from '../sandbox/bytecode.js';

const R = (ibReg) => ibReg - 1; // IronBrew registers are 1-indexed; Lua 5.1 registers are 0-indexed

export function liftToLua51({ cols, leafFor, constants, meta }) {
  const yf = cols.yf, yb = cols.yb, yc = cols.yc, xz = cols.xz, yg = cols.yg;
  const n = yf.length;
  const kget = (idx) => (constants && constants.$h ? constants.$h[String(idx)] : constants ? constants[idx] : undefined);

  // constant pool (deduplicated); Lua 5.1 allows nil/bool/number/string constants
  const kList = []; const kIndex = new Map();
  const kConst = (v) => {
    const key = (v === undefined || v === null) ? 'nil' : typeof v + ':' + v;
    if (kIndex.has(key)) return kIndex.get(key);
    const i = kList.length; kIndex.set(key, i); kList.push(v === null ? undefined : v); return i;
  };

  const code = [];            // { op, a, b, c, pendingTarget? }
  const startOf = new Array(n).fill(-1);
  const stats = { instructions: n - 1, translated: 0, approximated: 0, comparisons: 0, closures: 0, approxOps: {} };
  const approx = (op, writeReg) => {
    stats.approximated++; stats.approxOps[op] = (stats.approxOps[op] || 0) + 1;
    // keep data flow plausible: nil out the register the handler writes, if we know it; else a harmless constant load
    if (writeReg != null && writeReg >= 1) return [{ op: 'LoadNil', a: R(writeReg), b: R(writeReg), c: 0 }];
    return [{ op: 'LoadBool', a: 0, b: 0, c: 0 }];
  };

  // one stub child prototype for every CLOSURE (children are not statically available)
  const stubProto = () => ({ source: null, line: 0, lastLine: 0, nups: 0, numParams: 0, isVararg: false, maxStack: 2,
    code: Uint32Array.from([encode({ op: 'Return', a: 0, b: 1, c: 0 })]), k: [], protos: [], lines: [], locals: [], upNames: [] });
  const protos = [];

  // which register a handler writes (for a faithful placeholder), by opcode
  const writeRegOf = (op, i) => {
    switch (op) {
      case 0: return yc[i]; case 4: case 15: case 16: case 42: case 47: case 19: return yg[i];
      case 1: return yg[i]; case 9: case 17: case 31: case 57: case 12: case 21: return yb[i];
      case 8: return xz[i]; case 18: case 33: case 5: return yc[i];
      default: return null;
    }
  };

  function translate(i) {
    const op = yf[i], B = yb[i], C = yc[i], Z = xz[i], G = yg[i];
    switch (op) {
      case 0: return [{ op: 'LoadConst', a: R(C), b: kConst(kget(Z)) }];
      case 4: return [{ op: 'LoadConst', a: R(G), b: kConst(kget(C)) }];
      case 19: return [{ op: 'GetGlobal', a: R(G), b: kConst(kget(Z)) }];
      case 9: return [{ op: 'Move', a: R(B), b: R(Z), c: 0 }];
      case 1: return [{ op: 'GetTable', a: R(G), b: R(B), c: R(C) }];
      case 2: return [{ op: 'SetTable', a: R(B), b: R(G), c: R(Z) }];
      case 5: return [{ op: 'NewTable', a: R(C), b: 0, c: 0 }];
      case 8: return [{ op: 'Add', a: R(Z), b: R(B), c: R(C) }];
      case 18: return [{ op: 'Sub', a: R(C), b: R(B), c: R(G) }];
      case 15: return [{ op: 'Mul', a: R(G), b: R(C), c: R(B) }];
      case 16: return [{ op: 'Mod', a: R(G), b: R(C), c: R(B) }];
      case 47: return [{ op: 'Div', a: R(G), b: R(Z), c: R(C) }];
      case 57: return [{ op: 'Unm', a: R(B), b: R(C), c: 0 }];
      case 42: return [{ op: 'Len', a: R(G), b: R(C), c: 0 }];
      case 17: return [{ op: 'LoadNil', a: R(B), b: R(B), c: 0 }];
      case 24: return [{ op: 'LoadNil', a: R(G), b: R(C), c: 0 }];
      case 33: return [{ op: 'LoadBool', a: R(C), b: 1, c: 0 }];
      case 31: return [{ op: 'LoadBool', a: R(B), b: 0, c: 0 }];
      case 21: { // R[B] = (R[C] == R[Z])
        stats.comparisons++;
        return [{ op: 'Eq', a: 1, b: R(C), c: R(Z) }, { op: 'Jmp', b: 1 }, { op: 'LoadBool', a: R(B), b: 0, c: 1 }, { op: 'LoadBool', a: R(B), b: 1, c: 0 }];
      }
      case 12: { // R[B] = (R[G] ~= R[Z])
        stats.comparisons++;
        return [{ op: 'Eq', a: 0, b: R(G), c: R(Z) }, { op: 'Jmp', b: 1 }, { op: 'LoadBool', a: R(B), b: 0, c: 1 }, { op: 'LoadBool', a: R(B), b: 1, c: 0 }];
      }
      case 3: return [{ op: 'Jmp', b: 0, pendingTarget: C }];
      case 7: return [{ op: 'Test', a: R(C), b: 0, c: 1 }, { op: 'Jmp', b: 0, pendingTarget: B }];
      case 11: return [{ op: 'Test', a: R(G), b: 0, c: 0 }, { op: 'Jmp', b: 0, pendingTarget: C }];
      case 403: case 516: return [{ op: 'Return', a: 0, b: 1, c: 0 }];
      case 95: { // CLOSURE: dest R[G], child index B (lazily decrypted -> stub proto)
        stats.closures++; const pi = protos.length; protos.push(stubProto());
        return [{ op: 'Closure', a: R(G), b: pi }];
      }
      case 159: return [{ op: 'Call', a: R(G), b: 3, c: 2 }]; // R[G] = R[G](R[G+1], R[G+2])
      default: return approx(op, writeRegOf(op, i));
    }
  }

  for (let i = 1; i < n; i++) {
    startOf[i] = code.length;
    let instrs;
    const leaf = leafFor(yf[i]);
    if (!leaf) instrs = approx(yf[i], null);
    else { try { instrs = translate(i); stats.translated++; } catch { instrs = approx(yf[i], null); } }
    for (const ins of instrs) { if (ins.a === undefined) ins.a = 0; if (ins.b === undefined) ins.b = 0; if (ins.c === undefined) ins.c = 0; code.push(ins); }
  }
  // final return guard
  const last = code[code.length - 1];
  if (!last || last.op !== 'Return') code.push({ op: 'Return', a: 0, b: 1, c: 0 });

  // resolve absolute VM jumps to relative Lua offsets
  for (let at = 0; at < code.length; at++) {
    const t = code[at].pendingTarget;
    if (t === undefined) continue;
    const dest = (t >= 1 && t < n && startOf[t] >= 0) ? startOf[t] : code.length - 1; // unknown target -> final return
    code[at].b = dest - (at + 1);
    delete code[at].pendingTarget;
  }

  const main = {
    source: null, line: 0, lastLine: 0, nups: 0, numParams: meta.params || 0, isVararg: true,
    maxStack: Math.max(maxStack(code), Math.min(250, (meta.nregs || 0) + 2)),
    code: Uint32Array.from(code.map(encode)), k: kList, protos, lines: [], locals: [], upNames: [],
  };
  const bytes = dumpChunk51({ main, header: { little: true, intSize: 4, sizeT: 8, numSize: 8 } }, { strip: true });
  stats.luaInstructions = code.length;
  stats.constants = kList.length;
  return { bytes, main, stats };
}
