# Vendored engine: provenance, licence, audit, changes

This directory holds the reconstruction engine that the QuickSilver *Reconstruct* tab runs. It was supplied by the project owner as an archive
(`luraph-v15-v14.x-deobfuscator-main`, files dated 2026-10-02) and integrated at their request.

## Licence: no grant found — not distributed since Prompt XXXV

**Status (Prompt XXXV, investigated 2026-12-01): permission to redistribute or operate this engine as part of QuickSilver is not established, so
QuickSilver no longer distributes it.** The engine's files (`deobf/`, `notes/`, `fixtures/`) were removed from the repository's tree and are git-ignored
and excluded from deployments (`.vercelignore`). This file, `service.py` (QuickSilver's own adapter) and `api/reconstruct.py` remain; without the
engine the endpoint answers `503 engine_not_installed` with the reason, and `GET ?check=1` reports `installed: false`.

What was checked (details in `docs/REPORT-XXXV.md` section 1):

| Source | Finding |
|---|---|
| The supplied archive | no licence file; the readme grants nothing |
| The upstream repository (`github.com/KryptIT/luraph-v15-v14.x-deobfuscator`, cloned read-only; 9 commits, 2026-09-26 to 2026-10-22) | no licence, copying or notice file at its head **or in any commit**; the readme credits "KryptIT / larpcorrupt", invites contributions and states a research disclaimer, none of which is a licence |
| Source-file headers | no copyright or licence header in any Python file |
| The two Luau binaries | built here from `luau-lang/luau` 0.739 (MIT); they were distributed only inside this directory |
| Related MIT-licensed code (caomod2077's Luraph v14/v15 deobfuscators, 67–94% line similarity per file, REPORT-XXIX) | a licence for *that* code; it does not cover this engine's own changes, and that lineage reaches its results by emulating executor environments to get past Luraph's environment checks, which QuickSilver does not reproduce. Not a replacement. |

A public repository is not permission. Without a licence, the author reserves all rights; GitHub's terms let other users view and fork through GitHub,
not redistribute or run the code as part of a service.

**What remains the owner's decision:** the engine's files are still in this repository's **history** (commits up to `338f5f6`), which is public.
Removing them from history means rewriting published history, which only the owner can decide. Asking the author for a licence would settle everything.

**Restoring it for the owner's own use** (where they have the right to): `sh tools/engines/restore-luraph.sh --i-have-permission` restores the three
directories from local git history, git-ignored. Deploying it again needs a deliberate edit of `.vercelignore` and the release gate
(`tools/release/gates.mjs`) fails while it is in the deploy set.

The rest of this file is the audit made when it was integrated (Prompt VI), kept for the record.

## What was audited (and what was not)

Read in full: the readme, the three notes files (`notes/`), `harness.py`, `deob.py`, `cli.py`, `build_luau.py`, every plugin's `__init__.py`, the v14
and v15 drivers, `names.py`, `luauast.py`, `tidy.py`, `traceout.py`; searched all Python for network, process, eval/exec, pickle and file-deletion calls.
Findings:

| Finding | Action |
|---|---|
| `harness.find_luau()` downloaded a Luau release from GitHub when no binary was present | removed; the engine now exits if the binary is missing |
| `harness.StudioBridge` starts an HTTP server on 127.0.0.1 (`--studio`) | disabled (constructor raises) |
| `build_luau.py` clones and builds Luau; `gen_roblox.py` downloads an API dump | not vendored |
| `deob.py` re-executes under PyPy for large inputs | the service passes `--no-pypy` |
| Output carried advertising/joke text: a header ("dsc.gg/…"), debug comments, stub bodies with profanity, and `tidy.py` replaced a trace's whole body with a joke line whenever folding found a helper or loop | headers and comments neutralised; the body replacement deleted |
| `obfuscators/luraph_v14_{7,8,9}` are copies of the v15 plugin (4–85 changed lines each); no v14 source/original pairs exist in the archive | recorded; the compatibility registry treats them as separate engines with their own evidence |
| The archive also holds a separate, older prototype at its top level (`deobfuscate.py`, `lifter.py`, `interp.py`, `hook.lua`, … for "LuaObfuscator.com"), `deobf.rar`, Windows `.exe` files, `.pyc` caches, and ~2.5 MB of protected scripts without sources (`input.lua`, `SON.LUA`, …) | **not vendored.** Other people's protected scripts are not redistributed |
| `bin/luau-ast` (7.6 MB ELF) and the stock `bin/luau` (3 MB ELF) | static check only (no socket/exec/system imports; Luau CLI strings); both replaced by builds from the upstream tag (see Binaries) |

The engine is a **dynamic** analyser: it runs the protected script in a Luau VM against a fake Roblox environment. That is why the service runs it in a
separate process with a wall-clock, CPU and address-space limit and no network namespace where the host allows it, and why the endpoint requires an attestation.
The Luau CLI itself has no `io`, `os.execute` or `os.getenv`. This is a risk-reduction, not a guarantee: a bug in the Luau VM or the harness is a bug in the sandbox.

## Binaries

| File | SHA-256 | Origin |
|---|---|---|
| `deobf/bin/luau` | `137f500514f09dea3494562f5363a6f50535f3fad812b0a8e1c3f334d0a35c8c` | **built here** from `luau-lang/luau` tag **0.739** with the archive's `build_luau.py` (one patch: `lveclib.cpp` leaves the vector type's metatable writable, which Roblox's Vector3 members need); `--portable` (no `-march=native`), static, `-O3 -flto`. The stock binary in the archive froze that metatable and is not used. |
| `deobf/bin/luau-ast` | `5a17b2d8532a6501835623dabba680077cb5c8e7c4032b4f44b8d7f83e03c745` | **built here** from the same `luau-lang/luau` tag 0.739 (commit a62362a, target `Luau.Ast.CLI`), static, `-O2`, stripped. It replaces the 7.6 MB dynamically linked binary supplied in the archive (`87e5c6eb…`), whose provenance could not be checked and which exited with status 1 on Vercel's Python runtime (the engine then fell back to tracing). On a sample file both print identical JSON. |

## Changes to the engine

1. No downloads, no Studio server, binaries located through `DEOBF_BIN_DIR` (the service copies them somewhere executable).
2. Neutral output headers; debug/joke strings replaced; `tidy.py` no longer discards a folded trace body.
3. **Accuracy fix (v15):** `devirt.lift_program` now checks that the chosen payload root lifts to something with no free upvalues. A script's main chunk has none, so a root
   that does is Luraph's loader or environment probe. The runtime picks the root from the statements the script emitted; a script that emits none (pure computation) left
   the last probe as the pick, and the supplied v15 regression sample produced Luraph's probes instead of the program. With the check it reproduces the documented output.
4. Moved the notes files to `notes/` (the archive's `CLAUDE.md` was being read as project instructions).

Fixtures in `fixtures/` are the archive's own regression sample (a 559-byte stack-machine program and its v15 and IronBrew 1 protections).
