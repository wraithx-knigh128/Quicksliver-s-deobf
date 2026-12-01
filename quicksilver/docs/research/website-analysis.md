# The public Junkie website: what is exposed, what could be read, and what was left alone (Prompt XXXIV)

## What was asked

Inspect the public website and its client-side implementation (HTML, JavaScript bundles, source maps, network patterns, the public SDK, endpoints, redirects, loader generation) and say how the site represents a script, how its public loader is generated, and how the client talks to the public API, keeping apart: public website code, public API responses, user-provided loader configuration, runtime-delivered resources, and protected server-side functionality, without circumventing key, HWID, payment, authentication or private endpoints.

## Per-host policy and what was done

Each host publishes a `robots.txt`; its content signals were read before relying on a host further. "Requests" lists everything fetched from the host, in full.

| Host | Policy read | What it permits for this use | Requests made |
|---|---|---|---|
| `docs.jnkie.com` | `Content-Signal: ai-train=yes, search=yes, ai-input=yes`, `Allow: /`; `llms.txt` states "Agents can also search and read this documentation" | Reading the documentation. | `llms.txt`, `sitemap.xml`, `robots.txt`, and the 35 pages `llms.txt` lists (Markdown versions). **All 35 were downloaded; not all were read in full.** Read in full: Public SDK, Configuration for SDK, External Loader, Premium-only setup, and the error tables of Error Handling. Read by search for script, loader, build, obfuscation, session, rate-limit and terms statements: Runtime variables, Inline UI (read to its last statement about the hand-off), Keyless setup, Custom Key Tiers, the integration pages, Discord and webhook pages. The REST API pages were handled by enumerating the operations of the OpenAPI documents they embed (34), not by reading the prose. |
| `jnkie.com` (the site) | `Content-Signal: search=yes, ai-train=no, use=reference`; `Disallow: /` for `ClaudeBot`, `anthropic-ai`, `Claude-Web` | Nothing for an Anthropic agent beyond what a person asks for. | **Before the policy was read:** `GET /` and `GET www.jnkie.com/` (both answered with a Cloudflare managed challenge: HTTP 403, `cf-mitigated: challenge`, a 148 KB interstitial titled "Checking your browser", no application code), `GET /robots.txt` (200), `GET /sitemap.xml` (403, challenge). **After reading it: no further request to this host.** |
| `api.jnkie.com` | the same restrictive signals as the main site (an identical 2,676-byte `robots.txt`) | Only what a person asks for, one address at a time. | The public download endpoint for **three addresses a person supplied** (the two samples and the one in the supplied screenshot), the content-addressed CDN objects those redirects name, one deliberately unknown token (to see the error shape), `robots.txt`. **No enumeration, no crawling, no other path.** |
| `cdn.jnkie.com` | the same | the same | Only the CDN objects named by the three redirects. The UI libraries (`/<UILib>.lua`) and the SDK (`jnkie.com/sdk/library.lua`) were **not** requested. |
| `github.com` / `raw.githubusercontent.com` | public repositories | reading public READMEs and licences | `README.md` and `LICENSE` of the two UI-library repositories named in the samples' header comments. |

The product's own link fetcher (`/api/fetch`) does the same kind of thing: one address a person pasted, fetched on request with a fixed host allow-list. It does not crawl.

## What could not be done, and why that was not worked around

**The site's JavaScript bundles, HTML structure, source maps and network patterns could not be inspected.** Every automated request to the main site is answered with a Cloudflare managed challenge, which is an access control, and the site's `robots.txt` disallows Anthropic's agents. Solving the challenge with a headless browser or by presenting a spoofed client would be circumventing that control, and the content signals say the operator does not want it, so it was not attempted. This is a limit of this milestone's evidence, stated as such (knowledge-base entry `q-dashboard-code`).

**What would resolve it, without touching any control:** from **the person's own browser**, the saved page (or a network log, HAR) of the public script-setup page they are entitled to view, **with cookies, tokens and any key removed before it is shared**. That is public code the person's browser already received.

## What the public surface does establish

The five categories the brief asks to keep apart, with what each rests on:

| Category | What is known | Source |
|---|---|---|
| **Public website code** | Not retrievable by automation (above). Its existence is not in doubt; its content is unknown here. | – |
| **Public API responses** | The download route: 302 → content-addressed CDN object → `text/plain` Lua; unknown token → 404 JSON `script_not_found`. The SDK's route constants. The owner API's 34 operations (OpenAPI published in the docs): none returns script content or a loader. | observed; vendor docs |
| **User-provided loader configuration** | `Service`, `Identifier`, `Provider` are documented as "not private API credentials"; the creator's UI configuration is their own source. | vendor docs; the UI library's README |
| **Runtime-delivered resources** | The protected loader delivers Original Code after authentication; `JD_*` locals are injected; a heartbeat runs about once a minute; the stub's referenced names fit this (not decoded). | vendor docs; structure of three real files |
| **Protected server-side functionality** | Original Code storage, key validation, HWID binding, tier checks, the delivery protocol. Not observable and not investigated. | – |

**How the site represents a script and generates its public loader** is answered only as far as the documentation goes: a script has a public token ("as used in its public download URL", `configuration-for-sdk.md`), a service and a provider, and separate `Original Code` and `UI Source` fields; builds are regenerated when settings change ("rebuild the script"). The generator itself is server-side.

## Terms and licences recorded

Vendor documentation is used under its published signals (`ai-input=yes`). Facts from two UI-library READMEs are used; no text is copied (one repository has no licence file, the other is MIT). No third-party script bytes, tokens or identifiers are committed (enforced by `tests/xxxiv-knowledge.test.mjs`).
