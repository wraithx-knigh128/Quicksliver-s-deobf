// Junkie (jnkie.com) loader analysis and public-source adapter.
//
// Junkie is a Roblox key system (docs.jnkie.com). A script protected by it is published behind a *public token* and delivered by a
// documented, credential-free endpoint; the key/payment check happens at run time inside the delivered loader, not at download time. That
// makes the download a public resource (loader-analysis case 2), unlike Luarmor (case 6). This module recognises the documented loader
// references, extracts and validates the public token, builds the canonical download URL, and validates a retrieved body — all statically,
// without running the script or sending anything.
//
// Documented reference forms (docs.jnkie.com/roblox-sdk, verified 2026-11-30; notes in docs/research/junkie.md):
//
//   sdk-load_script   local J = loadstring(game:HttpGet("https://jnkie.com/sdk/library.lua"))()
//                     J.script_id = "<public_token>"; getgenv().SCRIPT_KEY = "<key>"; J.load_script()
//                       -> load_script() GETs api.jnkie.com/api/v1/luascripts/public/<token>/download and executes the result.
//   download-url      loadstring(game:HttpGet("https://api.jnkie.com/api/v1/luascripts/public/<token>/download"))()  (the screenshot form)
//   sdk-library       the SDK library itself (jnkie.com/sdk/library.lua): the service's own client runtime, not a user payload.
//   key-call          check_key(key) / get_key_link(provider): licensing calls to api.jnkie.com/api/v1/whitelist -- not retrieval.
//
// What this adapter does and does not do:
//   * It retrieves only the public script-download endpoint, which needs no key (a published script by its public token). It never sends a
//     key, HWID or executor identity, never calls the whitelist/validation endpoints, and never uses the owner-only REST API (api/v2).
//   * Retrieving the public payload is not deobfuscating it: the recovered source goes through the normal pipeline like any pasted script.
//   * A SCRIPT_KEY or a key passed to check_key is a user's secret; it is redacted in everything this returns.

import { parse } from '../core/parser.js';
import { walk } from '../core/walk.js';

const unparen = (e) => { while (e && e.type === 'Paren') e = e.expr; return e; };

export const DOWNLOAD_HOST = 'api.jnkie.com';
export const CDN_HOST = 'cdn.jnkie.com';
export const SDK_URL = 'https://jnkie.com/sdk/library.lua';
export const WHITELIST_PATH = '/api/v1/whitelist';

// The public token as it appears in the download URL path. The samples use a 64-hex content id; the docs call script_id a "public token"
// without fixing a charset, so a conservative, URL-safe shape is accepted and anything with a slash, space or control byte is refused.
const TOKEN_RE = /^[0-9A-Za-z._-]{8,128}$/;
const DOWNLOAD_PATH_RE = /\/api\/v1\/luascripts\/public\/([0-9A-Za-z._-]{8,128})\/download\b/;
const DOWNLOAD_URL_RE = /https?:\/\/api\.jnkie\.com\/api\/v1\/luascripts\/public\/([0-9A-Za-z._-]{8,128})\/download\b/i;

