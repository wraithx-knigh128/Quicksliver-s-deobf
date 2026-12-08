// Renderers for the report-style tabs and the inspector. They take engine results and return DOM nodes;
// everything that comes from the script itself is inserted as text.

import { h, pct, fmtBytes, fmtMs } from './dom.js';

export const STATUS_LABEL = { supported: 'Supported', partial: 'Partially supported', experimental: 'Experimental', unsupported: 'Unsupported' };
const STATUS_BADGE = { supported: 'ok', partial: 'warn', experimental: 'info', unsupported: 'bad' };
export const statusBadge = (s) => h('span.badge.' + STATUS_BADGE[s], STATUS_LABEL[s] || s);

export const levelBadge = (level) => h('span.badge.' + ({ high: 'ok', medium: 'warn', low: 'bad', minimal: 'bad', none: 'bad' }[level] || ''), level);

export function meter(x) { return h('div.meter', h('i', { style: { width: `${Math.round(x * 100)}%` } })); }

export const section = (title, body, aside) => h('section.section', h('h3', h('span', title), aside || null), h('div.body', body));
export const kv = (rows) => h('dl.kv', rows.filter(Boolean).flatMap(([k, v]) => [h('dt', k), h('dd', v == null ? '—' : v)]));
export const note = (kind, text) => h('p.note' + (kind ? '.' + kind : ''), text);

// ---- detection -------------------------------------------------------------------------------------------------------

const EVIDENCE_NOTE = {
  source: 'Signatures verified against the tool’s own output.',
  banner: 'Based on a banner or header only; the real structure was not available.',
  none: 'No public signature exists; this is a generic heuristic.',
};

const CLAIM_TEXT = {
  supported: ['ok', 'Reconstruction verified'],
  partial: ['warn', 'Reconstruction partly verified'],
  experimental: ['warn', 'Reconstruction exists; below the verification gates'],
  'identification-only': ['info', 'Recognised only: no verified reconstruction'],
  unknown: ['', 'Not profiled'],
};
const STAGE_TEXT = { 'researched': 'researched', 'identified': 'identified', 'traced': 'traced', 'internally-tested': 'internally tested', 'real-output-verified': 'verified on real tool output', 'authorized-sample-verified': 'verified on authorised samples' };

/** Which system, which version, on what evidence, and what may be claimed. `ident` is the result of the `identify` operation. */
export function identificationSection(ident) {
  if (!ident) return null;
  if (!ident.systems.length) return section('System and version', note('', (ident.notes && ident.notes[0]) || 'No known system was identified.'));
  return section('System and version', [
    ...ident.systems.map((sys) => h('div', { style: { marginBottom: '10px' } }, [
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'baseline' } }, h('b', sys.name), h('span.faint.mono', sys.basis), h('span', { style: { flex: 1 } }), h('span.mono', pct(sys.confidence))),
      sys.evidence.length ? h('ul', { style: { margin: '2px 0', paddingLeft: '16px' } }, sys.evidence.map((e) => h('li', { style: { border: 0, padding: '1px 0' } }, e))) : null,
      sys.version ? kv([
        ['Version', sys.version.claimed ? `${sys.version.claimed} claimed${sys.version.generation ? `, generation ${sys.version.generation}` : ''}` : sys.version.generation ? `generation ${sys.version.generation}` : sys.version.candidates && sys.version.candidates.length ? `one of: ${sys.version.candidates.join(', ')}` : 'cannot be estimated'],
        ['Version confidence', `${pct(sys.version.confidence)} (${sys.version.basis})`],
      ]) : null,
      sys.version ? h('ul.list', sys.version.caveats.map((c) => h('li', { class: 'dim' }, c))) : null,
      sys.profile ? h('div', [
        h('span.badge.' + CLAIM_TEXT[sys.profile.claim.claim][0], CLAIM_TEXT[sys.profile.claim.claim][1]), ' ',
        h('span.badge', STAGE_TEXT[sys.profile.status] || sys.profile.status),
        h('div.dim', { style: { marginTop: '4px' } }, sys.profile.claim.why),
        sys.profile.limitations.length ? h('ul', { style: { margin: '4px 0 0', paddingLeft: '16px' } }, sys.profile.limitations.map((l) => h('li', { style: { border: 0, padding: '1px 0' } }, l))) : null,
      ]) : null,
    ])),
    note('', 'Recognising a system is not reconstructing it. "Reconstruction verified" appears only when the engine\'s output for that system was checked to behave like the original on a reference Lua runtime; see the Research tab.'),
  ]);
}

