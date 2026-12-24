'use strict';

// Chat Panel REQ-03, REQ-04, REQ-06 and REQ-07, the chat process's side.
//
// Each test runs the chat process itself (chat-process.js) as a child
// process against the real test Redis, with the stub adapter selected by
// configuration (VERTAIR_CHAT_ADAPTER=stub, REQ-07), and plays Core's part
// with the keys and command entries Core's side writes
// (services/core/library/chat.py): the record, the empty event stream, the
// attached key and the command stream. The session's tool runs through the
// real runner and the real launcher (launch), with a `sudo` stand-in that
// records what it is asked and runs the rest as this user (a test is not
// root).
//
// The command stream and the live keys are fixed names, so these tests run
// one at a time, and only under the suite lock setup/commons/tools/test.sh
// takes.
//
// What needs a real container (library-chat's writes, the read-only `main`,
// the denied credentials, a restart of the container) is the live run's.
//
//   setup/commons/tools/test.sh

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createClient } = require('redis');

const CHAT = __dirname;
const PROCESS = path.join(CHAT, 'chat-process.js');
const LAUNCH = path.join(CHAT, 'launch');
const REDIS_URL = process.env.REDIS_TEST_URL || 'redis://localhost:16399';

const COMMANDS = 'vertair:chat:commands';
const eventsKey = (id) => `vertair:chat:events:${id}`;
const attachedKey = (id) => `vertair:chat:attached:${id}`;
const liveKey = (id) => `vertair:chat:live:${id}`;
const recordKey = (id) => `vertair:chat:session:${id}`;

const SUDO_STAND_IN = (log) => `#!/bin/sh
# Records what it is asked, then runs the command as this user.
printf '%s\\n' "$*" >> "${log}"
[ "$1" = -n ] && [ "$2" = -u ] && [ "$4" = -- ] || { echo "unexpected sudo arguments: $*" >&2; exit 1; }
shift 4
exec "$@"
`;

let redis;

async function client() {
  if (!redis) {
    redis = createClient({ url: REDIS_URL });
    await redis.connect();
  }
  return redis;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, ms, what) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Every process a turn's probe started (adapters/stub-tool.js): the tool, its
// child in its group, its detached child and its `setsid` child.
const started = (turn) => [turn.pid, turn.child, turn.detached, turn.setsid];
const allGone = (turn) => !started(turn).some(alive);

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-process-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const harness = path.join(root, 'harness');
  const chatRoot = path.join(root, 'chat-sessions');
  const workRoot = path.join(root, 'library-work');
  for (const dir of [bin, harness, chatRoot, path.join(workRoot, 'library')]) fs.mkdirSync(dir, { recursive: true });
  const sudoLog = path.join(root, 'sudo.log');
  fs.writeFileSync(path.join(bin, 'sudo'), SUDO_STAND_IN(sudoLog), { mode: 0o755 });
  fs.writeFileSync(path.join(harness, 'HARNESS_CREDENTIAL'), 'harness-value\n');
  return { root, bin, harness, chatRoot, workRoot, sudoLog };
}

