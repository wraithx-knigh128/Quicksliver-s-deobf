// Where each part of a recovery came from (recover() -> result.status; the report, the unified run, the page and the Markdown export read it).
//
// A deobfuscated or devirtualised program is not all of one kind, and calling it "recovered" as a whole hides what was guessed. Four kinds:
//
//   exact          taken from the file's own data and kept exact: strings and numbers decoded or computed from it, the instructions and constants
//                  of a VM program read from its payload, code left as shipped (a loader stub, the creator's own regions), global and API names
//   reconstructed  chosen by QuickSilver to express what was recovered: local names inferred from use, statement and loop forms, expression
//                  nesting rebuilt from register traffic, layout; the behaviour is the program's, the wording is not
//   unresolved     what could not be recovered, each with what is missing and what that does to the output (nested VM functions decrypted only
//                  at run time, a payload a service delivers only to a key, instructions no handler explained)
//   cosmetic       text removed that changed no program logic (branding, banners, no-op boilerplate), listed item by item elsewhere
//
// The output's comment header names the four in two lines (statusHeader); the full wording, with what is missing and its effect for every
// unresolved item, is on the results page and in the Markdown report.
//
// The removal of an obfuscator's own checks (anti-tamper, environment guards) is listed apart, as `protectionRemoved`: it is neither the
// author's code nor a guess, and a reader has to be able to see that it happened.
//
// Everything here is read off the steps that ran and what they reported; nothing is inferred from the output text.

const VM_STEP = /(?:^|\.)(?:vm\d*|bvm|vmify|program\d*|engine)$|^ironbrew2$|^layers$|^hercules\.self$|^luaobf\.program$/;
const DECODE_STEP = /^(?:evaluate|fold|regions|constants\.inline|strtable|charlist|bit32id|mba|metaarith|volt\.constants|moonveil\.(?:constants|join|unbox|cells|container)|prometheus\.joiner|xfuscator)/;
const KEYWORD_STEP = /^keyword\.repair$/;
const WEBS_STEP = /^webs$/;
const LAYER_STEP = /^(?:unwrap|luaq\.layers|luraph\.outer|layers)$/;
const FLOW_STEP = /^(?:simplify|stable|whileonce|loops\.raise|dataflow|moonveil\.cff|varargs|tidy|orphans|prometheus\.orphans|adaptive)/;
const FORM_STEP = /^(?:idioms\.|uninline)/;
const RENAME_STEP = /^rename/;
const PROTECTION_STEP = /antitamper|guard|sanity|coinguard|^prometheus\.(?:env|environment|proxify)|^colisseum|^obscura\.guards|^zartha\.(?:guards|repair)/;

