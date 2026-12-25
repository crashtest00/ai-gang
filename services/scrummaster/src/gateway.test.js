'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { createClient: createRedisClient } = require('redis');

require('../test/support/agentDocs').useAgentDocs();
process.env.PROJECTS_CONFIG_PATH = path.join(__dirname, '../config/projects.json');
process.env.MEMORY_API_URL = '';

const redis = require('./redis');
const registry = require('./registry');
const streams = require('./streams');
const idempotency = require('./idempotency');
const canonicalWorkItems = require('./canonicalWorkItems');
// Core's A2A archive holds no earlier record for any Task here, so no dispatch
// compares versions (Agent Definitions REQ-07); a test that needs one mocks it.
canonicalWorkItems.getA2ATask = async () => null;
const handlers = require('./handlers');
const jenkins = require('./jenkins');
const taskStore = require('./a2a/taskStore');
const { newMessageId, newArtifactId } = require('./a2a/ids');
const { buildTextPart, buildDataPart, buildMessage, buildTask, buildArtifact } = require('./a2a/parts');
const { buildTaskPrompt } = require('./prompt');
const { buildEnvelope, KIND, fromStreamFields, toStreamFields } = require('./envelope');
const {
  _handleA2ASubmission: handleA2ASubmission,
  _handlePipelineRetry: handlePipelineRetry,
  _handleTaskStatus: handleTaskStatus,
  _dispatchGatewayOperation: dispatchGatewayOperation,
  _gatewayConsumerOptions: gatewayConsumerOptions,
} = require('./gateway');

// The A2A Task id is the work item's canonical id, in every mode (REQ-06).
const WORK_ITEM_ID = 'wi-gateway-42';
const PROJECT_NAME = 'hello-world';

function registerTask(overrides = {}) {
  const contextId = 'ctx-gateway-test';
  const messageId = newMessageId();
  const message = buildMessage({
    messageId, taskId: WORK_ITEM_ID, contextId, role: 'client', parts: [buildTextPart('dispatch prompt')],
  });
  const task = buildTask({
    id: WORK_ITEM_ID,
    contextId,
    status: { state: 'submitted', timestamp: new Date().toISOString(), message },
    metadata: {
      // Display-only residue (RELEASE.md §5). No module resolves anything by it.
      jiraProjectKey: 'GANG',
      projectName: PROJECT_NAME,
      agentId: 'backend-agent',
      ...overrides,
    },
  });
  taskStore.register(task);
  return { contextId, messageId };
}

function envelope({ contextId, referenceMessageId, state, parts, artifacts }) {
  return {
    schemaVersion: '1',
    messageId: newMessageId(),
    kind: 'gateway_operation',
    project: PROJECT_NAME,
    taskId: WORK_ITEM_ID,
    contextId,
    createdAt: new Date().toISOString(),
    payload: {
      state,
      message: buildMessage({
        messageId: newMessageId(),
        taskId: WORK_ITEM_ID,
        contextId,
        role: 'agent',
        parts,
        referenceMessageId,
      }),
      ...(artifacts ? { artifacts } : {}),
    },
  };
}

// The only Redis calls a create_subtask makes itself: it records the
// subtask's id, which a later `completed` report reads.
const SET_ONLY_CLIENT = { async sAdd() { return 1; }, async expire() { return true; }, async get() { return null; } };
// A completed report reads the project's repair marks. No item here has one.
redis.getClient = () => SET_ONLY_CLIENT;

test.beforeEach(() => taskStore._reset());

// From v5.1 every gateway side effect is a canonical command on core's
// Streams command channel — there is no second destination and no mode branch
// (REQ-04, REQ-05), so this one harness serves every test below. It collects
// the commands published and stubs the one HTTP read the gateway still makes
// (a work item's own persisted status, for reporting only).
//
// From v6.0 the gateway also publishes its verdict on each A2A submission as a
// `recordA2AVerdict` command (Durable A2A Message Record REQ-04). Those are
// collected in a list of their own, `calls.verdicts`, so that every assertion
// on `calls` — the projection's commands — reads exactly as it did before.
function mockCanonicalWrites(t) {
  const calls = [];
  const verdicts = [];
  Object.defineProperty(calls, 'verdicts', { value: verdicts, enumerable: false });
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    if (payload.command === 'recordA2AVerdict') verdicts.push({ project, payload });
    else calls.push({ project, payload });
    return { deduped: false };
  });
  t.mock.method(canonicalWorkItems, 'getWorkItem', async (id) => ({ id, status: 'ready' }));
  return calls;
}

test('a working message with no data part is still appended as a plain comment', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  await handleA2ASubmission(
    envelope({ contextId, referenceMessageId: messageId, state: 'working', parts: [buildTextPart('just a note')] }),
    PROJECT_NAME
  );

  const comment = calls.find(c => c.payload.command === 'appendComment');
  assert.ok(comment);
  assert.match(comment.payload.body, /just a note/);
});

test('auth-required is projected distinctly from input-required', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  await handleA2ASubmission(
    envelope({ contextId, referenceMessageId: messageId, state: 'auth-required', parts: [buildTextPart('need prod credentials')] }),
    PROJECT_NAME
  );

  const comment = calls.find(c => c.payload.command === 'appendComment');
  assert.match(comment.payload.body, /AUTHORIZATION REQUIRED/);
});

test('an interrupted task can be resumed and later completed without changing its identity', async (t) => {
  mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  await handleA2ASubmission(
    envelope({ contextId, referenceMessageId: messageId, state: 'input-required', parts: [buildTextPart('need info')] }),
    PROJECT_NAME
  );
  assert.equal(taskStore.getTaskById(WORK_ITEM_ID).state, 'input-required');

  const replyId = taskStore.lastMessage(WORK_ITEM_ID).messageId;
  await handleA2ASubmission(
    envelope({ contextId, referenceMessageId: replyId, state: 'completed', parts: [buildTextPart('done after clarification')] }),
    PROJECT_NAME
  );

  const record = taskStore.getTaskById(WORK_ITEM_ID);
  assert.equal(record.id, WORK_ITEM_ID);
  assert.equal(record.contextId, contextId);
  assert.equal(record.state, 'completed');
});

test('completed with no artifact and a summary appends only the closing comment', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  await handleA2ASubmission(
    envelope({ contextId, referenceMessageId: messageId, state: 'completed', parts: [buildTextPart('Decomposed into 2 subtasks')] }),
    PROJECT_NAME
  );

  assert.deepEqual(calls.map(c => c.payload.command), ['appendComment'],
    'completion appends a comment and moves nothing');
});

// ---------------------------------------------------------------------------
// Subtask Completion REQ-13 — a subtask completed with no pull request
// ---------------------------------------------------------------------------

// Core as the rule reads it. A comment is stored once per sourceMessageId and a
// command once per dedupeKey, as Core and the command stream do. `down` names
// the read that fails: 'item', 'parent' or 'children'.
function subtaskWorld(t, { item = {}, parent = { type: 'story' }, children = [], requested = [], down = null } = {}) {
  const world = { effects: [], down, reads: 0 };
  const sources = new Set();
  const keys = new Map();
  const full = {
    id: WORK_ITEM_ID, type: 'task', status: 'in-progress', baseline: 'in-progress', parent_id: 'story-1',
    assignee_agent_id: 'backend-agent', artifacts: [], ...item,
  };
  t.mock.method(console, 'error', () => {});
  t.mock.method(redis, 'getClient', () => ({
    async get(key) { return keys.has(key) ? keys.get(key) : null; },
    async set(key, value) { keys.set(key, value); return 'OK'; },
    async sMembers() { return requested; },
  }));
  t.mock.method(canonicalWorkItems, 'getWorkItem', async (id, { full: whole } = {}) => {
    if ((id === WORK_ITEM_ID && whole && world.down === 'item') || (id === 'story-1' && world.down === 'parent')) {
      throw new Error('core is unreachable');
    }
    if (id === WORK_ITEM_ID) return { ...full };
    return parent && { id, ...parent };
  });
  t.mock.method(canonicalWorkItems, 'listChildren', async () => {
    if (world.down === 'children') throw new Error('core is unreachable');
    return children;
  });
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload, { dedupeKey } = {}) => {
    if (payload.command === 'recordA2AVerdict') return { deduped: false };
    const source = payload.command === 'appendComment' ? payload.sourceMessageId : dedupeKey;
    if (source && sources.has(source)) return { deduped: true };
    if (source) sources.add(source);
    world.effects.push(payload);
    return { deduped: false };
  });
  // One delivery of the entry, as the gateway's consumer makes it.
  world.deliver = env => idempotency.once(redis.getClient(), 'gateway', env.messageId, () => handleA2ASubmission(env, PROJECT_NAME));
  world.report = () => {
    const { contextId, messageId } = registerTask();
    return envelope({ contextId, referenceMessageId: messageId, state: 'completed', parts: [buildTextPart('Checked, nothing to change')] });
  };
  world.names = () => world.effects.map(e => e.command);
  return world;
}

test('SC REQ-13: a subtask of a story completed with no pull request gets the comment, then one move to done by its agent', async (t) => {
  const world = subtaskWorld(t, { children: [{ id: 'c-1', status: 'done' }] });
  await world.deliver(world.report());
  assert.deepEqual(world.names(), ['appendComment', 'transitionStatus'], 'the comment is first');
  const [comment, move] = world.effects;
  assert.match(comment.body, /Checked, nothing to change/);
  assert.deepEqual(move, { command: 'transitionStatus', actor: comment.actor, workItemId: WORK_ITEM_ID, status: 'done' });
  assert.equal(move.actor, registry.getAgent('backend-agent').displayName);
});

test('SC REQ-13: an item at ready, and one whose custom status stands for in-progress, move too', async (t) => {
  for (const item of [{ status: 'ready', baseline: 'ready' }, { status: 'proving', baseline: 'in-progress' }]) {
    taskStore._reset();
    const world = subtaskWorld(t, { item });
    await world.deliver(world.report());
    assert.deepEqual(world.names(), ['appendComment', 'transitionStatus'], item.status);
    t.mock.restoreAll();
  }
});

test('SC REQ-13: the same report twice gives one comment and one move', async (t) => {
  const world = subtaskWorld(t);
  const report = world.report();
  await world.deliver(report);
  assert.equal((await world.deliver(report)).duplicate, true);
  // A restart that lost the outcome record: the item is still at in-progress in
  // this Core, so only the keys of the two effects stop a second one.
  taskStore._reset();
  coreTask(t, [dispatchRow(report.payload.message.referenceMessageId)]);
  await handleA2ASubmission(report, PROJECT_NAME);
  assert.deepEqual(world.names(), ['appendComment', 'transitionStatus']);
});

test('SC REQ-13, REQ-04: every other item gets the comment and no move', async (t) => {
  const cases = {
    'a recorded pull request': { item: { artifacts: [{ artifact_type: 'pull_request', reference: 'https://github.com/o/r/pull/1' }] } },
    'no parent': { item: { parent_id: null } },
    'a parent that is not a story': { parent: { type: 'epic' } },
    'needs-clarification': { item: { status: 'needs-clarification', baseline: 'needs-clarification' } },
    'already done': { item: { status: 'done', baseline: 'done' } },
    'a custom status that stands for in-review': { item: { status: 'proving', baseline: 'in-review' } },
    'an open child': { children: [{ id: 'c-1', status: 'done' }, { id: 'c-2', status: 'in-progress' }] },
    'an open child, and a requested one Core has not created yet': { children: [{ id: 'c-2', status: 'in-progress' }], requested: ['c-9'] },
    'a story under a story (REQ-04)': { item: { type: 'story' } },
  };
  for (const [name, options] of Object.entries(cases)) {
    taskStore._reset();
    const world = subtaskWorld(t, options);
    await world.deliver(world.report());
    assert.deepEqual(world.names(), ['appendComment'], name);
    t.mock.restoreAll();
  }
});

test('SC REQ-13: a report waits for a requested subtask Core has not created, without using an attempt, and closes the item when the id expires', async (t) => {
  const requested = ['c-9'];
  const world = subtaskWorld(t, { requested });
  const report = world.report();
  for (let delivery = 1; delivery <= 4; delivery++) {
    await assert.rejects(world.deliver(report), { retryWithoutAttempt: true });
    assert.deepEqual(world.names(), ['appendComment'], `delivery ${delivery}`);
  }
  assert.equal(taskStore.hasSettled(WORK_ITEM_ID, report.payload.message.messageId), true, 'a message that refers to it does not wait');
  assert.deepEqual(taskStore.failedMessageIds(WORK_ITEM_ID), []);
  requested.length = 0;
  await world.deliver(report);
  assert.deepEqual(world.names(), ['appendComment', 'transitionStatus']);
  assert.equal((await world.deliver(report)).duplicate, true);
});

test('SC REQ-13: a report that waits for a requested subtask ends its wait when Core has the subtask', async (t) => {
  const children = [];
  const world = subtaskWorld(t, { children, requested: ['c-9'] });
  const report = world.report();
  await assert.rejects(world.deliver(report), { retryWithoutAttempt: true });
  children.push({ id: 'c-9', status: 'in-progress' });
  await world.deliver(report);
  assert.deepEqual(world.names(), ['appendComment'], 'the open child keeps the item open, and its end closes it');
});

