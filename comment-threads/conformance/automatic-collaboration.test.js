'use strict';
// Automatic Collaboration REQ-02 condition 3: Core recognises comment threads in
// its own code, and checks that code against fixtures F1-F8 and against the
// module's results on them. Both are committed beside Core's test
// (services/core/tests/fixtures/automatic_collaboration/): the fixtures' bytes
// and oracle_results.json, which this oracle produces. This test fails when
// either committed file differs from what the oracle produces, so Core's test
// cannot agree with a stale copy of the module's behaviour.
//
// To refresh the committed files after the fixtures or the module change:
//   AUTOMATIC_COLLABORATION_WRITE=1 node --test automatic-collaboration.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadModule } = require('./compile.js');
const { readReport } = require('./oracle.js');
const fixtures = require('./fixtures.js');

const NAMES = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8'];
const COMMITTED = path.resolve(__dirname, '..', '..', 'services', 'core', 'tests', 'fixtures',
  'automatic_collaboration');
const RESULTS = path.join(COMMITTED, 'oracle_results.json');

// What Core's recognition is compared with: for each fixture, whether the module
// reads it as CRLF and, per thread block, its id, ordinal, status and the author
// of every message in order (the last is the thread's last author).
function resultsFor(mod) {
  const results = {};
  for (const name of NAMES) {
    const report = readReport(mod, fixtures[name]);
    results[name] = {
      crlf: report.crlf,
      threads: report.threads.map((thread) => ({
        id: thread.id,
        ordinal: thread.ordinal,
        status: thread.status,
        authors: thread.messages.map((message) => message.author),
      })),
    };
  }
  return `${JSON.stringify(results, null, 2)}\n`;
}

let mod;
test.before(async () => { mod = await loadModule(); });

test('the committed fixtures and oracle results are what the oracle produces (REQ-02)', () => {
  if (process.env.AUTOMATIC_COLLABORATION_WRITE === '1') {
    fs.mkdirSync(COMMITTED, { recursive: true });
    for (const name of NAMES) fs.writeFileSync(path.join(COMMITTED, `${name}.md`), fixtures[name]);
    fs.writeFileSync(RESULTS, resultsFor(mod));
  }
  for (const name of NAMES) {
    const committed = fs.readFileSync(path.join(COMMITTED, `${name}.md`), 'utf8');
    assert.equal(committed, fixtures[name], `${name}.md differs from the fixture the oracle reads`);
  }
  assert.equal(fs.readFileSync(RESULTS, 'utf8'), resultsFor(mod), 'oracle_results.json is not current');
});
