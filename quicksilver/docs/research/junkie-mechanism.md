# Junkie: the mechanism, stage by stage (Prompt XXXIV)

Machine-readable form: [`data/research/junkie-knowledge.json`](../../data/research/junkie-knowledge.json) (enforced by `tests/xxxiv-knowledge.test.mjs`). Earlier notes: [`junkie.md`](junkie.md) (the public API, verified endpoint behaviour). Statuses used below: **verified** (observed, reproducible), **documented** (stated in public documentation), **inferred**, **unknown**.

## The one-paragraph answer

A script published through Junkie is delivered as two things concatenated: the creator's **UI Source** (a key-entry UI, plain Lua the creator wrote) and Junkie's own **protected loader** (a fixed program appended by the service). The creator's actual program, **Original Code**, is not in the file at all: Junkie holds it server-side and hands it to the protected loader after the loader authenticates, injecting `JD_*` locals into it. So the downloaded file can be read, analysed and, where it needs it, reconstructed, but the program the creator wrote is not in it, and no static analysis of the file can produce it. Everything in this paragraph is documented by the vendor and, for the file's composition, verified on three real files.

## The flow

```
 creator's dashboard (server-side, private)
   Original Code + UI Source + settings ──build──▶ published script, addressed by a public token
                                                                │
 ┌───────────────────────────────────────────────────────────────┘
 ▼
 S1  GET api.jnkie.com/api/v1/luascripts/public/<token>/download
       302 ─▶ https://cdn.jnkie.com/<sha256>.lua ─▶ 200 text/plain        (public; no key)      [verified]
 ▼
 S2  the file  =  [ UI Source ]  +  [ protected loader (stub) ]                                  [documented + verified]
 ▼
 S3  UI Source runs:  loadstring(HttpGet("cdn.jnkie.com/<UILib>.lua"))()   (third-party UI library)
 S4                   configuration (appearance, shop, links, storage)     (the creator's own source)
 S5                   X:LaunchJunkie{ Service, Identifier, Provider }
                          └ loads jnkie.com/sdk/library.lua, requests a Get Key link, validates a key
                            with Junkie.check_key (api.jnkie.com/api/v1/whitelist), sets getgenv().SCRIPT_KEY
 ▼
 S6  UI Source finishes; the protected loader runs                                              [documented; structure verified]
       reads SCRIPT_KEY, authenticates itself against the service with the executor's HTTP,
       can kick the player, and loadstrings what it is given
 ▼
 S7  Original Code runs, with JD_* locals injected; a heartbeat about once a minute               [documented]
```

## Stage by stage

