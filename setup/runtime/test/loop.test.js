// A session's turns (Agent Runtime REQ-08; CP-03): a later turn of a session
// comes only from a message queued to it, one turn per message, and the
// dispatch's `Max session turns` caps the session's turns. Each dispatch, a
// rework included, starts a new session on the thread. A message queued to a
// session that the session does not answer is kept on the thread as a queued
// record, never dropped (REQ-09, CP-22).
//
// The second half runs the whole runtime as its own process on the test Redis
// (Concurrent Sessions REQ-01 to REQ-03 and REQ-09 to REQ-11): what sessions
// that are open at the same time leave when their runtime dies, is stopped,
// or cannot reach Core.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startFakeCore } from './fake-core.js';
import { createCoreClient } from '../core-client.ts';
import {
  addEntry, alive, cleanupRedis, dispatchPrompt, GLOBAL_MODULES, harnessHome, redisClient, removeScratch, SETUP_DIR, sleep, startRuntime,
  statuses, streamName, taskEnvelope, tempDir, TEST_MODULES, waitFor,
} from './support.js';

let core;
let redis;
const projects = [];
const runtimes = [];
before(async () => {
  core = await startFakeCore();
  redis = await redisClient();
});
after(async () => {
  for (const runtime of runtimes) await runtime.kill();
  for (const pid of strays) if (alive(pid)) process.kill(pid, 'SIGKILL');
  for (const project of projects) for (const suffix of ['backend', 'frontend', 'decide']) await cleanupRedis(redis, project, suffix);
  await redis.quit();
  await core.close();
  removeScratch();
});
const strays = [];

const DRIVER = path.join(import.meta.dirname, 'loop-driver.ts');

// Whether the loop accepted each `injectWhileEnding` message of the last drive.
let accepted = [];

function drive(home, plan) {
  const resultFile = path.join(home.dir, 'reports.json');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-r', path.join(home.dir, 'preload.cjs'), DRIVER, JSON.stringify(plan), resultFile], {
      env: {
        ...process.env, NODE_PATH: GLOBAL_MODULES, PATH: `${home.bin}:${process.env.PATH}`,
        HOME: path.join(home.dir, 'home'), TMPDIR: path.join(home.dir, 'tmp'), TEST_RECORD: home.record,
        VERTAIR_CORE_URL: core.url, PROJECT_NAME: plan.project, VERTAIR_MODULES_PATH: TEST_MODULES,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stdout.resume();
    child.stderr.on('data', c => { err += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('exit', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`the loop driver exited ${code}:\n${err}`));
      resolve(JSON.parse(fs.readFileSync(resultFile, 'utf8')));
      accepted = JSON.parse(fs.readFileSync(`${resultFile}.accepted.json`, 'utf8'));
    });
  });
}

function setup() {
  const project = `t2loop-${crypto.randomUUID().slice(0, 8)}`;
  const token = core.addProject(project);
  const taskId = crypto.randomUUID();
  core.addThread(taskId, project);
  return { project, token, taskId, home: harnessHome() };
}

const queued = (taskId, n) => ({
  kind: 'message', messageId: crypto.randomUUID(), taskId, role: 'user', parts: [{ kind: 'text', text: `STUB sleep 50\nqueued ${n}` }],
});

// A session's turn steps, and the queued records a session kept on its thread.
const isQueued = s => s.detail?.kind === 'queued';
const turnSteps = steps => steps.filter(s => !isQueued(s));
const queuedRecords = steps => steps.filter(isQueued);

test('REQ-08: with Max session turns 2 and three messages queued, the session runs two turns and stops with turn-cap', async () => {
  const ctx = setup();
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 800\nthe dispatch', { extra: ['Max session turns: 2'] }));
  const messages = [1, 2, 3].map(n => queued(ctx.taskId, n));
  const reports = await drive(ctx.home, { coreUrl: core.url, token: ctx.token, project: ctx.project, dispatches: [{ envelope, inject: messages }] });

  const starts = ctx.home.starts();
  assert.deepEqual(starts.map(s => s.prompt.split('\n').at(-1)), ['the dispatch', 'queued 1'], 'two turns, the second on the first queued message');
  assert.equal(starts[1].env.lastMessageId, messages[0].messageId);
  const steps = turnSteps(core.thread(ctx.taskId).steps);
  assert.equal(steps.length, 2);
  assert.ok(steps.every(s => s.session === envelope.messageId), 'both turns are the dispatch\'s session');
  assert.deepEqual(steps.map(s => s.detail.turn), [1, 2]);
  assert.equal(steps[0].stop, null);
  assert.equal(steps[1].stop, 'turn-cap');
  assert.equal(steps[1].detail.pending, 2, 'the messages left unanswered are counted');
  assert.equal(steps[1].messageId, messages[0].messageId);
  assert.deepEqual(reports, [{ correlationId: envelope.messageId, messageId: `${envelope.messageId}:status`, status: 'completed' }]);
});

test('REQ-08: without a cap, each queued message is one more turn of the session, in the order queued', async () => {
  const ctx = setup();
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 800\nthe dispatch'));
  const messages = [1, 2].map(n => queued(ctx.taskId, n));
  await drive(ctx.home, { coreUrl: core.url, token: ctx.token, project: ctx.project, dispatches: [{ envelope, inject: messages }] });
  assert.deepEqual(ctx.home.starts().map(s => s.prompt.split('\n').at(-1)), ['the dispatch', 'queued 1', 'queued 2']);
  assert.ok(core.thread(ctx.taskId).steps.every(s => s.stop === null));
});

