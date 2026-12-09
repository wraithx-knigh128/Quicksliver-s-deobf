// A generator of small IronBrew-1-shaped register VMs, for testing the devirtualiser end to end without third-party samples.
//
// The output has the structure the extractor reads (src/recover/ironbrew1-extract.js): a deserialiser that decodes a payload string into
// column-major instruction arrays (opcode column + operand columns, in a permuted order), a constant pool, and an interpreter whose loop reads
// `OP = COL[PC]`, dispatches through a binary-search tree of `if OP <= n` tests to one concrete handler per opcode, and advances PC after the
// handler. Every name is chosen by the caller, so the tests can check that roles are inferred from what the code does, not from its names.
//
// The programs are written for this project and run in the sandbox: they are the "authorised references" against which behaviour is compared.

// Instruction set: [name, handler text over A/B/C (operand reads), R (registers), K (pool), E (environment), PC]
const ISA = {
  LOADK: 'R[A] = K[B]',
  GETGLOBAL: 'R[A] = E[K[B]]',
  MOVE: 'R[A] = R[B]',
  ADD: 'R[A] = R[B] + R[C]',
  SUB: 'R[A] = R[B] - R[C]',
  MUL: 'R[A] = R[B] * R[C]',
  CONCAT: 'R[A] = R[B] .. R[C]',
  GETTABLE: 'R[A] = R[B][R[C]]',
  SETTABLE: 'R[A][R[B]] = R[C]',
  NEWTABLE: 'R[A] = {}',
  CALL1: 'R[A](R[B])',
  CALLR: 'R[A] = R[B](R[C])',
  LT: 'if R[B] < R[C] then PC = A end',
  EQK: 'if R[B] == K[C] then PC = A end',
  TEST: 'if R[B] then PC = A end',
  JMP: 'PC = A',
  RETURN: 'do return end',
  // a nested function: the child prototype is produced by a resolver called with the program counter, as IronBrew 1 does
  CLOSURE: 'R[A] = X(B, PC)',
};

