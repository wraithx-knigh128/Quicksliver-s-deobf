# Junkie (jnkie.com) — API investigation and public-source adapter

Prompt XXXII. Implementation: `src/loader/junkie.js`; generic-analyzer family and fetch hosts in `src/loader/analyze.js` + `api/_lib/safe-fetch.js`; handoff guard in `api/fetch.js`. Tests: `tests/xxxii-junkie.test.mjs`.

Sources (saved to the git-ignored `local/junkie/docs/`, fetched 2026-11-30 from `docs.jnkie.com` through the documentation's own `llms.txt` index; all 35 pages downloaded). **Read in full:** Public SDK, Configuration for SDK, External Loader, Premium-only setup, and the error tables of Error Handling. **Read by search** (for script, loader, build, obfuscation, session, rate-limit and terms statements, then the passages found read in full): Runtime variables, Inline UI, Keyless setup, Custom Key Tiers, the integration, Discord and shop-webhook pages. **REST API pages:** the 34 operations enumerated from the OpenAPI documents they embed (Prompt XXXIV). Endpoint behaviour was then verified directly against `api.jnkie.com` (results below). _(Corrected in Prompt XXXIV: this paragraph previously said the whole set was read in full.)_

This supersedes the "no developer docs found" note for Junkie in `docs/REPORT-XIX.md` and `docs/API-CATALOGUE.md`: the developer documentation does exist, at `docs.jnkie.com`.

## What Junkie is

A Roblox key/licensing system. A creator uploads a script to the dashboard; Junkie hosts it behind a **public token** and delivers it through a public endpoint. The key check and any paid-tier (Premium/Elite/custom) check happen **at run time inside the delivered loader**, not at download time. Monetisation is through ad-link providers (Linkvertise, Work.ink, Lootlabs, …) and a Discord bot.

## Verified endpoint behaviour

| Request | Result (observed 2026-11-30) |
|---|---|
| `GET https://api.jnkie.com/api/v1/luascripts/public/<token>/download` | **HTTP 302** `Location: https://cdn.jnkie.com/<sha256>.lua` — Cloudflare-fronted. The CDN file is content-addressed (its name is the sha256 of its bytes). |
| follow to `https://cdn.jnkie.com/<sha256>.lua` | **HTTP 200**, `content-type: text/plain; charset=utf-8` — the script text (Lua/Luau). |
| `GET .../public/<unknown-token>/download` | **HTTP 404**, `content-type: application/json`, body `{"error":{"code":"script_not_found","message":"errors:script_not_found"}}`. |

No key, HWID, executor identity, or header is required for the download — this matches the SDK, whose `load_script()` "only requires `script_id`" and whose documentation states "the downloaded protected loader performs its own authentication." The download is therefore a **public resource**; the licensing gate is a separate runtime mechanism.

### The Public SDK (`https://jnkie.com/sdk/library.lua`)

Returns a table with three functions (called with a dot):

- `check_key(key) -> {valid, is_keyless, is_premium, JD_TIER, JD_TIER_NAME, message}` or `{valid=false, error}`. Hits `api.jnkie.com/api/v1/whitelist` (the `base_url` default). **Not read-only** — can bind HWID, record first use, start an expiry timer. Returns a validation code string on failure (`KEY_INVALID`, `KEY_EXPIRED`, `HWID_MISMATCH`, `PREMIUM_REQUIRED`, …) or `http N`.
- `get_key_link(provider?) -> (url?, err?)`. Returns an ad-link access-flow URL; `RATE_LIMITTED` (sic, double-T) on HTTP 429.
- `load_script()`. GETs the public download URL for `Junkie.script_id` and executes the result. No values returned.

Config fields: `service`, `identifier` (the owner's Junkie user id), `provider`, `script_id` (the public token in the download URL). "These values are not private API credentials."

### REST API v2 (`https://api.jnkie.com/api/v2`) — owner-only, out of scope

`Authorization: Bearer <API key from the dashboard>`. Manages keys, services, providers, integrations, HWID bans, live users, custom tiers. OpenAPI title "Junkie Key System REST API v2". None of it delivers a script, and it needs the owner's secret key — this project does not use it.

## Terms / acceptable use observed in the docs

- Permanent keyless setups are called "abuse of our service"; inactive accounts are auto-deleted after one month.
- Rate limiting is explicit (HTTP 429 on validation and key-link endpoints); the SDK exposes no retry deadline. Clients are told not to retry validation in a loop.
- The docs document no bulk/listing endpoint for public scripts and no automated-scraping interface. Access is per-token.

## Boundary analysis (why the adapter is in bounds)

- **Retrieving the public download is not bypassing authentication or payment.** The token is public by design (the SDK fetches the script unauthenticated); the key/payment check runs later, inside the delivered loader, which the adapter never runs or defeats.
- The adapter **never** sends a key, HWID, or executor identity, **never** calls `check_key`/`get_key_link`/the whitelist endpoint, and **never** uses the owner-only REST API.
- **Retrieval ≠ deobfuscation.** A retrieved script enters the normal pipeline like any pasted script. Where its real functionality is delivered only after a runtime key check (the server-side-payload pattern, as in Test 10), static analysis recovers the loader's visible structure and reports the rest as not in the file — it is not fabricated.
- Secrets in a pasted loader (`SCRIPT_KEY`, a key passed to `check_key`) are redacted.

## The adapter (`src/loader/junkie.js`)

Pure/static (no network, never runs the script). It:

1. **Recognises** the documented forms: `sdk-load_script` (`J.script_id = "…"; J.load_script()`), `download-url` (the `.../public/<token>/download` form, as in the screenshot), `sdk-library` (the SDK load — the service's client runtime, not a payload), and `key-call` (`check_key`/`get_key_link` — licensing, not retrieval).
2. **Extracts and validates** the public token (`[0-9A-Za-z._-]{8,128}`; a slash, space, control byte, or `..` is refused, so a bad value can never reach the network).
3. **Builds** the canonical download URL from a validated token.
4. **Validates retrieved content** (`validateContent`): rejects the documented JSON error body and HTML; accepts Lua text or a compiled chunk.
5. Reports a precise **retrieval verdict**: `possible` via the public link-fetcher when a token resolves; otherwise `manual`/`none` with the reason.

Retrieval itself reuses the existing public link fetcher (`/api/fetch` → `safe-fetch.js`), with `api.jnkie.com` and `cdn.jnkie.com` added to the allow-list so the one documented 302 hop is followed; `api/fetch.js` runs `validateContent` on a jnkie body before handing it on. The recovered source then goes through the unified pipeline unchanged — one workflow, no separate Junkie tool.

## Samples examined

Two public tokens supplied by the owner were fetched to the git-ignored `local/junkie/` (shape only, not reproduced here): each download 302-redirected to `cdn.jnkie.com/<sha256>.lua` and returned a small (~3.3–3.7 KB) lightly-structured SDK-usage loader — Junkie's own example/public loaders, confirming the endpoint returns raw Lua text and the content-addressed CDN model. The specific tokens and script bytes are third-party content and are kept out of the repository.