export function detectionView(det, compat, ident = null) {
  const wrap = h('div.pane-body', { style: { padding: '0' } });
  if (!det) return wrap;
  const fams = det.families.filter((f) => f.confidence >= 0.2);
  const idSection = identificationSection(ident);
  if (idSection) wrap.append(idSection);
  wrap.append(section('Obfuscator', [
    fams.length ? h('ul.list', fams.map((f) => {
      const c = compat && compat.get(f.id);
      return h('li', [
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'baseline' } },
          h('b', f.name), f.version ? h('span.dim.mono', f.version) : null, h('span.grow', { style: { flex: 1 } }),
          h('span.mono', pct(f.confidence)), c ? statusBadge(c.status) : null),
        meter(f.confidence),
        h('div.dim', { style: { marginTop: '4px' } }, EVIDENCE_NOTE[f.evidenceLevel] || ''),
        h('ul', { style: { margin: '4px 0 0', paddingLeft: '16px' } }, f.evidence.map((e) => h('li', { style: { border: 0, padding: '1px 0' } },
          e.text, ' ', h('span.faint.mono', `[${e.rule}]`), e.unrecoverable ? h('span.badge.bad', { style: { marginLeft: '6px' } }, 'not recoverable') : null))),
      ]);
    })) : note('ok', 'No known obfuscator signature matched. Structural traits below still apply.'),
  ]));
  wrap.append(section('Language', kv([
    ['Dialect', `${det.dialect.label}  (${pct(det.dialect.confidence)})`],
    ['Also valid as', det.dialect.compatible.filter((d) => d.id !== det.dialect.id).map((d) => d.label).join(', ') || '—'],
    ['Syntax', det.parsed ? 'parses' : `does not parse: ${det.parseError ? `${det.parseError.line}:${det.parseError.col} ${det.parseError.message}` : ''}`],
  ]), null));
  if (det.dialect.evidence.length) wrap.lastChild.querySelector('.body').append(h('ul', { style: { margin: '6px 0 0', paddingLeft: '16px' } }, det.dialect.evidence.map((e) => h('li', e))));
  wrap.append(section('Traits', det.traits.length
    ? h('ul.list', det.traits.map((t) => h('li', [h('span.mono.dim', t.id), '  ', t.text])))
    : note('', 'No structural traits of obfuscation were found.')));
  if (det.bytecode) {
    wrap.append(section('Compiled chunk', [
      kv([['Format', det.bytecode.format], ['Version', det.bytecode.version], ['Offset', det.bytecode.offset != null ? String(det.bytecode.offset) : null]]),
      note('warn', 'A compiled Lua chunk is not source. QuickSilver reports what it can see of it but cannot turn it back into source.'),
    ]));
  }
  const m = det.metrics || {};
  wrap.append(section('Measurements', kv([
    ['Size', fmtBytes(m.bytes || 0)],
    ['Lines', String(m.lines ?? '')],
    ['AST nodes', String(m.nodes ?? '')],
    ['Machine names', m.mangledRatio != null ? pct(m.mangledRatio) : null],
    ['Longest string', m.longestString != null ? `${m.longestString} chars` : null],
    ['VM score', m.vm ? String(m.vm.score) : null],
  ])));
  if (m.vm && m.vm.reasons && m.vm.reasons.length) wrap.lastChild.querySelector('.body').append(h('ul', { style: { margin: '6px 0 0', paddingLeft: '16px' } }, m.vm.reasons.map((r) => h('li', r))));
  return wrap;
}

