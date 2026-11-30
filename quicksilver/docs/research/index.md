# Research index (`docs/research/`)

Machine- and human-readable research notes accumulated per milestone. Each entry records its source, what was verified, and whether it led to code.

| Note | Topic | Led to code | Verified against |
|---|---|---|---|
| [`junkie.md`](junkie.md) | Junkie (jnkie.com) key system: public API, SDK, endpoint behaviour, boundaries | `src/loader/junkie.js`, fetch hosts, `tests/xxxii-junkie.test.mjs` | the live `api.jnkie.com` endpoints + `docs.jnkie.com` (read in full) |
| [`external-techniques.md`](external-techniques.md) | Prometheus, Prometheus-Deobfuscator, unluac, Luau bit32, SiMBA | `src/passes/bit32id.js` | project source read directly; Lua sandbox; exact BigInt evaluation |

Earlier research lives in the top-level `docs/` (e.g. `API-CATALOGUE.md`, `RESEARCH.md`, `COMPAT-RESEARCH.md`, `VERSION-MATRIX.md`, `METHODS.md`) and in the machine-readable `data/research/`.

Standing rule for these notes: every claim names its source and its verification status; a documented-but-unverified API feature is marked unimplemented rather than assumed; retrieval of a payload is never reported as its deobfuscation.
