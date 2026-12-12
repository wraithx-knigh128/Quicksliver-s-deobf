// A generator of register VMs in several dispatch layouts, for testing the devirtualiser (src/recover/ironbrew1-extract.js) end to end.
//
// Every VM is a deserialiser plus an interpreter, generated from a small instruction set and a program written for this project. What varies,
// per call and per seed, is exactly what the devirtualiser must not depend on:
//
//   layout      'tree'      the handlers are inline in a binary-search tree of `if OP <= n` / `OP == n` tests
//               'handlers'  the handlers are functions in a table, called as `H[OP]()` (or with the operands as arguments)
//   record      false       the instruction stream is column-major: one table per field, indexed by the program counter
//               true        each instruction is a record `{...}` whose fields are read through `I[k]` (keys permuted per seed)
//   advance     'after'     the counter is advanced after the handler (`PC = PC + 1` at the end of the loop; a jump stores target - 1)
//               'before'    operands are fetched and the counter advanced before the handler (a jump stores the target itself)
//   fetch       'plain'     `local OP = ops[PC]`
//               'affine'    the stored opcode is encoded and decoded after the fetch (`OP = OP - d`): the decoder boundary that an
//                           extractor reading only the fetch gets wrong (the Test 11 signature)
//   protos      'single'    one prototype; no nested functions
//               'lazy'      CLOSURE calls a resolver with the program counter, which builds the child only when it runs (IronBrew 1's
//                           lazily decrypted children: the child's code is not in the file in readable form)
//               'table'     every prototype is decoded up front into a table of prototype records; CLOSURE wraps one of them, passing the
//                           parent's register table as the child's upvalues (by reference)
//   decoy       true        the constants are decoded by a type-tag loop that has the shape of a dispatcher (fetch by index, a tree on
//                           the fetched value, advance after), placed before the real VM
//   handlerBuild 'assign' | 'constructor' | 'loop'   how a handler table is built (the last one only at run time)
//
// Every name and every opcode number is chosen per seed. The programs run in QuickSilver's sandbox and on PUC Lua 5.1 (no bit32, no goto).

// handler text over A/B/C (operands), R (registers), K (constants), E (environment), U (upvalues), PC, X (lazy resolver),
// W (closure maker) and PT (prototype table)
const ISA = {
  LOADK: 'R[A] = K[B]',
  GETGLOBAL: 'R[A] = E[K[B]]',
  SETGLOBAL: 'E[K[B]] = R[A]',
  MOVE: 'R[A] = R[B]',
  ADD: 'R[A] = R[B] + R[C]',
  ADDK: 'R[A] = R[B] + K[C]',
  SUB: 'R[A] = R[B] - R[C]',
  MUL: 'R[A] = R[B] * R[C]',
  MOD: 'R[A] = R[B] % R[C]',
  CONCAT: 'R[A] = R[B] .. R[C]',
  GETTABLE: 'R[A] = R[B][R[C]]',
  GETTABLEK: 'R[A] = R[B][K[C]]',
  SETTABLE: 'R[A][R[B]] = R[C]',
  NEWTABLE: 'R[A] = {}',
  CALL1: 'R[A](R[B])',
  CALLR: 'R[A] = R[B](R[C])',
  CALL0R: 'R[A] = R[B]()',
  LT: 'if R[B] < R[C] then PC = A end',
  EQK: 'if R[B] == K[C] then PC = A end',
  TEST: 'if R[B] then PC = A end',
  JMP: 'PC = A',
  GETUPVAL: 'R[A] = U[B]',
  SETUPVAL: 'U[B] = R[A]',
  RETURN: '@return',
  RETURN1: '@return1',
  CLOSURE: '@closure',
};
const JUMPS = new Set(['LT', 'EQK', 'TEST', 'JMP']);