// ---- analysis ----------------------------------------------------------------------------------------------------------

export function analysisView(rep) {
  const wrap = h('div.pane-body', { style: { padding: '0' } });
  if (!rep.ok) {
    wrap.append(section('Analysis', note('bad', `The script does not parse (${rep.error.line}:${rep.error.col} ${rep.error.message}), so there is no syntax tree to analyse. Detection still ran; use Beautify for a layout-only repair.`)));
    return wrap;
  }
  const s = rep.summary;
  wrap.append(section('Summary', kv([
    ['Size', `${fmtBytes(s.bytes)}, ${s.lines} lines`],
    ['Dialect', s.dialect],
    ['Functions', String(s.functions)],
    ['Locals / globals', `${s.locals} / ${s.globals}`],
    ['Max nesting', String(s.maxNesting)],
    ['String literals', String(s.strings)],
    ['AST nodes', String(s.nodes)],
  ])));
  const structure = structureSection(rep.structure, { onGoto: rep.onGoto });
  if (structure) wrap.append(structure);
  if (rep.indicators.length) {
    wrap.append(section('Indicators', h('ul.list', rep.indicators.map((i) => h('li', [
      h('span.badge.' + ({ high: 'bad', medium: 'warn', info: 'info' }[i.severity] || ''), i.severity), ' ', i.text])))));
    wrap.lastChild.querySelector('.body').append(note('', 'Indicators say what the code is able to do, not what it does. Nothing was run.'));
  }
  const list = (title, items, render = (x) => x) => items.length && section(title, h('ul.list.mono', items.map((x) => h('li', render(x)))), h('span.faint.mono', String(items.length)));
  [
    list('Webhooks', rep.webhooks),
    list('URLs', rep.urls),
    list('IP addresses', rep.ips),
  ].forEach((x) => x && wrap.append(x));
  if (rep.apiUse.length) wrap.append(section('API use', h('ul.list', rep.apiUse.map((g) => h('li', [h('b', g.label), '  ', h('span.mono.dim', g.names.join(', '))])))));
  if (rep.calls.length) wrap.append(section('Most called', h('ul.list.mono', rep.calls.map((c) => h('li', [c.name, h('span.faint', `  ×${c.count}`)])))));
  if (rep.globals.length) wrap.append(section('Globals touched', h('ul.list.mono', rep.globals.slice(0, 40).map((g) => h('li', [g.name, h('span.faint', `  read ${g.reads}, written ${g.writes}`)])))));
  if (rep.strings.length) wrap.append(section('Notable strings', h('ul.list.mono', rep.strings.slice(0, 80).map((x) => h('li', { style: { overflowWrap: 'anywhere' } }, JSON.stringify(x).slice(0, 200)))), h('span.faint.mono', String(rep.strings.length))));
  if (rep.functions.length) {
    wrap.append(section('Functions', h('ul.list.mono', rep.functions.slice(0, 60).map((f) =>
      h('li', `line ${f.line || '?'}  ${f.params} param${f.params === 1 ? '' : 's'}${f.vararg ? ' + ...' : ''}  ${f.statements} stmt`)))));
  }
  return wrap;
}

// ---- structure: what the shape of the code says -----------------------------------------------------------------------------

export const KIND_LABEL = {
  dispatcher: 'Flattened control flow',
  'opaque-predicate': 'Opaque predicates',
  'call-proxy': 'Call proxies',
  'constant-table': 'Constant tables',
  'string-decoder': 'String decoders',
  'dynamic-code': 'Code loaded at run time',
  interpreter: 'Virtual machine',
  payload: 'Encoded payload',
};
const kindLabel = (k) => KIND_LABEL[k] || k;
const OUTCOME = { accepted: ['ok', 'kept'], rejected: ['bad', 'undone'], noop: ['', 'nothing to do'], failed: ['bad', 'failed'], skipped: ['', 'skipped'] };

