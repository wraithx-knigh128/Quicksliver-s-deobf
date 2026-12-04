# Report OMEGA NEXUS × QuickSilver: the "param" output, the Junkie loader, VM reconstruction, the platform

Starting commit: `1818164` (Luraph v15.2 audit), branch `ccr-17f6469c-lf3p64`. Platform recommendation: `docs/PLATFORM-OMEGA-NEXUS.md`.
Committed before/after files: `docs/omega-nexus/examples/`. Outputs made from private samples are kept out of git in `local/omega-nexus/`.

No protected program was run. No authentication, HWID or delivery route was called. No key was sent. The Junkie delivery endpoint was never
contacted: `fetchAttempts` is 0 on both samples. The only code run was Luraph's own decoder, in the no-network sandbox, stopped at its `load`.

## Summary

1. **The "param" output came from the engine's rename pass, not from the API or the page.** When more than half of a script's names were
   machine-made, the pass renamed every local, including the readable parameters the author wrote. With nothing better to call them, they
   became `param`, `param1`, and so on. Now a name the author wrote is kept. A machine-made parameter is named from evidence in the program:
   the API argument it is passed as, the property it is assigned to, the fact that it is called, or the signal its function is connected to.
   It stays `param` only when the program says nothing about it. Over the whole corpus (1,230 fixtures):
   - placeholder parameters fall from 3,675 to 3,346;
   - the author's names kept rise from 8,426 to 8,564;
   - no author name is lost in any file;
   - no outcome changes.
2. **Junkie: the creator's code and the service's loader are now labelled apart, and the creator's program is reported as unavailable.**
   The output marks the creator's code and Junkie's protected loader as separate regions. It describes the loader's delivery route from its
   own literals, without calling it. The report headline now says "THE PROGRAM IS NOT IN THIS FILE" (it used to say "MOSTLY RECOVERED").
   No payload could be recovered from either authorised sample, because the program is only served to a valid key.
3. **VM reconstruction engine.**
   - Callbacks connected to one Roblox signal are named after it (`onHeartbeat(deltaTime)`).
   - Parameters are named from the API arguments they reach (`message`, `childName`, `className`, `url`, `callback`).
   - The Luraph v15 compression layer is now removed inside the website pipeline using the file's own decoder (decoder emulation only).
   - What that layer held is the Luraph VM, and the VM is **not** lifted to source. The verdict stays "not deobfuscated" and says why.
   - The IronBrew 1 readable lifter is **not** connected to the website (section 3.4).
4. **Platform.** I agree with the preferred direction: the website is primary and the bot is a thin companion on the same `deobfuscate()`,
   with no engine of its own. The bot is designed, not built. A yes or no is needed before I write any bot code.
5. **Regression.**
   - Unit suite with the reference Lua runtime: 1,506 tests, **0 fail**, 8 skipped (material not stored in the repository).
   - Browser e2e: 92 tests, **0 fail**, 1 environmental skip.
   - Corpus: no author name lost, no outcome changed, no crash.
   - Junkie, IronBrew and Luraph verdicts are unchanged except where this round made them more accurate.

## 1. The "param" output

### 1.1 Trace: engine → API → frontend

| Layer | What it does with names | Writes `param`? |
|---|---|---|
| `src/passes/rename.js` `pick()` | the parameter fallback: `param`, then `param1`, `param2`, … | **yes, the only writer** |
| `src/passes/idioms.js` `functionForms` | when a first parameter becomes `self`, renumbers the remaining `paramN` | renumbers only |
| `src/api.js` `recoverSource`, `src/engine.worker.js` | return `output` unchanged | no |
| `src/pipeline/unified.js` `deobfuscate` | `R.final.output` is the recover output | no |
| `src/app/deob-page.js` | renders `R.final.output` verbatim | no |

### 1.2 Root cause

`renamePass` switches to *wholesale* mode when machine-made names are the majority (`machine / vars.length > 0.5`, `src/passes/rename.js:436`).
In wholesale mode every local was eligible for renaming. An obfuscator that renames most locals but keeps some parameters leaves the
author's names (`player`, `targetPart`, `onDone`) in the file, and a decompiler that recovers debug names does the same. Those names were
renamed anyway, and with no other evidence the parameter fallback wrote `param`, `param1`, `param2` over them. Legitimate parameter names
were being destroyed, not added.

### 1.3 Fix

