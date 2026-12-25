'use strict';

// Delivery Monitoring REQ-07: the six rows of the re-run record. Each message
// goes through the gateway's own routing. The CI trigger is a stand-in, Core is
// one that drops a repeated message as the real one does, and Redis is a Map
// that outlives a restart.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

require('../test/support/agentDocs').useAgentDocs();
process.env.PROJECTS_CONFIG_PATH = path.join(__dirname, '../config/projects.json');
process.env.MEMORY_API_URL = '';

const redis = require('./redis');
const admission = require('./admission');
const jenkins = require('./jenkins');
const canonicalWorkItems = require('./canonicalWorkItems');
const { _dispatchGatewayOperation: dispatchGatewayOperation } = require('./gateway');

const PROJECT = 'hello-world';
const PR = 'https://github.com/org/repo/pull/7';
const HEAD = 'a'.repeat(40);
const NEW_HEAD = 'b'.repeat(40);
const RECORDS = admission.recordsKey('reruns', PROJECT);

function world(t) {
  t.mock.reset();
  const w = { redis: new Map(), triggers: [], relays: [], comments: new Map(), triggerDown: false, relayDown: false };
  t.mock.method(redis, 'getClient', () => ({
    async set(key, value) { w.redis.set(key, value); return 'OK'; },
    async get(key) { return w.redis.has(key) ? w.redis.get(key) : null; },
  }));
  t.mock.method(jenkins, 'triggerPullRequestRebuild', async trigger => {
    if (w.triggerDown) throw new Error('connect ECONNREFUSED');
    w.triggers.push(trigger);
  });
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    if (w.relayDown) throw new Error('Redis went away');
    w.relays.push(payload);
    if (!w.comments.has(payload.sourceMessageId)) w.comments.set(payload.sourceMessageId, payload);
  });
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, () => {});
  w.deliver = (envelope, delivery) => dispatchGatewayOperation(envelope, PROJECT, delivery);
  w.records = () => JSON.parse(w.redis.get(RECORDS) || '{}');
  // [state, messageIds] of one record.
  w.record = key => { const { state, messageIds } = w.records()[key]; return [state, messageIds]; };
  return w;
}

function marked(over = {}) {
  const payload = {
    type: 'pipeline_retry', pull_requests: [PR], infrastructure: true, head_commit: HEAD,
    build_url: 'http://localhost:8080/job/hello-world-pipeline/job/PR-7/3/', failed_stage: 'Resolve', ...over,
  };
  for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key];
  return { messageId: randomUUID(), kind: 'gateway_operation', project: PROJECT, payload };
}

test('REQ-07 row 1: with no record, the record is written first and then the build is started again', async t => {
  const w = world(t);
  const message = marked();
  let atTrigger;
  t.mock.method(jenkins, 'triggerPullRequestRebuild', async trigger => { atTrigger = w.records(); w.triggers.push(trigger); });

  await w.deliver(message);

  assert.deepEqual(w.triggers, [{
    projectName: PROJECT, changeId: '7', changeUrl: PR, headCommit: HEAD,
    buildUrl: message.payload.build_url, failedStage: 'Resolve',
  }]);
  assert.deepEqual(Object.keys(atTrigger), [`${PR}@${HEAD}`]);
  assert.deepEqual(w.record(`${PR}@${HEAD}`), ['re-run', [message.messageId]]);
  assert.ok(Date.parse(w.records()[`${PR}@${HEAD}`].at));
  assert.equal(w.relays.length, 0, 'a build that is started again is not reported');
});

test('REQ-07 row 2: a message redelivered after a stop before the trigger sends the trigger', async t => {
  const w = world(t);
  const message = marked();
  w.triggerDown = true;
  await assert.rejects(() => w.deliver(message, { lastAttempt: false }), /ECONNREFUSED/);
  assert.deepEqual(w.record(`${PR}@${HEAD}`), ['re-run', [message.messageId]]);
  assert.equal(w.relays.length, 0);

  w.triggerDown = false;
  await w.deliver(message);

  assert.equal(w.triggers.length, 1);
  assert.equal(w.relays.length, 0);
  assert.deepEqual(w.record(`${PR}@${HEAD}`), ['re-run', [message.messageId]]);
});

test('REQ-07 rows 3 and 4: the second failure of a head commit is relayed with its mark, and the third does nothing', async t => {
  const w = world(t);
  const [first, second, third] = [marked(), marked(), marked()];
  for (const message of [first, second, third]) await w.deliver(message);

  assert.equal(w.triggers.length, 1, 'one re-run for the head commit');
  assert.equal(w.relays.length, 1);
  assert.equal(w.relays[0].command, 'recordPipelineFailure');
  assert.equal(w.relays[0].infrastructure, true);
  assert.equal(w.relays[0].head_commit, HEAD);
  assert.deepEqual(w.relays[0].pull_requests, [PR]);
  assert.equal(w.relays[0].sourceMessageId, second.messageId);
  assert.deepEqual(w.record(`${PR}@${HEAD}`), ['reported', [first.messageId, second.messageId]]);

  await w.deliver(first);
  await w.deliver(second);
  assert.equal(w.triggers.length, 1, 'a late redelivery starts nothing');
  assert.equal(w.relays.length, 1);
});