/** Is this token well-formed enough to put in a URL path? */
export function validateToken(token) {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

/** The canonical public download URL for a validated token. Throws on an invalid token so a bad value can never reach the network. */
export function buildDownloadUrl(token) {
  if (!validateToken(token)) throw new Error('Not a valid Junkie public script token.');
  return `https://${DOWNLOAD_HOST}/api/v1/luascripts/public/${token}/download`;
}

/** Pull a token out of any accepted form: a bare token, a download URL, or a `.../public/<token>/download` path. null when none. */
export function extractToken(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  const m = s.match(DOWNLOAD_PATH_RE);
  if (m) return m[1];
  if (validateToken(s)) return s;
  return null;
}

const STR = (e) => { const x = unparen(e); return x && x.type === 'String' ? x.value : null; };
// the dotted member name of an Index/Name used as an assignment target or call target, e.g. `J.script_id` -> "script_id"
const memberKey = (node) => {
  const x = unparen(node);
  if (x && x.type === 'Index' && x.key && x.key.type === 'String') return x.key.value;
  return null;
};

// A cdn.jnkie.com UI-library URL (the service's own client runtime loaded by a UI loader), e.g. cdn.jnkie.com/SakuraUI.lua. Not the
// content-addressed public-download CDN object (<sha256>.lua, reached only via the 302 from the download endpoint).
const UI_LIBRARY_RE = /https?:\/\/cdn\.jnkie\.com\/([A-Za-z0-9._-]+\.lua)\b/i;
const isSha256Lua = (name) => /^[0-9a-f]{64}\.lua$/i.test(name);
export const ANTITAMPER_RE = /JNKIE Loader|tampering or debugging of protected scripts|global blacklist from JNKIE/i;
// The protected loader's structure without its warning text (the cleanup step removes that no-op marker as branding): a `do ... end` that reads
// SCRIPT_KEY and sends a request to a `luascripts/delivery` route. Either form identifies the stub.
export const DELIVERY_SHAPE_RE = /\/api\/v1\/luascripts\/delivery\//;
/** Is this top-level statement Junkie's protected loader (by its warning template, or by its key read plus delivery route)? */
export function isProtectedLoaderStmt(s) {
  if (!s || s.type !== 'Do') return false;
  const j = JSON.stringify(s);
  return ANTITAMPER_RE.test(j) || (DELIVERY_SHAPE_RE.test(j) && /SCRIPT_KEY/.test(j));
}
/** The same test on source text. */
export function hasProtectedLoaderText(source) {
  return typeof source === 'string' && (ANTITAMPER_RE.test(source) || (DELIVERY_SHAPE_RE.test(source) && /SCRIPT_KEY/.test(source)));
}

// The protected loader's delivery request: `{ Url = "https://api.jnkie.com/api/v1/luascripts/delivery/<id>?…", Method = "POST", Body = <key> }`.
const DELIVERY_URL_RE = /^https?:\/\/api\.jnkie\.com(\/api\/v1\/luascripts\/delivery\/)([0-9A-Za-z._-]{8,128})/i;

/**
 * What Junkie's appended protected loader (the `do ... end` block with the tamper warning) does, read from its own literals — without running
 * or changing it. Used to label the service loader apart from the creator's code (OMEGA-NEXUS): the delivery route it calls, the HTTP method,
 * and where the key it sends comes from. The script id is part of the file already; it is reported shortened, and the key value never appears.
 * @param {object} node the Do statement
 * @returns {{deliveryHost:string|null, deliveryPath:string|null, scriptId:string|null, method:string|null, keyFrom:string|null, kicks:boolean}}
 */
export function describeProtectedLoader(node) {
  const out = { deliveryHost: null, deliveryPath: null, scriptId: null, method: null, keyFrom: null, kicks: false, followsLink: false, followsRedirect: false, runs: null };
  if (!node) return out;
  const field = (t, name) => (t.fields || []).find((f) => f.kind === 'named' && f.key === name);
  walk(node, (n) => {
    // the request table that names the delivery URL: its own Method is the method of that request (later requests have theirs)
    if (n.type === 'Table' && Array.isArray(n.fields)) {
      const url = field(n, 'Url');
      const u = url ? STR(url.value) : null;
      const m = u ? DELIVERY_URL_RE.exec(u) : null;
      if (m && !out.deliveryPath) {
        out.deliveryHost = DOWNLOAD_HOST; out.deliveryPath = m[1] + '<script id>'; out.scriptId = m[2].length > 16 ? `${m[2].slice(0, 12)}\u2026` : m[2];
        const meth = field(n, 'Method'); if (meth && STR(meth.value)) out.method = STR(meth.value).toUpperCase();
      }
      // a second request whose Url is read from the previous response: `{ Url = x.Body, Method = "GET" }`
      if (url && unparen(url.value).type === 'Index' && unparen(url.value).key && unparen(url.value).key.value === 'Body') out.followsLink = true;
    }
    if (n.type === 'Index' && n.key && n.key.type === 'String' && (n.key.value === 'Location' || n.key.value === 'location')) out.followsRedirect = true;
    if (n.type === 'Index' && n.key && n.key.type === 'String' && n.key.value === 'SCRIPT_KEY') out.keyFrom = 'getgenv().SCRIPT_KEY';
    if (n.type === 'MethodCall' && n.name === 'Kick') out.kicks = true;
    if (n.type === 'Call' && n.fn && n.fn.type === 'Name' && (n.fn.name === 'loadstring' || n.fn.name === 'load')) out.runs = n.fn.name;
    return undefined;
  });
  return out;
}

// The protected loader is otherwise a fixed program — across three unrelated builds its tree is identical (83 string literals, 17 numeric
// literals, 152 names: docs/research/junkie-mechanism.md S2) — but it carries opaque string data: a literal that is not a URL, a path or a
// human-readable message. The differential study found exactly one such literal (129 characters) varying between builds (compareBuilds in
// src/compare/differential.js; knowledge-base open question q-per-build-field). From a single file we cannot know which literal is the per-build
// one, only that a literal has that opaque shape; so these are reported by size and never decoded — their content is the service's delivery
// protocol, which is deliberately out of scope to investigate. Reporting their presence is what keeps "the loader holds no encoded data" from
// being asserted when it has not been established.
const OPAQUE_MIN_CHARS = 40;
/** Classify a stub string literal: 'message' (has whitespace), 'url' (a URL or path), 'short', 'repetitive' (few distinct bytes), or 'opaque'. */
function classifyStubLiteral(v) {
  if (typeof v !== 'string' || v.length < OPAQUE_MIN_CHARS) return 'short';
  if (/\s/.test(v)) return 'message';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v) || v.includes('/') || /\.[a-z]{2,5}$/i.test(v)) return 'url';
  if (new Set(v).size < 8) return 'repetitive';
  return 'opaque';
}
/**
 * The stub's opaque data fields: long string literals (>= 40 chars) that are not URLs, paths or human-readable messages — the shape of the
 * loader's per-build data field. Reported by size only and never decoded. @param {object} node the Do statement @returns {{chars:number}[]}
 */