test('REQ-08: the cap counts turns per session: a rework dispatch after a capped session starts a new session with its own turns', async () => {
  const ctx = setup();
  const first = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 800\nfirst', { extra: ['Max session turns: 1'] }));
  const rework = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('rework', { extra: ['Max session turns: 1'] }));
  const reports = await drive(ctx.home, {
    coreUrl: core.url, token: ctx.token, project: ctx.project,
    dispatches: [{ envelope: first, inject: [queued(ctx.taskId, 1)] }, { envelope: rework, inject: [] }],
  });
  assert.deepEqual(ctx.home.starts().map(s => s.prompt.split('\n').at(-1)), ['first', 'rework']);
  const steps = turnSteps(core.thread(ctx.taskId).steps);
  assert.deepEqual(steps.map(s => [s.session, s.detail.turn, s.stop]), [[first.messageId, 1, 'turn-cap'], [rework.messageId, 1, null]]);
  assert.deepEqual(reports.map(r => r.correlationId), [first.messageId, rework.messageId]);
});

// Each queued record holds one message, has ended completed and belongs to no
// session's turns; `session` in its detail names the session that left it.
function assertKept(records, messages, session) {
  assert.deepEqual(records.map(r => r.messages), messages.map(m => [m]), 'one queued record per message, in the order queued');
  for (const r of records) {
    assert.equal(r.outcome, 'completed');
    assert.ok(r.endedAt);
    assert.equal(r.session, null, 'a queued record is not a turn of the session');
    assert.equal(r.messageId, null);
    assert.equal(r.detail.session, session);
  }
}

test('REQ-08, REQ-09: the messages left at the turn cap are kept on the thread as queued records, after the capped step and before the report', async () => {
  const ctx = setup();
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 800\nthe dispatch', { extra: ['Max session turns: 1'] }));
  const messages = [1, 2].map(n => queued(ctx.taskId, n));
  const reports = await drive(ctx.home, { coreUrl: core.url, token: ctx.token, project: ctx.project, dispatches: [{ envelope, inject: messages }] });

  assert.equal(ctx.home.starts().length, 1, 'the cap allows one turn');
  const steps = core.thread(ctx.taskId).steps;
  const [turn] = turnSteps(steps);
  assert.equal(turn.stop, 'turn-cap');
  assert.equal(turn.detail.pending, 2);
  const kept = queuedRecords(steps);
  assertKept(kept, messages, envelope.messageId);
  assert.ok(kept.every(r => r.seq > turn.seq), 'kept after the capped step\'s end');
  assert.deepEqual(reports, [{ correlationId: envelope.messageId, messageId: `${envelope.messageId}:status`, status: 'completed' }]);
});

test('REQ-09, CP-22: a message queued while the session\'s last step end is being recorded is kept on the thread, not dropped', async () => {
  const ctx = setup();
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 50\nthe dispatch'));
  const late = queued(ctx.taskId, 'late');
  const reports = await drive(ctx.home, {
    coreUrl: core.url, token: ctx.token, project: ctx.project, dispatches: [{ envelope, inject: [], injectWhileEnding: [late] }],
  });

  assert.deepEqual(accepted, [true], 'the running session accepted the message');
  assert.equal(ctx.home.starts().length, 1, 'the session had already ended its turns');
  const steps = core.thread(ctx.taskId).steps;
  assert.equal(turnSteps(steps).length, 1);
  assertKept(queuedRecords(steps), [late], envelope.messageId);
  assert.deepEqual(reports, [{ correlationId: envelope.messageId, messageId: `${envelope.messageId}:status`, status: 'completed' }]);
});

test('REQ-09, CP-22: a subagent\'s completion that a running session answers with a turn stays on the thread, before the answer, when that turn completes or fails', async () => {
  for (const [ending, outcome] of [['', 'completed'], ['STUB exit 3\n', 'failed']]) {
    const ctx = setup();
    const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 800\nthe dispatch'));
    const completion = {
      ...queued(ctx.taskId, 1),
      parts: [{ kind: 'text', text: `STUB sleep 50\n${ending}The subagent "helper" completed` }],
      attachments: ['/a/result.txt'], metadata: { subagent: { id: 'a-child', as: 'helper', outcome: 'completed' } },
    };
    await drive(ctx.home, { coreUrl: core.url, token: ctx.token, project: ctx.project, dispatches: [{ envelope, inject: [completion] }] });
    const steps = core.thread(ctx.taskId).steps;
    assert.equal(steps.length, 2, 'the completion had a turn of its own and no second record');
    assert.equal(steps[1].outcome, outcome);
    assert.deepEqual(steps[1].messages[0], completion, `kept as it was queued, after a ${outcome} turn`);
    assert.deepEqual(steps[1].messages.slice(1).map(m => m.role), ['agent'], 'then the turn\'s answer');
  }
});

test('REQ-09, REQ-13: a message queued to a session whose turn fails is kept on the thread, and the failure is reported once', async () => {
  const ctx = setup();
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 800\nSTUB exit 3\nthe dispatch'));
  const message = queued(ctx.taskId, 1);
  const reports = await drive(ctx.home, { coreUrl: core.url, token: ctx.token, project: ctx.project, dispatches: [{ envelope, inject: [message] }] });

  assert.equal(ctx.home.starts().length, 1, 'a failed turn is not followed by another');
  const steps = core.thread(ctx.taskId).steps;
  const [turn] = turnSteps(steps);
  assert.equal(turn.outcome, 'failed');
  assertKept(queuedRecords(steps), [message], envelope.messageId);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'failed');
});

// ---------------------------------------------------------------------------
// Concurrent Sessions: the runtime as its own process
// ---------------------------------------------------------------------------

function newRun() {
  const ctx = setup();
  projects.push(ctx.project);
  return ctx;
}

// One consumer name for every runtime of a test, as a container's restart
// keeps it. The stream's own lease is far longer than a test, so nothing here
// is a reclaim of an entry whose lease ran out.
async function runtimeFor(ctx, options = {}) {
  const { timings = {}, ...rest } = options;
  const runtime = await startRuntime({
    home: ctx.home, project: ctx.project, token: ctx.token, core, timings: { streamLeaseMs: 600000, ...timings }, ...rest,
  });
  runtimes.push(runtime);
  return runtime;
}

