// Junkie text cleanup: take Junkie's branding, banners and non-functional boilerplate out of a script, and say exactly what was taken out.
//
// This is cosmetic cleanup, not reconstruction. It never changes what the program does:
//
//   * comments           a comment line that is Junkie branding ("Protected by Junkie", "jnkie.com", a Junkie banner box) is removed; the rest of
//                        a comment that also says something else is kept, and so is any comment that merely mentions Junkie in the author's words
//   * deterrent marker   a string method called on a literal whose result is thrown away, `("JNKIE Loader - Unauthorized tampering ..."):sub(1, 1)`:
//                        it has no effect and exists only to be read. Removed only when nothing in the file can have replaced the string
//                        library (an assignment to `string` or one of its fields, or a metatable / hooking call), because only then is it pure
//   * banner local       `local _ = "<Junkie banner>"` that nothing ever reads
//   * console banner     `print("Protected by Junkie")` (print / warn / rconsoleprint / printconsole with literal branding text only, and the
//                        function not redefined anywhere in the file): the only effect is the banner on the console
//
// Everything else is left alone and listed as kept when it carries Junkie text: a brand string that executable code uses (a Kick message, an
// error-prompt title, a request URL), the key read, the delivery request, the denial handling. Authentication, licensing and security logic is
// never removed. A non-branding comment that was attached to a removed statement moves to the next statement, so no author text is lost.

import { analyze } from '../core/scope.js';
import { walk } from '../core/walk.js';
import { ANTITAMPER_RE } from '../loader/junkie.js';

const unparen = (e) => { while (e && e.type === 'Paren') e = e.expr; return e; };
const ascii = (s) => String(s).replace(/[^\x20-\x7e]/g, (c) => (c === '\n' ? ' / ' : '')).replace(/\s+/g, ' ').trim();
const clip = (s, n = 160) => { const t = ascii(s); return t.length > n ? `${t.slice(0, n - 3)}...` : t; };

/** Cheap test on the source text: is there any Junkie text at all? */
export function mentionsJunkie(source) {
  return typeof source === 'string' && /j(?:u)?nkie/i.test(source);
}

// ---- what counts as branding ---------------------------------------------------------------------------------------------------------------

