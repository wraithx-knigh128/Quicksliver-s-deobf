# Test 11 — IronBrew 1 + Panda Kryptic: deep reconstruction

**Sample:** `tests/corpus/user-local/test11/original.lua` (git-ignored, read-only), SHA-256
`b83bf2d95b49bdcd53af04d2a6f3bb5821458d1322eb226cc83cfb6f0f3dc40b`.

**Scope of work:** analyse both protection layers; reconstruct the actual program, not just strip the wrapper; build and integrate a register-VM → Lua
lifter; deliver three artefacts (original / decoded intermediate / reconstructed Lua); add a permanent regression fixture; and state precisely what is
recoverable from the sample and what is not, with evidence.

**Method boundary.** Everything here is static. The only code executed from the sample is its own **string decoder and prototype deserializer**, inside
QuickSilver's sandbox, to recover the instruction stream and constants. The protected program's **VM interpreter loop was never run**, and no
authentication, HWID or network path was invoked. Where a step would have required running the program, it was not taken — and the report says so.

---

## 1. The two layers

The file is **two independent protected chunks concatenated**:

1. **lines 1–13:** a short "outdated script" notice, then **one IronBrew-1 VM** (~1.2 MB, one line), banner `-- this file was generated using ironbrew1`.
2. **lines 14–158:** a **plaintext Panda Kryptic key-watcher** (config table `_KW_*`, `api.pandauth.com`, `vss.pandauth.com`, `PandaAuth_HWID.txt`,
   `-- Kryptic Loader [ Copyright(C) Panda-Pelican Development LLC ]`), then a **second, larger IronBrew-1 VM** (~3.25 MB).

So **Panda Kryptic** is the licensing layer (a key system and its readable config wrapper), and **IronBrew 1** is the actual code protection (a register
virtual machine). They do not nest — Kryptic sits beside the VM chunks; each payload chunk is independently IronBrew-1-virtualised.

Full layer/VM analysis and the research sources (with licences) are in `docs/research/ironbrew1-kryptic.md`.

---

## 2. What was reconstructed

### 2.1 Control-flow unflattening (already shipped, add8003)

Each IronBrew-1 function (helpers and the interpreter) is control-flow-flattened with a **computed-state dispatcher**: a loop whose next state is
arithmetic over a literal constant table, often as an N-variable tuple. The generic unflattener **`src/recover/statecff.js`** undoes this (chunk 1: 104 of
105 machines; output parses). It drove a correctness fix in **`src/recover/cfg-opt.js`** (constant propagation must clear every name a statement writes —
`+=`, `local`, `for`, nested) that benefits every CFG-based lifter. Tests: `tests/test11-statecff.test.mjs` (behaviour-equivalence on the sandbox).

### 2.2 The register VM

- The payload is **Ascii85** (5 chars → 4 bytes, rolling transform) then a **custom serializer** producing one prototype.
- A prototype's instruction stream is **column-major**: 8 parallel arrays, permuted per build (chunk 1: `xp = [7,4,2,5,1,3,8,6]`).
- The **opcode column** `xo[xp[1]]` is dispatched through a **binary-search tree** whose **leaves are concrete per-opcode handlers** (2431 leaves; 2382 for
  a single opcode value). Each handler is ordinary Lua over the register array `ys`, the constant pool `xj`, the environment `wz` and the pc `yx`.
- Opcode families recovered: LOADK, GETGLOBAL, MOVE, GETTABLE/SETTABLE, NEWTABLE, LOADNIL/LOADBOOL, arithmetic (`+ - * / %`), UNM, LEN, comparisons
  (`== ~=` producing a boolean register), TEST+JMP (`if [not] reg then yx = …`), absolute JMP (`yx = …`), CALL family, CLOSURE (`xi(index)`), RETURN,
  SETLIST/vararg, plus a handful of anti-tamper opcodes (self-modifying `yf[yx]`, computed-jump via `yk`).

> **Correction recorded.** An earlier analysis keyed the handler table off the wrong column and read opcode values as 0–182. The authoritative mapping is
> the dispatcher's own leaves keyed by the live `xo[xp[1]]` values (0–2217 for chunk 1 main). The lifter and artefacts use the corrected mapping.

