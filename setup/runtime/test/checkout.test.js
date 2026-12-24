// The project's checkout through the runtime's real path (Agent Runtime
// REQ-12, REQ-13): setup/runtime/main.ts runs as its own process against the
// test Redis and a fake of Core, with a git checkout of a bare origin as its
// project checkout. A step granted edit-file or write-file is a writer and
// holds Core's checkout lock for its turn; any other step is a verifier in a
// snapshot with no remote and no repository credential.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startFakeCore } from './fake-core.js';
import {
  addEntry, alive, cleanupRedis, dispatchPrompt, newProject, redisClient, removeScratch, sleep,
  startRuntime, statuses, taskEnvelope, tempDir, waitFor,
} from './support.js';
import { cancelHome, gitIn, killStray, makeCheckout } from './cancel.test.js';

let core;
let redis;
const projects = [];
const runtimes = [];
const strays = [];
const lockAnswers = [];

before(async () => {
  core = await startFakeCore();
  redis = await redisClient();
  core.hooks.afterWrite = ({ method, path: route, status, answer }) => {
    if (route === '/projects/checkout-lock') lockAnswers.push({ at: Date.now(), method, status, answer });
  };
});

after(async () => {
  for (const runtime of runtimes) await runtime.kill();
  for (const pid of strays) killStray(pid);
  for (const project of projects) {
    await cleanupRedis(redis, project);
    await cleanupRedis(redis, project, 'frontend');
  }
  await redis.quit();
  await core.close();
  removeScratch();
});

function setup(prefix) {
  const project = newProject(prefix);
  projects.push(project);
  return { project, token: core.addProject(project), repo: makeCheckout(), threads: [] };
}

function thread(ctx) {
  const taskId = crypto.randomUUID();
  core.addThread(taskId, ctx.project);
  ctx.threads.push(taskId);
  return taskId;
}

async function runtimeFor(ctx, home, options = {}) {
  const runtime = await startRuntime({
    home, project: ctx.project, token: ctx.token, core, ...options,
    env: { VERTAIR_CHECKOUT_DIR: ctx.repo.checkout, GH_TOKEN: 'test-repository-token', GITHUB_TOKEN: 'test-repository-token', ...options.env },
  });
  runtimes.push(runtime);
  return runtime;
}

// The project's lock answers: a take or release names the project, and a
// refusal names the thread that holds the lock.
const lockEvents = ctx => lockAnswers.filter(l => l.answer
  && (l.answer.project === ctx.project || ctx.threads.includes(l.answer.threadId)));
const statusFor = (ctx, taskId, envelope) => async () =>
  (await statuses(redis, ctx.project, taskId)).find(s => s.correlationId === envelope.messageId);

const WRITER = ['read-file', 'edit-file', 'run-shell'];
const VERIFIER = ['read-file', 'run-shell'];