test('REQ-07 rows 5 and 6: three failures with no head commit give one re-run and two comments, and a repeat adds nothing', async t => {
  const w = world(t);
  const messages = [1, 2, 3].map(() => marked({ head_commit: undefined }));
  for (const message of messages) await w.deliver(message);
  await w.deliver(messages[2]);

  assert.equal(w.triggers.length, 1);
  assert.equal(w.triggers[0].headCommit, null);
  assert.deepEqual(w.relays.map(relay => relay.sourceMessageId), [messages[1].messageId, messages[2].messageId]);
  assert.deepEqual(w.record(PR), ['reported', messages.map(message => message.messageId)]);
});

test('REQ-07 a new head commit is started again once, however often each head fails', async t => {
  const w = world(t);
  for (const head of [HEAD, HEAD, HEAD, NEW_HEAD, NEW_HEAD, NEW_HEAD, HEAD]) await w.deliver(marked({ head_commit: head }));

  assert.deepEqual(w.triggers.map(trigger => trigger.headCommit), [HEAD, NEW_HEAD]);
  assert.deepEqual(w.relays.map(relay => relay.head_commit), [HEAD, NEW_HEAD]);
});

test("REQ-07 the pull request is one record in Core's normalized form, and another pull request has its own", async t => {
  const w = world(t);
  await w.deliver(marked({ pull_requests: ['https://GitHub.com/Org/Repo/pull/7/'] }));
  await w.deliver(marked());
  await w.deliver(marked({ pull_requests: ['https://github.com/org/repo/pull/8'] }));

  assert.deepEqual(w.triggers.map(trigger => trigger.changeId), ['7', '8']);
  assert.equal(w.relays.length, 1);
});

test('REQ-07 a relay that fails leaves the record, so the redelivery reports the failure', async t => {
  const w = world(t);
  const [first, second] = [marked(), marked()];
  await w.deliver(first);
  w.relayDown = true;
  await assert.rejects(() => w.deliver(second), /Redis went away/);
  assert.deepEqual(w.record(`${PR}@${HEAD}`), ['re-run', [first.messageId]]);

  w.relayDown = false;
  await w.deliver(second);
  assert.equal(w.comments.size, 1);
  assert.equal(w.record(`${PR}@${HEAD}`)[0], 'reported');
});

test('REQ-07 a stop between the report and its record leaves one comment after the redelivery', async t => {
  const w = world(t);
  const second = marked();
  await w.deliver(marked());
  const before = w.redis.get(RECORDS);
  await w.deliver(second);
  w.redis.set(RECORDS, before);
  await w.deliver(second);

  assert.equal(w.relays.length, 2);
  assert.equal(w.comments.size, 1, 'both relays carry the same message id, and Core drops the second');
});

test('REQ-07 a trigger that fails on the last attempt is reported, and a later failure of that head does nothing', async t => {
  const w = world(t);
  const message = marked();
  w.triggerDown = true;
  await w.deliver(message, { lastAttempt: true });

  assert.equal(w.relays.length, 1);
  assert.equal(w.relays[0].sourceMessageId, message.messageId);
  assert.deepEqual(w.record(`${PR}@${HEAD}`), ['reported', [message.messageId]]);

  w.triggerDown = false;
  await w.deliver(marked());
  assert.equal(w.triggers.length, 0);
  assert.equal(w.relays.length, 1);
});

test('REQ-07 a marked message that names no pull request number is reported, not lost', async t => {
  const w = world(t);
  await w.deliver(marked({ pull_requests: ['0123abc'] }));
  await w.deliver(marked({ pull_requests: [] }));

  assert.equal(w.triggers.length, 0);
  assert.equal(w.relays.length, 2);
  assert.deepEqual(w.records(), {});
});

test('REQ-07 the record never expires, and the trigger runs outside the project queue', async t => {
  const w = world(t);
  const options = [];
  t.mock.method(redis, 'getClient', () => ({
    async set(key, value, opts) { options.push(opts); w.redis.set(key, value); return 'OK'; },
    async get(key) { return w.redis.get(key) || null; },
  }));
  let entered = false;
  t.mock.method(jenkins, 'triggerPullRequestRebuild', async () => {
    await admission.inProjectQueue(PROJECT, async () => { entered = true; });
  });
  await w.deliver(marked());
  assert.equal(entered, true, 'another section of the project ran during the trigger');
  assert.deepEqual(options, [undefined]);
});
