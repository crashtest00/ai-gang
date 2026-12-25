// The runtime through its real path (Agent Runtime REQ-03 to REQ-06, REQ-08,
// REQ-13): setup/runtime/main.ts runs as its own process against the test
// Redis, consumes dispatches from an agent stream, records each step in a fake
// of Core's thread routes, and runs each turn as a stub harness on PATH.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startFakeCore } from './fake-core.js';
import {
  addEntry, alive, cleanupRedis, dispatchPrompt, harnessHome, newProject, redisClient, removeScratch, sleep,
  startRuntime, statuses, streamName, taskEnvelope, waitFor,
} from './support.js';
import { sessionLaunch } from '../launch.ts';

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
  for (const project of projects) {
    await cleanupRedis(redis, project);
    await cleanupRedis(redis, project, 'frontend');
  }
  await redis.quit();
  await core.close();
  removeScratch();
});

// A project with its own token, thread and stub harness home.
function setup(prefix) {
  const project = newProject(prefix);
  projects.push(project);
  const token = core.addProject(project);
  const taskId = crypto.randomUUID();
  core.addThread(taskId, project);
  return { project, token, taskId, home: harnessHome() };
}

async function runtimeFor(ctx, options = {}) {
  const runtime = await startRuntime({ home: ctx.home, project: ctx.project, token: ctx.token, core, ...options });
  runtimes.push(runtime);
  return runtime;
}

const statusOf = (ctx, envelope) => async () =>
  (await statuses(redis, ctx.project, ctx.taskId)).find(s => s.correlationId === envelope.messageId);

test('REQ-03, REQ-06: a thread of three steps runs three harness turns, each step\'s records readable in Core before the next turn starts', async () => {
  const ctx = setup('t2three');
  const runtime = await runtimeFor(ctx);
  const prompts = [1, 2, 3].map(n => dispatchPrompt(`STUB sleep 150\nstep ${n}`));
  const envelopes = prompts.map(p => taskEnvelope(ctx.project, ctx.taskId, p));
  for (const envelope of envelopes) await addEntry(redis, ctx.project, envelope);
  for (const envelope of envelopes) await waitFor(statusOf(ctx, envelope), 30000, 'each completion', runtime.log);

  const thread = core.thread(ctx.taskId);
  assert.equal(thread.steps.length, 3);
  const starts = ctx.home.starts();
  assert.equal(starts.length, 3, 'three harness turns');
  for (let n = 0; n < 3; n += 1) {
    const step = thread.steps[n];
    assert.equal(step.outcome, 'completed');
    assert.equal(step.messageId, envelopes[n].messageId);
    assert.equal(step.session, envelopes[n].messageId);
    assert.deepEqual(step.messages[0].text, `stub output for ${ctx.taskId}\n`, 'the turn\'s output is on its record');
    assert.equal(step.detail.handler, 'harness_turn');
    assert.ok(starts[n].prompt.endsWith(`step ${n + 1}`));
    // Core answered the thread's steps to the turn as it started: every
    // earlier step is there, already ended.
    assert.equal(starts[n].steps.length, n + 1, 'the running step\'s start is recorded before its turn is launched');
    assert.equal(starts[n].steps[n].endedAt, null);
    for (let earlier = 0; earlier < n; earlier += 1) {
      assert.equal(starts[n].steps[earlier].outcome, 'completed');
      assert.ok(Date.parse(starts[n].steps[earlier].endedAt) <= starts[n].at, 'ended before the next turn started');
    }
  }

  // REQ-06: each step is one harness turn launched by sessionLaunch, shown by
  // the launch's arguments and the prompt on standard input.
  const launch = sessionLaunch(prompts[0]);
  // The one argument the launch does not hold names the turn's own skills
  // (Concurrent Sessions REQ-04).
  assert.match(starts[0].argv.at(-2), /^--add-dir=/);
  assert.deepEqual(starts[0].argv.toSpliced(-2, 1), launch.args);
  assert.equal(starts[0].prompt, launch.prompt);
  assert.equal(starts[0].env.agentId, 'backend-agent');
  assert.equal(starts[0].env.taskId, ctx.taskId);
  assert.equal(starts[0].env.threadId, ctx.taskId, 'the turn is given its thread');
  assert.equal(starts[0].env.token, ctx.token, 'the turn is given the project\'s token');
  assert.equal(starts[0].env.lastMessageId, envelopes[0].payload.messageId);

  // Each completion is reported once, under a messageId fixed by its session.
  const reports = await statuses(redis, ctx.project, ctx.taskId);
  assert.deepEqual(reports.map(r => r.payload.status), ['completed', 'completed', 'completed']);
  assert.deepEqual(reports.map(r => r.messageId), envelopes.map(e => `${e.messageId}:status`));

  // REQ-12: each step's output is kept in the thread's own directory, outside the checkout.
  const log = path.join(ctx.home.dir, 'tmp', 'vertair-threads', encodeURIComponent(ctx.taskId), 'steps', `${thread.steps[0].id}.log`);
  assert.match(fs.readFileSync(log, 'utf8'), /stub output for/);
});