// Starts the chat process, without waiting for it.
function spawnChat(t, ws, extraEnv = {}) {
  const url = new URL(REDIS_URL);
  const env = {
    PATH: `${ws.bin}:${process.env.PATH}`,
    NODE_PATH: process.env.NODE_PATH || '',
    REDIS_HOST: url.hostname,
    REDIS_PORT: url.port || '6379',
    VERTAIR_CHAT_ADAPTER: 'stub',
    VERTAIR_CHAT_LAUNCHER: LAUNCH,
    LIBRARY_WORK_ROOT: ws.workRoot,
    PM_AGENTS_CHAT_ROOT: ws.chatRoot,
    PM_AGENTS_HARNESS_DIR: ws.harness,
    // A variable of the chat process's own, which no session may see.
    CHAT_PROCESS_ONLY: 'not-for-a-session',
    ...extraEnv,
  };
  const child = spawn(process.execPath, [PROCESS], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const proc = { child, output: '', exited: null };
  child.stdout.on('data', (chunk) => { proc.output += chunk; });
  child.stderr.on('data', (chunk) => { proc.output += chunk; });
  proc.exit = new Promise((resolve) => child.on('exit', (code, signal) => {
    proc.exited = { code, signal };
    resolve(proc.exited);
  }));
  proc.stop = async () => {
    if (!proc.exited) child.kill('SIGTERM');
    return proc.exit;
  };
  t.after(proc.stop);
  return proc;
}

// Starts the chat process and waits until it has purged and is reading.
async function chatProcess(t, ws, extraEnv = {}) {
  const proc = spawnChat(t, ws, extraEnv);
  await until(() => proc.output.includes('[chat] ready') || proc.exited, 15000, 'the chat process to be ready');
  assert.ok(!proc.exited, proc.output);
  return proc;
}

// Core's part of a start (services/core/library/chat.py): the record, the
// empty event stream and the attached key, then the start command.
async function startSession({ idle = 900, live = 30, repo = 'library', attach = true } = {}) {
  const redisClient = await client();
  const id = randomUUID();
  const token = `token-${randomUUID()}`;
  await redisClient.hSet(recordKey(id), {
    sessionId: id, username: 'alice', repo, credentialId: '1', startedAt: new Date().toISOString(), answered: '0',
  });
  const created = await redisClient.xAdd(eventsKey(id), '*', { type: 'created' });
  await redisClient.xDel(eventsKey(id), created);
  if (attach) await redisClient.set(attachedKey(id), '1', { EX: idle });
  const entry = await redisClient.xAdd(COMMANDS, '*', {
    type: 'start', sessionId: id, repo, token, idleSeconds: String(idle), liveSeconds: String(live),
  });
  return { id, token, entry };
}

async function command(fields) {
  return (await client()).xAdd(COMMANDS, '*', fields);
}

async function events(id) {
  return (await client()).xRange(eventsKey(id), '-', '+');
}

async function eventTypes(id) {
  return (await events(id)).map((entry) => entry.message.type);
}

// The probe the stub tool writes at the start of each turn
// (adapters/stub-tool.js).
const probePath = (ws, id) => path.join(ws.chatRoot, id, 'tmp', 'stub-tool.json');

async function probe(ws, id) {
  await until(() => fs.existsSync(probePath(ws, id)), 10000, 'the turn to start');
  return JSON.parse(fs.readFileSync(probePath(ws, id), 'utf8'));
}

async function message(ws, id, text) {
  fs.rmSync(probePath(ws, id), { force: true });
  await command({ type: 'message', sessionId: id, text });
}

async function cleanup(ids) {
  const redisClient = await client();
  for (const id of ids) {
    await redisClient.del([eventsKey(id), attachedKey(id), liveKey(id), recordKey(id)]);
  }
}

beforeEach(async () => {
  // Each test starts from an empty command stream, as Core leaves it once
  // the chat process has read every entry.
  await (await client()).del(COMMANDS);
});

test.after(async () => {
  if (redis) {
    await redis.del(COMMANDS);
    await redis.quit();
  }
});

// ------------------------------------------------------------ the purge

test('on start it deletes every live key, ignores a start older than 30 s, and acts on a fresh one', async (t) => {
  const redisClient = await client();
  const leftovers = [randomUUID(), randomUUID()];
  for (const id of leftovers) await redisClient.set(liveKey(id), '1', { EX: 300 });
  const old = randomUUID();
  const oldId = `${Date.now() - 31000}-0`;
  await redisClient.xAdd(COMMANDS, oldId, {
    type: 'start', sessionId: old, repo: 'library', token: 'old-token', idleSeconds: '900', liveSeconds: '30',
  });
  // A start Core wrote while the container was starting, within 30 s.
  const fresh = await startSession();
  t.after(() => cleanup([...leftovers, old, fresh.id]));

  const ws = workspace(t);
  const proc = await chatProcess(t, ws);
  assert.match(proc.output, /deleted 2 live key\(s\)/);
  for (const id of leftovers) assert.equal(await redisClient.exists(liveKey(id)), 0);

  await until(async () => (await redisClient.exists(liveKey(fresh.id))) === 1, 5000, 'the fresh start');
  assert.equal(await redisClient.exists(liveKey(old)), 0);
  assert.match(proc.output, new RegExp(`start for ${old} ignored: written 3\\d s before it was read`));
  // Both entries are deleted once read: a start's carries the token.
  await until(async () => (await redisClient.xLen(COMMANDS)) === 0, 5000, 'the command stream to empty');
});

// A launcher stand-in for the start's sweep (`launch --end-all`): it records
// each call, fails the first `failures` of them, then runs the real launcher.
function sweepLauncher(ws, failures) {
  const calls = path.join(ws.root, 'launcher.log');
  const file = path.join(ws.bin, 'sweep-launch');
  fs.writeFileSync(file, `#!/bin/sh
printf '%s\\n' "$*" >> "${calls}"
if [ "$(wc -l < "${calls}")" -le ${failures} ]; then
  echo "end-processes: 1 process(es) still running" >&2
  exit 1
fi
exec "${LAUNCH}" "$@"
`, { mode: 0o755 });
  return { file, calls: () => fs.readFileSync(calls, 'utf8').trim().split('\n') };
}

test('a restart sweep that keeps failing stops the chat process before it purges a live key or reads a command', async (t) => {
  const redisClient = await client();
  const leftover = randomUUID();
  await redisClient.set(liveKey(leftover), '1', { EX: 300 });
  // A start Core wrote while the container was starting.
  const waiting = await startSession();
  t.after(() => cleanup([leftover, waiting.id]));

  const ws = workspace(t);
  // It fails every call.
  const launcher = sweepLauncher(ws, 99);
  const proc = spawnChat(t, ws, { VERTAIR_CHAT_LAUNCHER: launcher.file });
  await until(() => proc.exited, 15000, 'the chat process to exit');
  assert.deepEqual(proc.exited, { code: 1, signal: null }, proc.output);
  // Three attempts, each the sweep, and nothing else.
  assert.deepEqual(launcher.calls(), ['--end-all', '--end-all', '--end-all']);
  assert.match(proc.output, /attempt 3 of 3 \(status 1: end-processes: 1 process\(es\) still running\)/);
  assert.match(proc.output, /cannot start: the processes an earlier start left may still run/);
  assert.doesNotMatch(proc.output, /\[chat\] ready/);
  // No live key was purged, and no command was read.
  assert.equal(await redisClient.exists(liveKey(leftover)), 1);
  assert.deepEqual((await redisClient.xRange(COMMANDS, '-', '+')).map((entry) => entry.id), [waiting.entry]);
  assert.equal(await redisClient.exists(liveKey(waiting.id)), 0);
});

test('a restart sweep that fails once is tried again, and the chat process becomes ready once it succeeds', async (t) => {
  const redisClient = await client();
  const leftover = randomUUID();
  await redisClient.set(liveKey(leftover), '1', { EX: 300 });
  t.after(() => cleanup([leftover]));

  const ws = workspace(t);
  const launcher = sweepLauncher(ws, 1);
  const proc = await chatProcess(t, ws, { VERTAIR_CHAT_LAUNCHER: launcher.file });
  assert.deepEqual(launcher.calls(), ['--end-all', '--end-all']);
  assert.match(proc.output, /attempt 1 of 3/);
  assert.doesNotMatch(proc.output, /attempt 2 of 3/);
  assert.equal(await redisClient.exists(liveKey(leftover)), 0);
});

// ------------------------------------------------- the flow (REQ-04, REQ-07)

test('the session environment holds Core\'s URL and the merge route (v9.3 REQ-03)', async (t) => {
  const ws = workspace(t);
  await chatProcess(t, ws);
  const session = await startSession({ live: 30 });
  t.after(() => cleanup([session.id]));
  await until(async () => (await (await client()).exists(liveKey(session.id))) === 1, 5000, 'the live key');

  await message(ws, session.id, 'hello');
  const ran = await probe(ws, session.id);

  assert.equal(ran.env.VERTAIR_CORE_URL, 'http://core:9100');
  assert.equal(ran.env.VERTAIR_MERGE_ROUTE, '/api/merge');
});

test('the stub adapter, selected by configuration, runs the whole flow: start, send, stream, interrupt, stop', async (t) => {
  const redisClient = await client();
  const ws = workspace(t);
  await chatProcess(t, ws);
  const session = await startSession({ live: 30 });
  t.after(() => cleanup([session.id]));

  // Start: the live key exists, with the start's expiry, and the start
  // entry, which carries the token, is gone.
  await until(async () => (await redisClient.exists(liveKey(session.id))) === 1, 5000, 'the live key');
  const ttl = await redisClient.ttl(liveKey(session.id));
  assert.ok(ttl > 0 && ttl <= 30, `ttl ${ttl}`);
  assert.deepEqual(await redisClient.xRange(COMMANDS, session.entry, session.entry), []);

  // Send and stream: the reply's first text is in the event stream before
  // the turn ends.
  await message(ws, session.id, 'hello');
  await until(async () => (await eventTypes(session.id)).includes('text'), 10000, 'the first text');
  assert.ok(!(await eventTypes(session.id)).includes('turn_end'), 'the reply finished before it streamed');
  await until(async () => (await eventTypes(session.id)).includes('turn_end'), 10000, 'the end of the turn');
  const reply = await events(session.id);
  assert.deepEqual(reply.map((entry) => entry.message.type), ['text', 'tool_use', 'text', 'turn_end']);
  assert.equal(reply[0].message.text, 'You wrote: hello. ');
  assert.equal(reply[1].message.name, 'read_file');
  assert.deepEqual(JSON.parse(reply[1].message.input), { path: 'README.md' });
  assert.deepEqual(reply[3].message, { type: 'turn_end' });

  // The turn ran as library-chat, through the launcher, in the working
  // tree, with the session's own home and the token in its environment.
  const ran = await probe(ws, session.id);
  assert.equal(ran.cwd, fs.realpathSync(path.join(ws.workRoot, 'library')));
  assert.equal(ran.env.HOME, path.join(ws.chatRoot, session.id, 'home'));
  assert.equal(ran.umask, '2');
  assert.equal(ran.env.VERTAIR_LIBRARY_TOKEN, session.token);
  assert.equal(ran.env.VERTAIR_CHAT_SESSION_ID, session.id);
  assert.equal(ran.env.HARNESS_CREDENTIAL, 'harness-value');
  assert.equal(ran.env.CHAT_PROCESS_ONLY, undefined);
  assert.equal(ran.env.REDIS_HOST, undefined);
  const sudo = fs.readFileSync(ws.sudoLog, 'utf8').trim().split('\n');
  // The first is the start's: it ends what an earlier start left running.
  assert.equal(sudo[0], `-n -u library-chat -- ${LAUNCH} --end-all`);
  assert.ok(sudo[1].startsWith(`-n -u library-chat -- ${LAUNCH} ${process.execPath} `), sudo[1]);

  // Interrupt ends the current turn, its subprocess and every child, in the
  // tool's group or out of it.
  await message(ws, session.id, 'second');
  const turn = await probe(ws, session.id);
  assert.ok(started(turn).every(alive));
  await command({ type: 'interrupt', sessionId: session.id });
  await until(async () => (await events(session.id)).some((entry) => entry.message.reason === 'interrupted'),
    10000, 'the interrupted turn_end');
  await until(() => allGone(turn), 10000, 'the interrupted turn to end');

  // The session still takes a prompt: a turn that runs until it is ended.
  const turnEnds = async () => (await eventTypes(session.id)).filter((type) => type === 'turn_end').length;
  const endedTurns = await turnEnds();
  await message(ws, session.id, '/hold');
  await until(async () => (await events(session.id)).some((entry) => entry.message.text === 'You wrote: /hold. '),
    10000, 'the held reply');
  const third = await probe(ws, session.id);
  // The turn is still running when the stop comes, so only the stop can end
  // its processes.
  assert.ok(started(third).every(alive), 'a process the held turn started is not running');
  assert.equal(await turnEnds(), endedTurns, 'the held turn ended before the stop');

  // Stop: Core deletes the record and the event stream and sends the stop.
  // The session ends mid-turn, its live key is deleted, its processes end,
  // and no event recreates the deleted stream.
  await redisClient.del([recordKey(session.id), eventsKey(session.id)]);
  await command({ type: 'stop', sessionId: session.id });
  await until(async () => (await redisClient.exists(liveKey(session.id))) === 0, 5000, 'the live key to go');
  await until(() => allGone(third), 10000, 'the stopped turn to end');
  await sleep(2000);
  assert.equal(await redisClient.exists(eventsKey(session.id)), 0, 'an event recreated the deleted stream');

  // A message for the ended session starts nothing.
  await message(ws, session.id, 'after the stop');
  await sleep(500);
  assert.ok(!fs.existsSync(probePath(ws, session.id)));
});

test('each session gets its own token, home and temporary directory', async (t) => {
  const ws = workspace(t);
  await chatProcess(t, ws);
  const one = await startSession();
  const two = await startSession();
  t.after(() => cleanup([one.id, two.id]));
  await message(ws, one.id, 'one');
  await message(ws, two.id, 'two');
  const [first, second] = [await probe(ws, one.id), await probe(ws, two.id)];
  assert.equal(first.env.VERTAIR_LIBRARY_TOKEN, one.token);
  assert.equal(second.env.VERTAIR_LIBRARY_TOKEN, two.token);
  assert.notEqual(first.env.HOME, second.env.HOME);
  assert.notEqual(first.env.TMPDIR, second.env.TMPDIR);
  assert.ok(!JSON.stringify(second.env).includes(one.token));
});

// ------------------------------------------------------------ the ends (REQ-06)

test('a session whose attached key expires ends, and its live key is deleted', async (t) => {
  const redisClient = await client();
  const ws = workspace(t);
  const proc = await chatProcess(t, ws);
  const session = await startSession({ idle: 3, live: 3 });
  t.after(() => cleanup([session.id]));
  await until(async () => (await redisClient.exists(liveKey(session.id))) === 1, 5000, 'the live key');
  const begun = Date.now();
  // A turn that runs until it is ended.
  await message(ws, session.id, '/hold');
  const turn = await probe(ws, session.id);
  // The attached key expires 3 s after it was written; the check runs
  // every second, so the session ends within four thirds of the bound.
  await until(async () => (await redisClient.exists(liveKey(session.id))) === 0, 6000, 'the idle end');
  assert.ok(Date.now() - begun <= 4000 + 500, `ended after ${Date.now() - begun} ms`);
  assert.match(proc.output, new RegExp(`session ${session.id} ends: no browser is attached`));
  // Its turn's processes end, in the tool's group or out of it.
  await until(() => allGone(turn), 10000, 'the turn to end');
});

test('a session whose attached key Core refreshes lives past the idle bound, and its live key is refreshed', async (t) => {
  const redisClient = await client();
  const ws = workspace(t);
  await chatProcess(t, ws);
  const session = await startSession({ idle: 3, live: 2 });
  t.after(() => cleanup([session.id]));
  const refresh = setInterval(() => redisClient.set(attachedKey(session.id), '1', { EX: 3, XX: true }), 1000);
  t.after(() => clearInterval(refresh));
  await sleep(6000);
  assert.equal(await redisClient.exists(liveKey(session.id)), 1);
  assert.ok((await redisClient.ttl(liveKey(session.id))) > 0);
});

test('a session whose live key is gone ends mid-turn, and the key is not written again', async (t) => {
  const redisClient = await client();
  const ws = workspace(t);
  const proc = await chatProcess(t, ws);
  const session = await startSession({ live: 3 });
  t.after(() => cleanup([session.id]));
  await until(async () => (await redisClient.exists(liveKey(session.id))) === 1, 5000, 'the live key');
  await message(ws, session.id, '/hold');
  const turn = await probe(ws, session.id);
  await redisClient.del(liveKey(session.id));
  await until(() => allGone(turn), 5000, 'the turn to end');
  assert.match(proc.output, new RegExp(`session ${session.id} ends: its live key is gone`));
  await sleep(1500);
  assert.equal(await redisClient.exists(liveKey(session.id)), 0);
});

test('a tool that crashes mid-turn: the error event, then the session ends as if stopped', async (t) => {
  const redisClient = await client();
  const ws = workspace(t);
  await chatProcess(t, ws);
  const session = await startSession();
  t.after(() => cleanup([session.id]));
  await until(async () => (await redisClient.exists(liveKey(session.id))) === 1, 5000, 'the live key');
  await message(ws, session.id, '/crash');
  await until(async () => (await eventTypes(session.id)).includes('error'), 10000, 'the error event');
  const error = (await events(session.id)).find((entry) => entry.message.type === 'error').message;
  assert.match(error.message, /exited unexpectedly \(status 70\)/);
  assert.equal(error.fatal, undefined);
  await until(async () => (await redisClient.exists(liveKey(session.id))) === 0, 5000, 'the live key to go');
  // The crashed tool's children end, in its group or out of it.
  const turn = await probe(ws, session.id);
  await until(() => allGone(turn), 5000, 'the crashed turn\'s children to end');
  // The ended session takes no further message.
  await message(ws, session.id, 'hello');
  await sleep(500);
  assert.ok(!fs.existsSync(probePath(ws, session.id)));
});

test('the chat process stopping ends every session and deletes their live keys', async (t) => {
  const redisClient = await client();
  const ws = workspace(t);
  const proc = await chatProcess(t, ws);
  const one = await startSession();
  const two = await startSession();
  t.after(() => cleanup([one.id, two.id]));
  await until(async () => (await redisClient.exists([liveKey(one.id), liveKey(two.id)])) === 2, 5000, 'both live keys');
  await message(ws, one.id, '/hold');
  const turn = await probe(ws, one.id);
  assert.deepEqual(await proc.stop(), { code: 0, signal: null });
  assert.equal(await redisClient.exists([liveKey(one.id), liveKey(two.id)]), 0);
  await until(() => allGone(turn), 5000, 'the turn to end');
});

test('a chat process killed mid-session leaves its turn running, and the next start ends it before it is ready', async (t) => {
  const redisClient = await client();
  const ws = workspace(t);
  const first = await chatProcess(t, ws);
  const session = await startSession();
  t.after(() => cleanup([session.id]));
  await until(async () => (await redisClient.exists(liveKey(session.id))) === 1, 5000, 'the live key');
  await message(ws, session.id, '/hold');
  const turn = await probe(ws, session.id);

  // A crash: nothing of the chat process runs to end the session.
  first.child.kill('SIGKILL');
  assert.deepEqual(await first.exit, { code: null, signal: 'SIGKILL' });
  await sleep(1000);
  assert.ok(started(turn).every(alive), 'the killed chat process\'s turn ended by itself');

  // The restart, as pm2's: before it reads any command, the turn's
  // processes are gone, in the tool's group or out of it, and so is the
  // live key.
  const second = await chatProcess(t, ws);
  // A process it killed may wait a moment to be reaped.
  await until(() => allGone(turn), 1000, 'the earlier start\'s processes to be reaped');
  assert.equal(await redisClient.exists(liveKey(session.id)), 0);
});

test('a start it cannot act on writes no live key', async (t) => {
  const redisClient = await client();
  const ws = workspace(t);
  const proc = await chatProcess(t, ws);
  const missing = await startSession({ repo: 'no-such-repo' });
  const escaping = await startSession({ repo: '../library' });
  const noToken = randomUUID();
  await command({ type: 'start', sessionId: noToken, repo: 'library', idleSeconds: '900', liveSeconds: '30' });
  t.after(() => cleanup([missing.id, escaping.id, noToken]));
  await until(() => proc.output.split('ignored').length > 3, 5000, 'three refusals');
  assert.equal(await redisClient.exists([liveKey(missing.id), liveKey(escaping.id), liveKey(noToken)]), 0);
  assert.match(proc.output, new RegExp(`start for ${missing.id} ignored: no working tree for no-such-repo`));
});

test('an adapter name the configuration does not know stops the chat process', async (t) => {
  const ws = workspace(t);
  const env = {
    PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH || '', VERTAIR_CHAT_ADAPTER: 'no-such-tool',
    VERTAIR_CHAT_LAUNCHER: LAUNCH, LIBRARY_WORK_ROOT: ws.workRoot,
  };
  const child = spawn(process.execPath, [PROCESS], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stderr.on('data', (chunk) => { output += chunk; });
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 1);
  assert.match(output, /no chat adapter is named "no-such-tool"/);
});