const plural = (n, w, p = `${w}s`) => `${n} ${n === 1 ? w : p}`;
// the part of a sentence before its first explanation ("X; because Y", "X (Y)", "X: Y"), for the header
const firstClause = (t) => { const m = /^(.{16,}?)(?:[;:]\s| \(|\. )/.exec(String(t)); return (m ? m[1] : String(t)).replace(/[.;:,]+$/, ''); };
const changedBy = (steps, re) => steps.filter((s) => s.status === 'applied' && re.test(s.id) && !(s.detail && s.detail.cosmetic));
const total = (list) => list.reduce((a, s) => a + (s.changed || 0), 0);
const ids = (list) => [...new Set(list.map((s) => s.id))];

/**
 * @param {{steps: object[], vm?: object|null, report?: object|null, detection?: object|null}} r  what recover() collected
 * @returns {{exact: object[], reconstructed: object[], unresolved: object[], cosmetic: object[], protectionRemoved: object[], summary: string, complete: boolean}}
 */
export function recoveryStatus({ steps = [], vm = null, report = null, detection = null } = {}) {
  const exact = [];
  const reconstructed = [];
  const unresolved = [];
  const cosmetic = [];
  const protectionRemoved = [];
  const applied = steps.filter((s) => s.status === 'applied');
  const anyWork = applied.some((s) => !(s.detail && s.detail.cosmetic));

  // ---- the VM program, when one was lifted ------------------------------------------------------------------------------------------------
  const vmSteps = changedBy(steps, VM_STEP);
  if (vm && vm.lifted) {
    const st = vm.stats || {};
    const counts = [st.functions ? plural(st.functions, 'function') : null, st.instructions ? plural(st.instructions, 'instruction') : null, st.constants ? plural(st.constants, 'constant') : null].filter(Boolean).join(', ');
    exact.push({ what: `the ${vm.kind} VM program: its instructions${counts ? ` (${counts})` : ''} and constant pool, read from the file's own data`, short: `the ${vm.kind} VM program (instructions and constants)`, from: ids(vmSteps), exact: true });
    exact.push({ what: 'global and API names, strings and numbers the program uses (they are the VM’s own constants)', short: 'its globals, strings and numbers', from: ids(vmSteps), exact: true });
    reconstructed.push({ what: 'statements, expression nesting and control flow (if/while/for), rebuilt from the instructions; they behave like the VM program but are not its original wording', short: 'statements and control flow', from: ids(vmSteps) });
    if (vm.kind === 'ironbrew1') {
      const ib = vmSteps.find((s) => s.id === 'ironbrew1.vm');
      const d = (ib && ib.detail) || {};
      const kids = d.childPrototypes || st.childProtos || [];
      if (d.layout) exact.push({ what: `the dispatch layout (${d.layout}) and each opcode’s handler, read from the interpreter’s code`, short: null, from: ['ironbrew1.vm'], exact: true });
      if (d.nestedLifted) {
        exact.push({ what: `${plural(d.nestedLifted, 'nested function')}: instructions and constants read from the prototype records the file builds before the VM starts`, short: plural(d.nestedLifted, 'nested function'), from: ['ironbrew1.vm'], exact: true });
        reconstructed.push({ what: 'how nested functions reach their enclosing function’s variables: the VM hands a nested function its parent’s registers by reference, written as Lua upvalues of the same locals; parameters are the registers a function reads before writing', short: 'upvalues and parameters of nested functions', from: ['ironbrew1.vm'] });
      }
      if (kids.length) unresolved.push({ short: `${plural(kids.length, 'nested function')} built at run time (__ib1_resolve_child)`, what: `${plural(kids.length, 'nested function')} (child prototype${kids.length === 1 ? '' : 's'} ${kids.join(', ')})`, missing: 'IronBrew 1 decrypts a nested function only when its CLOSURE instruction runs; the encrypted body is not reachable from the file without running the program', effect: 'each place that creates one is kept as an explicit __ib1_resolve_child(...) call; the function’s body is not in the output', where: 'marked in place' });
      if (d.nestedUnresolved) unresolved.push({ short: `${plural(d.nestedUnresolved, 'nested-function site')} not lifted (__ib1_resolve_child)`, what: `${plural(d.nestedUnresolved, 'place')} that build a nested function this reader did not lift`, missing: (d.nestedReasons || []).join('; ') || 'see the step detail', effect: 'kept as an explicit __ib1_resolve_child(...) call with the VM’s own arguments; no body is made up', where: 'marked in place' });
      const unres = d.unresolved != null ? d.unresolved : st.unresolved;
      if (unres) {
        const why = Object.entries(d.unresolvedReasons || {}).map(([k, n]) => `${k} (${n})`).join('; ');
        unresolved.push({ short: `${plural(unres, 'instruction')} not lifted`, what: plural(unres, 'instruction'), missing: why || 'no handler explained these opcodes', effect: 'marked in place; the code around them may be incomplete', where: 'marked in place' });
      }
      if (st.structured === false) unresolved.push({ short: 'structured control flow (labels and goto kept)', what: 'structured control flow', missing: 'the jumps do not nest into if/while blocks', effect: 'the lifted function uses labels and goto', where: 'the lifted function' });
    }
  } else if (vmSteps.some((s) => s.id === 'luraph.vm')) {
    // Luraph v15: the file's decoders ran in the sandbox up to the interpreter; each reached instruction was read through its handler
    const lv = vmSteps.find((s) => s.id === 'luraph.vm');
    const d = (lv && lv.detail) || {};
    exact.push({ what: `the Luraph v15 VM program: ${d.reached != null && d.codeLength ? `${d.reached} of ${d.codeLength} instructions reached and` : 'its instructions'} read through the handler each opcode selects${d.constants ? `, ${plural(d.constants, 'constant')} decoded by the file’s own decoder` : ''}`, short: `the Luraph v15 VM program${d.reached != null && d.codeLength ? ` (${d.reached} of ${d.codeLength} instructions)` : ''}`, from: ['luraph.vm'], exact: true });
    reconstructed.push({ what: 'statements, expression nesting and control flow, rebuilt from the instructions; they follow the handlers but are not the original wording', short: 'statements and control flow', from: ['luraph.vm'] });
    if (d.stops) unresolved.push({ short: `${plural(d.stops, 'runtime-keyed jump target or key', 'runtime-keyed jump targets or keys')} (LURAPH_UNRECOVERED)`, what: `${plural(d.stops, 'place')} where the next instruction or a decryption key is computed from program data`, missing: 'the jump target or key exists only while the program runs (runtime-keyed); reading it would mean running the VM interpreter, which QuickSilver does not do', effect: 'marked LURAPH_UNRECOVERED in the output; the code that would follow is not lifted', where: 'marked in place' });
    if (d.closuresUnrecovered) unresolved.push({ short: `${plural(d.closuresUnrecovered, 'nested function')} (LURAPH_UNRECOVERED)`, what: plural(d.closuresUnrecovered, 'nested function'), missing: 'its body could not be lifted through the file’s own closure maker', effect: 'the site raises an explicit LURAPH_UNRECOVERED error instead of running made-up code', where: 'marked in place' });
    if (d.codeLength && d.reached != null && d.reached < d.codeLength) unresolved.push({ short: `${d.codeLength - d.reached} of ${d.codeLength} instructions not reached`, what: `${d.codeLength - d.reached} of ${d.codeLength} instructions`, missing: 'not reached by static discovery (behind a runtime-keyed stop, or dead code)', effect: 'not in the output', where: null });
  } else if (vm && vm.kind && !vm.lifted) {
    unresolved.push({ short: `the ${vm.kind} VM program (not lifted)`, what: `the ${vm.kind} VM program`, missing: 'the interpreter was recognised but its program could not be lifted', effect: 'the interpreter is still in the output and its program is not readable source', where: 'the VM' });
  }

  // ---- decoded data and code layers ---------------------------------------------------------------------------------------------------------
  const layers = changedBy(steps, LAYER_STEP).filter((s) => !(vm && vm.lifted && VM_STEP.test(s.id)));
  if (layers.length) exact.push({ what: `${plural(total(layers) || layers.length, 'inner code layer')} decoded from the file (the code inside is the file’s own)`, short: plural(total(layers) || layers.length, 'decoded code layer'), from: ids(layers), exact: true });
  const decoded = changedBy(steps, DECODE_STEP);
  if (decoded.length) exact.push({ what: `${plural(total(decoded), 'string or number value')} computed back from the file’s own data (decryption calls, string tables, constant arithmetic)`, short: plural(total(decoded), 'decoded value'), from: ids(decoded), exact: true });
  const keywords = changedBy(steps, KEYWORD_STEP);
  if (keywords.length) exact.push({ what: `${plural(total(keywords), 'place')} where the generator renamed a Lua keyword, restored`, short: plural(total(keywords), 'restored keyword'), from: ids(keywords), exact: true });

  // ---- what QuickSilver chose -----------------------------------------------------------------------------------------------------------------
  const flow = changedBy(steps, FLOW_STEP);
  if (flow.length) {
    // without a VM the statements left after the obfuscation is removed are the program's own; the structure around them was simplified
    if (!(vm && vm.lifted)) exact.push({ what: 'the program’s own statements, once the obfuscation around them was removed', short: 'the program’s own statements', from: ids(flow), exact: false });
    reconstructed.push({ what: `control flow simplified (${plural(total(flow), 'change')}: dead branches, flattened dispatch, temporaries)`, short: plural(total(flow), 'control-flow simplification'), from: ids(flow) });
  }
  const webs = changedBy(steps, WEBS_STEP);
  if (webs.length) reconstructed.push({ what: `${plural(total(webs), 'register')} whose unrelated values were split into separate variables (a VM reuses registers; the variables are QuickSilver’s)`, short: `${plural(total(webs), 'register')} split into variables`, from: ids(webs) });
  const forms = changedBy(steps, FORM_STEP);
  if (forms.length) reconstructed.push({ what: `statement forms chosen for readability (${plural(total(forms), 'change')}: for loops, method calls, function declarations, boolean idioms)`, short: plural(total(forms), 'statement form'), from: ids(forms) });
  const renamed = changedBy(steps, RENAME_STEP);
  if (renamed.length) reconstructed.push({ what: `${plural(total(renamed), 'local name')} chosen from how each variable is used (the original names are not in the file)`, short: plural(total(renamed), 'inferred local name'), from: ids(renamed) });
  if (anyWork) reconstructed.push({ what: 'layout (indentation, line breaks); comments in the output are QuickSilver’s own', short: null, from: [] });

  // ---- obfuscator-added checks taken out ---------------------------------------------------------------------------------------------------
  const prot = changedBy(steps, PROTECTION_STEP);
  if (prot.length) protectionRemoved.push({ what: `${plural(total(prot), 'obfuscator-inserted check')} removed (anti-tamper, environment or integrity guards the obfuscator added, not the author)`, short: plural(total(prot), 'obfuscator-inserted check'), from: ids(prot) });

  // ---- Junkie --------------------------------------------------------------------------------------------------------------------------------
  const jl = applied.find((s) => s.id === 'junkie.protected-loader');
  if (jl && jl.detail) {
    const d = jl.detail;
    if (d.reversed) exact.push({ what: `Junkie’s key-checking loader, kept exactly as supplied: every statement, identifier, string and check as shipped${d.stages ? `, ${plural(d.stages.length || d.stages, 'stage')} labelled with comments` : ''}`, short: `Junkie’s loader, exactly as supplied${d.stages ? ` (${plural(d.stages.length || d.stages, 'stage')} labelled)` : ''}`, from: ['junkie.protected-loader'], exact: true });
    else exact.push({ what: 'Junkie’s loader stub, kept exactly as shipped', short: 'Junkie’s loader stub, as shipped', from: ['junkie.protected-loader'], exact: true });
    if (d.programInFile === false) unresolved.push({ short: 'the program Junkie delivers (payload unavailable)', what: 'the program the Junkie loader delivers', missing: 'the service returns it only at run time, to a valid key, over the network; it is not in the file and no authorised route serves it', effect: 'the output holds the creator’s visible code and the loader, not the protected program', where: 'the loader’s delivery request' });
  }
  for (const s of applied.filter((x) => x.detail && x.detail.cosmetic)) {
    const removed = s.detail.removed || [];
    if (removed.length) cosmetic.push({ short: `${plural(removed.length, 'branding or boilerplate item')} removed`, what: `${plural(removed.length, 'item')} of branding or no-op boilerplate removed (${[...new Set(removed.map((x) => x.kind))].join(', ')})`, from: [s.id], removed: removed.length, kept: s.detail.keptTotal || 0 });
  }

  // a file whose code needed no decoding, unflattening or lifting (a loader stub plus the creator's plain code, a lightly wrapped script): the
  // code outside what the steps above changed is the file's own
  if (anyWork && !(vm && vm.lifted) && !flow.length && !decoded.length && !layers.length) {
    exact.push({ what: 'the rest of the file\u2019s code, as shipped (only layout and the changes listed here)', short: 'the rest of the file’s code, as shipped', from: [], exact: true });
  }

  // ---- what the report already lists as left over (structure reader, confidence rules) ----------------------------------------------------------
  const known = new Set(unresolved.map((u) => u.what));
  for (const u of (report && report.unresolved) || []) {
    if (vm && vm.kind === 'ironbrew1' && /IronBrew 1: the main function was lifted/.test(u.text)) continue;   // said above, with the effect
    if (jl && /delivered|payload|not in this file/i.test(u.text) && unresolved.some((x) => /Junkie/.test(x.what))) continue;
    if (known.has(u.text)) continue;
    // on input nothing had to be done to, a confidence note (short names, say) is about the author's own code, not something left unrecovered
    if (!anyWork && u.source !== 'structure') continue;
    known.add(u.text);
    unresolved.push({ short: firstClause(u.text), what: u.text, missing: u.source === 'structure' ? 'obfuscation structure the passes did not undo' : 'see the confidence notes', effect: u.line ? `left in the output (first at line ${u.line})` : 'left in the output', where: u.line ? `line ${u.line}` : null });
  }
  const remote = ((detection && detection.classes) || []).some((c) => c.id === 'remote-loader' || c.id === 'cached-remote-loader');
  if (remote && !jl) unresolved.push({ short: 'code fetched when the script runs', what: 'code fetched over the network when the script runs', missing: 'it is not in the file; QuickSilver fetches only public addresses through the authorised route', effect: 'the fetched code is not in this output', where: 'the loadstring call' });

  const complete = unresolved.length === 0;
  const head = (list, n = 2) => list.slice(0, n).map((x) => x.what.replace(/ \(.*$/, '').replace(/[.;:]+$/, '')).join('; ');
  const summary = !anyWork && !cosmetic.length
    ? 'Nothing to recover: the input is plain code, delivered as it was.'
    : [
      exact.length ? `Exact from the file: ${head(exact)}.` : 'Nothing was taken exactly from the file’s data.',
      reconstructed.length ? `Reconstructed: ${head(reconstructed, 3)}.` : '',
      unresolved.length ? `Unresolved: ${head(unresolved, 3)}.` : 'Nothing is left unresolved.',
      cosmetic.length ? `Cosmetic: ${head(cosmetic, 1)}.` : '',
    ].filter(Boolean).join(' ');
  return { exact, reconstructed, unresolved, cosmetic, protectionRemoved, summary, complete };
}

const clip = (t, n) => (t.length > n ? `${t.slice(0, n - 3).replace(/[\s,;:]+\S*$/, '')}...` : t);
// the header is plain ASCII: it is written into the program's text, which the website shows as bytes (a curly quote would come out as a control
// character), and a header must read the same in any editor
export const ascii = (t) => String(t).replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/\u2026/g, '...').replace(/[^\x09\x0a\x20-\x7e]/g, '?');
const brief = (x) => (x.short === undefined ? x.what : x.short);

/** One category of the header: its items named briefly, at most `max` of them; the full list is in the result. */
function segment(label, items, max = 3) {
  const list = items.filter(Boolean);
  if (!list.length) return `${label}: none`;
  return `${label}: ${list.slice(0, max).map((t) => clip(String(t), 72)).join('; ')}${list.length > max ? `; +${list.length - max} more` : ''}`;
}

/**
 * The two category lines of the output's comment header: Exact | Reconstructed, then Unresolved | Cosmetic. Obfuscator-inserted checks that were
 * taken out are named on the Reconstructed side (they are executable code, so their removal is never silent). `extra` adds brief items a caller
 * knows of (the NEXUS run's inferred names and unsettled claims).
 * @param {object} status  recoveryStatus()
 * @param {{exact?:string[], reconstructed?:string[], unresolved?:string[], cosmetic?:string[]}} [extra]
 * @returns {string[]}  two comment lines
 */
export function statusHeader(status, extra = {}) {
  if (!status) return [];
  const exact = status.exact.map(brief).concat(extra.exact || []);
  let recon = status.reconstructed.map(brief).filter(Boolean).concat(extra.reconstructed || []);
  if (!recon.length && status.reconstructed.length) recon = ['layout only'];   // the one item with no brief form: indentation and line breaks
  const removed = status.protectionRemoved.map(brief).filter(Boolean).map((t) => `removed ${t}`);
  const unres = status.unresolved.map(brief).concat(extra.unresolved || []);
  const cos = status.cosmetic.map(brief).concat(extra.cosmetic || []);
  // nothing of any kind (plain code): one line that says so, instead of four "none"s
  if (![exact, recon, removed, unres, cos].some((l) => l.filter(Boolean).length) && !status.reconstructed.length) return [ascii(`-- ${status.summary}`)];
  return [
    `-- ${segment('Exact', exact)} | ${segment('Reconstructed', recon.concat(removed), 3 + removed.length)}`,
    `-- ${segment('Unresolved', unres, 2)} | ${segment('Cosmetic', cos, 2)}`,
  ].map(ascii);
}
