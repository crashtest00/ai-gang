// A session's turns (Agent Runtime REQ-08; CP-03): a later turn of a session
// comes only from a message queued to it, one turn per message, and the
// dispatch's `Max session turns` caps the session's turns. Each dispatch, a
// rework included, starts a new session on the thread.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startFakeCore } from './fake-core.js';
import { dispatchPrompt, GLOBAL_MODULES, harnessHome, removeScratch, taskEnvelope, TEST_MODULES } from './support.js';

let core;
before(async () => { core = await startFakeCore(); });
after(async () => { await core.close(); removeScratch(); });

const DRIVER = path.join(import.meta.dirname, 'loop-driver.ts');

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

test('REQ-08: with Max session turns 2 and three messages queued, the session runs two turns and stops with turn-cap', async () => {
  const ctx = setup();
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('STUB sleep 800\nthe dispatch', { extra: ['Max session turns: 2'] }));
  const messages = [1, 2, 3].map(n => queued(ctx.taskId, n));
  const reports = await drive(ctx.home, { coreUrl: core.url, token: ctx.token, project: ctx.project, dispatches: [{ envelope, inject: messages }] });

  const starts = ctx.home.starts();
  assert.deepEqual(starts.map(s => s.prompt.split('\n').at(-1)), ['the dispatch', 'queued 1'], 'two turns, the second on the first queued message');
  assert.equal(starts[1].env.lastMessageId, messages[0].messageId);
  const steps = core.thread(ctx.taskId).steps;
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
  const steps = core.thread(ctx.taskId).steps;
  assert.deepEqual(steps.map(s => [s.session, s.detail.turn, s.stop]), [[first.messageId, 1, 'turn-cap'], [rework.messageId, 1, null]]);
  assert.deepEqual(reports.map(r => r.correlationId), [first.messageId, rework.messageId]);
});
