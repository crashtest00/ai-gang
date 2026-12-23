'use strict';

// The subscriber's real launch, setup/subscriber.js's `sessionLaunch`, run on
// one dispatch prompt. subscriber.js lives outside this package and reads
// PROJECT_NAME at load, so it is loaded in a child process with this
// package's node_modules. Returns { ok: launch } or { error: message }.

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SUBSCRIBER_PATH = path.join(__dirname, '..', '..', '..', '..', 'setup', 'subscriber.js');

function subscriberLaunch(prompt) {
  const script = `
    const { sessionLaunch } = require(${JSON.stringify(SUBSCRIBER_PATH)});
    let result;
    try { result = { ok: sessionLaunch(process.argv[1]) }; } catch (err) { result = { error: err.message }; }
    process.stdout.write(JSON.stringify(result));
  `;
  const run = spawnSync(process.execPath, ['-e', script, prompt], {
    env: { ...process.env, PROJECT_NAME: 'pm-world', NODE_PATH: path.join(__dirname, '..', '..', 'node_modules') },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

module.exports = { subscriberLaunch };