const lineLink = (line, onGoto) => (line && onGoto ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); onGoto(line); } }, `line ${line}`) : line ? `line ${line}` : null);

/** The Analyze tab: what the structure of the code shows, read without changing anything. */
export function structureSection(st, { onGoto } = {}) {
  if (!st) return null;
  if (!st.findings.length) return section('Structure', note('ok', 'No disguised control flow, string decoders, call proxies or opaque conditions were found in the shape of the code.'));
  const byKind = new Map();
  for (const f of st.findings) { if (!byKind.has(f.kind)) byKind.set(f.kind, []); byKind.get(f.kind).push(f); }
  return section('Structure', [
    note('', 'Read from the shape of the code, not from any list of obfuscators. Nothing was run and nothing was changed.'),
    ...[...byKind].map(([kind, list]) => h('div', { style: { marginTop: '8px' } }, [
      h('b', `${kindLabel(kind)} `), h('span.faint.mono', `×${list.length}`),
      h('ul.list', list.slice(0, 12).map((f) => h('li', [
        f.label, ' ', lineLink(f.line, onGoto) ? h('span.faint', ['(', lineLink(f.line, onGoto), ')']) : null,
        h('ul', { style: { margin: '2px 0 0', paddingLeft: '16px' } }, f.evidence.map((e) => h('li', { style: { border: 0, padding: '1px 0' } }, e))),
        f.residual ? h('div.dim', { style: { marginTop: '2px' } }, f.residual) : null,
      ]))),
      list.length > 12 ? h('div.faint', `and ${list.length - 12} more`) : null,
    ])),
  ], h('span.faint.mono', `opacity ${st.score}`));
}

/** A virtual machine that was read but not lifted: what its data holds. A profile, never a recovery, and the section says so. */
export function vmSummary(vm) {
  if (!vm) return [];
  const strings = (vm.strings || []).filter((x) => x.length >= 3);
  return [section('Virtual machine (not lifted)', [
    note('warn', 'The program is bytecode for an interpreter generated into the script. It was not turned back into source: control flow, locals and expressions are not recovered. This is what its data holds.'),
    kv([
      ['Functions', vm.functions && vm.functions.length ? String(vm.functions.length) : null],
      ['Bytes of instructions', vm.instructionBytes ? String(vm.instructionBytes) : null],
      ['Constants read', vm.constants ? `${vm.constants.length}${vm.hardened ? ' (hardened build: opened record by record)' : ''}` : 'none'],
    ]),
    strings.length ? h('details', [
      h('summary', `Strings the program uses (${strings.length})`),
      h('ul.list', strings.slice(0, 80).map((x) => h('li.mono', JSON.stringify(x.length > 120 ? `${x.slice(0, 117)}...` : x)))),
    ]) : null,
    vm.note ? note('', vm.note) : null,
  ], h('span.faint.mono', 'profile'))];
}

