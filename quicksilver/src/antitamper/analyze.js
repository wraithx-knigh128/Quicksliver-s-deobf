// Anti-tamper analysis (Prompt XXXV): what a protection's integrity checks do, where they are, what they depend on and what they change.
//
// This module never edits the program. It reads an AST and reports, for each region of protection logic:
//
//   mechanisms     what the region probes (the debug library, the source layout, function identity, metatables, the host/executor, pcall
//                  round trips) and how it reacts (an endless loop, an error, a kick, an early return), each with the line it was seen on;
//   fingerprint    the documented implementation it matches, when one does (knowledge base: data/research/antitamper-knowledge.json). A region
//                  with a fingerprint is "understood": its source was read and the mechanism is known. Without one it is only "detected";
//   dependencies   which names outside the region it reads or writes, and whether the rest of the program reads anything it sets. A region
//                  that reads only standard globals and its own locals, and that writes nothing the program reads, is SEPARABLE: with the
//                  script untouched its success path changes no program state, so leaving it out cannot change what the program does then;
//   effects        what the mechanism does to a reconstruction (a layout probe fails as soon as the code is reformatted; a debug probe fails
//                  where the debug library is absent or inert; an executor probe makes behaviour depend on the host);
//   misleading     branches inside the region that static evaluation proves are never taken when the script is untouched (the
//                  sanity loops of Prometheus' AntiTamper), with how it was proved.
//
// `compareAntiTamper(input, output)` says, region by region, whether the protection is still in a reconstruction. "Gone" is never reported as
// "handled": the statuses kept apart are detected, understood, affected code identified, structurally reconstructed (the region is gone AND
// it was separable, or it is still there and parses) and behaviourally verified, which only a comparison run can set.

import { walk } from '../core/walk.js';
import { analyze } from '../core/scope.js';

// ---- what counts as a probe ---------------------------------------------------------------------------------------------------------

const DEBUG_FIELDS = new Set(['getinfo', 'sethook', 'gethook', 'getupvalue', 'setupvalue', 'getlocal', 'setlocal', 'traceback', 'info', 'getregistry', 'getmetatable', 'setmetatable', 'getfenv', 'setfenv']);
export const EXECUTOR_GLOBALS = new Set(['getgenv', 'getrenv', 'getreg', 'getgc', 'hookfunction', 'hookmetamethod', 'getrawmetatable', 'setrawmetatable', 'newcclosure',
  'checkcaller', 'setreadonly', 'isreadonly', 'getnamecallmethod', 'setnamecallmethod', 'iscclosure', 'islclosure', 'isexecutorclosure', 'identifyexecutor',
  'getexecutorname', 'syn', 'KRNL_LOADED', 'is_sirhurt_closure', 'pebc_execute', 'fluxus', 'getcallingscript', 'gethui', 'cloneref', 'Drawing', 'request', 'http_request']);
const STD_GLOBALS = new Set(['pcall', 'xpcall', 'error', 'assert', 'type', 'typeof', 'tostring', 'tonumber', 'select', 'next', 'pairs', 'ipairs', 'unpack', 'rawget', 'rawset',
  'rawequal', 'rawlen', 'setmetatable', 'getmetatable', 'string', 'table', 'math', 'os', 'debug', 'bit32', 'coroutine', 'utf8', 'print', 'warn', 'tick', 'time',
  'getfenv', 'setfenv', 'newproxy', '_VERSION', '_G', 'jit', 'game', 'workspace', 'script', 'task', 'wait', 'spawn', 'delay', 'loadstring', 'load', 'require']);
const LAYOUT_PATTERN = /:\(?%d[*+]\)?:/;            // ":(%d*):" and friends: a line number taken out of an error message or a traceback

