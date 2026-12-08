// Identifier recovery.
//
// Obfuscators discard names; nothing can bring the original ones back. What can be done is to give
// every local a name that reflects how the program uses it, and to leave names that were already
// meaningful alone. All suggestions come from the code itself:
//
//   local x = game:GetService("Players")   ->  Players
//   local x = Instance.new("Part")         ->  part
//   local x = parent:WaitForChild("Gun")   ->  gun
//   for _, v in ipairs(list)               ->  index / item
//   local x = function() ... end           ->  fn
//
// A name is only ever chosen if it cannot capture an outer variable (see Var.scope.used in scope.js).

import { analyze, STDLIB_GLOBALS } from '../core/scope.js';
import { walk } from '../core/walk.js';
import { isIdentifier } from '../core/printer.js';

const CONVENTIONAL = new Set(['self', 'i', 'j', 'k', 'n', 'm', 'M', 'x', 'y', 'z', '_', 'v', 'dt', 'id', 'ok', 'err', 'fn', 'args']);   // M: the module-table convention

const ACRONYMS = new Set([
  'ID', 'HWID', 'JSON', 'URL', 'HTTP', 'HTTPS', 'API', 'UI', 'GUI', 'ESP', 'FPS', 'UUID', 'XML', 'HTML', 'CSS', 'SQL',
  'FOV', 'HP', 'XP', 'NPC', 'AI', 'CF', 'UTC', 'OS', 'IO', 'UDP', 'TCP', 'IP', 'RGB', 'HSV', 'XYZ', 'UV', 'VR', 'PC',
  'PVP', 'PVE', 'HUD', 'CPU', 'GPU', 'RNG', 'LOD', 'SDK', 'GUID', 'ASCII', 'UTF', 'HRP', 'MS', 'AFK', 'FFA', 'VM', 'GC',
]);
const ABBREVIATIONS = new Set(['http', 'https', 'json', 'url', 'xml', 'html', 'css', 'sql', 'rpc', 'tcp', 'udp', 'nth', 'btn', 'cfg', 'tbl', 'str', 'num', 'idx', 'obj', 'arr', 'vec', 'pos', 'dir', 'msg', 'ctx', 'cb', 'ev', 'fn', 'src', 'dst', 'tmp', 'val', 'ref', 'rng', 'prn', 'mgr', 'ctrl', 'cmd', 'plr', 'hrp', 'hum', 'gui', 'lbl', 'img', 'frm', 'cls', 'ptr']);

const hasVowel = (s) => /[aeiou]/i.test(s);
/** Longest run of consonants, counting y as one: real words have vowels often enough to keep this short. */
const consonantRun = (s) => Math.max(0, ...(s.toLowerCase().match(/[^aeiou]+/g) || []).map((r) => r.length));
const SHORT_WORDS = new Set(['To', 'Is', 'In', 'Of', 'By', 'On', 'As', 'Or', 'Id', 'Ui', 'Ok', 'At', 'If', 'No', 'Up', 'Do', 'Go', 'So', 'Be', 'We', 'Me', 'My', 'It', 'Ai', 'Hp', 'Xp', 'Fx', 'Tp', 'Cf', 'Ip', 'Os', 'Vm', 'Ex', 'Ev']);

/** Is every part of the identifier plausibly a word, an abbreviation or an acronym? */
function readableIdentifier(name) {
  const parts = name.split('_').filter(Boolean);
  if (!parts.length) return false;
  let chunks = 0;
  for (const part of parts) {
    const found = part.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) || [];
    if (found.join('') !== part) return false;
    found.forEach((c, i) => {
      chunks++;
      if (/^\d+$/.test(c)) return;
      if (/^[a-z]+$/.test(c)) {
        if (c.length <= 3 || (hasVowel(c) && consonantRun(c) <= 5)) return;
        throw new Error('no');
      }
      if (/^[A-Z][a-z]+$/.test(c)) {
        if (c.length === 2 && !SHORT_WORDS.has(c)) throw new Error('no');
        if ((hasVowel(c) && consonantRun(c) <= 5) || ABBREVIATIONS.has(c.toLowerCase())) return;
        throw new Error('no');
      }
      if (/^[A-Z]+$/.test(c)) {
        // a single capital at the very end (`...jQ`) is how random strings end; acronyms have two or more letters
        if (c.length === 1 && i === found.length - 1 && name.length >= 6 && found.length > 1) throw new Error('no');
        if (c.length === 1 || ACRONYMS.has(c)) return;
        throw new Error('no');
      }
      throw new Error('no');
    });
  }
  return chunks <= 6;
}

/** One or two characters: the kind of name a minifier hands out. Only meaningful in bulk. */
export function isShortName(name) {
  return !!name && name.length <= 2 && !CONVENTIONAL.has(name) && name !== '_';
}

/**
 * Names a human would not have chosen: random strings, il-lookalikes, one/two-letter minifier names.
 * Passes that would otherwise erase code the author wrote (inlining constants, deleting unused locals)
 * only act on variables whose names pass this test.
 */
export function isMachineName(name) {
  return name === '_' || looksObfuscated(name) || isShortName(name);
}

/** Does this identifier look machine-generated? (Strong evidence only; see isShortName for the weak one.) */
export function looksObfuscated(name) {
  if (!name || name === '_') return false;
  if (/^_+$/.test(name)) return true;
  if (/^[Il1O0_]{3,}$/.test(name)) return true;                        // lIIlIlIl, O0O0OO
  if (/^_*0x[0-9a-fA-F]+$/.test(name)) return true;                    // _0x1a2b
  if (/^_r\d+(?:_\d+)*(?:_c\d+)?(?:_\d+)?$/.test(name)) return true;      // the decompiler's register temporaries: _r3, _r1_4, _r3_c1_1 (a later generation of a captured register)
  if (/^(?:a|up|L_?)\d+$/.test(name)) return true;                       // the decompiler's parameters (a1) and upvalues (up0), other tools' L_12
  if (/^_*(?:v|var|local|L|l|a|f|func|fn|u|t|tmp|temp|loc|lv|r)?_*\d+(?:_+\d+)*_*$/.test(name) && /[a-zA-Z_]/.test(name)) return true;   // v12, L_3_, local4, _12, _r0_2 (decompiled)
  if (/prometheus/i.test(name) && name.startsWith('__')) return true;
  if (name.length <= 2) return false;
  if (name.length < 5) return false;
  try { return !readableIdentifier(name); } catch { return true; }
}

