// The recovery report that travels with the recovered code.
//
// A result that is saved, copied or sent on loses the panel next to it, and a file that still holds a virtual machine looks, without a word, like
// any other file. When the recovery is not complete the output therefore begins with a short comment saying what it is, what was done, and what
// is left. It is made only from what the run measured (the detection, the steps with their outcomes, the confidence reasons and the adaptive
// engine's residuals), never from a guess about the original; and it is left off when nothing is left to say.
//
// The block is plain `--` comments between two fixed marker lines, so that running the result through QuickSilver again replaces it instead of
// stacking another one on top.

import { recoveryStatus, statusLines } from './provenance.js';

const START = '-- QuickSilver recovery report';
const END = '-- (end of report)';
const WIDTH = 108;

const LABEL = {
  high: 'RECOVERED',
  medium: 'MOSTLY RECOVERED, NOT FULLY VERIFIED',
  low: 'PARTIAL: obfuscation infrastructure remains',
  minimal: 'PARTIAL: obfuscation infrastructure remains',
  none: 'NOT RECOVERED',
};

/** Wrap one sentence to the comment width, continuation lines indented. */
function wrap(text, first, rest) {
  const words = String(text).replace(/\s+/g, ' ').trim().split(' ');
  const lines = [];
  let cur = first;
  for (const w of words) {
    if (cur.length + w.length + 1 > WIDTH && cur.trim().length > first.trim().length) { lines.push(cur); cur = rest; }
    cur += (cur.endsWith(' ') ? '' : ' ') + w;
  }
  lines.push(cur);
  return lines;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What the virtual machine's data holds, in the words of what was measured. It is a profile, not a lifted program, and the lines say so. */
function describeVm(vm) {
  const lines = [];
  const fns = vm.functions || [];
  const bits = [];
  if (fns.length) bits.push(`${plural(fns.length, 'function')} with ${plural(vm.instructionBytes, 'byte')} of instructions`);
  if (vm.constants) bits.push(`${plural(vm.constants.length, 'constant')} read${vm.hardened ? ' from the keyed function records' : ''}`);
  if (vm.lifted && vm.kind === 'ironbrikked') {
    const st = vm.stats || {};
    lines.push(...wrap(`Virtual machine (LuaXen IronBrikked), lifted back to source from its compressed bytecode (${plural(st.functions || 0, 'function')}, ${plural(st.instructions || 0, 'instruction')}, ${plural(st.constants || 0, 'constant')}). Names, comments and layout are not recovered; the instructions were read from the handlers the build carries and the decompiler rebuilt the control flow and expressions.`, '-- ', '--   '));
    return lines;
  }
  if (vm.lifted && vm.kind === 'fusgato') {
    const st = vm.stats || {};
    lines.push(...wrap(`Virtual machine (FusGato), lifted back to source from its bit-string program (${plural(st.functions || 0, 'function')}, ${plural(st.instructions || 0, 'instruction')}, ${plural(st.constants || 0, 'constant')}). Names, comments and layout are not recovered; every instruction was read from the handler the build wrote for it and the operands it decoded, and the control flow and expressions were rebuilt by the Lua 5.1 decompiler.`, '-- ', '--   '));
    return lines;
  }
  if (vm.lifted && vm.kind === 'azurevm') {
    const st = vm.stats || {};
    lines.push(...wrap(`Virtual machine (AzureVM), lifted back to source from its payload (${plural(st.functions || 0, 'function')}, ${plural(st.instructions || 0, 'instruction')}). The payload was decoded with the keys the script carries, every opcode was read off the handler template this build wrote for it (${st.decoyHandlers || 0} decoy handlers left aside), and the control flow and expressions were rebuilt by the Lua 5.1 decompiler. Names, comments and layout are not recovered.`, '-- ', '--   '));
    return lines;
  }
  if (vm.lifted && vm.kind === 'realobfuscator') {
    const st = vm.stats || {};
    lines.push(...wrap(`Virtual machine (RealObfuscator), lifted back to source from its function records (${plural(st.functions || 0, 'function')}, ${plural(st.instructions || 0, 'instruction')}). The records were decoded with the keys they carry and checked against their checksums, every opcode alias was read off the handler this build wrote for it, and the cells the VM keeps its locals in were turned back into locals. ${st.selfCheck === 'same' ? 'The rebuilt script ran in the sandbox like the original.' : 'The rebuilt script was not run against the original.'} Names, comments and layout are not recovered.`, '-- ', '--   '));
    return lines;
  }
  if (vm.lifted && vm.kind === 'moonveil21') {
    const st = vm.stats || {};
    lines.push(...wrap(`Virtual machine (MoonVeil 2.1.0), rebuilt from its program data (${plural(st.functions || 0, 'function')}, ${plural(st.instructions || 0, 'instruction')}). Every instruction was read through the handler its opcode selects in this build (${plural(st.handlers || 0, 'distinct handler')}), evaluated with the instruction's own fields, and the result was decompiled; the code MoonVeil left as plain Lua around the VM (${plural(st.natives || 0, 'native function')}) was joined back in. ${st.selfCheck === 'same' ? 'The rebuilt script ran in the sandbox like the original.' : 'The rebuilt script was not run against the original.'} Names, comments and layout are not recovered.`, '-- ', '--   '));
    return lines;
  }
  if (vm.lifted && vm.engine) {
    // Prompt XXIX: a program a server engine rebuilt (api/engine.js) and QuickSilver decompiled
    const st = vm.stats || {};
    if (vm.output === 'lua-source') lines.push(...wrap(`Virtual machine (${vm.label || vm.kind}), lifted to Lua by a server engine (${vm.engine}${vm.licence ? `; ${String(vm.licence).split(':')[0]}` : ''}) and cleaned by QuickSilver's passes. Names, comments and layout are not recovered: the VM keeps none.`, '-- ', '--   '));
    else lines.push(...wrap(`Virtual machine (${vm.label || vm.kind}), rebuilt by a server engine (${vm.engine}${vm.licence ? `; ${String(vm.licence).split(':')[0]}` : ''}) as Lua 5.1 bytecode (${plural(st.functions || 0, 'function')}, ${plural(st.instructions || 0, 'instruction')}, ${plural(st.constants || 0, 'constant')}) and decompiled by QuickSilver's own decompiler${st.undecompiled ? `; ${plural(st.undecompiled, 'function')} could not be decompiled and ${st.undecompiled === 1 ? 'is' : 'are'} marked in the output` : ''}. Names, comments and layout are not recovered: the VM keeps none.`, '-- ', '--   '));
    return lines;
  }
  if (vm.lifted && vm.kind === 'vault') {
    const st = vm.stats || {};
    lines.push(...wrap(`Virtual machine (Vault-Obf), lifted back to source from its payload (${plural(st.functions || 0, 'function')} of ${plural(st.payloadPrototypes || 0, 'prototype')} in the payload; the rest are decoys nothing calls). The payload was decoded with the parameters it carries and every opcode was read off the handler this build wrote for it (${st.dispatch || 'dispatch'}). Names, comments and layout are not recovered.`, '-- ', '--   '));
    return lines;
  }
  if (vm.lifted && vm.kind === 'ironbrew1') {
    const st = vm.stats || {};
    const kids = (st.childProtos || []).length;
    const nested = st.nestedLifted || 0;
    lines.push(...wrap(`Virtual machine (IronBrew 1 style), ${nested ? `main function and ${plural(nested, 'nested function')}` : 'main function'} lifted back to source from its own decoded data (${plural(st.lifted || 0, 'instruction')} of ${st.instructions || 0}, ${plural(st.handlers || 0, 'handler')}, ${plural(st.constants || 0, 'constant')}): the dispatcher and the roles of its names were read from the code, and the file's own decoder was replayed in the sandbox for every instruction without running any handler. ${kids ? `${plural(kids, 'nested function')} ${kids === 1 ? 'is' : 'are'} decrypted only when ${kids === 1 ? 'its' : 'their'} CLOSURE runs and ${kids === 1 ? 'is' : 'are'} not recovered.` : nested ? '' : 'No nested function is referenced.'} Local names are not in the bytecode and are inferred.`, '-- ', '--   '));
    return lines;
  }
  if (vm.lifted && vm.kind === 'zartha') {
    const st = vm.stats || {};
    lines.push(...wrap(`Virtual machine (Zartha), lifted back to source from its bytecode (${plural(st.functions || 0, 'function')}, ${plural(st.instructions || 0, 'instruction')}, ${plural(st.constants || 0, 'constant')}). Names, comments and layout are not recovered; the control flow and the expressions were rebuilt by the Lua 5.1 decompiler from the instruction each piece of the generated interpreter stands for. The marker and the anti-tamper block the generator adds are removed.`, '-- ', '--   '));
    return lines;
  }
  if (vm.lifted) {
    lines.push(...wrap(`Virtual machine, lifted back to source from its bytecode (${bits.join('; ')}). Names and layout are not recovered; the control flow and the expressions were rebuilt by the Lua 5.1 decompiler from the instructions this build's own interpreter defines.`, '-- ', '--   '));
    return lines;
  }
  lines.push(...wrap(`Virtual machine, NOT lifted back to source (profile of its data${vm.hardened ? ', hardened build' : ''}): ${bits.join('; ') || 'the data was found'}. Control flow, locals and expressions are not recovered.`, '-- ', '--   '));
  const shown = (vm.strings || []).filter((x) => x.length >= 3).slice(0, 8).map((x) => JSON.stringify(x.length > 40 ? `${x.slice(0, 37)}...` : x));
  if (shown.length) lines.push(...wrap(`Constants it uses: ${shown.join(', ')}.`, '--   ', '--     '));
  if (vm.note) lines.push(...wrap(vm.note, '--   ', '--     '));
  return lines;
}

/**
 * @param {{detection: object, steps: object[], confidence: object, adaptive: object|null, vm?: object|null}} run
 * @returns {{show: boolean, label: string, level: string, lines: string[], unresolved: object[], applied: object[], notApplied: object[]}}
 */
export function buildReport({ detection, steps, confidence, adaptive, vm = null }) {
  const level = confidence.level || 'none';
  const unresolved = [];
  for (const r of confidence.reasons || []) if (r.effect < 0) unresolved.push({ source: 'confidence', text: r.text });
  if (adaptive && adaptive.residual) {
    // A program that another reader rebuilt (the VM lifter) was only looked at by the structure reader, and what it lists there is what the
    // program does (it loads code, it has a condition that is always false), not obfuscation left over. Only a leftover interpreter or payload counts.
    const leftovers = adaptive.observeOnly ? new Set(['interpreter', 'payload']) : null;
    const seen = new Map();
    for (const x of adaptive.residual) {
      if (!(x.weight > 0) || (leftovers && !leftovers.has(x.kind))) continue;
      const text = `${x.label ? `${x.label}: ` : ''}${x.reason}`;
      const key = `${x.kind}|${text}`;
      if (seen.has(key)) { seen.get(key).count++; continue; }
      const item = { source: 'structure', kind: x.kind, line: x.line, text, count: 1 };
      seen.set(key, item);
      unresolved.push(item);
    }
    for (const u of unresolved) if (u.count > 1) u.text += ` (${u.count} places, first at line ${u.line})`;
  }
  const remote = adaptive && adaptive.residual ? adaptive.residual.filter((x) => x.kind === 'remote-loader') : [];
  const checks = (confidence.reasons || []).filter((r) => r.effect === 0).map((r) => r.text);

  const applied = steps.filter((s) => s.status === 'applied' && s.changed > 0).map((s) => ({ id: s.id, label: s.label, changed: s.changed, ...(s.detail && s.detail.cosmetic ? { detail: { cosmetic: true, removed: s.detail.removed || [], keptTotal: s.detail.keptTotal || 0 } } : {}) }));
  const notApplied = steps
    .filter((s) => s.status === 'skipped' || s.status === 'failed')
    .map((s) => ({ id: s.id, label: s.label, status: s.status, why: s.detail && typeof s.detail === 'string' ? s.detail : s.error || '' }));

  const show = level !== 'high' || unresolved.length > 0 || !!vm;
  const families = (detection.families || []).filter((f) => f.confidence >= 0.5);

  const lines = [START];
  // OMEGA-NEXUS: a Junkie script whose protected loader was recognised holds the creator's loader code only; the program is delivered by the
  // service at run time. The confidence measures how well the file's own code was rebuilt, so the headline says what the file lacks instead.
  const junkieProgramAbsent = steps.some((s) => s.id === 'junkie.protected-loader' && s.status === 'applied' && s.detail && s.detail.programInFile === false);
  const remoteOnly = junkieProgramAbsent || (detection.classes || []).some((c) => c.id === 'remote-loader' || c.id === 'cached-remote-loader');
  lines.push(...wrap(`Result: ${remoteOnly ? 'THE PROGRAM IS NOT IN THIS FILE' : (LABEL[level] || LABEL.none)} (confidence ${level}, ${Number(confidence.score || 0).toFixed(2)}). This is a reconstruction, not the original source: names, comments and layout are not recovered.`, '-- ', '--   '));
  if (families.length) {
    // Prompt XXIX: a family known only from its banner is said to be so; the banner is text the file's owner can write or remove
    const fname = (f) => `${f.name}${f.version && !String(f.name).endsWith(f.version) ? ` ${f.version}` : ''}`;
    const structural = families.filter((f) => !f.evidence || f.evidence.some((e) => e.kind && e.kind !== 'banner'));
    const bannerOnly = families.filter((f) => !structural.includes(f));
    if (structural.length) lines.push(...wrap(`Recognised from the structure of the code (a header comment is not taken as proof): ${structural.map(fname).join(', ')}.`, '-- ', '--   '));
    if (bannerOnly.length) lines.push(...wrap(`Recognised from its banner only (text the file's owner can write or remove; nothing in the structure was checked): ${bannerOnly.map(fname).join(', ')}.`, '-- ', '--   '));
  }
  else if ((detection.classes || []).length && !['plain-script', 'known-tool'].includes(detection.classes[0].id)) {
    // no rule knows the tool: say what the script is made of, and what that means for what could be recovered
    const c = detection.classes[0];
    lines.push(...wrap(`No known tool matches; by what it is made of this is ${c.label}.${c.note ? ` ${c.note}` : ''}`, '-- ', '--   '));
    for (const e of (c.evidence || []).slice(0, 4)) lines.push(...wrap(`* ${e}`, '--   ', '--     '));
  }
  // cosmetic cleanup (branding, banners, no-op boilerplate) is not reconstruction: it is reported on its own line, and not counted as done work
  const cosmetic = applied.filter((s) => s.detail && s.detail.cosmetic);
  const reconstruction = applied.filter((s) => !cosmetic.includes(s));
  if (reconstruction.length) {
    lines.push(...wrap(`Done: ${reconstruction.slice(0, 8).map((s) => `${s.id} (${s.changed})`).join(', ')}${reconstruction.length > 8 ? `, and ${reconstruction.length - 8} more` : ''}.`, '-- ', '--   '));
  }
  for (const s of cosmetic) {
    const removed = (s.detail.removed || []);
    const kinds = [...new Set(removed.map((x) => x.kind))];
    lines.push(...wrap(`Cosmetic cleanup, no program logic changed (${s.id}): removed ${removed.length} item(s) of branding or no-op boilerplate (${kinds.join(', ')}).${s.detail.keptTotal ? ` Kept ${s.detail.keptTotal} item(s) that mention it but are executable or the author's own text.` : ''} The list is in the report.`, '-- ', '--   '));
  }
  if (notApplied.length) {
    lines.push(...wrap(`Not done: ${notApplied.slice(0, 5).map((s) => `${s.id}${s.why ? ` (${String(s.why).slice(0, 80)})` : ''}`).join('; ')}.`, '-- ', '--   '));
  }
  // Prompt XXX: a step whose round was undone because it changed what the lifted program does is said, even when its other rounds applied
  const undone = steps.filter((s) => s.undone && s.status !== 'failed');
  if (undone.length) lines.push(...wrap(`Undone: ${undone.map((s) => `${s.id} (${s.undone} round${s.undone > 1 ? 's' : ''}: it changed what the lifted program does, checked against the VM's own bytecode)`).join('; ')}.`, '-- ', '--   '));
  if (vm) lines.push(...describeVm(vm));
  // where each part of the output came from: exact from the file, chosen by QuickSilver, or taken out because the obfuscator added it
  const status = recoveryStatus({ steps, vm, report: { unresolved }, detection });
  lines.push(...statusLines(status, wrap));
  if (unresolved.length) {
    lines.push('-- Left unresolved:');
    for (const u of unresolved.slice(0, 6)) lines.push(...wrap(`* ${u.text}`, '--   ', '--     '));
    if (unresolved.length > 6) lines.push(`--   * and ${plural(unresolved.length - 6, 'more item')}.`);
  }
  if (remote.length) {
    lines.push(...wrap(`Fetched when the script runs, so not in this file: ${plural(remote.length, 'loadstring of a network request', 'loadstrings of network requests')}.`, '-- ', '--   '));
  }
  for (const c of checks.slice(0, 3)) lines.push(...wrap(`Check: ${c}`, '-- ', '--   '));
  lines.push(END);

  return { show, label: LABEL[level] || LABEL.none, level, lines, unresolved, applied, notApplied, status };
}

/** The output with the report in front of it (or as it was, when there is nothing to report). */
export function annotate(output, report) {
  return report.show ? `${report.lines.join('\n')}\n\n${output}` : output;
}

/** A report an earlier run put in front of the text, taken off so that it is replaced and not repeated. */
export function stripReport(text) {
  if (!text.startsWith(START)) return text;
  const end = text.indexOf(`\n${END}`);
  if (end < 0) return text;
  return text.slice(end + END.length + 1).replace(/^\n+/, '');
}
