// Static checks that stand in for a compiler. The C can only be built in CloudPebble,
// so a mistake gcc would catch instantly otherwise costs a whole build cycle to find.
// These are the classes that have actually bitten:
//   • a static function called above its definition, with no prototype — a hard -Werror
//   • unbalanced braces after a scripted patch
//   • the three version strings drifting apart (main.c / index.js / server.js)
//   • a MESSAGE_KEY_* the phone side never mentions — silent at build time
//   • a misspelled SDK name, a name nothing declares, a missing snprintf argument
//   • ES6 in the phone code: the SDK bundles it without a transpiler
// Run: node test/check_source.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { suite } = require('./sim');

const T = suite('source checks');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const BSLASH = String.fromCharCode(92);

// Blank out comments and string literals, keeping every newline so line numbers hold.
function strip(src) {
  let out = '', i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '*') {
      const e = src.indexOf('*/', i + 2), stop = e < 0 ? n : e + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, ' '); i = stop; continue;
    }
    if (c === '/' && d === '/') {
      const e = src.indexOf('\n', i), stop = e < 0 ? n : e;
      out += src.slice(i, stop).replace(/[^\n]/g, ' '); i = stop; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c) { if (src[j] === BSLASH) j++; j++; }
      const stop = Math.min(j + 1, n);
      out += ' '.repeat(stop - i); i = stop; continue;
    }
    out += c; i++;
  }
  return out;
}
// Same walk, but string literals are copied through instead of blanked: the message-key
// check needs the strings and must not see key names that only appear in prose.
function stripComments(src) {
  let out = '', i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i], d = src[i + 1];
    if (ch === '/' && d === '*') {
      const e = src.indexOf('*/', i + 2), stop = e < 0 ? n : e + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, ' '); i = stop; continue;
    }
    if (ch === '/' && d === '/') {
      const e = src.indexOf('\n', i), stop = e < 0 ? n : e;
      out += src.slice(i, stop).replace(/[^\n]/g, ' '); i = stop; continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n && src[j] !== ch) { if (src[j] === BSLASH) j++; j++; }
      const stop = Math.min(j + 1, n);
      out += src.slice(i, stop); i = stop; continue;
    }
    out += ch; i++;
  }
  return out;
}
const lineOf = (src, idx) => src.slice(0, idx).split('\n').length;

const cSrc = read('src/c/main.c');
const jsSrc = read('src/pkjs/index.js');
const svSrc = read('server/server.js');
const c = strip(cSrc);

