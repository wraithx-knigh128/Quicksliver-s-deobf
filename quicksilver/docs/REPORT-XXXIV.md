# Report XXXIV — The Junkie mechanism, the Discord lead, and the defects the samples exposed

Starting commit: `b5c9e6c` (Prompt XXXIII), branch `ccr-17f6469c-lf3p64`. Research notes: `docs/research/junkie-mechanism.md`, `docs/research/discord-deobfuscator-comparison.md`, `docs/research/website-analysis.md`. Machine-readable knowledge: `data/research/junkie-knowledge.json`.

## Summary

1. **What the Discord deobfuscator does is not established, and the one piece of evidence shows retrieval.** The screenshot's command is `!get <public download URL>`; the attachment matches the public download of that URL line for line. "Reportedly cracked" is unverified (section 1).
2. **The creator's program is not in these files and cannot be produced from them by any static tool.** A published script is the creator's UI configuration followed by Junkie's protected loader; the program is held server-side and delivered after authentication (section 2).
3. **Running the samples through the real pipeline exposed three defects in QuickSilver, all mine from earlier milestones, now fixed and tested:** the vendor's protected loader was being reconstructed as if it were the user's obfuscated program; the pipeline tried to fetch the service's client runtime; and the verdict said "partially reconstructed" because of the vendor stub's local names (section 6).
4. **KNOWN-ISSUES #119 is resolved** (parent-context-aware bit32 rewriting, per Luau's own coercion table), and a **reusable differential comparison** now names what differs between two programs and separates cosmetic from content differences (section 6).
5. **Two earlier statements were wrong and are corrected** (section 11).

## 1. What the Discord deobfuscator actually does, if established

**Not established.** Two searches found no source, documentation or listing for the tool, and no output for the two supplied samples was provided. The evidence is the screenshot alone, and it demonstrates retrieval:

| | Public download of the screenshot's URL, fetched independently | The bot's attachment | QuickSilver on that file |
|---|---|---|---|
| Size | 26,947 bytes, 793 lines | "26.40 KB" ≈ 27,033 bytes: **+0.32%** | 28,075 bytes: +4.2%; 938 lines: +18% |
| Opening statements | hub name, three `Junkie.*` lines, the same service locals | identical, line for line | creator statements AST-identical to the input |
| The stub's single long line | 2,523 characters | not visible | AST-identical to the shipped stub |

CRLF conversion would add 792 bytes (to 27,739) and is ruled out; an update of the script or a small header fits the 86-byte difference, and this evidence cannot tell them apart. The comparison is consistent with an unmodified copy and not with a re-print by a printer like QuickSilver's; it does not exclude a tool that touches the file lightly. Six hypotheses with evidence for and against are in `docs/research/discord-deobfuscator-comparison.md`. **The smallest artefact that resolves it:** the exact deobfuscation command and the file the bot returned for one supplied sample (or any script the person owns), and whether a key was used.

## 2. What the two Junkie samples reveal