- **Authored names are kept** (`authoredName()`). A name of three or more characters whose every part is a word, abbreviation or acronym is
  not renamed, whatever mode the pass is in. The only exceptions are mode `'all'` (the person asked for it) and a word-list generator
  (three or more locals named after standard globals or decoy words).
- **Generator alphabets that look like words are not treated as authored.** I found each of these in this round's example diffs and corpus
  scan, and each now has a rule and a test (`tests/param-names.test.mjs` test 10):

  | Rule | Examples it refuses |
  |---|---|
  | placeholders this pass or a decompiler writes, including underscore forms | `param1`, `value2`, `_tbl`, `_src`, `_fn` |
  | Clyde look-alike alphabets | `_Ollv`, `__0IOdr`, `_Olleg` |
  | letter-pair plausibility: a word with two letter pairs not found in English (one, if the word has five letters or fewer) | `_whhovvle`, `arlyoOcmqo`, `_gckobdm` |
  | strict word test, applied only in scripts whose machine-made names are random letters | Hercules `EkbzfOmz` |
  | underscore scheme: a script whose generator prefixes every name with `_`, in lowercase or mixed case | Obscura `_whhovvle`; simple_html `_YKcinggn` |
  | a renamer's counter suffix `<word>__<n>`; the word itself is given back as the name when nothing better is known | `radius__4`, `itemName__21` |

  The letter-pair table is derived from this repository's own English documentation; the derivation is in the code comment. It was measured
  against the corpus originals, where the author's real names are known. It refused **0** of the author's names that passed the other tests,
  and it cut the obfuscators' readable-looking names that were kept by 26%. A stricter threshold (T=8) refused 75 author names and was
  rejected.
- **Evidence names for machine-made parameters** (`gatherEvidence` / `evidenceHint`):
  - the documented argument of the API the parameter is passed to (`CALL_ARG_NAMES`: `Kick` → `message`, `WaitForChild` → `childName`,
    `IsA` → `className`, `HttpGet` → `url`, `task.delay` → `duration`, `callback`, …);
  - the property it is assigned to (`label.Text = x` → `text`);
  - `callback` when it is only ever called.

  Each is used only when the evidence is unambiguous (one name).
- **Signal handlers.** A local function connected by name to exactly one signal (`RunService.Heartbeat:Connect(f)`) is named
  `on<Signal>`. Its parameters take the signal's documented parameters (`SIGNAL_PARAMS`: `deltaTime`, `player`, `input`, …). A function
  connected to two different signals keeps a neutral name.

### 1.4 Before and after (committed: `docs/omega-nexus/examples/param-demo.*`)

```lua
-- before (1818164)                                  -- after
local function fn(param, param1, param2)             local function fn(player, reason, onDone)
  print(param, param1)                                 print(player, reason)
  param2()                                             onDone()
end                                                  end
local function fn1(param, param1)                    local function fn1(targetPart, damageAmount)
local function fn2(param)                            local function onHeartbeat(deltaTime)
  print(param)                                         print(deltaTime)
end                                                  end
game:GetService("RunService").Heartbeat:Connect(fn2) game:GetService("RunService").Heartbeat:Connect(onHeartbeat)
```

Corpus examples, each with input, before and after:
- `hercules_s02_renamed_vars__light`: authored names survive Hercules' light preset.
- `obscura-1.1.0_s05_nested_functions__level-2`: Obscura's `_whhovvle` / `_gckobdm` names are now renamed. They become `i`, `callback` where
  the program says so and `param` where it says nothing.
- `mixed_s07_roblox_style__hercules-heavy+light`: `arlyoOcmqo = math.fmod` becomes `fmod`, and `dfVavodyn = string.match` becomes `match`.
- `mixed_s02_renamed_vars__hercules-s2e+lab-flatten`: `fn(param, param1, param2)` becomes `fn(name, weight, quantity)`, and
  `fn1(param, param1)` becomes `fn1(name, quantity)`. The original is `addItem(name, weight, quantity)` / `removeItem(name, quantity)`: an
  exact match for every parameter.

### 1.5 Measured over the corpus

`tests/corpus/obfuscated`: 1,230 files run through the site pipeline (`recoverSource`, NEXUS on, sandbox on) at `1818164` and now. The
originals in `tests/corpus/originals` give the author's real names. The script is `scan3.mjs` in the session scratchpad; it only reads
`recoverSource` output.