/** A seeded pseudo-random generator (mulberry32), so a fixture is the same on every run. */
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const shuffle = (list, r) => { const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const lit = (v) => (typeof v === 'string' ? JSON.stringify(v) : String(v));

/**
 * @param {{op: string, a?: number|string, b?: number, c?: number, label?: string}[]} program  instructions; `a` of a jump is a label
 * @param {any[]} constants  the pool, 1-indexed in the program (K[1] is constants[0])
 * @param {{seed?: number, names?: object}} [opts]
 * @returns {{source: string, opcodes: object, names: object}}
 */
export function buildIb1Vm(program, constants, opts = {}) {
  const r = rng(opts.seed ?? 1);
  const n = {
    env: 'E', pool: 'K', reg: 'R', pc: 'PC', op: 'OP', run: 'Run', resolver: 'X',
    cols: ['C1', 'C2', 'C3', 'C4'],               // [opcode, A, B, C] before permutation of the operand columns
    ...(opts.names || {}),
  };
  // opcode values: distinct, scattered, permuted per seed
  const used = [...new Set(program.map((i) => i.op))];
  const values = shuffle(Array.from({ length: 60 }, (_, i) => i * 3 + 7), r).slice(0, used.length).sort((x, y) => x - y);
  const opcodes = Object.fromEntries(shuffle(used, r).map((name, i) => [name, values[i]]));
  // which operand column holds A, B and C
  const operandCols = shuffle(n.cols.slice(1), r);
  const colOf = { A: operandCols[0], B: operandCols[1], C: operandCols[2] };
  // Where the counter is advanced. 'loop' (default): the loop does `PC = PC + 1` after the handler, and a jump stores target - 1.
  // 'handler': the loop never advances; every non-jump, non-return handler advances PC itself, and a jump stores the absolute target.
  // The second is the canonical `while true do local OP = C[PC] ... end` interpreter (Lua's own luaV_execute is one). Both compute the same
  // program; they differ only in where the +1 lives, which is exactly what src/recover/regvm-layout.js normalises before lifting.
  const selfAdvance = opts.advance === 'handler';
  // labels -> pc
  const labels = {};
  program.forEach((ins, i) => { if (ins.label) labels[ins.label] = i + 1; });
  const rows = program.map((ins) => {
    const a = typeof ins.a === 'string' ? (labels[ins.a] - (selfAdvance ? 0 : 1)) : (ins.a ?? 0);
    return [opcodes[ins.op], a, ins.b ?? 0, ins.c ?? 0];
  });
  // payload: one "op,col1,col2,col3;" record per instruction, the operand fields in the file's column order
  const fieldOf = (row) => [row[0], ...n.cols.slice(1).map((c) => (c === colOf.A ? row[1] : c === colOf.B ? row[2] : row[3]))];
  const payload = rows.map((row) => `${fieldOf(row).join(',')};`).join('');
  // In the self-advancing variant, turn each raw ISA entry into a handler that moves the counter itself: an unconditional jump keeps `PC = A`
  // (absolute); a conditional jump gains an `else PC = PC + 1`; a `return` is left as the loop exit; anything else gets a trailing `PC = PC + 1`.
  const rawHandler = (name) => {
    const text = ISA[name];
    if (!selfAdvance) return text;
    if (text === 'PC = A') return text;                                              // unconditional jump: absolute target
    const m = /^if (.+) then PC = A end$/.exec(text);
    if (m) return `if ${m[1]} then PC = A else PC = PC + 1 end`;                      // conditional jump: advance when not taken
    if (/\breturn\b/.test(text)) return text;                                         // the VM's exit
    return `${text} PC = PC + 1`;                                                     // ordinary handler: advance after the effect
  };
  const handler = (name) => rawHandler(name)
    .replace(/\bR\b/g, n.reg).replace(/\bK\b/g, n.pool).replace(/\bE\b/g, n.env).replace(/\bX\b/g, n.resolver).replace(/\bPC\b/g, n.pc)
    .replace(/\bA\b/g, `${colOf.A}[${n.pc}]`).replace(/\bB\b/g, `${colOf.B}[${n.pc}]`).replace(/\bC\b/g, `${colOf.C}[${n.pc}]`);
  // a binary-search tree over the sorted opcode values
  const sorted = Object.entries(opcodes).sort((x, y) => x[1] - y[1]);
  const tree = (lo, hi, pad) => {
    if (lo === hi) return `${pad}${handler(sorted[lo][0])}\n`;
    if (hi === lo + 1 && r() < 0.5) return `${pad}if ${n.op} == ${sorted[lo][1]} then\n${tree(lo, lo, pad + '  ')}${pad}else\n${tree(hi, hi, pad + '  ')}${pad}end\n`;
    const mid = (lo + hi) >> 1;
    return `${pad}if ${n.op} <= ${sorted[mid][1]} then\n${tree(lo, mid, pad + '  ')}${pad}else\n${tree(mid + 1, hi, pad + '  ')}${pad}end\n`;
  };
  const [c0, c1, c2, c3] = n.cols;
  const source = `-- synthetic IronBrew-1-shaped VM (QuickSilver test fixture)
return (function(...)
  local ${n.env} = getfenv()
  local ${n.pool} = { ${constants.map(lit).join(', ')} }
  local ${c0}, ${c1}, ${c2}, ${c3} = {}, {}, {}, {}
  local count = 0
  for f0, f1, f2, f3 in ("${payload}"):gmatch("(%-?%d+),(%-?%d+),(%-?%d+),(%-?%d+);") do
    count = count + 1
    ${c0}[count] = tonumber(f0)
    ${c1}[count] = tonumber(f1)
    ${c2}[count] = tonumber(f2)
    ${c3}[count] = tonumber(f3)
  end
  -- child prototypes: in IronBrew 1 they are decrypted here, when CLOSURE runs; this fixture just builds them
  local function ${n.resolver}(index, at)
    return function(x) return "child " .. index .. " got " .. tostring(x) end
  end
  local function ${n.run}(...)
    local ${n.reg} = {}
    local ${n.pc} = 1
    while true do
      local ${n.op} = ${c0}[${n.pc}]
${tree(0, sorted.length - 1, '      ')}${selfAdvance ? '' : `      ${n.pc} = ${n.pc} + 1\n`}    end
  end
  return ${n.run}(...)
end)(...)
`;
  return { source, opcodes, names: n, columns: { opcode: c0, ...colOf } };
}

/** sum of 1..10, printed: a loop with a conditional and an unconditional jump, a global read, a concatenation and a call */
export const SUM_PROGRAM = {
  constants: [0, 1, 11, 'print', 'sum: '],
  program: [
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
};

/** a table built and read back, a branch on a constant comparison, string building */
export const TABLE_PROGRAM = {
  constants: ['print', 'tostring', 'x', 'y', 3, 4, 'big', 'small', 7],
  program: [
    { op: 'NEWTABLE', a: 1 },
    { op: 'LOADK', a: 2, b: 3 },
    { op: 'LOADK', a: 3, b: 5 },
    { op: 'SETTABLE', a: 1, b: 2, c: 3 },
    { op: 'LOADK', a: 2, b: 4 },
    { op: 'LOADK', a: 3, b: 6 },
    { op: 'SETTABLE', a: 1, b: 2, c: 3 },
    { op: 'LOADK', a: 2, b: 3 },
    { op: 'GETTABLE', a: 4, b: 1, c: 2 },
    { op: 'LOADK', a: 2, b: 4 },
    { op: 'GETTABLE', a: 5, b: 1, c: 2 },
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
    { op: 'CALL1', a: 7, b: 10, label: 'out' },
    { op: 'RETURN' },
  ],
};

/** a nested function created by CLOSURE and called: its body lives in a child prototype the main one does not contain */
export const CLOSURE_PROGRAM = {
  constants: ['print', 'hello'],
  program: [
    { op: 'CLOSURE', a: 1, b: 2 },
    { op: 'LOADK', a: 2, b: 2 },
    { op: 'CALLR', a: 3, b: 1, c: 2 },
    { op: 'GETGLOBAL', a: 4, b: 1 },
    { op: 'CALL1', a: 4, b: 3 },
    { op: 'RETURN' },
  ],
};

/** the first instruction prints: used to show that reading the bytecode never runs an instruction */
export const PRINT_FIRST = {
  constants: ['print', 'EXECUTED'],
  program: [
    { op: 'GETGLOBAL', a: 1, b: 1 },
    { op: 'LOADK', a: 2, b: 2 },
    { op: 'CALL1', a: 1, b: 2 },
    { op: 'RETURN' },
  ],
};
