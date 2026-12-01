# Report XXXIII — The Junkie end-to-end reconstruction challenge: two real samples

> **Corrected in Prompt XXXIV (`docs/REPORT-XXXIV.md`).** Two statements below were wrong about what the production pipeline did. (1) "The guard is identified and reported, never decoded" described the Junkie-specific analysis only: the generic passes did rewrite the guard (renaming locals, folding its string fragments into readable literals, unwrapping it), so much so that it could not be recognised in the output. (2) The UI library at `cdn.jnkie.com` was described as not retrieved, but the pipeline tried to fetch it as an ordinary dependency. Both are fixed and tested in Prompt XXXIV; the findings about what the two files are (UI loaders with a protected-loader stub, the program delivered at run time) stand.


## Starting point

Branch `ccr-17f6469c-lf3p64`, latest commit `d02b9a0` (Prompt XXXII). The two samples supplied as download URLs:

- `.../luascripts/public/9b02…3087/download`
- `.../luascripts/public/d45d…2255/download`

Retrieved through the Junkie adapter's documented public path (`api.jnkie.com/.../download` → **302** → `cdn.jnkie.com/<sha256>.lua` → **200 text/plain**). Raw bytes and headers are preserved in the git-ignored `local/junkie/` and `tests/corpus/user-local/junkie/`; nothing third-party is committed.

| Sample | public token | retrieved sha256 (= the CDN object name) | bytes | lines |
|---|---|---|---|---|
| 1 | `9b02…3087` | `f214600f62c2b3bd0c035e08f4b9de907985fc66cac7e3c7c1f8ac893605c842` | 3318 | 33 |
| 2 | `d45d…2255` | `40da5874a706de3376217c5474702b524cc9f447c500c14452c411542bccf506` | 3660 | 40 |

## What the two payloads actually are (the honest finding)

Both retrieved payloads are **Junkie UI loaders**, not obfuscated user programs. Each is:

1. A short comment header and `local UI = loadstring(game:HttpGet("https://cdn.jnkie.com/<UILib>.lua"))()` — the Junkie UI library (the service's own client runtime; sample 1 `SakuraUI.lua`, sample 2 an `…ui.lua`). This is the client runtime, not a user payload.
2. **Readable configuration** the user wrote: appearance/theme/shop tables and `Links`/`Storage` fields. This block is the user's own source and needs no reconstruction — it is already plain Lua.
3. `UI:LaunchJunkie({ Service = …, Identifier = …, Provider = … })` — the call that starts the key flow and, after the loader's own key/HWID check, delivers and runs the **protected script at run time**. That script is **not in the file** (the server-side-payload pattern already seen in Test 10).
4. An appended `do … end` **anti-tamper guard** (identical template in both: 511 AST nodes, 83 string fragments, the "JNKIE Loader — Unauthorized tampering…" warning). Structurally it reads `getgenv().SCRIPT_KEY`, uses the executor's own HTTP (`syn.request`/`http_request`), can `:Kick`, and `loadstring`s a string it assembles. It is a run-time anti-tamper + telemetry guard, **not** a VM protecting a user program.

**Therefore there is no obfuscated user program in either file to lift.** The "protection" is (a) the run-time key gate — the real script is delivered by `LaunchJunkie`, behind the key/HWID check, and is not present — and (b) the anti-tamper guard. Reporting a decoded guard or a "reconstructed" program here would be dishonest: the readable loader *is* the file's own source, and the protected payload is elsewhere. Consistent with the project's constraints, the guard is **identified and reported, never decoded into an endpoint or removed/bypassed**, and no key/HWID is ever sent.

## The defect found and fixed

Running both samples through the Prompt XXXII engine exposed a real recognition gap: the dedicated adapter `analyzeJunkie` returned **`null`** for both. It recognised the documented `load_script`/`check_key`/`get_key_link`/download-URL/`library.lua` surface, but **not** the UI-loader surface these samples use (`cdn.jnkie.com/<UILib>.lua` + `:LaunchJunkie{…}`). The generic analyzer recognised only the family and the fetchable `cdn.jnkie.com` request.

Fixes (semantics-preserving, static, no bypass):

- **`src/loader/junkie.js`** now recognises the UI-loader form: a `cdn.jnkie.com/<lib>.lua` UI library (told apart from the content-addressed `<sha256>.lua` download object), the `:LaunchJunkie{Service, Identifier, Provider}` call (config extracted — public config per docs, not credentials), and the `do…end` anti-tamper guard (by its JNKIE template). It classifies the payload as **runtime-delivered, not retrievable** (`retrieval.possible = false`, route `none`), with an accurate reason, and adds notes that the guard is reported, not removed.
- **`src/loader/analyze.js`** now attaches the dedicated Junkie analysis (`result.junkie`) whenever a Junkie loader is detected, so the Loader view shows the family-specific understanding (config, UI-loader form, anti-tamper, retrieval verdict) rather than only the generic host recognition. Non-Junkie loaders are unaffected.

## Before / after measurement

Stages are reported separately (the engine must never conflate them):

| Measurement | Sample 1 | Sample 2 |
|---|---|---|
| Loader recognised | before: family only · **after: UI loader, config, guard** | same |
| Payload (this file) retrieved | yes (302 → CDN → text/plain Lua) | yes |
| Obfuscation of a user program identified | **none present** (an anti-tamper guard is identified, not a user-program obfuscation) | same |
| Functions reconstructed | n/a — no obfuscated user functions in the file | n/a |
| Strings recovered | already readable (config) | already readable |
| Constants recovered | already readable (config) | already readable |
| Syntax-valid | yes (parses as Luau) | yes |
| Structurally reconstructed | the readable loader is the structure; `Service/Identifier/Provider` config extracted; guard flagged | same |
| Behaviourally verified | no — needs real Roblox + executor + a valid key; the guard is deliberately not run (`unverified`) | no |
| Remaining limitations | protected script is runtime-delivered (not in file); guard identified, not decoded/bypassed | same |

`analyzeJunkie`: **null → full recognition** (uiLoader=true, antiTamper=true, config extracted, retrieval classified). Processing time (full `recoverSource`): ~87 ms (sample 1), ~36 ms (sample 2); `analyzeJunkie` itself is sub-millisecond. New techniques: UI-loader recognition + config extraction + anti-tamper identification + analyzer attachment. Regressions: none (see below).

## bit32id / KNOWN-ISSUES #119 relevance

Checked directly: the recovered output of **both** samples contains **0 `bit32` calls** (the config is plain Lua; the guard uses no `bit32`). So the Prompt XXXII `bit32id` pass and its #119 nested-wrapper limitation **do not apply** to these samples — an honest non-gap, recorded rather than forced.

## Research

No new external code was adopted; the relevant prior research stands (`docs/research/junkie.md` — the public API and SDK; `docs/research/external-techniques.md` — Luau bit32 semantics). The SDK's documented `:LaunchJunkie` UI surface was confirmed against the samples' own structure. Licence/boundary posture unchanged: only the public download is used; no key/HWID/whitelist/owner-API calls.

## Test results

- **New:** `tests/xxxiii-junkie-loader.test.mjs` — 11 tests (7 synthetic always-run: UI-loader recognition, config extraction, CDN-library vs download-object, guard-optional, analyzer attachment, byte-preservation, negative; 4 on the supplied samples, which skip with a reason when the git-ignored files are absent). All pass.
- **Regression:** the two real samples are permanent fixtures in `tests/corpus/user-local/junkie/` (git-ignored, read statically, skipped-with-reason when absent), following the `tests/uploads.test.mjs` convention.
- **Full suite + corpus:** see section below.

## Regression comparison

Full `npm test`: **1393 tests, 904 pass, 0 fail, 489 skipped** (XXXII baseline 1382 / 893 / 489; the 11 new tests are the XXXIII Junkie-loader suite, no other count change, no failures). The change is additive — a new `result.junkie` field and a new adapter branch — and the per-fixture records are unaffected because no corpus fixture is a Junkie loader (the family matches only `jnkie.com`, which none of them use); the records test (first fixture of every set) passed within the suite.

## Security and licence considerations

- Only the public download is used; the 302 is followed to `cdn.jnkie.com` within the fetcher's allow-list. No key, HWID, or executor identity is sent; the whitelist/validation endpoints and the owner-only REST API are not called.
- The anti-tamper guard is identified and reported, never decoded into an endpoint, removed, or bypassed. The protected payload delivered at run time is not fetched.
- The adapter is read-only: a test asserts the source sha256 is unchanged after analysis. Third-party bytes and the specific hub config values stay out of the repository.

## Remaining limitations

- The protected script is delivered at run time behind the key/HWID check; it is not in either file and is not retrieved. This is a property of the protection, not a lifting gap.
- The anti-tamper guard is identified structurally but not decoded or bypassed (out of scope).
- Behaviour cannot be verified without a real Roblox + executor environment and a valid key; classified `unverified`.

## Next engineering priorities

1. Surface `result.junkie` in the Loader-view UI (the data is now attached; the view can render the config, the UI library, the guard, and the runtime-delivered verdict).
2. A committed synthetic UI-loader corpus entry so the recognition is measured in the per-fixture records, not only in unit tests.
3. The XXXII `bit32id` context-awareness follow-up (#119) remains the top engine-internal item; it is unrelated to these samples.