| Measure (whole corpus) | `1818164` | Now | |
|---|---|---|---|
| parameters named `param` / `paramN` | 3,675 | **3,346** | −329 (−9%) |
| the author's names in the output (distinct names per file that the original declares) | 8,426 | **8,564** | +138 |
| files where an author name present before is now gone | — | **0** | |
| local functions named as signal handlers (`onHeartbeat`, …) | 0 | 7 | |
| obfuscator-made names kept (in the input, not in the original) | 1,264 | 1,430 | +166, see below |
| outcome changes | — | 0 | |
| crashes / unparsable output | 0 / 0 | 0 / 0 | 71 files give no output in both runs (unchanged) |
| files better / worse (placeholders + obfuscator names kept) | — | 127 / 26 | |

The 166 additional obfuscator-made names kept are:
- 143 in Clyde's VM builds. These are the names Clyde's own interpreter code uses (`slot`, `box`, `target`, `val`, `_idx`). That code is
  left in the output because the VM is not lifted, and its names are real words written by Clyde's author. Before, they were overwritten
  with `param`, which is why those 7 files also show 8 fewer placeholders each.
- 14 in Hercules and its mixed chains: the word `dummy`, which Hercules writes for its junk code, and `mmhoymifacip`, one random name that
  passes every test.
- 9 in Obscura's lightweight and level-1 modes: too few `_` names for the scheme rule (KNOWN-ISSUES #132).

Every one of the 26 "worse" files is in those three groups.

### 1.6 What still becomes `param`, and why that is correct

Where the obfuscator destroyed the name and the program never passes the value anywhere that says what it is, nothing in the file can
recover the name. `param` is then the honest placeholder. Any other word would be invented. That is the remaining 3,346. The largest
groups are Obscura 1.1.0 (500), Prometheus (459), Clyde (291), IronBrew 2 (249), Zartha (238) and AzureVM (215): outputs whose names the
obfuscator discarded, mostly VM-lifted.

## 2. Junkie: loader code vs program logic

### 2.1 What a Junkie script is

A Junkie script has two parts:
- **The creator's code:** UI library bootstrap, key-UI configuration and `:LaunchJunkie{…}`. This is readable Lua the creator wrote.
- **Junkie's protected loader:** a `do … end` block with a tamper warning, appended by the service. It reads `getgenv().SCRIPT_KEY` and
  POSTs it to `api.jnkie.com/api/v1/luascripts/delivery/<script id>`. A refused key kicks the player. An accepted key answers with an https
  link, which the loader GETs (following a redirect) before running the body with `loadstring`.

The creator's actual program is in **neither** part. It is held server-side and delivered only after a valid key.

### 2.2 What changed

- `analyzeJunkie()` (`src/loader/junkie.js`) now returns:
  - `regions`: the line ranges of the creator's code and of the service loader;
  - `program: { inFile: false, reason }`;
  - the loader's delivery route, read from its own request literals by `describeProtectedLoader()`. The script id is shortened and a key value
    never appears.
- The delivered output carries one ASCII label per region (`src/recover/junkie.js` `labelRegions`). The labels are idempotent across the
  site's print → re-parse → recover rounds. The loader's statements are left byte-for-byte as shipped (asserted in
  `tests/junkie-regions.test.mjs`).
- **Honesty fix found this round:** the report header still said `Result: MOSTLY RECOVERED, NOT FULLY VERIFIED` for these files, because the
  confidence measures how well the *file's* code was rebuilt. It now says `Result: THE PROGRAM IS NOT IN THIS FILE` whenever the protected
  loader was recognised (`src/recover/annotate.js`). This matches the unified verdict `payload-unavailable`.

### 2.3 The two authorised samples (`local/omega-nexus/junkie-*.{before,after}.lua`, not committed)

| Sample | Verdict | Fetch attempts | Header before → after | Regions |
|---|---|---|---|---|
| ArqelUI loader | `payload-unavailable` | 0 | MOSTLY RECOVERED → THE PROGRAM IS NOT IN THIS FILE | creator code + service loader, labelled |
| SakuraUI loader | `payload-unavailable` | 0 | MOSTLY RECOVERED → THE PROGRAM IS NOT IN THIS FILE | creator code + service loader, labelled |

### 2.4 What cannot be recovered, exactly

| Missing | Where it is | Effect |
|---|---|---|
| The creator's program (the hub's logic) | Junkie's server, behind `/delivery/<script id>`; served only to a valid key | Nothing of the hub's behaviour can be reconstructed from these files. Only the key UI configuration and the loader are in them. |
| The UI library's source | `cdn.jnkie.com/<UILib>.lua`, fetched at run time | Not fetched here. The output names the URL. |