test('SC REQ-13: a report that waited does not close an item dispatched again since, nor end its Task', async (t) => {
  const requested = ['c-9'];
  const world = subtaskWorld(t, { requested });
  const report = world.report();
  await assert.rejects(world.deliver(report), { retryWithoutAttempt: true });
  const { contextId } = taskStore.getTaskById(WORK_ITEM_ID);
  taskStore.applyTransition(WORK_ITEM_ID, {
    state: 'working', reopen: true,
    message: buildMessage({ messageId: newMessageId(), taskId: WORK_ITEM_ID, contextId, role: 'client', parts: [buildTextPart('rework')] }),
  });
  requested.length = 0;
  await world.deliver(report);
  assert.deepEqual(world.names(), ['appendComment']);
  assert.equal(taskStore.getTaskById(WORK_ITEM_ID).state, 'working');
});

test('SC REQ-13: a failed read of the item, its parent or its children moves nothing, and the redelivered report finishes', async (t) => {
  for (const down of ['item', 'parent', 'children']) {
    taskStore._reset();
    const world = subtaskWorld(t, { down });
    const report = world.report();
    await assert.rejects(world.deliver(report), /core is unreachable/, `${down}: raising keeps the entry pending`);
    assert.deepEqual(world.names(), ['appendComment'], down);
    world.down = null;
    await world.deliver(report);
    assert.deepEqual(world.names(), ['appendComment', 'transitionStatus'], `${down}: no second comment, and the move`);
    t.mock.restoreAll();
  }
});

test('reassign with no agentFieldValue reports the rejection on the work item instead of dropping silently', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  const outcome = await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [buildTextPart('handing off'), buildDataPart({ operation: 'reassign' })],
    }),
    PROJECT_NAME
  );

  assert.equal(outcome, null);
  assert.equal(calls.some(c => c.payload.command === 'assign'), false);
  const transition = calls.find(c => c.payload.command === 'transitionStatus');
  assert.equal(transition.payload.status, 'needs-clarification',
    'a dropped request must not leave the work item reading as ready to work on');
  const comments = calls.filter(c => c.payload.command === 'appendComment');
  assert.equal(comments.length, 1, 'the work item must carry a visible record of the rejection');
  assert.equal(comments[0].payload.workItemId, WORK_ITEM_ID);
  assert.match(comments[0].payload.body, /agentFieldValue/);
  assert.match(comments[0].payload.body, /backend-agent/, 'the permitted agent ids are named for recovery');
  assert.equal(taskStore.failedMessageIds(WORK_ITEM_ID).length, 1, 'the Task must carry the failure so it cannot log completed');
});

test('a pending create_subtask side effect blocks dependent completion until its successful retry', async (t) => {
  mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });
  let releaseCreate;
  const createReleased = new Promise(resolve => { releaseCreate = resolve; });
  let startedCreate;
  const createStarted = new Promise(resolve => { startedCreate = resolve; });

  t.mock.method(redis, 'getClient', () => SET_ONLY_CLIENT);
  t.mock.method(streams, 'publish', async () => ({ deduped: false, entryId: '0-1' }));
  t.mock.method(idempotency, 'getOutcome', async () => {
    startedCreate();
    await createReleased;
    return undefined;
  });
  t.mock.method(idempotency, 'recordOutcome', async () => {});

  const create = envelope({
    contextId, referenceMessageId: messageId, state: 'working',
    parts: [
      buildTextPart('Creating subtask'),
      buildDataPart({ operation: 'create_subtask', summary: 'Backend: implement endpoint', description: 'full desc', agentFieldValue: 'backend-agent' }),
    ],
  });
  const creating = handleA2ASubmission(create, PROJECT_NAME);
  await createStarted;

  const completion = envelope({
    contextId, referenceMessageId: create.payload.message.messageId, state: 'completed',
    parts: [buildTextPart('Subtask creation complete')],
  });
  await assert.rejects(
    handleA2ASubmission(completion, PROJECT_NAME),
    taskStore.A2ACausalDependencyPendingError
  );
  assert.equal(taskStore.getTaskById(WORK_ITEM_ID).state, 'working');

  releaseCreate();
  await creating;
  await handleA2ASubmission(completion, PROJECT_NAME);

  const record = taskStore.getTaskById(WORK_ITEM_ID);
  assert.equal(record.state, 'completed');
  assert.deepEqual(record.messages.map(message => message.messageId), [
    messageId,
    create.payload.message.messageId,
    completion.payload.message.messageId,
  ]);
});

test('a completed message retries its pending side effect without a terminal guard or duplicate history', async (t) => {
  const { contextId, messageId } = registerTask();
  t.mock.method(canonicalWorkItems, 'getWorkItem', async (id) => ({ id, status: 'ready' }));
  let postAttempts = 0;
  // Fails the first projection publish and counts the projection's alone; a
  // `recordA2AVerdict` (REQ-04) is not part of the projection.
  t.mock.method(canonicalWorkItems, 'publishCommand', async (_project, payload) => {
    if (payload.command === 'recordA2AVerdict') return { deduped: false };
    postAttempts += 1;
    if (postAttempts === 1) throw new Error('temporary core outage');
    return { deduped: false };
  });

  const completion = envelope({
    contextId, referenceMessageId: messageId, state: 'completed',
    parts: [buildTextPart('Finished')],
  });
  await assert.rejects(handleA2ASubmission(completion, PROJECT_NAME), /temporary core outage/);
  assert.equal(taskStore.getTaskById(WORK_ITEM_ID).state, 'completed');

  await handleA2ASubmission(completion, PROJECT_NAME);

  const record = taskStore.getTaskById(WORK_ITEM_ID);
  assert.equal(postAttempts, 2);
  assert.equal(record.state, 'completed');
  assert.equal(
    record.messages.filter(message => message.messageId === completion.payload.message.messageId).length,
    1,
    'the retry reuses the pending message rather than appending it again'
  );
});

test('a stream predecessor for a different task remains an invalid reference', async (t) => {
  const { contextId } = registerTask();
  const foreignPredecessor = envelope({
    contextId: 'ctx-other-task', referenceMessageId: null, state: 'working',
    parts: [buildTextPart('Other task progress')],
  });
  foreignPredecessor.taskId = 'GANG-99';
  foreignPredecessor.payload.message.taskId = 'GANG-99';
  t.mock.method(redis, 'getClient', () => ({
    xRange: async () => [{ message: { data: JSON.stringify(foreignPredecessor) } }],
  }));

  const dependent = envelope({
    contextId,
    referenceMessageId: foreignPredecessor.payload.message.messageId,
    state: 'working',
    parts: [buildTextPart('Must not accept a foreign predecessor')],
  });
  await assert.rejects(
    handleA2ASubmission(dependent, PROJECT_NAME),
    taskStore.A2AReferenceError
  );
  assert.equal(taskStore.getTaskById(WORK_ITEM_ID).messages.length, 1);
});

// Derivation is a recovery, not a router: it may only recover an id the
// request itself already implies. Two agents in the same project answering
// to the same role prefix mean the request implies neither of them, and the
// requesting agent is never a candidate for its own request.

// What an agent is taught about naming a subtask's owner, end to end.
//
// Before V5.0 the dispatch prompt was where an agent learned what to call
// that field, and this test took the name out of the rendered prompt. The
// prompt no longer names any submission field: the a2a-submit skill is the
// one agent-facing description of submitting, and the constructor is what
// turns the argument it teaches into the field the gateway reads
// (deterministic-gateway-message-tooling.md REQ-04). The property is
// unchanged — the name an agent is taught must be the name the gateway reads
// (gateway.js's `agentFieldValue` at :896 and :920) — so the chain under test
// is the whole one: the skill's own text supplies the argument, the real
// constructor runs as a child process and publishes to the real test Redis,
// and the entry that lands on the gateway stream is what this file's own
// gateway entry point then consumes. Nothing is retyped in between, which is
// what makes a rename anywhere in that chain fail here.

const SKILL_PATH = path.join(__dirname, '../../../setup/commons/skills/a2a-submit/SKILL.md');
const CONSTRUCTOR_PATH = path.join(__dirname, '../../../setup/commons/tools/a2a-submit.js');
const TEST_REDIS = {
  host: process.env.REDIS_TEST_HOST || 'localhost',
  port: process.env.REDIS_TEST_PORT || '16399',
};

// The skill's create-subtask arguments, read out of the skill rather than
// restated here: one list entry per argument, each marked required or
// optional and saying what it sets.
function skillCreateSubtaskArguments() {
  const skill = fs.readFileSync(SKILL_PATH, 'utf8');
  const heading = skill.indexOf('## create-subtask');
  assert.ok(heading !== -1, 'the skill must document the create-subtask operation');
  const next = skill.indexOf('\n## ', heading + 1);
  const section = skill.slice(heading, next === -1 ? undefined : next);

  // One entry per list item, continuation lines folded in, so the skill stays
  // free to wrap its prose wherever it reads best.
  const entries = [];
  for (const line of section.split('\n')) {
    const match = line.match(/^- `(--[a-z-]+)`(.*)$/);
    if (match) entries.push({ flag: match[1], text: match[2] });
    else if (entries.length && /^\s+\S/.test(line)) entries[entries.length - 1].text += ` ${line.trim()}`;
  }
  assert.ok(entries.length > 0, 'the skill must list create-subtask\'s arguments');
  return entries;
}

function requiredFlags(entries) {
  return entries.filter(e => e.text.includes('(required)')).map(e => e.flag);
}

// The one optional argument the skill says sets a given field of the subtask.
function optionalFlagsFor(entries, field) {
  const entry = entries.find(e => e.text.includes('(optional') && e.text.includes(field));
  assert.ok(entry, `the skill must document an optional argument that sets ${field}`);
  const flags = [entry.flag, ...[...entry.text.matchAll(/`(--[a-z-]+)`/g)].map(m => m[1])];
  return [...new Set(flags)];
}

// One dispatch's worth of session state: the constructor reads its context
// from the environment the subscriber exports and keeps its chain in a
// `state/` directory beside the commons snapshot.
function dispatchEnv({ contextId, messageId }) {
  const dispatchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-skill-chain-'));
  fs.mkdirSync(path.join(dispatchDir, 'state'));
  return {
    dispatchDir,
    env: {
      ...process.env,
      PROJECT_NAME: PROJECT_NAME,
      REDIS_HOST: TEST_REDIS.host,
      REDIS_PORT: TEST_REDIS.port,
      A2A_TASK_ID: WORK_ITEM_ID,
      A2A_CONTEXT_ID: contextId,
      A2A_LAST_MESSAGE_ID: messageId,
      VERTAIR_COMMONS_DIR: path.join(dispatchDir, 'commons'),
      // The harness session id the constructor writes into every message
      // (Durable A2A Message Record REQ-12), set explicitly: the runner's own
      // environment may not export one.
      CLAUDE_CODE_SESSION_ID: 'gateway-test-session',
      // The constructor is mounted read-only beside `services/`, outside this
      // package, so its own `redis` comes from here.
      NODE_PATH: path.join(__dirname, '../node_modules'),
    },
  };
}

// Runs the real constructor and returns the envelope it published, read back
// off the gateway stream exactly as ScrumMaster's own consumer reads it.
async function submitThroughConstructor(args, { contextId, messageId }) {
  const stream = `vertair:gateway:${PROJECT_NAME}`;
  const { dispatchDir, env } = dispatchEnv({ contextId, messageId });
  const client = createRedisClient({ url: `redis://${TEST_REDIS.host}:${TEST_REDIS.port}` });
  await client.connect();
  try {
    await client.del(stream);
    const run = await new Promise(resolve => {
      execFile(process.execPath, [CONSTRUCTOR_PATH, ...args], { env }, (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stdout, stderr }));
    });
    assert.equal(run.code, 0, `the constructor must publish: ${run.stderr}`);
    const entries = await client.xRange(stream, '-', '+');
    assert.equal(entries.length, 1, 'exactly one message must reach the gateway stream');
    await client.del(stream);
    return fromStreamFields(entries[0].message);
  } finally {
    await client.quit().catch(() => {});
    fs.rmSync(dispatchDir, { recursive: true, force: true });
  }
}