/** mulberry32: the same fixture on every run */
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const shuffle = (list, r) => { const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const lit = (v) => (typeof v === 'string' ? JSON.stringify(v) : typeof v === 'boolean' ? String(v) : String(v));

/**
 * @param {{code: object[], constants: any[]}[]} protos  protos[0] is the main function; CLOSURE's b is a 1-based index into this list
 * @param {object} [opts]  see the header
 * @returns {{source: string, opcodes: object, names: object, opts: object}}
 */
export function buildRegVm(protos, opts = {}) {
  const o = { seed: 1, layout: 'tree', record: false, advance: 'after', fetch: 'plain', protos: 'single', decoy: false, handlerArgs: false, handlerBuild: 'assign', ...opts };
  const r = rng(o.seed);
  const n = {
    env: 'E', pool: 'K', reg: 'R', pc: 'PC', op: 'OP', upv: 'U', resolver: 'X', wrap: 'W', ptab: 'PT', handlers: 'H', ins: 'I', code: 'CODE', done: 'DONE', ret: 'RV',
    cols: ['C1', 'C2', 'C3', 'C4'],   // opcode, then the operand columns (permuted below)
    ...(o.names || {}),
  };
  const used = [...new Set(protos.flatMap((p) => p.code.map((i) => i.op)))];
  // 'array': opcodes are a contiguous 1-based range so the handler table can be an array constructor `{ fn1, fn2, ... }` (implicit keys 1..N).
  const values = o.handlerBuild === 'array'
    ? Array.from({ length: used.length }, (_, i) => i + 1)
    : shuffle(Array.from({ length: 90 }, (_, i) => i * 3 + 7), r).slice(0, used.length).sort((x, y) => x - y);
  const opcodes = Object.fromEntries(shuffle(used, r).map((name, i) => [name, values[i]]));
  const delta = o.fetch === 'affine' ? 1 + Math.floor(r() * 5) : 0;
  // operand placement: which column (column layout) or record key (record layout) holds A, B, C
  const operandCols = shuffle(n.cols.slice(1), r);
  const colOf = { A: operandCols[0], B: operandCols[1], C: operandCols[2] };
  const keys = shuffle([1, 2, 3, 4], r);
  const keyOf = { OP: keys[0], A: keys[1], B: keys[2], C: keys[3] };
  const protoKeys = shuffle([1, 2, 3, 4, 5], r);   // fields of a prototype record: ops, A col, B col, C col, constants (or code, constants)

  // ---- payload: one string per prototype -----------------------------------------------------------------------------------------------
  const payloadOf = (p) => {
    const labels = {};
    p.code.forEach((ins, i) => { if (ins.label) labels[ins.label] = i + 1; });
    return p.code.map((ins) => {
      let a = ins.a ?? 0;
      if (typeof a === 'string') a = labels[a] - (o.advance === 'after' ? 1 : 0);
      const row = { OP: opcodes[ins.op] + delta, A: a, B: ins.b ?? 0, C: ins.c ?? 0 };
      // fields in a fixed order per build: column layout writes op then the permuted operand columns; record layout keys 1..4
      if (o.record) return `${[1, 2, 3, 4].map((k) => row[Object.keys(keyOf).find((f) => keyOf[f] === k)]).join(',')};`;
      return `${[row.OP, ...n.cols.slice(1).map((c) => (c === colOf.A ? row.A : c === colOf.B ? row.B : row.C))].join(',')};`;
    }).join('');
  };

  // ---- operand reads, as the interpreter writes them ----------------------------------------------------------------------------------
  const [c0, c1, c2, c3] = n.cols;
  const pre = o.advance === 'before';
  // 'handler': the loop body never advances the counter; each handler moves it itself — `PC = PC + 1` to fall through, `PC = <target>` to jump
  // (the counter is a shared upvalue the handlers write). The canonical `while true do local OP = C[PC] ... end` interpreter. Operands are read at
  // the current counter (as with 'after'); a jump stores the absolute target (as with 'before'). Mutually exclusive with 'before'.
  const self = o.advance === 'handler';
  const opnd = (f) => {
    if (o.layout === 'handlers' && o.handlerArgs) return `${f.toLowerCase()}_`;        // handler parameters a_, b_, c_
    if (pre) return `${f}_`;                                                             // prefetched into locals A_, B_, C_
    if (o.record) return `${n.ins}[${keyOf[f]}]`;
    return `${colOf[f]}[${n.pc}]`;
  };
  const retVals = { RETURN: '', RETURN1: `${n.reg}[${opnd('A')}]` };
  const baseHandlerText = (name) => {
    const t = ISA[name];
    if (t === '@closure') {
      if (o.protos === 'table') return `${n.reg}[${opnd('A')}] = ${n.wrap}(${n.ptab}[${opnd('B')}], ${n.reg})`;
      return `${n.reg}[${opnd('A')}] = ${n.resolver}(${opnd('B')}, ${n.pc})`;
    }
    if (t === '@return' || t === '@return1') {
      const v = retVals[name === 'RETURN' ? 'RETURN' : 'RETURN1'];
      if (o.layout === 'handlers') return v ? `do return true, ${v} end` : 'do return true end';
      return v ? `do return ${v} end` : 'do return end';
    }
    return t
      .replace(/\bR\b/g, n.reg).replace(/\bK\b/g, n.pool).replace(/\bE\b/g, n.env).replace(/\bU\b/g, n.upv).replace(/\bPC\b/g, n.pc)
      .replace(/\bA\b/g, opnd('A')).replace(/\bB\b/g, opnd('B')).replace(/\bC\b/g, opnd('C'));
  };
  const handlerText = (name) => {
    const t2 = baseHandlerText(name);
    if (!self) return t2;
    if (name === 'RETURN' || name === 'RETURN1') return t2;                               // the VM's exit: no advance
    if (name === 'JMP') return t2;                                                        // unconditional jump: absolute target
    if (JUMPS.has(name)) return t2.replace(/ end$/, ` else ${n.pc} = ${n.pc} + 1 end`);   // conditional jump: advance when not taken
    return `${t2} ${n.pc} = ${n.pc} + 1`;                                                 // ordinary handler advances the counter itself
  };

  // ---- dispatch --------------------------------------------------------------------------------------------------------------------------
  const sorted = Object.entries(opcodes).sort((x, y) => x[1] - y[1]);
  const tree = (lo, hi, pad) => {
    if (lo === hi) return `${pad}${handlerText(sorted[lo][0])}\n`;
    if (hi === lo + 1 && r() < 0.5) return `${pad}if ${n.op} == ${sorted[lo][1]} then\n${tree(lo, lo, pad + '  ')}${pad}else\n${tree(hi, hi, pad + '  ')}${pad}end\n`;
    const mid = (lo + hi) >> 1;
    return `${pad}if ${n.op} <= ${sorted[mid][1]} then\n${tree(lo, mid, pad + '  ')}${pad}else\n${tree(mid + 1, hi, pad + '  ')}${pad}end\n`;
  };
  const params = o.handlerArgs ? 'a_, b_, c_' : '';
  const handlerFns = () => {
    const defs = sorted.map(([name, v]) => [v, `function(${params}) ${handlerText(name)} end`]);
    if (o.handlerBuild === 'array') return `      local ${n.handlers} = {\n${defs.map(([, f]) => `        ${f},`).join('\n')}\n      }\n`;   // positional items → keys 1..N
    if (o.handlerBuild === 'constructor') return `      local ${n.handlers} = {\n${defs.map(([v, f]) => `        [${v}] = ${f},`).join('\n')}\n      }\n`;
    if (o.handlerBuild === 'loop') return `      local ${n.handlers} = {}\n      local defs = {\n${defs.map(([v, f]) => `        { ${v}, ${f} },`).join('\n')}\n      }\n      for _, d in ipairs(defs) do ${n.handlers}[d[1]] = d[2] end\n`;
    return `      local ${n.handlers} = {}\n${defs.map(([v, f]) => `      ${n.handlers}[${v}] = ${f}`).join('\n')}\n`;
  };
  // handler functions defined outside the loop read the current instruction (or the prefetched operands) through shared upvalues
  const shared = o.layout === 'handlers' && !o.handlerArgs;
  const decl = shared ? '' : 'local ';
  const sharedDecl = shared ? [o.record ? n.ins : null, pre ? 'A_, B_, C_' : null].filter(Boolean) : [];
  const fetch = () => {
    const lines = [];
    if (o.record) { lines.push(`${decl}${n.ins} = ${n.code}[${n.pc}]`, `local ${n.op} = ${n.ins}[${keyOf.OP}]`); }
    else lines.push(`local ${n.op} = ${c0}[${n.pc}]`);
    if (delta) lines.push(`${n.op} = ${n.op} - ${delta}`);
    if (pre) {
      const read = (f) => (o.record ? `${n.ins}[${keyOf[f]}]` : `${colOf[f]}[${n.pc}]`);
      lines.push(`${decl}A_, B_, C_ = ${read('A')}, ${read('B')}, ${read('C')}`, `${n.pc} = ${n.pc} + 1`);
    }
    return lines.map((l) => `        ${l}\n`).join('');
  };
  const callArgs = o.handlerArgs ? (pre ? 'A_, B_, C_' : o.record ? ['A', 'B', 'C'].map((f) => `${n.ins}[${keyOf[f]}]`).join(', ') : ['A', 'B', 'C'].map((f) => `${colOf[f]}[${n.pc}]`).join(', ')) : '';
  const loopBody = o.layout === 'handlers'
    ? `${fetch()}        local ${n.done}, ${n.ret} = ${n.handlers}[${n.op}](${callArgs})\n        if ${n.done} then return ${n.ret} end\n${pre || self ? '' : `        ${n.pc} = ${n.pc} + 1\n`}`
    : `${fetch()}${tree(0, sorted.length - 1, '        ')}${pre || self ? '' : `        ${n.pc} = ${n.pc} + 1\n`}`;

  // ---- deserialiser ---------------------------------------------------------------------------------------------------------------------
  const decodeCode = (payload, target) => (o.record
    ? `  local ${target} = {}\n  for f1, f2, f3, f4 in ("${payload}"):gmatch("(%-?%d+),(%-?%d+),(%-?%d+),(%-?%d+);") do\n    ${target}[#${target} + 1] = { tonumber(f1), tonumber(f2), tonumber(f3), tonumber(f4) }\n  end\n`
    : `  local ${target}_op, ${target}_1, ${target}_2, ${target}_3 = {}, {}, {}, {}\n  for f0, f1, f2, f3 in ("${payload}"):gmatch("(%-?%d+),(%-?%d+),(%-?%d+),(%-?%d+);") do\n    local i = #${target}_op + 1\n    ${target}_op[i], ${target}_1[i], ${target}_2[i], ${target}_3[i] = tonumber(f0), tonumber(f1), tonumber(f2), tonumber(f3)\n  end\n`);
  const kOf = (p, target) => {
    if (!o.decoy) return `  local ${target} = { ${p.constants.map(lit).join(', ')} }\n`;
    const types = p.constants.map((v) => (typeof v === 'number' ? 1 : typeof v === 'string' ? 2 : 3));
    const texts = p.constants.map((v) => JSON.stringify(String(v)));
    return `  local ${target} = loadK({ ${types.join(', ')} }, { ${texts.join(', ')} })\n`;
  };
  const decoyFn = `local function loadK(t, v)
  local out = {}
  local i = 1
  while i <= #t do
    local ty = t[i]
    if ty == 1 then
      out[i] = tonumber(v[i])
    elseif ty == 2 then
      out[i] = v[i]
    else
      out[i] = v[i] == "true"
    end
    i = i + 1
  end
  return out
end
`;

  const interpreter = (open) => {
    // open: the statements that bind the instruction data for this prototype (columns or code, and the constants)
    return `    local ${n.reg} = {...}
    local ${n.pc} = 1
${open}${sharedDecl.map((d) => `    local ${d}\n`).join('')}${o.layout === 'handlers' ? handlerFns().replace(/^ {6}/gm, '    ') : ''}    while true do
${loopBody.replace(/^ {8}/gm, '      ')}    end
`;
  };

  let source = `-- synthetic register VM (QuickSilver test fixture): layout=${o.layout}${o.record ? '+record' : ''}, advance=${o.advance}, fetch=${o.fetch}, protos=${o.protos}${o.decoy ? ', decoy' : ''}\n`;
  if (o.decoy) source += decoyFn;
  source += `return (function(...)\n  local ${n.env} = getfenv()\n`;
  if (o.protos === 'table') {
    // every prototype decoded up front into a record; the interpreter is a closure over one record and an upvalue table
    source += `  local ${n.ptab} = {}\n`;
    protos.forEach((p, i) => {
      source += decodeCode(payloadOf(p), `p${i + 1}`);
      source += kOf(p, `k${i + 1}`);
      const fields = o.record ? [`p${i + 1}`, `k${i + 1}`] : [`p${i + 1}_op`, `p${i + 1}_1`, `p${i + 1}_2`, `p${i + 1}_3`, `k${i + 1}`];
      source += `  ${n.ptab}[${i + 1}] = { ${fields.map((f, j) => `[${protoKeys[j]}] = ${f}`).join(', ')} }\n`;
    });
    const open = o.record
      ? `    local ${n.code}, ${n.pool} = P_[${protoKeys[0]}], P_[${protoKeys[1]}]\n`
      : `    local ${c0}, ${n.cols.slice(1).join(', ')}, ${n.pool} = ${[0, 1, 2, 3].map((j) => `P_[${protoKeys[j]}]`).join(', ')}, P_[${protoKeys[4]}]\n`;
    source += `  local ${n.wrap}\n  ${n.wrap} = function(P_, ${n.upv})\n    return function(...)\n${interpreter(open).replace(/^/gm, '  ')}    end\n  end\n`;
    source += `  return ${n.wrap}(${n.ptab}[1], {})(...)\nend)(...)\n`;
  } else {
    const p = protos[0];
    source += decodeCode(payloadOf(p), 'p1');
    source += kOf(p, 'k1');
    const open = o.record
      ? `    local ${n.code}, ${n.pool} = p1, k1\n`
      : `    local ${c0}, ${n.cols.slice(1).join(', ')}, ${n.pool} = p1_op, p1_1, p1_2, p1_3, k1\n`;
    // the lazy resolver stands in for IronBrew 1's: the child's body exists only once the CLOSURE runs
    source += `  local function ${n.resolver}(index, at)\n    return function(x) return "child " .. index .. " got " .. tostring(x) end\n  end\n`;
    source += `  local ${n.upv} = {}\n  local function Run(...)\n${interpreter(open)}  end\n  return Run(...)\nend)(...)\n`;
  }
  return { source, opcodes, names: n, opts: o, delta };
}

// ---- programs (this project's own; the references the lifted output is compared with) ---------------------------------------------------

/** 1 + 2 + ... + 10, printed: a loop with a conditional and an unconditional jump */
export const SUM = [{
  constants: [0, 1, 11, 'print', 'sum: '],
  code: [
    { op: 'LOADK', a: 1, b: 1 },
    { op: 'LOADK', a: 2, b: 2 },
    { op: 'LOADK', a: 3, b: 3 },
    { op: 'LOADK', a: 4, b: 2 },
    { op: 'LT', a: 'body', b: 2, c: 3, label: 'test' },
    { op: 'JMP', a: 'done' },
    { op: 'ADD', a: 1, b: 1, c: 2, label: 'body' },
    { op: 'ADD', a: 2, b: 2, c: 4 },
    { op: 'JMP', a: 'test' },
    { op: 'GETGLOBAL', a: 5, b: 4, label: 'done' },
    { op: 'LOADK', a: 6, b: 5 },
    { op: 'CONCAT', a: 6, b: 6, c: 1 },
    { op: 'CALL1', a: 5, b: 6 },
    { op: 'RETURN' },
  ],
}];

/** a table built and read back, a branch on a constant comparison, a global written and read */
export const TABLES = [{
  constants: ['print', 'tostring', 'x', 'y', 3, 4, 'big', 'small', 7, 'RESULT'],
  code: [
    { op: 'NEWTABLE', a: 1 },
    { op: 'LOADK', a: 2, b: 3 },
    { op: 'LOADK', a: 3, b: 5 },
    { op: 'SETTABLE', a: 1, b: 2, c: 3 },
    { op: 'LOADK', a: 2, b: 4 },
    { op: 'LOADK', a: 3, b: 6 },
    { op: 'SETTABLE', a: 1, b: 2, c: 3 },
    { op: 'GETTABLEK', a: 4, b: 1, c: 3 },
    { op: 'GETTABLEK', a: 5, b: 1, c: 4 },
    { op: 'MUL', a: 6, b: 4, c: 5 },
    { op: 'GETGLOBAL', a: 7, b: 1 },
    { op: 'GETGLOBAL', a: 8, b: 2 },
    { op: 'CALLR', a: 9, b: 8, c: 6 },
    { op: 'CALL1', a: 7, b: 9 },
    { op: 'SUB', a: 6, b: 6, c: 5 },
    { op: 'EQK', a: 'small', b: 6, c: 9 },
    { op: 'LOADK', a: 10, b: 7 },
    { op: 'JMP', a: 'out' },
    { op: 'LOADK', a: 10, b: 8, label: 'small' },
    { op: 'SETGLOBAL', a: 10, b: 10, label: 'out' },
    { op: 'GETGLOBAL', a: 11, b: 10 },
    { op: 'CALL1', a: 7, b: 11 },
    { op: 'RETURN' },
  ],
}];

/**
 * Nested functions with shared upvalues, two levels deep:
 *   local count = 10
 *   local function bump(n) count = count + n return count end          -- proto 2: reads and writes the parent's `count`
 *   print(bump(5)) print(bump(7)) print(count)                            -- 15, 22, 22
 *   local function twice(x) return bump(bump(x)) end                     -- proto 3: calls the parent's `bump`
 *   print(twice(5)) print(count)                                          -- 54, 54 (bump(5) = 27, bump(27) = 54)
 *   local function scaler(k) return function(v) return v * k end end      -- proto 4 makes proto 5, which captures proto 4's `k`
 *   local triple = scaler(3) print(triple(14))                            -- 42
 */
export const CLOSURES = [
  {
    constants: [10, 5, 7, 'print', 3, 14],
    code: [
      { op: 'LOADK', a: 1, b: 1 },
      { op: 'CLOSURE', a: 2, b: 2 },
      { op: 'LOADK', a: 3, b: 2 },
      { op: 'CALLR', a: 4, b: 2, c: 3 },
      { op: 'GETGLOBAL', a: 5, b: 4 },
      { op: 'CALL1', a: 5, b: 4 },
      { op: 'LOADK', a: 3, b: 3 },
      { op: 'CALLR', a: 4, b: 2, c: 3 },
      { op: 'CALL1', a: 5, b: 4 },
      { op: 'CALL1', a: 5, b: 1 },
      { op: 'CLOSURE', a: 6, b: 3 },
      { op: 'LOADK', a: 3, b: 2 },
      { op: 'CALLR', a: 4, b: 6, c: 3 },
      { op: 'CALL1', a: 5, b: 4 },
      { op: 'CALL1', a: 5, b: 1 },
      { op: 'CLOSURE', a: 7, b: 4 },
      { op: 'LOADK', a: 3, b: 5 },
      { op: 'CALLR', a: 8, b: 7, c: 3 },
      { op: 'LOADK', a: 3, b: 6 },
      { op: 'CALLR', a: 4, b: 8, c: 3 },
      { op: 'CALL1', a: 5, b: 4 },
      { op: 'RETURN' },
    ],
  },
  { // bump(n): n in register 1
    constants: [],
    code: [
      { op: 'GETUPVAL', a: 2, b: 1 },
      { op: 'ADD', a: 2, b: 2, c: 1 },
      { op: 'SETUPVAL', a: 2, b: 1 },
      { op: 'RETURN1', a: 2 },
    ],
  },
  { // twice(x) = bump(bump(x)): bump is the parent's register 2
    constants: [],
    code: [
      { op: 'GETUPVAL', a: 2, b: 2 },
      { op: 'CALLR', a: 3, b: 2, c: 1 },
      { op: 'CALLR', a: 3, b: 2, c: 3 },
      { op: 'RETURN1', a: 3 },
    ],
  },
  { // scaler(k): returns proto 5, which captures k (this function's register 1)
    constants: [],
    code: [
      { op: 'CLOSURE', a: 2, b: 5 },
      { op: 'RETURN1', a: 2 },
    ],
  },
  { // function(v) return v * k end
    constants: [],
    code: [
      { op: 'GETUPVAL', a: 2, b: 1 },
      { op: 'MUL', a: 3, b: 1, c: 2 },
      { op: 'RETURN1', a: 3 },
    ],
  },
];

/** the first instruction prints: reading the bytecode must never run it */
export const PRINT_FIRST = [{
  constants: ['print', 'EXECUTED'],
  code: [
    { op: 'GETGLOBAL', a: 1, b: 1 },
    { op: 'LOADK', a: 2, b: 2 },
    { op: 'CALL1', a: 1, b: 2 },
    { op: 'RETURN' },
  ],
}];

export const LABELS = { SUM: 'sum: 55\n', TABLES: '12\nbig\n', CLOSURES: '15\n22\n22\n54\n54\n42\n' };
