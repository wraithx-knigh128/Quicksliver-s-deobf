// Junkie protected-loader stub: hold it out of the generic passes and put it back exactly as shipped.
//
// A script published through Junkie (docs.jnkie.com, "Inline UI" / "External Loader") is delivered as the creator's `UI Source` followed by
// Junkie's own *protected loader*: "Junkie already places UI Source before the protected loader", and "the downloaded protected loader
// performs its own authentication" (docs.jnkie.com/roblox-sdk/inline-ui, /public-sdk). The protected loader is a `do ... end` block that
// carries a tamper warning (src/loader/junkie.js ANTITAMPER_RE). It is the vendor's delivery client for the creator's `Original Code`, which
// is held server-side and handed over after authentication; the program is therefore not in the file (see docs/research/junkie-mechanism.md).
//
// What this module does, and why:
//   * The generic passes (constant folding, renaming, unwrapping) used to run over the stub as if it were an obfuscated program of the user's.
//     That made the verdict read "partially reconstructed" because of the stub's local names, and it expanded the vendor's delivery client into
//     readable code — which reconstructs a protection mechanism the owner of the script never wrote and does not need to recover.
//   * The stub is now taken out of the tree before the passes run and put back, unchanged, before the result is printed. The rest of the file
//     (the creator's UI configuration, which is plain Lua) goes through the normal pipeline.
//   * It is held out only when that cannot change what the program means: the stub must read no name that the rest of the file declares as a
//     top-level local or assigns as a global, because a pass might then rename or drop the declaration the stub reads. When it does read such a
//     name, nothing is held out and the file is processed as before (the step says so).
//   * Nothing is run, nothing is removed from the program's meaning, and the stub is not decoded, simplified or renamed.

import { walk } from '../core/walk.js';
import { analyze } from '../core/scope.js';
import { ANTITAMPER_RE } from '../loader/junkie.js';

/** Cheap test on the source text: does it carry Junkie's tamper-warning template at all? */
export function looksLikeJunkieLoader(source) {
  return typeof source === 'string' && ANTITAMPER_RE.test(source);
}

/** The top-level `do ... end` statement that carries the template, searched from the end (it is appended after the creator's UI Source). */
export function findProtectedLoader(ast) {
  const body = ast && ast.body;
  if (!Array.isArray(body)) return null;
  for (let i = body.length - 1; i >= 0; i--) {
    const s = body[i];
    if (s && s.type === 'Do' && ANTITAMPER_RE.test(JSON.stringify(s))) return { index: i, node: s };
  }
  return null;
}

/**
 * Take the protected loader out of `ast.body`.
 *
 * Safety is judged on the names the stub reads *free* (not the ones it declares for itself, which are in its own scope and cannot collide with
 * anything outside): it must not read a local declared outside it, and must not read a global that the rest of the file assigns. Either would let a
 * pass rename or drop a declaration the stub depends on.
 * @returns {{held: object|null, skipped?: string, info?: object}}
 */
export function holdOutProtectedLoader(ast) {
  const found = findProtectedLoader(ast);
  if (!found) return { held: null, skipped: 'the tamper-warning template is in the file, but not in a top-level do ... end block' };
  const body = ast.body;
  const scope = analyze(ast);
  const inside = new Set();
  walk(found.node, (n) => { inside.add(n); return undefined; });
  const outerLocals = new Set();
  const globalsRead = new Set();
  let namesRead = 0;
  walk(found.node, (n) => {
    if (n.type !== 'Name') return undefined;
    namesRead++;
    const v = scope.varOf.get(n);
    if (!v) return undefined;
    if (v.isGlobal) globalsRead.add(n.name);
    else if (!(v.decl && inside.has(v.decl))) outerLocals.add(n.name);   // a local the stub reads but does not declare
    return undefined;
  });
  const assigned = new Set();
  body.forEach((s, i) => {
    if (i === found.index) return;
    walk(s, (n) => {
      if (n.type === 'Assign') for (const t of n.targets || []) { const v = t.type === 'Name' ? scope.varOf.get(t) : null; if (v && v.isGlobal) assigned.add(t.name); }
      if (n.type === 'Function' && n.target && n.target.type === 'Name') { const v = scope.varOf.get(n.target); if (v && v.isGlobal) assigned.add(n.target.name); }
      return undefined;
    });
  });
  const shared = [...outerLocals, ...[...globalsRead].filter((g) => assigned.has(g))];
  if (shared.length) return { held: null, skipped: `the stub reads ${shared.length} name(s) that the rest of the file declares or assigns (${shared.slice(0, 4).join(', ')}), so a pass could change what it reads; the file is processed as a whole` };
  const [node] = body.splice(found.index, 1);
  return { held: { node, fromEnd: body.length - found.index }, info: { statements: node.body ? node.body.length : 0, namesRead } };
}

/** Put the held statement back where it was (counted from the end, because the passes may add or remove statements before it). */
export function restoreProtectedLoader(ast, held) {
  if (!held || !held.node) return false;
  const at = Math.max(0, ast.body.length - held.fromEnd);
  ast.body.splice(at, 0, held.node);
  return true;
}
