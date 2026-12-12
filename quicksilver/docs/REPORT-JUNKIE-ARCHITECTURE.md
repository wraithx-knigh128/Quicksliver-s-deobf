# QUICKSILVER — Junkie: complete architecture investigation

Continues from commit `6cda066`. This document answers the six architecture questions, states the protection boundaries, names the exact data reconstruction needs, and records the offline devirtualization work completed this round with its evidence. It keeps four classes strictly apart: **Confirmed** (observed, reproducible on real material), **Structural deduction** (follows from confirmed facts), **Hypothesis** (plausible, not established), **Unavailable** (the missing input, named exactly).

Nothing here decodes, runs, or fetches a protected payload. No bytecode, opcode table, VM structure, decompiled source, execution result or verification statistic is invented; every number comes from a command named beside it.

---

## The architecture, end to end

```
 creator's dashboard (server-side, private)
   Original Code + UI Source + settings ──build──▶ published script, addressed by a public token
                                                                │
 S1  GET api.jnkie.com/api/v1/luascripts/public/<token>/download → 302 → cdn.jnkie.com/<sha256>.lua → 200   [Confirmed]
 S2  the published file = [ creator UI Source ] + [ protected-loader stub ]                                  [Confirmed, 3 real files]
 S3  UI Source loads a UI library, S4 configures it, S5 LaunchJunkie validates a key (api.jnkie.com/whitelist)[Confirmed/documented]
 S6  the stub reads SCRIPT_KEY, POSTs it to .../luascripts/delivery/<id>, receives the program, loadstrings it [Confirmed structure]
 S7  Original Code runs, JD_* locals injected                                                                 [documented]
```

The protection boundary is **S6→S7**: the creator's program crosses from the service to the client only at run time, after authentication. Everything before S6 is in the file and readable; the program itself is not.

---

## The six questions

### 1. Where the actual protected program resides
**Confirmed.** Not in the published file. The file is the creator's UI Source plus the fixed protected-loader stub; the creator's Original Code is held server-side and delivered to the loader at run time (S6→S7), injected with `JD_*` locals. Evidence: three real files each show exactly that composition (configuration, then one stub, nothing else); the vendor documents the run-time injection; the published owner API has no operation that returns a script's content. `src/loader/junkie.js` `analyzeJunkie` reports `program.inFile = false` with that reason, and `tests/junkie-payload-path.test.mjs` leg 1 asserts it.

### 2. Which parts of the loader contain meaningful encoded data
**Confirmed + Structural deduction.** Across three unrelated builds the stub's tree is identical — 83 string literals, 17 numeric literals, 152 names — and differs in **exactly one string literal of 129 characters**; no number and no name differs (`src/compare/differential.js` `compareBuilds`; `data/research/junkie-knowledge.json`). Everything else in the stub is readable control and configuration: the tamper-warning template, the delivery URL (`api.jnkie.com/api/v1/luascripts/delivery/<id>`), the HTTP method and headers, the status/body sentinels (`LDR-DENIED`, the `https://` prefix test, the `Location` redirect), and the operator messages. So the **only** opaque encoded datum in the loader is that single per-build 129-character field. `src/loader/junkie.js` `protectedLoaderDataFields` now surfaces such a field by shape and size, never decoding it, so "the loader holds no encoded data" is never asserted.

### 3. Whether the opaque per-build field participates in decoding, configuration or program delivery
**Hypothesis / Unavailable — not established, and deliberately not decoded.** Decoding it would mean reverse-engineering the service's delivery protocol, which is the gated step and out of scope. What is defensible from structure alone: at 129 characters it is far too small to be the program; it varies per build and is the sole per-build datum; it sits in a stub whose only run-time action is the authenticated delivery request. That shape is consistent with a per-build credential, handshake or integrity value used in or alongside the delivery request — **not** with program bytecode. This is a purpose *class* inferred from structure, not a confirmed role. Its exact function cannot be settled without the delivery protocol (gated) or the owner's description. The honest line: **there is encoded data in the loader; its role is unconfirmed; it is not the program.**