test('the argument the skill teaches for a subtask\'s owner is the field the gateway reads', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  const entries = skillCreateSubtaskArguments();
  const required = requiredFlags(entries);
  assert.deepEqual([...required].sort(), ['--agent', '--description', '--summary'],
    'the skill must document exactly three required arguments for a subtask request');
  // Derived, not named: the required argument that is neither the summary nor
  // the description is the one that carries the owner.
  const ownerFlag = required.find(flag => flag !== '--summary' && flag !== '--description');

  // The prompt must not teach a second name for it. The allowed-agent list is
  // the only place a prompt still speaks about choosing an agent, and after
  // REQ-04 it names ids, never a field of a submission.
  const prompt = buildTaskPrompt(
    { key: WORK_ITEM_ID, summary: 'Parent story', projectName: PROJECT_NAME, parent: null, comments: [] },
    registry.getAgent('refinement-agent'),
    { allowedAgents: registry.getEffectiveAgents(PROJECT_NAME), task: { id: WORK_ITEM_ID, contextId }, message: { messageId } }
  );
  const allowedSection = prompt.slice(prompt.indexOf('## ALLOWED AGENTS'), prompt.indexOf('## WORK ITEM REFERENCES'));
  assert.match(allowedSection, /backend-agent/, 'the allowed-agent list must name the project\'s agent ids');
  assert.doesNotMatch(allowedSection, /agentFieldValue/,
    'the prompt must not name a submission field an agent never writes');

  const envelope = await submitThroughConstructor([
    'create-subtask',
    ownerFlag, 'backend-agent',
    '--summary', 'Backend: implement endpoint',
    '--description', 'full desc',
  ], { contextId, messageId });

  t.mock.method(redis, 'getClient', () => SET_ONLY_CLIENT);
  t.mock.method(idempotency, 'getOutcome', async () => undefined);
  t.mock.method(idempotency, 'recordOutcome', async () => {});

  await handleA2ASubmission(envelope, PROJECT_NAME);

  const materialize = calls.find(c => c.payload.command === 'materializeDecomposition');
  assert.ok(materialize, 'a request built by the constructor must not be refused');
  assert.equal(materialize.payload.message.subtasks[0].agent, 'backend-agent',
    `the gateway must read the agent id the skill's ${ownerFlag} carried`);
  assert.equal(materialize.payload.message.parentWorkItemId, WORK_ITEM_ID);
});

// v4.1 agent-artifact-automation.md REQ-01, a Locked contract: the
// create_subtask request shape an agent is shown documents specificationLink
// and artifactLinks as optional beside the three required fields. That shape
// used to be an operations table in the dispatch prompt
// (prompt.test.js asserted it there); it is the skill's now, so the clause is
// asserted against the skill — and against the canonical command the gateway
// forwards, so "documented as optional" means the two really do travel and
// really are optional, rather than merely being written down.

test('the skill documents a subtask\'s two references as optional, and they travel onto the subtask', async (t) => {
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  const entries = skillCreateSubtaskArguments();
  const specificationFlags = optionalFlagsFor(entries, 'specificationLink');
  const artifactFlags = optionalFlagsFor(entries, 'artifactLinks');
  assert.equal(specificationFlags.length, 2,
    'a specification reference is two arguments, an artifact id and a requirement id');
  assert.equal(artifactFlags.length, 1);

  const envelope = await submitThroughConstructor([
    'create-subtask',
    '--summary', 'Backend: implement endpoint',
    '--description', 'full desc',
    '--agent', 'backend-agent',
    specificationFlags[0], 'art-spec-1',
    specificationFlags[1], 'REQ-7',
    artifactFlags[0], 'art-1',
    artifactFlags[0], 'art-2',
  ], { contextId, messageId });

  let command = null;
  // Keeps the last projection command, not a `recordA2AVerdict` (REQ-04).
  t.mock.method(canonicalWorkItems, 'publishCommand', async (_project, c) => {
    if (c.command !== 'recordA2AVerdict') command = c;
  });
  t.mock.method(redis, 'getClient', () => SET_ONLY_CLIENT);
  t.mock.method(idempotency, 'getOutcome', async () => undefined);
  t.mock.method(idempotency, 'recordOutcome', async () => {});

  await handleA2ASubmission(envelope, PROJECT_NAME);

  const subtask = command.message.subtasks[0];
  assert.deepEqual(subtask.specificationLink, { artifactId: 'art-spec-1', requirementId: 'REQ-7' });
  assert.deepEqual(subtask.artifactLinks, ['art-1', 'art-2']);
  assert.equal(subtask.agent, 'backend-agent');
});

test('a subtask request that leaves both references out is created all the same — they are optional', async (t) => {
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  const envelope = await submitThroughConstructor([
    'create-subtask',
    '--summary', 'Backend: implement endpoint',
    '--description', 'full desc',
    '--agent', 'backend-agent',
  ], { contextId, messageId });

  let command = null;
  // Keeps the last projection command, not a `recordA2AVerdict` (REQ-04).
  t.mock.method(canonicalWorkItems, 'publishCommand', async (_project, c) => {
    if (c.command !== 'recordA2AVerdict') command = c;
  });
  t.mock.method(redis, 'getClient', () => SET_ONLY_CLIENT);
  t.mock.method(idempotency, 'getOutcome', async () => undefined);
  t.mock.method(idempotency, 'recordOutcome', async () => {});

  await handleA2ASubmission(envelope, PROJECT_NAME);

  const subtask = command.message.subtasks[0];
  assert.equal(subtask.specificationLink, undefined);
  assert.equal(subtask.artifactLinks, undefined);
  assert.equal(subtask.displayName, 'Backend: implement endpoint');
});

// Refinement Blockers and Write Sets REQ-01 and REQ-05: the id the tool minted
// is the subtask's id, and the three declarations reach Core's command unchanged.

const MINTED_ID = '5f0c1c0e-6a39-4d0e-9c52-3a1d2b7e8f10';
const BLOCKER_ID = '0b9d6a52-1f3c-4c0e-8f1a-2d5e6a7b8c9d';

async function submitSubtask(t, calls, data) {
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });
  const outcomes = new Map();
  t.mock.method(redis, 'getClient', () => SET_ONLY_CLIENT);
  t.mock.method(idempotency, 'getOutcome', async (_client, kind, id) => outcomes.get(`${kind}:${id}`));
  t.mock.method(idempotency, 'recordOutcome', async (_client, kind, id, value) => { outcomes.set(`${kind}:${id}`, value); });
  const submission = envelope({
    contextId, referenceMessageId: messageId, state: 'working',
    parts: [
      buildTextPart('Creating subtask'),
      buildDataPart({ operation: 'create_subtask', summary: 'Backend: implement endpoint', description: 'full desc', agentFieldValue: 'backend-agent', ...data }),
    ],
  });
  const outcome = await handleA2ASubmission(submission, PROJECT_NAME);
  return { outcome, submission, materializations: () => calls.filter(c => c.payload.command === 'materializeDecomposition') };
}

test('RB REQ-01: the subtask is created with the id the message carries, also when the gateway handles the message twice', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { submission, materializations } = await submitSubtask(t, calls, { subtaskId: MINTED_ID });
  assert.equal(materializations().length, 1);
  assert.equal(materializations()[0].payload.message.subtasks[0].id, MINTED_ID);

  await handleA2ASubmission(submission, PROJECT_NAME);
  assert.equal(materializations().length, 1, 'the repeated message creates nothing more');
});

test('RB REQ-01: a message without subtaskId still creates a subtask, under an id the gateway mints', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { materializations } = await submitSubtask(t, calls, {});
  assert.match(materializations()[0].payload.message.subtasks[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test('RB REQ-01: a subtaskId that is not a UUID creates nothing and leaves the parent\'s rejection comment', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { outcome, materializations } = await submitSubtask(t, calls, { subtaskId: 'backend' });
  assert.equal(outcome, null);
  assert.equal(materializations().length, 0);
  const comments = calls.filter(c => c.payload.command === 'appendComment');
  assert.equal(comments.length, 1);
  assert.match(comments[0].payload.body, /subtaskId/);
});

test('RB REQ-05: blockedBy, writesFiles and writesServices are in the command unchanged, blockedBy under the key the materializer reads', async (t) => {
  const calls = mockCanonicalWrites(t);
  const declared = { blockedBy: [BLOCKER_ID], writesFiles: ['src/api/', 'CLAUDE.md', 'src/app/[id]/page.tsx'], writesServices: ['database'] };
  const { materializations } = await submitSubtask(t, calls, { subtaskId: MINTED_ID, ...declared });
  const entry = materializations()[0].payload.message.subtasks[0];
  assert.deepEqual(entry['Blocked By'], declared.blockedBy);
  assert.deepEqual(entry.writesFiles, declared.writesFiles);
  assert.deepEqual(entry.writesServices, declared.writesServices);
  assert.equal('blockedBy' in entry, false, 'one key, the materializer\'s own');
});

test('RB REQ-05: a message with none of the three produces the command it did before, apart from the id', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { materializations } = await submitSubtask(t, calls, { subtaskId: MINTED_ID });
  assert.deepEqual(materializations()[0].payload.message.subtasks[0], {
    id: MINTED_ID, displayName: 'Backend: implement endpoint', description: 'full desc', agent: 'backend-agent',
  });
});

for (const bad of [{ blockedBy: 'x' }, { blockedBy: [] }, { writesFiles: [] }, { writesFiles: ['a', ''] }, { writesServices: [3] }]) {
  test(`RB REQ-05: a malformed declaration ${JSON.stringify(bad)} is reported on the parent and creates nothing`, async (t) => {
    const calls = mockCanonicalWrites(t);
    const { outcome, materializations } = await submitSubtask(t, calls, bad);
    assert.equal(outcome, null);
    assert.equal(materializations().length, 0);
    const comments = calls.filter(c => c.payload.command === 'appendComment');
    assert.equal(comments.length, 1);
    assert.match(comments[0].payload.body, new RegExp(Object.keys(bad)[0]));
  });
}

test('RB REQ-03/REQ-05: the write set the constructor publishes arrives in the command unchanged', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });
  const submission = await submitThroughConstructor([
    'create-subtask', '--summary', 'Backend: implement endpoint', '--description', 'full desc', '--agent', 'backend-agent',
    '--writes-file', 'src/api/', '--writes-file', 'db/schema.sql', '--writes-service', 'database',
  ], { contextId, messageId });
  const minted = submission.payload.message.parts.find(p => p.kind === 'data').data.subtaskId;

  t.mock.method(redis, 'getClient', () => SET_ONLY_CLIENT);
  t.mock.method(idempotency, 'getOutcome', async () => undefined);
  t.mock.method(idempotency, 'recordOutcome', async () => {});
  await handleA2ASubmission(submission, PROJECT_NAME);

  const entry = calls.find(c => c.payload.command === 'materializeDecomposition').payload.message.subtasks[0];
  assert.equal(entry.id, minted);
  assert.deepEqual(entry.writesFiles, ['src/api/', 'db/schema.sql']);
  assert.deepEqual(entry.writesServices, ['database']);
});

test('create_subtask does not derive an agent when two of the project\'s agents answer to the same role prefix', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  const backend = registry.getAgent('backend-agent');
  const twin = {
    ...backend,
    id: 'backend-platform-agent',
    displayName: 'Backend Agent',
    routing: { channelSuffix: 'backend-platform' },
  };
  t.mock.method(registry, 'getEffectiveAgents', () => [backend, twin]);

  const outcome = await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [
        buildTextPart('Creating subtask'),
        buildDataPart({ operation: 'create_subtask', summary: 'Backend: implement endpoint', description: 'full desc' }),
      ],
    }),
    PROJECT_NAME
  );

  assert.equal(outcome, null, 'an ambiguous prefix must not be resolved by picking one');
  assert.equal(calls.some(c => c.payload.command === 'materializeDecomposition'), false);
  const comments = calls.filter(c => c.payload.command === 'appendComment');
  assert.equal(comments.length, 1);
  assert.match(comments[0].payload.body, /agentFieldValue/);
  assert.match(comments[0].payload.body, /no single one of them/);
});

test('create_subtask does not derive the requesting agent back onto its own subtask', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  const outcome = await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [
        buildTextPart('Creating subtask'),
        buildDataPart({ operation: 'create_subtask', summary: 'Refinement: break this down further', description: 'full desc' }),
      ],
    }),
    PROJECT_NAME
  );

  assert.equal(outcome, null, 'the requester is not a derivation candidate for its own request');
  assert.equal(calls.some(c => c.payload.command === 'materializeDecomposition'), false);
  const comments = calls.filter(c => c.payload.command === 'appendComment');
  assert.equal(comments.length, 1, 'the parent work item must carry a visible record of the rejection');
  assert.match(comments[0].payload.body, /agentFieldValue/);
});

test('create_subtask with no derivable agent appends the rejection comment and materializes nothing', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [
        buildTextPart('Creating subtask'),
        buildDataPart({ operation: 'create_subtask', summary: 'Add a /health endpoint', description: 'full desc' }),
      ],
    }),
    PROJECT_NAME
  );

  assert.ok(!calls.some(c => c.payload.command === 'materializeDecomposition'));
  const comment = calls.find(c => c.payload.command === 'appendComment');
  assert.ok(comment, 'the parent work item must carry a visible record of the rejection');
  assert.match(comment.payload.body, /agentFieldValue/);
  assert.match(comment.payload.body, /Add a \/health endpoint/);
  const transition = calls.find(c => c.payload.command === 'transitionStatus');
  assert.ok(transition, 'a dropped subtask chain must move the parent, not only comment on it');
  assert.equal(transition.payload.status, 'needs-clarification',
    'the same state the sibling assignment-failure path leaves it in');
});