/**
 * A name a person chose: three or more characters, every part a word, abbreviation or acronym, and not one of the shapes machines hand
 * out (looksObfuscated) nor a placeholder this pass or a decompiler writes (`param1`, `value2`, `tbl`). Such a name says something the
 * rebuilder cannot know better, so it is never traded for a placeholder.
 */
export function authoredName(name, strict = false) {
  if (!name || name.length < 3 || looksObfuscated(name) || isShortName(name)) return false;
  if (PLACEHOLDER.test(name)) return false;
  // a tool's disambiguation suffix (`radius__4`, `itemName__21`): the word is the author's, the name is not; the pass may give the word back
  if (SUFFIXED.test(name)) return false;
  // Clyde-style look-alikes with one ordinary letter or digit on the end (`_Ollv`, `_I1Olf`, `__OllOs`, `_Olll8`): three or more characters from
  // the look-alike alphabet and at most one outside it
  const lookAlike = (name.match(/[_O0Il1]/g) || []).length;
  if (lookAlike >= 3 && name.length - lookAlike <= 1) return false;
  // Clyde-style look-alikes with two or three ordinary letters on the end (`__0IOdr`, `_I0Oea`, `_Olleg`): a look-alike run, then the tail
  const tail = name.match(/^([_O0Il1]{3,})[a-z]{1,3}$/);
  if (tail && /[_01]/.test(tail[1]) && /[OIl0]/.test(tail[1])) return false;
  // every word in it reads like English letter pairs (a generator's random letters rarely do: `_whhovvle`, `arlyoOcmqo`, `_gckobdm`)
  if (implausibleWords(name)) return false;
  // a random-letter generator's names (Hercules: `iGUjwMBik`, `EkbzfOmz`, `fksIcxcVAxf`) can pass the word test by chance; in a script whose
  // machine-made names are of that kind (`strict`) a name must also read like words: one lone capital at most, no run of four consonants, and
  // a fifth or more of its letters vowels
  if (strict && !ABBREVIATIONS.has(name.toLowerCase())) {
    const caps = name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) || [];
    if (caps.filter((c, i) => c.length === 1 && /[A-Z]/.test(c) && i < caps.length - 1).length > 1) return false;
    if (caps.some((c) => /[a-z]/.test(c) && consonantRun(c.replace(/^[A-Z]/, '')) >= 4)) return false;
    const letters = (name.match(/[A-Za-z]/g) || []);
    if (letters.filter((c) => /[aeiou]/i.test(c)).length * 5 < letters.length) return false;
  }
  let ok;
  try { ok = readableIdentifier(name); } catch { ok = false; }
  if (!ok) return false;
  // a person's name has a word in it: a run of three or more letters with a vowel (`player`, `hit`, `Part`) or a known abbreviation (`msg`,
  // `cfg`). Obfuscators that mix look-alike letters and digits (`_I1l12`, `_O01e`, `__01g`, Clyde's names) pass readableIdentifier chunk by
  // chunk but have no word, and a minifier's three-letter run without a vowel (`xqz`) is not one either.
  // look-alike runs that mix I, l and 1 (`_IIlt`, `lIl`) are an obfuscator's alphabet and count as no letters at all (`Illegal` keeps `egal`)
  const words = name.replace(/[Il1]*(?:I[l1]|[l1]I)[Il1]*/g, '_').match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) || [];
  if (!words.some((w) => (w.length >= 3 && hasVowel(w)) || ABBREVIATIONS.has(w.toLowerCase()))) return false;
  // mostly letters: a name that is half digits and underscores is a generator's
  const letters = (name.match(/[A-Za-z]/g) || []).length;
  if (letters * 2 < name.length + 1) return false;
  return true;
}
// Letter pairs of English words: every pair that occurs in at least two different words of this project's own English documentation
// (docs/**/*.md, prose only: code blocks, inline code and URLs removed; 4,527 distinct words of three or more letters; 402 of the 484 pairs
// seen). A word of an identifier that holds two pairs outside this set, or one in a word of five letters or fewer, is not read as English:
// a generator's random letters (`_whhovvle`: hh, vv, vl; `arlyoOcmqo`: mq, qo). Measured on the corpus, where the originals give the
// author's names: none of the 89 original names that pass the other tests is refused, and 26% of the obfuscators' readable-looking names are.
const COMMON_BIGRAMS = new Set('aa ab ac ad ae af ag ai ak al am an ao ap aq ar as at au av aw ax ay az ba bc be bf bi bj bl bm bo bp br bs bt bu bx by ca cc cd ce cf ch ci ck cl co cr cs ct cu cy da db dd de df dg di dk dl dm dn do dp dr ds dt du dv dy ea eb ec ed ee ef eg eh ei ej el em en eo ep eq er es et eu ev ew ex ey fa fe ff fi fl fo fr fs ft fu fy ga ge gg gh gi gl gm gn go gr gs gt gu gy gz ha hb he hf hi hl hm hn ho hr hs ht hu hw hx hy ia ib ic id ie if ig ii ik il im in io ip iq ir is it iu iv ix iz ja je jo js ju ka kb kd ke kf ki kk kl kn ko kr ks kt ku la lb ld le lf lg li lk ll lm ln lo lp ls lt lu lv ly ma mb mc me mi ml mm mn mo mp ms mu mv my na nb nc nd ne nf ng nh ni nj nk nl nm nn no np nr ns nt nu nv nw nx ny oa ob oc od oe of og oi oj ok ol om on oo op or os ot ou ov ow ox oy oz pa pb pc pd pe ph pi pl pm po pp pr ps pt pu pv py qs qu ra rb rc rd re rf rg ri rk rl rm rn ro rp rr rs rt ru rv rw ry sa sb sc sd se sf sg sh si sk sl sm sn so sp sr ss st su sw sy ta tb tc td te tf th ti tl tm to tp tr ts tt tu tv tw ty ua ub uc ud ue uf ug ui ul um un uo up ur us ut ux uy va ve vi vm vo wa we wh wi wl wn wo wr ws wt xa xc xe xh xi xm xo xp xt xx xy yc ye yi yl ym yn yo yp ys yt yw yz za ze zi zs zy'.split(' '));
/** Does a word of this identifier not read like English letter pairs? Abbreviations (`msg`, `idx`) are exempt; two-letter words need a vowel. */
export function implausibleWords(name) {
  const words = name.replace(/^_+|_+$/g, '').split(/_+/).flatMap((p) => p.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) || []).filter((c) => /[a-z]/i.test(c));
  return words.some((w) => {
    const l = w.toLowerCase();
    if (ABBREVIATIONS.has(l)) return false;
    if (l.length === 2) return !/[aeiouy]/.test(l);
    if (l.length < 3) return false;
    let rare = 0;
    for (let i = 0; i + 1 < l.length; i++) if (!COMMON_BIGRAMS.has(l.slice(i, i + 2))) rare++;
    return rare >= 2 || (rare >= 1 && l.length <= 5);
  });
}
// `<word>__<n>`: a renamer that keeps the original word and appends a counter to keep names apart (the corpus' lab-flatten transform)
const SUFFIXED = /^([A-Za-z][A-Za-z0-9]*?)__\d+$/;
// Names this pass and the decompilers write when nothing better is known: never an author's.
// An underscore in front (`_tbl`, `_fn`, `_src`: Obscura's VM runtime) does not make one an author's.
const PLACEHOLDER = /^(?:param|value|tbl|fn|str|num|flag|obj|list|iter|rnd|count|kind|instance|unk|var|arg)\d*$|^_+(?:param|value|tbl|fn|str|num|flag|obj|list|iter|rnd|count|kind|instance|unk|var|arg|src|tmp|ret|res|val|args)\d*$/;
// Words a word-list name generator (Prometheus' "confuse" generator and its copies) draws from besides the standard globals: a script with
// several locals named like these is using decoy names, not its author's.
const DECOY_WORDS = new Set(['loadfile', 'dofile', 'gsub', 'gmatch', 'gfind', 'hookfunction', 'traceback', 'getinfo', 'getlocal', 'setlocal', 'getupvalue', 'setupvalue', 'upvalueid', 'upvaluejoin', 'sethook', 'gethook', 'rawlen', 'randomseed', 'popen', 'tmpfile', 'tmpname', 'setvbuf', 'readline', 'readlines', 'coroutine', 'yield', 'resume']);

