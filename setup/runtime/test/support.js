// Shared support for the runtime's tests: the test Redis, a stub harness on
// PATH, and the runtime started as its own process against an in-process fake
// of Core. No test calls a model: the stub harness answers every turn from
// directives in its prompt.
//
// The test Redis is the one REDIS_TEST_URL names (the test lane's); no port
// is written here.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const RUNTIME_DIR = path.join(here, '..');
export const SETUP_DIR = path.join(RUNTIME_DIR, '..');
export const MAIN = path.join(RUNTIME_DIR, 'main.ts');
// The runtime's test module, whose backend-agent and frontend-agent are
// handler sides running `harness_turn` (Agent Runtime REQ-06). The runtime
// reads each dispatched agent's side from the modules this names.
export const TEST_MODULES = path.join(here, 'fixtures', 'modules');

// The platform's Node packages (redis) are a global install, as in the
// containers, which set NODE_PATH to it.
export const GLOBAL_MODULES = (process.env.NODE_PATH || '').split(':').find(Boolean)
  || execSync('npm root -g', { encoding: 'utf8' }).trim();

export function redisUrl() {
  const url = process.env.REDIS_TEST_URL;
  assert.ok(url, 'REDIS_TEST_URL must name the test lane\'s Redis');
  return url;
}

export async function redisClient() {
  const require = createRequire(import.meta.url);
  const { createClient } = require(require.resolve('redis', { paths: [GLOBAL_MODULES] }));
  const client = createClient({ url: redisUrl() });
  await client.connect();
  return client;
}

const scratch = [];
export function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}
export function removeScratch() {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}