test('REQ-03: killed after a step\'s write and before the next step, the runtime resumes at the next step without repeating the persisted one', async () => {
  const ctx = setup('t2resume');
  const first = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 50\nfirst'));
  const second = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 50\nsecond'));
  const runtime = await runtimeFor(ctx, { hostname: `${ctx.project}-host` });
  let killed = false;
  core.hooks.afterWrite = async ({ method, path: route, status }) => {
    if (!killed && method === 'PATCH' && route.startsWith(`/a2a/tasks/${ctx.taskId}/steps/`) && status === 200) {
      killed = true;
      await runtime.kill();
    }
  };
  try {
    await addEntry(redis, ctx.project, first);
    await addEntry(redis, ctx.project, second);
    await waitFor(() => killed, 30000, 'the first step\'s end to be written', runtime.log);
  } finally {
    core.hooks.afterWrite = null;
  }
  assert.equal(core.thread(ctx.taskId).steps.length, 1, 'the next step had not started');
  assert.equal(core.thread(ctx.taskId).steps[0].outcome, 'completed', 'the first step\'s end is persisted');

  const restarted = await runtimeFor(ctx, { hostname: `${ctx.project}-host` });
  await waitFor(statusOf(ctx, second), 30000, 'the second step to complete', restarted.log);
  await waitFor(statusOf(ctx, first), 30000, 'the first dispatch\'s report', restarted.log);
  const starts = ctx.home.starts();
  assert.deepEqual(starts.map(s => s.prompt.split('\n').at(-1)), ['first', 'second'], 'the persisted step did not run again');
  const steps = core.thread(ctx.taskId).steps;
  assert.deepEqual(steps.map(s => [s.messageId, s.outcome]), [[first.messageId, 'completed'], [second.messageId, 'completed']]);
});

test('REQ-04: an entry for a thread whose step is running waits; the running step completes unchanged and the next step\'s input holds the entry\'s message', async () => {
  const ctx = setup('t2inject');
  // Two of the container's agent streams, so the second entry is delivered
  // while the first step runs.
  const runtime = await runtimeFor(ctx, { env: { AGENT_CHANNEL_SUFFIX: '', AGENT_CHANNEL_SUFFIXES: 'backend,frontend' } });
  const first = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 1500\nthe first message'));
  const second = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('the second message', { agent: 'frontend-agent' }));
  await addEntry(redis, ctx.project, first);
  await waitFor(() => ctx.home.starts().length === 1, 30000, 'the first turn to start', runtime.log);
  await addEntry(redis, ctx.project, second, 'frontend');
  await waitFor(statusOf(ctx, second), 30000, 'the second step', runtime.log);
  const calls = ctx.home.calls();
  const [start1, end1, start2] = calls;
  assert.deepEqual(calls.map(c => c.kind), ['start', 'end', 'start', 'end'], 'the running step was not restarted');
  assert.ok(start1.prompt.endsWith('the first message'));
  assert.ok(!start1.prompt.includes('the second message'), 'the running step\'s input is unchanged');
  assert.ok(end1.at <= start2.at, 'the second step starts after the first ends');
  assert.ok(start2.prompt.endsWith('the second message'));
  assert.equal(start2.env.agentId, 'frontend-agent');
});