// Names the runtime may bind implicitly: Lua 5.1 gives every function declared with `...` a local `arg`
// (LUA_COMPAT_VARARG), so a generated name `arg` would capture an outer variable inside such a function.
const RESERVED_NAMES = new Set(['arg', '_ENV', 'self']);

const lowerFirst = (s) => s.charAt(0).toLowerCase() + s.slice(1);

function sanitize(s) {
  const t = s.replace(/[^A-Za-z0-9_]/g, '');
  if (!t || /^\d/.test(t)) return null;
  return t.length > 24 ? t.slice(0, 24) : t;
}

/** A readable base name for a variable, judged from its initialiser, or null. */
export function hintFromInit(init) {
  if (!init) return null;
  const strArg = (call, i = 0) => (call.args[i] && call.args[i].type === 'String' ? sanitize(call.args[i].value) : null);
  switch (init.type) {
    case 'Func': return 'fn';
    case 'Table': return init.fields.length && init.fields.every((f) => f.kind === 'item') ? 'list' : 'tbl';
    case 'String': return 'str';
    case 'Number': return 'num';
    case 'True': case 'False': return 'flag';
    case 'Paren': return hintFromInit(init.expr);
    case 'Binary':
      if (init.op === '..') return 'str';
      if (['+', '-', '*', '/', '%', '^'].includes(init.op)) return 'num';
      if (['==', '~=', '<', '>', '<=', '>='].includes(init.op)) return 'flag';
      return null;
    case 'Unary': return init.op === '#' ? 'count' : init.op === 'not' ? 'flag' : 'num';
    case 'Index':
      if (init.key.type === 'String') { const s = sanitize(init.key.value); return s ? lowerFirst(s) : null; }
      return null;
    case 'MethodCall': {
      if (['GetService', 'WaitForChild', 'FindFirstChild', 'FindFirstChildOfClass', 'FindFirstDescendant', 'FindFirstChildWhichIsA'].includes(init.name)) {
        const s = strArg(init);
        if (s) return init.name === 'GetService' ? s : lowerFirst(s);
      }
      if (/^Get[A-Z]/.test(init.name)) return lowerFirst(init.name.slice(3));
      if (init.name === 'Clone') return 'clone';
      if (init.name === 'Connect') return 'connection';
      return null;
    }
    case 'Call': {
      const f = init.fn;
      if (f.type === 'Index' && f.key.type === 'String') {
        const root = f.obj.type === 'Name' ? f.obj.name : '';
        if (root === 'Instance' && f.key.value === 'new') { const s = strArg(init); return s ? lowerFirst(s) : 'instance'; }
        if (root === 'string') return 'str';
        if (root === 'table' && f.key.value === 'concat') return 'str';
        if (root === 'math') return f.key.value === 'random' ? 'rnd' : 'num';
        if (/^(?:Vector3|CFrame|Color3|UDim2|Vector2|Enum)$/.test(root)) return lowerFirst(root);
        const s = sanitize(f.key.value);
        if (s && /^(new|create|make)/i.test(s) && root) return lowerFirst(sanitize(root) || 'obj');
      }
      if (f.type === 'Name') {
        if (f.name === 'require') return init.args[0] && init.args[0].type === 'Index' && init.args[0].key.type === 'String' ? lowerFirst(sanitize(init.args[0].key.value) || 'module') : 'module';
        if (f.name === 'tostring') return 'str';
        if (f.name === 'tonumber') return 'num';
        if (f.name === 'setmetatable') return 'obj';
        if (f.name === 'type') return 'kind';
        if (f.name === 'pcall') return 'ok';
        if (f.name === 'ipairs' || f.name === 'pairs') return 'iter';
      }
      return null;
    }
    case 'Name': return null;
    default: return null;
  }
}