export function waitFor(condition, timeoutMs, what, context = () => '') {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = async () => {
      try {
        const value = await condition();
        if (value) return resolve(value);
      } catch (err) {
        return reject(err);
      }
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${what}\n${context()}`));
      setTimeout(poll, 50);
    };
    poll();
  });
}

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// The command the launch runs, read from the launch itself so no harness name
// is written here.
export const HARNESS_COMMAND = /return \{ file: '([^']+)', args: launch\.args \}/
  .exec(fs.readFileSync(path.join(RUNTIME_DIR, 'launch.ts'), 'utf8'))[1];

// Stands in for the harness. It records, as JSON lines in TEST_RECORD, its
// start (its arguments, the prompt on its stdin, the environment the turn
// gives it, and the thread's steps as Core answers them at that moment) and
// its end. Directives in the prompt script it:
//   STUB sleep <ms>   wait, then end
//   STUB exit <n>     end with exit status n
//   STUB child        start a live child process in its own group, then wait
//   STUB hang         never end on its own
const HARNESS_STAND_IN = `#!/usr/bin/env node
const fs = require('fs');
const { spawn } = require('child_process');
const prompt = fs.readFileSync(0, 'utf8');
const record = entry => fs.appendFileSync(process.env.TEST_RECORD, JSON.stringify(entry) + '\\n');
(async () => {
  let steps = null;
  try {
    const answer = await fetch(process.env.VERTAIR_CORE_URL + '/a2a/tasks/' + encodeURIComponent(process.env.VERTAIR_THREAD_ID),
      { headers: { Authorization: 'Bearer ' + process.env.VERTAIR_CORE_TOKEN } });
    steps = (await answer.json()).steps;
  } catch (err) { steps = String(err); }
  let childPid = null;
  if (/STUB child/.test(prompt)) childPid = spawn('sleep', ['600'], { stdio: 'ignore' }).pid;
  record({
    kind: 'start', at: Date.now(), pid: process.pid, childPid, argv: process.argv.slice(2), prompt, steps,
    env: {
      agentId: process.env.VERTAIR_AGENT_ID, taskId: process.env.A2A_TASK_ID, threadId: process.env.VERTAIR_THREAD_ID,
      token: process.env.VERTAIR_CORE_TOKEN, lastMessageId: process.env.A2A_LAST_MESSAGE_ID,
      commons: process.env.VERTAIR_COMMONS_DIR,
    },
  });
  if (/STUB hang|STUB child/.test(prompt)) { setInterval(() => {}, 1000); return; }
  const wait = /STUB sleep (\\d+)/.exec(prompt);
  if (wait) await new Promise(resolve => setTimeout(resolve, Number(wait[1])));
  record({ kind: 'end', at: Date.now(), pid: process.pid });
  process.stdout.write('stub output for ' + process.env.A2A_TASK_ID + '\\n');
  const exit = /STUB exit (\\d+)/.exec(prompt);
  process.exit(exit ? Number(exit[1]) : 0);
})();
`;

// Loaded before the runtime: the real createSnapshot, given the checkout's
// setup/ as its source, because /agent-docs does not exist on this host.
const PRELOAD = `
const snapshot = require(${JSON.stringify(path.join(SETUP_DIR, 'dispatch-snapshot.js'))});
const createSnapshot = snapshot.createSnapshot;
snapshot.createSnapshot = (options = {}) => createSnapshot({ source: ${JSON.stringify(SETUP_DIR)}, ...options });
`;

// A fresh directory with the stub harness on a bin/ directory, the preload,
// a HOME and a TMPDIR. One per test, so each test's records are its own.
export function harnessHome() {
  const dir = tempDir('runtime-test-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, HARNESS_COMMAND), HARNESS_STAND_IN, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'preload.cjs'), PRELOAD);
  for (const sub of ['home', 'tmp']) fs.mkdirSync(path.join(dir, sub));
  const record = path.join(dir, 'harness.log');
  return {
    dir, bin, record,
    calls: () => (fs.existsSync(record) ? fs.readFileSync(record, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []),
    starts() { return this.calls().filter(c => c.kind === 'start'); },
  };
}

// The init program every turn runs under, `tini -s` (Agent Runtime REQ-13).
// This host has no `tini`, so fixtures/init/ holds a stand-in for it, and
// importing this file puts that directory first on PATH. Every file that
// starts a runtime imports this one, the runtime's suite and the conformance
// suite alike, so each suite and each file stands alone; Core's PM Agents
// test puts the same directory on its runtime's PATH. The stand-in takes `-s`
// (and refuses to run without it), makes itself a child subreaper with
// prctl(PR_SET_CHILD_SUBREAPER), runs the command, passes signals on to it,
// reaps every child and exits with the command's status, as `tini -s` does.
// The images' real `tini` is exercised on a test install.
export const INIT_BIN = path.join(here, 'fixtures', 'init');
if (!(process.env.PATH || '').startsWith(`${INIT_BIN}:`)) process.env.PATH = `${INIT_BIN}:${process.env.PATH}`;

export const FAST_TIMINGS = {
  leaseRenewMs: 200,
  leaseTtlMs: 2000,
  leaseWaitMs: 100,
  turnWallMs: 60000,
  cancelGraceMs: 500,
  stepEndRetryMs: 1000,
  streamLeaseMs: 1500,
  streamReclaimMs: 300,
};

// Starts the runtime as its own process. Resolves once it consumes.
export async function startRuntime({ home, project, token, core, suffix = 'backend', hostname, timings = {}, env = {} }) {
  const url = new URL(redisUrl());
  const output = [];
  const child = spawn(process.execPath, ['-r', path.join(home.dir, 'preload.cjs'), MAIN], {
    env: {
      ...process.env,
      NODE_PATH: GLOBAL_MODULES,
      PATH: `${home.bin}:${process.env.PATH}`,
      PROJECT_NAME: project,
      REDIS_HOST: url.hostname,
      REDIS_PORT: url.port,
      AGENT_CHANNEL_SUFFIX: suffix,
      HOSTNAME: hostname || `${project}-runtime`,
      HOME: path.join(home.dir, 'home'),
      TMPDIR: path.join(home.dir, 'tmp'),
      TEST_RECORD: home.record,
      VERTAIR_CORE_URL: core.url,
      VERTAIR_CORE_TOKEN: token,
      VERTAIR_RUNTIME_TIMINGS: JSON.stringify({ ...FAST_TIMINGS, ...timings }),
      VERTAIR_MODULES_PATH: TEST_MODULES,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => output.push(chunk.toString()));
  child.stderr.on('data', chunk => output.push(chunk.toString()));
  const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  const runtime = {
    child, output, exited,
    log: () => output.join(''),
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
      await exited;
      clearTimeout(timer);
    },
    async kill() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGKILL');
      await exited;
    },
  };
  await waitFor(() => runtime.log().includes('Consuming') || child.exitCode !== null, 30000, 'the runtime to start consuming', runtime.log);
  assert.equal(child.exitCode, null, `the runtime exited at start:\n${runtime.log()}`);
  return runtime;
}

export function streamName(project, suffix = 'backend') {
  return `vertair:agent:${project}:${suffix}`;
}

export function dispatchPrompt(body, { agent = 'backend-agent', tools = ['read-file'], extra = [] } = {}) {
  return ['## DISPATCH', `Agent id: ${agent}`, 'Model: model-one', `Tools: ${tools.join(', ')}`, 'Skills: ', ...extra, '', body].join('\n');
}

export function taskEnvelope(project, taskId, prompt) {
  return {
    schemaVersion: '1', messageId: crypto.randomUUID(), kind: 'task', project,
    taskId, contextId: `ctx-${taskId}`, correlationId: null, createdAt: new Date().toISOString(),
    payload: { kind: 'message', messageId: crypto.randomUUID(), taskId, role: 'user', parts: [{ kind: 'text', text: prompt }] },
  };
}

export async function addEntry(redis, project, envelope, suffix = 'backend') {
  return redis.xAdd(streamName(project, suffix), '*', { data: JSON.stringify(envelope) });
}

// Every task status the runtime published for a task, in order.
export async function statuses(redis, project, taskId) {
  const out = [];
  for (const entry of await redis.xRange(`vertair:gateway:${project}`, '-', '+')) {
    const status = JSON.parse(entry.message.data);
    if (status.taskId === taskId && status.kind === 'task_status') out.push(status);
  }
  return out;
}

export async function cleanupRedis(redis, project, suffix = 'backend') {
  const stream = streamName(project, suffix);
  await redis.del([`vertair:gateway:${project}`, stream, `${stream}:dead`,
    `vertair:attempts:${stream}:agent-${suffix}`, `vertair:retryable:${stream}:agent-${suffix}`,
    `vertair:health:${stream}:agent-${suffix}`]);
}

export function newProject(prefix) {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}
