'use strict';

// Delivery Monitoring REQ-09 — ScrumMaster refuses to start without a CI
// address. Driven through the real entry point (src/index.js) as its own
// process, as bf08-shutdown-and-retention.integration.test.js does: main()
// is not exported, and the acceptance is about the process's exit.
//
// Two groups:
//
//  - JENKINS_URL unset, and empty: the process exits non-zero with an error
//    naming JENKINS_URL, and reads no stream. These need no Redis: REDIS_PORT
//    points at a plain TCP listener this test owns, and the assertion is that
//    nothing ever connected to it — main() refused before connect().
//
//  - JENKINS_URL set: ScrumMaster starts whether or not the CI server
//    answers. These start the full service, so they need the test Redis
//    (REDIS_TEST_HOST/REDIS_TEST_PORT, as every integration test here). Their
//    names carry "(needs the test Redis)" so a run without one can skip them
//    with --test-skip-pattern.
//
// Every child runs with its working directory in a fresh temporary folder,
// so index.js's dotenv finds no .env file: a real one could otherwise fill
// JENKINS_URL back in (dotenv sets what the environment leaves unset).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');

const INDEX_PATH = path.join(__dirname, '..', 'src', 'index.js');
const CONFIG_DIR = path.join(__dirname, '..', 'config');
const MODULES_PATH = path.join(__dirname, '..', '..', '..', 'setup', 'modules');

const NO_ENV_FILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'scrummaster-ci-address-'));
after(() => fs.rmSync(NO_ENV_FILE_DIR, { recursive: true, force: true }));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// A TCP listener standing where Redis would be, counting connections.
function listenAsRedis() {
  return new Promise((resolve, reject) => {
    let connections = 0;
    const srv = net.createServer(socket => { connections += 1; socket.destroy(); });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({
      port: srv.address().port,
      connections: () => connections,
      close: () => new Promise(r => srv.close(r)),
    }));
  });
}

// The environment the child runs with: this process's, without JENKINS_URL,
// plus `env`. A key whose value is undefined is left out.
function childEnv(env) {
  const merged = { ...process.env };
  delete merged.JENKINS_URL;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

function spawnIndex(env) {
  const child = spawn(process.execPath, [INDEX_PATH], { cwd: NO_ENV_FILE_DIR, env: childEnv(env) });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', c => { stdout += c; });
  child.stderr.on('data', c => { stderr += c; });
  return { child, stdout: () => stdout, stderr: () => stderr };
}

function waitForExit(child, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('timed out waiting for the process to exit'));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function waitForOutput(session, pattern, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (pattern.test(session.stdout())) return resolve(session.stdout());
      if (session.child.exitCode !== null) {
        return reject(new Error(`process exited (${session.child.exitCode}) before ${pattern}; stderr:\n${session.stderr()}`));
      }
      if (Date.now() - started > timeoutMs) {
        return reject(new Error(`timed out waiting for ${pattern}; stdout so far:\n${session.stdout()}\nstderr:\n${session.stderr()}`));
      }
      setTimeout(check, 50);
    };
    check();
  });
}

// --- Unset or empty: refuses to start, reads no stream (no Redis needed) ---

for (const [label, value] of [['unset', undefined], ['empty', ''], ['blank', '   ']]) {
  test(`REQ-09: with JENKINS_URL ${label}, ScrumMaster exits non-zero naming JENKINS_URL and reads no stream`, async () => {
    const redisStandIn = await listenAsRedis();
    try {
      const session = spawnIndex({
        JENKINS_URL: value,
        REDIS_HOST: '127.0.0.1',
        REDIS_PORT: String(redisStandIn.port),
        VERTAIR_MODULES_PATH: MODULES_PATH,
        PROJECTS_CONFIG_PATH: path.join(CONFIG_DIR, 'projects.json'),
        PORT: String(await getFreePort()),
      });
      const { code, signal } = await waitForExit(session.child);

      assert.equal(signal, null);
      assert.notEqual(code, 0, 'the process must exit with a non-zero code');
      assert.match(session.stderr(), /JENKINS_URL/);
      // The error names the step that fills the address and the file it
      // fills, not scripts/init-jenkins.sh, which writes only the platform's
      // own .env (Delivery Monitoring audit F1).
      assert.match(session.stderr(), /scripts\/startup\/derive-env\.sh/);
      assert.match(session.stderr(), /services\/scrummaster\/\.env/);
      assert.doesNotMatch(session.stderr(), /init-jenkins/);
      assert.equal(redisStandIn.connections(), 0, 'nothing may connect to Redis, so no stream is read');
      assert.doesNotMatch(session.stdout(), /\[redis\] Connected|Stream topology bootstrapped|Listening on port/);
    } finally {
      await redisStandIn.close();
    }
  });
}

// --- Set: starts whether or not the CI server answers (needs the test Redis) ---

const REDIS_TEST_HOST = process.env.REDIS_TEST_HOST || 'localhost';
const REDIS_TEST_PORT = process.env.REDIS_TEST_PORT || '16399';

async function startsWith(jenkinsUrl) {
  const session = spawnIndex({
    JENKINS_URL: jenkinsUrl,
    REDIS_HOST: REDIS_TEST_HOST,
    REDIS_PORT: REDIS_TEST_PORT,
    VERTAIR_MODULES_PATH: MODULES_PATH,
    PROJECTS_CONFIG_PATH: path.join(CONFIG_DIR, 'projects.json'),
    PORT: String(await getFreePort()),
  });
  try {
    await waitForOutput(session, /Listening on port/);
    assert.equal(session.child.exitCode, null, 'the process must still be running');
    session.child.kill('SIGTERM');
    const { code } = await waitForExit(session.child);
    assert.equal(code, 0);
  } finally {
    if (session.child.exitCode === null && session.child.signalCode === null) session.child.kill('SIGKILL');
  }
}

test('REQ-09: with JENKINS_URL set to a server that answers, ScrumMaster starts (needs the test Redis)', async () => {
  let requests = 0;
  const server = http.createServer((_req, res) => { requests += 1; res.end('ok'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    await startsWith(`http://127.0.0.1:${server.address().port}`);
    assert.equal(requests, 0, 'startup checks only that the setting is present; it does not call the CI server');
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('REQ-09: with JENKINS_URL set to a server that does not answer, ScrumMaster starts (needs the test Redis)', async () => {
  await startsWith(`http://127.0.0.1:${await getFreePort()}`);
});
