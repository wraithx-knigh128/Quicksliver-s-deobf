# PROJECT JUNKIE — continuation report (deep investigation)

This report answers the continuation directive. It leads with the thing the directive asked for first: a correction of my own earlier conclusions, with the evidence classes kept strictly apart. It then gives the 9 parts requested, the one new piece of engineering completed this round, the measured test results, and the exact next actions.

Nothing in this report decodes, runs, or fetches a protected payload. No bytecode, opcode table, VM structure, decompiled source, execution result or verification statistic in here is invented; every number is produced by a command named next to it.

---

## 0. The epistemic correction (directive §2)

My earlier wording — *"the loader contains no VM or bytecode"* — was too strong, and it blurred two different things: the **synthetic fixture** I can run tests against, and the **actual protected sample**, which is not present. Here is the same subject sorted into the four classes the directive named.

### Confirmed (observed, reproducible on real material)
- A published Junkie file is **two things concatenated**: the creator's own UI Source (plain Lua) and Junkie's appended protected-loader stub (one top-level `do … end`). Verified on **three real files** from unrelated hubs.
- The stub's **control structure is a plain-Lua key check and HTTP hand-off**: it reads `getgenv().SCRIPT_KEY`, POSTs it to `api.jnkie.com/api/v1/luascripts/delivery/<id>`, kicks on a refusal, follows an https link / redirect on success, and `loadstring`s the body it finally receives. There is **no dispatch loop, no instruction stream, no opcode handler table** anywhere in the stub. (`src/loader/junkie.js` reads this from the stub's own literals; `surveyDispatchers` finds 0 dispatchers in it.)
- Across the three builds the stub's **tree is identical** — 83 string literals, 17 numeric literals, 152 names — and differs in **exactly one string literal, 129 characters long**. No number and no name differs. (`src/compare/differential.js` `compareBuilds`; recorded in `data/research/junkie-knowledge.json`.)

### Structural deduction (follows from the confirmed facts, not directly observed)
- Because the creator's actual program ("Original Code") is delivered by that hand-off at run time and is **not concatenated into the file**, no static read of the file can produce it. This is a deduction from the confirmed composition plus the vendor's documented `JD_*` injection, not a thing I watched happen.
- The stub is therefore a **delivery client**, not a protector of in-file logic. "Reverse the loader" means *describe this client exactly* (done), not *devirtualize it* (there is nothing virtualized in it to devirtualize).

