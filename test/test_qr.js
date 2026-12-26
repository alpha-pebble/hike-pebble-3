// QR encoder (server/qr.js).
//
// The output was verified once against a real, independent decoder: the module
// matrices for five URLs (versions 2 and 3) were rendered to a canvas in a browser
// and decoded with jsQR, and every one came back byte-identical to the input. jsQR
// cannot be used here without adding a dependency, so this suite guards the encoder
// two ways instead: structural invariants that any valid symbol must satisfy, and a
// byte-exact snapshot. **If a snapshot check fails, do not just update the hash** —
// re-run the browser decode first, because a changed matrix means a changed symbol.
//
// Run: node test/test_qr.js
const crypto = require('crypto');
const path = require('path');
const { suite } = require('./sim');
const qr = require(path.join(__dirname, '..', 'server', 'qr.js'));

const T = suite('qr');
const URL_V2 = 'HTTPS://HIKE.ALPHA.FM/U/BOMETWDPGV';
const URL_V3 = 'HTTPS://A-VERY-LONG-SELFHOSTED-DOMAIN.EXAMPLE.ORG/U/QQQQQQQQQQ';

// ---- structure: things every valid QR symbol must have ----
function structure(label, text, wantSize, wantVersion) {
  const q = qr.encode(text);
  const n = q.size, m = q.modules;
  T.check(label + ': version ' + wantVersion + ', ' + wantSize + ' modules',
          q.version === wantVersion && n === wantSize, 'v' + q.version + ' ' + n + 'x' + n);

  const finder = (r, c) => {
    for (let i = 0; i < 7; i++)
      for (let j = 0; j < 7; j++) {
        const edge = (i === 0 || i === 6 || j === 0 || j === 6);
        const core = (i >= 2 && i <= 4 && j >= 2 && j <= 4);
        if (m[r + i][c + j] !== ((edge || core) ? 1 : 0)) return false;
      }
    return true;
  };
  T.check(label + ': three finder patterns',
          finder(0, 0) && finder(0, n - 7) && finder(n - 7, 0));

  // separators: the ring around each finder must be light
  let sep = true;
  for (let i = 0; i < 8; i++) {
    if (m[7][i] || m[i][7]) sep = false;
    if (m[7][n - 1 - i] || m[i][n - 8]) sep = false;
    if (m[n - 8][i] || m[n - 1 - i][7]) sep = false;
  }
  T.check(label + ': finder separators are light', sep);

  let timing = true;
  for (let i = 8; i < n - 8; i++) {
    const want = (i % 2 === 0) ? 1 : 0;
    if (m[6][i] !== want || m[i][6] !== want) timing = false;
  }
  T.check(label + ': timing patterns alternate', timing);

  const c = (wantVersion === 2) ? 18 : 22;
  let align = true;
  for (let i = -2; i <= 2; i++)
    for (let j = -2; j <= 2; j++) {
      const want = (Math.abs(i) === 2 || Math.abs(j) === 2 || (i === 0 && j === 0)) ? 1 : 0;
      if (m[c + i][c + j] !== want) align = false;
    }
  T.check(label + ': alignment pattern at (' + c + ',' + c + ')', align);
  T.check(label + ': the always-dark module is set', m[n - 8][8] === 1);

  // a sane symbol is roughly half dark; far off means masking went wrong
  let dark = 0;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) dark += m[i][j];
  const pct = dark * 100 / (n * n);
  T.check(label + ': dark ratio near 50%', pct > 40 && pct < 60, pct.toFixed(1) + '%');
}

structure('v2', URL_V2, 25, 2);
structure('v3', URL_V3, 29, 3);

// ---- byte-exact snapshots of the verified matrices ----
const snap = (text) => crypto.createHash('sha256').update(qr.pack(text).bytes).digest('hex').slice(0, 16);
T.check('v2 matrix matches the decoder-verified snapshot', snap(URL_V2) === '9dd13d03187ec70a', snap(URL_V2));
T.check('v3 matrix matches the decoder-verified snapshot', snap(URL_V3) === 'a153311b375fa965', snap(URL_V3));

// ---- packing: what actually goes over AppMessage ----
const p2 = qr.pack(URL_V2);
T.check('v2 packs to 79 bytes (fits the 256-byte AppMessage inbox)',
        p2.bytes.length === 79 && p2.size === 25, p2.bytes.length + ' bytes');
const p3 = qr.pack(URL_V3);
T.check('v3 packs to 106 bytes (still fits)', p3.bytes.length === 106, p3.bytes.length + ' bytes');
// the packing must be row-major MSB-first, so module (0,0) is the top bit of byte 0
T.check('bit order puts module (0,0) in the high bit of byte 0', (p2.bytes[0] & 0x80) !== 0);

// ---- version selection and limits ----
T.check('short text still uses version 2', qr.encode('HTTPS://X.IO/U/2222222222').version === 2);
T.check('47 characters is the version 2 limit', qr.encode('A'.repeat(47)).version === 2);
T.check('48 characters moves up to version 3', qr.encode('A'.repeat(48)).version === 3);
let threw = false;
try { qr.encode('A'.repeat(78)); } catch (e) { threw = true; }
T.check('too long for version 3 throws rather than truncating', threw);

// ---- alphanumeric mode is why the URL must be uppercase ----
T.check('lowercase input is upcased, not rejected',
        qr.pack(URL_V2.toLowerCase()).bytes.equals(p2.bytes));
threw = false;
try { qr.encode('HTTPS://X.IO/U/UNDER_SCORE'); } catch (e) { threw = true; }
T.check('a character outside the alphanumeric set throws', threw);

process.exit(T.done() ? 0 : 1);