Recovering the program would mean sending a key to the delivery endpoint. That is outside scope, and it was not done.

## 3. VM reconstruction engine

### 3.1 Callbacks and parameters (all formats)

These come from section 1.3: signal-handler names, the signal's documented parameter names, and API-argument / property / called-value
evidence. They are part of the rename pass, so they apply to every result that goes through it, VM-lifted programs included. Every name has
an observable source in the program, and there is a test for each kind.

### 3.2 Luraph v15: the compression layer is removed inside the pipeline (decoder emulation)

- New step `luraph.outer` in `src/recover/pipeline.js`. It runs only when:
  - the sandbox is enabled;
  - Luraph is detected;
  - `looksLikeV15CompressedOuter()` matches: the whole file is one `return setmetatable({…}, {}):ENTRY(...)` (or `:ENTRY()(...)`) with an
    encoded string of at least 1 KB and the range-decoder constants (`16777215`, `4294967295`, `buffer`).
- It runs the file's **own decoder** in the no-network sandbox, with `load` hooked to capture the decoded chunk and halt. The decoded chunk
  replaces the wrapper. The VM is never run, and no executor, HWID or anti-tamper check is emulated.
- On the authorised v15.2 sample (`local/test8b/message-7.lua`, 1,714,035 bytes), run end to end through the unified pipeline with no
  network:

  | | Before (`1818164`) | After |
  |---|---|---|
  | Outer layer | still present: the 1,650,394-character encoded blob is reported as "does not read as text" | removed by the file's own decoder: a 242,187-byte Lua chunk (the inner VM) replaces the wrapper |
  | Steps | fold (73), tidy (2), rename (179) | `luraph.outer` (1), then the generic passes run over the inner VM: fold (2501), dataflow (552), … |
  | Output | 1,743,986 bytes | 964,094 bytes |
  | Verdict | `not-deobfuscated`, PARTIAL (0.20) | `not-deobfuscated`, PARTIAL (0.15); "a Luraph-protected program … nothing rebuilt it" |
  | Delivery / fetch attempts | 0 | 0 |
  | Time | 6 s | 54 s (the decoder emulation is bounded by `luraphOuterMs`, 45 s by default) |

  The structure reader tried three of the inner VM's dispatch loops and **rejected** its own results because they did not parse. Its
  guard worked, and the report lists each rejection with its reason.
- **What the layer held is the Luraph v15 VM, with the program as its bytecode.** That VM is not lifted to source here, so the program is
  still not readable. The step records `innerIsVm: true, lifted: false`, the verdict stays `not-deobfuscated`, and the report says so in
  words. This is progress on layer removal, not a reconstruction.
- `luraph.outer` was added to NEXUS's rebuild set. Without that, a false "new globals" check failure appeared after peeling.

### 3.3 Luraph v15 VM: exactly what is missing

Lifting the v15 VM needs, per build:
1. the opcode → handler mapping of the inner VM, which is permuted per script;
2. the instruction and constant layout its deserializer reads;
3. the decoded proto tree.

