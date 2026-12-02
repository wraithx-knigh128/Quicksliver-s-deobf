# IronBrew 1 + Panda Kryptic (Test 11): layers, VM, and the engine changes it drove

Focus: the authorised Test 11 sample (SHA-256 `b83bf2d9…dc40b`; `tests/corpus/user-local/test11/original.lua`, git-ignored). All findings are
from **static analysis**; the only code run was the build's own string decoder and proto deserializer, inside QuickSilver's sandbox, never the
program's VM loop, and nothing on a key/network/HWID path.

## The two layers, and their order

The file is **two independent protected chunks concatenated**:

1. lines 1–13: a short "outdated script" notification, then **one IronBrew-1 VM** (~1.2 MB on one line), `-- this file was generated using ironbrew1`.
2. lines 14–158: a **plaintext Panda Kryptic key-watcher** (config table `_KW_*`, `api.pandauth.com`, `vss.pandauth.com`, `PandaAuth_HWID.txt`,
   `-- Kryptic Loader [ Copyright(C) Panda-Pelican Development LLC ]`), then a **second, larger IronBrew-1 VM** (~3.25 MB).

So the "two layers" are: **Panda Kryptic** = the key system and its readable config wrapper; **IronBrew 1** = the actual code protection (a
register virtual machine). They do not nest — Kryptic sits beside the VM chunks as the licensing layer, and each payload chunk is independently
IronBrew-1-virtualised.

## IronBrew 1, as recovered

Each VM chunk is `return (function(a,b,...) local bi = { <~2800 numbers> } ... end)(error, next, string.match, …)`: one wrapper function with
dozens of one/two-letter parameters bound to standard library functions, and a literal **constant table `bi`** that the control flow reads but
never writes.

**Control flow is flattened with a computed-state dispatcher.** Every function (the helpers and the interpreter) is a loop whose body is a decision
tree on a dispatch variable, and whose next state is arithmetic over `bi` and the current state (often a *tuple* `c, bf = (bi[k] - bf), (… ) % 4096`).
This is the same idea as MoonVeil's flattening but with (a) N state variables written as a tuple, (b) a constant table feeding the arithmetic,
(c) `repeat … until <state test>` as well as `while`, and (d) in-leaf branches that each write the next state. The existing MoonVeil unflattener
could not touch it; the new `src/recover/statecff.js` does (104 of 105 machines in chunk 1; the output parses).

**The VM itself** (recovered by running only the decoder + deserializer): the payload string is **Ascii85** (base-85, 5 chars → 4 bytes, with a
rolling byte transform), then a **custom serializer** yields a prototype tree. Each prototype's instruction stream is stored **column-major**: 8
parallel arrays, permuted per build (chunk 1: `xp = [7,4,2,5,1,3,8,6]`), holding `{opcode, A, B, C, …}`. The interpreter is a **register machine**
(`ys` = registers): 183 distinct handlers are used in chunk 1, extracted and readable, e.g.

| handler | meaning |
|---|---|
| `ys[a] = K[b]` | LOADK (load constant) |
| `ys[a] = ys[b] + ys[c]` / `* / %` | arithmetic |
| `ys[a] = ys[b][ys[c]]` ; `ys[a][ys[b]] = ys[c]` | GETTABLE / SETTABLE |
| `ys[a] = wz[K[b]]` | GETGLOBAL (through the environment table `wz`, tracking upvalue refs in `xx`) |
| `yx = yc[yx]` ; `if not ys[a] then yx = … end` | JMP / conditional jump (the pc is `yx`) |
| `ys[a] = ys[a](ys[a+1], ys[a+2], …)` | CALL |
| the `xi(…)` + upvalue-capture table handler | CLOSURE (IronBrew's nested-proto + upvalue binding) |

This matches the register-VM lineage (IronBrew/Lua-5.1-style opcodes), not a stack machine. Independent confirmation: `ezmkmey/ironbrew1-deobfuscator`
(below) devirtualises IB1 as a register VM.

## Engine changes this drove (reusable, verified)

1. **`src/recover/statecff.js` — a computed-state unflattener.** N state variables (only names written *solely* as part of a control tuple, never
   alone, count as state — a counter written on its own is data), literal constant tables, `repeat`/`while`, exit checks, in-leaf branches. The
   graph is walked symbolically from the start tuple and handed to `src/decompile/cfg.js`; anything not computable bails and leaves the function
   untouched. Leaf locals that collide with names used elsewhere are renamed. Tests: `tests/test11-statecff.test.mjs` (8, behaviour-equivalence on the sandbox).
2. **`src/recover/cfg-opt.js` — constant-propagation fix.** `applyStatement` only invalidated a known constant across a plain `Assign`, so a value
   was carried stale across `+=`, `local`, a `for` variable, and assignments inside nested blocks. It now clears every name a statement can write.
   This is a correctness fix for **every** CFG-based lifter (MoonVeil, Obscura, Zartha, Vmify, …), not only Test 11; the regression suite confirms
   no fixture changed its result.

## Research sources (read, licences recorded)

| Source | Licence | Approach | Adopted? |
|---|---|---|---|
| `ezmkmey/ironbrew1-deobfuscator` | MIT (Copyright (c) 2026 ezmkmey) | **dynamic**: runs the script in a custom Luau CLI with a recorder, then a semantic lifter | **No** — it executes the protected script (a dumper-class technique outside QuickSilver's static boundary). It confirmed IB1 is a register VM. |
| `Trollicus/ironbrew-2` | MIT (Copyright (c) 2019 DefCon42) | the obfuscator (C#), read for the serializer/VM layout | the format, not code |
| `Lethal-Luka/IronbrewDeobfuscator`, `pirateware/IronbrewDeobfuscator` | GPL-3.0 | IB2 C# deobfuscators | names/approach only, not read in depth (IB2, not IB1) |

## Honest status

Detected ✓, both layers understood ✓, outer wrapper removed and **control-flow flattening undone** ✓ (statecff), the **VM instruction model
recovered** ✓ (decoder, serializer, register handlers). **Full source not yet reconstructed**: the register-VM → Lua lifting (turning the recovered
instruction stream + handlers back into functions, loops and branches) is the remaining step, tracked for a follow-up. The production pipeline
reports `partial` for this sample; nothing claims a completed reconstruction.