// Parameters of the functions Roblox passes to an event's :Connect(), as the Roblox API reference names them. A callback connected to
// `x.PlayerAdded` receives the player who joined; naming its parameter `player` states what the documentation says the value is.
export const SIGNAL_PARAMS = {
  PlayerAdded: ['player'], PlayerRemoving: ['player'], CharacterAdded: ['character'], CharacterRemoving: ['character'], CharacterAppearanceLoaded: ['character'],
  Heartbeat: ['deltaTime'], RenderStepped: ['deltaTime'], PreRender: ['deltaTime'], PreSimulation: ['deltaTime'], PostSimulation: ['deltaTime'], Stepped: ['time', 'deltaTime'],
  Touched: ['otherPart'], TouchEnded: ['otherPart'], InputBegan: ['input', 'gameProcessed'], InputEnded: ['input', 'gameProcessed'], InputChanged: ['input', 'gameProcessed'],
  ChildAdded: ['child'], ChildRemoved: ['child'], DescendantAdded: ['descendant'], DescendantRemoving: ['descendant'], AncestryChanged: ['child', 'parent'],
  Chatted: ['message', 'recipient'], HealthChanged: ['health'], StateChanged: ['oldState', 'newState'], Died: [], Changed: ['property'],
  FocusLost: ['enterPressed', 'inputThatCausedFocusLoss'], Activated: ['inputObject', 'clickCount'], OnServerEvent: ['player'], OnServerInvoke: ['player'],
  AttributeChanged: ['attribute'], Completed: ['playbackState'], MoveToFinished: ['reached'], Triggered: ['player'], MouseClick: ['player'],
  PromptTriggered: ['prompt', 'player'], TextChanged: [], Equipped: ['mouse'], Unequipped: [], Event: [], OnClientEvent: [],
};

/**
 * Evidence about variables that the initialiser alone does not give:
 *   assigned     a local declared without a value (`local x` ... `x = game:GetService("Players")`): its first assignment
 *   callArgs     every call of a local function: what it is called with tells what its parameters are
 *   returns      what a function returns: `local h = configure(c)` where configure returns its local `humanoid`
 *   signalParam  parameters of a callback connected to a Roblox event (SIGNAL_PARAMS)
 */
// What a value is, read from the members the program uses on it (Prompt XXVIII). Each entry is a member that belongs to one kind of Roblox object
// only, in the engine's API (create.roblox.com/docs/reference/engine/classes): a variable read as `x.UserId` or `x:Kick()` is a Player whatever it
// was called. A member several kinds share (Name, Parent, Position, Size, CFrame, Destroy …) decides nothing, and members of two different kinds on
// one variable decide nothing either: the name is evidence, never a guess.
export const MEMBER_KIND = (() => {
  const kinds = {
    player: ['UserId', 'DisplayName', 'Character', 'CharacterAdded', 'CharacterRemoving', 'CharacterAppearanceLoaded', 'Kick', 'LoadCharacter', 'Team', 'TeamColor', 'AccountAge', 'MembershipType', 'GetMouse', 'Backpack', 'PlayerGui', 'PlayerScripts', 'IsFriendsWith', 'GetRankInGroup', 'GetRoleInGroup', 'IsInGroup', 'RespawnLocation', 'Neutral'],
    character: ['HumanoidRootPart'],
    humanoid: ['WalkSpeed', 'JumpPower', 'JumpHeight', 'UseJumpPower', 'MaxHealth', 'TakeDamage', 'MoveTo', 'MoveDirection', 'RootPart', 'Sit', 'PlatformStand', 'ChangeState', 'GetState', 'HipHeight', 'Died', 'StateChanged', 'EquipTool', 'UnequipTools', 'AutoRotate', 'WalkToPoint', 'FloorMaterial', 'DisplayDistanceType', 'GetPlayingAnimationTracks'],
    input: ['KeyCode', 'UserInputType', 'UserInputState'],
    part: ['Anchored', 'CanCollide', 'CanTouch', 'CanQuery', 'BrickColor', 'Material', 'AssemblyLinearVelocity', 'AssemblyAngularVelocity', 'ApplyImpulse', 'Massless', 'GetMass', 'SetNetworkOwner', 'ResizeIncrement'],
    connection: ['Disconnect'],
    remote: ['FireServer', 'FireClient', 'FireAllClients', 'OnClientEvent', 'OnServerEvent'],
    remoteFunction: ['InvokeServer', 'InvokeClient', 'OnServerInvoke', 'OnClientInvoke'],
    camera: ['CameraType', 'CameraSubject', 'FieldOfView', 'ViewportSize', 'WorldToViewportPoint', 'WorldToScreenPoint', 'ScreenPointToRay', 'ViewportPointToRay'],
    tween: ['Completed'],
    track: ['AdjustSpeed', 'AdjustWeight', 'TimePosition', 'IsPlaying', 'GetMarkerReachedSignal'],
  };
  const m = new Map();
  for (const [kind, members] of Object.entries(kinds)) for (const x of members) m.set(x, kind);
  return m;
})();