Both are UI loaders: configuration the creator wrote, a UI library loaded from the CDN, a `LaunchJunkie{Service, Identifier, Provider}` call, and an appended protected-loader stub. Across **three unrelated hubs** (the two samples and the screenshot's) the stub has **identical structure** (83 string literals, 17 numeric literals, 152 names) and differs in **exactly one string literal of 129 characters**: no number and no name differs. What that string is has deliberately not been investigated, because that would mean decoding the stub. There is no obfuscated user program in either file to lift.

## 3. What the public website exposes

The main site is not retrievable by automation (Cloudflare managed challenge on every request) and its `robots.txt` publishes `ai-train=no` and disallows Anthropic's agents; neither was circumvented, and no request was made to it after the policy was read (the three before it, and `robots.txt`, all returned challenge pages or the policy). The documentation site explicitly allows AI input and was read (SDK pages in full, the rest by search). The published owner API has 34 operations, none of which returns script content or a loader. The five-way distinction the brief asks for (public website code, public API responses, user-provided configuration, runtime-delivered resources, protected server-side functionality) is tabulated in `docs/research/website-analysis.md`, with what is unknown for each. The smallest artefact that would open the dashboard's code: from the person's own browser, the saved page or network log of the public script-setup page, with cookies, tokens and keys removed.

## 4. The complete known loader-to-runtime flow

Seven stages with input, output, code, observable network activity, what is known and unknown, and whether each can be reproduced with authorised material are in `docs/research/junkie-mechanism.md`. In one line: **build (private) → public download (302 → content-addressed CDN object) → UI Source runs (UI library, configuration, `LaunchJunkie`, key validation, `SCRIPT_KEY`) → the protected loader authenticates and receives Original Code → Original Code runs with `JD_*` injected.** The creator's program becomes available only at the last two stages, at run time, on the client, after authentication; the evidence is the vendor's documentation (`runtime-variables.md:5`, `inline-ui.md:5,7,62,78`, `public-sdk.md:183`), the owner API's lack of any content operation, and three real files that each show exactly the documented composition. The one documented exception, the external-loader pattern, puts the hub's own script address in plain text behind a client-side gate (`external-loader.md:90`), which is a likely reason a tool can *appear* to crack some hubs.

## 5. Research sources and what each was used for

| Source | Who / licence | Technical content | Used for | Test |
|---|---|---|---|---|
| `VM/src/lbitlib.cpp` (Luau) | Roblox and contributors, MIT | which bit32 operand positions are coerced to uint32 by `luaL_checkunsigned` and which are read as integers | the parent-context rule for bit32 identity rewriting (#119) | `tests/xxxiv-bit32id-context.test.mjs` |
| docs.jnkie.com (35 pages; SDK pages read in full) | Junkie; `Content-Signal: ai-input=yes` | SDK surface, UI Source / protected loader / Original Code, runtime variables, build macros | the mechanism, the retrieval policy, what never to call | `tests/xxxiv-knowledge.test.mjs`, `tests/xxxiv-junkie-mechanism.test.mjs` |
| UI-library READMEs (two) | Arqel repository: MIT. SakuraUI repository: no licence file (facts only, no text copied) | `LaunchJunkie` behaviour; the `OnSuccess` callback holding the hub's script address | the gated-address rule; header-docs extraction | `tests/xxxiv-junkie-mechanism.test.mjs` |
| Falleri et al., "Fine-grained and Accurate Source Code Differencing", ASE 2014, DOI 10.1145/2642937.2642982 (GumTree) | academic paper; tool licence not checked, **no code adopted** | AST differencing with move/rename detection; edit actions as the unit of difference | the idea that a difference should be a named action, not a score | `tests/xxxiv-differential.test.mjs` |
| Third-party obfuscator documentation (MoonVeil compatibility notes, Voltils macros page) | informational only | `LPH_*` is Luraph's macro namespace, accepted by others for compatibility | recording that Junkie's obfuscator, if any, is **not** established | knowledge-base entry `arch-build-step` (status inferred) |

**Not researched further, deliberately:** dynamic "dumper" techniques (running a protected loader in an emulated environment and capturing what it fetches). They are the technique class that acts as the protected loader's client, which is outside QuickSilver's boundary; it appears in the Discord note only as hypothesis H5 with no evidence for it.

## 6. Techniques implemented

| # | Weakness found | Technique | Files |
|---|---|---|---|
| 1 | The vendor stub was renamed, folded and unwrapped by the generic passes (after the run it could not even be recognised in the output); the verdict read "partially reconstructed" because of the stub's locals | **Hold the stub out of the generic passes and restore it unchanged** at its position counted from the end, only when free-name analysis shows it reads no outer local and no global the file assigns; record `programInFile: false` | `src/recover/junkie.js`, `src/recover/pipeline.js` |
| 2 | Adding `cdn.jnkie.com` to the fetch allow-list (XXXII) made the pipeline fetch and reconstruct the UI library of every pasted Junkie loader | **Retrieval policy**: the service client runtime is never fetched; an address inside the key UI's success callback gets the owner route; the documented public download and its content-addressed objects stay retrievable | `src/loader/junkie.js` (`retrievalPolicy`, gated-callback detection, header docs), `src/loader/analyze.js` |
| 3 | A retrieved file that a dedicated reader proves does not contain the program was classed differently from the same file pasted | `programInFile: false` now decides the verdict whether the file was pasted or retrieved, with that step's own reason | `src/validate/evidence.js`, `src/validate/outcome.js`, `src/pipeline/unified.js` |
| 4 | #119: nested bit32 wrappers whose inner result is a bare operand were left alone | **Parent-context-aware rewriting** using Luau's coercion table per operand position, verified by exact evaluation | `src/passes/bit32id.js` |
| 5 | No way to say *what* differs between a reconstruction and a reference | **Differential comparison**: names missing/added functions, calls, strings, constants, control-flow, call order, wrappers and residual obfuscation; cosmetic vs content kept apart; behaviour carried, never inferred; build-to-build comparison | `src/compare/differential.js`, `tools/compare/bench.mjs` |

The first technique was found by the baseline, not by thinking about it: **before the change the stub was not recognisable in the output; after it, the stub prints identically to the shipped stub on all three real builds**, and the creator's statements print identically too.

## 7. Before and after, measured

Both supplied samples, through the production Deobfuscate workflow (`src/pipeline/unified.js`, 14 stages), once as pasted text and once as the public-download address (with the harness serving that one address from the supplied file and recording every other request without sending it). **Old engine** = commit `b5c9e6c` in a separate worktree; **new** = this tree. The instrument that reads the outputs (parser, printer, protected-loader finder) is this tree's in both columns. Median of 5 runs per cell, taken on a 4-core machine while the unit suite was running on another core, so the times show the order of magnitude and the direction, not a benchmark. Numbers are for sample 1 (SakuraUI-style, 3,318 bytes) and sample 2 (Arqel-style, 3,660 bytes); where they differ, both are given. Inputs: the files' SHA-256 values are unchanged from the supplied ones (`f214600f…5c842`, `40da5874…bccf506`).

| Measure | Before (`b5c9e6c`) | After | Note |
|---|---|---|---|
| Loader recognised as Junkie | yes | yes | unchanged |
| Configuration extracted (service, identifier, provider, UI library, anti-tamper reference) | yes | yes | unchanged; two more result fields (`docs`, `gated`: the key UI's success callback is found) |
| Requests the pipeline made when the file was **pasted** | 1: the UI library on the CDN | **0** | the client runtime is never fetched (`retrievalPolicy`) |
| Requests when given the **address** | 2: the public download, then the UI library | **1**: the public download | the documented public download stays retrievable |
| Retrieval route of the UI-library address | `link-fetcher`, possible | `none`, not possible, with the stated reason | |
| Stages (pasted) | retrieve *failed*, functions *warn*, validate *warn* | retrieve *skipped*, functions *skipped*, validate *failed* | `validate` is *failed* for every outcome other than validated / syntax-valid / partial (`unified.js:575`); the label next to it says *Payload unavailable* |
| Verdict | **Partially reconstructed** | **Payload unavailable** | the stub's locals counted as unresolved reconstruction before |
| Creator statements (6 / 17) that print identically at the top level of the output | **0 of 6, 0 of 17** | **6 of 6, 17 of 17** | measured by printing each top-level statement |
| Protected-loader stub recognisable in the output | no | **yes** | |
| Stub prints identically to the input's stub | no (not recognisable) | **yes** | AST-identical on all three real builds |
| Strings / numbers / functions in the creator part | 15 / 2 / 0 and 13 / 30 / 0 | same | counted on the input; with the statements identical the output has the same |
| Output | 5,266 / 5,622 bytes; 173 / 178 lines | 5,035 / 5,385 bytes; 173 / 178 lines | the line count is unchanged, the difference is the stub's own text |
| Syntax | output parses | output parses | |
| Structural verification | none | AST identity of the stub and of every creator statement with the supplied file | |
| Behavioural verification | not done | **not done**: needs Roblox, an executor and an entitlement | stated, not inferred |
| Recovery of the creator's program | not in the file | **not in the file** | no static tool can produce it; the verdict now says so |
| Median time, pasted | 92 / 71 ms | **51 / 34 ms** | less work: the stub is no longer rewritten and nothing is fetched |
| Median time, by address | 58 / 81 ms | **33 / 34 ms** | |

**What the numbers say, and what they do not.** The improvements are in what the pipeline *does not do* to a file whose program is not in it: it no longer rewrites the vendor's stub, no longer fetches a runtime it has no use for, and no longer reports unresolved reconstruction that was the stub's own locals. **No recovery percentage is claimed**: there is no creator program to recover from these two files, so there is nothing to measure it against.

**The bit32 change (#119)** has **no measured effect on the corpus**: re-measuring the 158 fixtures of the sets that contain `bit32` (obscura 1.0.0, 1.0.1, 1.1.0, clyde, fusgato) against their committed per-fixture records reproduces all of them (0 differ), and the 202-pair differential benchmark is identical between the old and the new engine (0 rows differ, same summary). The change is justified by Luau's coercion table and by its own tests (`tests/xxxiv-bit32id-context.test.mjs`, 11 tests, which check each rewrite against exact evaluation at corner values), not by a corpus gain; it is reported as such.

**The differential comparison** (`data/benchmarks/differential.json`) over the 202 corpus pairs that have an authorised original: 72 cosmetic-only, 130 with content differences (functions 124, calls 105, strings 108, numbers 108, control-flow 106, residual obfuscation 44, wrappers 42 of those 130; one row can have several), mean structure F1 0.674. These are *counts of named differences against the original*, not a success rate; calibration against the project's committed records is in `tests/xxxiv-differential.test.mjs`.

## 8. Tests

| Suite | Before (`b5c9e6c`, REPORT-XXXIII) | After | Notes |
|---|---|---|---|
| Unit (`npm test`) | 1,393 tests: 904 pass, 0 fail, 489 skipped | **1,443 tests: 954 pass, 0 fail, 489 skipped** | +50 tests, all new, all passing; the skip count is unchanged: of the 489, 482 are "reference Lua unavailable here" (`QS_LUA_PYTHON` unset), 6 are third-party material that is deliberately not stored in the repository, and 1 carries no reason text |
| Browser (`npm run test:e2e`) | 91 / 91 (REPORT-XXXI; `tests/e2e/ui.e2e.mjs` is unchanged since) | **91 / 91, 0 skipped** | includes the workflow where the page says the program is not in the file |

The 50 new tests, by file:

| File | Tests | What they pin |
|---|---|---|
| `tests/xxxiv-junkie-mechanism.test.mjs` | 19 | the protected-loader hold-out and its safety refusal (a stub that shares a name with the rest of the file is **not** held out), the stub restored at its position from the end, `programInFile: false` deciding the verdict for pasted and retrieved files alike, the retrieval policy (client runtime never fetched; gated callback address gets the owner route; public download and content-addressed objects stay retrievable), the success-callback and header-docs extraction, and the supplied samples (skipped with a reason where the git-ignored files are absent) |
| `tests/xxxiv-bit32id-context.test.mjs` | 11 | each coercing operand position of Luau's table, each non-coercing position left alone (shift counts), exact evaluation at corner values for every rewrite, and the budget |
| `tests/xxxiv-differential.test.mjs` | 14 | each named difference kind, cosmetic versus content, call order, the "not comparable" cases, build-to-build comparison, and calibration against the project's committed records |
| `tests/xxxiv-knowledge.test.mjs` | 6 | the knowledge-base contract: every cited repository file exists, a verified entry has more than documentation behind it, no third-party identifiers, statuses from the allowed set |

Real defects the tests found in my own code while writing them (all fixed before this report): the hold-out's safety check collided with the stub's own locals; a retrieved payload bypassed the "program not in the file" rule; the knowledge-base contract rejected two of my entries (a title that was too short; a "verified" entry that only had documentation behind it); and the comparator's first label ("semantic") overclaimed against the committed records and was renamed "content".

Not covered, stated plainly: **no test runs the protected loader** (not possible and not permitted: it needs a Roblox client, an executor and an entitlement), **no test uses a real Luau binary** for the bit32 rewrites (the reference is the project's sandbox plus Luau's source), and **the Discord deobfuscator itself is not tested** because it was not available.

## 9. Regression comparison

Every change is measured against what the project already commits, not against a fresh baseline taken for the purpose.

| Check | Command | Result |
|---|---|---|
| Per-fixture regression records | `node tools/regress/records.mjs --check` (all sets; run in two parts: the five sets that contain `bit32`, then the rest) | **1,227 fixtures checked (158 + 1,069), 0 differ from their committed record** (same 1,227 as REPORT-XXXI) |
| Differential benchmark, old engine against new | `tools/compare/bench.mjs --engine-root <worktree of b5c9e6c>` against the current tree, one comparator for both | **202 pairs, 0 rows differ, identical summary** (72 cosmetic-only, 130 content-differences, mean F1 0.6743) |
| Unit suite | `npm test` | 1,443 tests, 954 pass, **0 fail**, 489 skipped (the same 489 as before) |
| Browser suite | `npm run test:e2e` | **91 / 91** |
| Supplied samples unchanged | `sha256sum` on the two fixtures | `f214600f…5c842` and `40da5874…bccf506`, as retrieved |

**Why the scope of each change is narrow.**

- The protected-loader hold-out runs only when `looksLikeJunkieLoader` matches, and then only when free-name analysis proves the stub shares no name with the rest of the file; otherwise it records a skipped step with the reason and the generic passes run as before.
- The retrieval policy changes only requests to `*.jnkie.com` hosts (the public download and content-addressed objects keep their earlier behaviour).
- The verdict change applies only where a dedicated reader has recorded `programInFile: false`; the previous user of that record (LuaQ) behaves as before.
- The bit32 rewrite is applied only when the exact evaluator agrees modulo 2^32 on the corner values, so a rewrite that is not provably equal is not made. Across 1,227 fixtures and 202 pairs it changes nothing; the gain it is justified by is in its own tests (#119).
- The comparator and the benchmark tool are new and nothing imports them from the pipeline.

**What this comparison does not show.** It shows no regression on the corpus the project has; it does not show an improvement on that corpus, because none was expected there. The two supplied samples are the only inputs on which behaviour changed, and section 7 gives that change.

## 10. Security and licence considerations

- **Nothing was run.** The stub is not executed or emulated; the pipeline's verdict for these files is *payload unavailable*, behaviour is *unverified* (needs Roblox, an executor and an entitlement), and structural verification is by AST identity with the supplied file.
- **No key, HWID or executor identity was sent anywhere; no check, whitelist or owner endpoint was called; no authentication, payment or access control was circumvented** (including the main site's Cloudflare challenge). The stub was not decoded, and the one per-build string in it was left uninvestigated for that reason.
- **Terms were read and followed per host** (`docs/research/website-analysis.md`): the documentation allows AI input; the main site, API and CDN publish restrictive signals, so after reading them nothing was requested from the main site, and the API and CDN were used only for user-supplied addresses, one at a time, with no enumeration. The product's link fetcher does the same.
- **No third-party script bytes, tokens, hashes of third-party payloads (other than the two supplied samples' retrieved-payload hashes the brief asks for, in the XXXIII report), service names or identifiers are committed**: `tests/xxxiv-knowledge.test.mjs` enforces that for the knowledge base, and a search of tracked files found one supplied token embedded as a test vector in an earlier test, which is now a synthetic one. The samples live in git-ignored `tests/corpus/user-local/junkie/` and `local/`.
- Licences: Luau MIT (no code copied); Arqel repository MIT, SakuraUI repository without a licence file (facts only); GumTree paper cited, no code adopted.

## 11. Corrections to earlier reports

1. **REPORT-XXXIII said the guard is "identified and reported, never decoded".** That described the Junkie-specific analysis. The generic pipeline did rewrite the guard: it renamed its locals, folded its string fragments into readable literals (six URL literals appeared in the output) and unwrapped it. Fixed by technique 1; a correction notice is at the top of that report.
2. **REPORT-XXXIII described the UI library as not retrieved**, but the pipeline tried to fetch it as an ordinary dependency (my XXXII allow-list change caused it). Fixed by technique 2.
3. **REPORT-XXXII and the Junkie research note said the vendor documentation was "read in full".** All 35 pages were downloaded; the SDK pages were read in full and the rest by search. Corrected in place.
4. **One full supplied token was embedded in a test** (`tests/xxxii-junkie.test.mjs`) against the project's own policy. Replaced with a synthetic token.

## 12. Remaining unknowns, and the exact evidence needed

| Unknown | Evidence that resolves it |
|---|---|
| What the Discord tool does beyond `!get` | the exact deobfuscation command and the file it returned for one supplied sample (or a script you own), and whether a key was used; or the tool's repository |
| The dashboard's client code and network behaviour | from your own browser, the saved page or network log of the public script-setup page, with cookies, tokens and keys removed |
| What the stub's single per-build string is | not pursued (it would mean decoding the protected loader); no reconstruction of the user's program depends on it |
| Which obfuscator, if any, Junkie's build runs | Junkie's own statement; `LPH_*` names alone do not establish it |
| Behaviour of a protected hub | the owner's own run of their own script, with the behaviour they observed |
| bit32 rewrites against a real Luau binary | a Luau binary in the test environment (the reference here is the project's sandbox and Luau's source) |
| "Incorrect variable relationships" in the differential comparison | not covered; needs the locals of the two programs aligned |