test('a task whose submission was rejected is reported failed, not completed', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [
        buildTextPart('Creating subtask'),
        buildDataPart({ operation: 'create_subtask', summary: 'Add a /health endpoint', description: 'full desc' }),
      ],
    }),
    PROJECT_NAME
  );

  const logs = [];
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));

  // The agent's own container exits cleanly and reports success — it cannot
  // see that the gateway rejected what it sent.
  const result = await handleTaskStatus({
    kind: 'task_status',
    messageId: newMessageId(),
    taskId: WORK_ITEM_ID,
    contextId,
    payload: { status: 'completed', ticket_key: WORK_ITEM_ID, agent_name: 'refinement-agent' },
  }, PROJECT_NAME);

  assert.equal(result.status, 'failed');
  assert.equal(taskStore.getTaskById(WORK_ITEM_ID).state, 'failed');
  assert.ok(!logs.some(line => /completed/.test(line)), 'the task must never be logged as completed');
});

test('a task whose chain permanently failed is reported failed, not completed', async (t) => {
  mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  // The rejected create_subtask poisons the rest of the chain: the agent's
  // own completion message references it and is permanently failed.
  const rejected = envelope({
    contextId, referenceMessageId: messageId, state: 'working',
    parts: [
      buildTextPart('Creating subtask'),
      buildDataPart({ operation: 'create_subtask', summary: 'Add a /health endpoint', description: 'full desc' }),
    ],
  });
  await handleA2ASubmission(rejected, PROJECT_NAME);

  await assert.rejects(
    handleA2ASubmission(
      envelope({
        contextId, referenceMessageId: rejected.payload.message.messageId, state: 'completed',
        parts: [buildTextPart('Decomposed into 1 subtask')],
      }),
      PROJECT_NAME
    ),
    taskStore.A2ACausalDependencyFailedError
  );

  const result = await handleTaskStatus({
    kind: 'task_status',
    messageId: newMessageId(),
    taskId: WORK_ITEM_ID,
    contextId,
    payload: { status: 'completed', ticket_key: WORK_ITEM_ID, agent_name: 'refinement-agent' },
  }, PROJECT_NAME);

  assert.equal(result.status, 'failed');
  assert.deepEqual(result.failedMessageIds, [rejected.payload.message.messageId]);
});

test('a task with no failed submission is still reported completed', async (t) => {
  mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  await handleA2ASubmission(
    envelope({ contextId, referenceMessageId: messageId, state: 'working', parts: [buildTextPart('progress note'), buildDataPart({ operation: 'comment' })] }),
    PROJECT_NAME
  );

  const result = await handleTaskStatus({
    kind: 'task_status',
    messageId: newMessageId(),
    taskId: WORK_ITEM_ID,
    contextId,
    payload: { status: 'completed', ticket_key: WORK_ITEM_ID, agent_name: 'backend-agent' },
  }, PROJECT_NAME);

  assert.deepEqual(result, { taskId: WORK_ITEM_ID, status: 'completed' });
  assert.equal(taskStore.getTaskById(WORK_ITEM_ID).state, 'completed');
});

// A rejection the requesting agent cannot see or usefully resend leaves the
// ticket recoverable only through a fresh dispatch (handlers.dispatchTask's
// controlled-reopen path) — that redispatch must supersede the stale
// failure, not leave the Task reading failed forever once it genuinely
// succeeds.
test('a redispatch supersedes an earlier rejection so the task can complete cleanly afterward', async (t) => {
  mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });
  t.mock.method(redis, 'getClient', () => SET_ONLY_CLIENT);
  t.mock.method(streams, 'publish', async () => ({ deduped: false, entryId: '0-1' }));

  const rejected = envelope({
    contextId, referenceMessageId: messageId, state: 'working',
    parts: [
      buildTextPart('Creating subtask'),
      buildDataPart({ operation: 'create_subtask', summary: 'Add a /health endpoint', description: 'full desc' }),
    ],
  });
  await handleA2ASubmission(rejected, PROJECT_NAME);
  assert.deepEqual(taskStore.failedMessageIds(WORK_ITEM_ID), [rejected.payload.message.messageId]);

  // The same reopen mechanism a pipeline-retry/rework/unblock redispatch
  // uses (handlers.dispatchTask), driven through its real entry point.
  await handlers.dispatchTask(
    { key: WORK_ITEM_ID, jiraProjectKey: 'GANG', projectName: PROJECT_NAME },
    { id: 'refinement-agent', routing: { channelSuffix: 'refinement' } },
    { dispatchId: 'retry-1', promptFactory: () => 'retry prompt' }
  );
  assert.deepEqual(taskStore.failedMessageIds(WORK_ITEM_ID), [], 'the redispatch must supersede the earlier rejection');

  const newSeed = taskStore.lastMessage(WORK_ITEM_ID).messageId;
  const completion = envelope({
    contextId, referenceMessageId: newSeed, state: 'completed',
    parts: [buildTextPart('Created the subtask this time')],
  });
  await handleA2ASubmission(completion, PROJECT_NAME);

  const result = await handleTaskStatus({
    kind: 'task_status',
    messageId: newMessageId(),
    taskId: WORK_ITEM_ID,
    contextId,
    payload: { status: 'completed', ticket_key: WORK_ITEM_ID, agent_name: 'refinement-agent' },
  }, PROJECT_NAME);

  assert.deepEqual(result, { taskId: WORK_ITEM_ID, status: 'completed' }, 'a superseding success must not still read failed');
});

test('create_subtask rejection names every missing required field and blocks causal completion', async (t) => {
  mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));

  const rejected = envelope({
    contextId,
    referenceMessageId: messageId,
    state: 'working',
    parts: [
      buildTextPart('Creating incomplete subtask'),
      buildDataPart({ operation: 'create_subtask' }),
    ],
  });
  const outcome = await handleA2ASubmission(rejected, PROJECT_NAME);

  assert.equal(outcome, null);
  assert.match(warnings.join('\n'), /summary/);
  assert.match(warnings.join('\n'), /agentFieldValue/);

  const completion = envelope({
    contextId,
    referenceMessageId: rejected.payload.message.messageId,
    state: 'completed',
    parts: [buildTextPart('done despite missing subtask')],
  });
  await assert.rejects(
    handleA2ASubmission(completion, PROJECT_NAME),
    taskStore.A2ACausalDependencyFailedError
  );
  assert.equal(taskStore.getTaskById(WORK_ITEM_ID).state, 'working');
});

// The gateway direction must not accept a reversed (client) role

test('a message with role "client" on the gateway channel is dropped', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  const env = envelope({ contextId, referenceMessageId: messageId, state: 'working', parts: [buildTextPart('spoofed')] });
  env.payload.message.role = 'client';

  await handleA2ASubmission(env, PROJECT_NAME);
  assert.deepEqual(calls, []);
});

// REQ-06 — the cross-check against the Task's own recorded project reads
// `metadata.projectName`, renamed from a tracker-shaped name. It must still
// drop a submission whose Task belongs to another project.
test('a submission whose Task metadata names another project is dropped', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask({ projectName: 'hello-desktop' });

  const outcome = await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [buildTextPart('note'), buildDataPart({ operation: 'comment' })],
    }),
    PROJECT_NAME
  );

  assert.equal(outcome, null);
  assert.deepEqual(calls, [], 'nothing may be written for a Task belonging to another project');
});

// Routing: project identity comes from the channel, never from content

test('an envelope for a different project than the channel is dropped', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  await handleA2ASubmission(
    envelope({ contextId, referenceMessageId: messageId, state: 'working', parts: [buildTextPart('note'), buildDataPart({ operation: 'comment' })] }),
    'some-other-project'
  );

  assert.deepEqual(calls, []);
});

test('an envelope for an unknown task is dropped', async (t) => {
  const calls = mockCanonicalWrites(t);

  const env = envelope({ contextId: 'ctx-x', referenceMessageId: null, state: 'working', parts: [buildTextPart('note'), buildDataPart({ operation: 'comment' })] });
  env.taskId = 'wi-does-not-exist';
  env.payload.message.taskId = 'wi-does-not-exist';

  await handleA2ASubmission(env, PROJECT_NAME);
  assert.deepEqual(calls, []);
});

test('an invalid submission (bad state) is dropped without writing anything', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  const env = envelope({ contextId, referenceMessageId: messageId, state: 'in-progress', parts: [buildTextPart('note')] });
  await handleA2ASubmission(env, PROJECT_NAME);
  assert.deepEqual(calls, []);
});

// handlePipelineRetry — two messages share this type and this stream from
// v5.2 (Canonical Delivery State REQ-01): Jenkins', which carries the
// promoted pull requests and no canonical id and is RELAYED to core, and
// core's, which carries the canonical workItemId it resolved and is the one
// this service acts on. Nothing here derives a Redis key, or anything else,
// from a tracker key — the duplicate check's key is built from the canonical id.

function retryEnvelope(payload) {
  return {
    schemaVersion: '1', messageId: newMessageId(), kind: 'gateway_operation',
    project: PROJECT_NAME, createdAt: new Date().toISOString(), payload,
  };
}

test("Jenkins' pipeline_retry carries pull requests, dispatches nobody here, and is relayed to core", async (t) => {
  const calls = [];
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    calls.push({ project, payload });
    return { deduped: false };
  });
  let dispatched = false;
  t.mock.method(streams, 'publish', async () => { dispatched = true; });

  const env = retryEnvelope({
    type: 'pipeline_retry',
    pull_requests: ['https://github.com/org/repo/pull/7'],
    failure_text: 'Pipeline failed on the post-merge dev build.',
    build_url: 'https://jenkins.example.com/job/hello-world/17/',
    build_number: 17,
  });
  const result = await handlePipelineRetry(env.payload, env, PROJECT_NAME);

  assert.deepEqual(result, { relayed: 'recordPipelineFailure', sourceMessageId: env.messageId });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.command, 'recordPipelineFailure');
  assert.deepEqual(calls[0].payload.pull_requests, ['https://github.com/org/repo/pull/7']);
  assert.equal(calls[0].payload.sourceMessageId, env.messageId,
    "the GATEWAY envelope's messageId, since publishCommand mints a fresh one on each relay");
  assert.equal('ticket_key' in calls[0].payload, false);
  assert.equal(dispatched, false, 'ScrumMaster takes no action on Jenkins\' message itself');
});

// Redis as a retry's dispatch uses it: the duplicate check, the flight records
// and the holds, from a Map. Nothing a retry publishes to Core is applied.
function useRetryRedis(t) {
  const keys = new Map();
  t.mock.method(redis, 'getClient', () => ({
    async set(key, value, opts = {}) {
      if (opts.NX && keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    },
    async get(key) { return keys.has(key) ? keys.get(key) : null; },
  }));
  t.mock.method(redis, 'releaseOnce', async key => { keys.delete(key); });
  t.mock.method(canonicalWorkItems, 'publishCommand', async () => ({ deduped: false }));
  return keys;
}

// Delivery Monitoring REQ-07: the build's own mark for a failure of the
// infrastructure. rebuilds.test.js has the rows of the re-run record.
const MARKED_FAILURE = {
  type: 'pipeline_retry', pull_requests: ['https://github.com/org/repo/pull/7'], infrastructure: true,
  head_commit: 'a'.repeat(40), build_url: 'https://jenkins.example.com/job/hello-world/job/PR-7/3/', failed_stage: 'Resolve',
};

test('Delivery Monitoring REQ-07: a marked pipeline_retry dispatches nobody and leaves no hold, conflict record, repair mark or dedupe key', async (t) => {
  const keys = useRetryRedis(t);
  const triggers = [];
  t.mock.method(jenkins, 'triggerPullRequestRebuild', async trigger => { triggers.push(trigger); });
  const commands = [];
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => { commands.push(payload); });
  t.mock.method(canonicalWorkItems, 'getWorkItem', async () => assert.fail('no work item is read'));
  t.mock.method(handlers, 'dispatchTask', async () => assert.fail('nobody is dispatched'));

  // The build's own message twice, and one that also names a work item.
  for (const over of [{}, {}, { workItemId: WORK_ITEM_ID, head_commit: 'b'.repeat(40) }]) {
    const env = retryEnvelope({ ...MARKED_FAILURE, ...over });
    await dispatchGatewayOperation(env, PROJECT_NAME);
  }

  assert.equal(triggers.length, 2, 'one re-run for each head commit');
  assert.deepEqual(commands.map(command => command.command), ['recordPipelineFailure']);
  assert.deepEqual([...keys.keys()], ['vertair:dispatch:reruns:hello-world'], 'the re-run record is all that is written');
});