test('REQ-04: an unacknowledged entry whose step had not started runs once after a restart', async () => {
  const ctx = setup('t2unacked');
  const stream = streamName(ctx.project);
  await redis.xGroupCreate(stream, 'agent-backend', '0', { MKSTREAM: true });
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('pending'));
  await addEntry(redis, ctx.project, envelope);
  // A consumer took the entry and died before its step started.
  const taken = await redis.xReadGroup('agent-backend', 'a-consumer-that-died', [{ key: stream, id: '>' }], { COUNT: 1 });
  assert.equal(taken[0].messages.length, 1);
  assert.equal(core.thread(ctx.taskId).steps.length, 0);

  const runtime = await runtimeFor(ctx);
  await waitFor(statusOf(ctx, envelope), 30000, 'the reclaimed entry to run', runtime.log);
  await sleep(2500);
  assert.equal(ctx.home.starts().length, 1, 'it ran once');
  assert.equal(core.thread(ctx.taskId).steps.length, 1);
  assert.equal((await redis.xPending(stream, 'agent-backend')).pending, 0, 'and was acknowledged');
});

test('REQ-04: one entry delivered twice runs one step', async () => {
  const ctx = setup('t2dupe');
  const runtime = await runtimeFor(ctx);
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 100\nonce'));
  await addEntry(redis, ctx.project, envelope);
  await addEntry(redis, ctx.project, envelope);
  await waitFor(async () => (await redis.xPending(streamName(ctx.project), 'agent-backend')).pending === 0
    && (await statuses(redis, ctx.project, ctx.taskId)).length >= 1, 30000, 'both deliveries to settle', runtime.log);
  await waitFor(() => runtime.log().includes('already ran'), 30000, 'the duplicate to be recognised', runtime.log);
  assert.equal(ctx.home.starts().length, 1, 'one turn');
  assert.equal(core.thread(ctx.taskId).steps.length, 1, 'one step');
  const reports = await statuses(redis, ctx.project, ctx.taskId);
  assert.deepEqual([...new Set(reports.map(r => r.messageId))], [`${envelope.messageId}:status`],
    'one report, which a repeat carries under the same messageId');
});

test('REQ-05: two runtime processes on one stream never run two steps of one thread at once', async () => {
  const ctx = setup('t2twoproc');
  const one = await runtimeFor(ctx, { hostname: `${ctx.project}-one` });
  const two = await runtimeFor(ctx, { hostname: `${ctx.project}-two` });
  const first = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 1200\nfirst'));
  const second = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 300\nsecond'));
  await addEntry(redis, ctx.project, first);
  await waitFor(() => ctx.home.starts().length === 1, 30000, 'the first turn', () => one.log() + two.log());
  await addEntry(redis, ctx.project, second);
  await waitFor(statusOf(ctx, second), 30000, 'the second step', () => one.log() + two.log());
  await waitFor(statusOf(ctx, first), 30000, 'the first step', () => one.log() + two.log());
  const calls = ctx.home.calls();
  assert.deepEqual(calls.map(c => c.kind), ['start', 'end', 'start', 'end']);
  assert.ok(calls[1].at <= calls[2].at, 'the steps ran one after the other');
  const steps = core.thread(ctx.taskId).steps;
  assert.ok(Date.parse(steps[0].endedAt) <= Date.parse(steps[1].startedAt), 'and so do their records');
  assert.match(one.log() + two.log(), /is leased by .*; waiting for it/, 'the second process waited for the lease');
  // Each entry is acknowledged after its status is published, so the pending
  // count is read once it settles, not at the instant the status appears.
  const pending = async () => (await redis.xPendingRange(streamName(ctx.project), 'agent-backend', '-', '+', 10)).length;
  await waitFor(async () => (await pending()) === 0, 5000, 'both entries acknowledged', () => one.log() + two.log());
  assert.equal(await pending(), 0);
});