// Sends a dispatch to a thread, by default one of its own; answers its envelope.
function envelopeFor(ctx, body, { taskId = crypto.randomUUID(), agent, extra } = {}) {
  if (!core.thread(taskId)) core.addThread(taskId, ctx.project);
  return taskEnvelope(ctx.project, taskId, dispatchPrompt(body, { agent, extra }));
}
async function dispatch(ctx, body, { suffix, ...options } = {}) {
  const envelope = envelopeFor(ctx, body, options);
  await addEntry(redis, ctx.project, envelope, suffix);
  return envelope;
}

const pendingCount = async (ctx, suffix = 'backend') => (await redis.xPending(streamName(ctx.project, suffix), `agent-${suffix}`)).pending;
const stepsOf = envelope => core.thread(envelope.taskId).steps;
const startsOf = (ctx, envelope) => ctx.home.starts().filter(s => s.env.lastMessageId === envelope.payload.messageId);
const reportsOf = async (ctx, envelope) => (await statuses(redis, ctx.project, envelope.taskId))
  .filter(s => s.messageId === `${envelope.messageId}:status`).map(s => s.payload);
const opened = (envelope, runtime) => waitFor(() => stepsOf(envelope).length, 60000, `${envelope.taskId}'s step`, runtime.log);
const settled = (ctx, count, runtime) => waitFor(async () => (await pendingCount(ctx)) === count, 60000, `${count} pending entries`, runtime.log);

