// Declare a lifter's variables where they are used, not all at the top of the function.
//
// VM lifters write registers and temporaries as plain names and declare them once at the head of the function. That is correct but
// can exceed Lua's limit of 200 active locals per function (a Luraph v15 function lifts to thousands of temporaries), and it hides
// where a value lives. This pass moves each declaration to the innermost statement list that holds every use of the name, as long as
// doing so cannot change what a read sees:
//
//   - the list must not be a loop body or a function body (a value may be carried from one iteration or call to the next); the
//     declaration is then hoisted to the statement that holds the loop;
//   - inside any list other than the function's own body, the first statement that mentions the name must be a plain write of it
//     (`x = e` with x not read in e), so every execution of the list writes the name before reading it. That write becomes
//     `local x = e`. Otherwise the declaration is hoisted further.
//
// Names that end up at the top level stay in the function's head declaration. Nothing is renamed and no statement changes meaning.

const LOOPS = new Set(['While', 'Repeat', 'NumFor', 'GenFor']);

/** The statement lists directly inside statement `s`, each tagged with whether it is a loop body. */
function childLists(s) {
  switch (s.type) {
    case 'If': return [...s.clauses.map((c) => ({ list: c.body, loop: false })), ...(s.orelse ? [{ list: s.orelse, loop: false }] : [])];
    case 'Do': return [{ list: s.body, loop: false }];
    default: return LOOPS.has(s.type) ? [{ list: s.body, loop: true }] : [];
  }
}

/** Every Name node under `node` (not descending into statement lists of child statements, which are walked separately). */
function namesIn(node, out, skipLists) {
  if (!node || typeof node !== 'object') return;
  if (skipLists && skipLists.has(node)) return;
  if (Array.isArray(node)) { for (const x of node) namesIn(x, out, skipLists); return; }
  if (node.type === 'Name') { out.add(node.name); return; }
  if (node.type === 'Func') { const inner = new Set(); namesIn(node.body, inner, null); for (const n of inner) out.add(n); return; }
  for (const k in node) if (k !== 'type' && node[k] && typeof node[k] === 'object') namesIn(node[k], out, skipLists);
}

/**
 * @param {object[]} body    the function's statements (changed in place)
 * @param {(name:string)=>boolean} candidate   which names this pass may move
 * @returns {string[]}       names that still need a declaration at the head of the function
 */
export function scopeLocals(body, candidate) {
  // 1. for every candidate name: the path (list, index) to each statement that mentions it, at every nesting level
  const lists = new Map();          // list -> { parent: {list, index} | null, loop: boolean }
  const uses = new Map();           // name -> array of paths; a path is [{list, index}, ...] from the root
  lists.set(body, { parent: null, loop: true });   // the function body itself: values persist across nothing, but it is the root
  const walk = (list, path) => {
    list.forEach((s, i) => {
      const here = [...path, { list, index: i }];
      const subs = childLists(s);
      const skip = new Set(subs.map((c) => c.list));
      const own = new Set(); namesIn(s, own, skip);
      for (const n of own) if (candidate(n)) { if (!uses.has(n)) uses.set(n, []); uses.get(n).push(here); }
      for (const c of subs) { lists.set(c.list, { parent: { list, index: i }, loop: c.loop }); walk(c.list, here); }
    });
  };
  walk(body, []);

  // 2. choose each name's list
  const plans = [];   // { name, list, index, convert }
  const head = [];
  for (const [name, paths] of uses) {
    let depth = Math.min(...paths.map((p) => p.length));
    let common = 0;
    while (common < depth && paths.every((p) => p[common].list === paths[0][common].list)) common++;
    // `common` levels share the list; at level common-1 they may be in different statements of that list
    let level = common - 1;
    let placed = null;
    while (level >= 0) {
      const list = paths[0][level].list;
      const info = lists.get(list);
      if (list === body) break;
      if (!info.loop) {
        const first = Math.min(...paths.map((p) => p[level].index));
        const s = list[first];
        const firstIsPlainWrite = s.type === 'Assign' && s.targets.length === 1 && s.values.length === 1
          && s.targets[0].type === 'Name' && s.targets[0].name === name && !mentions(s.values[0], name)
          && paths.filter((p) => p[level].index === first).every((p) => p.length === level + 1);
        if (firstIsPlainWrite) { placed = { name, list, index: first }; break; }
      }
      level--;   // hoist: the statement that holds this list, in its parent list
    }
    if (placed) plans.push(placed); else head.push(name);
  }

  // 3. rewrite: `x = e` -> `local x = e` (statements are replaced in place, so indices stay valid)
  for (const p of plans) {
    const s = p.list[p.index];
    p.list[p.index] = { type: 'Local', ids: [{ type: 'Id', name: p.name }], values: s.values };
  }
  return head;
}

function mentions(node, name) {
  const out = new Set(); namesIn(node, out, null); return out.has(name);
}

/** The largest number of locals declared in nested statement lists that are active at one point (the function's head not counted). */
export function maxNestedLocals(body) {
  let best = 0;
  const walk = (list, active) => {
    let here = active;
    for (const s of list) {
      if (s.type === 'Local') { here += s.ids.length; best = Math.max(best, here); }
      for (const c of childLists(s)) walk(c.list, here);
      if (s.type === 'Func' || s.type === 'Function' || s.type === 'LocalFunction') continue;
    }
  };
  walk(body, 0);
  return best;
}

/**
 * Lua allows 200 active locals per function. When the head declarations and the nested ones together would pass `limit`, the least
 * used head names are kept as fields of one table (`spill.name`) instead; every read and write of them is rewritten, so the program
 * means the same. Returns { keep, spilled }.
 */
export function spillLocals(body, head, spillName, limit = 190) {
  const room = limit - maxNestedLocals(body) - 1;
  if (head.length <= room) return { keep: head, spilled: [] };
  const uses = new Map(head.map((n) => [n, 0]));
  const count = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const x of node) count(x); return; }
    if (node.type === 'Name' && uses.has(node.name)) uses.set(node.name, uses.get(node.name) + 1);
    for (const k in node) if (k !== 'type' && node[k] && typeof node[k] === 'object') count(node[k]);
  };
  count(body);
  const ranked = [...head].sort((a, b) => uses.get(b) - uses.get(a) || (a < b ? -1 : 1));
  const keep = ranked.slice(0, Math.max(0, room)); const spilled = new Set(ranked.slice(Math.max(0, room)));
  const rewrite = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (let i = 0; i < node.length; i++) { const x = node[i]; if (x && x.type === 'Name' && spilled.has(x.name)) node[i] = field(x.name); else rewrite(x); } return; }
    for (const k in node) {
      const x = node[k];
      if (k === 'type' || !x || typeof x !== 'object') continue;
      if (x.type === 'Name' && spilled.has(x.name)) node[k] = field(x.name); else rewrite(x);
    }
  };
  const field = (n) => ({ type: 'Index', obj: { type: 'Name', name: spillName }, key: { type: 'String', value: n, raw: null }, dot: true });
  rewrite(body);
  return { keep, spilled: [...spilled] };
}