/** The inspector, after a recovery: what the adaptive engine saw, did and left, and the behaviour check. */
export function adaptiveSummary(ad, { onGoto, onVerify, verify, canVerify } = {}) {
  if (!ad || !ad.ran) return [];
  const out = [];
  const kept = ad.decisions.filter((d) => d.outcome === 'accepted' && !d.strategy.startsWith('cleanup.')).length;
  if (!ad.hypotheses.length) {
    out.push(section('Structure', [note('ok', 'No disguised control flow, string decoders, call proxies or opaque conditions were left for the structure reader to handle.')]));
  } else {
    out.push(section('Structure read', [
      kv([
        ['Disguise left', h('span', [`${ad.score.before} \u2192 ${ad.score.after}`, ' ', ad.score.after === 0 ? h('span.badge.ok', 'none') : h('span.badge.warn', 'some')])],
        ['Strategies kept', `${kept} of ${new Set(ad.decisions.filter((d) => !d.strategy.startsWith('cleanup.')).map((d) => d.strategy)).size} tried`],
        ['Time', fmtMs(ad.ms)],
      ]),
      h('table.steps', h('tbody', ad.kinds.map((k) => h('tr', [
        h('td', kindLabel(k.kind)),
        h('td', `${k.resolved} of ${k.found} resolved`),
      ])))),
      h('details', { style: { marginTop: '8px' } }, [
        h('summary', 'What it saw'),
        h('ul.list', ad.hypotheses.slice(0, 40).map((f) => h('li', [
          f.label, ' ', lineLink(f.line, onGoto) ? h('span.faint', ['(', lineLink(f.line, onGoto), ')']) : null,
          h('ul', { style: { margin: '2px 0 0', paddingLeft: '16px' } }, f.evidence.map((e) => h('li', { style: { border: 0, padding: '1px 0' } }, e))),
        ]))),
      ]),
      h('details', [
        h('summary', 'What it did'),
        h('table.steps', h('tbody', ad.decisions.filter((d) => d.outcome !== 'noop').map((d) => h('tr', [
          h('td', [d.title, d.note ? h('div.faint', d.note) : null]),
          h('td', [h('span.badge' + (OUTCOME[d.outcome][0] ? '.' + OUTCOME[d.outcome][0] : ''), OUTCOME[d.outcome][1]), d.outcome === 'accepted' && d.changed ? h('span.faint', ` \u00d7${d.changed}`) : null]),
        ])))),
      ]),
    ], h('span.faint.mono', 'adaptive')));
  }
  if (ad.residual.length) {
    out.push(section('Left as it was', [
      note('warn', 'The structure reader found these and could not take them apart. The output still contains them.'),
      h('ul.list', ad.residual.slice(0, 30).map((r) => h('li', [
        h('b', kindLabel(r.kind)), ' ', lineLink(r.line, onGoto) ? h('span.faint', ['(', lineLink(r.line, onGoto), ')']) : null,
        h('div', r.label),
        h('div.dim', r.reason),
      ]))),
    ], h('span.faint.mono', String(ad.residual.length))));
  }
  if (ad.blocked && ad.blocked.some((b) => b.why === 'sandbox')) {
    out.push(section('Needs the sandbox', [note('info', 'Some of the disguise can only be removed by running the script\u2019s own decoder functions in the sandbox. Switch it on in Settings and recover again.')]));
  }
  if (canVerify) {
    out.push(section('Check the behaviour', [
      h('p.note', 'Runs the original and the recovered program in the sandbox and compares what each one does: calls, properties set, printed output, how it ends. Equal runs are evidence, not proof.'),
      verify && verify.running ? h('p.note.info', 'Running both programs\u2026') : h('button.btn.small.outline', { type: 'button', onclick: onVerify }, verify && verify.result ? 'Check again' : 'Run both and compare\u2026'),
      verify && verify.error ? h('p.note.bad', verify.error) : null,
      verify && verify.result ? verifyResult(verify.result) : null,
    ]));
  }
  return out;
}

function verifyResult(v) {
  const kind = v.verdict === 'identical' ? 'ok' : v.verdict === 'different' ? 'bad' : 'warn';
  return h('div', { style: { marginTop: '8px' } }, [
    h('p.note.' + kind, [h('b', v.verdict === 'identical' ? 'Same behaviour. ' : v.verdict === 'different' ? 'Different behaviour. ' : 'Inconclusive. '), v.summary]),
    v.difference ? kv([
      ['First difference', v.difference.index >= 0 ? `event ${v.difference.index + 1}` : 'at the end'],
      ['Original', h('span.mono', v.difference.original)],
      ['Recovered', h('span.mono', v.difference.recovered)],
    ]) : null,
    ...v.notes.map((n) => h('p.note', n)),
    h('p.faint', `Original: ${v.original.events} events, ${v.original.status}. Recovered: ${v.recovered.events} events, ${v.recovered.status}. ${fmtMs(v.ms)}.`),
  ]);
}

// ---- inspector: what happened in the last run ------------------------------------------------------------------------------

const CLAIM_BADGE = { verified: ['ok', 'verified'], inferred: ['info', 'inferred'], unresolved: ['warn', 'unresolved'], inconsistent: ['bad', 'check failed'] };

