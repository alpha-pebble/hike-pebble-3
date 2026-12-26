// ============================================================================
// Minimal QR encoder — just enough to render a short uppercase URL.
// Zero dependencies, because the whole backend is one file plus this one.
//
// Scope on purpose: alphanumeric mode, error-correction level L, versions 2 and 3
// (25x25 and 29x29 modules). That covers "HTTPS://HOST/U/XXXXXXXXXX" for any
// reasonable host: 47 characters fit in version 2, 77 in version 3.
//
// Alphanumeric mode is what keeps the code small, and it is why the URL must be
// UPPERCASE: the mode's charset is 0-9 A-Z and " $%*+-./:" only. Host names are
// case-insensitive anyway, and the space id is generated in uppercase base32.
//
// The watch renders the returned bit matrix directly (one byte-packed row-major
// bitmap, ~79 bytes for version 2), so neither the phone nor the watch needs any
// QR code at all.
// ============================================================================

// ---------- GF(256) for Reed-Solomon ----------
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(function () {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x; LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;              // the QR field polynomial
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();
const gmul = (a, b) => (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];

// generator polynomial for n EC codewords, highest degree first
function rsGen(n) {
  let g = [1];
  for (let i = 0; i < n; i++) {
    const r = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      r[j] ^= g[j];
      r[j + 1] ^= gmul(g[j], EXP[i]);
    }
    g = r;
  }
  return g;
}
function rsEncode(data, n) {
  const g = rsGen(n);
  const res = data.slice().concat(new Array(n).fill(0));
  for (let i = 0; i < data.length; i++) {
    const c = res[i];
    if (!c) continue;
    for (let j = 0; j < g.length; j++) res[i + j] ^= gmul(g[j], c);
  }
  return res.slice(data.length);
}

// ---------- alphanumeric encoding ----------
const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
// version -> { size, data codewords, ec codewords } at level L, single block
const VERSIONS = {
  2: { size: 25, data: 34, ec: 10, align: 18 },
  3: { size: 29, data: 55, ec: 15, align: 22 }
};

function alnumBits(text) {
  const bits = [];
  const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  push(0b0010, 4);                          // alphanumeric mode indicator
  push(text.length, 9);                     // char count, 9 bits for versions 1-9
  for (let i = 0; i < text.length; i += 2) {
    const a = ALNUM.indexOf(text[i]);
    if (a < 0) throw new Error('character not encodable in alphanumeric mode: ' + text[i]);
    if (i + 1 < text.length) {
      const b = ALNUM.indexOf(text[i + 1]);
      if (b < 0) throw new Error('character not encodable in alphanumeric mode: ' + text[i + 1]);
      push(a * 45 + b, 11);
    } else {
      push(a, 6);
    }
  }
  return bits;
}

function codewords(text, v) {
  const spec = VERSIONS[v];
  const cap = spec.data * 8;
  const bits = alnumBits(text);
  if (bits.length > cap) return null;                       // try a bigger version
  for (let i = 0; i < 4 && bits.length < cap; i++) bits.push(0);   // terminator
  while (bits.length % 8) bits.push(0);
  const words = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    words.push(b);
  }
  const PAD = [0xEC, 0x11];
  for (let i = 0; words.length < spec.data; i++) words.push(PAD[i % 2]);
  return words.concat(rsEncode(words, spec.ec));            // single block: data then EC
}

