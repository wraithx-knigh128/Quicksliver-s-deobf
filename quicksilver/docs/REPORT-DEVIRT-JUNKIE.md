# Report: bytecode devirtualization and Junkie cleanup

Branch `ccr-17f6469c-lf3p64`. The work starts after `1de7872` (Luraph v15 clean-up). The commits are `66e5ce3` (Junkie), `61086b1` (IronBrew 1
devirtualizer and status), and the commit that adds this report.

The following were never done:
- running a protected program;
- calling an authentication, HWID, licence or delivery route;
- sending a key;
- contacting the Junkie delivery endpoint;
- committing output made from a private sample.

No third-party sample was available in this round (see §5). On a real file, the only code the new IronBrew 1 step runs is the file's own
**deserialiser**. It runs in QuickSilver's sandbox, which has no network, no files and a time and fuel budget, and it is stopped before the
first VM instruction. The tests also run whole programs in the same sandbox to compare behaviour. Those programs are this project's own:
the generated VMs and the synthetic Junkie script.

## Summary

1. **Junkie cleanup is part of the normal Deobfuscate workflow**, with no separate button. It removes only:
   - branding comments and banners;
   - the deterrent marker (`("JNKIE Loader - …"):sub(1,1)`);
   - unread banner locals;
   - console banners;
   - an emptied `do end`.

   Each item is removed only when the code proves it is inert. Junkie text that the program executes is kept and listed. That covers Kick
   messages, error-prompt titles, request URLs and `LaunchJunkie` configuration. Cleanup is reported as **cosmetic** (`detail.cosmetic`),
   separately from reconstruction, in four places: the report header, the unified stages, the page and the Markdown export.
2. **Junkie's protected loader is reversed statically, not hidden and not run.** The stub is held out of the generic passes, so its
   names and logic are exactly as shipped. Its constants are folded, and each of its 14 stages gets a label:
   - key read;
   - failure handler;
   - request-function probe;
   - two guards;
   - timed request wrapper;
   - delivery POST;
   - denial check and handling;
   - link follow;
   - final check;
   - compile, compile check, run.

   The authentication logic is all still there: `SCRIPT_KEY`, the POST, `Kick` and `loadstring`. The verdict stays **payload unavailable**,
   because the service returns the program only at run time, to a valid key.
3. **Any `loadstring` of a Junkie public download is followed and reversed end to end.** Given
   `loadstring(game:HttpGet("https://api.jnkie.com/api/v1/luascripts/public/<token>/download"))()`, only that public download is fetched,
   through the authorised route. The published file is then cleaned and its loader reversed. The UI library and the delivery route are
   never fetched (`tests/junkie-cleanup.test.mjs`, last test).
4. **IronBrew-1-style register VMs are devirtualized in the production pipeline** (new step `ironbrew1.vm`), with no per-sample
   hardcoding. The stages are:
   1. **identify** the dispatcher by shape;
   2. **opcodes**: read its decision tree into one handler per opcode;
   3. **roles**: infer the role of each name from what the handlers do;
   4. **bytecode**: capture the decoded columns and constants with the file's own deserialiser, stopped before the first instruction;
   5. **lift** to IR and structured control flow;
   6. **generate** readable Lua.

   Only the **main prototype** is lifted. Nested functions are decrypted only when their CLOSURE runs, so each such site is marked, never
   invented.
5. **Every result now says what the output is made of** (`src/recover/provenance.js`, exposed as `recover().status` and `R.status`):
   - **recovered**: exact, from the file's data;
   - **reconstructed**: chosen by QuickSilver, with the same behaviour but not the original wording;
   - **unresolved**: each item says what is missing and what that does to the output;
   - **cosmetic**: removed text that changed no logic;
   - **removed protection**: checks the obfuscator added.

   The report header names each item in two to four short lines. The full wording, with what is missing and its effect for each
   unresolved item, is in the result, on the page ("What the output is made of") and in the Markdown export.
6. **Regression.** Results (§6):
   - full unit suite with the reference Lua runtimes: 1,527 tests, **0 fail**;
   - browser e2e: 92 tests, **0 fail**.

   The new suites pass:
   - 13 IronBrew 1 tests, which include behavioural equivalence over 6 builds each in the sandbox, and on PUC Lua 5.1;
   - 8 status tests;
   - 13 Junkie tests.

## 1. Pipeline placement

All of this is inside `recover()` (`src/recover/pipeline.js`), which the website, the API, the worker and the unified run already call.