/** The NEXUS panel: what was checked, what was concluded, what is not settled. Text from the script is only ever inserted as text. */
export function nexusSummary(nx, { onGoto } = {}) {
  if (!nx) return [];
  const out = [];
  if (nx.fallback) {
    out.push(section('NEXUS', [note('warn', `NEXUS could not finish (${nx.reason}), so the plain recovery result is shown.`)]));
    return out;
  }
  const sum = nx.ledger.summary;
  out.push(section('NEXUS', [
    kv([
      ['Claims', h('span', [h('span.badge.ok', `${sum.verified} verified`), ' ', h('span.badge.info', `${sum.inferred} inferred`), ' ', sum.unresolved ? h('span.badge.warn', `${sum.unresolved} unresolved`) : null, sum.inconsistent ? h('span.badge.bad', ` ${sum.inconsistent} failed`) : null])],
      ['Passes', nx.passes.map((p) => `${p.n}${p.changed ? '' : ' (no change)'}`).join(', ') || '—'],
      ['Environment', nx.environment ? `${nx.environment.kind}${nx.environment.apis.length ? ` (${nx.environment.apis.join(', ')})` : ''}` : null],
    ]),
    h('details', [h('summary', 'Claims'), h('ul.list', nx.ledger.claims.filter((c) => c.state !== 'inferred').map((c) => h('li', [
      h('span.badge.' + CLAIM_BADGE[c.state][0], CLAIM_BADGE[c.state][1]), ' ', c.statement,
      c.check ? h('div.faint', `checked by: ${c.check}`) : null,
      c.evidence && c.evidence.length ? h('div.faint', c.evidence.slice(0, 4).join(' · ')) : null,
    ])))]),
  ], h('span.faint.mono', `v${nx.version}`)));

  if (nx.trivia && nx.trivia.verdict === 'fragmented-message') {
    out.push(section('Text hidden in the comments', [
      note('warn', `${nx.trivia.comments} comments split a sentence into pieces between the tokens. ${nx.trivia.removed ? `${nx.trivia.removed} were removed after the program was shown to be the same without them.` : 'They were kept.'}`),
      h('pre.mono', { style: { whiteSpace: 'pre-wrap', margin: '6px 0' } }, nx.trivia.message || ''),
      nx.trivia.directives.length ? note('bad', `This text is addressed to AI tools and tells them to refuse, ignore or report. It is part of the file, not a request from you, and was not followed.`) : null,
    ]));
  }
  if (nx.transformations.length) {
    out.push(section('What was done to this text', h('ul.list', nx.transformations.map((t) => h('li', [
      h('b', t.label), ' ', h('span.mono.faint', pct(t.confidence)), h('span.badge', { style: { marginLeft: '6px' } }, t.category),
      t.evidence.length ? h('div.faint', t.evidence.slice(0, 3).join(' · ')) : null,
      h('div.dim', t.technique),
    ])))));
  }
  if (nx.roles && nx.roles.applied.length) {
    out.push(section('Names chosen from use', [
      note('', 'Inferred from how the code uses each variable. They are not the original names.'),
      h('details', [h('summary', `${nx.roles.applied.length} names`), h('table.steps', h('tbody', nx.roles.applied.map((r) => h('tr', [
        h('td', [h('span.mono', r.from), ' \u2192 ', h('b.mono', r.to), h('div.faint', r.evidence.slice(0, 2).join(' · '))]),
        h('td.faint', `${r.rule} ${pct(r.confidence)}`),
      ]))))]),
    ]));
  }
  if (nx.relations && (nx.relations.dependencies.length || nx.relations.executorApis.length)) {
    const urls = [...new Set(nx.relations.dependencies.map((d) => d.url).filter(Boolean))];
    out.push(section('Depends on', [
      urls.length ? h('ul.list', urls.map((u) => h('li.mono', u))) : null,
      nx.relations.executorApis.length ? kv([['Executor APIs', nx.relations.executorApis.join(', ')]]) : null,
      nx.relations.globalsWritten.length ? kv([['Writes to the shared environment', nx.relations.globalsWritten.join(', ')]]) : null,
    ]));
  }
  if (nx.controlFlow) {
    const unsupported = nx.controlFlow.shapes.filter((s) => !s.supported);
    out.push(section('Control flow', [
      kv([['Functions', String(nx.controlFlow.totals.functions)], ['Loops', String(nx.controlFlow.totals.loops)], ['Total complexity', String(nx.controlFlow.totals.complexity)], ['Deepest nesting', String(nx.controlFlow.totals.maxDepth)]]),
      unsupported.length ? h('ul.list', unsupported.map((s) => h('li', [h('span.badge.warn', 'not rebuilt'), ' ', s.kind, ' ', s.line && onGoto ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); onGoto(s.line); } }, `line ${s.line}`) : null, h('div.dim', s.note)]))) : null,
    ]));
  }
  if (nx.needs.length) {
    out.push(section('Would help', h('ul.list', nx.needs.map((n) => h('li', [h('b', n.need), ' ', n.why, n.items && n.items.length ? h('div.faint.mono', n.items.join(' · ')) : null])))));
  }
  out.push(section('Stages', h('table.steps', h('tbody', nx.stages.map((st) => h('tr', [
    h('td', { class: `s-${st.status === 'done' ? 'applied' : st.status}` }, st.title, st.error ? h('div.dim', st.error) : null),
    h('td.faint', fmtMs(st.ms)),
  ]))))));
  return out;
}

