// Run every suite in a separate process (they stub globals / bind ports).
//   node test/run.js
const { execFileSync } = require('child_process');
const path = require('path');

const SUITES = ['check_source.js', 'test_qr.js', 'test_watch_logic.js', 'test_phone.js',
                'test_server.js', 'test_spaces.js'];
let failed = 0;
for (const s of SUITES) {
  console.log('\n=== ' + s + ' ===');
  try {
    console.log(execFileSync(process.execPath, [path.join(__dirname, s)], { encoding: 'utf8' }).trimEnd());
  } catch (e) {
    if (e.stdout) console.log(e.stdout.trimEnd());
    if (e.stderr) console.error(e.stderr.trimEnd());
    failed++;
  }
}
console.log('\n' + (failed ? failed + ' SUITE(S) FAILED' : 'ALL SUITES PASSED'));
process.exit(failed ? 1 : 0);