| Stage | Where | What it does |
|---|---|---|
| identify | `detect()` + `findDispatchers()` | The step runs when IronBrew 1 is recognised, or when no other family is recognised (confidence ≥ 0.5) and a dispatcher of the right shape is present. A flattened file is unflattened on a copy first (`statecff.js`) when the dispatcher is not visible as written. |
| recover bytecode | `captureBytecode()` | The file is cloned, and `__qs_ib1_capture(columns…, pool)` is inserted just before the dispatch loop. It runs in a `luau` sandbox (fuel 400M, 30 s), which halts at the capture. The deserialiser has run and no instruction has. |
| opcode semantics | `readLeaves()`, `inferRoles()`, `canonicalLeafText()` | The decision tree becomes integer intervals (`<`, `<=`, `>`, `>=`, `==`, `~=` with the number on either side; `else` is the complement), one leaf per opcode. Names are mapped to the lifter's canonical ones by role, and colliding file names are moved aside. |
| IR | `liftPrototype()` (`ironbrew1-vm.js`) | Instructions go to IR, then to basic blocks. The jump bias (does the loop add 1 after a jump?) is read from the loop. |
| expressions, control flow | `liftPrototype()` + `reconstructReadable()` | Control flow is structured into if/while. Registers become locals, constants are inlined, and expressions are nested. |
| generate | `rebuildIronBrew1()` | The lifted body replaces the VM. A header says what was lifted, what was inferred and what is missing. The generic passes then run (webs, fold, simplify, loop idioms, rename). |
| validate | `validateOutput()`, confidence, NEXUS | The output is printed, parsed and printed again, and must come out the same. Confidence comes from the step's stats. NEXUS knows that globals in the output come from the VM's constants. |

`options.ironbrew1Vm: false` turns the step off. `options.junkieCleanup: false` turns the cleanup off.

## 2. Before / after

### 2.1 IronBrew-1-style VM (generated fixture, adversarial names)

The fixture's names were chosen to collide with the lifter's own: the register table is `o`, the pool is `ys`, and one of the operand
columns is `xj`. Before (dispatcher excerpt):

```lua
local function Run(...)
  local o = {}
  local jg = 1
  while true do
    local jt = ix[jg]
    if jt <= 58 then
      if jt <= 40 then
        if jt <= 19 then
          do return end
        else
          o[xj[jg]](o[q[jg]])
        end
      else
        if jt <= 52 then
          if o[q[jg]] < o[yb[jg]] then jg = xj[jg] end
        else
          o[xj[jg]] = o[q[jg]] + o[yb[jg]]
        end
      end
    else
      -- … JMP, CONCAT, GETGLOBAL (o[xj[jg]] = zz[ys[q[jg]]]), LOADK
    end
    jg = jg + 1
  end
end
```

After (website pipeline, report header shortened):

```lua
-- Result: RECOVERED (confidence high, 0.90). This is a reconstruction, not the original source: names,
--   comments and layout are not recovered.
-- Virtual machine (IronBrew 1 style), main function lifted back to source from its own decoded data (14
--   instructions of 14, 8 handlers, 5 constants) … No nested function is referenced. Local names are not in
--   the bytecode and are inferred.
-- Recovered, exact from the file: the ironbrew1 VM program (instructions and constants); its globals,
--   strings and numbers; 1 decoded value.
-- Reconstructed by QuickSilver (same behaviour, not the original wording): statements and control flow; 1
--   control-flow simplification; 4 registers split into variables; 1 statement form.
local n_1 = 0
local n2_1 = 1
local n3_1 = 11
local n4_1 = 1

while n2_1 < n3_1 do
  n_1 = n_1 + n2_1
  n2_1 = n2_1 + n4_1
end

print("sum: " .. n_1)
return
```

Both print `sum: 55` in the sandbox. `print` and `"sum: "` are the program's own constants. `n_1` … are inferred names, and the header
says so.

With a nested function, the site is kept and named, and nothing is made up:

```lua
-- 1 nested function(s) (child prototypes 2) are not here: IronBrew 1 decrypts them only when their CLOSURE instruction runs.
print(__ib1_resolve_child(2, 1)("hello"))
```

The status lists it under **unresolved** with what is missing ("decrypted only when its CLOSURE instruction runs") and its effect. The
verdict drops to PARTIAL (0.45).

### 2.2 Junkie-published script (`tests/corpus/junkie/published-synthetic.lua`, synthetic)