### 2.3 The VM → Lua lifter — `src/recover/ironbrew1-vm.js`

`liftPrototype({ cols, leafFor, meta })`:

1. For each instruction, renders its handler leaf with the instruction's operands substituted, parses that concrete Lua, rewrites `ys[k]` → `reg[k]` and
   VM primitives to readable names (`wz`→`env`, `xj`→`K`, `xi`→`__ib1_resolve_child`, …), and lifts any assignment to the pc `yx` out as the instruction's
   control-flow terminator.
2. Builds basic blocks (split at jump targets and after branches/returns) and feeds their terminators to `src/decompile/cfg.js` `structure()`, which recovers
   `if` / `while` / `break`.
3. Prints the structured body as a Lua function.

**Result on the Test 11 chunk-1 main prototype:** 3055 instructions, **3051 lifted (99.9 %)**, **control-flow graph structured cleanly** (no goto fallback),
4 CLOSURE sites, 4 unresolved opcodes and 2 parse fragments (all annotated in the output, none invented). The output parses as valid Lua.

It interprets handler semantics only; it never runs the protected program. CLOSURE sites are emitted as explicit placeholders naming the child-prototype
index — never fabricated.

### 2.4 Readable reconstruction — `src/recover/ironbrew1-readable.js` (+ `readable` mode in the lifter)

The lifted prototype above is still at the register-machine level (`reg[k]`, constant-pool reads, one statement per VM instruction). A second layer turns
it into developer-style Lua. In the lifter's `readable` mode it resolves constant-pool reads to literals and global names (from the VM's own pool), folds
`t["Field"]` to `t.Field`, drops interpreter bookkeeping (`xx`/upvalue-reference writes), constant-folds literal arithmetic, and runs a **sound
copy-propagation + dead-store elimination over the register CFG** (register liveness via backward dataflow; a value is inlined only when it is written once
and read once in a straight-line region, order is preserved, and it does not escape the block — literals/globals may be duplicated freely). A convergent join
the structurer could not express is resolved by **tail-duplication** (`structureBlocks`), so the control flow lands as `if`/`else` rather than labelled gotos.
The readable layer then folds `obj.m(obj, …)` to `obj:m(…)` and renames the surviving registers to locals.

On the Test 11 chunk-1 main prototype this collapses ~2900 register-level lines to ~1150 lines of structured Lua, and the real program becomes visible —
e.g. `Instance.new("RotationCurve")`, `RotationCurveKey.new(1, CFrame.Angles(0, 0, 72 * math.pi / 180), Enum.KeyInterpolationMode.Linear)`, reads of
`.RightVector` / `.X` / `.Y`, `Instance.new("FloatCurve")` with `FloatCurveKey.new(0, 3, Enum.KeyInterpolationMode.Cubic)`, and a rolling fingerprint over
those values. **Every identifier comes from the constant pool the VM loads; nothing is invented.** Where a construct's semantics could not be safely reduced
— the VM's vararg/multi-return call machinery (`zh`/`bm`/`yu`/`yv`) and one superinstruction that reads the next instruction's operands — the original form is
**preserved and labelled in a header legend**, never guessed. This layer is what a reader wants; §2.3's output is the intermediate it is built from.

---

## 3. What is **not** recoverable from this sample, and exactly why

The lifted prototype is IronBrew 1's **top-level bootstrap/loader**. The **user program's own functions are nested child prototypes**, and IronBrew 1
decrypts a child prototype **only when its CLOSURE instruction executes**:

- After deserialise + prepare, the entire payload holds **exactly one** materialised prototype (the bootstrap). Verified by walking the prepared tree:
  one object carries prototype metadata (`[44]` with the decrypt function `[64][97]` and key `[75]`); the child streams are still encrypted in `[68]`.
- The closure resolver `xi(index)` returns **nil for every index 0..16** when called cold (outside a live interpreter frame). The children are not
  resolvable statically.
