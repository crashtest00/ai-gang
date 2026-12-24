// The runtime's client of Core's thread routes (Agent Runtime REQ-03, REQ-05,
// REQ-09, REQ-11, REQ-12), against the fake of the build brief's Core
// interface. Every call carries the project's own bearer token.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startFakeCore } from './fake-core.js';
import { CoreError, createCoreClient, readProjectToken } from '../core-client.ts';
import { removeScratch, tempDir } from './support.js';

let core;
before(async () => { core = await startFakeCore(); });
after(async () => { await core.close(); removeScratch(); });

function client(project = `p-${crypto.randomUUID().slice(0, 8)}`) {
  const token = core.addProject(project);
  const thread = crypto.randomUUID();
  core.addThread(thread, project);
  return { project, token, thread, core: createCoreClient({ baseUrl: core.url, token }) };
}

test('REQ-03: a step\'s start and end are written to its thread, and a second start for one messageId answers the first step', async () => {
  const c = client();
  const step = await c.core.startStep(c.thread, { messageId: 'm1', session: 's1', messages: [{ role: 'user' }], detail: { turn: 1 } });
  assert.equal(step.session, 's1');
  assert.equal(step.endedAt, null);
  const again = await c.core.startStep(c.thread, { messageId: 'm1', session: 's1', messages: [] });
  assert.equal(again.duplicate.id, step.id);
  const ended = await c.core.endStep(c.thread, step.id, { outcome: 'completed', stop: 'turn-cap', messages: [{ role: 'agent', text: 'x' }] });
  assert.equal(ended.outcome, 'completed');
  assert.equal(ended.stop, 'turn-cap');
  await assert.rejects(c.core.endStep(c.thread, step.id, { outcome: 'failed' }),
    err => err instanceof CoreError && err.status === 409 && err.code === 'step-ended' && err.body.step.id === step.id);
  const thread = await c.core.readThread(c.thread);
  assert.deepEqual(thread.steps.map(s => s.id), [step.id]);
  assert.equal(core.events.at(-1).project, c.project, 'the call was made as the project');
});

test('REQ-03: a thread of another project is refused, and an unknown one reads as empty', async () => {
  const mine = client();
  const theirs = client();
  await assert.rejects(mine.core.startStep(theirs.thread, { messages: [] }), err => err.status === 403);
  await assert.rejects(mine.core.readThread(theirs.thread), err => err.status === 403);
  assert.deepEqual((await mine.core.readThread('no-such-thread')).steps, []);
  const anonymous = createCoreClient({ baseUrl: core.url, token: 'not-a-token' });
  await assert.rejects(anonymous.readThread(mine.thread), err => err.status === 401);
});

test('REQ-05: a lease is taken, refused to a second holder, renewed, lost and released', async () => {
  const c = client();
  const taken = await c.core.takeLease(c.thread, 'one', 5);
  assert.equal(taken.held, true);
  assert.equal(taken.status, 'in-progress');
  const refused = await c.core.takeLease(c.thread, 'two', 5);
  assert.deepEqual(refused, { held: false, holder: 'one' });
  core.setStatus(c.thread, 'abandoned', 'cancelled');
  const renewed = await c.core.renewLease(c.thread, taken.leaseId, 5);
  assert.equal(renewed.held, true);
  assert.equal(renewed.baseline, 'cancelled', 'each renewal answers the work item\'s status and baseline');
  assert.deepEqual(await c.core.renewLease(c.thread, 'another-lease', 5), { held: false, lost: true });
  await c.core.releaseLease(c.thread, taken.leaseId);
  assert.equal((await c.core.takeLease(c.thread, 'two', 5)).held, true);
});

test('REQ-11: a thread\'s values are read, written and deleted', async () => {
  const c = client();
  assert.equal(await c.core.getValue(c.thread, 'k'), null);
  await c.core.setValue(c.thread, 'k', { a: 1 });
  assert.deepEqual(await c.core.getValue(c.thread, 'k'), { a: 1 });
  await c.core.deleteValue(c.thread, 'k');
  assert.equal(await c.core.getValue(c.thread, 'k'), null);
});

test('REQ-09: a child thread is created under its parent and read by its id', async () => {
  const c = client();
  const child = await c.core.createChild(c.thread, 'reviewer', { scope: 'all' });
  assert.equal(child.parentId, c.thread);
  assert.equal(child.project, c.project);
  const read = await c.core.readChild(child.id);
  assert.equal(read.as, 'reviewer');
  assert.deepEqual(read.arguments, { scope: 'all' });
});

test('REQ-12: the project\'s checkout lock is held by one thread at a time', async () => {
  const c = client();
  const other = crypto.randomUUID();
  core.addThread(other, c.project);
  const lock = await c.core.takeCheckoutLock(c.thread, 'one');
  assert.equal(lock.held, true);
  assert.deepEqual(await c.core.takeCheckoutLock(other, 'two'), { held: false, threadId: c.thread });
  await c.core.releaseCheckoutLock(lock.lockId);
  assert.equal((await c.core.takeCheckoutLock(other, 'two')).held, true);
});

test('Core unreachable is an error naming the route', async () => {
  const unreachable = createCoreClient({ baseUrl: 'http://127.0.0.1:1', token: 't', timeoutMs: 2000 });
  await assert.rejects(unreachable.readThread('x'), err => err.code === 'unreachable' && /GET \/a2a\/tasks\/x/.test(err.message));
});

test('REQ-03: the project\'s token comes from its variable, else from the file named for the project', () => {
  assert.equal(readProjectToken('alpha', { VERTAIR_CORE_TOKEN: 'from-env' }), 'from-env');
  const dir = tempDir('core-token-');
  fs.writeFileSync(path.join(dir, 'alpha'), 'from-file\n');
  assert.equal(readProjectToken('alpha', { VERTAIR_CORE_TOKEN_DIR: dir }), 'from-file');
  assert.throws(() => readProjectToken('beta', { VERTAIR_CORE_TOKEN_DIR: dir }), /no per-project token for beta/);
  fs.writeFileSync(path.join(dir, 'gamma'), '\n');
  assert.throws(() => readProjectToken('gamma', { VERTAIR_CORE_TOKEN_DIR: dir }), /is empty/);
});