Before:

```lua
-- ==================================================
-- Protected by Junkie
-- https://jnkie.com
-- ==================================================
--[[
  Junkie Loader v2
  Example Hub - configuration by the hub's author
]]
local UI = loadstring(game:HttpGet("https://cdn.jnkie.com/ExampleUI.lua"))()
…
print("Protected by Junkie")
do
  ("JNKIE Loader - Unauthorized tampering or debugging of protected scripts is strictly prohibited …"):sub(1, 1)
  local k = getgenv().SCRIPT_KEY or SCRIPT_KEY
  …
```

After:

```lua
-- Cosmetic cleanup, no program logic changed (junkie.cleanup): removed 4 item(s) of branding or no-op
--   boilerplate (branding-comment, console-banner, deterrent-marker). Kept 6 item(s) that mention it but
--   are executable or the author's own text.
-- Recovered, exact from the file: Junkie’s loader stub, reversed (14 stages labelled, every identifier as
--   shipped); the rest of the file’s code, as shipped.
-- ==[ creator code ]===========================================================
--[[
  Example Hub - configuration by the hub's author
]]
local UI = loadstring(game:HttpGet("https://cdn.jnkie.com/ExampleUI.lua"))()
…
-- ==[ Junkie protected loader: service code, not the creator's program ]======
do
  -- [Junkie loader] 1. key read: `k` is the user's licence key, taken from getgenv().SCRIPT_KEY (or a SCRIPT_KEY
  -- [Junkie loader]    global). Nothing in this file checks it: it is only sent to the service, which decides.
  local k = getgenv().SCRIPT_KEY or SCRIPT_KEY
  …
  -- [Junkie loader] 3. request function probe: `r` is the executor's HTTP request function, the first of
  -- [Junkie loader]    syn.request, request, http_request, http.request that exists. …
```

The banner box went whole. Of the comment block, only the branding line `Junkie Loader v2` went; the author's line stayed. The marker
statement was removed only after the code was checked: nothing assigns `string` or hooks metatables, so the string call is inert.
`p.TitleFrame.ErrorTitle.Text = "JNKIE"` is executable, so it is kept and listed.

## 3. What is recovered, reconstructed and unresolved

`recoveryStatus()` reads what each step reported, never the output text:

| Kind | Examples |
|---|---|
| recovered (exact) | a VM's instructions and constant pool; globals, strings and numbers that are VM constants; decoded strings and numbers; decoded code layers; a loader stub kept or reversed as shipped; a restored keyword |
| reconstructed | statements and control flow rebuilt from instructions; register webs split into variables; simplified control flow; loop and function forms; local names inferred from use; layout and QuickSilver's comments |
| unresolved | IronBrew 1 child prototypes; instructions no handler explained; unstructured flow; Luraph runtime-keyed stops, unlifted closures and unreached instructions; a VM recognised but not lifted; the Junkie-delivered program; code fetched at run time; whatever the structure reader still sees |
| cosmetic | Junkie branding, with counts and kinds (the item list is in the report) |
| protection removed | anti-tamper and environment guards that the obfuscator inserted |

On untouched plain code it says "Nothing to recover" and claims nothing.

## 4. Junkie cleanup rules (`src/recover/junkie-cleanup.js`)

| Kind | Removed when | Never removed |
|---|---|---|
| branding-comment | a line or stretch matches the vendor's banner forms ("protected/obfuscated by Junkie", the brand alone, jnkie.com, discord.gg/junkie, "Junkie Loader vN"); decoration is removed only inside a stretch that contains branding | the author's sentences that mention Junkie; QuickSilver's own labels |
| deterrent-marker | `("JNKIE …"):sub(1,1)` as a statement, and nothing in the file could change a string method: no assignment to `string` or its fields, no function stored in it, no call to `getmetatable`, `getrawmetatable`, `setrawmetatable`, `hookfunction`, `hookmetamethod`, `replaceclosure`, `detour_function`, or `setmetatable` on a string | the same text anywhere it is used |
| console-banner | `print`/`warn`/`rconsoleprint`/`printconsole` is the environment's own (never assigned), and every argument is a branding literal | any call with a non-literal argument |
| banner-local | a local holding only branding that nothing reads | a local that is read |
| residue | a `do end` emptied by the removals above | any non-empty block |

The cleanup is idempotent. The cleaned program prints what the original printed, minus the banner (checked in the sandbox).