/** Badge style for each outcome class (src/validate/outcome.js). */
export const OUTCOME_BADGE = { validated: 'ok', 'syntax-valid-unverified': 'info', partial: 'warn', 'not-deobfuscated': 'bad', 'payload-unavailable': 'bad', 'authorization-unavailable': 'bad', 'unsupported-format': 'bad', 'invalid-input': 'bad' };

/** The evidence-based result: the class, what was established, what is missing — and the behaviour step when it is still open. */
export function outcomeSection(o, { onVerify, verify, canVerify } = {}) {
  if (!o) return null;
  const open = o.outcome === 'syntax-valid-unverified' || (o.outcome === 'partial' && !(verify && verify.result));
  return section('Outcome', [
    h('p', h('span.badge.' + (OUTCOME_BADGE[o.outcome] || 'plain'), o.label)),
    o.met.length ? h('ul.list', o.met.map((m) => h('li', [h('span.mono.faint', '\u2713 '), m]))) : null,
    o.reasons.length ? h('ul.list', o.reasons.map((m) => h('li', [h('span.mono.faint', '\u2717 '), m]))) : null,
    o.notes && o.notes.length ? o.notes.map((m) => note('info', m)) : null,
    canVerify && open && !(verify && verify.running) && !(verify && verify.result) ? h('button.btn.small.outline', { type: 'button', onclick: onVerify }, 'Compare behaviour\u2026') : null,
    verify && verify.running ? h('p.note.info', 'Running both programs\u2026') : null,
    note('', 'Only a behaviour comparison makes a result "validated": a parsing, readable output with a high confidence is "syntax-valid but behaviourally unverified" until it has been run next to the program it came from.'),
  ]);
}