| Stage | Input | Output | Code that implements it | Public network activity | Known | Unknown | Reproducible with authorised material? |
|---|---|---|---|---|---|---|---|
| **S0 build** | the creator's Original Code, UI Source, settings | a published script with a public token | none public | none public | build-time macros exist (`JD_NOTIFY`); the build rejects `LPH_*` identifiers inside one; older downloads need a rebuild for new runtime locals (docs) | which obfuscator, if any, the build runs. `LPH_*` is Luraph's macro namespace but other obfuscators accept it too | only by the owner |
| **S1 download** | a public token | the published file | the endpoint (server) | `GET …/public/<token>/download` → 302 → `cdn.jnkie.com/<sha256>.lua` → 200 text/plain; unknown token → 404 JSON | all of it; the object name is the SHA-256 of its content | rate limits (none documented for this route) | **yes**, by anyone with the token: this is what `src/loader/junkie.js` and `/api/fetch` do |
| **S2 composition** | the file | UI Source + stub | `src/recover/junkie.js` finds the stub | none | the stub is the last top-level `do … end` block and carries a tamper-warning template; its structure is identical in three unrelated hubs | what the one per-build string (129 characters) is | **yes** (static) |
| **S3 UI library** | a URL in the file | a third-party UI library | `cdn.jnkie.com/<UILib>.lua`; open-source repositories (one MIT, one with no licence file) | `GET cdn.jnkie.com/<UILib>.lua` | the library documents `LaunchJunkie`; it does not call `load_script` itself | the CDN copy was **not** fetched (service client runtime; see the rule below) | the library's own repository is public |
| **S4 configuration** | nothing | appearance, shop, links, storage | the creator's own statements | none | plain Lua; recovered unchanged (AST-identical) | – | **yes**: this is the part the user owns |
| **S5 LaunchJunkie** | `Service`, `Identifier`, `Provider` | a validated key in `SCRIPT_KEY` | the UI library, the public SDK | `api.jnkie.com/api/v1/whitelist` (`get_key_link`, `check_key`); `check_key` can bind a device and start an expiry timer | the documented behaviour of both (vendor docs and the library's README agree) | the library's source was not read (not needed: its README states the behaviour) | needs a key; never done here |
| **S6 hand-off** | `SCRIPT_KEY` | Original Code, delivered | the protected loader (the stub) | executor HTTP to the service (names referenced in the stub; **not decoded**) | the vendor says it performs its own authentication; its referenced names (`getgenv`, `SCRIPT_KEY`, executor HTTP, `loadstring`, kick) fit | the protocol, the endpoint, what the per-build string is: **deliberately not investigated**, because that would mean decoding the protected loader | **no**: needs an entitlement, and acting as the loader's client is not an authorised route |
| **S7 Original Code** | delivered by S6 | the creator's program running, with `JD_*` | held server-side | heartbeat roughly once a minute | documented | everything about the program itself | **only the owner**, who holds it |

## Where the creator's program becomes available, and why that conclusion holds

**At S6→S7, at run time, on the client, after authentication, and not before.** Evidence: the vendor states that Junkie "injects these locals into Original Code after authentication" and that UI Source "should ship with the protected script. Put the script itself in Original Code" (`runtime-variables.md:5`, `inline-ui.md:5`); that "the downloaded protected loader performs its own authentication" (`public-sdk.md:183`); the published owner API has 34 operations and none returns a script's content; and three real files each show exactly the composition described (configuration, then one stub, nothing else).

**The exception that explains much of what is said about "cracking" these scripts.** In the *external-loader* pattern the hub's own script address sits in plain text in the file, inside the key UI's `OnSuccess` callback, and the key UI is only a client-side gate. The vendor's own documentation says as much: "An external loader is client code. Its checks and UI state can be changed by the person running it. Keep protected features in Original Code" (`external-loader.md:90`). For a hub built that way, reading the downloaded file shows where its script is; nothing was defeated. QuickSilver reports such an address and does not follow it automatically (rule `rule-gated-address`).

## What QuickSilver can legitimately analyse here

- **S1, S2, S4**: retrieve the public file, recognise its composition, reconstruct the creator's statements (unchanged where nothing was obfuscated), and keep the stub exactly as shipped.
- **S3, S5**: recognise and describe the UI library and the `LaunchJunkie` call; **not** fetch or reconstruct the service's client runtime (the SDK library, the UI library, the whitelist endpoints).
- **S6**: identify the stub by structure and report that it is Junkie's protected loader; **not** decode it, run it, emulate the executor environment it expects, or send anything to the service.
- **S7**: only a program the owner supplies, through the normal pipeline.

## What this changed in the engine (verified before and after: `docs/REPORT-XXXIV.md`)

1. The stub is held out of the generic passes and restored unchanged (`src/recover/junkie.js`). Before, the passes rewrote it so thoroughly that it could not be recognised in the output.
2. The service's client runtime is not fetched; addresses behind the key gate are not followed (`retrievalPolicy`).
3. The verdict is "payload unavailable" with a reason that says what the file is made of, instead of "partially reconstructed" driven by the stub's local names.
4. The sentence in `docs/REPORT-XXXIII.md` saying the guard is "never decoded" described the Junkie-specific analysis, not the generic pipeline's output, which did fold the stub's string fragments into readable literals. That is corrected by item 1.

## Open questions (each with the smallest artefact that resolves it)

See `docs/research/discord-deobfuscator-comparison.md` and `docs/research/website-analysis.md`; in short: the Discord tool's output for one supplied sample plus its command; the public script-setup page's saved page or network log from the person's own browser, with cookies and tokens removed; and, for behaviour, the owner's own run of their own script.