### Hypothesis (plausible, not established)
- Whether the **delivered Original Code is itself VM-protected**, and by which obfuscator, is **unknown**. `LPH_*` (Luraph's macro namespace) is *rejected* by Junkie builds, which argues against one specific tool but proves nothing about the rest. So the premise of Prompt 1 — "reconstruct the VM & bytecode" — presumes a VM that has **never been confirmed to exist** for this sample. It may be plain Lua; it may be VM-protected; I have not seen it.

### Unavailable (the missing evidence, named exactly)
- The **real protected Original Code** for this sample. It exists only after an authenticated delivery, which is precisely the gated action all project rules and the directive itself forbid. Its absence is the single dependency that blocks the VM-reconstruction phases — and *only* those phases.

The corrected one-line conclusion: **it is confirmed that the loader's control structure holds no VM; it is not confirmed that the loader holds no encoded data (one 129-char per-build literal was never decoded); and whether the program the loader delivers is VM-protected is an open hypothesis, because that program is unavailable.**

---

## 1. Current state

- The Junkie **static pipeline is complete for all available material**: it retrieves nothing gated, recognises the two regions, reconstructs the creator's own code unchanged, keeps the stub byte-for-byte with stage labels, reads the delivery route from the stub's literals without calling it, and reports "payload unavailable — the program is not in this file" rather than a false partial success.
- The **register-VM devirtualizer** (IronBrew 1 and the other families) is complete and exercised against synthetic and authorised fixtures; it is **not** waiting on Junkie. It has nothing to devirtualize *in a Junkie file* because the Junkie stub is not a VM.
- This round added one capability (part 7) and sharpened the epistemics (part 0). No payload was obtained; none can be without the forbidden action.

## 2. Evidence reviewed

| Source | What it establishes | Class |
|---|---|---|
| `tests/corpus/junkie/published-synthetic.lua`, `tests/corpus/antitamper/junkie-loader-synthetic.lua` | the stub's shape, for tests | synthetic |
| `docs/research/junkie-mechanism.md`, `data/research/junkie-knowledge.json` | the stage-by-stage flow; composition verified on 3 real files; the single 129-char per-build literal | confirmed / documented |
| `src/compare/differential.js` `compareBuilds` | the three-build diff (identical tree, one varying literal) | confirmed |
| `src/loader/junkie.js` `analyzeJunkie` / `describeProtectedLoader` | the stub read from its own literals | confirmed (static) |
| `local/`, `tests/corpus/user-local/junkie/` | **absent** — no real sample is present in this workspace | unavailable |

Inventory check run this round: neither `local/` nor `tests/corpus/user-local/junkie/` exists; the only Junkie files are the two committed synthetic fixtures.

## 3. Confirmed loader architecture

The stub, read from its literals (never executed):

```
reads getgenv().SCRIPT_KEY
  → POST  api.jnkie.com/api/v1/luascripts/delivery/<script id>   (Body = key)
  → 403 "LDR-DENIED"  ⇒ kick the player with the service's message
  → 200 + https link  ⇒ GET that link (following a 302 redirect)
  → loadstring(body)()   ← the creator's Original Code, injected with JD_* locals
```

Plus (new this round): the stub carries **opaque string data** — long literals that are neither URLs, paths, nor human-readable messages. The differential study shows exactly one such literal (129 chars) varies per build. The engine now reports such a field's **presence and size** without decoding it.

## 4. VM reconstruction pipeline status

- **Ready and tested** against register-VM families (IronBrew 1, and the others in `src/recover/`). Dispatcher detection is structural (decision tree / handler table / packed records); prototypes, closures, upvalues and params are lifted where the data exists; unliftable instructions emit `error("IB1_UNRESOLVED: …")` rather than being dropped.
- **Not engaged by Junkie**, and this is the corrected point: a Junkie *file* contains no VM, so the devirtualizer has no bytecode to consume from it. It would engage **only** if the delivered Original Code turned out to be VM-protected — which is the unconfirmed hypothesis above, resolvable only with the unavailable artifact.

## 5. Remaining blockers

Exactly one, and it blocks only the VM phases: **the real protected Original Code is not present.** Obtaining it the only way the service provides it (authenticated delivery) is the forbidden gate. Everything that does not require that artifact is done.

## 6. Legitimate ways to obtain the missing evidence

All of these keep the gate untouched:
1. **The owner supplies their own Original Code as a file** dropped into `local/junkie/` (git-ignored). The owner holds it; handing it to the tool is not a bypass. This is the direct unblock.
2. **A sample that is already VM-protected Lua** (from any source the user is authorised to share) to exercise the devirtualizer end-to-end — this tests the VM phases without needing Junkie at all.
3. **A differential set of ≥2 more real stubs** (public downloads, no key) to confirm the per-build field generalises beyond three builds — static, authorised, already the method `compareBuilds` uses.

What is **not** a legitimate route and was not taken: fetching `jnkie.com/protected-delivery?__cf_chl_rt_tk=…`, submitting a key, impersonating the executor client, or solving the Cloudflare challenge.

## 7. Newly completed implementation (this round)

**Opaque per-build data-field reporting in the loader analyzer.** Previously the analyzer named the 14 delivery stages but never surfaced the one opaque literal the differential study found — so the report could be read as implying the loader holds no encoded data. It does hold some; it was simply never decoded. Now:

- `protectedLoaderDataFields(node)` (`src/loader/junkie.js`) classifies each stub string literal as `message` / `url` / `short` / `repetitive` / `opaque`, and returns the **size** of each opaque literal. It never returns or logs the content.
- The `service-loader` region gains a `dataFields` array and its `what` sentence appends, when present: *"It also carries one opaque data field (129 characters) — not a URL, path or message and not decoded here; a literal of this shape is the per-build data the service's delivery protocol uses."*
- `analyzeJunkie().notes` records plainly: *"there is encoded data; it was not decoded,"* so the earlier over-claim can't recur.
- Knowledge base `q-per-build-field` updated: still an open question (the field's meaning is unknown), now with evidence that the engine reports its presence by shape.

This is deliberately conservative: from one file the tool reports *that* an opaque field is present and *how big*; it does **not** claim to know *which* literal is the per-build one (that needs `compareBuilds` across builds) and does **not** decode it.

## 8. Actual test results

All counts below are from commands run this round; none is estimated.

- **New/changed tests:** `tests/junkie-regions.test.mjs` — added *"an opaque per-build data field is reported by size, never decoded"* (asserts a 129-char synthetic literal is reported by size, its content never echoed, nothing decoded); `tests/xxxiv-knowledge.test.mjs` — knowledge entry. Both green.
- **All Junkie-touching suites** (`node --test` over the 9 suites that import the loader/recovery/knowledge code): **101 tests, 88 pass, 0 fail, 13 skipped.**
- **Full unit suite** (`npm test`): **1542 tests, 1005 pass, 0 fail, 537 skipped**, exit 0.
  - The skip count is environment-gated, not a regression: this container has not run `npm run runtime:setup`, so the PUC-Lua reference oracle (`.runtime/venv`) and the private / third-party corpora (`local/`, user-local fixtures) are absent, and every test that needs them is skipped by design. In an environment where those are present the skip count is far lower (≈76). The invariant across both environments is **0 failures**.
- **e2e** (`npm run test:e2e`): not re-run this round — it needs a built app and Playwright, and this change is additive to the analysis layer only (new `regions[].dataFields`, a new note); the views render regions and notes generically and all unit consumers of that layer pass. Flagged here rather than claimed as run.

## 9. Exact next engineering actions

1. **Unblock the VM phases legitimately or declare them not-applicable.** If the owner drops their real Original Code into `local/junkie/`, run it through the existing pipeline and, if it is VM-protected, through the devirtualizer — reporting Confirmed/Reconstructed/Unresolved as usual. If no such artifact is supplied, the VM phases stay **not-applicable to Junkie**, which is the honest status, not a failure.
2. **Generalise the per-build field** once ≥2 more authorised real stubs exist: confirm via `compareBuilds` that exactly one literal varies, and widen `protectedLoaderDataFields` tests with those shapes.
3. **Do not** add any route that touches the delivery endpoint, a key, or the challenge. The dependency is named; it is the owner's artifact, not a decode of the gate.

---

## Addendum (2026-12-09): self-advancing dispatch support

This round addressed the deep-RE directive's priorities 3–6 (develop/validate the devirtualizer *where program data is available*) by closing a named reconstruction gap, and re-confirmed the Junkie-specific facts above (unchanged: the loader is a delivery client, no VM; the payload is server-side and unavailable).

**What was already true (demonstrated, not claimed).** The register-VM devirtualizer already reconstructs *structured source*, not pseudocode: a jump-based VM loop lifts to an idiomatic `while` with sensible local names and runs output-for-output with its VM in the sandbox. That is priorities 3–6 met for the families where program data exists.

**New capability.** Self-advancing dispatch loops — `while true do local OP = C[PC] … end`, where the loop body never advances the counter because each handler moves it itself (`PC = PC + 1` to fall through, `PC = <target>` to jump; the shape of Lua's own `luaV_execute`) — were refused outright (`regvm-layout.js`: *"the loop never advances the counter … handlers that move it themselves are not supported"*). They are now recognised and lifted:

- detection accepts the shape when a handler carries the `PC = PC + 1` advance, with `bias = 0` (jumps absolute);
- `normaliseLeaves` drops the per-handler advance, reducing it to the proven loop-advance model;
- the lift is **byte-identical** to the same program built the loop-advance way, and runs output-for-output with its VM over 3 programs × 4 builds (`tests/ib1-devirt.test.mjs`).

Because the new path fires only when the loop has no advance — previously a hard refusal — it cannot regress any already-accepted VM, and the full VM-family suite confirms 0 failures. A loop that *genuinely* never advances (no per-handler advance either) is still refused with the same reason.

**Scope honesty.** This was validated on synthetic fixtures (the project's own, runnable in the sandbox), which is the repo's accepted standard where no authorised real sample of a given shape exists. It does not change the Junkie dependency: the one artifact blocking the Junkie VM phases is still the owner's real Original Code, which is delivered server-side and is not present.
