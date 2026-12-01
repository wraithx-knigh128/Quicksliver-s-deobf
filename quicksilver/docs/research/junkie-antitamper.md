# The Junkie loader's anti-tamper, reversed (Prompt XXXV)

Focus of this note: what Junkie's protected-loader stub actually does, established by **static reverse-engineering of the two authorised
samples** (`tests/corpus/user-local/junkie/SakuraUI_loader.lua`, `ArqelUI_loader.lua`; git-ignored). Machine-readable: the `junkie-loader`
fingerprint in [`../../data/research/antitamper-knowledge.json`](../../data/research/antitamper-knowledge.json). Engine: `src/antitamper/analyze.js`.
Tests: `tests/xxxv-antitamper.test.mjs`.

## The stub is plain-text Lua, not a VM

Earlier (Prompt XXXIV) the appended stub was treated as opaque, and its "one per-build 129-character string" was left uninvestigated to avoid
decoding. That caution is now resolved by reading, not decoding. The stub is a single minified line (~2,523 chars) that **pretty-prints with
QuickSilver's own parser/printer to ~129 lines of readable Lua**. It is not virtualised and carries no encoded payload. The "129-char per-build
string" is simply the **delivery URL**:

```
https://api.jnkie.com/api/v1/luascripts/delivery/<64-hex token>?v=2&errors=text
```

The two samples' stubs are byte-identical after pretty-printing **except that one URL's token** (the Sakura and Arqel scripts' own public
tokens). Nothing else varies. So the stub is one fixed program parameterised by the script's delivery token.

## What it does, stage by stage

1. **Deterrent marker.** `("JNKIE Loader - Unauthorized tampering or debugging ...") : sub(1,1)` — a no-op whose only purpose is to be read. It
   is a warning string, not a runtime check. (`ANTITAMPER_RE` in `src/loader/junkie.js` matches it.)
2. **Key read.** `local k = getgenv().SCRIPT_KEY or SCRIPT_KEY` — the user's key, from the executor global.
3. **Failure handler `v(h)`.** `warn(h)`, then on a separate task: `game:GetService("Players").LocalPlayer:Kick(h)`, then show the CoreGui
   `RobloxPromptGui.promptOverlay.ErrorPrompt` titled `"JNKIE"`. This is the execution-interruption path (a **Kick**).
4. **Environment fingerprint `r`.** The HTTP request function, chosen from the executor globals `syn.request`, `request`, `http_request`,
   `http.request`. This is the only genuine environment probe: the loader needs an executor to make the request, and what it uses depends on the host.
5. **Guards.** No key → `v(...)` and return. No request function → `warn` and return.
6. **`q(o)`.** Wraps `r` in `task.spawn` with a 15-second `os.clock` timeout, so a hung request cannot hang the script.
7. **Delivery request.** `POST` the key as the body to the delivery URL, `Content-Type: text/plain`.
8. **Denial handling.** A 400/401/403 with a body is parsed as `LDR-DENIED` or `LDR-DENIED:REASON` (plus an optional human message on a second
   line, capped at 512 bytes); shown via `v`, then return.
9. **Success / redirect.** A 200 whose body starts `https://` is treated as a redirect and fetched with `GET`; a 302/303 `Location` header
   (also `https://`) is followed once.
10. **Run.** A final 200 with a non-empty body: `local f = loadstring(b); if type(f) == "function" then f() end`. The body is the creator's
    **Original Code**, and it is run here.

## Where the protection actually is

The categories the brief asks QuickSilver to keep apart:

| | Finding |
|---|---|
| **Protection detected** | yes: `junkie-loader` fingerprint (key-gate + remote-delivery + environment probe + Kick) |
| **Protection understood** | yes: every statement of the stub is readable; the flow above is complete |
| **Affected code identified** | yes: the whole appended `do … end` block; the creator's UI Source above it is untouched |
| **Source structurally reconstructed** | the **loader** reconstructs in full (pretty-printed). The creator's **Original Code** does not: it is not in the file |
| **Behaviour verified** | no, and not attempted: it needs a valid key, an executor and the server's authorisation |

The decisive point: the Original Code is **withheld server-side**. The only client-side "anti-tamper" is the deterrent string and the
environment probe; the integrity of the creator's program is protected by never shipping it, not by an in-script check. So there is **nothing in
the file to remove or defeat to reveal the program** — unlike Prometheus/Hercules anti-tamper, which are self-contained checks QuickSilver does
statically remove. The honest reconstruction result is **payload-unavailable** (loader recovered, program not present), which is exactly what the
production pipeline reports for both samples.

## What was not done (and why)

No key was sent, no delivery request was made, and the loader was not run or acted as a client of. The `LDR-DENIED` protocol and the delivery
endpoint are documented here from the stub's own plain-text handling of them, not by calling them. The per-build token is the script's public
token (equal to the value the public download uses), not a secret, so it is not treated as one; it is not committed (the samples are git-ignored,
and the synthetic fixture uses an all-zero placeholder).

## How this generalises

The `junkie-loader` case gave the anti-tamper engine two mechanism kinds that are about *where the program is*, not *whether a check passes*:

- **`key-gate`** — a licence key read that branches to a network request or an interrupt; the check is the server's, not the script's.
- **`remote-delivery`** — the program is fetched at run time and `loadstring`'d; static analysis recovers the loader, never the fetched program.

Both carry the reconstruction rule "recover the loader, report the program unavailable", so any future loader of this shape (Luarmor-style
`SCRIPT_KEY` + a `luascripts/delivery`-shaped endpoint) is classified the same way, with no false claim that the program was reconstructed.