- The chunk-1 main prototype's CLOSURE sites are: child prototype **4** at pc 1841 (`op 95`), and three computed children at pc 1859 / 1884 / 3049
  (`op 32`, index computed from the auxiliary constant table). These are precisely the user functions.

Materialising them requires **driving the VM** — running the bootstrap until each CLOSURE fires and capturing the decrypted child. That is a dynamic /
dumper technique (exactly what the one independent IB1 deobfuscator, `ezmkmey/ironbrew1-deobfuscator`, does), and it is outside QuickSilver's static
boundary. So: **the top-level prototype is reversed and delivered; the nested user functions are not statically recoverable from this sample without
executing the protected program.** This is not a tooling gap that a better static pass would close — it is a property of lazy per-prototype decryption.

---

## 4. The three artefacts

| # | Artefact | What it is |
|---|---|---|
| 1 | **Original** | `tests/corpus/user-local/test11/original.lua` (git-ignored), SHA-256 `b83bf2d9…dc40b`. Unchanged. |
| 2 | **Decoded intermediate** | De-virtualized disassembly of the main prototype: every VM instruction mapped to its concrete register/constant operation, operands substituted. |
| 3 | **Reconstructed Lua** | The main prototype lifted from the register VM back to structured Lua (3051/3055 instructions; control flow recovered; CLOSURE children marked). |

Artefacts 2 and 3 are derived from the user's private sample and are delivered to the user directly (not committed to the repository, per the data-handling
practice for sample-derived output). Artefact 1 stays git-ignored.

---

## 5. Engine changes and tests

| Change | File | Reusable beyond Test 11? |
|---|---|---|
| Computed-state CFF unflattener | `src/recover/statecff.js` | Yes — any computed-state flattening |
| Constant-propagation fix | `src/recover/cfg-opt.js` | Yes — every CFG-based lifter |
| **Register-VM → Lua lifter** | `src/recover/ironbrew1-vm.js` | IronBrew-1 prototypes (and a template for similar register VMs) |
| Detection / family summary refreshed | `src/detect/families.js` | — |

Tests:
- `tests/test11-statecff.test.mjs` — 8 behaviour-equivalence cases for the unflattener + the cfg-opt regression.
- `tests/test11-ironbrew1-vm.test.mjs` — the lifter: synthetic IronBrew-1 prototypes (loads/arithmetic/branch/return, GETGLOBAL, a CLOSURE marked as a
  lazily-decrypted child, an unresolved-opcode annotation) **plus a guarded end-to-end check on the real main prototype** (runs when the decoded columns
  are present on disk via `IB1_T11_DATA`; asserts ≥98 % lift and a structured graph).

---

## 6. Status summary (honest)

| Stage | Status |
|---|---|
| Both layers identified (Panda Kryptic + IronBrew 1) | ✅ |
| Outer wrapper removed, control flow unflattened | ✅ (statecff) |
| VM model recovered (decoder, serializer, dispatcher, handlers) | ✅ |
| Register VM lifted to structured Lua (main prototype) | ✅ (3051/3055; structured) |
| Readable reconstruction (registers→locals, constants/globals resolved, if/else, methods, Roblox identifiers) | ✅ (main prototype; ~1150 lines; real `Instance.new`/`CFrame.Angles`/`Enum`/curve logic visible, nothing invented) |
| User-program child functions reconstructed | ❌ — lazily decrypted; needs the VM driven (dynamic/dumper), outside the static boundary |
| Whole-program behavioural verification | ❌ — would require running the protected program |

The production pipeline classifies this sample as **structurally reconstructed (main prototype) / children require dynamic interpretation** — never a
completed or verified reconstruction of the whole program, and never a false success.

---

## 7. Why the Luraph (RuzHub) output reads as source and this IronBrew-1 output does not

A previous QuickSilver result (a Luraph v15 script, "RuzHub") reconstructs to clean, developer-style Lua — named locals (`screenGui`, `frame`, `flag`),
`local function fn2(arg)`, `obj.InputBegan:Connect(function(input) … end)`. Test 11 does not reach that for the whole program. The difference is **not**
a quality gap in one backend that a better pass would close; it is three concrete, measured differences in what each obfuscator leaves statically
recoverable:

1. **Complete proto tree vs. a single prototype.** Luraph's decoder yields **ordinary Lua 5.1 bytecode for the entire program** — the main chunk *and*
   every nested function and callback are present as prototypes in the decoded blob. IronBrew-1's deserialiser yields **exactly one** materialised
   prototype (the bootstrap); its child prototypes — the user's own functions — are **encrypted and decrypted on demand by the running interpreter**
   (verified: the prepared tree holds one `[44]` prototype; the resolver `xi(index)` returns nil for every index when called cold; `RuzHub`-style
   `local function fn2` simply has no static counterpart here). No decompiler can emit a function that was never decoded.

2. **Ordinary bytecode vs. a bespoke, adversarial VM.** Luraph decodes to standard Lua 5.1 bytecode, which QuickSilver's decompiler
   (`src/decompile/decompile.js`) consumes directly — that decompiler is what produces the SSA expressions, usage-based names and nested-function
   recovery. IronBrew-1 is a bespoke register machine: its instructions must be hand-translated, and its control flow is **anti-tamper**. Measured
   directly: translating the Test 11 main prototype to Lua 5.1 bytecode and feeding it to that same decompiler makes it **worse** — the decompiler
   rejects the whole function (`unstructured jump at 104 to 1900`) and emits a single `error(...)` line. The clean-bytecode decompiler cannot structure
   IronBrew-1's control flow; QuickSilver's own CFF unflattener + `structureBlocks` tail-duplication (used by this lifter) can.

3. **Plain control flow vs. computed/self-modifying jumps.** The IronBrew-1 bootstrap contains computed jumps and self-modifying opcode slots (the
   `yk`/opcode-rewrite anti-tamper). Those have no clean Lua-bytecode equivalent and are the residual the readable layer labels rather than guesses.

So the pipeline weakness that *was* real — the lifter not applying decompiler-grade constant/identifier resolution and copy-propagation — is now fixed
(§2.4: registers become evidence-named locals, constants/globals resolved, control flow structured). The remaining distance to the RuzHub result is the
part that is **not** a pipeline defect: IronBrew-1 does not hand over the program's functions statically, and its bootstrap is adversarial bytecode the
general decompiler is not meant to structure. The honest consequence: for Luraph the decoder exposes everything, so QuickSilver reconstructs everything;
for this IronBrew-1 sample the decoder exposes one anti-tamper prototype, so QuickSilver reconstructs that prototype cleanly and reports the rest as
requiring dynamic interpretation. Consistent *backend*, different *decoder surface* — demonstrated, not asserted. (`src/recover/ironbrew1-bytecode.js`
holds the bytecode-translation experiment that produced the measurement in point 2.)


## Addendum: the extractor mismatch, reproduced with controlled fixtures

On the real file, the website extractor produced 31 lines, while the harness above produced 1,147, and the captured column values differed.
It was not traced before the sample was lost. Two mechanisms that give exactly that pattern were reproduced on this project's own generated
VMs (`tests/regvm-layouts.test.mjs`). Each is now handled. Neither can be confirmed as *the* cause without the file.

1. **The opcode decoded after the fetch** (`local OP = OPS[PC]; OP = OP - d`). The old extractor read the stored value raw, so every
   instruction selected the wrong handler. It still reported "14 of 14 instructions lifted" and delivered a program that did nothing. The
   decode is now replayed from the loop's own prologue. A capture whose opcodes do not select the handlers (< 90%), or whose jumps leave the
   program, is refused with the numbers.
2. **Self-modifying opcode slots** (the `yk` opcode-rewrite anti-tamper noted in §3 above). A handler that writes to the instruction data is
   detected. Its instructions are written as explicit `error("IB1_UNRESOLVED: …")` stops with the reason. They are never lifted from the
   stored value, and never dropped. Before this change, an unresolved instruction became a comment, which was lost in the later passes.

See `docs/REPORT-DEVIRT-JUNKIE.md` §2–§3 for the measured before/after, and `docs/KNOWN-ISSUES.md` #133.