export const MECHANISMS = {
  'debug-probe': 'reads the debug library (hooks, function info, upvalues, tracebacks)',
  'layout-probe': 'compares line numbers taken from error messages or tracebacks, so it holds only while the code keeps the layout the tool gave it',
  'hook-probe': 'checks that standard functions are still the originals (C functions, no upvalues, not dumpable)',
  'identity-probe': 'compares standard functions with copies it took earlier (type ~= saved_type), so a replaced function is noticed',
  'known-answer-probe': 'calls standard functions on fixed inputs and compares the answers (string.byte("AZ", 1) ~= 65)',
  'type-probe': 'checks that values are still functions or tables (weak on its own: interpreters do this too)',
  'metatable-probe': 'checks the metatables of standard tables for replaced metamethods (weak on its own)',
  'environment-probe': 'looks for executor or host globals, so what it does depends on where it runs',
  'pcall-integrity': 'checks that pcall and error round-trip values exactly',
  'argument-trap': 'passes an object whose __tostring raises, to catch a hook that prints arguments',
  'sanity-loop': 'an opaque loop of constant checks whose failure branches end in a trap',
  'key-gate': 'reads a licence key (getgenv().SCRIPT_KEY or a SCRIPT_KEY global) and branches on it; the key is checked by a server, so the gate here is a client of that check, not the check itself',
  'remote-delivery': 'fetches the program it runs from a server at run time (the program is not in the file); what it runs depends on the server\u2019s answer to the key',
  'marker': 'a protection message raised by the check (counted only when it is raised, never for a string that merely exists)',
};
// strong evidence of protection logic; weak evidence (type and metatable checks) is common in interpreters and libraries and never counts alone
export const STRONG = new Set(['debug-probe', 'layout-probe', 'hook-probe', 'identity-probe', 'known-answer-probe', 'environment-probe', 'pcall-integrity', 'argument-trap', 'key-gate', 'remote-delivery']);
export const MARKER_RE = /tamper|integrity|hook(?:ed)? detected|signature mismatch|debugger|modified script/i;
const STD_FUNCS = new Set(['type', 'error', 'pcall', 'select', 'tostring', 'tonumber', 'setmetatable', 'getmetatable', 'rawget', 'rawset', 'rawequal', 'next', 'pairs', 'ipairs', 'unpack']);
export const INTERRUPTS = {
  'endless-loop': 'an endless loop (the script hangs)',
  'wait-for-flag': 'repeat ... until <flag>: hangs while the check has failed',
  error: 'raises an error',
  kick: 'removes the player (Kick) or shuts the game down',
  exit: 'ends the process (os.exit)',
};
export const EFFECTS = {
  'layout-probe': 'Reformatting breaks it: a reconstruction that keeps this check but changes line breaks takes the failure path. Keeping the program’s behaviour means leaving a separable check out, or keeping the original layout.',
  'debug-probe': 'Depends on the debug library: where it is absent or inert (Luau/Roblox, many sandboxes) the check passes, fails or errors differently, so a behaviour comparison there says nothing about the check.',
  'hook-probe': 'Fails under instrumentation (hooked or wrapped standard functions), so dynamic analysis that hooks functions changes its result.',
  'identity-probe': 'Fails when a standard function is replaced or wrapped after the script starts (by an analyser or an executor).',
  'known-answer-probe': 'Fails in an interpreter whose standard library answers differently (an incomplete emulation), so behaviour there is not the script\u2019s.',
  'metatable-probe': 'Fails when a standard table’s metatable is changed (by an analyser or an executor).',
  'environment-probe': 'Behaviour depends on the host or executor: a reconstruction cannot be verified for hosts the comparison did not run on.',
  'pcall-integrity': 'Fails where pcall or error are wrapped.',
  'argument-trap': 'Raises inside any hook that turns its arguments into strings.',
  'sanity-loop': 'Adds branches that are never taken with the script untouched; they are control flow, not program logic.',
  'key-gate': 'The program is not gated in the file: the key is sent to a server, which returns the program or a denial. There is nothing here to \u201cremove\u201d to recover the program; without a valid key and the server\u2019s authorisation the program is never obtained.',
  'remote-delivery': 'The program the loader runs is not in the file: it is delivered by the server at run time and loadstring\u2019d. Static reconstruction can recover the loader, never the program it fetches.',
};