test('REQ-13: a turn whose harness exits non-zero runs once and the work item gets one failed report', async () => {
  const ctx = setup('t2failed');
  const runtime = await runtimeFor(ctx);
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB exit 3'));
  await addEntry(redis, ctx.project, envelope);
  const status = await waitFor(statusOf(ctx, envelope), 30000, 'the failed report', runtime.log);
  assert.equal(status.payload.status, 'failed');
  assert.equal(status.payload.reason, 'exit_code_3');
  await sleep(2500);
  assert.equal(ctx.home.starts().length, 1, 'the turn is not replayed');
  assert.equal((await statuses(redis, ctx.project, ctx.taskId)).length, 1, 'one failed report');
  assert.equal(core.thread(ctx.taskId).steps[0].outcome, 'failed');
  assert.equal((await redis.xPending(streamName(ctx.project), 'agent-backend')).pending, 0, 'the entry is acknowledged');
});

test('REQ-13: killed after a step\'s start is recorded and before its turn ends, the runtime reports the step failed once on restart and does not run it again', async () => {
  const ctx = setup('t2crash');
  const runtime = await runtimeFor(ctx, { hostname: `${ctx.project}-host` });
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB hang'));
  await addEntry(redis, ctx.project, envelope);
  const [start] = await waitFor(() => (ctx.home.starts().length ? ctx.home.starts() : null), 30000, 'the turn', runtime.log);
  // The container dies: the runtime and its turn with it.
  await runtime.kill();
  process.kill(start.pid, 'SIGKILL');
  assert.equal(core.thread(ctx.taskId).steps[0].endedAt, null);

  const restarted = await runtimeFor(ctx, { hostname: `${ctx.project}-host` });
  const status = await waitFor(statusOf(ctx, envelope), 30000, 'the failed report', restarted.log);
  assert.equal(status.payload.status, 'failed');
  assert.equal(status.payload.reason, 'interrupted');
  await sleep(2500);
  assert.equal(ctx.home.starts().length, 1, 'the turn did not run again');
  assert.equal((await statuses(redis, ctx.project, ctx.taskId)).length, 1, 'one failed report');
  const [step] = core.thread(ctx.taskId).steps;
  assert.equal(step.outcome, 'failed');
  assert.equal(step.detail.reason, 'interrupted');
});

for (const [what, status, baseline] of [
  ['`cancelled`', 'cancelled', 'cancelled'],
  ['a custom status whose baseline is `cancelled`', 'abandoned', 'cancelled'],
]) {
  test(`REQ-05, REQ-13: setting a running thread's work item to ${what} cancels its turn at the lease's next renewal`, async () => {
    const ctx = setup('t2cancel');
    const runtime = await runtimeFor(ctx);
    const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB child'));
    await addEntry(redis, ctx.project, envelope);
    const [start] = await waitFor(() => (ctx.home.starts().length ? ctx.home.starts() : null), 30000, 'the turn', runtime.log);
    assert.ok(alive(start.pid) && alive(start.childPid));
    const cancelledAt = Date.now();
    core.setStatus(ctx.taskId, status, baseline);
    await waitFor(() => core.thread(ctx.taskId).steps[0].endedAt, 30000, 'the step to end', runtime.log);
    assert.ok(Date.now() - cancelledAt < 60000, 'within 60 seconds');
    const [step] = core.thread(ctx.taskId).steps;
    assert.equal(step.outcome, 'cancelled');
    assert.equal(step.detail.reason, 'cancelled');
    await waitFor(() => !alive(start.pid) && !alive(start.childPid), 10000, 'the turn\'s processes to end');
    await sleep(500);
    assert.deepEqual(await statuses(redis, ctx.project, ctx.taskId), [], 'a cancelled work item gets no task status');
    assert.equal(core.thread(ctx.taskId).lease, null, 'the lease is released');

    // A dispatch to a thread already cancelled starts no step.
    const later = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('after the cancel'));
    await addEntry(redis, ctx.project, later);
    await waitFor(() => runtime.log().includes(`${later.messageId} starts no step`), 30000, 'the refusal', runtime.log);
    assert.equal(core.thread(ctx.taskId).steps.length, 1);
    assert.equal(ctx.home.starts().length, 1);
  });
}