test('REQ-12: two writer steps in one project, in two runtimes sharing the checkout, never overlap, shown by their lock times', async () => {
  const ctx = setup('t4writers');
  const homeA = cancelHome();
  const homeB = cancelHome();
  const a = await runtimeFor(ctx, homeA, { suffix: 'backend', hostname: `${ctx.project}-a` });
  const b = await runtimeFor(ctx, homeB, { suffix: 'frontend', hostname: `${ctx.project}-b` });
  const threadA = thread(ctx);
  const threadB = thread(ctx);
  const envA = taskEnvelope(ctx.project, threadA, dispatchPrompt('DO write a.txt\nDO sleep 1500', { tools: WRITER }));
  const envB = taskEnvelope(ctx.project, threadB, dispatchPrompt('DO write b.txt\nDO sleep 1500', { agent: 'frontend-agent', tools: ['write-file'] }));
  await Promise.all([addEntry(redis, ctx.project, envA, 'backend'), addEntry(redis, ctx.project, envB, 'frontend')]);
  await waitFor(statusFor(ctx, threadA, envA), 30000, 'writer A', a.log);
  await waitFor(statusFor(ctx, threadB, envB), 30000, 'writer B', b.log);

  const turns = [homeA, homeB].map(home => ({ start: home.of('start')[0], end: home.of('end')[0] }));
  const [first, second] = turns.sort((x, y) => x.start.at - y.start.at);
  assert.ok(second.start.at >= first.end.at, `the second writer started ${second.start.at - first.end.at} ms after the first ended`);

  // The lock's record in Core: taken, released, taken, released, each take
  // by one thread and each refusal while the other held it.
  const events = lockEvents(ctx);
  const held = events.filter(e => e.method === 'POST' && e.status === 201);
  const released = events.filter(e => e.method === 'DELETE' && e.status === 200);
  assert.equal(held.length, 2);
  assert.equal(released.length, 2);
  assert.deepEqual(new Set(held.map(e => e.answer.threadId)), new Set([threadA, threadB]));
  assert.ok(held[1].at >= released[0].at, 'the second take follows the first release');
  assert.ok(released[0].at >= first.end.at, 'the first lock is released after its turn ended');
  assert.ok(held[1].at <= second.start.at, 'the second turn starts once its lock is held');
  assert.ok(events.some(e => e.method === 'POST' && e.status === 409), 'a take while the lock was held was refused');
  assert.match(a.log() + b.log(), /The checkout is locked by thread .*; .* waits for it/);
  for (const turn of turns) assert.equal(turn.start.cwd, ctx.repo.checkout, 'each writer runs in the checkout');
  assert.ok(fs.existsSync(path.join(ctx.repo.checkout, 'a.txt')) && fs.existsSync(path.join(ctx.repo.checkout, 'b.txt')));
});

test('REQ-12: a step granted run-shell and neither edit-file nor write-file is a verifier in a snapshot at the block\'s Pin, with no remote, no repository token and no push', async () => {
  const ctx = setup('t4pin');
  // The pinned commit is on the remote only: a branch the checkout has not
  // fetched.
  const other = path.join(tempDir('runtime-pin-'), 'other');
  gitIn(path.dirname(other), 'clone', '--quiet', ctx.repo.origin, other);
  fs.writeFileSync(path.join(other, 'PINNED'), 'pinned\n');
  gitIn(other, 'add', 'PINNED');
  gitIn(other, 'commit', '--quiet', '-m', 'pinned');
  gitIn(other, 'push', '--quiet', 'origin', 'HEAD:refs/heads/pinned');
  const pinned = gitIn(other, 'rev-parse', 'HEAD');
  assert.throws(() => gitIn(ctx.repo.checkout, 'cat-file', '-e', `${pinned}^{commit}`), 'the checkout lacks the pinned commit');
  // A pull request's head is a full ref name outside refs/heads and refs/tags
  // (Quality Engineer REQ-02 writes `Pin: refs/pull/<n>/head`), on a commit no
  // branch holds.
  fs.writeFileSync(path.join(other, 'PULL'), 'pull\n');
  gitIn(other, 'add', 'PULL');
  gitIn(other, 'commit', '--quiet', '-m', 'pull request head');
  gitIn(other, 'push', '--quiet', 'origin', 'HEAD:refs/pull/7/head');
  const pullHead = gitIn(other, 'rev-parse', 'HEAD');
  const refsBefore = gitIn(ctx.repo.checkout, 'for-each-ref');

  const home = cancelHome();
  const runtime = await runtimeFor(ctx, home);
  for (const [pin, expected] of [[pinned, pinned], ['pinned', pinned], ['refs/pull/7/head', pullHead]]) {
    const taskId = thread(ctx);
    const envelope = taskEnvelope(ctx.project, taskId, dispatchPrompt('DO verify', { tools: VERIFIER, extra: [`Pin: ${pin}`] }));
    await addEntry(redis, ctx.project, envelope);
    const status = await waitFor(statusFor(ctx, taskId, envelope), 30000, `the verifier at ${pin}`, runtime.log);
    assert.equal(status.payload.status, 'completed', runtime.log());
    const verify = home.of('verify').at(-1);
    const start = home.of('start').at(-1);
    assert.equal(verify.head, expected, `the snapshot is at the Pin (${pin})`);
    assert.equal(verify.remotes, '', '`git remote` is empty');
    assert.notEqual(verify.pushStatus, 0, `a push fails: ${verify.pushError}`);
    assert.deepEqual(start.credential, [], 'the environment holds no repository token');
    const snapshots = path.join(home.dir, 'tmp', 'vertair-threads', taskId, 'snapshots');
    assert.ok(verify.cwd.startsWith(`${snapshots}${path.sep}`), `the working directory ${verify.cwd} is a snapshot in the thread's directory`);
    assert.ok(!fs.existsSync(path.join(ctx.repo.checkout, 'verifier-wrote.txt')), 'what the verifier wrote stays out of the checkout');
    assert.ok(!fs.existsSync(verify.cwd), 'the snapshot is removed after the turn');
  }
  assert.equal(gitIn(ctx.repo.checkout, 'rev-parse', 'HEAD'), ctx.repo.head, 'the checkout\'s HEAD is unchanged');
  assert.equal(gitIn(ctx.repo.checkout, 'for-each-ref'), refsBefore, 'the fetch wrote no ref in the checkout');
  assert.ok(!fs.existsSync(path.join(ctx.repo.checkout, '.git', 'FETCH_HEAD')), 'nor FETCH_HEAD');
  assert.equal(lockEvents(ctx).length, 0, 'a verifier takes no checkout lock');
});

