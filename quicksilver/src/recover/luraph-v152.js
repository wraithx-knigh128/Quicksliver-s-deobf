// Luraph v15.2 outer-layer decoder (decoder-emulation only).
//
// v15.2 wraps the protected program in a new compression/encoding layer that earlier Luraph v15 builds did not have:
// the top-level script is `return setmetatable({ … decode functions, an LPH-encoded blob, a small char→5-char
// substitution alphabet … }, {}):ENTRY(...)`. ENTRY (a) strips a 5-char prefix and `gsub`-expands the blob with the
// alphabet, (b) `buffer.fromstring`s it, (c) runs an adaptive **arithmetic / range decoder** over the buffer (the
// `O(H, buffer, key)` function: bit reader + per-symbol probability model with renormalisation), and (d)
// `buffer.tostring`s the result and `loadstring`s it as the inner chunk.
//
// This module recovers that inner chunk **without running the program**: it runs the sample's *own* decode driver in
// QuickSilver's no-network sandbox with `load`/`loadstring` hooked to capture the decoded chunk and halt before it is
// ever compiled or executed. The decode path uses only `buffer`/`string`/`table` arithmetic and the sample's own
// blobs — no network, no executor identity, no HWID, no anti-tamper responses. Some builds reference Roblox *datatype*
// globals (UDim, Vector2, …) while building the constant table; those are inert value constructors (not protection
// checks), so the module supplies harmless stubs for them. It deliberately does NOT supply getfenv/executor/HWID
// globals: if the decode demands one, that is recorded as a blocker and the sample is left for the dynamic path, never
// silently emulated.
//
// Output is the decoded inner script — the decompressed Luraph v15 VM. Turning that VM into readable source is a
// separate lifting stage; this module does not claim to produce final source.

// Roblox datatype globals that appear only as inert constant constructors in some v15.x outer wrappers. Supplying them
// lets the table constructor finish so the decoder can run; none of them is an executor/anti-tamper surface.
const DATATYPE_GLOBALS = ['UDim', 'UDim2', 'Vector2', 'Vector3', 'CFrame', 'Color3', 'Rect', 'NumberRange', 'NumberSequence',
  'NumberSequenceKeypoint', 'ColorSequence', 'ColorSequenceKeypoint', 'BrickColor', 'Region3', 'Ray', 'PhysicalProperties',
  'Vector3int16', 'Vector2int16', 'Faces', 'Axes', 'TweenInfo', 'Font', 'FloatCurveKey', 'RotationCurveKey', 'Path2DControlPoint'];

// Globals that, if the decode genuinely needs them, mean the environment is being probed — out of decoder-emulation scope.
const EXECUTOR_GLOBALS = ['getfenv', 'setfenv', 'getgenv', 'getrawmetatable', 'hookfunction', 'hookmetamethod', 'checkcaller',
  'identifyexecutor', 'syn', 'request', 'http_request', 'islclosure', 'gethui', 'setreadonly', 'make_writable', 'getreg',
  'debug', 'game', 'workspace', 'script', 'shared', 'getrenv', 'newcclosure'];

/**
 * Peel the v15.2 outer encoding/compression layer.
 *
 * @param {string} source the protected v15.2 script (text)
 * @param {object} deps
 * @param {Function} deps.runSource  the sandbox entry (src/sandbox/sandbox.js runSource)
 * @param {object}   deps.value      the sandbox value module ({ LuaTable, NativeFunction })
 * @param {object}   [opts]
 * @param {number}   [opts.fuel]
 * @param {number}   [opts.timeMs]
 * @param {boolean}  [opts.stubDatatypes=true]  supply inert Roblox datatype constructors
 * @returns {{ ok:boolean, chunks:{len:number,kind:string,chunkName:string|null,text:string}[], notes:string[], blockers:string[], stats:object }}
 */