// ---- 1. no static function may be used above its declaration ----
// This is the one that broke the v3.0 nag build: a BACK_M update in inbox() drops a
// FINISH? prompt by calling restore_prev_state(), which lives 90 lines further down.
const defs = new Map(), protos = new Set();
const sigRe = /^[ \t]*static\b[\w\s\*]*?(\w+)\s*\(([^)]*)\)\s*(\{|;)/gm;
for (let m; (m = sigRe.exec(c)); ) {
  if (m[3] === ';') protos.add(m[1]);
  else if (!defs.has(m[1])) defs.set(m[1], lineOf(c, m.index));
}
const early = [];
for (let m, callRe = /\b(\w+)\s*\(/g; (m = callRe.exec(c)); ) {
  const name = m[1], ln = lineOf(c, m.index);
  if (defs.has(name) && !protos.has(name) && ln < defs.get(name))
    early.push(name + '() at line ' + ln + ', defined at ' + defs.get(name));
}
T.check(defs.size + ' static functions, none used above its declaration',
        early.length === 0, early.join(' | '));

// ---- 2. main.c brace and paren balance (scripted patches have broken this before) ----
{
  const b = (c.match(/\{/g) || []).length - (c.match(/\}/g) || []).length;
  const p = (c.match(/\(/g) || []).length - (c.match(/\)/g) || []).length;
  T.check('main.c braces and parens balance', b === 0 && p === 0,
          'braces ' + b + ', parens ' + p);
}

// The JS gets a real parse instead of brace counting: strip() cannot tokenise regex
// literals (a /.../ holding {10} or // looks like a brace or a comment to it), and node
// will tell us the truth for free. Parse only — nothing here executes.
for (const [f, src] of [['index.js', jsSrc], ['server.js', svSrc], ['qr.js', read('server/qr.js')]]) {
  let err = '';
  try { new vm.Script(src, { filename: f }); } catch (e) { err = e.message; }
  T.check(f + ' parses', err === '', err);
}

// ---- 3. the three versions must agree ----
const ver = {
  'main.c': (cSrc.match(/#define\s+APP_VERSION\s+"([^"]+)"/) || [])[1],
  'index.js': (jsSrc.match(/JS_VERSION\s*=\s*"([^"]+)"/) || [])[1],
  'server.js': (svSrc.match(/VERSION\s*=\s*'([^']+)'/) || [])[1],
};
const vals = Object.values(ver);
T.check('all three version strings are set', vals.every(Boolean), JSON.stringify(ver));
T.check('...and they agree', new Set(vals).size === 1,
        Object.keys(ver).map((k) => k + '=' + ver[k]).join(' '));

// ---- 4. every MESSAGE_KEY_* must exist on the phone side too ----
// Neither file declares the keys — the CloudPebble project does — so a typo on one
// side is invisible at build time and just means the message never arrives.
const cCode = stripComments(cSrc), jsCode = stripComments(jsSrc);
const cKeys = new Set((cCode.match(/MESSAGE_KEY_(\w+)/g) || []).map((k) => k.slice(12)));
// The phone names keys three ways — msg["K"] = v, { "K": v } and payload.K — so take
// every all-caps quoted token plus every all-caps payload field.
const jsKeys = new Set([
  ...(jsCode.match(/"([A-Z][A-Z0-9_]{2,})"/g) || []).map((s) => s.slice(1, -1)),
  ...(jsCode.match(/\b(?:payload|p)\.([A-Z][A-Z0-9_]{2,})/g) || []).map((s) => s.split('.')[1]),
]);
const orphan = [...cKeys].filter((k) => !jsKeys.has(k));
T.check(cKeys.size + ' message keys in main.c, all known to the phone',
        orphan.length === 0, orphan.join(', '));
// The reverse direction needs a narrower set: a key is only a key where it is used as
// one — "K": or msg["K"] or payload.K — otherwise xhr.open("POST") reads as a key name.
const jsKeysUsed = new Set([
  ...(jsCode.match(/"([A-Z][A-Z0-9_]{2,})"\s*[:\]]/g) || []).map((s) => s.split('"')[1]),
  ...(jsCode.match(/\b(?:payload|p)\.([A-Z][A-Z0-9_]{2,})/g) || []).map((s) => s.split('.')[1]),
]);
const strayJs = [...jsKeysUsed].filter((k) => !cKeys.has(k));
T.check(jsKeysUsed.size + ' keys used on the phone, none the watch never reads',
        strayJs.length === 0, strayJs.join(', '));
// MESSAGE_KEY_* expands from a header generated out of package.json (or the CloudPebble
// project settings), so a key missing there is an undeclared identifier.
const pkg = JSON.parse(read('package.json'));
const declared = new Set(pkg.pebble.messageKeys);
const undeclaredKeys = [...cKeys, ...jsKeysUsed].filter((k) => !declared.has(k));
const unusedKeys = [...declared].filter((k) => !cKeys.has(k));
T.check(declared.size + ' keys declared in package.json: all that are used, and no other',
        !undeclaredKeys.length && !unusedKeys.length, undeclaredKeys.concat(unusedKeys).join(', '));
T.check('package.json carries the same version', pkg.version === vals[0] + '.0', pkg.version);

// ---- 5. ES5 only on the phone ----
{
  const bare = strip(jsSrc), es6 = [];
  for (const [name, re] of [['arrow function', /=>/], ['spread', /\.\.\./], ['template literal', /`/],
       ['const', /\bconst\s/], ['let', /\blet\s/], ['class', /\bclass\s/], ['for...of', /\bfor\s*\([^;)]*\bof\b/]])
    if (re.test(bare)) es6.push(name);
  T.check('index.js is ES5 only', !es6.length, es6.join(', '));
}

// ---- 6. one argument per conversion in every snprintf ----
{
  const bad = [];
  for (const m of cCode.matchAll(/snprintf\(/g)) {
    // split the call into its top-level arguments
    const args = [''];
    let i = m.index + m[0].length, depth = 1, quoted = false;
    for (; i < cCode.length && depth > 0; i++) {
      const ch = cCode[i];
      if (quoted) { if (ch === BSLASH) args[args.length - 1] += cCode[i++]; else if (ch === '"') quoted = false; }
      else if (ch === '"') quoted = true;
      else if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === ',' && depth === 1) { args.push(''); continue; }
      args[args.length - 1] += cCode[i];
    }
    if (args.length < 3 || !/^\s*"/.test(args[2])) continue;        // a format chosen by ?: is not a literal
    const convs = (args[2].match(/%[-+ #0-9.l]*[a-zA-Z%]/g) || []).filter((x) => x !== '%%').length;
    if (args.length !== convs + 3) bad.push('line ' + lineOf(cCode, m.index) + ': ' + convs + ' vs ' + (args.length - 3));
  }
  T.check('every snprintf has one argument per conversion', !bad.length, bad.join(' | '));
}

// ---- 7. every name main.c uses is declared somewhere ----
// sdk_symbols.txt is the API index scraped from developer.repebble.com: a whitelist, so a
// stray word costs nothing and a missing one costs a false alarm.
{
  const sdk = new Set(read('test/sdk_symbols.txt').split('\n').map((l) => l.trim()).filter((l) => l && l[0] !== '#'));
  const known = new Set(('if else for while do switch case default break continue return sizeof static const struct enum ' +
    'typedef void int char bool true false long short unsigned signed uint8_t int8_t uint16_t int16_t uint32_t int32_t ' +
    'uint64_t size_t time_t tm malloc free memcpy memset memmove strncpy strlen strcmp snprintf time abs main NULL ' +
    'PBL_HEALTH PBL_COLOR ifdef ifndef endif define include undef defined pebble h').split(' '));
  (cCode.match(/#define\s+(\w+)/g) || []).forEach((x) => known.add(x.split(/\s+/)[1]));
  for (const k of defs.keys()) known.add(k);
  (c.match(/enum\s*\{([^}]*)\}\s*\w*/g) || []).forEach((b) => b.match(/\w+/g).forEach((n) => known.add(n)));
  // struct members and type names
  (c.match(/struct\s*\{([^}]*)\}\s*\w+/g) || []).forEach((b) => b.match(/\w+/g).forEach((n) => known.add(n)));
  const addDecl = (set, stmt) => {            // "static int a, b[2], *d = 0" -> a b d
    let flat = stmt;
    for (let k = 0; k < 6; k++) flat = flat.replace(/\([^()]*\)|\[[^\[\]]*\]|\{[^{}]*\}/g, ' ');
    flat.split(',').forEach((part) => { const q = part.split('=')[0].match(/(\w+)\s*$/); if (q) set.add(q[1]); });
  };
  for (const m of c.matchAll(/^static\b[^;(]*?(?:=[^;]*)?;/gm)) addDecl(known, m[0].slice(0, -1));
  for (const m of c.matchAll(/^static\s+const\s+[^;]*;/gm))
    (m[0].match(/\b(\w+)\s*\[\s*\w*\s*\]\s*=/g) || []).forEach((x) => known.add(x.match(/\w+/)[0]));
  const lost = [];
  for (let fm, re = /^(?:static\s+)?[\w \*]+?\b(\w+)\(([^;{]*)\)\s*\{/gm; (fm = re.exec(c)); ) {
    let at = fm.index + fm[0].length, end = at, d = 1;
    while (d) { if (c[end] === '{') d++; else if (c[end] === '}') d--; end++; }
    const body = c.slice(at, end).replace(/^#.*$/gm, ';'), names = new Set();
    fm[2].split(',').forEach((a) => { const q = a.match(/(\w+)\s*$/); if (q) names.add(q[1]); });
    for (const m of body.matchAll(/(?:^|[;{}:(])\s*((?:static\s+)?(?:const\s+)?(?:struct\s+)?[A-Za-z_]\w*\s*(?:\*+\s*|\s)(?!=)[A-Za-z_]\w*\s*(?=[=;,\[])[^;]*)/g))
      if (!/^\s*(return|case|goto|else)\b/.test(m[1])) addDecl(names, m[1]);
    for (const m of body.matchAll(/(\.|->)?\s*\b([A-Za-z_]\w*)\b/g)) {
      const id = m[2];
      if (m[1] || names.has(id) || known.has(id) || sdk.has(id) || id.startsWith('MESSAGE_KEY_')) continue;
      lost.push(id + ' in ' + fm[1] + '() line ' + lineOf(c, at + m.index)); names.add(id);
    }
  }
  T.check('every name used in main.c is declared or in the SDK', !lost.length, lost.slice(0, 12).join(', '));
}
// ---- 8. nothing private outside private/ (that folder is not in the published copy) ----
if (fs.existsSync(path.join(root, 'private', 'strings.txt'))) {
  const secret = read('private/strings.txt').split('\n').map((l) => l.trim().toLowerCase()).filter(Boolean);
  const leaks = [];
  const walk = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).forEach((e) => {
    const f = path.posix.join(dir, e.name);
    if (e.isDirectory()) { if (!/^(\.git|private|node_modules|server\/data|test\/\.tmp.*)$/.test(f)) walk(f); return; }
    const text = fs.readFileSync(path.join(root, f), 'latin1').toLowerCase();
    secret.filter((w) => text.includes(w)).forEach((w) => leaks.push(f + ': ' + w));
  });
  walk('.');
  T.check('no private names or addresses in the files that will be published', !leaks.length, leaks.join(' | '));
}
console.log('  keys (' + cKeys.size + ', must match the CloudPebble project): ' +
            [...cKeys].sort().join(' '));

process.exit(T.done() ? 0 : 1);