test('Delivery Monitoring REQ-07: an unmarked failure of the re-run build dispatches the owner once', async (t) => {
  useRetryRedis(t);
  t.mock.method(jenkins, 'triggerPullRequestRebuild', async () => {});
  t.mock.method(canonicalWorkItems, 'getWorkItem', async () => ({
    id: WORK_ITEM_ID, project: PROJECT_NAME, status: 'in-review', assignee_agent_id: 'backend-agent',
    display_name: 'A task', comments: [], history: [], artifacts: [],
  }));
  t.mock.method(canonicalWorkItems, 'getMode', async () => ({ project: PROJECT_NAME, mode: 'local', jiraProjectKey: null }));
  const relays = [];
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    if (payload.command === 'recordPipelineFailure') relays.push(payload);
  });
  const dispatched = [];
  t.mock.method(handlers, 'dispatchTask', async (issueLike, agent) => { dispatched.push(agent.id); });

  await dispatchGatewayOperation(retryEnvelope(MARKED_FAILURE), PROJECT_NAME);
  assert.deepEqual([relays.length, dispatched.length], [0, 0]);

  const { infrastructure, ...unmarked } = { ...MARKED_FAILURE, failed_stage: 'Test', build_url: 'https://jenkins.example.com/job/hello-world/job/PR-7/4/' };
  await dispatchGatewayOperation(retryEnvelope(unmarked), PROJECT_NAME);
  assert.equal(relays.length, 1, "Jenkins' own message goes to core, as before");
  assert.equal('infrastructure' in relays[0], false);

  // What core publishes for it, delivered twice.
  const { command, actor, sourceMessageId, pull_requests, ...failure } = relays[0];
  const fromCore = { ...failure, workItemId: WORK_ITEM_ID };
  await dispatchGatewayOperation(retryEnvelope(fromCore), PROJECT_NAME);
  await dispatchGatewayOperation(retryEnvelope(fromCore), PROJECT_NAME);
  assert.deepEqual(dispatched, ['backend-agent']);
});

test('Delivery Monitoring REQ-07: a trigger refused until the stream gives up is reported to core once', async (t) => {
  // The real consumer with the gateway's own options, on a Redis database of
  // its own. Only the retry timing is changed.
  const client = createRedisClient({ url: `redis://${TEST_REDIS.host}:${TEST_REDIS.port}`, database: 7 });
  await client.connect();
  await client.flushDb();
  t.after(async () => { await client.flushDb(); await client.quit(); });
  t.mock.method(redis, 'getClient', () => client);
  let attempts = 0;
  t.mock.method(jenkins, 'triggerPullRequestRebuild', async () => { attempts += 1; throw new Error('Jenkins is down'); });
  const relays = [];
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => { relays.push({ ...payload, attempts }); });

  const stream = registry.gatewayStreamName(PROJECT_NAME);
  const env = buildEnvelope({ kind: KIND.GATEWAY_OPERATION, project: PROJECT_NAME, taskId: null, contextId: null, payload: MARKED_FAILURE });
  await client.xAdd(stream, '*', toStreamFields(env));
  const consumer = streams.createConsumer(client, {
    stream, group: registry.GATEWAY_GROUP, consumerName: 'c1', ...gatewayConsumerOptions(PROJECT_NAME),
    blockMs: 50, retryDelayMs: 30, reclaimIntervalMs: 20,
  });
  await consumer.start();
  try {
    const settled = async () => relays.length > 0 && (await client.xPending(stream, registry.GATEWAY_GROUP)).pending === 0;
    for (const end = Date.now() + 15000; Date.now() < end && !(await settled());) await new Promise(r => setTimeout(r, 20));
  } finally {
    await consumer.stop();
  }

  assert.equal(relays.length, 1);
  assert.equal(relays[0].command, 'recordPipelineFailure');
  assert.equal(relays[0].infrastructure, true);
  assert.equal(relays[0].sourceMessageId, env.messageId);
  assert.equal(relays[0].attempts, streams.DEFAULTS.maxAttempts, 'reported on the last attempt, not before it');
  assert.equal(await client.xLen(streams.deadLetterStreamName(stream)), 0, 'the message was handled, not dead-lettered');
});

test("core's pipeline_retry redispatches the canonical work item's owner, once per (work item, build)", async (t) => {
  const keys = useRetryRedis(t);
  t.mock.method(canonicalWorkItems, 'getWorkItem', async () => ({
    id: WORK_ITEM_ID, project: PROJECT_NAME, status: 'in-review', assignee_agent_id: 'backend-agent',
    display_name: 'A task', comments: [], history: [], artifacts: [],
  }));
  t.mock.method(canonicalWorkItems, 'getMode', async () => ({ project: PROJECT_NAME, mode: 'local', jiraProjectKey: null }));
  const dispatched = [];
  t.mock.method(handlers, 'dispatchTask', async (issueLike, agent, opts) => {
    dispatched.push({ key: issueLike.key, agentId: agent.id, prompt: opts.promptFactory({ id: 't' }, { messageId: 'm' }) });
  });

  const msg = {
    type: 'pipeline_retry', workItemId: WORK_ITEM_ID,
    build_url: 'https://jenkins.example.com/job/hello-world/17/', build_number: 17,
  };
  const first = await handlePipelineRetry(msg, retryEnvelope(msg), PROJECT_NAME);
  const second = await handlePipelineRetry(msg, retryEnvelope(msg), PROJECT_NAME);

  assert.deepEqual(first, { workItemId: WORK_ITEM_ID, skipped: false });
  assert.deepEqual(second, { workItemId: WORK_ITEM_ID, skipped: true },
    'a second identical message dispatches no one');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].agentId, 'backend-agent', 'the owner the canonical record names');
  assert.equal(dispatched[0].key, WORK_ITEM_ID);
  assert.match(dispatched[0].prompt, /pipeline failed/i);
  assert.match(dispatched[0].prompt, /jenkins\.example\.com\/job\/hello-world\/17/);
  assert.deepEqual([...keys.keys()].filter(key => key.startsWith('retry-dispatch:')), [
    `retry-dispatch:${WORK_ITEM_ID}:https://jenkins.example.com/job/hello-world/17/`,
  ], 'the dedupe key is built from the canonical id, never from a tracker key');
});

test("core's pipeline_retry carries the failing stage and log tail into the dispatched prompt", async (t) => {
  useRetryRedis(t);
  t.mock.method(canonicalWorkItems, 'getWorkItem', async () => ({
    id: WORK_ITEM_ID, project: PROJECT_NAME, status: 'in-progress', assignee_agent_id: 'backend-agent',
    display_name: 'A task', comments: [], history: [], artifacts: [],
  }));
  t.mock.method(canonicalWorkItems, 'getMode', async () => ({ project: PROJECT_NAME, mode: 'local', jiraProjectKey: null }));
  const prompts = [];
  t.mock.method(handlers, 'dispatchTask', async (issueLike, agent, opts) => {
    prompts.push(opts.promptFactory({ id: 't' }, { messageId: 'm' }));
  });

  const msg = {
    type: 'pipeline_retry', workItemId: WORK_ITEM_ID, build_number: 18,
    failed_stage: 'Test', failure_log: 'npm ERR! test failed',
  };
  await handlePipelineRetry(msg, retryEnvelope(msg), PROJECT_NAME);

  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Failed stage: Test/);
  assert.match(prompts[0], /npm ERR! test failed/);
});

test("core's pipeline_retry whose redispatch throws gives its dedupe key back, so the redelivery dispatches the owner", async (t) => {
  useRetryRedis(t);
  t.mock.method(canonicalWorkItems, 'getWorkItem', async () => ({
    id: WORK_ITEM_ID, project: PROJECT_NAME, status: 'in-review', assignee_agent_id: 'backend-agent',
    display_name: 'A task', comments: [], history: [], artifacts: [],
  }));
  t.mock.method(canonicalWorkItems, 'getMode', async () => ({ project: PROJECT_NAME, mode: 'local', jiraProjectKey: null }));
  let attempts = 0;
  const dispatched = [];
  t.mock.method(handlers, 'dispatchTask', async (issueLike, agent) => {
    attempts += 1;
    if (attempts === 1) throw new Error('Redis went away');
    dispatched.push(agent.id);
  });

  const msg = { type: 'pipeline_retry', workItemId: WORK_ITEM_ID, build_number: 17 };
  await assert.rejects(() => handlePipelineRetry(msg, retryEnvelope(msg), PROJECT_NAME), /Redis went away/);
  const redelivered = await handlePipelineRetry(msg, retryEnvelope(msg), PROJECT_NAME);

  assert.deepEqual(redelivered, { workItemId: WORK_ITEM_ID, skipped: false });
  assert.deepEqual(dispatched, ['backend-agent'], 'the redelivery dispatched the owner');
});

test("core's pipeline_retry for a work item with no assignee dispatches nobody and logs it as unresolved", async (t) => {
  useRetryRedis(t);
  t.mock.method(canonicalWorkItems, 'getWorkItem', async () => ({
    id: WORK_ITEM_ID, project: PROJECT_NAME, status: 'in-review', assignee_agent_id: null,
  }));
  let dispatched = false;
  t.mock.method(handlers, 'dispatchTask', async () => { dispatched = true; });
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));

  const msg = { type: 'pipeline_retry', workItemId: WORK_ITEM_ID, build_number: 17 };
  await handlePipelineRetry(msg, retryEnvelope(msg), PROJECT_NAME);

  assert.equal(dispatched, false);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Unresolved pipeline_retry/);
  assert.match(errors[0], new RegExp(WORK_ITEM_ID), 'the workItemId is named');
});

// human-work-items.md REQ-05 — a person's task: the retry dispatches nobody
// and writes one person's-task line, in place of the unresolved error, which
// stays for an item with neither assignee (the test above).
test("core's pipeline_retry for a person's task dispatches nobody and logs one person's-task line", async (t) => {
  useRetryRedis(t);
  t.mock.method(canonicalWorkItems, 'getWorkItem', async () => ({
    id: WORK_ITEM_ID, project: PROJECT_NAME, status: 'in-review', assignee_agent_id: null, assignee_user: 'pat',
  }));
  let dispatched = false;
  t.mock.method(handlers, 'dispatchTask', async () => { dispatched = true; });
  // Every status write ScrumMaster makes is a canonical command published to
  // core (transitionStatus among them): none may be published.
  const published = [];
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => { published.push(payload); });
  const errors = [];
  const logs = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));

  const msg = { type: 'pipeline_retry', workItemId: WORK_ITEM_ID, build_number: 18 };
  await handlePipelineRetry(msg, retryEnvelope(msg), PROJECT_NAME);

  assert.equal(dispatched, false);
  assert.deepEqual(published, [], 'a person\'s task is not touched: no status or other command is published');
  assert.deepEqual(errors, [], 'a person\'s task is not an unresolved retry');
  const lines = logs.filter(line => /a person's task/.test(line));
  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(WORK_ITEM_ID));
  assert.match(lines[0], /"pat"/);
});

// Agent Discovery REQ-07: the retry is refused through the not-dispatched
// report, keyed by the retry, instead of only logged.
test("core's pipeline_retry naming an agent no installed module offers dispatches nobody and is refused, naming it", async (t) => {
  useRetryRedis(t);
  t.mock.method(canonicalWorkItems, 'getWorkItem', async () => ({
    id: WORK_ITEM_ID, project: PROJECT_NAME, status: 'in-review', assignee_agent_id: 'ghost-agent',
  }));
  const comments = [];
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    if (payload.command === 'appendComment') comments.push(payload);
    return { deduped: false };
  });
  let dispatched = false;
  t.mock.method(handlers, 'dispatchTask', async () => { dispatched = true; });
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));

  const msg = { type: 'pipeline_retry', workItemId: WORK_ITEM_ID, build_number: 17 };
  await handlePipelineRetry(msg, retryEnvelope(msg), PROJECT_NAME);

  assert.equal(dispatched, false);
  assert.match(errors[0], /ghost-agent/);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /^\[system\] Not dispatched to ghost-agent: no installed module offers agent `ghost-agent`/);
  assert.equal(comments[0].sourceMessageId, `pipeline-retry:${WORK_ITEM_ID}:17:pm-not-dispatched`);
});

// beta_deployed — REQ-01's canonical deployment event. ScrumMaster relays it
// and decides nothing about it; core resolves the pull requests, posts the
// evidence and makes the transition.

test('a beta_deployed entry is relayed to core as recordBetaDeployment, carrying the gateway messageId', async (t) => {
  const calls = [];
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    calls.push({ project, payload });
    return { deduped: false };
  });

  const env = retryEnvelope({
    type: 'beta_deployed',
    pull_requests: ['https://github.com/org/repo/pull/7'],
    deployed_sha: 'deadbeef', build_identifier: 'hello-world-deadbee-7',
    build_url: 'https://jenkins.example.com/job/hello-world/18/',
    beta_url: 'https://hello-world.beta.example.com',
  });
  const result = await dispatchGatewayOperation(env, PROJECT_NAME);

  assert.deepEqual(result, { relayed: 'recordBetaDeployment', sourceMessageId: env.messageId });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].project, PROJECT_NAME);
  assert.equal(calls[0].payload.command, 'recordBetaDeployment');
  assert.equal(calls[0].payload.sourceMessageId, env.messageId);
  assert.equal(calls[0].payload.deployed_sha, 'deadbeef');
  assert.equal(calls[0].payload.beta_url, 'https://hello-world.beta.example.com');
  // No field whose name or value is tracker-specific survives the relay.
  assert.equal(JSON.stringify(calls[0].payload).toLowerCase().includes('jira'), false);
  assert.equal('ticket_key' in calls[0].payload, false);
});