export function protectedLoaderDataFields(node) {
  const out = [];
  if (!node) return out;
  walk(node, (n) => { if (n.type === 'String' && classifyStubLiteral(n.value) === 'opaque') out.push({ chars: n.value.length }); return undefined; });
  return out;
}

/** One sentence of what the protected loader does, from describeProtectedLoader (shared by the analysis and the output labels). */
export function protectedLoaderSentence(d) {
  const route = d.deliveryPath ? `${d.deliveryHost}${d.deliveryPath}${d.scriptId ? ` (script ${d.scriptId})` : ''}` : 'the service';
  const parts = [];
  const obj = d.keyFrom ? 'it' : 'the key';   // "it" needs the key read named first
  parts.push(`${d.keyFrom ? `reads ${d.keyFrom} and ` : ''}${d.method === 'POST' ? `POSTs ${obj}` : d.method ? `sends ${obj} (${d.method})` : `sends ${obj}`} to ${route}`);
  if (d.kicks) parts.push('a refused key kicks the player with the service\u2019s message');
  if (d.followsLink) parts.push(`an accepted key answers with an https link it then GETs${d.followsRedirect ? ' (following a redirect)' : ''}`);
  if (d.runs) parts.push(`the body it finally receives is run with ${d.runs}`);
  return parts.join('; ');
}

/**
 * Split a Junkie script's top-level statements into the creator's own code and the service's protected loader, by line. The creator's part is
 * what they wrote (UI library bootstrap, key-UI configuration, any logic of their own); the protected loader is Junkie's delivery client, which
 * fetches the creator's *program* from the service at run time — so the program itself is in neither region.
 */
function splitRegions(ast, source) {
  if (!ast || !Array.isArray(ast.body)) return null;
  const lastLine = source.split('\n').length;
  let loaderAt = -1;
  for (let i = ast.body.length - 1; i >= 0; i--) { if (isProtectedLoaderStmt(ast.body[i])) { loaderAt = i; break; } }
  const regions = [];
  const creator = loaderAt < 0 ? ast.body : ast.body.slice(0, loaderAt);
  if (creator.length) {
    regions.push({ role: 'creator', from: creator[0].line || 1, to: loaderAt >= 0 ? Math.max(1, (ast.body[loaderAt].line || lastLine) - 1) : lastLine, statements: creator.length, what: 'The script creator’s own code (library bootstrap, key-UI configuration and any logic of theirs): readable source, reconstructed like any script.' });
  }
  if (loaderAt >= 0) {
    const node = ast.body[loaderAt];
    const d = describeProtectedLoader(node);
    const dataFields = protectedLoaderDataFields(node);
    const dataClause = dataFields.length
      ? ` It also carries ${dataFields.length === 1 ? 'one opaque data field' : `${dataFields.length} opaque data fields`} (${dataFields.map((f) => f.chars).join(', ')} characters) — not a URL, path or message and not decoded here; a literal of this shape is the per-build data the service’s delivery protocol uses.`
      : '';
    regions.push({ role: 'service-loader', from: node.line || null, to: lastLine, statements: 1, delivery: d, dataFields, what: `Junkie’s protected loader: service code appended after the creator’s code, not the creator’s program. It ${protectedLoaderSentence(d)}.${dataClause} The program it fetches is held by the service behind the key and is not in this file.` });
  }
  return regions;
}