### 4. What information is required to reconstruct the delivered program
**Unavailable, named exactly.** The one hard dependency is the **delivered Original Code itself** — the bytes handed to `loadstring` at S6→S7 — supplied as a file by the owner, or captured in an explicitly authorized environment. Nothing else is missing: QuickSilver already reconstructs the creator's UI Source and keeps the stub verbatim, and the devirtualization pipeline runs on the delivered bytes the moment they are present (`tests/junkie-payload-path.test.mjs` leg 2). If those bytes are themselves VM-protected, the obfuscator family is detected automatically from them; no separate key or field is required to *reconstruct* a program already in hand.

### 5. Whether the delivered program uses a VM, and its exact architecture
**Hypothesis / Unavailable — unknown, and not fabricated.** The delivered program has never been observed here, so whether it is plain Lua or VM-protected, and by which obfuscator, cannot be stated. One weak negative signal: Junkie builds reject `LPH_*` identifiers (Luraph's macro namespace), which argues against that one tool but proves nothing about the rest. Stating a VM architecture for a program not in hand would be invention; this report does not. The premise "reconstruct the VM and bytecode" presumes a VM that is not confirmed to exist for this sample.

### 6. Which existing QuickSilver components recover its bytecode, and which new components are necessary
**Confirmed for the supported families; the rest is conditional on an input not yet seen.** Once the delivered bytes enter `recoverSource` (the Deobfuscate workflow entry), the existing components do the work:

| Stage | Component |
|---|---|
| Family detection | `src/detect/*`, `src/custom/analyze.js` |
| Register-VM dispatch + layout | `src/recover/regvm-layout.js` — decision tree **and** handler table; column **and** record instruction streams; counter advanced before, after, **or inside each handler** (self-advancing, new this round); opcode decoded after the fetch (affine) |
| Instruction/opcode + constant/register recovery | `src/recover/ironbrew1-extract.js` (`captureBytecode`, role inference, operand→virtual-column), `ironbrew1-vm.js` |
| Prototype / closure / upvalue recovery | `ironbrew1-extract.js` prototype records + lazy-resolver markers; upvalue kinds (registers / inherit / unknown) |
| Control-flow + expression reconstruction, readable source | `ironbrew1-vm.js` (basic blocks, structuring, copy-propagation, DCE), `ironbrew1-readable.js` |
| Other families | `luraph-v15-vm.js`, `obscura-vm.js`, `prometheus-bvm.js`, `azurevm.js`, `vault-vm.js`, `moonveil-vm/`, `volt.js`, `zartha-vm.js`, `fusgato-vm.js`, `ironbrikked-vm.js`, `luaobf-vm.js`, `realobfuscator-vm.js`, `hercules-vm.js` |
| Behavioural validation | `src/sandbox/sandbox.js`, `src/validate/outcome.js`, the PUC Lua 5.1 oracle |

**New components are necessary only if** the delivered program uses a format not among the supported families — which cannot be determined without the bytes. The honest answer to "which new components" is therefore: *unknowable until an authorized payload is in hand; the register-VM path is now broad enough that many register VMs need no new reader.*

---

## The central question

**What is the complete path from the available Junkie loader data to genuine readable reconstruction, and what exact authorized input is still required?**

```
published file
   └─ analyzeJunkie: composition recognised, creator UI Source reconstructed, stub kept verbatim,
      opaque per-build field reported by shape, verdict "payload unavailable"            [automated — leg 1]
        │
        ▼  ONE authorized input: the delivered Original Code bytes (owner-supplied, or captured in an
        │  authorized environment). The service's authenticated delivery is out of scope and not performed.
        ▼
delivered Original Code
   └─ recoverSource: family detection → devirtualiser / decompiler → structured readable Lua
      → behavioural validation against the reference                                      [automated — leg 2]
```

Both legs are automated and tested here (`tests/junkie-payload-path.test.mjs`): leg 1 on the public file, leg 2 on authorized VM-protected program material. The **exact authorized input still required** is the delivered Original Code bytes. The pipeline is built around that dependency so the material reconstructs immediately once present — nothing else is outstanding on the Junkie path.

---

## Offline devirtualization work completed this round (with evidence)

Extending the engine toward "reconstruct any register VM the delivered program might use":

**Run-time handler tables, including self-advancing (2026-12-12).** A handler table the loader fills at run time — `local H = {}; … for _, d in ipairs(defs) do H[d[1]] = d[2] end`, or any computed fill — is materialised by running the loader's *own setup* to the dispatch loop (not the VM's instructions) and read from the live table (`runtimeHandlers`). This already lifted for loop-advance; it now also lifts when the loop body never advances the counter (self-advancing): the materialised handlers are checked for the per-handler `PC = PC + 1`, the self-advance is confirmed there instead of being refused, and the lift proceeds with bias 0. The only dispatcher now refused with no path forward is a loop that *genuinely* never advances the counter — no handler advance anywhere. Validated on SUM/TABLES/CLOSURES × column/record × loop-advance/self-advancing × 2 seeds (24 combinations) in the sandbox and on real PUC Lua 5.1. `src/recover/regvm-layout.js`, `src/recover/ironbrew1-extract.js`, `tests/regvm-layouts.test.mjs`.

