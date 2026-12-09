# Report: bytecode devirtualization and Junkie

Branch `ccr-17f6469c-lf3p64`.

- **First round** (`66e5ce3` … `693ca66`): Junkie cleanup and the first IronBrew 1 step (main prototype, decision-tree dispatch only).
- **This round** (`76c79f2`, `f4310f7` and the commit that updates this report): the general register-VM devirtualizer, nested functions,
  the Junkie loader kept exactly as supplied, and the four evidence categories with a four-line code header.

The following were never done:
- running a protected program;
- calling an authentication, HWID, licence or delivery route;
- sending a key;
- contacting the Junkie delivery endpoint;
- committing output made from a private sample.

On a real file, the only code the IronBrew 1 step runs is the file's own **deserialiser and prototype builder**. It runs in QuickSilver's
sandbox, which has no network, no files and a time and fuel budget. It is stopped before the first VM instruction, and no handler is ever
called. The tests also run whole programs in that sandbox, and on PUC Lua 5.1, to compare behaviour. Those programs are this project's own:
generated VMs and a synthetic Junkie script.

## Summary

| | Genuinely recovered (exact, from the file's data) | Inferred (reconstructed by QuickSilver) | Still unresolved | Evidence |
|---|---|---|---|---|
| **Register VMs (IronBrew 1 style)** | The instruction stream, opcodes, operands and constant pool, read by replaying the file's own fetch and decode. Each opcode's meaning, read from its handler's code. Nested functions whose prototype records the file builds before the VM starts. | Statements, expression nesting and structured control flow. Local names. How nested functions share their parent's variables (written as Lua upvalues). Parameters (the registers a function reads before writing). | Nested functions the VM decrypts only when a CLOSURE runs (`__ib1_resolve_child(...)`). Instructions no handler explains, including handlers that rewrite the instruction data (`IB1_UNRESOLVED` stops with the reason). Layouts outside the model, which are refused with the exact reason. | 384 lifts per test run in the sandbox, all printing exactly what their VM prints; 48 more checked on PUC Lua 5.1 (§6) |
| **Junkie** | The key-checking loader, byte for byte as supplied, apart from the removed no-op marker line. All 14 stages are labelled. The creator's code. | Region labels and stage labels (comments only) | The protected program: it is delivered only at run time, to a valid key. **Payload unavailable.** | `tests/junkie-regions.test.mjs` compares the loader text with the supplied text |
| **Luraph v15** | The instructions reached through their handlers, and the constants decoded by the file's own decoder | Statements and control flow | Runtime-keyed jump targets and decryption keys (`LURAPH_UNRECOVERED`); unlifted closures; unreached instructions. Each is listed with what is missing and its effect. | `tests/provenance.test.mjs` |

Cosmetic changes (Junkie branding, banners, the no-op marker) are reported only as **Cosmetic**, never as reconstruction.

## 1. The register-VM devirtualizer (`src/recover/regvm-layout.js`, `ironbrew1-extract.js`, `ironbrew1-vm.js`, `ironbrew1-readable.js`)

Nothing is matched by name. Every name in the file can be anything, including the names the lifter uses for itself (`reg`, `env`, `upvals`,
`xj`, …). The tests use those names adversarially.

### 1.1 Finding the dispatcher

Every loop is read as **prologue → dispatch → epilogue**:

- **Prologue.** One of:
  - a column fetch: `local OP = OPS[PC]`;
  - a record fetch: `local I = CODE[PC]; local OP = I[k]`.

  It may also have a decode that changes the opcode after the fetch (`OP = OP - d`, any arithmetic of the opcode and constants), prefetched
  operands, and a counter advance placed *before* dispatch.
- **Dispatch.** One of:
  - a decision tree of `OP <, <=, >, >=, ==, ~= n` tests (the number on either side; `else` is the complement);
  - a handler table: `H[OP](args)`, or `local D, V = H[OP](…)` followed by `if D then return V end`.

  Handler functions may be built by assignment, in a table constructor, or in a loop. They may take the operands as arguments or share them
  as upvalues.
- **Epilogue.** The counter advance and the exit test.

The counter must advance exactly once per step.

Each candidate needs:
- at least two handlers;
- a register write keyed by an operand;
- a jump or an exit.

The strongest candidate is lifted. A loop that has a dispatcher's shape but fails these checks is listed as rejected, with the reason. One
example is a type-tag constant decoder.

**Refusals.** These layouts are refused with the exact reason, and the input is kept unchanged. Examples:
- "the loop runs a call before dispatch (check()), so the handler is not the only thing each step does";
- "the loop never advances the counter PC by one; handlers that move it themselves are not supported";
- "the loop advances the counter PC 2 times per step";
- "the loop defines a function before dispatch";
- "has a dispatcher's shape but is not a register VM: …".

The pipeline step is then `skipped`, with that reason in its detail.

### 1.2 Opcode semantics

Every operand read becomes one normalised leaf. That covers:
- `COL[PC±n]`;
- `I[k]`;
- `CODE[PC][k]`;
- prologue-defined names;
- handler parameters bound to call arguments.

The handler body is then read for what it does: register write, constant load, global read or write, arithmetic, comparison and jump, call,
return, upvalue read or write, closure creation. A handler the reader cannot explain is not guessed. Its instructions are counted, and each
is written into the output as an explicit stop with the reason, for example
`error("IB1_UNRESOLVED: opcode 115: not lifted, the handler writes to the instruction data (C1[PC]) (instruction 7)")`. It is the same
convention as Luraph's `LURAPH_UNRECOVERED`.

It is a stop, not a comment, because comments are lost in the later passes. Before this round such an instruction vanished without trace. A
loop whose step was not lifted became an endless loop (`while n2 < n3 do end`), which is silent deletion of executable logic. Now the program
raises with the reason when it reaches that point.

### 1.3 Recovering the instruction stream

A Lua closure is built from the loop's **own prologue**. It is inserted just before the loop in a copy of the file, and it replays the fetch
and the decode for every program counter.

Only that copy runs, in the sandbox. Every handler call is removed from the replay, so no instruction executes. A test confirms this for every
layout: the program's first instruction is a `print`, and nothing is printed.

For prototype tables, the capture walks the prototype records breadth-first. It is a pure table read through the CLOSURE handler's prototype
argument.

**Validation.** A capture is lifted only when all of these hold:
- at least 90% of the instructions select a handler;
- every jump target is inside the program;
- the program-counter shift is constant.

Otherwise the step is refused with the numbers, for example "only 3 of 14 instructions select a handler".

### 1.4 Functions, closures and upvalues

When a CLOSURE handler builds a child from a prototype record that exists before the VM runs, the child is lifted as a real nested Lua
function.

Upvalues are classified:
- `registers`: the child receives the parent's register table, so it shares the parent's locals by reference;
- `inherit`: the child receives the parent's upvalue table;
- `unknown`: the site stays a marker with the reason.

Registers a child captures are excluded from copy-propagation and dead-store elimination, so sharing is never broken. A child is never
inlined. Parameters are the registers a function reads before writing them.

When the VM decrypts a child only when the CLOSURE runs (IronBrew 1's lazy resolver), the body does not exist in the file. The site stays an
explicit `__ib1_resolve_child(proto, pc)` call with the VM's own arguments. Nothing is invented.

## 2. Before / after (measured)

The same inputs were run through the previous milestone (`693ca66`) and the current code. Both outputs were then run in the sandbox and
compared with the VM.

| Input (generated, this project's own programs) | `693ca66` | Now |
|---|---|---|
| Handler table, one record per instruction, counter advanced before the handler, opcode decoded after the fetch, prototype table with 4 nested functions, plus a decoy decoder loop (84 lines) | Lifted the **decoy** constant-decoder loop as if it were the VM: 6 instructions, 0 lifted. The output was VM scaffolding notes and **printed nothing**. The VM prints `15 22 22 54 54 42`. Header: 23 lines. | Main function and **4 nested functions lifted**, 35 of 35 instructions. The output prints **`15 22 22 54 54 42`**, the same as the VM. Header: 4 lines. |
| Decision tree, opcode decoded after the fetch (`OP = OP - 2`); the Test 11 mechanism, §3 | Reported "14 of 14 instructions lifted, control flow structured", verdict *syntax-valid, unverified*. The delivered program was `return`: it **printed nothing**, while the VM prints `sum: 55`. | 14 of 14 lifted, decode reported as `OP = OP - 2`. The output prints **`sum: 55`**. |
| Decision tree, three nested functions built lazily by a resolver | 22 instructions lifted, children 2, 3, 4 marked | The same: three `__ib1_resolve_child(...)` sites; Unresolved: "3 nested functions built at run time". No body is made up. |
| Junkie-published script (synthetic) | The loader was reprinted by the code printer (layout changed, parentheses dropped, the step reported 7 folds). Header: 22 lines. | The loader is **exactly as supplied** (verbatim splice, checked by reparse), and the 14 stage labels are inserted as comment lines. Header: 4 lines. |

The handler-table VM's dispatcher (input excerpt):

```lua
      H[22] = function() R[A_] = E[K[B_]] end
      H[205] = function() R[A_] = R[B_] + R[C_] end
      H[268] = function() R[A_] = W(PT[B_], R) end
      …
      while true do
        local I = CODE[PC]
        local OP = I[1]
        OP = OP - 2
        …
        local DONE, RV = H[OP]()
```

After (website pipeline; complete output):

```lua
-- QuickSilver recovery report: RECOVERED (confidence high, 0.90). Full analysis: the results page and the Markdown report.
-- Exact: the ironbrew1 VM program (instructions and constants); its globals, strings and numbers; 4 nested functions | Reconstructed: statements and control flow; upvalues and parameters of nested functions; 6 control-flow simplifications; +3 more
-- Unresolved: none | Cosmetic: none
-- (end of report)

local num = 10

local function fn(param)
  local num1 = num + param
  num = num1
  return num1
end

print(fn(5))
print(fn(7))
print(num)

local function fn1(param)
  return fn(fn(param))
end

print(fn1(5))
print(num)

local function fn2(param)
  local function fn(param1)
    return param1 * param
  end

  return fn
end

print(fn2(3)(14))
return nil
```

`print`, `10` and `3` are the program's own constants. `num`, `fn` and `param` are inferred names, and the header lists them under
Reconstructed. `fn` updating `num` is the register sharing the VM performs, and it is kept.

With lazily built children:

```lua
-- Unresolved: 3 nested functions built at run time (__ib1_resolve_child) | Cosmetic: none
local value = __ib1_resolve_child(2, 2)
print(value(5))
```

## 3. The Test 11 mismatch

**What was observed** (before the sample was lost): on the real IronBrew 1 / Panda Kryptic file, the old Test 11 harness produced 1,147
lines, and the website extractor produced 31. The captured column values differed.

**What was reproduced with controlled fixtures.** A VM that changes the opcode after fetching it (`local OP = OPS[PC]; OP = OP - d`) makes
the old extractor read the raw stored value. Every instruction then selects the wrong handler. The result still parses, still reports
"14 of 14 instructions lifted", and delivers a program that does almost nothing (§2, second row). That is the same pattern as Test 11: a
short output with every instruction "lifted" and captured values that differ.

**What changed.**
- The decode is read from the loop's own prologue, replayed per instruction, and reported (`detail.decode`).
- Validation now refuses a capture whose opcodes do not select the handlers, or whose jumps leave the program. A wrong capture can no longer
  be delivered as a success.
- Regression tests: "Test 11 regression" (deltas 1, 3 and 7) and "validation: a capture whose opcodes do not select the handlers is
  refused".

**What cannot be verified.** Whether the real Test 11 file decodes its opcode after the fetch, or differs in another way, cannot be checked
without the file.

The other candidate causes:
- a second dispatcher-shaped loop chosen instead of the VM (now ranked and validated);
- a capture taken too early;
- a column that is not the opcode;
- **self-modifying opcode slots.** `docs/REPORT-TEST-11.md` records that the Test 11 VM rewrites opcode slots at run time (the `yk`
  anti-tamper). A static capture reads the stored value. A handler that writes to the instruction data is now detected, and its
  instructions become `IB1_UNRESOLVED` stops with that reason. They are never lifted as if the stored value were the one dispatched. The
  regression test is "a handler that rewrites the instruction data".

All of these would now be caught: refused with numbers, or marked in place.

The step's result on real IronBrew 1 output nevertheless stays **unverified** until the sample is re-supplied (#133).

## 4. Evidence categories: Exact, Reconstructed, Unresolved, Cosmetic

`recoveryStatus()` (`src/recover/provenance.js`) reads what each step reported, never the output text. It returns:
- `exact`;
- `reconstructed`;
- `unresolved` (each item with `missing` and `effect`);
- `cosmetic`;
- `protectionRemoved`.

**The code header is four lines**, and it never grows:

```lua
-- QuickSilver recovery report: <result> (confidence <level>, <score>). Full analysis: the results page and the Markdown report.
-- Exact: <up to 3 items> | Reconstructed: <up to 3 items; obfuscator checks removed are named here>
-- Unresolved: <up to 2 items, with their markers> | Cosmetic: <up to 2 items>
-- (end of report)
```

On untouched plain code it is a single line, "Nothing to recover: …". The header is plain ASCII, because the website shows the program as
bytes and a curly quote would appear as a control character. The e2e suite caught this.

**Everything else** is in `report.details`:
- recognition evidence;
- every step;
- the VM's own description;
- each unresolved item with what is missing and its effect;
- the NEXUS notes.

It is shown in four places:
- the Deobfuscate results page ("What the output is made of" with all four categories, and "Analysis details");
- the workbench inspector;
- the VM tab;
- the Markdown report.

**The same reporting covers Luraph v15:**
- runtime-keyed jump targets and decryption keys appear as "N runtime-keyed jump targets or keys (LURAPH_UNRECOVERED)";
- unlifted closures and unreached instructions appear the same way;
- in the details, each says what is missing (the key exists only while the program runs) and its effect.

## 5. Junkie

- **The key-checking loader is kept exactly as supplied.** Nothing is folded, renamed or removed in it. The printer never touches it: the
  statement is a `Verbatim` node holding the source slice, with the stage-label lines inserted, and a reparse check confirms it.
- **All 14 stages are labelled:**
  1. key read;
  2. failure handler;
  3. request-function probe;
  4. guard: no key;
  5. guard: no request function;
  6. timed request wrapper;
  7. delivery request;
  8. denial check;
  9. denial handling;
  10. link follow;
  11. final check;
  12. compile the delivered body;
  13. compile check;
  14. run.

  `tests/junkie-cleanup.test.mjs` checks that each label is in the output.
- **The round-trip validation compares the verbatim text as the statements it is**, so the loader's own layout does not count as a
  difference. That holds across NEXUS's repeated passes too.
- **Retained Junkie items, and why**, as listed on the page and in the Markdown, each with its reason:

  | Item | Why it stays |
  |---|---|
  | Kick messages and error-prompt titles | Executed. |
  | Request URLs | Executed. |
  | `LaunchJunkie` configuration | Executed. |
  | The tamper-warning string the stub passes to a function | Executed. |
  | The author's comments that mention Junkie | The author's own text, not branding. |

  Removed only after proof that they are inert: the banner box, the console banner, the `("JNKIE Loader - …"):sub(1,1)` marker statement,
  and branding lines.
- **The protected program is reported unavailable.** It is never in the file. Nothing was requested from the delivery route, and no key was
  sent.

The cleanup rules (`src/recover/junkie-cleanup.js`):

| Kind | Removed when | Never removed |
|---|---|---|
| branding-comment | a line or stretch matches the vendor's banner forms ("protected/obfuscated by Junkie", the brand alone, jnkie.com, discord.gg/junkie, "Junkie Loader vN"); decoration is removed only inside a stretch that contains branding | the author's sentences that mention Junkie; QuickSilver's own labels |
| deterrent-marker | `("JNKIE …"):sub(1,1)` as a statement, and nothing in the file could change a string method (no assignment to `string` or its fields, no metatable or hook function call) | the same text anywhere it is used |
| console-banner | `print`/`warn`/`rconsoleprint`/`printconsole` is the environment's own, and every argument is a branding literal | any call with a non-literal argument |
| banner-local | a local holding only branding that nothing reads | a local that is read |
| residue | a `do end` emptied by the removals above | any non-empty block |

## 6. Test results

| Suite | Result |
|---|---|
| `tests/regvm-layouts.test.mjs` (new) | 14 tests: the layout matrix; layout description; opcode variation under 12 seeds; the Test 11 regression; validation refusals; decoys; unsupported shapes; nested functions lifted; lazy markers; upvalue-kind marker; self-modifying opcode slots as explicit stops; no instruction runs during capture; pipeline; PUC Lua 5.1. The matrix compares **384 lifts** per run (16 layouts × 3 programs × 4 variants × 2 seeds), each printing exactly what its VM prints. The oracle compares **48** (16 × 3) on PUC Lua 5.1. |
| `tests/ib1-devirt.test.mjs` | 12 pass |
| `tests/provenance.test.mjs` | 8 pass. Covers the four categories in the status, the code header and the Markdown, and Luraph runtime-keyed items in the header. |
| `tests/junkie-cleanup.test.mjs`, `junkie-regions`, `xxxiv-junkie-mechanism` | pass: the loader verbatim, 14 stages labelled, retained items listed |
| **Full unit suite with the reference Lua runtimes** (`QS_LUA_PYTHON=.runtime/venv/bin/python npm test`) | 1,541 tests, **1,465 pass, 0 fail, 76 skipped** (§6.1) |
| **Browser e2e** (`npm run test:e2e`, Chromium) | 92 tests, **83 pass, 0 fail, 9 skipped**: 6 need the Luraph engine (not distributed), 3 need local samples. Its first run after the header change caught 8 tests reading the old header and the curly quote shown as a control byte; both were fixed. |

### 6.1 The 76 skipped unit tests, by actual reason

None of these is counted as passing. Each skip now prints its exact reason; four bare skips were given one in this round.

| Reason | Tests | Could an authorised replacement be used? |
|---|---|---|
| A private sample supplied for analysis is not in this environment. Git-ignored by policy: the Junkie UI loaders, `MainLoader.lua`, `Tech-hub.lua`, `RideAPet.lua`, Test 8 and Test 11, the Luraph v15.2 compressed sample, the LuaQ samples, MoonVeil, Volt, terrorlua, the sample collection. | 47 | Partly. Generated replacements already cover the *mechanisms*: the register-VM fixtures for IronBrew 1 / Test 11, and the synthetic Junkie script for Junkie. They cannot stand in for *measurements* on the real files, so these tests stay skipped. |
| The Luraph engine binaries are not installed. The engine is unlicensed and not distributed (`api/_engine/luraph/NOTICE.md`). | 20 | No. Re-integrating it is out of bounds. |
| Generated fixtures of third-party obfuscators whose licence forbids committing the output: Colisseum, AztupBrew, XFuscator, rbxlua, lennyobf, Vault, `obfuscated-local`. | 8 | Yes, with `tests/corpus/tools/gen_external.py`, which runs each public tool on this project's own programs. In this session the run was **stopped by the environment's permission check**, because it executes freshly downloaded third-party code. It needs your approval. |
| Live network test, opt-in (`QS_LIVE_GITHUB=1`) | 1 | Not needed: the offline tests cover the same code with a recorded network |

## 7. Limitations (all recorded in `docs/KNOWN-ISSUES.md`)

- **Real IronBrew 1 output is unverified (#133).** The mechanism behind the Test 11 mismatch is reproduced and guarded against, but it is
  not confirmed on the real file (§3).
- **Lazily decrypted nested functions (#127)** stay `__ib1_resolve_child(...)`. Their bodies are created by running the program, which is out
  of bounds.
- **Self-advancing dispatch loops (#134) are now supported for the decision-tree layout.** The canonical `while true do local OP = C[PC] … end`
  interpreter, where the loop body never advances the counter because each handler moves it itself (`PC = PC + 1` to fall through, `PC = <target>`
  to jump — the shape of Lua's own `luaV_execute`), is recognised and lifted with bias 0 (absolute jumps). The reader drops the per-handler
  advance, which reduces it to the loop-advance form; the lift is byte-identical to the same program built the loop-advance way, and runs
  output-for-output like its VM over 3 programs × 4 builds (`tests/ib1-devirt.test.mjs`).
- **Layouts still outside the model (#134)** are refused with the reason, and the input is kept:
  - a call, a function definition or a table write before dispatch;
  - a loop that genuinely never advances the counter (no per-handler advance either), or advances it more than once per step;
  - a self-advancing *handler table* (the advance lives in each handler function — not yet exercised);
  - a statement after the handler other than the advance and the exit test;
  - handler results that are kept but never tested for leaving the VM.
- **Luraph v15 runtime-keyed barrier (#129)** is unchanged in substance. It is now reported in the same four categories.
- **The status is per step, not per line (#135).**

## 8. Remaining work

1. Re-supply the private samples into `local/`:
   - the Test 11 original and protected file: confirm or rule out the decode-after-fetch cause, #133;
   - the IronBrew 1 corpus;
   - the Luraph samples;
   - the Junkie UI loaders.
2. With your approval, run `gen_external.py` to produce the eight third-party fixtures locally (git-ignored).
3. Per-node provenance, so exact and reconstructed text can be marked line by line (#135).