test('REQ-12: a verifier with no Pin runs in a snapshot at the checkout\'s HEAD, while a writer holds the lock', async () => {
  const ctx = setup('t4head');
  const home = cancelHome();
  const runtime = await runtimeFor(ctx, home, { hostname: `${ctx.project}-v` });
  const writerHome = cancelHome();
  const writerRuntime = await runtimeFor(ctx, writerHome, { suffix: 'frontend', hostname: `${ctx.project}-w` });
  const writerThread = thread(ctx);
  const writer = taskEnvelope(ctx.project, writerThread, dispatchPrompt('DO sleep 3000', { tools: WRITER }));
  await addEntry(redis, ctx.project, writer, 'frontend');
  await waitFor(() => writerHome.of('start').length, 30000, 'the writer', writerRuntime.log);

  const taskId = thread(ctx);
  const envelope = taskEnvelope(ctx.project, taskId, dispatchPrompt('DO verify', { tools: VERIFIER }));
  await addEntry(redis, ctx.project, envelope);
  await waitFor(statusFor(ctx, taskId, envelope), 30000, 'the verifier', runtime.log);
  const [verify] = home.of('verify');
  assert.equal(verify.head, ctx.repo.head);
  assert.equal(verify.remotes, '');
  // The writer, which holds the lock for its 3 seconds, had not ended.
  assert.ok(!writerHome.of('end').length || writerHome.of('end')[0].at > verify.at, 'the verifier ran while the writer held the lock');
  await waitFor(statusFor(ctx, writerThread, writer), 30000, 'the writer', writerRuntime.log);
});

