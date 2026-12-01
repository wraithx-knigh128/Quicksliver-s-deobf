# Releasing QuickSilver (OMEGA NEXUS)

A production release is the result of the gates below passing on the exact tree being released, not of a deployment that starts. Introduced in
Prompt XXXV; `docs/REPORT-XXXV.md` records the first run.

## What is deployed

Vercel builds from Git (project root directory `quicksilver/`). The deployment is:

* **the static site**: every tracked file except what `.vercelignore` excludes (`/tests`, `/tools`, `/docs`, `/license`, `/node_modules`, `/local`,
  `*.log`, `/data/research/experiments.jsonl`, and the Luraph engine's directories). That includes `index.html`, `src/`, `css/`, `fonts/`, `img/`,
  `data/` (samples, research records, compatibility data) and the notices;
* **the functions** in `api/` (`vercel.json` lists their limits and the extra files each bundles).

Nothing is generated at build time (`buildCommand: null`). So "the production build" is that file set, and `tools/release/build.mjs` reproduces it
from the tree into `.release/site/` (git-ignored) to inspect it and to run the browser suite against it.

## The twelve gates

`node tools/release/gates.mjs` evaluates every gate on the current tree and exits non-zero unless all pass. A gate that could not be evaluated
(for example a suite that was not run on this tree) is **not run**, which is not a pass.

| # | Gate | How it is checked |
|---|---|---|
| 1 | Licence clearance for every distributed third-party engine | every directory under `api/_engine/` in the deploy set is listed in `tools/release/manifest.json` with a licence verified against its upstream and its licence file present; the Luraph engine's files are absent |
| 2 | Authorised test material only in the public distribution | every file in `data/samples/` is in its index with a provenance group from the manifest, every tool whose output is shipped has its licence text in `data/samples/LICENSES/`, and nothing from `local/`, `tests/corpus/user-local/` or `obfuscated-local/` is in the deploy set |
| 3 | No exposed secrets or credentials | a pattern scan of every file in the deploy set (API keys, tokens, private keys, JWK private parts) |
| 4 | No unresolved critical security vulnerabilities | `npm audit` reports no high or critical advisory, and the manifest's security findings list has no open critical or high item |
| 5 | Correct result classification | invariants on `src/validate/outcome.js`: nothing is "success" unless validated; an unavailable payload is never a failed reconstruction or a failed stage; an unverified result is never "done" |
| 6 | Passing unit tests | `npm test` log for this tree: 0 failures |
| 7 | Passing browser tests | `npm run test:e2e` log for this tree, and the same suite against the staged production set: 0 failures |
| 8 | Passing regression checks | `tools/regress/records.mjs --check` (all sets) and `tools/compare/bench.mjs --check`: 0 differences |
| 9 | Successful production build | `tools/release/build.mjs`: the file set is reproduced; required assets present; no excluded sample, engine, local file, source map or test file in it |
| 10 | Verified environment configuration | `vercel.json` parses; every function file and every `includeFiles` pattern resolves; the security headers are set; every environment variable the server reads is documented below |
| 11 | Working error handling | each JSON endpoint answers malformed or refused requests with a 4xx JSON body and no stack trace (exercised in-process, no network) |
| 12 | Documented rollback procedure | this file has the rollback section below |

Logs for gates 6–8 are written by `sh tools/release/verify.sh` into `.release/logs/<fingerprint>/`. The fingerprint is a hash of every file that
would be committed except documentation, so a log proves a suite passed **on this tree**; any code change makes the old logs not count.

```
node tools/release/build.mjs          # stage and inspect the deploy set (gate 9)
sh tools/release/verify.sh            # unit, browser (dev and staged), records, benchmark: long (about 90 minutes here)
node tools/release/gates.mjs          # all twelve gates; exit 0 only when every one passes
```

**Never bypass a failed gate to get a green deployment.** If a gate fails, the release is preview-only until it passes.

## Environment variables

Secrets are set in the Vercel project's environment settings, never in the repository. Everything is optional: without a variable the feature it
enables says that it is not configured.

| Variable | Read by | Purpose |
|---|---|---|
| `QS_FETCH_RPM` | `api/fetch.js` | link imports per minute per client (default 30) |
| `QS_FETCH_AUTH`, `QS_FETCH_AUTH_TOKEN`, and the variables `QS_FETCH_AUTH` names (e.g. `QS_FETCH_SECRET_1`) | `api/fetch.js` | owner credentials for the owner's own private files (off by default); see `api/_lib/safe-fetch.js` |
| `QS_ORIGIN_GITHUB_TOKEN`, `QS_ORIGIN_DISABLED` | `api/origin.js` | online origin search (GitHub code search) |
| `QS_REVOKED_IDS` | `api/license.js`, `api/reconstruct.py` | revoked licence ids |
| `QS_LICENSE_PUBLIC_KEY`, `QS_REQUIRE_LICENSE` | `api/_lib/entitlement.js`, `api/reconstruct.py` | licence verification key; fail closed when required and no key is set |
| `QS_ENGINE_MODE`, `QS_ENGINE_MAX_BYTES`, `QS_ENGINE_RPM`, `QS_ENGINE_CONCURRENCY`, `QS_ENGINE_TIMEOUT_S`, `QS_ENGINE_MEM_MB` | `api/engine.js`, `api/_lib/isolate.js` | the MoonSec and Prometheus server engines |
| `QS_RECONSTRUCT_MODE`, `QS_RECONSTRUCT_TOKEN`, `QS_RECONSTRUCT_RPM`, `QS_RECONSTRUCT_CONCURRENCY`, `QS_RECONSTRUCT_MAX_BYTES`, `QS_RECONSTRUCT_MAX_SECONDS`, `QS_RECONSTRUCT_READ_TIMEOUT`, `QS_CHECK_CACHE_SECONDS` | `api/reconstruct.py` | the Luraph engine endpoint (reports "not installed" in a release; see `api/_engine/luraph/NOTICE.md`) |
| `QS_LURAPH_ENGINE_DIR`, `QS_LURAPH_BIN_DIR` | `api/_engine/luraph/service.py` | where an owner-installed engine is (never set in a public release) |
| `QS_RETRIEVE_MODE`, `QS_RETRIEVE_TOKEN`, `QS_RETRIEVE_RPM`, `QS_LUARMOR_API_KEY`, `QS_PASTEBIN_DEV_KEY`, `QS_PASTEBIN_USER_KEY`, `QS_ROBLOX_API_KEY` | `api/retrieve.js`, `api/_lib/providers.js` | owner-authorised retrieval providers (off by default) |
| `QS_GITHUB_TOKEN`, `QS_GITHUB_REPOS`, `QS_GITHUB_RPM` | `api/github.js` | GitHub retrieval |
| `QS_RESEARCH_TOKEN`, `QS_RESEARCH_MODEL`, `QS_RESEARCH_BASE_URL`, `QS_RESEARCH_EFFORT`, `QS_RESEARCH_HOSTS`, `QS_RESEARCH_MAX_CHARS`, `QS_RESEARCH_RPM`, `QS_RESEARCH_TIMEOUT_MS`, `ANTHROPIC_API_KEY` | `api/research.js`, `api/_lib/research-*.js` | the research service |
| `QS_ASSISTANT_MODE`, `QS_ASSISTANT_TOKEN`, `QS_ASSISTANT_RPM` | `api/assistant.js` | the research assistant |

## Deploying

1. Run the three commands above on the commit to be released; every gate must pass.
2. Push the commit. Vercel builds a **preview** deployment from it (previews are behind Vercel authentication).
3. Verify the preview independently: the page loads; `GET /api/engine` answers JSON; `GET /api/reconstruct?check=1` answers `installed: false`;
   a sample from the Samples menu runs through the Deobfuscate workflow; `/tests/`, `/tools/`, `/local/` and `/api/_engine/luraph/deobf/` are 404.
4. Promote that exact deployment to production (Vercel: *Promote to Production*, or merge to the production branch). Repeat step 3 on the
   production URL.

## Rollback

Every deployment Vercel has built stays available, so a rollback does not rebuild anything:

1. **Instant rollback**: in the Vercel project, *Deployments* → the last production deployment that passed the gates → *Instant Rollback*
   (or *Promote to Production*). Production traffic moves to it at once; the bad deployment stays inspectable.
2. **Switch a feature off without a rollback**: `QS_ENGINE_MODE=off`, `QS_RECONSTRUCT_MODE=off`, `QS_RETRIEVE_MODE=off`, `QS_ASSISTANT_MODE=off`
   or `QS_ORIGIN_DISABLED=1`, then redeploy the same commit (environment changes apply to new deployments).
3. **Fix forward**: revert the commit on the branch (`git revert <sha>`), let the gates run on the revert, and deploy it as above.
4. Record what happened, which deployment was rolled back to, and the gate that should have caught it, in `docs/KNOWN-ISSUES.md`.

A rollback never restores the Luraph engine's files: they are not in any release (see `api/_engine/luraph/NOTICE.md`).
