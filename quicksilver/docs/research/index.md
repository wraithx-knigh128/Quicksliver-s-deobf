# Research index (`docs/research/`)

Machine- and human-readable research notes accumulated per milestone. Each entry records its source, what was verified, and whether it led to code.

| Note | Topic | Led to code | Verified against |
|---|---|---|---|
| [`junkie.md`](junkie.md) | Junkie (jnkie.com) key system: public API, SDK, endpoint behaviour, boundaries | `src/loader/junkie.js`, fetch hosts, `tests/xxxii-junkie.test.mjs` | the live `api.jnkie.com` endpoints + `docs.jnkie.com` (all pages downloaded; SDK pages read in full, the rest by search) |
| [`external-techniques.md`](external-techniques.md) | Prometheus, Prometheus-Deobfuscator, unluac, Luau bit32, SiMBA | `src/passes/bit32id.js` | project source read directly; Lua sandbox; exact BigInt evaluation |
| [`junkie-mechanism.md`](junkie-mechanism.md) | Junkie end to end: composition of a published script, the stage-by-stage flow, where the creator's program becomes available | `src/recover/junkie.js`, `src/loader/junkie.js` retrieval policy | vendor docs (SDK pages in full), three real files (structure measured), the live public download |
| [`discord-deobfuscator-comparison.md`](discord-deobfuscator-comparison.md) | What the supplied Discord screenshot demonstrates about a "deobfuscator" | `src/compare/differential.js`, `tools/compare/bench.mjs` | an independent fetch of the screenshot's public download; size and opening-statement comparison |
| [`website-analysis.md`](website-analysis.md) | The public Junkie website: per-host policy, what was and was not retrievable, the five categories of exposure | the knowledge-base entry set | `robots.txt` of each host; headers; the vendor's OpenAPI documents |
| [`junkie-antitamper.md`](junkie-antitamper.md) | The Junkie loader stub reversed statically: key gate, environment probe, remote delivery, Kick; the program is withheld server-side | `src/antitamper/analyze.js` (junkie-loader fingerprint), `data/research/antitamper-knowledge.json` | the two authorised samples, pretty-printed; docs.jnkie.com |
| [`ironbrew1-kryptic.md`](ironbrew1-kryptic.md) | Test 11 (IronBrew 1 + Panda Kryptic): the two layers, the register VM (Ascii85 → serializer → 8-column permuted instructions → register handlers), and the engine changes it drove | `src/recover/statecff.js`, `src/recover/cfg-opt.js` (const-prop fix) | the authorised Test 11 sample (static); `ezmkmey/ironbrew1-deobfuscator` MIT (read) |
| [`../../data/research/antitamper-knowledge.json`](../../data/research/antitamper-knowledge.json) | Anti-tamper mechanisms and fingerprints (Prometheus, Hercules, AzureVM, Junkie): what each does, its evidence, its effect on reconstruction, whether it is separable | `src/antitamper/analyze.js` | the obfuscators' own source (open-source), read; the authorised Junkie samples |
| [`../../data/research/junkie-knowledge.json`](../../data/research/junkie-knowledge.json) | The machine-readable knowledge base: architecture, fingerprints, rules, failure patterns, open questions, each with a status and its evidence | enforced by `tests/xxxiv-knowledge.test.mjs` | every cited repository file exists; no third-party identifiers |

Earlier research lives in the top-level `docs/` (e.g. `API-CATALOGUE.md`, `RESEARCH.md`, `COMPAT-RESEARCH.md`, `VERSION-MATRIX.md`, `METHODS.md`) and in the machine-readable `data/research/`.

Standing rule for these notes: every claim names its source and its verification status; a documented-but-unverified API feature is marked unimplemented rather than assumed; retrieval of a payload is never reported as its deobfuscation.