const BRAND = String.raw`(?:j(?:u)?nkie(?:\.com)?)`;
const DECORATION_ONLY = /^[\s\-=*#~_+|\\/<>.:\[\]─-╿▀-▟]*$/;
const BRANDING_LINES = [
  // "Protected by Junkie", "This script was obfuscated with jnkie.com v2", "Powered by Junkie Key System"
  new RegExp(String.raw`^(?:this\s+(?:script|file|loader|code)\s+(?:is|was|has\s+been)\s+)?(?:protected|secured|obfuscated|encrypted|generated|powered|made|built|created|loaded|delivered|whitelisted|licensed|distributed|hosted|served|packed)\s+(?:by|with|using|through|via|on)\s+(?:the\s+)?${BRAND}(?:[\s.,:/!()\w-]{0,48})$`, 'i'),
  // the brand on its own: "Junkie", "JNKIE Loader", "jnkie.com key system v2"
  new RegExp(String.raw`^${BRAND}(?:\s+(?:loader|protection|protector|key\s*system|whitelist|obfuscator|services?|development|dev|team))?(?:\s+v?\d+(?:\.\d+)*)?[\s.!]*$`, 'i'),
  // "Key system by Junkie", "Whitelist powered by jnkie.com"
  new RegExp(String.raw`^(?:key\s*system|whitelist|loader|protection|licen[cs]ing)\s+(?:by|from|via|powered\s+by)\s+${BRAND}(?:[\s.,:/!()\w-]{0,48})$`, 'i'),
  // a Junkie address on its own line
  /^(?:https?:\/\/)?(?:[\w-]+\.)*jnkie\.com(?:\/\S*)?$/i,
  /^(?:https?:\/\/)?(?:discord\.gg|discord\.com\/invite)\/j(?:u)?nkie\S*$/i,
];

const strip = (line) => line.replace(/^[\s\-=*#~_+|\\/<>:\[\]─-╿▀-▟]+/, '').replace(/[\s\-=*#~_+|\\/<>:\[\]─-╿▀-▟]+$/, '').trim();

/** Is this one line of text Junkie branding (and nothing else)? */
export function isBrandingLine(line) {
  const t = strip(String(line));
  if (!t) return false;
  if (ANTITAMPER_RE.test(t) && /^JNKIE\b/i.test(t)) return true;   // the tamper-warning template written as text
  return BRANDING_LINES.some((re) => re.test(t));
}
const isDecoration = (line) => DECORATION_ONLY.test(String(line));
// the labels QuickSilver itself puts around the two parts of a Junkie file (src/recover/junkie.js) are not branding; they come back as ordinary
// comments when the output is parsed again, and must survive this pass
const OWN_LABEL = /^\s*==\[ (?:creator code|Junkie protected loader)|^\s*\[(?:Junkie loader|reversed)\]/;

// ---- comments --------------------------------------------------------------------------------------------------------------------------------

/**
 * Clean one list of comments in place. Consecutive line comments are treated as one banner when every line in them that says anything is
 * branding (the decoration lines of the box go with it); otherwise only the branding lines go.
 * @returns {object[]} the new list
 */
function cleanComments(list, removed, kept) {
  if (!Array.isArray(list) || !list.length) return list;
  const out = [];
  // runs of consecutive line comments
  const runs = [];
  for (const c of list) {
    const last = runs[runs.length - 1];
    if (c.kind === 'line' && last && last[0].kind === 'line' && c.line === last[last.length - 1].endLine + 1) last.push(c);
    else runs.push([c]);
  }
  for (const run of runs) {
    if (run.some((c) => c.region || OWN_LABEL.test(c.text || ''))) { out.push(...run); continue; }
    if (run[0].kind === 'block') { const c = cleanBlockComment(run[0], removed, kept); if (c) out.push(c); continue; }
    const drop = brandingSpans(run.map((c) => c.text));
    if (!drop.size) { noteMention(run, kept); out.push(...run); continue; }
    if (drop.size === run.length) {
      removed.push({ kind: 'branding-comment', line: run[0].line, text: clip(run.map((c) => c.text).join('\n')), why: run.length > 1 ? 'a Junkie banner made only of branding and decoration lines' : 'a comment that is Junkie branding and nothing else' });
      continue;
    }
    const gone = run.filter((_, i) => drop.has(i));
    removed.push({ kind: 'branding-comment', line: gone[0].line, text: clip(gone.map((c) => c.text).join('\n')), why: 'a Junkie banner inside a run of comments that also holds the author\u2019s own text (that text is kept)' });
    const rest = run.filter((_, i) => !drop.has(i));
    out.push(...rest);
    noteMention(rest, kept);
  }
  return out;
}

function cleanBlockComment(c, removed, kept) {
  const lines = String(c.text).split('\n');
  const drop = brandingSpans(lines);
  // the blank first and last lines of a block comment are its layout (`--[[` and `]]` on lines of their own), not part of a banner
  if (lines.length > 1 && !lines[0].trim()) drop.delete(0);
  if (lines.length > 1 && !lines[lines.length - 1].trim()) drop.delete(lines.length - 1);
  if (!drop.size) { noteMention([c], kept); return c; }
  if (lines.every((l, i) => drop.has(i) || !l.trim())) {
    removed.push({ kind: 'branding-comment', line: c.line, text: clip(c.text), why: 'a block comment that is a Junkie banner and nothing else' });
    return null;
  }
  removed.push({ kind: 'branding-comment', line: c.line, text: clip(lines.filter((_, i) => drop.has(i)).join('\n')), why: 'Junkie branding lines inside a block comment that also holds the author\u2019s own text (that text is kept)' });
  const next = { ...c, text: lines.filter((_, i) => !drop.has(i)).join('\n') };
  noteMention([next], kept);
  return next;
}

/**
 * Which lines of a comment are a Junkie banner: every maximal stretch of lines made only of branding and decoration that holds at least one
 * branding line (so the `====` rules of a banner box go with it, and a rule that separates two pieces of the author's own text stays).
 * @param {string[]} lines
 * @returns {Set<number>}
 */
function brandingSpans(lines) {
  const drop = new Set();
  let i = 0;
  while (i < lines.length) {
    if (!(isBrandingLine(lines[i]) || isDecoration(lines[i]))) { i++; continue; }
    let j = i;
    while (j < lines.length && (isBrandingLine(lines[j]) || isDecoration(lines[j]))) j++;
    let brand = false;
    for (let k = i; k < j; k++) if (isBrandingLine(lines[k])) brand = true;
    if (brand) for (let k = i; k < j; k++) drop.add(k);
    i = j;
  }
  return drop;
}

function noteMention(comments, kept) {
  for (const c of comments) {
    if (c && /j(?:u)?nkie/i.test(c.text || '') && !OWN_LABEL.test(c.text || '')) kept.push({ kind: 'comment', line: c.line, text: clip(c.text), why: 'mentions Junkie in the author’s own words; not branding, so it stays' });
  }
}

// ---- statements ------------------------------------------------------------------------------------------------------------------------------

const PURE_STRING_METHODS = new Set(['sub', 'len', 'upper', 'lower', 'byte', 'reverse']);
const CONSOLE = new Set(['print', 'warn', 'rconsoleprint', 'printconsole']);
const isLiteral = (e) => { const x = unparen(e); return x && (x.type === 'Number' || x.type === 'String' || x.type === 'Nil' || x.type === 'True' || x.type === 'False'); };
const strOf = (e) => { const x = unparen(e); return x && x.type === 'String' ? x.value : null; };
const brandText = (s) => typeof s === 'string' && (ANTITAMPER_RE.test(s) || isBrandingLine(s));

/** Does anything in the file replace or hook the string library (so that a method call on a literal might not be pure)? */
function stringLibraryTouched(ast, scope) {
  let touched = null;
  walk(ast, (n) => {
    if (touched) return false;
    if (n.type === 'Assign') {
      for (const t of n.targets || []) {
        const x = unparen(t);
        if (x.type === 'Name' && x.name === 'string') touched = `line ${n.line}: \`string\` is assigned`;
        if (x.type === 'Index' && unparen(x.obj).type === 'Name' && unparen(x.obj).name === 'string') touched = `line ${n.line}: a field of \`string\` is assigned`;
      }
    }
    if (n.type === 'Function' && n.target) {
      const t = unparen(n.target);
      if (t.type === 'Index' && unparen(t.obj).type === 'Name' && unparen(t.obj).name === 'string') touched = `line ${n.line}: a function is stored in \`string\``;
    }
    if (n.type === 'Call') {
      const f = unparen(n.fn);
      const name = f.type === 'Name' ? f.name : f.type === 'Index' && f.key && f.key.type === 'String' ? f.key.value : null;
      if (name && /^(?:getmetatable|getrawmetatable|setmetatable|setrawmetatable|hookfunction|hookmetamethod|replaceclosure|detour_function)$/.test(name)) {
        const a0 = n.args && unparen(n.args[0]);
        if (name !== 'setmetatable' || (a0 && a0.type === 'String')) touched = `line ${n.line}: ${name}(...) may change what a string method does`;
      }
    }
    return undefined;
  });
  return touched;
}

/** The name a call calls, when it is a plain global that the file never assigns (so it is the environment's own function). */
function consoleGlobal(call, scope, assignedGlobals) {
  const f = unparen(call.fn);
  if (!f || f.type !== 'Name' || !CONSOLE.has(f.name)) return null;
  const v = scope.varOf.get(f);
  if (!v || !v.isGlobal || assignedGlobals.has(f.name)) return null;
  return f.name;
}

/** Why this statement is removable boilerplate, or null. */
function boilerplate(s, ctx) {
  if (s.type === 'CallStmt') {
    const c = s.call;
    // ("<Junkie text>"):sub(1, 1)
    if (c.type === 'MethodCall' && PURE_STRING_METHODS.has(c.name) && strOf(c.obj) != null && brandText(strOf(c.obj)) && (c.args || []).every(isLiteral)) {
      if (ctx.stringTouched) return { text: strOf(c.obj), keep: `the string library may be replaced in this file (${ctx.stringTouched}), so the call is not provably without effect` };
      return { kind: 'deterrent-marker', text: strOf(c.obj), why: `\`("..."):${c.name}(...)\` on a literal, result discarded: it does nothing when run; it is there only to be read as a warning` };
    }
    // string.sub("<Junkie text>", 1, 1)
    if (c.type === 'Call') {
      const f = unparen(c.fn);
      if (f.type === 'Index' && unparen(f.obj).type === 'Name' && unparen(f.obj).name === 'string' && f.key && f.key.type === 'String' && PURE_STRING_METHODS.has(f.key.value)
        && strOf((c.args || [])[0]) != null && brandText(strOf(c.args[0])) && c.args.every(isLiteral)) {
        const v = ctx.scope.varOf.get(unparen(f.obj));
        if (ctx.stringTouched || (v && !v.isGlobal)) return { text: strOf(c.args[0]), keep: 'the `string` here may not be the standard library' };
        return { kind: 'deterrent-marker', text: strOf(c.args[0]), why: `\`string.${f.key.value}(...)\` on a literal, result discarded: it does nothing when run` };
      }
      // print("Protected by Junkie")
      const g = consoleGlobal(c, ctx.scope, ctx.assignedGlobals);
      if (g && c.args.length && c.args.every((a) => strOf(a) != null)) {
        const text = c.args.map(strOf).join(' ');
        if (text.split('\n').every((l) => isDecoration(l) || isBrandingLine(l)) && text.split('\n').some((l) => isBrandingLine(l))) {
          return { kind: 'console-banner', text, why: `\`${g}(...)\` with literal Junkie branding only: its one effect is the banner on the console, which nothing reads` };
        }
      }
    }
  }
  // local _ = "<Junkie banner>"   (never read)
  if (s.type === 'Local' && s.ids.length === 1 && s.values.length === 1 && strOf(s.values[0]) != null && brandText(strOf(s.values[0]))) {
    const v = ctx.scope.varOf.get(s.ids[0]);
    if (v && v.reads.length === 0 && v.writes.length === 0) return { kind: 'banner-local', text: strOf(s.values[0]), why: `\`local ${s.ids[0].name} = "..."\` holding Junkie branding that nothing reads` };
    return { text: strOf(s.values[0]), keep: `\`${s.ids[0].name}\` is read elsewhere, so the text is used by the program` };
  }
  return null;
}

function* blocksOf(node) {
  // every statement list in the tree, outermost first
  const stack = [node];
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n !== 'object') continue;
    if (Array.isArray(n)) { for (let i = n.length - 1; i >= 0; i--) stack.push(n[i]); continue; }
    switch (n.type) {
      case 'Chunk': case 'Do': case 'While': case 'Repeat': case 'NumFor': case 'GenFor': yield n.body; break;
      case 'Func': yield n.body; break;
      case 'If': for (const c of n.clauses) yield c.body; if (n.orelse) yield n.orelse; break;
      default: break;
    }
    // children (expressions can hold functions)
    for (const k of Object.keys(n)) {
      if (k === 'comments' || k === 'trailing' || k === 'endComments') continue;
      const v = n[k];
      if (v && typeof v === 'object') stack.push(v);
    }
  }
}

/** Brand strings that executable code uses: kept, and listed so the reader sees they were seen and deliberately left. */
function collectKeptStrings(ast, removedNodes, kept) {
  const seen = new Set();
  walk(ast, (n, parent) => {
    if (removedNodes.has(n)) return false;
    if (n.type === 'String' && /j(?:u)?nkie/i.test(n.value) && !seen.has(n.value)) {
      seen.add(n.value);
      let where = 'a value the program uses';
      if (parent && parent.type === 'Assign') where = 'assigned by the program (it changes what the program shows or sends)';
      else if (parent && (parent.type === 'Call' || parent.type === 'MethodCall')) where = 'an argument of a call the program makes';
      else if (parent && parent.type === 'Table') where = 'a field of a table the program builds (configuration or a request)';
      else if (parent && parent.type === 'Index') where = 'a key the program indexes with';
      kept.push({ kind: 'executable-string', line: (parent && parent.line) || null, text: clip(n.value, 120), why: `Junkie text that is ${where}: executable, so it stays` });
    }
    return undefined;
  });
}

/**
 * Remove Junkie branding and non-functional boilerplate from `ast` in place.
 * @returns {{changed:number, removed:object[], kept:object[], cosmetic:true, note:string}}
 */
export function junkieCleanup(ast) {
  const removed = [];
  const kept = [];
  if (!ast || !Array.isArray(ast.body)) return { changed: 0, removed, kept, cosmetic: true };
  const scope = analyze(ast);
  const assignedGlobals = new Set();
  walk(ast, (n) => {
    if (n.type === 'Assign') for (const t of n.targets || []) { const x = unparen(t); if (x.type === 'Name') { const v = scope.varOf.get(x); if (v && v.isGlobal) assignedGlobals.add(x.name); } }
    if (n.type === 'Function' && n.target && unparen(n.target).type === 'Name') assignedGlobals.add(unparen(n.target).name);
    return undefined;
  });
  const ctx = { scope, assignedGlobals, stringTouched: stringLibraryTouched(ast, scope) };
  const removedNodes = new Set();
  const emptied = new Set();

  // statements first (their comments are carried over), then every comment list
  for (const body of [...blocksOf(ast)]) {
    for (let i = 0; i < body.length; i++) {
      const s = body[i];
      const b = boilerplate(s, ctx);
      if (!b) continue;
      if (b.keep) { kept.push({ kind: 'statement', line: s.line || null, text: clip(b.text || ''), why: `looks like boilerplate, but ${b.keep}` }); continue; }
      removed.push({ kind: b.kind, line: s.line || null, text: clip(b.text), why: b.why });
      removedNodes.add(s);
      // keep the author's comments that sat on the removed statement
      const carry = [...(s.comments || []), ...(s.trailing ? [s.trailing] : [])];
      body.splice(i, 1);
      if (carry.length) {
        if (body[i]) { body[i].comments = [...carry, ...(body[i].comments || [])]; if (i > 0) body[i].blankBefore = true; }
        else body.endComments = [...(body.endComments || []), ...carry];
      }
      if (!body.length) emptied.add(body);
      i--;
    }
  }
  // residue: a `do ... end` that held only removed boilerplate
  for (const body of [...blocksOf(ast)]) {
    for (let i = 0; i < body.length; i++) {
      const s = body[i];
      if (s.type === 'Do' && emptied.has(s.body) && !s.body.length && !(s.body.endComments && s.body.endComments.length)) {
        removed.push({ kind: 'residue', line: s.line || null, text: 'do end', why: 'an empty `do ... end` left once the boilerplate inside it was removed' });
        if (s.comments && s.comments.length) { if (body[i + 1]) { body[i + 1].comments = [...s.comments, ...(body[i + 1].comments || [])]; if (i > 0) body[i + 1].blankBefore = true; } else body.endComments = [...(body.endComments || []), ...s.comments]; }
        body.splice(i, 1); i--;
      }
    }
  }
  // comments (leading, trailing, end of block); a list shared by two owners (the chunk and its body) is cleaned once
  walk(ast, (n) => {
    if (n.comments) n.comments = cleanComments(n.comments, removed, kept);
    if (n.trailing) { const r = cleanComments([n.trailing], removed, kept); if (r.length) n.trailing = r[0]; else delete n.trailing; }
    return undefined;
  });
  const cleaned = new Map();
  const cleanList = (l) => { if (!cleaned.has(l)) cleaned.set(l, cleanComments(l, removed, kept)); return cleaned.get(l); };
  for (const body of [...blocksOf(ast)]) if (body.endComments) body.endComments = cleanList(body.endComments);
  if (ast.endComments) ast.endComments = cleanList(ast.endComments);

  collectKeptStrings(ast, removedNodes, kept);
  removed.sort((a, b) => (a.line || 0) - (b.line || 0));
  const changed = removed.length;
  return {
    changed,
    removed,
    kept: kept.slice(0, 40),
    keptTotal: kept.length,
    cosmetic: true,
    note: 'Cosmetic cleanup only: branding comments, banners and statements that have no effect were removed. No executable logic was changed; authentication, key handling, licensing and anti-tamper code are never removed by this step.',
  };
}