export function recoverySummary(r, helpers = {}) {
  const out = [];
  if (!r) return out;
  if (helpers.outcome) out.push(outcomeSection(helpers.outcome, { ...helpers, canVerify: helpers.canVerify && r.output != null }));
  if (!r.ok && r.stage === 'parse') {
    out.push(section('Recovery', [note('bad', `The input does not parse: ${r.error.line}:${r.error.col} ${r.error.message}. Recovery works on a syntax tree, so nothing was changed. Beautify can still repair the layout.`)]));
    return out;
  }
  const c = r.confidence;
  out.push(section('Result', [
    kv([
      ['Confidence', c ? h('span', [`${pct(c.score)} `, levelBadge(c.level)]) : null],
      ['Validation', r.validation ? (r.validation.ok ? 'parses, prints back identically' : r.validation.message) : null],
      ['Time', fmtMs(r.ms)],
    ]),
    c ? meter(c.score) : null,
    c ? h('ul.list', { style: { marginTop: '8px' } }, c.reasons.map((x) => h('li', [h('span.mono.faint', x.effect ? (x.effect > 0 ? `+${Math.round(x.effect * 100)}` : `${Math.round(x.effect * 100)}`).padStart(4) : '   ·'), '  ', x.text]))) : null,
    note('', 'Confidence is derived from what is still visible in the output. It is not a guarantee that the result equals the original program.'),
  ]));
  out.push(...statusSummary(r.status || (r.report && r.report.status), r.report && r.report.details));
  out.push(...vmSummary(r.vm));
  out.push(...nexusSummary(r.nexus, helpers));
  out.push(...adaptiveSummary(r.adaptive, { ...helpers, canVerify: helpers.canVerify && r.output != null }));
  const steps = r.steps || [];
  out.push(section('Passes', h('table.steps', h('tbody', steps.map((s) => h('tr', [
    h('td', { class: `s-${s.status}` }, s.label, s.status === 'failed' ? h('div.dim', s.error) : (s.status === 'skipped' && typeof s.detail === 'string' ? h('div.faint', s.detail) : null)),
    h('td', s.status === 'applied' ? `×${s.changed}` : s.status),
  ]))))));
  if (r.warnings && r.warnings.length) out.push(section('Warnings', r.warnings.map((w) => note('warn', w))));
  return out;
}

/**
 * What the output is made of, in the four kinds the code header names (Exact, Reconstructed, Unresolved, Cosmetic), then the recovery report's
 * full analysis: the code header is four lines, so the detail is shown here (src/recover/provenance.js, src/recover/annotate.js).
 */
export function statusSummary(S, details) {
  const out = [];
  if (S) {
    const list = (items, row) => h('ul.list', items.map(row));
    const plain = (x) => h('li', x.what);
    const group = (title, sub, items, row = plain) => h('div', [h('div.dim', [h('b', title), sub ? ` ${sub}` : '', items.length ? '' : ': none']), items.length ? list(items, row) : null]);
    out.push(section('What the output is made of', [
      h('p', { style: { margin: '0 0 6px' } }, S.summary),
      group('Exact', '(taken from the file\u2019s own data)', S.exact || []),
      group('Reconstructed', '(same behaviour, not the original wording)', S.reconstructed || []),
      (S.protectionRemoved || []).length ? group('Removed', '(added by the obfuscator)', S.protectionRemoved) : null,
      group('Unresolved', '(what is missing, and its effect)', S.unresolved || [], (x) => h('li', [x.what, x.missing ? h('div.faint', `missing: ${x.missing}`) : null, x.effect ? h('div.faint', `effect: ${x.effect}`) : null])),
      group('Cosmetic', '(no program logic changed)', S.cosmetic || []),
    ]));
  }
  if (details && details.length) {
    out.push(section('Analysis details', details.map((d) => h('div', [h('div.dim', h('b', d.title)), h('ul.list', d.items.map((x) => h('li', x)))]))));
  }
  return out;
}

export function detectionSummary(det, compat) {
  if (!det) return [];
  const top = det.families.filter((f) => f.confidence >= 0.5);
  const out = [];
  out.push(section('Detected', [
    top.length ? h('ul.list', top.map((f) => {
      const c = compat && compat.get(f.id);
      return h('li', [h('div', { style: { display: 'flex', gap: '8px', alignItems: 'baseline' } }, h('b', f.name), h('span.mono', pct(f.confidence)), h('span', { style: { flex: 1 } }), c ? statusBadge(c.status) : null), meter(f.confidence)]);
    })) : note('', 'No known obfuscator matched.'),
    kv([['Dialect', det.dialect.label], ['Traits', det.traits.map((t) => t.id).join(', ') || '—']]),
  ]));
  return out;
}
