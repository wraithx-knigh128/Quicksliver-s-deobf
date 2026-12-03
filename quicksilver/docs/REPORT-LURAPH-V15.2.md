# REPORT — Luraph v15.2 full-source reconstruction research (phase 1: audit + decoder)

**Directive:** make QuickSilver reconstruct Luraph v15.2 to readable source; begin by auditing the current Luraph
implementation and identifying the exact missing capabilities before changing architecture. **Authorised method
(chosen by the owner): decoder-emulation only** — static analysis plus running the sample's own decoder/deserializer in
the no-network sandbox; never the VM loop, never emulated executor/HWID/anti-tamper environment.

## 1. Audit: what QuickSilver actually had

- **QuickSilver's own (JS) engine does not reconstruct Luraph.** Running the production Deobfuscate pipeline over every
  local v15.{0,1,2} sample ends identically — `vm:warn … functions:warn … validate:warn deliver:warn`, "Architecture
  identified (Luraph); source unresolved", output ≈ input. It detects and beautifies; there is no Luraph VM lifter.
- **The clean RuzHub output came from a different, unshipped engine.** `api/_engine/luraph/` is a *dynamic* Python
  engine that runs the protected script in a fake Roblox environment, instruments the VM closures to dump prototypes,
  then lifts them. It is unlicensed and not distributed (NOTICE.md; the endpoint returns `503 engine_not_installed`),
  and its method is exactly the executor-environment emulation this scope excludes.
- **Missing capability, precisely:** a *static/decoder-emulation* path from a protected v15.x blob to (a) the decoded
  inner payload and (b) a lifted source. Nothing existed for either; this phase builds (a).

## 2. What v15.2 is (evidence)

Full architecture in `docs/research/luraph-v15.2.md`. The headline: **v15.2 adds an arithmetic/range-coder compression
layer** (new vs v15.0/v15.1 of the same lineage). The outer script `gsub`-expands + `buffer.fromstring`s + range-decodes
its `LPH`-prefixed blob and `loadstring`s the result. The decoded inner chunk is the **decompressed Luraph v15 VM**
(curried opcode handlers + dispatch loop), which needs the Roblox/executor environment to run.

## 3. What was built

`src/recover/luraph-v152.js` — `peelLuraphV152(source, { runSource, value })`: runs the sample's own decode in the
no-network sandbox with `load`/`loadstring` **hooked to capture and halt**, supplies inert Roblox *datatype*
constructors (UDim/Vector3/… — value stubs, not protection surfaces), and **refuses** to satisfy an executor/HWID/
environment read, reporting it as a blocker instead. Output: the decoded inner chunk(s). Tests:
`tests/luraph-v152.test.mjs` (synthetic capture / datatype-stub / environment-blocker / no-op, plus a guarded check on
the real compressed sample).

## 4. Compatibility matrix (authorised samples)

| Sample (banner) | Outer shape | Decoder-emulation result |
|---|---|---|
| `message-7` (v15.2) | compressed-outer | ✅ peeled → inner VM, 242,187 B |
| `bde0c0e3…` (v15.2) | compressed-outer | ✅ peeled → inner VM, 107,785 B |
| `5569…`, `aba1…`, `af47…`, `ec57…` (v15.2) | env-gated | ❌ outer reads `game`/`getfenv()` at setup — out of scope |
| `776fcb7d…` (v15.2) | inline-handler | ❌ different shape (no outer blob); not handled by the compression peeler |
| `2153…`, `6a35…` (v15.1) | compressed-outer | ✅ peeled → inner VM (97,174 B / 249,705 B) |
| `390e…`, `5e5d…`, `99ba…`, `cf96…`, `e20f…` (v15.1) | env-gated | ❌ out of scope |
| `289c…` (v15.0) | compressed-outer | ✅ peeled → inner VM, 177,494 B |
| `2bc5…`, `38f3…` (v15.0) | env-gated | ❌ out of scope |

So decoder-emulation peels the **compressed-outer** shape (recovering the decompressed inner VM) and correctly declines
the env-gated and inline-handler shapes. This is a capability QuickSilver did not have; it is **not** source
reconstruction.

## 5. Honest status vs the ambition

- **Decoding ✅ / deobfuscation ❌ (so far).** The project asked not to confuse these. This phase delivers decoding +
  decompression of the v15.2 layer and a precise architecture; it does **not** produce readable source. The recovered
  inner artefact is the decompressed VM, i.e. the *same* shape the RuzHub lift started from.
- **Why not RuzHub-quality source here.** RuzHub (v15.0) was lifted by *running* the inner VM in an emulated executor
  environment (dynamic). Under decoder-emulation the inner VM is recovered but not run, and QuickSilver has no *static*
  Luraph v15 VM lifter. Building that static lifter is the next phase; it is a large, separate effort and is not claimed
  here.

## 6. Artefacts (per the "prove the results" requirement)

1. Original protected sample — git-ignored (`local/test8b/message-7.lua`, SHA-256 `ee185d9e…`).
2. Decoded intermediate — the decompressed inner Luraph-v15 VM (242 KB for `message-7`), produced by the peeler.
3. Recovered representation / final source — **not produced this phase** (needs the inner-VM lift); recorded as a known
   limitation rather than faked.

## 7. Next phase (scoped, not started)

Static Luraph v15 VM lifter: map the inner VM's curried opcode handlers and its decoded instruction/constant streams to
Lua, structure control flow, and name by evidence — the same backend that turns IronBrew-2/Obscura bytecode into source.
Only then can the compressed-outer v15.2 samples reach readable source without running the program.
