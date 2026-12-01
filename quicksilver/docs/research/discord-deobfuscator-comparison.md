# The Discord deobfuscator: what the evidence demonstrates (Prompt XXXIV)

## The question

A Discord deobfuscator reportedly "cracked or reconstructed" the Junkie protection. What is it actually doing differently from QuickSilver?

## What evidence exists

Only the screenshot supplied with Prompt XXXII. Two searches (the bot's names, and "Roblox Lua deobfuscator Discord bot !get Junkie") found **no source, documentation, listing or output** for the tool. Nothing for the two supplied samples was provided. So the tool's behaviour can be read from one screenshot and nothing else, and this note says so wherever it matters.

The screenshot shows: a command `!get <public Junkie download URL>`; a reply from the bot after **1.0 s**; an attachment named `get_<10-digit number>.lua` of **26.40 KB**; and a preview of the file's first statements. The author's overlay says the bot is "a Deobf; it's currently in testing".

## The differential

The URL in the screenshot is a public download of the documented kind. It was fetched independently through the same endpoint QuickSilver uses (302 → CDN → 200), kept in git-ignored `local/`, and compared with what the screenshot shows.

| Property | Public download of the screenshot's URL, fetched today | The bot's attachment (screenshot) | QuickSilver on the same file |
|---|---|---|---|
| Size | 26,947 bytes, 793 lines | "26.40 KB" ≈ 27,028–27,038 bytes (KiB reading): +0.32% | 28,075 bytes (+4.2%), 938 lines (+18%): the stub's statements are laid out one per line |
| Opening statements | SDK load, three `Junkie.*` configuration lines, then the same service locals | the same, line for line (all ten visible lines) | unchanged: creator statements AST-identical to the input |
| The long single line (the stub) | present, 2,523 characters | not visible in the preview | stub AST-identical to the shipped stub |
| Content hash | the CDN object name equals the SHA-256 of the bytes (verified) | not available | – |
| What it demonstrates | a readable key UI plus the protected-loader stub | the same file | verdict **payload unavailable**: the creator's program is not in the file |

Arithmetic that matters: the attachment is about **86 bytes larger** than today's download (0.3%). Converting every LF to CRLF would add 792 bytes (to 27,739), so that is not the explanation. Candidates that fit are a later update of the script (the CDN object is content-addressed, so an update is a new object) and a small header the bot added; this evidence cannot tell them apart. What it does establish is how close the attachment is to an unmodified copy, measured against what a re-printing tool does to the same file: the attachment is **+0.32%** larger than today's download, and QuickSilver's own output for this very file is **28,075 bytes (+4.2%) and 938 lines (+18%)**, because it re-prints the stub one statement per line. The visible lines of the attachment are the original's. That is consistent with an unmodified copy (or a copy with a small header) and not with a re-print by a printer like QuickSilver's; it does **not** exclude a tool that touches the file lightly.

## Hypotheses

| # | Hypothesis | Evidence for | Evidence against | Status |
|---|---|---|---|---|
| H1 | **The bot retrieved the public download.** | The command is named `get`; the reply took 1.0 s; the size is within 0.3% of an independent fetch; the opening statements and the stub's length match; the file name is `get_<number>`. | An 86-byte difference is unexplained (an update or a header would explain it). | **Strongly supported for what the screenshot shows.** |
| H2 | It recognised the loader structure or analysed the UI library. | None. | The attachment shows no analysis. | No evidence. |
| H3 | It deobfuscated the file statically (folding, renaming). | None. | A re-print would reformat the file (QuickSilver's own output of this file is +4.2% in bytes and +18% in lines); the attachment is +0.32% and its visible lines are the original's. | Not supported by this evidence; a light-touch tool is not excluded. |
| H4 | For hubs built in the external-loader shape, it read the script address that sits in plain text in the file. | Documented: the key UI's `OnSuccess` callback holds the address, and the vendor says such a loader is client code that can be changed by whoever runs it. | The screenshot's hub carries the stub, so this is not what it shows. | A real mechanism that would make a tool *appear* to crack such hubs; **not demonstrated here**. |
| H5 | It ran the loader in an emulated environment and captured what the protected loader fetched (a "dumper"). | None. | The attachment is the file itself, not a captured program. Such a capture yields Original Code only with a valid key or a service that permits keyless access, and it means acting as the protected loader's client. | **No evidence; and not a route QuickSilver takes.** |
| H6 | It defeated the service's authentication. | None. | – | No evidence; out of scope. |

## What can and cannot be concluded

- **Can:** in the one case visible, the tool returned the public download. That is retrieval, which QuickSilver already does, and it is not evidence of reconstructing or obtaining a key-gated program.
- **Cannot:** anything about what the tool does for other commands or other scripts, or whether any command produces more than the downloaded file. "Reportedly cracked" is, on this evidence, **unverified**.
- **Cannot be done by a static tool, by anyone:** produce a creator's Original Code from the downloaded file. It is not in it (`docs/research/junkie-mechanism.md`). A tool that appears to has either read an address the creator put in plain text (H4) or been given the program by the service after authentication (H5, which needs an entitlement).

## The smallest artefact that would resolve it

Any one of these, in order of usefulness:

1. **The exact command the bot's author uses for deobfuscation** (not `!get`), and **the file it returned for one of the two supplied samples** (or for any script you own). With that, the same differential (`src/compare/differential.js`, `tools/compare/bench.mjs`) gives named differences, not impressions.
2. Whether that run **used or needed a key**, or was against a service that allows keyless access.
3. If the tool is open source: the repository address, so its method can be read rather than inferred.

## What was done with this milestone's findings

The comparison is reusable: `compareToReference(reference, candidate)` names missing functions, calls, strings and constants, call order, control flow, wrappers and residual obfuscation, and separates cosmetic differences from content differences, carrying a behaviour result unchanged when one exists. It was calibrated against the committed per-fixture records (`tests/xxxiv-differential.test.mjs`) before being used on Junkie files.