**Array-constructor handler tables + real-Lua validation (2026-12-12).**
- **Array-style handler tables now read statically.** A handler table written as an array constructor — `local H = { fn0, fn1, … }` — carries no explicit keys; Lua assigns the positional items consecutive integer keys 1..N. The reader previously accepted only keyed constructors (`{[n] = fn}`) and `H[n] = fn` assignments, so it treated an array constructor as "built at run time" and deferred it. `staticHandlerTable` now reads the `item` fields with their implicit 1..N keys (mixed keyed/positional handled per Lua's own rules; a key written twice is refused rather than guessed). `src/recover/regvm-layout.js`. Validated on SUM/TABLES/CLOSURES × column/record × advance after/before/self-advancing × 2 seeds (36 combinations): read statically (never deferred as a run-time table), lifted with no unresolved instructions, behaviour matched in the sandbox **and on real PUC Lua 5.1** (`tests/regvm-layouts.test.mjs`).
- **Real-Lua oracle enabled for behavioural validation.** The behavioural-equivalence tests can now run each VM and its lift on genuine PUC Lua 5.1 (and 5.2/5.3/5.4/LuaJIT) through `lupa`, not only QuickSilver's own sandbox — `pip install lupa` and `QS_LUA_PYTHON=python3`. With it set, the register-VM suites run their reference legs instead of skipping them (`tests/helpers/lua-oracle.mjs`, `tests/corpus/tools/run_lua.py`): the lifted programs print exactly what their VMs print on a real interpreter, closing the gap between "matches our sandbox" and "matches real Lua." The oracle stays optional — tests skip, never silently pass, when it is not configured — so the suite is unchanged where `lupa` is absent.

**Self-advancing dispatch, both layouts (earlier this investigation).**
- **Self-advancing dispatch, both layouts.** The canonical `while true do local OP = C[PC] … end` interpreter (Lua's own `luaV_execute` is one), where the loop never advances the counter because each handler moves it itself, was refused outright. Now recognised for the **decision-tree and handler-table** layouts: detection defers the `before+after===0` decision until the handler leaves are read, confirms a handler carries the `PC = PC + 1` advance, and lifts with bias 0 (absolute jumps) after `normaliseLeaves` drops the per-handler advance — reducing it to the proven loop-advance model. A loop that genuinely never advances, and a run-time-built handler table that cannot be read statically, stay refused with the exact reason. `src/recover/regvm-layout.js`.
- **Validated** across 2 layouts × 2 instruction streams (column/record) × 2 fetch forms (plain/affine decoder boundary) × 3 programs × 2 seeds, plus handler build styles (assign/constructor) and operand passing (shared upvalues/arguments): every lift runs output-for-output with its VM in the sandbox, and a self-advancing lift is byte-identical to the same program built the loop-advance way. `tests/regvm-layouts.test.mjs`, `tests/ib1-devirt.test.mjs`.
- **Connected to the Deobfuscate workflow.** A handler-table self-advancing record-layout VM reconstructs through `recoverSource` to a `while`-loop in readable Lua, behaviour-matched, reported "RECOVERED (0.90)". `tests/junkie-payload-path.test.mjs`.
- **Safety.** The new detection path fires only on inputs that were previously refused, so it cannot regress an accepted VM; and `validate()` replays and compares every lift, so a wrong normalisation is refused, never emitted.

## Weaknesses, assumptions and alternatives examined

- **Overlooked decoding stage (addressed):** the stub's single opaque field was previously not surfaced, which could read as "no encoded data in the loader." It is now reported by shape (not decoded). Its role stays an open question (§3).
- **Incomplete assumption (corrected earlier):** "the loader contains no VM" is confirmed only for the loader's *control structure*; it says nothing about the *delivered* program (§5).
- **Self-advancing handler tables built at run time:** refused, not guessed — the handlers cannot be read statically, so self-advance cannot be confirmed (`tests/regvm-layouts.test.mjs`).
- **Lua VM / decompiler methods relevant here:** register-machine lifting with basic-block structuring, copy-propagation and dead-store elimination (implemented); operand-role inference by data-flow rather than by name (implemented); prototype/upvalue recovery from prototype records (implemented); lazily-decrypted child prototypes remain out of reach because their bodies are produced by running the program (`__ib1_resolve_child` markers, never invented).

## Ownership & authorization boundary

The reconstruction objective and a security-assessment-of-the-service objective rest on **different** authorizations, and only one of them is in evidence. Keeping them apart is what lets the reconstruction proceed without overreaching.

**Technical separation (establishable from the artifacts in this repo).**

Owner-controlled — the script *creator* (the customer who published a build):
- The **Original Code / UI Source** — the creator wrote it; it is their program (S2, confirmed composition).
- The build's **delivery configuration** — the script id in the delivery URL, key/whitelist settings, per-build options chosen in the creator dashboard (server-side, private; S0/S6).
- The creator's own **authenticated access** to retrieve their own program through normal, legitimate use of their account and key.

Third-party — JunkieKey / jnkie.com:
- The **delivery server and CDN** (`api.jnkie.com`, `cdn.jnkie.com`).
- The **authentication / key-validation system** (`.../whitelist`, the delivery endpoint's auth).
- The **obfuscation design** itself — the fixed protected-loader stub, the opaque per-build field, the run-time injection (`JD_*`).
- **Server-side storage** of the protected program.

**Authorization analysis (Q1–Q4).**
- *Reconstructing the creator's own program* is authorized by the **creator's consent** (owner of the content). This covers objectives 3–6 (VM RE, bytecode reconstruction, validation) on owner-supplied material.
- *Assessing JunkieKey's authentication/delivery security boundaries* (objective 2) would require authorization from the **owner of that infrastructure** (JunkieKey), or verifiable evidence that the creator is an **operator/administrator** of it with authority to consent to such assessment. **No such evidence is available here.** A creator's "yes, deobf my script" speaks to the *script*, not to administrative control over JunkieKey's infrastructure; using a delivery platform is not operating it. Absent that evidence, the security-boundary assessment stays **unauthorized** — a conclusion *from* the evidence, not a dismissal "because third-party infrastructure is involved." (Q1 creator as operator of JunkieKey: not evidenced. Q2/Q3 creator-controlled integration components: the content, delivery config and the creator's own key/session, per the separation above. Q4 infra-owner permission to assess security boundaries: not evidenced.)

**Why reconstruction does not depend on resolving infrastructure ownership.** In every ownership branch the legitimate input is the *same* owner-controlled export, and none of the three requires assessing Junkie's security boundaries:
1. the creator supplies the **Original Code / source** directly (they have it), **or**
2. the creator **exports the delivered bytes from their own legitimate authenticated session** (their own key, normal use — an owner-controlled export, not an attack on auth), **or**
3. the creator supplies an **authorized test fixture** — a representative program they own, built through their own Junkie configuration.

Any of the three is equivalent input for `recoverSource`. So the **reconstruction** investigation is *not* blocked on the ownership question — it is blocked only on the owner producing one of those three artifacts (§4). The **security-assessment** objective remains out of scope until infrastructure-level authorization is evidenced. That is the evidence-backed resolution: one objective is unblocked by an owner export; the other is correctly, not artificially, gated.

## Remaining work

1. The one authorized input (§4): the delivered Original Code in git-ignored `local/junkie/`, or an authorized-environment capture. Everything downstream is built and tested.
2. The handler-table dispatch matrix is now complete — static (tree, keyed/array constructor, `H[n]=fn` assignment) and run-time-built, each with the counter advanced by the loop or by the handlers themselves. The sole remaining refusal is a loop that *genuinely* never advances the counter (no advance anywhere), which is not a dispatcher this reader can lift; it is refused with that exact reason, input kept.
3. A real second/third Junkie stub to generalise the per-build field study beyond three builds (static, authorized; the method `compareBuilds` already exists).
