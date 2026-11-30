# External implementation research (Prompt XXXII)

Each entry below was formed by reading the project's **actual source** (file paths given), not its README alone, on 2026-11-30. Licences are named from the repository's own LICENSE file. "Applicability" says whether the *approach* (never copied code) could inform QuickSilver, and what was actually done about it in this milestone.

## Prometheus — `github.com/prometheus-lua/Prometheus`

- **Licence:** "PROMETHEUS LICENSE", Copyright (c) 2025 Elias Oelschner — an MIT-style grant with an added attribution requirement for derivatives (read: `LICENSE`).
- **`src/prometheus/steps/NumbersToExpressions.lua` (read in full).** A number literal is replaced by one of four generators — **Addition** (`val2 + diff`), **Subtraction** (`diff - val2`), **Modulo** (`lhs % rhs`, with `lhs = n + multiplier*rhs`) — plus optional representation mutation to **hex / binary / scientific**. Each generator revalidates (`tonumber(tostring(...)) ... == val`) to avoid float drift, and recurses (`CreateNumberExpression`, depth-bounded). **It emits no bitwise operators** — no `bit32`, `bxor`, `band`, shifts.
  - **Verified consequence for QuickSilver:** this is pure arithmetic over constants, which the existing `fold` pass already evaluates. Probe: `(1000*2+50)-25` → `2025`; a hex/scientific literal folds likewise. **No gap — no change made.** This corrected an initial hypothesis that Prometheus numbers hide behind bitwise identities; they do not.
- **Steps present** (`src/prometheus/steps/`): `AddVararg, AntiTamper, Cff` (control-flow flattening), `ConstantArray, EncryptStrings, NumbersToExpressions, ProxifyLocals, SplitStrings, Vmify, Watermark, WatermarkCheck, WrapInFunction`. QuickSilver already has dedicated recovery for the Vmify/Cff/ConstantArray/EncryptStrings/ProxifyLocals/SplitStrings/WrapInFunction/AntiTamper surface (`src/recover/prometheus.js`, `vmify.js`; measured in `tests/`), so the step list corroborates the existing coverage rather than exposing a new target.

## Prometheus-Deobfuscator — `github.com/0x251/Prometheus-Deobfuscator`

- **Licence:** MIT. **Language:** Python (`pol.py`, `modules/`). **Input:** `python pol.py obfuscated.lua`.
- **Approach (from README + entry file):** "VM structure analysis and devirtualization", "control-flow graph reconstruction", "hybrid literal decryption (Base64/Hex/Decimal)". Documents a "may require manual intervention" fallback for custom encryption.
- **Applicability:** the feature list is a useful cross-check of the transforms a Prometheus devirtualizer must undo; it matched QuickSilver's own Vmify recovery stages. No code adopted (MIT would permit it with attribution, but QuickSilver's Vmify lifter is independent and already measured).

## unluac — `sourceforge.net/projects/unluac`

- **Licence:** MIT. **Language:** Java, CLI (`java -jar unluac.jar file.luac`). **Scope:** a decompiler for **Lua 5.0–5.4 bytecode**; it requires debug information (line/local tables) to be present.
- **Applicability:** the canonical reference design for *bytecode→AST* decompilation (operand decode → basic blocks → control-flow structuring → expression reconstruction). QuickSilver's own decompiler (`src/decompile/`: lift → CFG → structuring → AST) follows the same shape; unluac's reliance on debug info is exactly the constraint QuickSilver works around for stripped VM output. No code adopted.

## Luau — `github.com/luau-lang/luau` (Roblox), MIT

- **`VM/src/lbitlib.cpp` (read).** `bit32.band/bor/bxor/bnot` use `typedef unsigned b_uint`; operands are read with `luaL_checkunsigned` (coercion to uint32) and results pushed with `lua_pushunsigned(L, trim(r))` (masked to 32 bits). **bit32 functions therefore take uint32-coerced operands and return an unsigned 32-bit value in [0, 2^32-1].**
  - **Verified consequence for QuickSilver:** this is the soundness basis for the new `bit32id` pass (below): (a) a bare constant result must be written **unsigned** (so `bit32.bor(a, 0xFFFFFFFF)` becomes `4294967295`, never `-1`); (b) a simplification may not lift a **bare variable** out of its enclosing bit32 call, because the call coerces it to uint32 and a bare variable would not. Both rules are implemented and tested.

## SiMBA (already cited in `src/passes/mba.js`)

Reichenwallner & Meerwald-Stadler, "Efficient Deobfuscation of Linear Mixed Boolean-Arithmetic Expressions" (CheckMATE @ CCS 2022). Basis of the existing linear-MBA simplifier. The new `bit32id` pass is a *complement*: SiMBA recovers the operation hidden in a linear MBA; `bit32id` removes the neutral-element / involution wrappers (xor-with-0, mask-with-0xFFFFFFFF, double `bnot`, repeated operands) that survive that step and that also appear in lifted VM bitwise arithmetic.

## What was turned into code this milestone

| Finding | Action |
|---|---|
| Luau bit32 returns unsigned, coerces operands | `src/passes/bit32id.js` — sound bit32 identity simplification, verified by exact evaluation + the Lua sandbox (`tests/xxxii-bit32id.test.mjs`). |
| Prometheus numbers are arithmetic, already folded | No change; recorded as a verified non-gap. |
| Junkie public API is documented and the download is public | `src/loader/junkie.js` adapter + fetch handoff (`docs/research/junkie.md`). |
| unluac / 0x251 approaches match existing design | No change; corroboration only. |