/** 'debug.getinfo' for `debug.getinfo`, 'x' for a name, null for anything else. */
export function dotted(e) {
  if (!e) return null;
  if (e.type === 'Name') return e.name;
  if (e.type === 'Index' && e.key && e.key.type === 'String' && /^[A-Za-z_]\w*$/.test(e.key.value)) { const o = dotted(e.obj); return o ? `${o}.${e.key.value}` : null; }
  return null;
}

/** Probes and interrupts directly visible in a subtree (functions included: a check defined and called in the region is part of it). */
export function scan(node) {
  const mech = [];
  const ints = [];
  const add = (list, kind, line, evidence) => list.push({ kind, line: line || null, evidence });
  // local aliases of the functions that matter (`local E, T = error, type`, `local d = debug`), resolved by name inside the scanned subtree
  const alias = new Map();
  walk(node, (n) => {
    if (n.type === 'Local') n.ids.forEach((id, i) => { const v = n.values[i] && dotted(n.values[i]); if (v && ['error', 'pcall', 'type', 'debug', 'string.dump', 'os.exit', 'setmetatable', 'getmetatable', 'rawget'].includes(v)) alias.set(id.name, v); });
    return undefined;
  });
  const resolve = (e) => { const d = dotted(e); if (!d) return null; const [head, ...rest] = d.split('.'); return alias.has(head) ? [alias.get(head), ...rest].join('.') : d; };
  walk(node, (n) => {
    const name = resolve(n);
    if ((n.type === 'Index') && name) {
      const [root, field] = name.split('.');
      if (root === 'debug' && DEBUG_FIELDS.has(field)) add(mech, 'debug-probe', n.line, name);
      if (name === 'string.dump') add(mech, 'hook-probe', n.line, 'string.dump');
    }
    if (n.type === 'Name' && EXECUTOR_GLOBALS.has(n.name)) add(mech, 'environment-probe', n.line, n.name);
    if (n.type === 'Name' && n.name === 'SCRIPT_KEY') add(mech, 'key-gate', n.line, 'SCRIPT_KEY global');
    if (n.type === 'Index' && n.key && n.key.type === 'String' && n.key.value === 'SCRIPT_KEY') add(mech, 'key-gate', n.line, `${dotted(n.obj) || '(...)'}.SCRIPT_KEY`);
    if (n.type === 'String' && /\/api\/v\d+\/luascripts\/delivery\/|jnkie\.com\/api\//i.test(n.value)) add(mech, 'remote-delivery', n.line, n.value.replace(/[0-9a-f]{64}/i, '<token>').slice(0, 80));
    if (n.type === 'String') {
      if (LAYOUT_PATTERN.test(n.value)) add(mech, 'layout-probe', n.line, JSON.stringify(n.value));
      if (['__index', '__newindex', '__metatable', '__call', '__namecall'].includes(n.value)) add(mech, 'metatable-probe', n.line, n.value);
    }
    if (n.type === 'Binary' && (n.op === '~=' || n.op === '==')) {
      const s = [n.left, n.right].find((x) => x && x.type === 'String');
      if (s && s.value === 'C' && [n.left, n.right].some((x) => x && x.type === 'Index' && x.key && x.key.value === 'what')) add(mech, 'hook-probe', n.line, `.what ${n.op} "C"`);
      if (s && s.value === 'function' && [n.left, n.right].some((x) => x && x.type === 'Call')) add(mech, 'type-probe', n.line, `type(...) ${n.op} "function"`);
      // identity: a standard function compared with a saved copy (type ~= T)
      const [l, r] = [resolve(n.left), resolve(n.right)];
      const std = (d) => d && (STD_FUNCS.has(d) || /^(string|table|math|os|coroutine)\.[a-z]+$/.test(d));
      if ((std(l) && r && !std(r) && n.right.type === 'Name') || (std(r) && l && !std(l) && n.left.type === 'Name')) add(mech, 'identity-probe', n.line, `${l} ${n.op} ${r}`);
      // known answer: string.byte("AZ", 1) ~= 65
      const call = [n.left, n.right].find((x) => x && x.type === 'Call');
      const other = call === n.left ? n.right : n.left;
      const cf = call && resolve(call.fn);
      if (cf && /^(string|math|table)\.[a-z]+$/.test(cf) && call.args.length && call.args.every((a) => ['String', 'Number', 'Table'].includes(a.type)) && other && ['String', 'Number'].includes(other.type)) add(mech, 'known-answer-probe', n.line, `${cf}(...) ${n.op} ${other.type === 'String' ? JSON.stringify(other.value) : other.value}`);
    }
    if (n.type === 'Call') {
      const f = resolve(n.fn);
      if (f === 'pcall' && n.args[0] && n.args[0].type === 'Func') {
        let setsFlag = false; let raises = false;
        walk(n.args[0], (m) => { if (m.type === 'Assign' && m.values.some((v) => v.type === 'True')) setsFlag = true; if (m.type === 'Call' && resolve(m.fn) === 'error') raises = true; });
        if (setsFlag || raises) add(mech, 'pcall-integrity', n.line, setsFlag ? 'pcall(function() <flag> = true end)' : 'pcall(function() ... error(...) ... end)');
      }
      if (f === 'pcall' && n.args[0] && resolve(n.args[0]) === 'string.dump') add(mech, 'hook-probe', n.line, 'pcall(string.dump, f)');
      if (f === 'setmetatable' && n.args[1] && n.args[1].type === 'Table' && n.args[1].fields.some((fl) => fl.key && fl.key.type === 'String' && fl.key.value === '__tostring')) add(mech, 'argument-trap', n.line, 'setmetatable({}, {__tostring = ...})');
      if (f === 'error') {
        const msg = n.args[0] && n.args[0].type === 'String' ? n.args[0].value : n.args[0] && n.args[0].type === 'Binary' && n.args[0].left.type === 'String' ? n.args[0].left.value : null;
        add(ints, 'error', n.line, msg != null ? JSON.stringify(msg.slice(0, 60)) : 'error(...)');
        if (msg != null && MARKER_RE.test(msg)) add(mech, 'marker', n.line, JSON.stringify(msg.slice(0, 60)));
      }
      if (f === 'os.exit') add(ints, 'exit', n.line, 'os.exit');
    }
    if (n.type === 'MethodCall' && ['Kick', 'Shutdown'].includes(n.name)) {
      add(ints, 'kick', n.line, `:${n.name}(...)`);
      const a0 = n.args[0];
      if (a0 && a0.type === 'String' && MARKER_RE.test(a0.value)) add(mech, 'marker', n.line, JSON.stringify(a0.value.slice(0, 60)));
    }
    if (n.type === 'While' && n.cond.type === 'True' && !hasExit(n.body)) add(ints, 'endless-loop', n.line, 'while true do ... end');
    if (n.type === 'Repeat' && n.cond.type === 'False' && !hasExit(n.body)) add(ints, 'endless-loop', n.line, 'repeat ... until false');
    if (n.type === 'Repeat' && n.cond.type === 'Name' && n.body.length === 0) add(ints, 'wait-for-flag', n.line, `repeat until ${n.cond.name}`);
    if (n.type === 'NumFor' && isSanityLoop(n)) add(mech, 'sanity-loop', n.line, `for ${n.id.name} = ... with ${n.body[0].clauses.length} constant branches`);
    return undefined;
  });
  return { mechanisms: mech, interrupts: ints };
}

function hasExit(body) {
  let found = false;
  for (const s of body) walk(s, (n) => { if (n.type === 'Break' || n.type === 'Return' || n.type === 'Goto') found = true; return n.type === 'Func' ? false : undefined; });
  return found;
}

/** for i = 0, N do if i == 0 then ... elseif i == 1 then ... end end: an if-chain on the loop variable with literal comparisons only. */
function isSanityLoop(n) {
  if (n.body.length !== 1 || n.body[0].type !== 'If') return false;
  const cl = n.body[0].clauses;
  return cl.length >= 2 && cl.every((c) => c.cond.type === 'Binary' && c.cond.op === '==' && c.cond.left.type === 'Name' && c.cond.left.name === n.id.name && c.cond.right.type === 'Number');
}

// ---- static evaluation of sanity loops ----------------------------------------------------------------------------------------------
// The loop's state is one local set to literals; every condition compares it (or the loop variable) with a literal. Running that by hand
// shows which branches are taken. Anything outside that shape is "not decided", never guessed.

const lit = (e) => (e.type === 'True' ? { v: true } : e.type === 'False' ? { v: false } : e.type === 'Number' ? { v: e.value } : e.type === 'String' ? { v: e.value } : e.type === 'Nil' ? { v: null } : null);

export function evaluateSanityLoop(loop, state) {
  if (!isSanityLoop(loop)) return { decided: false, why: 'not a sanity loop' };
  const from = lit(loop.start); const to = lit(loop.stop);
  if (!from || !to || typeof from.v !== 'number' || typeof to.v !== 'number' || to.v - from.v > 256) return { decided: false, why: 'bounds are not literal' };
  const env = new Map(Object.entries(state || {}));
  let trapsReached = 0; let branches = 0; let taken = 0;
  const evalCond = (c) => {
    if (c.type !== 'Binary' || !['==', '~='].includes(c.op)) return undefined;
    const side = (x) => (x.type === 'Name' ? (env.has(x.name) ? { v: env.get(x.name) } : null) : lit(x));
    const a = side(c.left); const b = side(c.right);
    if (!a || !b) return undefined;
    return c.op === '==' ? a.v === b.v : a.v !== b.v;
  };
  const runBlock = (stmts) => {
    for (const s of stmts) {
      if (s.type === 'Assign' && s.targets.length === 1 && s.targets[0].type === 'Name' && s.values.length === 1 && lit(s.values[0])) { env.set(s.targets[0].name, lit(s.values[0]).v); continue; }
      if (s.type === 'If') {
        branches += s.clauses.length + (s.orelse ? 1 : 0);
        let done = false;
        for (const cl of s.clauses) {
          const r = evalCond(cl.cond);
          if (r === undefined) throw new Error('undecided');
          if (r) { taken++; runBlock(cl.body); done = true; break; }
        }
        if (!done && s.orelse) { taken++; runBlock(s.orelse); }
        continue;
      }
      if (s.type === 'While' && s.cond.type === 'True') { trapsReached++; return; }
      throw new Error('undecided');
    }
  };
  try {
    for (let i = from.v; i <= to.v; i++) { env.set(loop.id.name, i); runBlock(loop.body); if (trapsReached) break; }
  } catch { return { decided: false, why: 'a statement outside the evaluable shape' }; }
  const iterations = to.v - from.v + 1;
  return { decided: true, trapReachable: trapsReached > 0, iterations, branches, taken, never: branches - taken, how: `evaluated all ${iterations} iterations with the literal state` };
}

// ---- regions --------------------------------------------------------------------------------------------------------------------------

const BLOCK_KEYS = ['body', 'orelse'];
function childBlocks(s) {
  const out = [];
  if (s.type === 'If') { for (const c of s.clauses) out.push(c.body); if (s.orelse) out.push(s.orelse); return out; }
  for (const k of BLOCK_KEYS) if (Array.isArray(s[k])) out.push(s[k]);
  walk(s, (n) => { if (n !== s && n.type === 'Func') { out.push(n.body); return false; } return undefined; });
  return out;
}
const lineOf = (s) => s.line || null;
const endLineOf = (s) => s.endLine || s.line || null;

/** Does this subtree look like protection logic: a probe (or a tool's marker) together with a reaction? */
function qualifies(sc) {
  const kinds = new Set(sc.mechanisms.map((m) => m.kind));
  const strong = [...kinds].filter((k) => STRONG.has(k));
  const weak = [...kinds].filter((k) => k === 'type-probe' || k === 'metatable-probe');
  const ints = sc.interrupts.length;
  // a strong probe that leads somewhere; a raised protection message next to any probe; a sanity loop with its trap
  return (strong.length >= 1 && ints >= 1) || (kinds.has('marker') && strong.length + weak.length >= 1) || (kinds.has('sanity-loop') && ints >= 1);
}

// fingerprints whose implementation was read at the source (data/research/antitamper-knowledge.json): matching one means the mechanism is understood
const UNDERSTOOD = new Set(['prometheus-antitamper', 'hercules-antitamper', 'azurevm-integrity', 'junkie-loader']);
function fingerprintOf(sc, node) {
  const has = (k, re) => sc.mechanisms.some((m) => m.kind === k && (!re || re.test(m.evidence)));
  let bfr = false;
  walk(node, (n) => { if ((n.type === 'Id' || n.type === 'Name') && n.name === '_BFR') bfr = true; });
  if (bfr || has('marker', /Tamper Detected! Reason:/)) return 'hercules-antitamper';
  if (has('marker', /^"Tamper Detected!"$/) && has('layout-probe')) return 'prometheus-antitamper';
  if (has('marker', /AzureVM (payload|runtime) integrity check failed/) && (has('known-answer-probe') || has('identity-probe') || has('type-probe'))) return 'azurevm-integrity';
  // Junkie UI-loader stub: reads SCRIPT_KEY, builds an executor request function, POSTs the key to the delivery endpoint, loadstrings the server's answer, Kicks on denial
  if (has('remote-delivery') && has('key-gate')) return 'junkie-loader';   // remote-delivery fires only on the luascripts/delivery URL shape; with a SCRIPT_KEY read it is the Junkie loader
  if (has('layout-probe') && has('pcall-integrity')) return 'line-probe-guard';
  if (sc.mechanisms.some((m) => m.kind === 'environment-probe') && sc.interrupts.some((i) => i.kind === 'error')) return 'executor-guard';
  return null;
}

/**
 * @param {object} ast   a parsed chunk
 * @returns {{regions: object[], summary: object}}
 */
export function analyzeAntiTamper(ast) {
  const info = analyze(ast);
  const regions = [];
  // Regions are as small as the evidence allows: a statement that qualifies is taken whole when it is a self-contained block of moderate size
  // (a `do ... end`, a guard `if`, a sanity loop); otherwise the search goes inside it, and only when nothing inside qualifies on its own is
  // the statement taken, marked coarse (the checks are spread through it). Qualifying is monotone (a statement holds everything inside it),
  // so a statement that does not qualify holds no region, except a guard spread over consecutive statements, found separately.
  const COHESIVE = new Set(['Do', 'If', 'NumFor', 'While', 'Repeat']);
  const visit = (stmts, depth, where) => {
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      const sc = scan(s);
      if (qualifies(sc)) {
        const size = s.body ? s.body.length : 1;
        if (COHESIVE.has(s.type) && size <= 80) { regions.push(makeRegion([s], sc, depth, where)); continue; }
        const before = regions.length;
        for (const b of childBlocks(s)) visit(b, depth + 1, s.type);
        if (regions.length === before) regions.push(makeRegion([s], sc, depth, where, true));
        continue;
      }
      // a guard spread over consecutive statements: `local flag = true` (or a probe) then checks that update it, then `if not flag then <trap> end`
      const starts = s.type === 'Local' && (s.values.some((v) => v.type === 'True') || sc.mechanisms.some((m) => STRONG.has(m.kind)));
      if (starts) {
        const declared = new Set(s.ids.map((id) => info.varOf.get(id)).filter(Boolean));
        if (declared.size) {
          let j = i;
          let acc = { mechanisms: [...sc.mechanisms], interrupts: [...sc.interrupts] };
          while (j + 1 < stmts.length && j - i < 80 && touches(stmts[j + 1], declared, info)) {
            j++;
            const sj = scan(stmts[j]);
            acc = { mechanisms: [...acc.mechanisms, ...sj.mechanisms], interrupts: [...acc.interrupts, ...sj.interrupts] };
            if (stmts[j].type === 'Local') for (const id of stmts[j].ids) { const v = info.varOf.get(id); if (v) declared.add(v); }
          }
          if (j > i && qualifies(acc)) { regions.push(makeRegion(stmts.slice(i, j + 1), acc, depth, where)); i = j; continue; }
        }
      }
      for (const b of childBlocks(s)) visit(b, depth + 1, s.type);
    }
  };
  const makeRegion = (stmts, sc, depth, where, coarse = false) => {
    const node = { type: 'Do', body: stmts };
    const deps = dependencies(stmts, info);
    const kinds = [...new Set(sc.mechanisms.map((m) => m.kind))];
    const fingerprint = fingerprintOf(sc, node);
    const misleading = [];
    walk(node, (n) => {
      if (n.type === 'NumFor' && isSanityLoop(n)) {
        // the state the loop reads is the region's local set to a literal just before it
        const state = {};
        for (const st of stmts) walk(st, (m) => { if (m.type === 'Local' && m.ids.length === 1 && m.values.length === 1 && lit(m.values[0])) state[m.ids[0].name] = lit(m.values[0]).v; });
        misleading.push({ line: n.line, ...evaluateSanityLoop(n, state) });
      }
      return undefined;
    });
    return {
      id: `r${regions.length + 1}`, lines: [lineOf(stmts[0]), endLineOf(stmts[stmts.length - 1])], statements: stmts.length, depth, inside: where, coarse,
      fingerprint, understood: !!fingerprint && UNDERSTOOD.has(fingerprint),
      mechanisms: kinds.filter((k) => k !== 'marker'), markers: sc.mechanisms.filter((m) => m.kind === 'marker').map((m) => m.evidence).slice(0, 3),
      evidence: sc.mechanisms.slice(0, 12), interrupts: sc.interrupts.slice(0, 8),
      ...deps,
      effects: kinds.filter((k) => EFFECTS[k]).map((k) => ({ mechanism: k, effect: EFFECTS[k] })),
      misleading,
    };
  };
  visit(ast.body, 0, 'chunk');
  // decoys: protection-looking messages that are stored (in a table or a local) but never raised, compared or searched for. Some tools plant
  // them so that a reader, or a detector, takes the script for something it is not (AzureVM writes Luraph's macro names and messages).
  const decoys = [];
  walk(ast, (n, parent) => {
    if (n.type === 'String' && MARKER_RE.test(n.value) && parent && (parent.type === 'Table' || parent.type === 'Local' || (parent.type === 'Assign' && parent.values.includes(n)))) decoys.push({ line: parent.line || null, text: n.value.slice(0, 60) });
    if (n.type === 'Table') for (const fl of n.fields || []) { const v = fl.value || fl; if (v && v.type === 'String' && MARKER_RE.test(v.value)) decoys.push({ line: n.line || null, text: v.value.slice(0, 60) }); }
    return undefined;
  });
  const summary = {
    regions: regions.length,
    understood: regions.filter((r) => r.understood).length,
    separable: regions.filter((r) => r.separable).length,
    entangled: regions.filter((r) => !r.separable).length,
    mechanisms: [...new Set(regions.flatMap((r) => r.mechanisms))],
    fingerprints: [...new Set(regions.map((r) => r.fingerprint).filter(Boolean))],
    coarse: regions.filter((r) => r.coarse).length,
    decoys: decoys.length,
  };
  return { regions, decoys: decoys.slice(0, 20), summary };
}