// ---------- module placement ----------
function blank(size) {
  const m = [], r = [];
  for (let i = 0; i < size; i++) { m.push(new Uint8Array(size)); r.push(new Uint8Array(size)); }
  return { m: m, res: r };
}
function placeFinder(g, row, col) {
  for (let i = -1; i <= 7; i++) {
    for (let j = -1; j <= 7; j++) {
      const r = row + i, c = col + j;
      if (r < 0 || c < 0 || r >= g.m.length || c >= g.m.length) continue;
      const edge = (i === 0 || i === 6 || j === 0 || j === 6) && i >= 0 && i <= 6 && j >= 0 && j <= 6;
      const core = i >= 2 && i <= 4 && j >= 2 && j <= 4;
      g.m[r][c] = (edge || core) ? 1 : 0;   // the -1/7 ring is the separator: light
      g.res[r][c] = 1;
    }
  }
}
function placeAlign(g, cr, cc) {
  for (let i = -2; i <= 2; i++) {
    for (let j = -2; j <= 2; j++) {
      const outer = Math.abs(i) === 2 || Math.abs(j) === 2;
      g.m[cr + i][cc + j] = (outer || (i === 0 && j === 0)) ? 1 : 0;
      g.res[cr + i][cc + j] = 1;
    }
  }
}
function reserveFormat(g) {
  const n = g.m.length;
  for (let i = 0; i <= 8; i++) {
    if (!g.res[8][i]) { g.res[8][i] = 1; g.m[8][i] = 0; }
    if (!g.res[i][8]) { g.res[i][8] = 1; g.m[i][8] = 0; }
  }
  for (let i = 0; i < 8; i++) {
    g.res[8][n - 1 - i] = 1; g.m[8][n - 1 - i] = 0;
    g.res[n - 1 - i][8] = 1; g.m[n - 1 - i][8] = 0;
  }
  g.m[n - 8][8] = 1; g.res[n - 8][8] = 1;                   // the always-dark module
}
function skeleton(v) {
  const spec = VERSIONS[v];
  const n = spec.size;
  const g = blank(n);
  placeFinder(g, 0, 0); placeFinder(g, 0, n - 7); placeFinder(g, n - 7, 0);
  for (let i = 8; i < n - 8; i++) {                          // timing patterns
    const bit = (i % 2 === 0) ? 1 : 0;
    g.m[6][i] = bit; g.res[6][i] = 1;
    g.m[i][6] = bit; g.res[i][6] = 1;
  }
  placeAlign(g, spec.align, spec.align);
  reserveFormat(g);
  return g;
}
// data goes in two-module columns, right to left, snaking up then down
function placeData(g, words) {
  const n = g.m.length;
  const bits = [];
  for (const w of words) for (let i = 7; i >= 0; i--) bits.push((w >> i) & 1);
  let k = 0, up = true;
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col--;                                    // skip the vertical timing line
    for (let step = 0; step < n; step++) {
      const row = up ? (n - 1 - step) : step;
      for (const c of [col, col - 1]) {
        if (g.res[row][c]) continue;
        g.m[row][c] = (k < bits.length) ? bits[k] : 0;
        k++;
      }
    }
    up = !up;
  }
  return k;
}
const MASKS = [
  (i, j) => (i + j) % 2 === 0,
  (i, j) => i % 2 === 0,
  (i, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i + j) % 2) + ((i * j) % 3)) % 2 === 0
];
function applyMask(g, mask) {
  const n = g.m.length;
  const out = g.m.map((r) => Uint8Array.from(r));
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++)
      if (!g.res[i][j] && MASKS[mask](i, j)) out[i][j] ^= 1;
  return out;
}
// BCH(15,5) format information, then the fixed XOR mask
function formatBits(mask) {
  let v = (0b01 << 3) | mask;                                // 01 = EC level L
  let d = v << 10;
  for (let i = 4; i >= 0; i--) if (d & (1 << (i + 10))) d ^= 0x537 << i;
  return ((v << 10) | d) ^ 0x5412;
}
function placeFormat(m, mask) {
  const n = m.length, f = formatBits(mask);
  const bit = (i) => (f >> i) & 1;
  for (let i = 0; i <= 5; i++) { m[8][i] = bit(i); m[i][8] = bit(14 - i); }
  m[8][7] = bit(6); m[8][8] = bit(7); m[7][8] = bit(8);
  for (let i = 9; i <= 14; i++) m[14 - i][8] = bit(i);
  for (let i = 0; i <= 7; i++) m[8][n - 1 - i] = bit(i);
  for (let i = 8; i <= 14; i++) m[n - 15 + i][8] = bit(i);
  m[n - 8][8] = 1;
}
function penalty(m) {
  const n = m.length;
  let score = 0;
  const run = (get) => {
    for (let a = 0; a < n; a++) {
      let len = 1;
      for (let b = 1; b < n; b++) {
        if (get(a, b) === get(a, b - 1)) len++;
        else { if (len >= 5) score += 3 + (len - 5); len = 1; }
      }
      if (len >= 5) score += 3 + (len - 5);
    }
  };
  run((a, b) => m[a][b]);
  run((a, b) => m[b][a]);
  for (let i = 0; i < n - 1; i++)
    for (let j = 0; j < n - 1; j++) {
      const v = m[i][j];
      if (v === m[i][j + 1] && v === m[i + 1][j] && v === m[i + 1][j + 1]) score += 3;
    }
  const PAT = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const hasPat = (get, a, b) => {
    for (let k = 0; k < 11; k++) if (get(a, b + k) !== PAT[k]) return false;
    return true;
  };
  const revPat = (get, a, b) => {
    for (let k = 0; k < 11; k++) if (get(a, b + k) !== PAT[10 - k]) return false;
    return true;
  };
  for (let a = 0; a < n; a++)
    for (let b = 0; b + 11 <= n; b++) {
      if (hasPat((x, y) => m[x][y], a, b)) score += 40;
      if (revPat((x, y) => m[x][y], a, b)) score += 40;
      if (hasPat((x, y) => m[y][x], a, b)) score += 40;
      if (revPat((x, y) => m[y][x], a, b)) score += 40;
    }
  let dark = 0;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) dark += m[i][j];
  const pct = dark * 100 / (n * n);
  score += 10 * Math.floor(Math.abs(pct - 50) / 5);
  return score;
}

// Encode text (uppercase alphanumeric) and return the finished module matrix.
function encode(text) {
  const t = String(text).toUpperCase();
  for (const v of [2, 3]) {
    const words = codewords(t, v);
    if (!words) continue;
    const g = skeleton(v);
    placeData(g, words);
    let best = null, bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const m = applyMask(g, mask);
      placeFormat(m, mask);
      const sc = penalty(m);
      if (sc < bestScore) { bestScore = sc; best = m; }
    }
    return { size: VERSIONS[v].size, version: v, modules: best };
  }
  throw new Error('text too long for version 3 (max 77 alphanumeric characters)');
}

// Row-major bit packing, MSB first — what the watch blits directly.
function pack(text) {
  const q = encode(text);
  const n = q.size;
  const bytes = Buffer.alloc(Math.ceil(n * n / 8));
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++)
      if (q.modules[i][j]) {
        const k = i * n + j;
        bytes[k >> 3] |= 0x80 >> (k & 7);
      }
  return { size: n, version: q.version, bytes: bytes };
}

module.exports = { encode: encode, pack: pack };
