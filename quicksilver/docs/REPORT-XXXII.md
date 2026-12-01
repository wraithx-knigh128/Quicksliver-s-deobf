# Report XXXII — OMEGA NEXUS: Junkie public-source integration, external research, and a verified engine improvement

## 1. Starting commit

`e295220` on branch `ccr-17f6469c-lf3p64` (Prompt XXXI final: "re-record the three explained records; report sections 6 and 9; final figures"). Baseline verified before any change: `npm test` → **869 pass, 0 fail, 489 skipped** (the skips need `QS_LUA_PYTHON` or git-ignored local corpora). The architecture was re-mapped from `docs/ARCHITECTURE.md` and the source; no previously verified behaviour was removed.

## 2. API investigation findings (Junkie / jnkie.com)

The screenshot and two sample URLs are the **Junkie** Roblox key system. Its developer documentation **does** exist at `docs.jnkie.com` (the earlier "no developer docs" note in `REPORT-XIX.md`/`API-CATALOGUE.md` is now corrected). The full documentation set was read (saved to the git-ignored `local/junkie/docs/`); findings and sources are in **`docs/research/junkie.md`**. _(Corrected in Prompt XXXIV: all 35 pages were downloaded, but the SDK pages were read in full and the rest by search; see `docs/research/junkie.md`.)_

Model: a creator uploads a script; Junkie hosts it behind a **public token** and delivers it through a public, credential-free endpoint. The key and any paid-tier check run **at run time inside the delivered loader**, not at download time (the SDK's `load_script()` "only requires `script_id`"; "the downloaded protected loader performs its own authentication").

## 3. Verified endpoint behaviour

Confirmed directly against the live API on 2026-11-30 (bytes kept in git-ignored `local/`):

| Request | Result |
|---|---|
| `GET api.jnkie.com/api/v1/luascripts/public/<token>/download` | **302** → `cdn.jnkie.com/<sha256>.lua` (content-addressed), Cloudflare-fronted |
| follow to the CDN | **200 `text/plain`** — the script text (Lua/Luau) |
| unknown token | **404 `application/json`** `{"error":{"code":"script_not_found",…}}` |

No key, HWID, or executor identity is needed for the download — it is a public resource. The admin REST API (`api/v2`, Bearer key) and the whitelist/validation endpoints are the service's own client/admin flow and are **not** used.

## 4. Research sources and useful discoveries

Implementations were read at source level (paths + licences in **`docs/research/external-techniques.md`**):

- **Prometheus** (`prometheus-lua/Prometheus`, Prometheus Licence). `NumbersToExpressions.lua` read in full: it uses **addition / subtraction / modulo + hex/binary/scientific representations — no bitwise identities**. QuickSilver's `fold` already evaluates these (verified: `(1000*2+50)-25 → 2025`). **A corrected hypothesis, and a verified non-gap.**
- **Prometheus-Deobfuscator** (`0x251/…`, MIT, Python) — feature checklist corroborating the existing Vmify recovery.
- **unluac** (SourceForge, MIT, Java) — the canonical bytecode→AST decompiler design; matches QuickSilver's `src/decompile/` shape.
- **Luau** (`luau-lang/luau`, MIT). `VM/src/lbitlib.cpp` read: `bit32.band/bor/bxor/bnot` coerce operands with `luaL_checkunsigned` and return `lua_pushunsigned(trim(r))` — **unsigned 32-bit, operands coerced to uint32**. This is the soundness basis for the new pass.
- **SiMBA** (already cited in `mba.js`) — the linear-MBA recovery the new pass complements.

## 5. Techniques selected for implementation

1. **Junkie public-source adapter** (a real new capability): recognise the documented loader forms, extract/validate the public token, build the canonical download URL, validate retrieved content, and hand the recovered source to the unified pipeline — reusing the existing public link fetcher. One workflow, no separate tool.
2. **bit32 identity simplification** (`src/passes/bit32id.js`): remove neutral-element / involution wrappers (`xor 0`, `and 0xFFFFFFFF`, double `bnot`, repeated operands, constant-only calls) that survive the MBA pass and appear in lifted VM bitwise arithmetic. Chosen because it was an *empirically measured* residue (not a guess), it is **sound** on the Luau semantics confirmed above, and every rewrite is **verified** before being accepted.

## 6. Exact files and components changed

- **New:** `src/loader/junkie.js`, `src/passes/bit32id.js`, `tests/xxxii-junkie.test.mjs`, `tests/xxxii-bit32id.test.mjs`, `docs/research/junkie.md`, `docs/research/external-techniques.md`, `docs/research/index.md`, `docs/REPORT-XXXII.md`.
- **Changed:** `api/_lib/safe-fetch.js` (+`api.jnkie.com`, `cdn.jnkie.com`), `src/loader/analyze.js` (Junkie loader family + fetch hosts), `api/fetch.js` (Junkie content validation on the retrieved body), `src/recover/pipeline.js` (new `bit32id` step after `mba`), `docs/API-CATALOGUE.md` (Junkie now documented), `docs/KNOWN-ISSUES.md`.

## 7. Before-and-after benchmark results

**bit32 identity pass**, measured through the full pipeline (`recover`):

| Input | Before | After |
|---|---|---|
| `bit32.band(bit32.bxor((a+b)-2*bit32.band(a,b), 0), 0xFFFFFFFF)` | `bit32.band(bit32.bxor(bit32.bxor(a,b),0), 4294967295)` | `bit32.bxor(a, b)` |
| `bit32.bor(bit32.band(a,0), bit32.bxor(c,c))` | unchanged | `0` |
| `bit32.bnot(bit32.bnot(bit32.band(a,b)))` | unchanged | `bit32.band(a, b)` |
| `bit32.bor(a, 0xFFFFFFFF)` | unchanged | `4294967295` (unsigned, not `-1`) |

Each is confirmed behaviour-equal to its input by the project's Lua sandbox across seven input vectors (`tests/xxxii-bit32id.test.mjs`). The pass refuses the cases that would be unsound (a bare variable lifted out of its coercion; an impure operand such as a call) — verified by negative tests.

**Junkie adapter:** the two documented loader forms and the screenshot form are recognised, the token is extracted and validated, the SCRIPT_KEY/key is redacted, and the fetch path follows the 302 to the CDN and returns the script (mock-fetch test), while a JSON API-error body is rejected.

## 8. New test results

- `tests/xxxii-junkie.test.mjs` — **13 tests, all pass** (recognition, token validation, redaction, content validation, generic-analyzer classification, fetch handoff incl. 302→CDN and error rejection).
- `tests/xxxii-bit32id.test.mjs` — **11 tests, all pass** (identity collapses with sandbox reference comparison; soundness refusals; idempotence).

## 9. Regression comparison

Full `npm test`: **1382 tests, 893 pass, 0 fail, 489 skipped** (baseline was 1358 / 869 / 489; the 24 new tests are the Junkie and bit32id suites, with no other count change). This run includes `tests/xxx-records.test.mjs`, which re-measures the **first fixture of every corpus set** against its committed record field-for-field — it passed, so the new `bit32id` pipeline step changed none of those.

**Per-fixture records `--check`: 0 differ.** The new pass can only affect a fixture whose recovered output contains `bit32` calls. A scan of the committed corpus found exactly two such sets — **obscura** (all three versions) and **clyde**; every other set's lifted output is Lua 5.1 or carries no `bit32`. Both were run through the full per-fixture `--check`: **obscura 129/129 reproduce, clyde 25/25 reproduce** — 0 differ. So the pass left the legitimate `bit32` operations in those outputs untouched and changed no recorded field anywhere. **No records required regeneration.** (The `bit32id` step uses `quiet: true`, exactly like the existing `mba` step, so it never adds itself to a fixture's `stages.applied`; it affects a record only by genuinely changing the reconstructed output, which it did not for any committed fixture.)