/** The one kind of object the members used on a variable name, or null (no member that decides, or members of two kinds). */
export function kindFromMembers(members) {
  const kinds = new Set();
  for (const x of members || []) { const k = MEMBER_KIND.get(x); if (k) kinds.add(k); }
  return kinds.size === 1 ? [...kinds][0] : null;
}

// What a parameter is, read from where the program passes it (Prompt OMEGA-NEXUS). Each entry is a function whose documentation names the
// parameter at that position: a value passed as the argument of `player:Kick(x)` is the kick message, of `Instance.new(x)` a class name. Only
// functions whose parameter means one thing are listed (print, warn, tostring take anything and decide nothing).
//   Lua reference manual (lua.org/manual/5.1): error(message), loadstring(string [, chunkname]), setmetatable(table, metatable)
//   Roblox engine API (create.roblox.com/docs/reference/engine): Player:Kick(message), ServiceProvider:GetService(className),
//   Instance:WaitForChild(childName), Instance:FindFirstChild(name), Instance:FindFirstChildOfClass(className), Instance:IsA(className),
//   Instance:GetAttribute(attribute), Instance:SetAttribute(attribute, value), task.wait(duration), task.delay(duration, functionOrThread),
//   task.spawn(functionOrThread), task.defer(functionOrThread), HttpService:JSONDecode(input), HttpService:JSONEncode(input), StarterGui:SetCore(parameterName, value)
export const CALL_ARG_NAMES = {
  method: {
    Kick: ['message'], GetService: ['serviceName'], WaitForChild: ['childName', 'timeOut'], FindFirstChild: ['childName'], FindFirstChildOfClass: ['className'],
    FindFirstChildWhichIsA: ['className'], FindFirstAncestor: ['ancestorName'], FindFirstAncestorOfClass: ['className'], IsA: ['className'],
    GetAttribute: ['attribute'], SetAttribute: ['attribute'], SetCore: ['parameterName'], GetPropertyChangedSignal: ['property'], HttpGet: ['url'],
  },
  global: { error: ['message'], loadstring: ['source', 'chunkName'], setmetatable: [null, 'metatable'], wait: ['seconds'], delay: ['seconds', 'callback'], spawn: ['callback'], pcall: ['callback'], xpcall: ['callback', 'errorHandler'] },
  field: {
    'task.wait': ['duration'], 'task.delay': ['duration', 'callback'], 'task.spawn': ['callback'], 'task.defer': ['callback'], 'coroutine.wrap': ['callback'], 'coroutine.create': ['callback'],
    'Instance.new': ['className', 'parent'], 'string.format': ['format'], 'os.date': ['format'],
  },
};
// A parameter assigned to one of these properties holds that property's value: `label.Text = x` makes x the text. Properties whose name says
// what the value is (Value, Data … say nothing) and that every class spells the same way.
export const PROPERTY_SINKS = new Map([['Text', 'text'], ['Parent', 'parent'], ['Name', 'name'], ['CFrame', 'cframe'], ['Title', 'title'], ['Image', 'image'], ['Visible', 'visible'], ['Enabled', 'enabled'], ['Transparency', 'transparency'], ['PlaceholderText', 'placeholderText'], ['TextColor3', 'textColor'], ['BackgroundColor3', 'backgroundColor']]);

/** The name the places a value is passed to agree on, or null: documented call arguments first, then property assignments, then "it is called". */
export function nameFromSinks(s) {
  if (!s) return null;
  const one = (set) => (set && set.size === 1 ? [...set][0] : null);
  if (s.args && s.args.size) return one(s.args);
  if (s.props && s.props.size) return one(s.props);
  if (s.called && !s.other) return 'callback';
  return null;
}

/** `on<Signal>` for a function connected to exactly one signal name, or null (none, or several different signals). */
export function handlerName(sigs) {
  if (!sigs || sigs.size !== 1) return null;
  const sig = [...sigs][0];
  return /^[A-Z][A-Za-z0-9]*$/.test(sig) ? `on${sig}` : null;
}

// Enum types that share their name with an object's property (Enum.KeyCode, input.KeyCode): `x.KeyCode.E` is a lookup in `Enum`, not a property read
const ENUM_SHARED = new Set(['KeyCode', 'UserInputType', 'UserInputState', 'Material', 'CameraType', 'HumanoidStateType', 'FloorMaterial']);

