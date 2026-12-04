# OMEGA NEXUS platform: website, Discord bot, one engine

This answers the OMEGA NEXUS × QuickSilver question "website or Discord bot?" against the stated preference: **OMEGA NEXUS is the product,
the QuickSilver website is the primary reconstruction platform, a QuickSilver Discord bot is a companion on the same backend, and there is
never a second deobfuscation engine.** It builds on `docs/BOT-RECOMMENDATION.md` (Prompt XVII) and `docs/BOT-XXIX.md` (Prompt XXIX).
Nothing in this document has been implemented. The bot is a design here, not code.

## Recommendation

**I agree with the preferred direction, and the conditions below are what make it safe to adopt.**

1. **The website stays the primary platform.** The full result can only be shown well on a page: the reconstructed file, the stage list,
   the eight-way outcome classification, the behaviour comparison, the diff, and now the loader-vs-program labels (OMEGA NEXUS §I). Every
   new capability lands there first.
2. **A Discord bot is acceptable as a thin companion, with no engine of its own.** It is one more client of one server endpoint, and that
   endpoint imports the same `deobfuscate()` (`src/pipeline/unified.js`) the page runs. A bot reply is a summary plus a link or attachment.
   The bot never does a reconstruction of its own.
3. **The bot is built in this order:** private single-server beta, DM and ephemeral replies only, then wider only after the gates below
   hold for a month.

## Why one engine is cheap here (the architecture as it is today)

```
                         ┌───────────────────────── one engine: src/ (ES modules, no DOM) ─────────────────────────┐
 website  ── worker ───▶ │ api.js recoverSource · pipeline/unified.js deobfuscate · loader/* · recover/* · passes/* │
                         └──────────────────────────────────────────▲──────────────────────────────────────────────┘
                                                                    │ the same imports
 bot (Discord) ── HTTPS ──▶ /api/deobfuscate (new, thin) ───────────┘    + existing /api/engine (MoonSec, Prometheus adapters),
                                                                           /api/github, /api/retrieve, /api/license
```

- The engine is plain ES modules with no browser dependency. The unit tests already run `deobfuscate()` and `recoverSource()` in Node:
  `tests/param-names.test.mjs` calls `deobfuscate(input, deps, {})` with the same `deps` the page wires up (`analyze`, `decode`, `detect`,
  `recover`, `fetchLink`). A server endpoint is about 100 lines: input limits, the deps, a time limit, and the result as JSON. It contains no
  reconstruction logic.
- The website keeps running the engine in the browser worker (`src/engine.worker.js`). The person's script stays on their machine unless
  they confirm a server step. The bot cannot offer that guarantee, which is one reason the website stays primary.
- Version skew is impossible by construction: the page bundle and the endpoint are built from the same `src/` commit. The endpoint
  would return that commit (no such field exists today), and every bot reply would quote it so a result can be reproduced on the site.

## What each surface does

| | Website (primary) | Discord bot (companion) |
|---|---|---|
| Input | Paste, file, GitHub URL, retrieval providers | One attached file or a GitHub link via a slash command; size capped |
| Where the engine runs | Browser worker; server only for confirmed adapter or retrieval steps | Server (`/api/deobfuscate`), same code |
| Authorisation | Dialog before anything leaves the browser | Modal with the same statement *before* the file is attached; DM only |
| Result | Full report, stages, outcome, behaviour check, diff, labels, download | Outcome label + first line of the reason + the file as an ephemeral attachment + a link to open it on the site |
| Junkie / remote loaders | Region labels, delivery route described, `payload unavailable` | The same sentence verbatim; never "decoded" |
| Licences | Ed25519 entitlement checked server-side | The same check, keyed to the Discord user |
| Limits | Client-side work is free; `/api/engine` rate-limited | Per-user and per-guild rate limits, `QS_ENGINE_MODE=off` honoured, revocation |
| Storage | None | None: nothing kept after the reply |

## Gates before any bot code is written

- **One engine, tested as one.** CI runs the website path (browser e2e) and the endpoint path (Node) on the same regression fixtures. If the
  two disagree on any output byte, the build fails.
- **Outcome classification is preserved.** Every reply starts with the outcome label (`validated`, `syntax-valid-unverified`, `partial`, …).
  "Validated" is never shortened to "done". A Junkie result says "payload unavailable". A VM whose children are lazily decrypted (IronBrew 1)
  says so.
- **Discord platform limits are designed for.** The bot acknowledges within 3 s, defers, and answers by follow-up within the 15-minute
  interaction token. Engine runs are bounded to 60 s.
- **No public channels.** Commands that would post reconstructed code in a guild channel are not registered. Per `docs/BOT-XXIX.md`, 45% of
  publicly protected MoonSec programs call executor-only APIs. A bot that turns a pasted script into source in a shared channel would
  distribute that material, and Discord's Developer Policy makes the bot owner responsible.
- **Same security envelope as the site.** No delivery endpoint is ever called. That covers Junkie `api.jnkie.com/.../delivery` and Luarmor
  in the same way: no key, HWID or authentication path is invoked, and the engine's sandbox stays no-network.

## Decision needed

A yes or no on building the private beta. If yes, which server it runs in and who may use it. I will not start the bot without that answer.
The website work in this round (the param fix, the Junkie labels, the engine changes) helps both surfaces, because there is only one engine.