// Read the named string/number fields of a `{ Service = "x", Identifier = "y", ... }` table (the readable loader config). Values are the
// loader's own configuration; per docs.jnkie.com these are not private credentials ("these values are not private API credentials").
function tableConfig(node) {
  const t = unparen(node);
  if (!t || t.type !== 'Table' || !Array.isArray(t.fields)) return null;
  const out = {};
  for (const f of t.fields) {
    let key = null;
    if (f.kind === 'named') key = f.key;
    else if (f.kind === 'keyed' && unparen(f.key).type === 'String') key = unparen(f.key).value;
    if (!key) continue;
    const v = unparen(f.value);
    if (v.type === 'String') out[key] = v.value;
    else if (v.type === 'Number') out[key] = v.value;
  }
  return Object.keys(out).length ? out : null;
}

// The addresses a success callback loads: `loadstring(game:HttpGet("<url>"))()` inside the function the key UI calls once a key validated.
function collectGated(func, out) {
  walk(func.body, (n) => {
    if (n.type === 'MethodCall' && /^HttpGet(Async)?$/.test(n.name || '')) {
      const url = STR(n.args && n.args[0]);
      if (url) out.push({ url, line: n.line || null, via: 'OnSuccess' });
    }
    return undefined;
  });
}

// UI-library documentation the file's header names (`-- https://github.com/<owner>/<repo>...`): the library's own README documents LaunchJunkie.
function headerDocs(source) {
  const out = [];
  for (const line of source.split('\n').slice(0, 12)) {
    const m = line.match(/^\s*--+\s*(https:\/\/github\.com\/[\w.-]+\/[\w.-]+[^\s]*)/);
    if (m) out.push(m[1]);
    else if (line.trim() && !/^\s*--/.test(line)) break;
  }
  return out;
}

const RUNTIME_REASON = 'Junkie client runtime (the SDK library or a UI library): the service\u2019s own code that runs its key flow. It is documented at docs.jnkie.com and, for UI libraries, in the library\u2019s own repository. It is not retrieved or reconstructed here, the same boundary as for other services\u2019 client runtimes.';
const GATED_REASON = 'This address is loaded from the key UI\u2019s success callback, so it sits behind a Junkie key gate. Only the key holder or the script\u2019s owner may obtain it through the service; if you are authorised, paste its content. (The vendor\u2019s own documentation notes that such a client-side gate can be changed by whoever runs it; that is not a reason to fetch around it.)';

/**
 * What may be retrieved automatically for one request of a Junkie loader. Returns null when the generic rules apply (the documented public
 * download, a content-addressed CDN object, or an address that has nothing to do with Junkie), otherwise a retrieval verdict.
 * @param {{url?: string, template?: string, host?: string, line?: number|null}} req
 * @param {object|null} analysis result of analyzeJunkie for the same source
 */