test('Hygiene REQ-04: a late_branch_push entry is relayed to core once as recordLateBranchPush, and does nothing else', async (t) => {
  const calls = [];
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    calls.push({ project, payload });
    return { deduped: false };
  });
  let published = false;
  t.mock.method(streams, 'publish', async () => { published = true; });

  const fields = {
    pull_request: 'https://github.com/org/repo/pull/7', branch: 'feature/a',
    head_commit: '0123456789abcdef0123456789abcdef01234567',
  };
  const env = retryEnvelope({ type: 'late_branch_push', ...fields });
  const result = await dispatchGatewayOperation(env, PROJECT_NAME);

  assert.deepEqual(result, { relayed: 'recordLateBranchPush', sourceMessageId: env.messageId });
  assert.deepEqual(calls, [{
    project: PROJECT_NAME,
    payload: {
      command: 'recordLateBranchPush', actor: 'jenkins', type: 'late_branch_push',
      sourceMessageId: env.messageId, ...fields,
    },
  }]);
  assert.equal(published, false, 'nobody is dispatched');
});

test('a relay whose publishCommand fails raises, so the gateway entry stays pending', async (t) => {
  t.mock.method(canonicalWorkItems, 'publishCommand', async () => { throw new Error('Redis unavailable'); });
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));

  const env = retryEnvelope({
    type: 'beta_deployed', pull_requests: [], deployed_sha: 'a', build_identifier: 'b',
    build_url: 'u', beta_url: 'bu',
  });

  await assert.rejects(() => dispatchGatewayOperation(env, PROJECT_NAME), /Redis unavailable/,
    'the relay must not swallow the failure — raising is what leaves the entry unacknowledged');
  assert.match(errors[0], /stays pending/);
  assert.match(errors[0], new RegExp(env.messageId), "the entry's messageId is named");
});

test('idempotency.once records no completion for a handler that raises, so a redelivery runs it again', async (t) => {
  // REQ-01 requires `once` to release any claim it took before a handler
  // that raises. It takes none: it READS the recorded outcome, runs the
  // function, and records only after the function resolves — so there is
  // nothing to release, and this is the confirmation rather than a change.
  const store = new Map();
  const client = {
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async set(key, value) { store.set(key, value); return 'OK'; },
  };
  let attempts = 0;

  await assert.rejects(() => idempotency.once(client, 'gateway', 'msg-raise', async () => {
    attempts += 1;
    throw new Error('transient');
  }), /transient/);
  assert.equal(store.size, 0, 'no completion was recorded for the raising handler');

  const { duplicate } = await idempotency.once(client, 'gateway', 'msg-raise', async () => {
    attempts += 1;
    return 'ok';
  });
  assert.equal(duplicate, false, 'the redelivery runs the handler again');
  assert.equal(attempts, 2);
});

test('comment operation appends a canonical comment instead of posting to Jira', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  await handleA2ASubmission(
    envelope({ contextId, referenceMessageId: messageId, state: 'working', parts: [buildTextPart('progress note'), buildDataPart({ operation: 'comment' })] }),
    PROJECT_NAME
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.command, 'appendComment');
  assert.equal(calls[0].payload.workItemId, WORK_ITEM_ID);
  assert.match(calls[0].payload.body, /progress note/);
});

test('input-required transitions to needs-clarification and appends a comment', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'input-required',
      parts: [buildTextPart('Which endpoint should doAuth() call?'), buildDataPart({ reference: { file: 'src/auth.py', function: 'doAuth()' } })],
    }),
    PROJECT_NAME
  );

  assert.equal(calls.length, 2);
  const transition = calls.find(c => c.payload.command === 'transitionStatus');
  const comment = calls.find(c => c.payload.command === 'appendComment');
  assert.equal(transition.payload.status, 'needs-clarification');
  assert.match(comment.payload.body, /BLOCKED/);
  assert.equal(comment.payload.referenceFile, 'src/auth.py');
  assert.equal(comment.payload.referenceFunction, 'doAuth()');
});

test('failed/canceled/rejected transition to the mapped terminal status and append a comment', async (t) => {
  const expected = { failed: 'failed', canceled: 'cancelled', rejected: 'cancelled' };
  // Installed once — see the Jira-mode sibling above for why a second
  // mock of the same method in one test outlives it.
  const calls = mockCanonicalWrites(t);
  for (const state of Object.keys(expected)) {
    taskStore._reset();
    calls.length = 0;
    const { contextId, messageId } = registerTask();

    await handleA2ASubmission(
      envelope({ contextId, referenceMessageId: messageId, state, parts: [buildTextPart('agent process crashed')] }),
      PROJECT_NAME
    );

    const transition = calls.find(c => c.payload.command === 'transitionStatus');
    assert.equal(transition.payload.status, expected[state], `${state} must map to ${expected[state]}`);
  }
});

test('completed with a pull-request artifact records the association and appends a comment, no status transition', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  const artifact = buildArtifact({
    artifactId: newArtifactId(),
    taskId: WORK_ITEM_ID,
    name: 'pull-request',
    parts: [
      { kind: 'file', file: { name: 'pull-request', mimeType: 'text/uri-list', uri: 'https://github.com/org/repo/pull/7' } },
      buildTextPart('Implements the endpoint'),
    ],
  });

  await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'completed',
      parts: [buildTextPart('Verified and opened PR')],
      artifacts: [artifact],
    }),
    PROJECT_NAME
  );

  // V5.2 REQ-03: the association AND the comment, in that order — the
  // association is what REQ-02's resolver reads to turn a deployed pull
  // request back into the work item that delivered it.
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].payload, {
    command: 'attachArtifact',
    actor: 'Backend Agent',
    workItemId: WORK_ITEM_ID,
    artifactType: 'pull_request',
    reference: 'https://github.com/org/repo/pull/7',
  });
  assert.equal(calls[1].payload.command, 'appendComment');
  assert.match(calls[1].payload.body, /github\.com\/org\/repo\/pull\/7/);
  assert.equal(calls.filter(c => c.payload.command === 'transitionStatus').length, 0,
    'opening a PR moves no status');
});

test('a task completed without a pull-request artifact records no association and raises no error', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  await handleA2ASubmission(
    envelope({ contextId, referenceMessageId: messageId, state: 'completed', parts: [buildTextPart('Done, no PR')] }),
    PROJECT_NAME
  );

  assert.equal(calls.filter(c => c.payload.command === 'attachArtifact').length, 0,
    'the pull-request Artifact is optional and stays optional');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.command, 'appendComment');
});

// The gateway's Task state is not the work item's status. Nothing in the
// completion path transitions the item, and in the mode the local flow runs
// in nothing earlier did either — so a log line naming a status has to read
// the persisted one. It used to assert "In Progress" while the admin showed
// the item untouched.

test('the PR-opened log reports the work item\'s persisted status, not an assumed one', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();
  const logs = [];
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));

  const artifact = buildArtifact({
    artifactId: newArtifactId(),
    taskId: WORK_ITEM_ID,
    name: 'pull-request',
    parts: [
      { kind: 'file', file: { name: 'pull-request', mimeType: 'text/uri-list', uri: 'https://github.com/org/repo/pull/7' } },
      buildTextPart('Implements the endpoint'),
    ],
  });

  await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'completed',
      parts: [buildTextPart('Verified and opened PR')],
      artifacts: [artifact],
    }),
    PROJECT_NAME
  );

  const line = logs.find(l => l.includes('PR opened for'));
  assert.ok(line, 'the PR-opened line must still be logged');
  assert.match(line, /is "ready"/, 'it must name the status the work item actually holds');
  assert.doesNotMatch(line, /In Progress/, 'and must not name a status nothing persisted');
  assert.ok(!calls.some(c => c.payload.command === 'transitionStatus'), 'reporting the status must not change it');
});

test('reassign publishes an assign command for a catalog-valid agent', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [buildTextPart('handing off'), buildDataPart({ operation: 'reassign', agentFieldValue: 'frontend-agent' })],
    }),
    PROJECT_NAME
  );

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].payload, { command: 'assign', actor: 'Backend Agent', workItemId: WORK_ITEM_ID, agentId: 'frontend-agent' });
});

// human-work-items.md REQ-12 — core is the only assignment validator, so the
// gateway forwards an agent it would once have refused, and core's one
// rejection comment reports it (services/core/tests/test_human_work_items*.py).
test('reassign to an unknown agent is forwarded to core unchecked, with no comment and no status move', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [buildTextPart('handing off'), buildDataPart({ operation: 'reassign', agentFieldValue: 'nonexistent-agent' })],
    }),
    PROJECT_NAME
  );

  assert.deepEqual(calls.map(c => c.payload), [
    { command: 'assign', actor: 'Backend Agent', workItemId: WORK_ITEM_ID, agentId: 'nonexistent-agent' },
  ]);
  assert.equal(calls.verdicts.at(-1).payload.outcome, 'succeeded',
    'a forwarded request reads succeeded; core\'s rejection comment is the record of a refusal');
});

test('the gateway module holds no assignment check and no rejection report of its own', () => {
  const source = fs.readFileSync(path.join(__dirname, 'gateway.js'), 'utf8');
  assert.doesNotMatch(source, /validateAssignment/);
  assert.doesNotMatch(source, /reportAssignmentFailure/);
  assert.doesNotMatch(source, /require\('\.\/assignment'\)/);
  assert.equal(fs.existsSync(path.join(__dirname, 'assignment.js')), false);
});

test('create_subtask publishes a single-subtask materializeDecomposition command and does not dispatch directly', async (t) => {
  const calls = mockCanonicalWrites(t);
  t.mock.method(redis, 'getClient', () => SET_ONLY_CLIENT);
  t.mock.method(idempotency, 'getOutcome', async () => undefined);
  let recorded = null;
  t.mock.method(idempotency, 'recordOutcome', async (_client, _ns, _id, outcome) => { recorded = outcome; });
  let publishToAgentStream = false;
  t.mock.method(streams, 'publish', async () => { publishToAgentStream = true; return { deduped: false }; });

  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [
        buildTextPart('Creating subtask: Backend: implement endpoint'),
        buildDataPart({ operation: 'create_subtask', summary: 'Backend: implement endpoint', description: 'full desc', agentFieldValue: 'backend-agent' }),
      ],
    }),
    PROJECT_NAME
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.command, 'materializeDecomposition');
  assert.equal(calls[0].payload.message.parentWorkItemId, WORK_ITEM_ID);
  assert.equal(calls[0].payload.message.subtasks.length, 1);
  const subtask = calls[0].payload.message.subtasks[0];
  assert.equal(subtask.displayName, 'Backend: implement endpoint');
  assert.equal(subtask.agent, 'backend-agent');
  assert.ok(subtask.id, 'a canonical subtask id must be minted');
  assert.equal(recorded, subtask.id, 'the minted id is recorded for idempotent retry');
  assert.equal(publishToAgentStream, false, 'gateway.js must not dispatch directly — dispatch must follow the work_item.status_changed event');
});

test('create_subtask reuses the previously-minted id on a from-scratch retry, without re-publishing', async (t) => {
  const calls = mockCanonicalWrites(t);
  t.mock.method(redis, 'getClient', () => SET_ONLY_CLIENT);
  t.mock.method(idempotency, 'getOutcome', async () => 'already-minted-id');
  t.mock.method(idempotency, 'recordOutcome', async () => { throw new Error('must not re-record on a reused outcome'); });

  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  const result = await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [
        buildTextPart('Creating subtask'),
        buildDataPart({ operation: 'create_subtask', summary: 'x', description: 'y', agentFieldValue: 'backend-agent' }),
      ],
    }),
    PROJECT_NAME
  );

  assert.deepEqual(result, { subtaskId: 'already-minted-id' });
  assert.equal(calls.length, 0, 'materialize.py\'s own store-level idempotency already covers redelivery; no need to re-publish');
});

test('create_subtask without agentFieldValue derives the agent from the summary role prefix', async (t) => {
  const calls = mockCanonicalWrites(t);
  t.mock.method(redis, 'getClient', () => SET_ONLY_CLIENT);
  t.mock.method(idempotency, 'getOutcome', async () => undefined);
  t.mock.method(idempotency, 'recordOutcome', async () => {});

  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [
        buildTextPart('Creating subtask: Backend: implement endpoint'),
        buildDataPart({ operation: 'create_subtask', summary: 'Backend: implement endpoint', description: 'full desc' }),
      ],
    }),
    PROJECT_NAME
  );

  const materialize = calls.find(c => c.payload.command === 'materializeDecomposition');
  assert.ok(materialize, 'a derivable request must be materialized, not reported as rejected');
  assert.equal(materialize.payload.message.subtasks[0].agent, 'backend-agent',
    'the omitted agent id is derived from the "Backend:" prefix in the mode the local flow runs in');
  assert.ok(!calls.some(c => c.payload.command === 'transitionStatus'), 'nothing was refused, so nothing is flagged');
});

// v4.1 agent-artifact-automation.md REQ-01 — the create_subtask request's
// optional specificationLink/artifactLinks ride, unchanged, inside the
// canonical materializeDecomposition command's subtasks entry.