test('REQ-08: a turn that runs past the wall-clock cap is cancelled at the cap and the dispatch fails as a timeout', async () => {
  const ctx = setup('t2wall');
  const runtime = await runtimeFor(ctx, { timings: { turnWallMs: 1000 } });
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB child'));
  await addEntry(redis, ctx.project, envelope);
  const status = await waitFor(statusOf(ctx, envelope), 30000, 'the timeout', runtime.log);
  const [start] = ctx.home.starts();
  assert.equal(status.payload.status, 'failed');
  assert.equal(status.payload.reason, 'timeout');
  const [step] = core.thread(ctx.taskId).steps;
  assert.equal(step.outcome, 'cancelled');
  assert.equal(step.stop, 'wall-clock-cap');
  // The cap runs from the turn's launch, which follows the step's start; the
  // stand-in's own start record comes later, after its process boots, so it is
  // not the origin. The cap is 1000 ms, and the cancel and its 5 s grace
  // bound the end.
  const ran = Date.parse(step.endedAt) - Date.parse(step.startedAt);
  assert.ok(ran >= 1000 && ran < 5000, `cancelled at the cap, after ${ran} ms from the step's start`);
  await waitFor(() => !alive(start.pid) && !alive(start.childPid), 10000, 'the turn\'s processes to end');
});

test('REQ-08: a block that carries Pin twice, or Max session turns twice, is refused as malformed and nothing is launched', async () => {
  const ctx = setup('t2block');
  const runtime = await runtimeFor(ctx);
  for (const extra of [['Pin: abc', 'Pin: def'], ['Max session turns: 1', 'Max session turns: 2']]) {
    const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('prompt', { extra }));
    await addEntry(redis, ctx.project, envelope);
    const status = await waitFor(statusOf(ctx, envelope), 30000, 'the refusal', runtime.log);
    assert.equal(status.payload.status, 'failed');
    assert.equal(status.payload.reason, 'invalid_message');
    assert.match(status.payload.diagnostic, new RegExp(`malformed ## DISPATCH line: "${extra[1]}"`));
  }
  assert.equal(ctx.home.starts().length, 0);
  assert.deepEqual(core.thread(ctx.taskId).steps.map(s => s.outcome), ['failed', 'failed'], 'each refusal is on the thread');
});

test('REQ-03: a write to a thread of another project is refused, and the dispatch is not run', async () => {
  const ctx = setup('t2other');
  const otherProject = newProject('t2owner');
  core.addProject(otherProject);
  const foreign = crypto.randomUUID();
  core.addThread(foreign, otherProject);
  const runtime = await runtimeFor(ctx);
  const envelope = taskEnvelope(ctx.project, foreign, dispatchPrompt('not ours'));
  await addEntry(redis, ctx.project, envelope);
  await waitFor(() => /answered 403/.test(runtime.log()), 30000, 'Core\'s refusal', runtime.log);
  await waitFor(async () => (await redis.xLen(`${streamName(ctx.project)}:dead`)) === 1, 30000, 'the dead letter', runtime.log);
  assert.equal(ctx.home.starts().length, 0);
  assert.equal(core.thread(foreign).steps.length, 0, 'nothing is written to the other project\'s thread');
  assert.equal(core.thread(foreign).lease, null);
});

test('REQ-03: without a per-project token the runtime does not start', async () => {
  const ctx = setup('t2notoken');
  await assert.rejects(
    startRuntime({ home: ctx.home, project: ctx.project, token: '', core, env: { VERTAIR_CORE_TOKEN_DIR: ctx.home.dir } }),
    /no per-project token/,
  );
});

test('an entry naming another project is dead-lettered and nothing runs', async () => {
  const ctx = setup('t2project');
  const runtime = await runtimeFor(ctx);
  const envelope = { ...taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('x')), project: 'someone-else' };
  await addEntry(redis, ctx.project, envelope);
  await waitFor(async () => (await redis.xLen(`${streamName(ctx.project)}:dead`)) === 1, 30000, 'the dead letter', runtime.log);
  assert.equal(ctx.home.starts().length, 0);
  assert.equal(core.thread(ctx.taskId).steps.length, 0);
});