## 10. Security and licence considerations

- The Junkie download is retrieved only through the existing SSRF-safe public fetcher (host allow-list, https-only, no redirects off the list, size cap, deadline). No key/HWID/executor identity is sent; the whitelist/validation endpoints and the owner-only REST API are never called. Retrieval is never reported as deobfuscation; a payload gated behind the runtime key check is recovered only as far as the file shows (as in Test 10), never fabricated.
- Secrets in a pasted loader (`SCRIPT_KEY`, a key to `check_key`) are redacted.
- The `bit32id` pass executes nothing; it reads the AST and verifies rewrites with an internal exact evaluator.
- Licences recorded for every inspected project; no third-party code was copied. Third-party script bytes and the specific Junkie tokens stay in git-ignored `local/`; committed docs name only the documented API hosts.

## 11. Unresolved problems

- `bit32id` conservatively leaves doubly-nested identity wrappers whose inner simplification would expose a bare variable (e.g. `bit32.bxor(bit32.bor(x,0), bit32.band(x,0xFFFFFFFF))`), because lifting the bare variable out of its coercion is unsound without parent-context tracking (KNOWN-ISSUES #118-new). The common single-wrapper case is handled.
- Junkie: a script whose real functionality is delivered only after the runtime key check is recoverable only as far as the downloaded file shows; that is a property of the protection, not a lifting gap.
- Pre-existing items in `docs/KNOWN-ISSUES.md` are unchanged.

## 12. Next highest-value engineering priorities

1. Context-aware `bit32id`: track whether a bit32 call is itself a bit32 operand so nested identity wrappers can be removed soundly.
2. A committed, synthetic bitwise-MBA corpus set (originals + a controlled MBA transform authored in-repo) so the bit32id/MBA gains are measured in the per-fixture records, not only in unit tests.
3. Junkie: when the owner supplies a key they hold, a strictly owner-gated retrieval could be offered the way the Luarmor owner-check is — only if a documented, owner-authorised route is confirmed.