## 5. Limitations (all recorded in `docs/KNOWN-ISSUES.md`)

- **The IronBrew 1 extractor is verified on generated fixtures only (#133).** The real Test 11 sample and the IronBrew 1 corpus are not in
  this environment. An earlier comparison on the real sample disagreed with the old Test 11 harness: the harness lifted 1,147 lines, the
  extractor 31, and the captured columns differed. That was not traced before the sample was lost. Until it is, the step's result on real
  IronBrew 1 output is **unverified**. The verdict on real files is "syntax-valid, unverified".
- **Main prototype only (#127).** IronBrew 1 decrypts child prototypes when CLOSURE runs. The program's own nested functions therefore
  cannot be recovered without driving the interpreter, which is out of bounds.
- **Shapes (#134).** These dispatcher forms are skipped with the reason, and the original is kept:
  - advance-before-handler;
  - handler-function tables;
  - packed instruction records.
- **Luraph v15 runtime-keyed barrier (#129).** Some instructions decrypt themselves, and some jumps are computed, with a key that the
  program keeps in VM registers. Where the key depends on the path taken, it exists only at run time. Each such place is a
  `LURAPH_UNRECOVERED` stop, now listed as unresolved together with what it means.
- **Junkie.** The protected program is never in the file. Behaviour is unverified, because running the stub needs an executor and a key
  (#125).
- **The status is per step, not per line (#135).** Unresolved places *are* marked in the code. Recovered and reconstructed text is not
  tagged line by line.
- **Private samples are gone (#136).** Tests that need them skip with a reason.

## 6. Test results

| Suite | Result |
|---|---|
| `tests/ib1-devirt.test.mjs` (new) | 13 pass. Covers identify, opcodes, roles (adversarial names, collisions), capture without execution, behaviour over 6 + 6 builds in the sandbox, closure marked, unsupported shape refused, 3 pipeline tests, and **behaviour on PUC Lua 5.1**: the VM, the lift and the delivered program are all run by the reference runtime. That test skips when the oracle is not configured |
| `tests/provenance.test.mjs` (new) | 8 pass |
| `tests/junkie-cleanup.test.mjs` | 13 pass, including the end-to-end `loadstring(HttpGet(<Junkie public download>))` |
| **Full unit suite with the reference Lua runtimes** (`QS_LUA_PYTHON=.runtime/venv/bin/python npm test`; Lua 5.1–5.4 and LuaJIT through `lupa`, installed by `tools/runtime/setup.sh`) | 1,527 tests, **1,451 pass, 0 fail**, 76 skipped |
| Full unit suite without the oracle (`npm test`) | 1,526 tests, 980 pass, **0 fail**, 546 skipped (470 of them need the oracle) |
| **Browser e2e** (`npm run test:e2e`, Chromium) | 92 tests, **83 pass, 0 fail**, 9 skipped |

All 76 remaining unit skips name what they need. Each is one of:
- a private sample that is not in this environment (#136);
- a vendored engine that is not distributed (Luraph engine, the python3 engine binaries);
- a fixture that must be generated locally because its licence forbids committing it (Colisseum, AztupBrew, XFuscator, Vault, rbxlua).

The 9 e2e skips are 3 local samples and 6 Reconstruct-tab tests that need the Luraph engine.

**A failure the e2e suite caught and that was fixed.** The first version of the status put every item in full into the report header.
That added 13 lines, which pushed the end of a lifted Obscura program out of the code viewer's rendered window, so the Obscura plain-VM
workflow failed. The header now names each item briefly (two to four lines). The full wording is in the result, on the page and in the
Markdown export. A unit test keeps the header short.

## 7. Remaining work

1. Re-supply the private samples into `local/` so these can be re-measured on real output:
   - the Test 11 original, its protected file and the IronBrew 1 corpus: trace #133;
   - Luraph message-7 and the v15.2 sample: re-measure coverage and stops;
   - the Junkie samples;
   - `MainLoader.lua`;
   - the luaq samples;
   - `tests/corpus/obfuscated-local`.
2. IronBrew 1: support the two other dispatcher shapes once a sample of each exists.
3. Per-node provenance, so recovered and reconstructed text can be marked line by line (#135).
4. From the previous milestone, not done in this round:
   - the Discord bot as a thin frontend on the same `deobfuscate()` (#176), waiting on the go-ahead asked for in `docs/REPORT-OMEGA-NEXUS.md`.