// The fake Core behind a server that can keep a request from it. `intercept`
// is asked about each request, by its method and path; it answers a status to
// refuse it with, 'cut' to close the connection with no answer, a promise to
// hold it for, or nothing to pass it on.
async function coreBehind(intercept) {
  const server = http.createServer(async (request, answer) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const refusal = await intercept(request.method, request.url);
    if (refusal === 'cut') { request.socket.destroy(); return; }
    if (refusal) {
      answer.writeHead(refusal, { 'content-type': 'application/json' });
      answer.end(JSON.stringify({ error: 'unavailable', message: 'the test\'s Core is down' }));
      return;
    }
    const passed = await fetch(core.url + request.url, {
      method: request.method, headers: { authorization: request.headers.authorization, 'content-type': 'application/json' },
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    answer.writeHead(passed.status, { 'content-type': 'application/json' });
    answer.end(await passed.text());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close() { server.close(); server.closeAllConnections(); },
  };
}

// Runs `then` after each write Core has made, before Core answers it.
function afterEachWrite(then) {
  core.hooks.afterWrite = then;
  return () => { core.hooks.afterWrite = null; };
}
const stepStart = (write, envelope) => write.method === 'POST' && write.path === `/a2a/tasks/${envelope.taskId}/steps` && write.status === 201;

const BOTH_STREAMS = { AGENT_CHANNEL_SUFFIX: '', AGENT_CHANNEL_SUFFIXES: 'backend,frontend' };

// The harness processes that match `which`, each with its start and its end
// (none while it runs), from the stand-in's own records.
const turnsOf = (ctx, which) => {
  const calls = ctx.home.calls();
  return calls.filter(c => c.kind === 'start' && which(c)).map(c => ({ pid: c.pid, start: c.at, end: calls.find(e => e.kind === 'end' && e.pid === c.pid)?.at }));
};
const onThread = id => call => call.env.threadId === id;
// Waits until a turn of each kind runs at one moment: both processes are
// alive and neither has recorded its end.
const bothRun = (ctx, one, two, runtime) => waitFor(() => {
  const running = which => turnsOf(ctx, which).find(t => !t.end && alive(t.pid));
  const pair = [running(one), running(two)];
  return pair.every(Boolean) && pair;
}, 60000, 'two harness processes at one moment', runtime.log);
const overlap = (one, two) => one[0] < two[1] && two[0] < one[1];
const times = step => [step.startedAt, step.endedAt];

test('Concurrent Sessions REQ-01: two dispatches to different roles on different threads have overlapping turns: both harness processes are alive at one moment, their own records overlap, and so do Core\'s step records', async () => {
  const ctx = newRun();
  const runtime = await runtimeFor(ctx, { env: BOTH_STREAMS });
  const one = await dispatch(ctx, 'STUB sleep 5000\none');
  const two = await dispatch(ctx, 'STUB sleep 5000\ntwo', { agent: 'frontend-agent', suffix: 'frontend' });
  await bothRun(ctx, onThread(one.taskId), onThread(two.taskId), runtime);
  for (const envelope of [one, two]) {
    await waitFor(async () => (await reportsOf(ctx, envelope)).length, 60000, 'the report', runtime.log);
    assert.deepEqual((await reportsOf(ctx, envelope)).map(r => r.status), ['completed']);
  }
  const [[a], [b]] = [turnsOf(ctx, onThread(one.taskId)), turnsOf(ctx, onThread(two.taskId))];
  assert.ok(overlap([a.start, a.end], [b.start, b.end]));
  assert.ok(overlap(times(stepsOf(one)[0]), times(stepsOf(two)[0])));
});

// A module whose agents start the other two kinds of turn: one that decides,
// and one that starts a subagent and runs a turn of its own beside it.
const OVERLAP_MODULE = `
import { defineAgent, defineHandler, definePrompt } from ${JSON.stringify(path.join(SETUP_DIR, 'modules', 'core', 'define.ts'))};
const agent = (name, handler, extra = {}) => defineAgent({
  name, title: name, description: name, sideA: { handler, ...extra }, sideB: { human: true }, hooks: [],
});
export const prompts = { turn: definePrompt({
  name: 'turn', toolDescription: 'Runs a turn.', prompt: 'You run one turn.', model: 'standard', tools: [], hooks: [], instructions: [], skills: [],
}) };
export const agents = {
  'backend-agent': agent('backend-agent', 'turn_only'),
  'deciding-agent': agent('deciding-agent', 'decides'),
  'parent-agent': agent('parent-agent', 'starts_a_child', { subagents: [{ agent: 'backend-agent', as: 'helper', maxInstances: 1 }] }),
};
export const handlers = {
  turn_only: defineHandler({ description: 'Runs one turn.', async execute(state) { await state.execution.runHarnessTurn(); } }),
  decides: defineHandler({ description: 'Decides.', async execute(state) {
    await state.decide({ prompt: 'STUB sleep 5000\\nthe decision', schema: { type: 'object' } }).catch(() => {});
  } }),
  starts_a_child: defineHandler({ description: 'Starts a child and runs a turn.', async execute(state) {
    await state.subagents.create('helper', { message: 'STUB sleep 5000\\nthe child' });
    await state.execution.runHarnessTurn();
  } }),
};
`;

test('Concurrent Sessions REQ-01: a decision\'s turn overlaps another dispatch\'s, and a child\'s turn overlaps its parent\'s', async () => {
  const ctx = newRun();
  const modules = tempDir('runtime-modules-');
  fs.mkdirSync(path.join(modules, 'overlap'));
  const entry = suffix => ({ displayName: suffix, routing: { channelSuffix: suffix }, definition: 'definitions.ts', prompt: 'turn' });
  fs.writeFileSync(path.join(modules, 'overlap', 'package.json'), JSON.stringify({
    name: 'overlap', version: '1.0.0', description: 'Turns that overlap.', private: true, type: 'module', keywords: ['standardagent'],
    standardagent: { entryAgents: ['backend-agent', 'deciding-agent', 'parent-agent'] },
    vertair: { specVersion: '0.2.0', agents: { 'backend-agent': entry('backend'), 'deciding-agent': entry('deciding'), 'parent-agent': entry('parent') } },
  }));
  fs.writeFileSync(path.join(modules, 'overlap', 'definitions.ts'), OVERLAP_MODULE);
  const runtime = await runtimeFor(ctx, { env: { VERTAIR_MODULES_PATH: modules, AGENT_CHANNEL_SUFFIX: '', AGENT_CHANNEL_SUFFIXES: 'backend,deciding,parent' } });
  const plain = await dispatch(ctx, 'STUB sleep 5000\nplain');
  const deciding = await dispatch(ctx, 'decide', { agent: 'deciding-agent', suffix: 'deciding' });
  await bothRun(ctx, onThread(plain.taskId), onThread(deciding.taskId), runtime);
  const decision = stepsOf(deciding).find(s => s.detail?.kind === 'decision');
  assert.ok(decision && !decision.endedAt, 'the turn is the decision\'s');

  const parent = await dispatch(ctx, 'STUB sleep 5000\nthe parent', { agent: 'parent-agent', suffix: 'parent' });
  const child = await waitFor(() => core.thread(parent.taskId).children[0], 60000, 'the child', runtime.log);
  await bothRun(ctx, onThread(parent.taskId), onThread(child.id), runtime);
  await waitFor(() => child.steps[0]?.endedAt, 60000, 'the child\'s end', runtime.log);
  await waitFor(() => stepsOf(parent)[0].endedAt, 60000, 'the parent\'s end', runtime.log);
  assert.ok(overlap(times(child.steps[0]), times(stepsOf(parent)[0])));
});

test('Concurrent Sessions REQ-01: a turn\'s wall-clock cap counts from its own start, not from its entry\'s delivery', async () => {
  const ctx = newRun();
  const runtime = await runtimeFor(ctx, { timings: { turnWallMs: 7000 } });
  // The second waits behind the first of its thread, and would be past the
  // cap counted from its delivery.
  const first = await dispatch(ctx, 'STUB sleep 4500\none', { taskId: ctx.taskId });
  const second = await dispatch(ctx, 'STUB sleep 4500\ntwo', { taskId: ctx.taskId });
  await waitFor(async () => (await reportsOf(ctx, second)).length, 60000, 'the second\'s report', runtime.log);
  assert.deepEqual([...await reportsOf(ctx, first), ...await reportsOf(ctx, second)].map(r => r.status), ['completed', 'completed']);
  const hung = await dispatch(ctx, 'STUB hang');
  await waitFor(async () => (await reportsOf(ctx, hung)).length, 60000, 'the cap', runtime.log);
  assert.deepEqual((await reportsOf(ctx, hung)).map(r => [r.status, r.reason]), [['failed', 'timeout']]);
  const [step] = stepsOf(hung);
  assert.ok(Date.parse(step.endedAt) - Date.parse(step.startedAt) >= 7000);
});

test('Concurrent Sessions REQ-02: two entries on one role\'s stream run overlapping turns, and the one that ends first is acknowledged while the other still runs', async () => {
  const ctx = newRun();
  const runtime = await runtimeFor(ctx);
  const long = await dispatch(ctx, 'STUB sleep 9000\nlong');
  const short = await dispatch(ctx, 'STUB sleep 2500\nshort');
  await bothRun(ctx, onThread(long.taskId), onThread(short.taskId), runtime);
  await settled(ctx, 1, runtime);
  assert.deepEqual((await reportsOf(ctx, short)).map(r => r.status), ['completed']);
  assert.equal(stepsOf(long)[0].endedAt, null, 'the first still runs');
  await settled(ctx, 0, runtime);
  assert.deepEqual((await reportsOf(ctx, long)).map(r => r.status), ['completed']);
});

test('Concurrent Sessions REQ-03: of two entries of one thread in one batch, the second starts its step only when the first\'s step has ended and its lease is released, however late Core answers', async () => {
  const ctx = newRun();
  const first = envelopeFor(ctx, 'STUB sleep 500\nthe first', { taskId: ctx.taskId });
  const second = envelopeFor(ctx, 'the second', { taskId: ctx.taskId });
  // Every answer to the first's bookkeeping, its step's end and its lease's
  // release among it, comes a second late.
  const restore = afterEachWrite(async ({ method, path: route }) => {
    if (route.startsWith(`/a2a/tasks/${ctx.taskId}/`) && method !== 'PUT' && stepsOf(first).length < 2) await sleep(1000);
  });
  try {
    await redis.multi().xAdd(streamName(ctx.project), '*', { data: JSON.stringify(first) })
      .xAdd(streamName(ctx.project), '*', { data: JSON.stringify(second) }).exec();
    const runtime = await runtimeFor(ctx);
    await waitFor(async () => (await reportsOf(ctx, second)).length, 60000, 'the second\'s report', runtime.log);
    await settled(ctx, 0, runtime);
  } finally { restore(); }
  const [one, two] = stepsOf(first);
  assert.deepEqual([one.session, two.session], [first.messageId, second.messageId], 'in stream order');
  assert.ok(one.endedAt <= two.startedAt, 'the first step ended before the second started');
  const calls = ctx.home.calls();
  assert.deepEqual(calls.map(c => c.kind), ['start', 'end', 'start', 'end']);
  const lease = core.events.filter(e => e.path === `/a2a/tasks/${ctx.taskId}/lease` && e.method !== 'PUT').map(e => [e.method, e.status]);
  assert.deepEqual(lease, [['POST', 201], ['DELETE', 200], ['POST', 201], ['DELETE', 200]], 'the second did not even ask for the lease before its release');
});

test('Concurrent Sessions REQ-09: after a SIGKILL with three sessions open and a fourth entry waiting on one\'s thread, a restart ends each step once as interrupted with one report, replays no prompt, runs the fourth once, and a second restart changes nothing', async () => {
  const ctx = newRun();
  const runtime = await runtimeFor(ctx);
  const lost = [];
  for (const name of ['one', 'two', 'three']) lost.push(await dispatch(ctx, `STUB hang\n${name}`));
  for (const envelope of lost) await opened(envelope, runtime);
  await waitFor(() => ctx.home.starts().length === 3, 60000, 'three turns', runtime.log);
  const waiting = await dispatch(ctx, 'the fourth', { taskId: lost[0].taskId });
  await waitFor(async () => (await pendingCount(ctx)) === 4, 30000, 'the fourth entry to be delivered', runtime.log);
  // A decision that was being made on the second's thread: a step with no
  // session (setup/runtime/decide.ts).
  const answer = await fetch(`${core.url}/a2a/tasks/${lost[1].taskId}/steps`, {
    method: 'POST', headers: { authorization: `Bearer ${ctx.token}` }, body: JSON.stringify({ detail: { kind: 'decision' } }),
  });
  assert.equal(answer.status, 201);
  const pids = ctx.home.starts().map(s => s.pid);
  strays.push(...pids);
  await runtime.kill();
  const turnsBefore = ctx.home.starts().length;

  const killedAt = Date.now();
  const restarted = await runtimeFor(ctx);
  await settled(ctx, 0, restarted);
  assert.ok(Date.now() - killedAt < 180000, 'within three minutes');
  assert.deepEqual(pids.filter(alive), [], 'the turns that outlived the runtime are ended');
  for (const envelope of lost) {
    const step = stepsOf(envelope)[0];
    assert.deepEqual([step.outcome, step.detail.reason], ['failed', 'interrupted']);
    assert.match(step.detail.diagnostic, /it is not replayed$/);
    assert.deepEqual((await reportsOf(ctx, envelope)).map(r => [r.status, r.reason]), [['failed', 'interrupted']]);
  }
  const decision = stepsOf(lost[1])[1];
  assert.deepEqual([decision.outcome, decision.detail.kind, decision.detail.reason], ['failed', 'decision', 'interrupted']);
  assert.deepEqual((await reportsOf(ctx, waiting)).map(r => r.status), ['completed']);
  assert.equal(ctx.home.starts().length, turnsBefore + 1, 'only the fourth\'s prompt was run');
  assert.equal(startsOf(ctx, waiting).length, 1);
  const [cut, fourth] = stepsOf(waiting);
  assert.ok(cut.endedAt <= fourth.startedAt, 'the lost step ended before the fourth\'s began');

  const before = JSON.stringify(lost.map(stepsOf));
  const reported = await redis.xLen(`vertair:gateway:${ctx.project}`);
  await restarted.kill();
  const again = await runtimeFor(ctx);
  await sleep(1500);
  assert.equal(JSON.stringify(lost.map(stepsOf)), before, 'a second restart adds no step and changes none');
  assert.equal(await redis.xLen(`vertair:gateway:${ctx.project}`), reported, 'and reports nothing');

  // Sent again, a lost item is a new session on the same thread.
  const resent = await dispatch(ctx, 'sent again', { taskId: lost[2].taskId });
  await waitFor(async () => (await reportsOf(ctx, resent)).length, 30000, 'the new session', again.log);
  assert.deepEqual(stepsOf(resent).map(s => [s.session, s.outcome]), [[lost[2].messageId, 'failed'], [resent.messageId, 'completed']]);
});

test('Concurrent Sessions REQ-09: killed between a lost session\'s step end and its report\'s acknowledgement, the next restart repeats the same report and still ends a decision left open', async () => {
  const ctx = newRun();
  const runtime = await runtimeFor(ctx);
  // The session's step ends, and the runtime dies before Core's answer
  // reaches it: nothing is reported yet.
  const envelope = envelopeFor(ctx, 'the task');
  let killed;
  const restore = afterEachWrite(async ({ method, path: route }) => {
    if (method === 'PATCH' && route.startsWith(`/a2a/tasks/${envelope.taskId}/steps/`)) await (killed ||= runtime.kill());
  });
  try {
    await addEntry(redis, ctx.project, envelope);
    await runtime.exited;
  } finally { restore(); }
  assert.deepEqual(await reportsOf(ctx, envelope), []);
  assert.equal(stepsOf(envelope)[0].outcome, 'completed');
  await fetch(`${core.url}/a2a/tasks/${envelope.taskId}/steps`, {
    method: 'POST', headers: { authorization: `Bearer ${ctx.token}` }, body: JSON.stringify({ detail: { kind: 'decision' } }),
  });
  const restarted = await runtimeFor(ctx);
  await settled(ctx, 0, restarted);
  assert.deepEqual((await reportsOf(ctx, envelope)).map(r => r.status), ['completed'], 'the end that was recorded is the one reported');
  assert.deepEqual(stepsOf(envelope).map(s => [s.outcome, s.detail.reason]), [['completed', undefined], ['failed', 'interrupted']]);
  assert.equal(ctx.home.starts().length, 1);
});

test('Concurrent Sessions REQ-09: the diagnostic of a lost session names the processes whose end the start-up sweep could not confirm, on that session\'s thread only', async () => {
  const ctx = newRun();
  const runtime = await runtimeFor(ctx);
  const [survived, clean] = [await dispatch(ctx, 'STUB hang\none'), await dispatch(ctx, 'STUB hang\ntwo')];
  for (const envelope of [survived, clean]) await opened(envelope, runtime);
  await runtime.kill();
  // The next sweep answers as it does for a process that would not end.
  fs.appendFileSync(path.join(ctx.home.dir, 'preload.cjs'), `
const sweep = snapshot.pruneSnapshotRoot;
snapshot.pruneSnapshotRoot = async endTurn => {
  const swept = await sweep(endTurn);
  return { ...swept, kept: [{ name: 'dispatch-1-1-aaaaaa', threadId: '${survived.taskId}', survivors: [4242, 4243] }] };
};
`);
  const restarted = await runtimeFor(ctx);
  await settled(ctx, 0, restarted);
  const [[report], [other]] = [await reportsOf(ctx, survived), await reportsOf(ctx, clean)];
  assert.match(report.diagnostic, /could not be confirmed that its processes 4242, 4243 ended/);
  assert.equal(stepsOf(survived)[0].detail.diagnostic, report.diagnostic);
  assert.doesNotMatch(other.diagnostic, /confirmed/);
});

test('Concurrent Sessions REQ-09: a lost session of a thread that was cancelled meanwhile has its step ended and gets no report', async () => {
  const ctx = newRun();
  const runtime = await runtimeFor(ctx);
  const envelope = await dispatch(ctx, 'STUB hang');
  await opened(envelope, runtime);
  await runtime.kill();
  core.setStatus(envelope.taskId, 'cancelled');
  const restarted = await runtimeFor(ctx);
  await settled(ctx, 0, restarted);
  assert.deepEqual(stepsOf(envelope).map(s => [s.outcome, s.detail.reason]), [['failed', 'interrupted']]);
  assert.deepEqual(await statuses(redis, ctx.project, envelope.taskId), []);
});

test('Concurrent Sessions REQ-09: a step\'s end that Core refuses with 503, and then leaves without an answer, is sent again, and the turn that finished is reported completed once, not interrupted', async () => {
  const ctx = newRun();
  const failures = [503, 'cut'];
  const behind = await coreBehind(method => (method === 'PATCH' && failures.shift()) || null);
  try {
    const runtime = await runtimeFor(ctx, { core: behind, timings: { streamRetryDelayMs: 500, stepEndRetryMs: 20000 } });
    const envelope = await dispatch(ctx, 'the task');
    await settled(ctx, 1, runtime);
    await settled(ctx, 0, runtime);
    assert.deepEqual(stepsOf(envelope).map(s => [s.outcome, s.detail.reason]), [['completed', undefined]]);
    assert.deepEqual((await reportsOf(ctx, envelope)).map(r => r.status), ['completed']);
    assert.deepEqual(failures, []);
    assert.equal(ctx.home.starts().length, 1);
  } finally { behind.close(); }
});

test('Concurrent Sessions REQ-09: while Core gives a step\'s end no answer, it is sent again for a bounded time with the thread\'s lease renewed, then the entry stays pending; an end that Core refuses with 400 is sent once', async () => {
  const ctx = newRun();
  let refusal = 503;
  const tries = [];
  const behind = await coreBehind(method => {
    if (method !== 'PATCH') return null;
    tries.push(Date.now());
    return refusal;
  });
  try {
    const runtime = await runtimeFor(ctx, { core: behind, timings: { stepEndRetryMs: 3000 } });
    for (refusal of [503, 400]) {
      tries.length = 0;
      const envelope = await dispatch(ctx, `refused with ${refusal}`);
      const lease = method => core.events.filter(e => e.path === `/a2a/tasks/${envelope.taskId}/lease` && e.method === method);
      await waitFor(() => lease('DELETE').length, 30000, 'the session to give up', runtime.log);
      if (refusal === 400) assert.equal(tries.length, 1);
      else {
        assert.ok(tries.length > 1, 'sent again');
        assert.ok(tries.at(-1) - tries[0] <= 3000, 'within the bound');
        assert.ok(lease('PUT').some(e => e.at > tries[1]), 'the lease was renewed meanwhile');
        assert.ok(lease('PUT').every(e => e.status === 200), 'and never lost');
      }
      assert.equal(stepsOf(envelope)[0].endedAt, null);
      assert.deepEqual(await reportsOf(ctx, envelope), []);
    }
    assert.equal(await pendingCount(ctx), 2);
  } finally { behind.close(); }
});

test('Concurrent Sessions REQ-09: the entry of a lost session, delivered after a later session ran on its thread, has its step ended and gives no interrupted report, however often it is delivered', async () => {
  const ctx = newRun();
  const lost = envelopeFor(ctx, 'the lost session', { taskId: ctx.taskId });
  const later = envelopeFor(ctx, 'the later session', { taskId: ctx.taskId });
  const client = createCoreClient({ baseUrl: core.url, token: ctx.token });
  await client.startStep(ctx.taskId, { messageId: lost.messageId, session: lost.messageId, detail: { turn: 1 } });
  const { id } = await client.startStep(ctx.taskId, { messageId: later.messageId, session: later.messageId, detail: { turn: 1 } });
  await client.endStep(ctx.taskId, id, { outcome: 'completed', detail: { turn: 1 } });
  const runtime = await runtimeFor(ctx);
  for (const delivery of ['first', 'second']) {
    await addEntry(redis, ctx.project, lost);
    await waitFor(async () => (await redis.xInfoGroups(streamName(ctx.project)))[0]['entries-read'] === (delivery === 'first' ? 1 : 2), 30000, `the ${delivery} delivery`, runtime.log);
    await settled(ctx, 0, runtime);
    assert.deepEqual(stepsOf(lost).map(s => [s.outcome, s.detail.reason]), [['failed', 'interrupted'], ['completed', undefined]]);
    assert.deepEqual(await statuses(redis, ctx.project, ctx.taskId), [], `the ${delivery} delivery reports nothing`);
  }
  assert.equal(ctx.home.starts().length, 0);
});

test('Concurrent Sessions REQ-10: a dispatch that Core refuses a step at each of its three attempts starts no harness and gives one failed report, retries_exhausted, with the last error; once Core answers, a new dispatch runs', async () => {
  const ctx = newRun();
  const envelope = envelopeFor(ctx, 'the task');
  let down = true;
  let tries = 0;
  const behind = await coreBehind((method, url) => {
    if (!down || method !== 'POST' || !url.endsWith('/steps')) return null;
    tries += 1;
    return 503;
  });
  try {
    const runtime = await runtimeFor(ctx, { core: behind, timings: { streamRetryDelayMs: 500 } });
    await addEntry(redis, ctx.project, envelope);
    await waitFor(async () => (await reportsOf(ctx, envelope)).length, 60000, 'the report', runtime.log);
    await settled(ctx, 0, runtime);
    await sleep(1500);
    assert.equal(tries, 3);
    assert.equal(ctx.home.starts().length, 0);
    assert.deepEqual(stepsOf(envelope), []);
    const reports = await reportsOf(ctx, envelope);
    assert.deepEqual(reports.map(r => [r.status, r.reason]), [['failed', 'retries_exhausted']]);
    assert.match(reports[0].diagnostic, /answered 503: the test's Core is down/);
    assert.equal((await statuses(redis, ctx.project, envelope.taskId)).length, 1);
    down = false;
    const next = await dispatch(ctx, 'sent again', { taskId: envelope.taskId });
    await waitFor(async () => (await reportsOf(ctx, next)).length, 30000, 'the new dispatch', runtime.log);
    assert.deepEqual((await reportsOf(ctx, next)).map(r => r.status), ['completed']);
    assert.equal(ctx.home.starts().length, 1);
  } finally { behind.close(); }
});

test('Concurrent Sessions REQ-10: a dispatch that Core refuses for good, with 401 or 403, is tried once, starts no harness and gives one failed report, retries_exhausted, with the last error; an entry of another project gives none', async () => {
  const ctx = newRun();
  let refusal = 403;
  let tries = 0;
  const behind = await coreBehind((method, url) => {
    if (method !== 'POST' || !url.endsWith('/steps')) return null;
    tries += 1;
    return refusal;
  });
  try {
    const runtime = await runtimeFor(ctx, { core: behind, timings: { streamRetryDelayMs: 500 } });
    for (refusal of [403, 401]) {
      tries = 0;
      const envelope = await dispatch(ctx, `refused with ${refusal}`);
      await waitFor(async () => (await reportsOf(ctx, envelope)).length, 30000, `the report of the ${refusal}`, runtime.log);
      await settled(ctx, 0, runtime);
      await sleep(1500);
      assert.equal(tries, 1);
      assert.deepEqual(stepsOf(envelope), []);
      const reports = await reportsOf(ctx, envelope);
      assert.deepEqual(reports.map(r => [r.status, r.reason]), [['failed', 'retries_exhausted']]);
      assert.match(reports[0].diagnostic, new RegExp(`answered ${refusal}: the test's Core is down`));
      assert.equal((await statuses(redis, ctx.project, envelope.taskId)).length, 1);
    }
    const foreign = { ...envelopeFor(ctx, 'not ours'), project: 'someone-else' };
    await addEntry(redis, ctx.project, foreign);
    await waitFor(async () => (await redis.xLen(`${streamName(ctx.project)}:dead`)) === 3, 30000, 'the three dead letters', runtime.log);
    await settled(ctx, 0, runtime);
    assert.deepEqual(await reportsOf(ctx, foreign), []);
    assert.equal(ctx.home.starts().length, 0);
  } finally { behind.close(); }
});

test('Concurrent Sessions REQ-10: a dispatch whose runtime is killed after delivery and before its step runs once after the restart', async () => {
  const ctx = newRun();
  let runtime;
  let asked = 0;
  // The request for the step never reaches Core, and the runtime dies.
  const behind = await coreBehind(async (method, url) => {
    if (method !== 'POST' || !url.endsWith('/steps')) return null;
    asked += 1;
    await runtime.kill();
    return 503;
  });
  try {
    runtime = await runtimeFor(ctx, { core: behind });
    const envelope = await dispatch(ctx, 'the task');
    await runtime.exited;
    assert.equal(asked, 1);
    assert.deepEqual(stepsOf(envelope), []);
    const restarted = await runtimeFor(ctx);
    await settled(ctx, 0, restarted);
    assert.deepEqual((await reportsOf(ctx, envelope)).map(r => r.status), ['completed']);
    assert.deepEqual(stepsOf(envelope).map(s => s.outcome), ['completed']);
    assert.equal(ctx.home.starts().length, 1);
  } finally { behind.close(); }
});

test('Concurrent Sessions REQ-10: a dispatch whose runtime is killed between its step and the harness\'s start is failed, interrupted, and no harness starts', async () => {
  const ctx = newRun();
  const runtime = await runtimeFor(ctx);
  const envelope = envelopeFor(ctx, 'the task');
  const restore = afterEachWrite(write => (stepStart(write, envelope) ? runtime.kill() : null));
  try {
    await addEntry(redis, ctx.project, envelope);
    await runtime.exited;
  } finally { restore(); }
  assert.equal(stepsOf(envelope)[0].endedAt, null);
  const restarted = await runtimeFor(ctx);
  await settled(ctx, 0, restarted);
  assert.deepEqual(stepsOf(envelope).map(s => [s.outcome, s.detail.reason]), [['failed', 'interrupted']]);
  assert.deepEqual((await reportsOf(ctx, envelope)).map(r => [r.status, r.reason]), [['failed', 'interrupted']]);
  assert.equal(ctx.home.starts().length, 0);
});

test('Concurrent Sessions REQ-11: told to stop with two sessions open, one entry waiting behind the first and one not delivered, the runtime lets both sessions finish and exits; the others start only in the next runtime', async () => {
  const ctx = newRun();
  const runtime = await runtimeFor(ctx);
  const open = [await dispatch(ctx, 'STUB sleep 2500\none'), await dispatch(ctx, 'STUB sleep 2500\ntwo')];
  for (const envelope of open) await opened(envelope, runtime);
  const behind = await dispatch(ctx, 'waiting', { taskId: open[0].taskId });
  await settled(ctx, 3, runtime);
  runtime.child.kill('SIGTERM');
  await waitFor(() => runtime.log().includes('Shutting down'), 10000, 'the stop', runtime.log);
  const later = await dispatch(ctx, 'not delivered');
  assert.deepEqual(await runtime.exited, { code: 0, signal: null }, runtime.log());

  for (const envelope of open) {
    assert.deepEqual(stepsOf(envelope).map(s => s.outcome), ['completed']);
    assert.deepEqual((await reportsOf(ctx, envelope)).map(r => r.status), ['completed']);
  }
  assert.equal(ctx.home.starts().length, 2, 'nothing else was started');
  assert.deepEqual(stepsOf(later), []);
  assert.equal(await pendingCount(ctx), 1, 'the two are acknowledged; the one that waited is still pending');

  const next = await runtimeFor(ctx);
  await waitFor(async () => (await reportsOf(ctx, later)).length && (await reportsOf(ctx, behind)).length, 60000, 'the other two', next.log);
  assert.deepEqual([...await reportsOf(ctx, behind), ...await reportsOf(ctx, later)].map(r => r.status), ['completed', 'completed']);
  assert.equal(ctx.home.starts().length, 4, 'each ran once');
});

test('Concurrent Sessions REQ-11: a dispatch that waits for a lease another flow holds does not start once the runtime is told to stop, and does not keep it from exiting', async () => {
  const ctx = newRun();
  const runtime = await runtimeFor(ctx);
  core.thread(ctx.taskId).lease = { leaseId: 'other', holder: 'another flow', takenAt: new Date().toISOString(), expiresAt: Date.now() + 600000 };
  const envelope = await dispatch(ctx, 'the task', { taskId: ctx.taskId });
  await waitFor(() => runtime.log().includes('is leased by another flow'), 30000, 'the wait for the lease', runtime.log);
  runtime.child.kill('SIGTERM');
  await waitFor(() => runtime.child.exitCode !== null || runtime.child.signalCode !== null, 30000, 'the exit, long before the other flow\'s lease ends', runtime.log);
  assert.deepEqual(await runtime.exited, { code: 0, signal: null }, runtime.log());
  assert.deepEqual(stepsOf(envelope), []);
  assert.equal(await pendingCount(ctx), 1);
});

test('Concurrent Sessions REQ-11: told to stop while Core answers its lease, a dispatch starts no step and gives the lease back', async () => {
  const ctx = newRun();
  const runtime = await runtimeFor(ctx);
  const envelope = envelopeFor(ctx, 'the task');
  const restore = afterEachWrite(async ({ method, path: route }) => {
    if (method !== 'POST' || route !== `/a2a/tasks/${envelope.taskId}/lease`) return;
    runtime.child.kill('SIGTERM');
    await waitFor(() => runtime.log().includes('Shutting down'), 10000, 'the stop', runtime.log);
  });
  try {
    await addEntry(redis, ctx.project, envelope);
    assert.deepEqual(await runtime.exited, { code: 0, signal: null }, runtime.log());
  } finally { restore(); }
  assert.deepEqual(stepsOf(envelope), []);
  assert.equal(core.thread(envelope.taskId).lease, null);
  assert.equal(await pendingCount(ctx), 1);
});

test('Concurrent Sessions REQ-11, REQ-09: killed while it waits for two sessions to end, the runtime leaves both entries pending, and the next start ends both as interrupted', async () => {
  const ctx = newRun();
  const runtime = await runtimeFor(ctx);
  const open = [await dispatch(ctx, 'STUB hang\none'), await dispatch(ctx, 'STUB hang\ntwo')];
  for (const envelope of open) await opened(envelope, runtime);
  await waitFor(() => ctx.home.starts().length === 2, 60000, 'two turns', runtime.log);
  strays.push(...ctx.home.starts().map(s => s.pid));
  runtime.child.kill('SIGTERM');
  await waitFor(() => runtime.log().includes('Shutting down'), 10000, 'the stop', runtime.log);
  await sleep(500);
  assert.equal(runtime.child.exitCode, null, 'it waits for the sessions');
  await runtime.kill();
  assert.equal(await pendingCount(ctx), 2);
  const turns = ctx.home.starts().length;
  const restarted = await runtimeFor(ctx);
  await settled(ctx, 0, restarted);
  for (const envelope of open) {
    assert.deepEqual(stepsOf(envelope).map(s => [s.outcome, s.detail.reason]), [['failed', 'interrupted']]);
    assert.deepEqual((await reportsOf(ctx, envelope)).map(r => [r.status, r.reason]), [['failed', 'interrupted']]);
  }
  assert.equal(ctx.home.starts().length, turns);
});