function touches(stmt, vars, info) {
  let hit = false;
  walk(stmt, (n) => { if (n.type === 'Name' && vars.has(info.varOf.get(n))) hit = true; return undefined; });
  return hit;
}

/** What the region reads and writes outside itself, and whether anything outside reads what it writes. */
function dependencies(stmts, info) {
  const inside = new Set();
  for (const s of stmts) walk(s, (n) => { inside.add(n); return undefined; });
  const readsOuter = new Set(); const writesOuter = new Set(); const leaks = new Set(); const envReads = new Set();
  for (const n of inside) {
    if (n.type !== 'Name' && n.type !== 'Id') continue;
    const v = info.varOf.get(n);
    if (!v) continue;
    const isWrite = v.writes && v.writes.includes(n);
    if (v.isGlobal) {
      if (STD_GLOBALS.has(v.name) || EXECUTOR_GLOBALS.has(v.name)) { if (!isWrite) envReads.add(v.name); else writesOuter.add(v.name); continue; }
      const outsideUse = [...(v.reads || []), ...(v.writes || [])].some((m) => !inside.has(m));
      if (isWrite && [...(v.reads || [])].some((m) => !inside.has(m))) writesOuter.add(v.name);
      else if (!isWrite && outsideUse) readsOuter.add(v.name);
      continue;
    }
    if (v.decl && !inside.has(v.decl)) { if (isWrite) writesOuter.add(v.name); else readsOuter.add(v.name); continue; }
    // a local the region declares: used after it?
    if (v.decl && inside.has(v.decl) && [...(v.reads || []), ...(v.writes || [])].some((m) => !inside.has(m))) leaks.add(v.name);
  }
  const separable = !readsOuter.size && !writesOuter.size && !leaks.size;
  const why = separable
    ? 'it reads only standard or host globals and its own locals, and nothing outside it reads what it sets: with the script untouched, its passing path changes no program state'
    : [readsOuter.size && `it reads the program's ${[...readsOuter].join(', ')}`, writesOuter.size && `it sets ${[...writesOuter].join(', ')}, which the program uses`, leaks.size && `the program uses its ${[...leaks].join(', ')} (the program runs under the check)`].filter(Boolean).join('; ');
  return { separable, readsOuter: [...readsOuter], writesOuter: [...writesOuter], usedByProgram: [...leaks], environment: [...envReads].filter((g) => EXECUTOR_GLOBALS.has(g) || g === 'debug' || g === 'jit' || g === '_VERSION'), why };
}