export function peelLuraphV152(source, { runSource, value }, opts = {}) {
  const { LuaTable, NativeFunction } = value;
  const fuel = opts.fuel ?? 8e9;
  const timeMs = opts.timeMs ?? 300000;
  const stubDatatypes = opts.stubDatatypes !== false;
  const notes = [];
  const blockers = [];

  // A single self-similar inert value: indexing any key yields the same inert value, and it is callable (returns
  // itself). This lets `UDim.new(0,0).Scale`, `Enum.KeyInterpolationMode.Linear`, `Datatype.whatever(...).field` and
  // the like all resolve to a harmless placeholder while the obfuscator's constant table is built. No behaviour, no
  // protection semantics; purely so the decoder can run.
  let inert;
  function makeInert() {
    if (inert) return inert;
    inert = new LuaTable();
    const self = new NativeFunction('inert', () => [inert]);
    const mt = new LuaTable();
    mt.set('__index', new NativeFunction('inert.__index', () => [inert]));
    mt.set('__call', self);
    inert.meta = mt;
    return inert;
  }
  // A datatype global: any member access returns the inert value (so `.new(...)`, `.fromRGB(...)`, etc. all work).
  function inertDatatype(name) {
    const t = new LuaTable();
    const mt = new LuaTable();
    mt.set('__index', new NativeFunction(`${name}.__index`, () => [makeInert()]));
    t.meta = mt;
    return t;
  }

  // `haltOnLoad` (passed below) installs the load hook that captures the decoded chunk and stops; setup only supplies
  // the inert datatype constructors some outer wrappers reference while building their constant table.
  const setup = (m) => {
    if (stubDatatypes) for (const g of DATATYPE_GLOBALS) if (m.globals.get(g) === undefined) m.globals.set(g, inertDatatype(g));
  };

  let r;
  try {
    r = runSource(source, { dialect: 'luau', fuel, timeMs, haltOnLoad: true, chunkName: 'lph', setup });
  } catch (e) {
    return { ok: false, chunks: [], notes, blockers: [`sandbox threw: ${String(e && e.message || e).slice(0, 160)}`], stats: {} };
  }

  const chunks = (r.loads || []).map((l) => {
    const s = l.source || '';
    const b0 = s.charCodeAt(0);
    const kind = b0 === 27 ? 'lua51-bytecode' : b0 < 9 ? 'binary' : 'text';
    return { len: s.length, kind, chunkName: l.chunkName || null, text: s };
  });

  if (!chunks.length) {
    // classify why nothing decoded: an executor/HWID global demanded (out of scope), or a genuine failure
    const err = String(r.error || '');
    const named = EXECUTOR_GLOBALS.find((x) => err.includes(`'${x}'`));
    // the outer object constructor itself may read the environment (getfenv()/game/...) during setup
    const head = source.slice(0, 2000);
    const envRead = ['getfenv', 'setfenv', 'getgenv', 'game', 'getrenv', 'debug'].find((x) => new RegExp(`\\b${x}\\b`).test(head));
    if (named) blockers.push(`decode reads the executor/runtime global '${named}' (out of decoder-emulation scope; needs the dynamic path)`);
    else if (/index a nil value/.test(err) && envRead) blockers.push(`outer constructor reads the environment ('${envRead}') during setup — out of decoder-emulation scope (env-gated wrapper; needs the dynamic path)`);
    else if (err) blockers.push(`decode did not reach a load: ${err.slice(0, 160)}`);
    else blockers.push('no chunk was decoded and no error was reported');
  } else {
    notes.push(`recovered ${chunks.length} inner chunk(s); largest ${Math.max(...chunks.map((c) => c.len))} bytes`);
  }

  return {
    ok: chunks.length > 0,
    chunks,
    notes,
    blockers,
    stats: { ok: r.ok, halted: !!r.halted, kind: r.kind, fuelUsed: r.fuelUsed, error: r.error ? String(r.error).slice(0, 200) : null },
  };
}

/**
 * Is this the compressed outer wrapper the peeler is for, and nothing else? The step runs code from the file, so it must only ever run a
 * decoder, never a virtual machine (that would be running the protected program). The wrapper is recognised by three things together:
 *   - its whole top level is one `return setmetatable({ ... }, ...):ENTRY(...)` or `...:ENTRY()(...)` (a header comment aside);
 *   - its table holds the encoded blob as a long string literal;
 *   - the range decoder's renormalisation constants (2^24 - 1 and 2^32 - 1) and `buffer` are in the text.
 * A Luraph build without the compression layer (the VM itself under the same `setmetatable` shape) has no such decoder and is refused.
 * @param {string} source
 * @param {object} ast the parsed chunk
 * @returns {{ok:boolean, why:string}}
 */
export function looksLikeV15CompressedOuter(source, ast) {
  const call = setmetatableReturn(ast);
  if (!call) return { ok: false, why: 'the top level is not `return setmetatable({ ... }, ...):ENTRY(...)`' };
  const blob = call.args[0].fields.some((f) => f.value && f.value.type === 'String' && String(f.value.value).length >= 1024);
  if (!blob) return { ok: false, why: 'no encoded blob (a long string) in the wrapper table' };
  if (!source.includes('16777215') || !source.includes('4294967295') || !/\bbuffer\b/.test(source)) return { ok: false, why: 'no range decoder (renormalisation constants and buffer) in the wrapper' };
  return { ok: true, why: 'a compressed Luraph v15 outer wrapper: one setmetatable return holding an encoded blob and a range decoder' };
}

/**
 * The `setmetatable({ ... }, ...)` call when the whole top level is `return setmetatable({ ... }, ...):ENTRY(...)` or `...:ENTRY()(...)`
 * (the entry method may hand back the function that is then called), else null. Luraph v15 writes both its compressed outer wrapper and its
 * VM in this shape; the decoded chunk having it is the evidence that what the wrapper held is the VM.
 */
export function setmetatableReturn(ast) {
  const body = ast && ast.body;
  if (!Array.isArray(body) || body.length !== 1 || body[0].type !== 'Return' || body[0].values.length !== 1) return null;
  let e = body[0].values[0];
  if (e && e.type === 'Call' && e.fn && e.fn.type === 'MethodCall') e = e.fn;
  const call = e && e.type === 'MethodCall' ? e.obj : null;
  if (!call || call.type !== 'Call' || !call.fn || call.fn.type !== 'Name' || call.fn.name !== 'setmetatable' || !call.args[0] || call.args[0].type !== 'Table') return null;
  return call;
}
