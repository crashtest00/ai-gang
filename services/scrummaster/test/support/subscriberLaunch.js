'use strict';

// The runtime's real launch, setup/runtime/launch.ts's `sessionLaunch` (Agent
// Runtime REQ-06: the binding's launch moved into the runtime), run on one
// dispatch prompt. launch.ts lives outside this package and is an ES module,
// so it is imported in a child process. Returns { ok: launch } or
// { error: message }.

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LAUNCH_PATH = path.join(__dirname, '..', '..', '..', '..', 'setup', 'runtime', 'launch.ts');

function subscriberLaunch(prompt) {
  const script = `
    import(${JSON.stringify(require('node:url').pathToFileURL(LAUNCH_PATH).href)}).then(({ sessionLaunch }) => {
      let result;
      try { result = { ok: sessionLaunch(process.argv[1]) }; } catch (err) { result = { error: err.message }; }
      process.stdout.write(JSON.stringify(result));
    });
  `;
  const run = spawnSync(process.execPath, ['-e', script, prompt], {
    env: { ...process.env },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

module.exports = { subscriberLaunch };