/**
 * Region-by-region status of a reconstruction against its input. A region is matched by fingerprint and mechanism set.
 * Statuses: detected (always), understood (a documented implementation), affected code identified (its lines), structural: 'left-out-separable'
 * (gone, and it was separable), 'left-out-entangled' (gone although the program depended on it: a defect to look at), 'still-present';
 * behaviour: null unless the caller passes a comparison verdict.
 */
export function compareAntiTamper(input, output, behaviour = null) {
  const remaining = [...output.regions];
  return input.regions.map((r) => {
    const k = remaining.findIndex((o) => o.fingerprint === r.fingerprint && o.mechanisms.join() === r.mechanisms.join());
    const still = k >= 0 ? remaining.splice(k, 1)[0] : null;
    const structural = still ? 'still-present' : r.separable ? 'left-out-separable' : 'left-out-entangled';
    return {
      id: r.id, lines: r.lines, fingerprint: r.fingerprint, detected: true, understood: r.understood, affectedIdentified: !!(r.lines[0] && r.lines[1]),
      structural, outputLines: still ? still.lines : null,
      behaviour: behaviour ? (behaviour.verdict === 'identical' ? 'verified-identical' : behaviour.verdict === 'different' ? 'differs' : 'not-settled') : 'not-verified',
    };
  });
}