Items 1 and 2 must be read from the inner VM's handler code. That reader does not exist for v15.2. The earlier diagnosis (REPORT-XXX §4,
YieldSig) still stands. The vendored engine that has a v15 path (`api/_engine/luraph/deobf`) is unlicensed and is deliberately not
re-integrated (KNOWN-ISSUES #7).

### 3.4 IronBrew 1: why the readable lifter is not on the website

`src/recover/ironbrew1-vm.js` and `ironbrew1-readable.js` (Test 11) lift a prototype from **pre-extracted instruction columns**
(`IB1_T11_DATA`). The step that extracts them from a real script (Ascii85 → custom serializer → 8 permuted columns) lives in the Test 11
harness, not in `src/`. A website path would need that extractor in `src/`. Even then, it could only rebuild the top-level prototype, because
IronBrew 1 decrypts child prototypes lazily when their CLOSURE runs (KNOWN-ISSUES #127). It was not wired this round. The website identifies
IronBrew 1 and reports it as not rebuilt statically, as before.

### 3.5 Against the RuzHub benchmark

RuzHub reads as source because Luraph's older decoder yields ordinary Lua 5.1 bytecode for the whole proto tree, and QuickSilver's
decompiler turns that into structured Lua. The improvements in 3.1 move every format's output closer to that standard: `onHeartbeat`,
`deltaTime`, kept author names, no `param` over real names. They do not change what each obfuscator exposes:
- v15.2 exposes a VM (3.3);
- IronBrew 1 exposes one prototype (3.4);
- Junkie exposes no program at all (2.4).

## 4. Platform

See `docs/PLATFORM-OMEGA-NEXUS.md`. In short:
- The website stays the primary platform.
- A Discord bot is acceptable only as a thin client of one `/api/deobfuscate` endpoint that imports the same `deobfuscate()`, so there is
  never a second engine.
- The bot starts as a private beta with DM/ephemeral replies only, and has gates on outcome labels, rate limits and the no-delivery-call
  rule.
- Nothing of the bot is implemented. A yes or no is needed.

## 5. Files

| File | Committed | What |
|---|---|---|
| `docs/omega-nexus/examples/param-demo.{input,before,after}.lua` | yes (synthetic) | the param defect and the handler naming |
| `docs/omega-nexus/examples/hercules_s02_renamed_vars__light.*` | yes (corpus) | authored names under Hercules light |
| `docs/omega-nexus/examples/obscura-1.1.0_s05_nested_functions__level-2.*` | yes (corpus) | Obscura's `_lowercase` scheme renamed |
| `docs/omega-nexus/examples/mixed_s07_roblox_style__hercules-heavy+light.*` | yes (corpus) | Hercules random names → `fmod`, `match` |
| `docs/omega-nexus/examples/mixed_s02_renamed_vars__hercules-s2e+lab-flatten.*` | yes (corpus) | `param` → the author's `name, weight, quantity` |
| `local/omega-nexus/junkie-{ArqelUI,SakuraUI}.{before,after}.lua` | no (private samples) | labelled regions, header fix |
| `local/omega-nexus/luraph-v152.{before,after}.lua` | no (private sample) | wrapper removed, inner VM shown, verdict unchanged |

## 6. Regression

| Check | Command | Result |
|---|---|---|
| Unit and integration, with the reference Lua runtime | `QS_LUA_PYTHON=.runtime/venv/bin/python npm test` | **1,506 tests: 1,498 pass, 0 fail, 8 skipped**. The skips are git-ignored material: AztupBrew and Colisseum fixtures whose licences forbid committing them, and two user scripts. |
| The same without the runtime (earlier in the round) | `npm test` | 1,505 tests: 1,015 pass, 0 fail, 490 skipped (the reference-Lua tests) |
| Browser end to end (Chromium) | `npm run test:e2e` | **92 tests: 91 pass, 0 fail, 1 skipped** (the "engine not installed" page needs a site build without the Luraph engine) |
| Format records | `node tools/formats/measure.mjs --check` (inside `npm test`) | pass. The two outputs whose names improved (MoonVeil 2.0.26 rideafish, SnowVeil 1 sample 2) were regenerated, and nothing else drifted. |
| Corpus naming against the originals | scan of 1,230 fixtures (§1.5) | 0 author names lost, 0 outcome changes, 0 crashes |
| IronBrew 2 / IronBrikked / Prometheus / MoonSec / Obscura / Zartha / Hercules / MoonVeil fixtures | inside `npm test` (`formats*`, `ironbrew*`, `xxix-*`, `xxx-*`, `xxxi-*`) | unchanged, all pass |
| IronBrew 1 lifter | `tests/test11-ironbrew1-vm.test.mjs` | synthetic cases pass; the real-sample case skips without `IB1_T11_DATA` |
| Luraph v15 | `tests/luraph-v152.test.mjs` (8 tests) | pass, including the guarded real-sample case (outer layer removed, `innerIsVm` true, verdict `not-deobfuscated`) |
| Junkie | `tests/junkie-regions.test.mjs`, `xxxii-*`, `xxxiii-*`, `xxxiv-*`, `xxxv-antitamper` | pass; the protected loader is byte-identical to the shipped one, the headline says the program is absent, no fetch |
| New tests this round | `tests/param-names.test.mjs` (12), `tests/junkie-regions.test.mjs` (4), `tests/luraph-v152.test.mjs` (+3) | pass |

## 7. Known issues

New entries in `docs/KNOWN-ISSUES.md`: #129 (the Luraph v15 inner VM is not lifted), #130 (the IronBrew 1 readable lifter is not on the
website), #131 (`param` remains where the program gives no evidence), #132 (the letter-pair test is English-centred).