function gatherEvidence(chunk, info) {
  const members = new Map();   // Var -> Set of member names read or called on it (x.Name, x:Method())
  const enumLike = new Set();  // Vars read as `x.KeyCode.E` (the Enum table under another name): their members name nothing
  const assigned = new Map();
  const callArgs = new Map();
  const returns = new Map();   // Func node -> returned expressions (single-value returns directly in that function)
  const signalParam = new Map(); // param Id node -> name
  const connected = new Map();   // local function Var -> Set of signal names it is connected to by name (`x.Heartbeat:Connect(f)`)
  const sinks = new Map();       // parameter Var -> { args:Set, props:Set, called:bool, other:bool } — where the program passes it (CALL_ARG_NAMES)
  const sinkOf = (e) => {
    const v = e && e.type === 'Name' ? info.varOf.get(e) : null;
    if (!v || v.kind !== 'param' || v.writes.length) return null;
    if (!sinks.has(v)) sinks.set(v, { args: new Set(), props: new Set(), called: false, other: false });
    return sinks.get(v);
  };
  const recordArgs = (names, args) => { if (names) args.forEach((a, i) => { const s = names[i] ? sinkOf(a) : null; if (s) s.args.add(names[i]); }); };
  const funcStack = [];
  const visit = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (n.type === 'MethodCall') recordArgs(Object.hasOwn(CALL_ARG_NAMES.method, n.name) ? CALL_ARG_NAMES.method[n.name] : null, n.args);
    if (n.type === 'Call') {
      const f = n.fn;
      // a global function the table describes (a local function's parameters are what callArgs reads, from the other side)
      if (f.type === 'Name' && (info.varOf.get(f) || { isGlobal: true }).isGlobal) recordArgs(Object.hasOwn(CALL_ARG_NAMES.global, f.name) ? CALL_ARG_NAMES.global[f.name] : null, n.args);
      if (f.type === 'Index' && f.obj.type === 'Name' && f.key.type === 'String') recordArgs(CALL_ARG_NAMES.field[`${f.obj.name}.${f.key.value}`], n.args);
      const s = sinkOf(f);
      if (s) s.called = true;
    }
    // passed anywhere as an argument: it may be anything there, so "it is called" alone no longer names it
    if (n.type === 'Call' || n.type === 'MethodCall') n.args.forEach((a) => { const t = sinkOf(a); if (t) t.other = true; });
    if (n.type === 'Assign' && n.targets.length === n.values.length) {
      n.targets.forEach((t, i) => {
        if (t.type === 'Index' && t.key && t.key.type === 'String' && PROPERTY_SINKS.has(t.key.value)) { const s = sinkOf(n.values[i]); if (s) s.props.add(PROPERTY_SINKS.get(t.key.value)); }
      });
    }
    if (n.type === 'Func') { funcStack.push(n); returns.set(n, []); }
    if (n.type === 'Return' && funcStack.length) returns.get(funcStack[funcStack.length - 1]).push(n.values.length === 1 ? n.values[0] : null);
    if (n.type === 'Assign' && n.targets.length === n.values.length) {
      n.targets.forEach((t, i) => {
        if (t.type !== 'Name') return;
        const v = info.varOf.get(t);
        if (v && !v.isGlobal && !assigned.has(v)) assigned.set(v, n.values[i]);
      });
    }
    if (n.type === 'Index' && n.obj && n.obj.type === 'Index' && n.obj.key && n.obj.key.type === 'String' && ENUM_SHARED.has(n.obj.key.value) && n.obj.obj && n.obj.obj.type === 'Name') {
      const v = info.varOf.get(n.obj.obj);
      if (v) enumLike.add(v);
    }
    if ((n.type === 'Index' && n.key && n.key.type === 'String') || n.type === 'MethodCall') {
      const v = n.obj && n.obj.type === 'Name' ? info.varOf.get(n.obj) : null;
      if (v && !v.isGlobal) { if (!members.has(v)) members.set(v, new Set()); members.get(v).add(n.type === 'MethodCall' ? n.name : n.key.value); }
    }
    if (n.type === 'Call' && n.fn.type === 'Name') {
      const v = info.varOf.get(n.fn);
      if (v && !v.isGlobal) { if (!callArgs.has(v)) callArgs.set(v, []); callArgs.get(v).push(n.args); }
    }
    if (n.type === 'MethodCall' && /^(?:Connect|Once|ConnectParallel|Wait)$/.test(n.name) && n.args[0] && n.args[0].type === 'Func') {
      const sig = n.obj.type === 'Index' && n.obj.key.type === 'String' ? n.obj.key.value : null;
      const names = sig && SIGNAL_PARAMS[sig];
      if (names) n.args[0].params.forEach((p, i) => { if (names[i]) signalParam.set(p, names[i]); });
    }
    // a local function handed to `x.<Signal>:Connect(f)` by name: the handler of that signal (`onPlayerAdded`), and its parameters are the
    // signal's documented arguments, as for an inline callback
    if (n.type === 'MethodCall' && /^(?:Connect|Once|ConnectParallel)$/.test(n.name) && n.args.length === 1 && n.args[0].type === 'Name') {
      const sig = n.obj.type === 'Index' && n.obj.key.type === 'String' && /^[A-Z][A-Za-z0-9]*$/.test(n.obj.key.value) ? n.obj.key.value : null;
      const v = info.varOf.get(n.args[0]);
      if (sig && v && !v.isGlobal) { if (!connected.has(v)) connected.set(v, new Set()); connected.get(v).add(sig); }
    }
    for (const k of Object.keys(n)) if (k !== 'line' && k !== 'comments' && n[k] && typeof n[k] === 'object') visit(n[k]);
    if (n.type === 'Func') funcStack.pop();
  };
  visit(chunk);
  for (const [v, sigs] of connected) {
    const f = v.init && v.init.type === 'Func' && !v.writes.length ? v.init : null;
    const names = f && sigs.size === 1 ? SIGNAL_PARAMS[[...sigs][0]] : null;
    if (names) f.params.forEach((p, i) => { if (names[i] && !signalParam.has(p)) signalParam.set(p, names[i]); });
  }
  return { assigned, callArgs, returns, signalParam, members, enumLike, sinks, connected };
}

function forInHints(stmt) {
  const call = stmt.exprs[0];
  const f = call && call.type === 'Call' && call.fn.type === 'Name' ? call.fn.name : null;
  if (f === 'ipairs') return ['index', 'item'];
  if (f === 'pairs') return ['key', 'value'];
  if (f === 'next') return ['key', 'value'];
  return [];
}

/**
 * Rename obfuscated locals in place.
 * @param {object} chunk
 * @param {{mode?: 'smart'|'all'}} [options]
 * @returns {{renamed: number}}
 */