export function retrievalPolicy(req, analysis) {
  if (!analysis) return null;
  const host = String(req.host || '').toLowerCase();
  const raw = req.url || req.template || '';
  if (/(^|\.)jnkie\.com$/.test(host)) {
    let path = '';
    try { path = new URL(raw).pathname; } catch { /* a template with holes: treated as runtime code below */ }
    if (host === 'api.jnkie.com' && DOWNLOAD_PATH_RE.test(path)) return null;           // the documented public download
    if (host === 'cdn.jnkie.com' && isSha256Lua(path.replace(/^\//, ''))) return null;  // a content-addressed object of that download
    return { possible: false, route: 'none', reason: RUNTIME_REASON };
  }
  if (analysis.gated && analysis.gated.some((g) => g.line && g.line === req.line)) return { possible: false, route: 'owner', reason: GATED_REASON };
  return null;
}

/**
 * Analyse a script for Junkie references.
 * @param {string} source binary string
 * @returns {null|object} null when nothing Junkie-related is present
 */
export function analyzeJunkie(source) {
  if (typeof source !== 'string' || !source) return null;
  const hasMarker = /jnkie\.com/i.test(source) || DOWNLOAD_PATH_RE.test(source) || (/\bJunkie\b/.test(source) && /\b(load_script|get_key_link|check_key|script_id)\b/.test(source));
  if (!hasMarker) return null;

  let ast = null;
  try { ast = parse(source); } catch { ast = null; }

  const references = [];
  const add = (r) => { if (!references.some((x) => x.kind === r.kind && x.token === r.token && x.line === r.line && x.call === r.call)) references.push(r); };
  const secrets = [];
  let sdkLoaded = false;
  let scriptIdToken = null;
  let scriptIdLine = null;
  let uiLoader = false;
  let launchConfig = null;
  const gated = [];

  if (ast) {
    // collect simple `local x = "..."` bindings for one level of indirection (local id = "..."; J.script_id = id)
    const stringVars = new Map();
    walk(ast, (n) => {
      if (n.type === 'Local' && Array.isArray(n.ids) && Array.isArray(n.values)) {
        n.ids.forEach((nm, i) => { const v = STR(n.values[i]); if (v != null && nm && nm.name) stringVars.set(nm.name, v); });
      }
      return undefined;
    });

    walk(ast, (n) => {
      // SDK library load / inline download URL: game:HttpGet("...")
      if (n.type === 'MethodCall' && /^HttpGet(Async)?$/.test(n.name || '')) {
        const url = STR(n.args && n.args[0]);
        if (url && /jnkie\.com\/sdk\/library\.lua/i.test(url)) { sdkLoaded = true; add({ kind: 'sdk-library', token: null, line: n.line || null, url: SDK_URL }); }
        if (url) { const m = url.match(DOWNLOAD_URL_RE); if (m) add({ kind: 'download-url', token: m[1], line: n.line || null, url: buildDownloadUrl(m[1]) }); }
        // a cdn.jnkie.com UI library (the client runtime a UI loader loads), but not the content-addressed <sha256>.lua download object
        if (url) { const u = url.match(UI_LIBRARY_RE); if (u && !isSha256Lua(u[1])) { sdkLoaded = true; add({ kind: 'ui-library', token: null, line: n.line || null, url: u[0], lib: u[1] }); } }
      }
      // the UI-loader launch call: X:LaunchJunkie({ Service = ..., Identifier = ..., Provider = ... })
      if (n.type === 'MethodCall' && n.name === 'LaunchJunkie') {
        uiLoader = true;
        const cfg = tableConfig(n.args && n.args[0]);
        if (cfg && !launchConfig) launchConfig = cfg;
        add({ kind: 'launch', token: null, line: n.line || null, config: cfg });
      }
      // the appended anti-tamper guard block: a `do ... end` that carries the JNKIE tamper-warning template
      if (isProtectedLoaderStmt(n)) add({ kind: 'anti-tamper', token: null, line: n.line || null });
      // the UI library's success callback (`X.Callbacks.OnSuccess = function() ... end`, or an OnSuccess field of a table): in the documented
      // external-loader pattern the hub's own script address sits inside it, behind the key UI. Those addresses are recorded as gated.
      if (n.type === 'Assign' && Array.isArray(n.targets) && Array.isArray(n.values)) {
        n.targets.forEach((t, i) => { if (memberKey(t) === 'OnSuccess' && n.values[i] && unparen(n.values[i]).type === 'Func') collectGated(unparen(n.values[i]), gated); });
      }
      if (n.type === 'Table' && Array.isArray(n.fields)) {
        for (const f of n.fields) {
          const key = f.kind === 'named' ? f.key : (f.kind === 'keyed' && unparen(f.key).type === 'String' ? unparen(f.key).value : null);
          if (key === 'OnSuccess' && f.value && unparen(f.value).type === 'Func') collectGated(unparen(f.value), gated);
        }
      }
      // assignment to .script_id and redaction of .script_key / SCRIPT_KEY
      if (n.type === 'Assign' && Array.isArray(n.targets) && Array.isArray(n.values)) {
        n.targets.forEach((t, i) => {
          const key = memberKey(t);
          if (key === 'script_id') {
            const rhs = n.values[i];
            let tok = STR(rhs);
            if (tok == null && rhs && unparen(rhs).type === 'Name') tok = stringVars.get(unparen(rhs).name) || null;
            if (tok != null) { scriptIdToken = tok; scriptIdLine = n.line || null; }
          }
          if (key === 'script_key' || key === 'SCRIPT_KEY') { const v = STR(n.values[i]); if (v != null) secrets.push({ what: 'SCRIPT_KEY', line: n.line || null }); }
        });
      }
      // calls: J.load_script() / J.check_key(key) / J.get_key_link(provider)
      if (n.type === 'Call') {
        const nm = memberKey(n.fn);
        if (nm === 'load_script') add({ kind: 'sdk-load_script', token: null, line: n.line || null });
        if (nm === 'check_key') { add({ kind: 'key-call', token: null, line: n.line || null, call: 'check_key' }); if (n.args && STR(n.args[0]) != null) secrets.push({ what: 'key', line: n.line || null }); }
        if (nm === 'get_key_link') add({ kind: 'key-call', token: null, line: n.line || null, call: 'get_key_link' });
      }
      return undefined;
    });
  }

  // regex fallback for a download URL the parser did not reach (or when the script does not parse)
  let m2; const re = new RegExp(DOWNLOAD_URL_RE.source, 'ig');
  while ((m2 = re.exec(source))) add({ kind: 'download-url', token: m2[1], line: null, url: buildDownloadUrl(m2[1]) });

  // a script_id present (with or without a visible load_script call) resolves to a download target
  if (scriptIdToken && validateToken(scriptIdToken)) add({ kind: 'sdk-load_script', token: scriptIdToken, line: scriptIdLine, url: buildDownloadUrl(scriptIdToken) });

  // the authoritative retrieval target(s): any reference that carries a validated token and a download URL
  const targets = [];
  for (const r of references) {
    if (r.token && validateToken(r.token) && r.url && !targets.some((t) => t.token === r.token)) targets.push({ token: r.token, url: r.url, from: r.kind, line: r.line });
  }

  // a script that merely contains the word "jnkie" (e.g. the delivered script's own config) but has no Junkie loader structure is not a loader
  if (!references.length && !targets.length && !sdkLoaded) return null;

  const antiTamper = references.some((r) => r.kind === 'anti-tamper');

  let retrieval;
  if (targets.length) {
    retrieval = {
      possible: true,
      route: 'link-fetcher',
      reason: 'The public script-download endpoint serves a published script by its public token and needs no key; it is fetched only when you ask, then analysed like any script.',
      urls: targets.map((t) => t.url),
    };
  } else if (uiLoader) {
    // the UI-loader form (X:LaunchJunkie{...}): the readable config IS the user's source. The protected script is delivered at run time by
    // LaunchJunkie, after the loader's own key/HWID check, and is not present in this file (the server-side-payload pattern). It is not fetched.
    retrieval = {
      possible: false,
      route: 'none',
      reason: 'A Junkie UI loader (X:LaunchJunkie{...}). The configuration in this file is the user’s own readable source; the protected script is delivered at run time by LaunchJunkie after the loader’s key/HWID check, so it is not in this file and is not retrieved with a key.',
    };
  } else {
    retrieval = {
      possible: false,
      route: sdkLoaded ? 'none' : 'manual',
      reason: sdkLoaded
        ? 'Only the SDK library load and/or a key-validation call were found; no public script token is present to build a download URL from. (The SDK library is the service’s own client runtime, not a user payload.)'
        : 'No Junkie public script token could be read from this script.',
    };
  }

  const notes = [
    'Public download: GET api.jnkie.com/api/v1/luascripts/public/<token>/download -> 302 to cdn.jnkie.com/<sha256>.lua -> the script.',
    'Authentication and any paid-tier check are performed at run time by the delivered loader, not at download time.',
    'check_key / get_key_link and the SDK library are the service’s client flow; they are not retrieval routes and are not used.',
  ];
  if (uiLoader) notes.push('A UI loader loads a cdn.jnkie.com UI library and calls :LaunchJunkie{Service, Identifier, Provider} (public config, not credentials); the protected script is delivered at run time, not in the file.');
  if (antiTamper) notes.push('An appended do...end anti-tamper guard was identified by its JNKIE warning template. It is reported, not removed or bypassed: it reads getgenv().SCRIPT_KEY and uses the executor’s own HTTP/Kick, so disabling it is neither a reconstruction of the user’s program nor within scope.');

  // loader code vs program logic (OMEGA-NEXUS): which lines are the creator's and which are the service's delivery client
  let regions = null;
  try { regions = splitRegions(ast, source); } catch { regions = null; }
  const loaderRegion = Array.isArray(regions) ? regions.find((r) => r.role === 'service-loader') : null;
  if (loaderRegion && loaderRegion.dataFields && loaderRegion.dataFields.length) {
    const sizes = loaderRegion.dataFields.map((f) => f.chars).join(', ');
    notes.push(`The loader carries ${loaderRegion.dataFields.length === 1 ? 'an opaque data field' : 'opaque data fields'} (${sizes} characters) that is not a URL, path or message. It is reported by size and not decoded: its content is the service’s delivery protocol. Differential comparison of several builds (compareBuilds) is what identifies the single ~129-character literal that varies per build; from one file only the shape is known. So "the loader holds no encoded data" is not claimed here — there is encoded data; it was not decoded.`);
  }
  const program = antiTamper
    ? { inFile: false, reason: 'The creator’s program is delivered at run time by Junkie’s protected loader from the service, after it sends the user’s key; the service withholds it from anyone without one. It is not in this file and is not fetched here (that would mean sending a key to the delivery endpoint).' }
    : targets.length
      ? { inFile: false, reason: 'The program is the published script behind the public download token; it is retrievable through the documented public route when you ask.' }
      : null;

  return {
    ok: true,
    service: 'Junkie (jnkie.com) key system',
    parsed: !!ast,
    sdkLoaded,
    uiLoader,
    config: launchConfig,
    docs: headerDocs(source),
    gated,
    antiTamper,
    regions,
    program,
    references,
    secretsRedacted: secrets.length,
    targets,
    retrieval,
    notes,
  };
}

const text = (b) => (typeof b === 'string' ? b : new TextDecoder('latin1').decode(b));

/**
 * Validate a body retrieved from the Junkie download endpoint before it goes into the pipeline.
 * @param {string|Uint8Array} body
 * @param {string} [contentType]
 * @returns {{ok:boolean, kind:string, reason:string}}
 */
export function validateContent(body, contentType = '') {
  const s = text(body);
  if (!s || !s.trim()) return { ok: false, kind: 'empty', reason: 'The endpoint returned an empty body.' };
  // the documented error shape: HTTP 404 with application/json {"error":{"code":"script_not_found",...}}
  const head = s.slice(0, 512).trimStart();
  if (/application\/json/i.test(contentType) || (head.startsWith('{') && /"error"\s*:/.test(head) && /"code"\s*:/.test(head))) {
    const cm = head.match(/"code"\s*:\s*"([^"]{0,64})"/);
    return { ok: false, kind: 'api-error', reason: `The endpoint returned a JSON error (${cm ? cm[1] : 'an error'}), not a script.` };
  }
  if (/^\s*<(!doctype|html)/i.test(head)) return { ok: false, kind: 'html', reason: 'The endpoint returned a web page, not a script.' };
  if (s.charCodeAt(0) === 27) return { ok: true, kind: 'bytecode', reason: 'A compiled Lua chunk (handed to the decompiler).' };
  let ctrl = 0; const n = Math.min(s.length, 4096);
  for (let i = 0; i < n; i++) { const c = s.charCodeAt(i); if (c < 9 || (c > 13 && c < 32)) ctrl++; }
  if (n && ctrl / n > 0.05) return { ok: false, kind: 'binary', reason: 'The body is binary data that is not Lua text.' };
  return { ok: true, kind: 'script', reason: 'A Lua script body.' };
}
