# Luraph v15.2: protection architecture (what is actually present)

Scope of this note: **decoder-emulation only** — static analysis plus running the sample's *own* decoder/deserializer in
QuickSilver's no-network sandbox, with `load`/`loadstring` hooked to capture the decoded chunk and halt before it runs.
The VM interpreter loop is never run; executor globals, HWID and anti-tamper environment checks are never emulated.
Evidence is the authorised samples under `local/terrorlua/Luraph/v15.{0,1,2}` and `local/test8b/message-7.lua`
(git-ignored); banners read `-- This file was protected using Luraph Obfuscator v15.2 [https://lura.ph/]`.

## Top-level shape

Every v15.x sample is one statement: `return setmetatable({ … }, {}):ENTRY(...)`. The table holds, with numbered and
short named keys:

- stdlib references stored as fields: `buffer.{create,fromstring,tostring,copy,readu8,readu32,writeu8,writeu32,len}`,
  `table.{create,pack,move}`, `string.{sub,gsub}`, `type`, `tostring`, `assert`, `pcall`, `loadstring`;
- the decode functions: a bit/entropy reader `O(H, buf, key)`, a `pack`/`move` helper `h`, and the driver `ENTRY`;
- a small char→5-char substitution **alphabet** (`.o`, 10 entries) and the gsub pattern `.m = "[ -)]"`;
- the payload as one or two large `LPH`-prefixed strings (`.b` ≈ 1.6 MB, `.C` ≈ 58 KB in `message-7`).

## The v15.2 delta: an arithmetic/range-coder compression layer

This is the mechanism earlier v15 builds did **not** have and the main finding. The driver `ENTRY`:

1. strips a 5-char prefix and `gsub`-expands the blob with the alphabet (`gsub(sub(blob,5), "[ -)]", o)`) — a light
   decompression that restores 10 frequent 5-char groups that had been replaced by single rare chars;
2. `buffer.fromstring`s the result;
3. range-decodes it with `O(H, buffer, key)` — an **adaptive arithmetic (range) decoder**: a 40-bit state read from the
   first bytes, a bit reader `z(n)`, and a per-symbol decode `t(model, i)` against an adaptive probability model with
   renormalisation at `X <= 0xFFFFFF`. Two streams are decoded with literal keys (the decoded lengths, e.g. 242187 and
   1304995 in `message-7`): one is the inner **code**, the other the inner **data** (constants/strings);
4. `buffer.tostring`s and `loadstring`s the decoded code as the **inner chunk**.

The decode reads only buffers, the sample's own blobs, and literal keys — **no environment**. So it can be run in the
sandbox and stopped at the `loadstring` boundary, yielding the decoded inner chunk without executing anything.

## What the inner chunk is

The recovered inner chunk is itself `return setmetatable({ … }, {}):ENTRY(...)` — the **decompressed Luraph v15 VM**
(curried opcode handlers `function(o,o,o) return function(o,u,u,u) … while true do … end … end` over a register/state
array). It references `game`, `getfenv`, `UDim`, `Vector3`, … at load, i.e. running it needs the Roblox/executor
environment. So decoder-emulation reaches the **decompressed VM**, not readable source; turning that VM into source is a
separate lifting stage (and the only previously-demonstrated full lift — the vendored dynamic engine, RuzHub — did it by
running the VM in an emulated environment, which is outside this scope).

## Build-to-build variation (do not assume one shape)

Across the sampled builds there are at least three outer shapes:

- **compressed-outer** — the pure range-coder decode above; decoder-emulation peels it to the inner VM;
- **env-gated** — the outer table constructor itself reads the environment (`getfenv()`, `game`) during setup, so the
  decode cannot proceed without emulating those; out of decoder-emulation scope by design;
- **inline-handler** — no outer compression blob; the VM handler functions are inline in the outer table (closer to the
  v15.0 shape); a different decode path, not handled by the compression peeler.

## Decode primitives (for a future native re-implementation)

`O` is a textbook range decoder; a native (JS) port would need: the 40-bit initial state (big-endian from the buffer),
`z(n)` = read `n` bits by halving the range and comparing `T<X`, and `t(h,i)` = symbol decode updating `h[i]` with the
`A/e`, `(e-A)/s` split and the `X<=0xFFFFFF` renormalisation (constants `e=2048`, `s=1024` seen in `message-7`). Porting
it would let QuickSilver decompress without running the sample's own decoder, but the sandbox-driven approach already
recovers the same bytes within the authorised scope.