export function renamePass(chunk, options = {}) {
  const mode = options.mode || 'smart';
  const roleHints = options.roleHints || null;   // Map<Id node, {name}>: optional, from NEXUS
  const info = analyze(chunk);
  const vars = info.vars;
  if (!vars.length) return { changed: 0, renamed: 0 };

  // Decide what counts as mangled in this script: rename everything if most names are machine-made.
  // Short names alone are what people write in small programs (`local M = {}`, `function M.add(a, b)`): they count as a minifier's only when
  // machine-made names are there too, or the program is large enough for "mostly one or two letters" to be a pattern. (Prompt XXVIII: a
  // plain module had `M`, `a`, `b` replaced by `tbl`, `param`, `param1` — the author's names traded for placeholders.)
  // A minifier hands names out in runs (a, b, c, d …): four or more distinct short names are its pattern, two or three are a person's.
  const machine = vars.filter((v) => looksObfuscated(v.name)).length;
  const shortOnes = vars.filter((v) => !looksObfuscated(v.name) && isShortName(v.name));
  const mangled = machine + shortOnes.length;
  const wholesale = mode === 'all' || machine / vars.length > 0.5 || (mangled / vars.length > 0.5 && (machine > 0 || vars.length >= 12 || new Set(shortOnes.map((v) => v.name)).size >= 4));
  // When most names are machine made even `i` or `x` carries no information; `self` and `_` always stay. Otherwise a short name (`a`, `t`) is
  // renamed only when the program states a better one (a role, its initialiser, what it is used as) — never traded for a placeholder.
  //
  // A readable name a person wrote (`player`, `targetPart`, `onDone`) is not machine made however many machine-made names surround it: an
  // obfuscator that renamed most locals but kept some parameters, or a decompiler that recovered debug names for some functions, leaves names
  // the author chose. Wholesale mode used to rename those too, and with no evidence for a better name they became `param`, `param1`, `param2`
  // (Prompt OMEGA-NEXUS: the site's "param" output). They are kept unless the person asked to rename every local (mode 'all'), or the script
  // shows the signature of a word-list name generator (several locals named after standard globals: `print`, `pcall`, `string` …), whose
  // readable names are decoys rather than the author's.
  const decoys = vars.filter((v) => STDLIB_GLOBALS.has(v.name) || DECOY_WORDS.has(v.name)).length;
  const keepAuthored = mode !== 'all' && decoys < 3;
  // machine-made names that are random letters only (`iGUjwMBikQ`): some of the generator's names will look like words by chance
  const randomLetters = vars.filter((v) => /^[A-Za-z]{6,}$/.test(v.name) && looksObfuscated(v.name)).length;
  const strictAuthored = randomLetters >= 3 && randomLetters * 10 >= machine * 3;
  // a generator that writes every name as `_` + lowercase letters (Obscura: `_whhovvle`, `_ccuvelis`): in such a script a leading underscore
  // is its scheme, not an author's, and those names are not protected
  const underNames = new Set(vars.map((v) => v.name).filter((n) => /^_+[a-z][a-z_]*$/.test(n)));
  // the same with mixed case (simple_html: `_YKcinggn`, `_rmiiMCBF`, `_EcjoSloB`): `_` + letters, most of them plainly machine made
  const underLetters = [...new Set(vars.map((v) => v.name).filter((n) => /^_[A-Za-z]{5,}$/.test(n)))];
  const underScheme = (underNames.size >= 6 && vars.filter((v) => v.name.startsWith('_')).length * 2 >= vars.length)
    || (underLetters.length >= 6 && underLetters.filter((n) => looksObfuscated(n)).length * 2 >= underLetters.length);
  const eligible = (v) => {
    if (v.name === 'self' || v.name === '_') return false;
    if (keepAuthored && authoredName(v.name, strictAuthored) && !(underScheme && v.name.startsWith('_'))) return false;
    // an upper-case acronym (`UI`, `GUI`, `HRP`, `ESP`) in a script whose names are not a minifier's is a name its author chose: it is not
    // traded for one inferred from its initialiser (a plain loader had its `UI` renamed after the library URL)
    if (!wholesale && mode !== 'all' && /^[A-Z][A-Z0-9]{1,3}$/.test(v.name)) return false;
    return wholesale || looksObfuscated(v.name) || isShortName(v.name);
  };
  const weak = (v) => !wholesale && !looksObfuscated(v.name);

  // Names that must not be introduced: every global used anywhere, plus the standard library.
  const usedFree = new Set([...info.globals.keys(), ...STDLIB_GLOBALS]);
  const taken = new Map();   // Var -> final name once decided
  const inScope = new Map(); // Scope -> names already given to variables declared directly in it
  const claim = (v, name) => {
    taken.set(v, name);
    if (!inScope.has(v.scope)) inScope.set(v.scope, new Set());
    inScope.get(v.scope).add(name);
  };
  for (const v of vars) if (!eligible(v)) claim(v, v.name);
  let renamed = 0;

  // Hints for loop variables.
  const loopHint = new Map();
  walk(chunk, (n) => {
    if (n.type === 'GenFor') forInHints(n).forEach((h, i) => { if (n.ids[i]) loopHint.set(n.ids[i], h); });
    if (n.type === 'NumFor') loopHint.set(n.id, 'i');
  });

  const conflicts = (v, candidate) => {
    if (usedFree.has(candidate) || RESERVED_NAMES.has(candidate)) return true;
    const sibling = inScope.get(v.scope);
    if (sibling && sibling.has(candidate)) return true;
    for (const w of v.scope.used) {
      if (w === v) continue;
      const name = taken.get(w);
      if (name === candidate) return true;
      if (name === undefined && w.isGlobal && w.name === candidate) return true;
    }
    // an eligible, not-yet-renamed variable keeps its old name until its turn
    for (const w of v.scope.used) if (w !== v && !taken.has(w) && w.name === candidate) return true;
    // declared deeper inside v's scope with the same final name would shadow it when used there
    return false;
  };

  const ev = gatherEvidence(chunk, info);
  const funcNode = (fv) => (fv && fv.init && fv.init.type === 'Func' ? fv.init : null);
  // a name that carries meaning: one the program kept, or one this pass can state from evidence (depth-limited: hints can refer to each other)
  const meaningOf = (w, depth = 0) => {
    if (!w || w.isGlobal) return null;
    if (!eligible(w)) return isMachineName(w.name) ? null : w.name;
    if (depth > 3) return null;
    return evidenceHint(w, depth + 1);
  };
  const GENERIC_HINTS = new Set(['fn', 'tbl', 'list', 'str', 'num', 'flag', 'value', 'param', 'obj', 'iter', 'count', 'rnd', 'kind', 'ok', 'module', 'instance']);
  const TYPE_ONLY = new Set(['fn', 'tbl', 'list', 'str', 'num', 'flag', 'value', 'param', 'obj', 'iter', 'rnd', 'instance', 'helpers']);   // say what type a value has, not what it is
  const exprHint = (e, depth) => {
    if (!e) return null;
    if (e.type === 'Name') { const w = info.varOf.get(e); return w ? meaningOf(w, depth) : null; }
    const h = hintFromInit(e);
    if (h) return h;
    // the result of a local function that returns one variable everywhere it returns
    if (e.type === 'Call' && e.fn.type === 'Name') {
      const f = funcNode(info.varOf.get(e.fn));
      const rets = f ? ev.returns.get(f) : null;
      if (rets && rets.length && rets.every((r) => r && r.type === 'Name')) {
        const vars = new Set(rets.map((r) => info.varOf.get(r)));
        if (vars.size === 1) { const only = [...vars][0]; const m = only && depth < 4 ? meaningOf(only, depth + 1) : null; if (m && !GENERIC_HINTS.has(m)) return m; }
      }
    }
    return null;
  };
  const paramIndex = (v) => {
    for (const fv of ev.callArgs.keys()) {
      const f = funcNode(fv);
      if (f) { const i = f.params.indexOf(v.decl); if (i >= 0) return { fv, i }; }
    }
    return null;
  };
  function evidenceHint(v, depth = 0) {
    if (v.kind === 'for') return loopHint.get(v.decl) || null;
    let h = v.init && v.init.type !== 'Nil' ? exprHint(v.init, depth) : null;
    if (!h && (!v.init || v.init.type === 'Nil') && ev.assigned.has(v)) h = exprHint(ev.assigned.get(v), depth);
    if (!h && v.kind === 'param') {
      h = ev.signalParam.get(v.decl) || null;
      if (!h) {
        // every call site passes something whose meaning is known, and they all agree
        const at = paramIndex(v);
        if (at) {
          const seen = ev.callArgs.get(at.fv).map((args) => (args[at.i] ? exprHint(args[at.i], depth + 1) : null));
          if (seen.length && seen.every((x) => x && x === seen[0]) && !GENERIC_HINTS.has(seen[0])) h = seen[0];
        }
      }
      // where the function passes it: the documented parameter of the API it reaches (`x:Kick(p)` → message), the property it sets, or "called"
      if (!h) h = nameFromSinks(ev.sinks.get(v));
    }
    // a function the program connects to one signal, by name and never reassigned: that signal's handler (`onHeartbeat`); its initialiser
    // only says "a function" (`fn`)
    if ((!h || h === 'fn') && funcNode(v) && !v.writes.length) h = handlerName(ev.connected.get(v)) || h;
    // last: the word a suffixing renamer kept (`width__7` → width), when it reads as an author's name
    if (!h) { const m = SUFFIXED.exec(v.name); if (m && authoredName(m[1])) h = m[1]; }
    return h;
  }

  const pick = (v) => {
    let base = null;
    // evidence from how the variable is used and what it is related to (src/nexus/roles.js); consulted first
    const role = roleHints && v.decl ? roleHints.get(v.decl) : null;
    // a role read from the callee alone ("result of GetService()" → service) says less than the initialiser's own argument
    // (game:GetService("Players") → Players): three services must not become service, service1, service2 (Prompt XXVIII)
    const stated = role && role.rule === 'result-of-call' && v.init ? hintFromInit(v.init) : null;
    if (role && isIdentifier(role.name) && !(stated && isIdentifier(stated) && stated !== role.name)) base = role.name;
    if (!base && v.kind === 'for') base = loopHint.get(v.decl) || null;
    if (!base) base = evidenceHint(v);
    if (!base && v.init) base = hintFromInit(v.init);
    // what the program does with it: the members it reads or calls on it name the kind of object (Prompt XXVIII)
    const holdsEnum = [v.init, ev.assigned.get(v)].some((e) => e && e.type === 'Name' && e.name === 'Enum');
    // only a variable that holds one value: a register a decompiler reuses for several values would be named after one of them
    const oneValue = v.init ? v.writes.length === 0 : v.writes.length <= 1;
    if (!base && v.kind !== 'for' && oneValue && !ev.enumLike.has(v) && !holdsEnum) base = kindFromMembers(ev.members.get(v));
    // a person's short name stays unless the evidence names it (a type-only fallback is not evidence)
    if (weak(v) && (!base || TYPE_ONLY.has(base) || !isIdentifier(base))) return v.name;
    if (!base && v.kind === 'param') base = 'param';
    if (!base && v.kind === 'localfunc') base = 'fn';
    if (!base) base = 'value';
    if (!isIdentifier(base)) base = 'value';
    // a numeric suffix is added only when the plain name would clash
    let candidate = base;
    for (let n = 1; conflicts(v, candidate); n++) candidate = base + n;
    return candidate;
  };

  for (const v of vars) {
    if (taken.has(v)) continue;
    const name = pick(v);
    claim(v, name);
    if (name !== v.name) {
      renamed++;
      v.decl.name = name;
      for (const r of v.reads) r.name = name;
      for (const w of v.writes) w.name = name;
    }
  }
  // `self` of methods is implicit, nothing to rename; declarations through Local ids were updated above.
  return { changed: renamed, renamed };
}