test('REQ-12, REQ-13: after a crash during a writer\'s turn the checkout lock stays held, the next writer does not start until an operator removes it, and the step is reported failed once', async () => {
  const ctx = setup('t4crash');
  const home = cancelHome();
  const hostname = `${ctx.project}-host`;
  const runtime = await runtimeFor(ctx, home, { hostname });
  const crashed = thread(ctx);
  const envelope = taskEnvelope(ctx.project, crashed, dispatchPrompt('DO write crash.txt\nDO hang', { tools: WRITER }));
  await addEntry(redis, ctx.project, envelope);
  const [start] = await waitFor(() => (home.of('start').length ? home.of('start') : null), 30000, 'the writer', runtime.log);
  const [taken] = lockEvents(ctx).filter(e => e.method === 'POST' && e.status === 201);
  // The container dies, and its processes with it.
  await runtime.kill();
  for (const pid of [start.pid, start.ppid]) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  await waitFor(() => !alive(start.pid) && !alive(start.ppid), 5000, 'the dead turn');

  const restarted = await runtimeFor(ctx, home, { hostname });
  const failed = await waitFor(statusFor(ctx, crashed, envelope), 30000, 'the failed report', restarted.log);
  assert.equal(failed.payload.status, 'failed');
  assert.equal(failed.payload.reason, 'interrupted');
  assert.equal(home.of('start').length, 1, 'the crashed turn did not run again');

  const next = thread(ctx);
  const later = taskEnvelope(ctx.project, next, dispatchPrompt('DO write next.txt', { tools: WRITER }));
  await addEntry(redis, ctx.project, later);
  await waitFor(() => restarted.log().includes(`${next} waits for it`), 30000, 'the next writer to wait', restarted.log);
  await sleep(4500);
  assert.equal(home.of('start').length, 1, 'the next writer does not start while the crashed writer\'s lock is held');
  assert.equal(lockEvents(ctx).filter(e => e.method === 'DELETE').length, 0, 'nothing released the lock');

  // An operator removes the lock.
  const answer = await fetch(`${core.url}/projects/checkout-lock`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ lockId: taken.answer.lockId }),
  });
  assert.equal(answer.status, 200);
  const status = await waitFor(statusFor(ctx, next, later), 30000, 'the next writer', restarted.log);
  assert.equal(status.payload.status, 'completed');
  assert.equal(home.of('start').length, 2);
  assert.equal((await statuses(redis, ctx.project, crashed)).length, 1, 'one failed report for the crashed step');
});

test('REQ-12: a PM Agent step, whose session runs through the launcher, takes no checkout lock and gets no snapshot, and its cancel ends the session', async () => {
  const ctx = setup('t4pm');
  const home = cancelHome();
  // Stands in for sudo: records its arguments and runs the command after `--`.
  const sudoLog = path.join(home.dir, 'sudo.log');
  fs.writeFileSync(path.join(home.bin, 'sudo'), `#!/bin/sh\necho "$*" >> ${JSON.stringify(sudoLog)}\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  const launcher = path.join(home.bin, 'session-launcher');
  fs.writeFileSync(launcher, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  const runtime = await runtimeFor(ctx, home, { env: { VERTAIR_SESSION_LAUNCHER: launcher } });
  const taskId = thread(ctx);
  const envelope = taskEnvelope(ctx.project, taskId, dispatchPrompt('DO setsid-shell\nDO hang', { agent: 'pm-agent', tools: WRITER }));
  await addEntry(redis, ctx.project, envelope);
  const [shell] = await waitFor(() => (home.of('shell').length ? home.of('shell') : null), 30000, 'the session', runtime.log);
  const [start] = home.of('start');
  strays.push(start.pid, start.ppid, shell.shellPid, shell.childPid);
  assert.match(fs.readFileSync(sudoLog, 'utf8'), new RegExp(`^-n -u pm-agent -- ${launcher} `), 'the session runs as its agent through sudo');
  assert.notEqual(start.cwd, ctx.repo.checkout, 'not in the checkout');
  assert.ok(!start.cwd.includes(`${path.sep}snapshots${path.sep}`), 'not in a snapshot');
  assert.deepEqual(lockEvents(ctx), [], 'no checkout lock');

  core.setStatus(taskId, 'cancelled');
  await waitFor(() => [start.pid, shell.shellPid, shell.childPid].every(pid => !alive(pid)), 12000, 'the session to end', runtime.log);
  await waitFor(() => core.thread(taskId).steps[0].endedAt, 10000, 'the step to end', runtime.log);
  assert.equal(core.thread(taskId).steps[0].outcome, 'cancelled');
});