test('create_subtask forwards a well-formed specificationLink and artifactLinks onto the materialized subtask', async (t) => {
  const calls = mockCanonicalWrites(t);
  t.mock.method(redis, 'getClient', () => SET_ONLY_CLIENT);
  t.mock.method(idempotency, 'getOutcome', async () => undefined);
  t.mock.method(idempotency, 'recordOutcome', async () => {});

  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [
        buildTextPart('Creating subtask: Backend: implement endpoint'),
        buildDataPart({
          operation: 'create_subtask',
          summary: 'Backend: implement endpoint',
          description: 'full desc',
          agentFieldValue: 'backend-agent',
          specificationLink: { artifactId: 'artifact-1', requirementId: 'REQ-9' },
          artifactLinks: ['artifact-2', 'artifact-3'],
        }),
      ],
    }),
    PROJECT_NAME
  );

  const materialize = calls.find(c => c.payload.command === 'materializeDecomposition');
  assert.ok(materialize, 'a well-formed reference must not block materialization');
  const subtask = materialize.payload.message.subtasks[0];
  assert.deepEqual(subtask.specificationLink, { artifactId: 'artifact-1', requirementId: 'REQ-9' });
  assert.deepEqual(subtask.artifactLinks, ['artifact-2', 'artifact-3']);
});

test('create_subtask with neither reference materializes a subtask entry carrying neither key', async (t) => {
  const calls = mockCanonicalWrites(t);
  t.mock.method(redis, 'getClient', () => SET_ONLY_CLIENT);
  t.mock.method(idempotency, 'getOutcome', async () => undefined);
  t.mock.method(idempotency, 'recordOutcome', async () => {});

  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [
        buildTextPart('Creating subtask: Backend: implement endpoint'),
        buildDataPart({
          operation: 'create_subtask', summary: 'Backend: implement endpoint', description: 'full desc', agentFieldValue: 'backend-agent',
        }),
      ],
    }),
    PROJECT_NAME
  );

  const materialize = calls.find(c => c.payload.command === 'materializeDecomposition');
  const subtask = materialize.payload.message.subtasks[0];
  assert.ok(!('specificationLink' in subtask), 'an unreferenced subtask entry must carry no specificationLink key at all');
  assert.ok(!('artifactLinks' in subtask), 'an unreferenced subtask entry must carry no artifactLinks key at all');
});

test('create_subtask with a malformed specificationLink rejects the whole request, naming the field as refused rather than missing', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  const outcome = await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [
        buildTextPart('Creating subtask'),
        buildDataPart({
          operation: 'create_subtask',
          summary: 'Backend: implement endpoint',
          description: 'full desc',
          agentFieldValue: 'backend-agent',
          specificationLink: { artifactId: 'artifact-1' }, // requirementId missing — malformed, not absent
        }),
      ],
    }),
    PROJECT_NAME
  );

  assert.equal(outcome, null);
  assert.ok(!calls.some(c => c.payload.command === 'materializeDecomposition'), 'a malformed reference must create nothing');
  const comment = calls.find(c => c.payload.command === 'appendComment');
  assert.ok(comment, 'the parent must carry a visible record of the rejection');
  assert.match(comment.payload.body, /specificationLink/);
  assert.match(comment.payload.body, /present, but not an object/, 'the field is present, so the comment must say why it was refused, not that it is missing');
  const transition = calls.find(c => c.payload.command === 'transitionStatus');
  assert.equal(transition.payload.status, 'needs-clarification');
});

test('create_subtask with a malformed artifactLinks rejects the whole request and creates nothing', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  const outcome = await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [
        buildTextPart('Creating subtask'),
        buildDataPart({
          operation: 'create_subtask',
          summary: 'Backend: implement endpoint',
          description: 'full desc',
          agentFieldValue: 'backend-agent',
          artifactLinks: ['artifact-1', 42], // not all strings — malformed
        }),
      ],
    }),
    PROJECT_NAME
  );

  assert.equal(outcome, null);
  assert.ok(!calls.some(c => c.payload.command === 'materializeDecomposition'));
  const comment = calls.find(c => c.payload.command === 'appendComment');
  assert.match(comment.payload.body, /artifactLinks/);
});

test('create_subtask with an invalid agent is forwarded to core unchecked, its actor the requesting agent', async (t) => {
  const calls = mockCanonicalWrites(t);
  t.mock.method(redis, 'getClient', () => SET_ONLY_CLIENT);
  t.mock.method(idempotency, 'getOutcome', async () => undefined);
  t.mock.method(idempotency, 'recordOutcome', async () => {});
  // The actor is the work item's CURRENT agent assignee, read from Core
  // (PM Agents REQ-03), so Core's row names the requesting agent.
  t.mock.method(canonicalWorkItems, 'getWorkItem', async (id) => ({ id, status: 'ready', assignee_agent_id: 'refinement-agent' }));

  const { contextId, messageId } = registerTask({ agentId: 'refinement-agent' });

  await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [
        buildTextPart('Creating subtask'),
        buildDataPart({ operation: 'create_subtask', summary: 'x', description: 'y', agentFieldValue: 'nonexistent-agent' }),
      ],
    }),
    PROJECT_NAME
  );

  assert.equal(calls.length, 1, 'one command, and no comment or status move of the gateway\'s own');
  assert.equal(calls[0].payload.command, 'materializeDecomposition');
  assert.equal(calls[0].payload.actor, 'refinement-agent', 'the requesting agent is the actor (REQ-12)');
  assert.equal(calls[0].payload.message.subtasks[0].agent, 'nonexistent-agent');
});

// A request naming an operation the gateway has no handler for used to be
// logged and dropped: the agent believed it had asked for something, the
// work item recorded nothing, and the only trace was a container log line.

test('an operation the gateway cannot carry out is appended and flagged on the work item', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();

  const outcome = await handleA2ASubmission(
    envelope({
      contextId, referenceMessageId: messageId, state: 'working',
      parts: [buildTextPart('promoting'), buildDataPart({ operation: 'promote_to_release' })],
    }),
    PROJECT_NAME
  );

  assert.equal(outcome, null);
  const comment = calls.find(c => c.payload.command === 'appendComment');
  const transition = calls.find(c => c.payload.command === 'transitionStatus');
  assert.ok(comment, 'the work item must carry a visible record of the refused request');
  assert.match(comment.payload.body, /promote_to_release/);
  assert.equal(transition.payload.status, 'needs-clarification');
});

// handleTaskStatus (execution-outcome signal) — a
// container's subscriber wrapper reporting retry exhaustion, exercised
// against both modes since it has its own mode branch independent of
// handleA2ASubmission's.

test('handleTaskStatus (local mode): failed transitions the work item to failed and appends a comment', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId } = registerTask();

  await handleTaskStatus({
    kind: 'task_status',
    messageId: newMessageId(),
    taskId: WORK_ITEM_ID,
    contextId,
    payload: { status: 'failed', ticket_key: WORK_ITEM_ID, agent_name: 'backend-agent', reason: 'timeout' },
  }, PROJECT_NAME);

  assert.equal(calls.length, 2);
  const transition = calls.find(c => c.payload.command === 'transitionStatus');
  const comment = calls.find(c => c.payload.command === 'appendComment');
  assert.equal(transition.payload.status, 'failed');
  assert.match(comment.payload.body, /timeout/);
});

test('handleTaskStatus: the comment says retries were exhausted only when that is the reason', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId } = registerTask();
  const comments = {
    timeout: 'Execution failed for this task.\n\nReason: timeout',
    retries_exhausted: 'Execution failed for this task and retries were exhausted.\n\nReason: retries_exhausted',
  };
  for (const [reason, text] of Object.entries(comments)) {
    await handleTaskStatus({
      kind: 'task_status', messageId: newMessageId(), taskId: WORK_ITEM_ID, contextId,
      payload: { status: 'failed', ticket_key: WORK_ITEM_ID, agent_name: 'backend-agent', reason },
    }, PROJECT_NAME);
    const { body } = calls.filter(c => c.payload.command === 'appendComment').at(-1).payload;
    assert.equal(body, `[backend-agent] ${text}\nTicket: ${WORK_ITEM_ID}`);
  }
});

// ---------------------------------------------------------------------------
// Durable A2A Message Record REQ-04 — the gateway publishes its verdict on
// each submission, and the outcome after the projection, as
// `recordA2AVerdict` commands on the project's command stream.
// ---------------------------------------------------------------------------

function verdict(envelope, fields) {
  return {
    project: PROJECT_NAME,
    payload: {
      command: 'recordA2AVerdict',
      actor: 'scrummaster',
      taskId: envelope.taskId,
      messageId: envelope.payload.message.messageId,
      sourceMessageId: envelope.messageId,
      ...fields,
    },
  };
}

test('REQ-04: an applied comment publishes applied before the projection and succeeded after it', async (t) => {
  const order = [];
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    order.push({ project, payload });
    return { deduped: false };
  });
  const { contextId, messageId } = registerTask();
  const env = envelope({
    contextId, referenceMessageId: messageId, state: 'working',
    parts: [buildTextPart('a comment'), buildDataPart({ operation: 'comment' })],
  });

  await handleA2ASubmission(env, PROJECT_NAME);

  assert.deepEqual(order.map(c => c.payload.command), ['recordA2AVerdict', 'appendComment', 'recordA2AVerdict']);
  assert.deepEqual(order[0], verdict(env, { verdict: 'applied' }));
  assert.deepEqual(order[2], verdict(env, { outcome: 'succeeded' }));
});

test('REQ-04: a projection that returns no outcome publishes applied, then the outcome failed', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();
  const env = envelope({
    contextId, referenceMessageId: messageId, state: 'working',
    parts: [buildTextPart('hand it over'), buildDataPart({ operation: 'reassign' })],
  });

  const outcome = await handleA2ASubmission(env, PROJECT_NAME);

  assert.equal(outcome, null);
  assert.deepEqual(calls.verdicts, [verdict(env, { verdict: 'applied' }), verdict(env, { outcome: 'failed' })]);
});

test('REQ-04: each early refusal publishes refused with its reason and nothing else', async (t) => {
  const cases = [
    {
      reason: 'invalid',
      build: ({ contextId, messageId }) => envelope({ contextId, referenceMessageId: messageId, state: 'in-progress', parts: [buildTextPart('x')] }),
    },
    {
      reason: 'unknown_task',
      build: () => {
        const env = envelope({ contextId: 'ctx-x', state: 'working', parts: [buildTextPart('x')] });
        env.taskId = 'wi-not-held';
        env.payload.message.taskId = 'wi-not-held';
        return env;
      },
    },
    {
      reason: 'wrong_project',
      overrides: { projectName: 'hello-desktop' },
      build: ({ contextId, messageId }) => envelope({ contextId, referenceMessageId: messageId, state: 'working', parts: [buildTextPart('x')] }),
    },
    {
      reason: 'wrong_role',
      build: ({ contextId, messageId }) => {
        const env = envelope({ contextId, referenceMessageId: messageId, state: 'working', parts: [buildTextPart('x')] });
        env.payload.message.role = 'client';
        return env;
      },
    },
  ];
  for (const { reason, overrides, build } of cases) {
    taskStore._reset();
    const calls = [];
    const verdicts = [];
    const restore = t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
      (payload.command === 'recordA2AVerdict' ? verdicts : calls).push({ project, payload });
    });
    // Core has no item by the id no Task here has.
    const item = t.mock.method(canonicalWorkItems, 'getWorkItem', async id => (id === WORK_ITEM_ID ? { id, status: 'ready' } : null));
    const env = build(registerTask(overrides));
    const outcome = await handleA2ASubmission(env, PROJECT_NAME);
    restore.mock.restore();
    item.mock.restore();

    assert.equal(outcome, null, reason);
    assert.deepEqual(calls, [], `${reason}: no projection`);
    assert.deepEqual(verdicts, [verdict(env, { verdict: 'refused', reason })], reason);
  }
});

test('REQ-04: an invalid submission with no A2A messageId publishes no command at all', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask();
  const env = envelope({ contextId, referenceMessageId: messageId, state: 'working', parts: [buildTextPart('x')] });
  delete env.payload.message.messageId;

  assert.equal(await handleA2ASubmission(env, PROJECT_NAME), null);
  assert.deepEqual(calls, []);
  assert.deepEqual(calls.verdicts, [], 'core cannot key it, so it is given no verdict');
});

test('REQ-04: a late submission publishes task_finished with the finished state, before its report', async (t) => {
  const order = [];
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    order.push({ project, payload });
  });
  t.mock.method(canonicalWorkItems, 'getWorkItem', async (id) => ({ id, status: 'ready' }));
  const { contextId, messageId } = registerTask();
  const done = envelope({ contextId, referenceMessageId: messageId, state: 'completed', parts: [buildTextPart('done')] });
  await handleA2ASubmission(done, PROJECT_NAME);
  order.length = 0;

  const late = envelope({
    contextId, referenceMessageId: done.payload.message.messageId, state: 'working', parts: [buildTextPart('late')],
  });
  const outcome = await handleA2ASubmission(late, PROJECT_NAME);

  assert.deepEqual(outcome, { ticket_key: WORK_ITEM_ID, alreadyFinished: 'completed' });
  assert.deepEqual(order.map(c => c.payload.command), ['recordA2AVerdict', 'appendComment']);
  assert.deepEqual(order[0], verdict(late, { verdict: 'refused', reason: 'task_finished', finishedState: 'completed' }));
});

test('REQ-04: a failed applied publication raises before any projection, and the redelivery records the message once', async (t) => {
  const published = [];
  let failApplied = true;
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    if (payload.command === 'recordA2AVerdict' && payload.verdict === 'applied' && failApplied) {
      failApplied = false;
      throw new Error('command stream unavailable');
    }
    published.push(payload);
  });
  const { contextId, messageId } = registerTask();
  const env = envelope({
    contextId, referenceMessageId: messageId, state: 'working',
    parts: [buildTextPart('note'), buildDataPart({ operation: 'comment' })],
  });

  await assert.rejects(handleA2ASubmission(env, PROJECT_NAME), /command stream unavailable/);
  assert.deepEqual(published, [], 'nothing of the projection ran');

  await handleA2ASubmission(env, PROJECT_NAME);
  assert.deepEqual(published.map(p => p.verdict || p.outcome || p.command), ['applied', 'appendComment', 'succeeded']);
  const record = taskStore.getTaskById(WORK_ITEM_ID);
  assert.equal(record.messages.filter(m => m.messageId === env.payload.message.messageId).length, 1);
});

test('REQ-04: a failed refusal or outcome publication is logged and the handler returns its outcome', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  t.mock.method(canonicalWorkItems, 'publishCommand', async (_project, payload) => {
    if (payload.command === 'recordA2AVerdict' && payload.verdict !== 'applied') {
      throw new Error('command stream unavailable');
    }
  });
  const { contextId, messageId } = registerTask();

  const comment = envelope({
    contextId, referenceMessageId: messageId, state: 'working',
    parts: [buildTextPart('note'), buildDataPart({ operation: 'comment' })],
  });
  assert.deepEqual(await handleA2ASubmission(comment, PROJECT_NAME), { ticket_key: WORK_ITEM_ID });

  const spoofed = envelope({ contextId, referenceMessageId: messageId, state: 'working', parts: [buildTextPart('x')] });
  spoofed.payload.message.role = 'client';
  assert.equal(await handleA2ASubmission(spoofed, PROJECT_NAME), null);

  assert.ok(errors.some(line => /outcome "succeeded".*could not|Could not publish the outcome "succeeded"/i.test(line)));
  assert.ok(errors.some(line => /Could not publish the verdict "refused"/.test(line)));
});

// ---------------------------------------------------------------------------
// A report for a Task this process does not hold, after a restart
// ---------------------------------------------------------------------------

// Core's A2A record of the Task: `rows` are its messages in order, as
// GET /a2a/tasks/<id> serves them. JSONB does not keep the order of an
// object's keys, so each stored message has them sorted.
function coreTask(t, rows) {
  const sorted = value => (Array.isArray(value) ? value.map(sorted)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value);
  const core = { down: false, reads: 0, rows };
  t.mock.method(canonicalWorkItems, 'getA2ATask', async () => {
    core.reads += 1;
    if (core.down) throw new Error('core is unreachable');
    return core.rows && {
      id: WORK_ITEM_ID, recorded: true, contextId: 'story-1', project: PROJECT_NAME,
      messages: core.rows.map(row => ({ artifacts: [], verdict: null, reason: null, outcome: null, state: null, ...row, message: sorted(row.message) })),
    };
  });
  return core;
}
function dispatchRow(messageId = newMessageId(), agentId = 'backend-agent') {
  const message = buildMessage({
    messageId, taskId: WORK_ITEM_ID, contextId: 'story-1', role: 'client', parts: [buildTextPart('dispatch prompt')],
    metadata: { effectiveConfiguration: { agentId } },
  });
  return { messageId, direction: 'dispatch', metadata: message.metadata, message };
}
const submissionRow = (env, fields) => ({
  messageId: env.payload.message.messageId, direction: 'submission', state: env.payload.state, message: env.payload.message, ...fields,
});
const restarted = (reference, state, parts, artifacts) =>
  envelope({ contextId: 'story-1', referenceMessageId: reference, state, parts, artifacts });
const pullRequest = uri => buildArtifact({
  artifactId: newArtifactId(), taskId: WORK_ITEM_ID, name: 'pull-request', parts: [{ kind: 'file', file: { uri } }],
});

test('a restart loses no completed report: the comment, and the move to done', async (t) => {
  const world = subtaskWorld(t, { item: { project: PROJECT_NAME } });
  const dispatch = dispatchRow();
  coreTask(t, [dispatch]);
  await world.deliver(restarted(dispatch.messageId, 'completed', [buildTextPart('Nothing to change')]));
  assert.deepEqual(world.names(), ['appendComment', 'transitionStatus']);
  assert.match(world.effects[0].body, /^\[Backend Agent\] Nothing to change/);
  assert.equal(world.effects[1].status, 'done');
  assert.equal(taskStore.getTaskById(WORK_ITEM_ID).state, 'completed');
});

test('a restart loses no completed report with a pull request: the association is recorded', async (t) => {
  const world = subtaskWorld(t, { item: { project: PROJECT_NAME } });
  const dispatch = dispatchRow();
  coreTask(t, [dispatch]);
  await world.deliver(restarted(dispatch.messageId, 'completed', [buildTextPart('done')], [pullRequest('https://github.com/o/r/pull/7')]));
  assert.deepEqual(world.names(), ['attachArtifact', 'appendComment']);
  assert.equal(world.effects[0].reference, 'https://github.com/o/r/pull/7');
});

test('a restart loses no input-required, failed or create_subtask message', async (t) => {
  const cases = [
    ['input-required', [buildTextPart('which port?')], { command: 'transitionStatus', status: 'needs-clarification' }],
    ['failed', [buildTextPart('cannot build')], { command: 'transitionStatus', status: 'failed' }],
    ['working', [buildTextPart('Creating'), buildDataPart({
      operation: 'create_subtask', summary: 'Backend: the endpoint', description: 'full text', agentFieldValue: 'backend-agent',
    })], { command: 'materializeDecomposition' }],
  ];
  for (const [state, parts, expected] of cases) {
    taskStore._reset();
    const world = subtaskWorld(t, { item: { project: PROJECT_NAME, assignee_agent_id: 'refinement-agent' } });
    t.mock.method(redis, 'getClient', () => ({ ...SET_ONLY_CLIENT, async get() { return null; }, async set() { return 'OK'; } }));
    const dispatch = dispatchRow(undefined, 'refinement-agent');
    coreTask(t, [dispatch]);
    await handleA2ASubmission(restarted(dispatch.messageId, state, parts), PROJECT_NAME);
    const effect = world.effects.find(e => e.command === expected.command);
    assert.ok(effect, `${state}: ${expected.command}`);
    assert.equal(effect.status, expected.status, state);
    t.mock.restoreAll();
  }
});

test('after a restart a report is refused as unknown_task only when Core has no such item or no dispatch for it', async (t) => {
  const cases = {
    'no item': { item: null, rows: [dispatchRow()] },
    'no A2A record': { item: { id: WORK_ITEM_ID, project: PROJECT_NAME }, rows: null },
    'no dispatch': { item: { id: WORK_ITEM_ID, project: PROJECT_NAME }, rows: [] },
  };
  for (const [name, { item, rows }] of Object.entries(cases)) {
    taskStore._reset();
    const calls = mockCanonicalWrites(t);
    t.mock.method(canonicalWorkItems, 'getWorkItem', async () => item);
    coreTask(t, rows);
    const env = restarted(newMessageId(), 'completed', [buildTextPart('done')]);
    assert.equal(await handleA2ASubmission(env, PROJECT_NAME), null, name);
    assert.deepEqual([...calls], [], name);
    assert.deepEqual(calls.verdicts, [verdict(env, { verdict: 'refused', reason: 'unknown_task' })], name);
    t.mock.restoreAll();
  }
});

test('after a restart a failed read of Core raises, and the redelivered report is applied', async (t) => {
  for (const down of ['the item', 'the A2A record']) {
    taskStore._reset();
    const world = subtaskWorld(t, { item: { project: PROJECT_NAME } });
    const read = canonicalWorkItems.getWorkItem;
    const dispatch = dispatchRow();
    const core = coreTask(t, [dispatch]);
    const item = { down: down === 'the item' };
    core.down = !item.down;
    t.mock.method(canonicalWorkItems, 'getWorkItem', async (...args) => {
      if (item.down) throw new Error('core is unreachable');
      return read(...args);
    });
    const report = restarted(dispatch.messageId, 'completed', [buildTextPart('done')]);
    await assert.rejects(world.deliver(report), /core is unreachable/, down);
    assert.deepEqual(world.names(), [], down);
    item.down = core.down = false;
    await world.deliver(report);
    assert.deepEqual(world.names(), ['appendComment', 'transitionStatus'], down);
    t.mock.restoreAll();
  }
});

test('after a restart a report on another project\'s stream is refused as before', async (t) => {
  const calls = mockCanonicalWrites(t);
  t.mock.method(canonicalWorkItems, 'getWorkItem', async id => ({ id, project: 'hello-desktop', assignee_agent_id: 'backend-agent' }));
  const dispatch = dispatchRow();
  coreTask(t, [dispatch]);
  const env = restarted(dispatch.messageId, 'completed', [buildTextPart('done')]);
  assert.equal(await handleA2ASubmission(env, PROJECT_NAME), null);
  assert.deepEqual([...calls], []);
  assert.deepEqual(calls.verdicts, [verdict(env, { verdict: 'refused', reason: 'wrong_project' })]);
});

test('after a restart the reference may name any message Core holds; an unknown one raises', async (t) => {
  const world = subtaskWorld(t, { item: { project: PROJECT_NAME } });
  t.mock.method(redis, 'getClient', () => ({ async xRange() { return []; }, async sMembers() { return []; } }));
  const dispatch = dispatchRow();
  const note = restarted(dispatch.messageId, 'working', [buildTextPart('half way')]);
  const failed = restarted(dispatch.messageId, 'working', [buildTextPart('bad request')]);
  const dead = restarted(dispatch.messageId, 'working', [buildTextPart('never applied')]);
  const core = coreTask(t, [dispatch,
    submissionRow(failed, { verdict: 'applied', outcome: 'failed' }),
    submissionRow(dead, { verdict: 'refused', reason: 'dead_lettered' })]);
  const after = env => handleA2ASubmission(restarted(env.payload.message.messageId, 'completed', [buildTextPart('all done')]), PROJECT_NAME);

  await assert.rejects(after(failed), taskStore.A2ACausalDependencyFailedError);
  await assert.rejects(after(dead), taskStore.A2ACausalDependencyFailedError);
  await assert.rejects(after(note), taskStore.A2AReferenceError, 'Core has not archived it yet');
  core.rows.push(submissionRow(note, { verdict: 'applied', outcome: 'pending' }));
  await assert.rejects(after(note), taskStore.A2ACausalDependencyPendingError, 'its outcome is not in Core yet');
  core.down = true;
  await assert.rejects(after(note), taskStore.A2ACausalDependencyPendingError, 'a failed read of a held Task still defers');
  core.down = false;
  core.rows[3].outcome = 'succeeded';
  await after(note);
  assert.deepEqual(world.names(), ['appendComment', 'transitionStatus']);
});

test('after a restart and a new dispatch, a report of the earlier turn is accepted', async (t) => {
  const world = subtaskWorld(t, { item: { project: PROJECT_NAME } });
  const dispatch = dispatchRow();
  coreTask(t, [dispatch]);
  registerTask();
  await handleA2ASubmission(restarted(dispatch.messageId, 'completed', [buildTextPart('done')]), PROJECT_NAME);
  assert.deepEqual(world.names(), ['appendComment', 'transitionStatus']);
});

test('after a restart a finished Task stays finished, unless its newest dispatch is not in Core yet', async (t) => {
  const world = subtaskWorld(t, { item: { project: PROJECT_NAME } });
  t.mock.method(redis, 'getClient', () => ({ async xRange() { return []; }, async sMembers() { return []; } }));
  const dispatch = dispatchRow();
  const done = restarted(dispatch.messageId, 'completed', [buildTextPart('done')]);
  const core = coreTask(t, [dispatch, submissionRow(done, { verdict: 'applied', outcome: 'succeeded' })]);
  const late = await handleA2ASubmission(restarted(done.payload.message.messageId, 'working', [buildTextPart('late')]), PROJECT_NAME);
  assert.equal(late.alreadyFinished, 'completed');

  taskStore._reset();
  world.effects.length = 0;
  const second = dispatchRow();
  const report = restarted(second.messageId, 'completed', [buildTextPart('second turn')]);
  await assert.rejects(handleA2ASubmission(report, PROJECT_NAME), taskStore.A2AReferenceError);
  core.rows.push(second);
  await handleA2ASubmission(report, PROJECT_NAME);
  assert.deepEqual(world.names(), ['appendComment', 'transitionStatus']);
});

test('after a restart a report that was applied and not finished is applied once more, not refused', async (t) => {
  const world = subtaskWorld(t, { item: { project: PROJECT_NAME } });
  const dispatch = dispatchRow();
  const report = restarted(dispatch.messageId, 'completed', [buildTextPart('done')]);
  coreTask(t, [dispatch, submissionRow(report, { verdict: 'applied', outcome: 'pending' })]);
  await world.deliver(report);
  assert.deepEqual(world.names(), ['appendComment', 'transitionStatus']);
  assert.equal(taskStore.getTaskById(WORK_ITEM_ID).messages.length, 2);
});
