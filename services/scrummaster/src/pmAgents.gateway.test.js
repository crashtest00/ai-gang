'use strict';

// PM Agents through the gateway (REQ-03, REQ-12, REQ-14, REQ-15, REQ-17,
// REQ-19, REQ-24, REQ-25): each submission runs the real
// gateway.handleA2ASubmission, and what it sends Core is read off
// canonicalWorkItems.publishCommand. Core's reads, and Redis, are stubbed.
// One test at the end runs the real submit tool into the gateway through
// Redis, as gateway.test.js's own tool-to-gateway tests do.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createClient: createRedisClient } = require('redis');

const CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-agents-gateway-'));
const PROJECT = 'pm-world';
const PROJECTS_PATH = path.join(CONFIG_DIR, 'projects.json');
fs.writeFileSync(PROJECTS_PATH, JSON.stringify({
  projects: [{
    name: PROJECT,
    jiraProjectKey: 'PMW',
    agents: ['refinement-agent', 'backend-agent', 'frontend-agent', 'devops-agent',
      'pm-drafting-agent', 'pm-adjudicating-agent'],
  }],
}));
require('../test/support/agentDocs').useAgentDocs();
process.env.PROJECTS_CONFIG_PATH = PROJECTS_PATH;
process.env.MEMORY_API_URL = '';

const redis = require('./redis');
const canonicalWorkItems = require('./canonicalWorkItems');
// Core's A2A archive holds no earlier record for any Task here, so no dispatch
// compares versions (Agent Definitions REQ-07); a test that needs one mocks it.
canonicalWorkItems.getA2ATask = async () => null;
const taskStore = require('./a2a/taskStore');
const { newMessageId } = require('./a2a/ids');
const { buildTextPart, buildDataPart, buildMessage, buildTask, buildArtifact } = require('./a2a/parts');
const { fromStreamFields } = require('./envelope');
const { _handleA2ASubmission: handleA2ASubmission } = require('./gateway');

test.after(() => fs.rmSync(CONFIG_DIR, { recursive: true, force: true }));

const WORK_ITEM_ID = 'wi-pm-7';
const CONTEXT_ID = 'ctx-pm-7';
const DISPATCH_MESSAGE_ID = 'dispatch-msg-pm-7';
const SESSION = 'sess-0001';

// The A2A Task as dispatch registered it. `firstAgentId` is the agent it was
// first dispatched to; the gateway reads the CURRENT agent from Core instead.
function registerTask(firstAgentId) {
  taskStore._reset();
  const message = buildMessage({
    messageId: DISPATCH_MESSAGE_ID, taskId: WORK_ITEM_ID, contextId: CONTEXT_ID, role: 'client',
    parts: [buildTextPart('dispatch prompt')],
  });
  taskStore.register(buildTask({
    id: WORK_ITEM_ID,
    contextId: CONTEXT_ID,
    status: { state: 'submitted', timestamp: new Date().toISOString(), message },
    metadata: { jiraProjectKey: 'PMW', projectName: PROJECT, agentId: firstAgentId },
  }));
}

function envelope({ state = 'working', parts, sessionId = SESSION, artifacts, envelopeId = newMessageId(), messageId = newMessageId() }) {
  return {
    schemaVersion: '1',
    messageId: envelopeId,
    kind: 'gateway_operation',
    project: PROJECT,
    taskId: WORK_ITEM_ID,
    contextId: CONTEXT_ID,
    createdAt: new Date().toISOString(),
    payload: {
      state,
      message: buildMessage({
        messageId, taskId: WORK_ITEM_ID, contextId: CONTEXT_ID, role: 'agent', parts,
        referenceMessageId: DISPATCH_MESSAGE_ID,
        metadata: sessionId === null ? undefined : { sessionId },
      }),
      ...(artifacts ? { artifacts } : {}),
    },
  };
}

const op = (data, text) => [...(text === undefined ? [] : [buildTextPart(text)]), buildDataPart(data)];

function fakeRedisClient() {
  const keys = new Map();
  const sets = new Map();
  const ends = new Map();
  let seconds = 0;
  return {
    keys,
    sets,
    // Time passes: a set whose life has ended is gone.
    pass(more) {
      seconds += more;
      for (const [key, end] of ends) if (end <= seconds) { sets.delete(key); ends.delete(key); }
    },
    async set(key, value, opts = {}) {
      if (opts.NX && keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    },
    async get(key) { return keys.has(key) ? keys.get(key) : null; },
    async sAdd(key, member) {
      if (!sets.has(key)) sets.set(key, new Set());
      sets.get(key).add(member);
      return 1;
    },
    async expire(key, life) { ends.set(key, seconds + life); return true; },
    async sMembers(key) { return [...(sets.get(key) || [])]; },
  };
}

// `assignee` is the work item's current agent assignee as Core reports it.
// `children` is what Core's list read by parentId returns. `others` are other
// work items the gateway may read (a record task's open decision).
function harness(t, { assignee = 'pm-drafting-agent', type = 'task', status = 'in-progress', children = [], links = [], others = {}, readFails = false, fakeRedis = fakeRedisClient() } = {}) {
  const out = { commands: [], verdicts: [], redis: fakeRedis, children, status };
  t.mock.method(redis, 'getClient', () => fakeRedis);
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload, opts) => {
    if (payload.command === 'recordA2AVerdict') out.verdicts.push(payload);
    else out.commands.push({ project, payload, opts });
    return { deduped: false };
  });
  t.mock.method(canonicalWorkItems, 'getWorkItem', async (id) => {
    if (readFails) throw new Error('core is unreachable');
    if (id === WORK_ITEM_ID) {
      return { id, project: PROJECT, type, status: out.status, assignee_agent_id: assignee, links, comments: [], history: [] };
    }
    return others[id] || null;
  });
  t.mock.method(canonicalWorkItems, 'listChildren', async () => out.children);
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  return out;
}

const commandsOf = (out, name) => out.commands.filter(c => c.payload.command === name);

// ---------------------------------------------------------------------------
// REQ-19 — every write names the agent and its session
// ---------------------------------------------------------------------------

test('REQ-19: a PM Agent comment names <agentId>:<sessionId> as actor, author and comment header', async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t);
  await handleA2ASubmission(envelope({ parts: op({ operation: 'comment' }, 'drafted section 3') }), PROJECT);
  const [comment] = commandsOf(out, 'appendComment');
  assert.equal(comment.payload.actor, `pm-drafting-agent:${SESSION}`);
  assert.equal(comment.payload.author, `pm-drafting-agent:${SESSION}`);
  assert.match(comment.payload.body, new RegExp(`^\\[pm-drafting-agent:${SESSION}\\] drafted section 3`));
});

test('REQ-19: a PM Agent status change names <agentId>:<sessionId>', async (t) => {
  registerTask('pm-adjudicating-agent');
  const out = harness(t, { assignee: 'pm-adjudicating-agent' });
  await handleA2ASubmission(envelope({ state: 'input-required', parts: [buildTextPart('which port?')] }), PROJECT);
  const [transition] = commandsOf(out, 'transitionStatus');
  assert.deepEqual([transition.payload.status, transition.payload.actor], ['needs-clarification', `pm-adjudicating-agent:${SESSION}`]);
  assert.equal(commandsOf(out, 'appendComment')[0].payload.actor, `pm-adjudicating-agent:${SESSION}`);
});

test('REQ-19: an item first dispatched to refinement-agent, then reassigned to pm-drafting-agent, writes as pm-drafting-agent:<sessionId>', async (t) => {
  registerTask('refinement-agent');
  const out = harness(t, { assignee: 'pm-drafting-agent' });
  await handleA2ASubmission(envelope({ parts: op({ operation: 'comment' }, 'note') }), PROJECT);
  assert.equal(commandsOf(out, 'appendComment')[0].payload.actor, `pm-drafting-agent:${SESSION}`);
});

test('REQ-19: a PM Agent task whose message carries no usable session id is refused, and nothing is written', async (t) => {
  for (const sessionId of [null, '', 'has space', 'a:b', 'x]y']) {
    registerTask('pm-drafting-agent');
    const out = harness(t);
    const env = envelope({ parts: op({ operation: 'comment' }, 'note'), sessionId });
    assert.equal(await handleA2ASubmission(env, PROJECT), null, `session id ${JSON.stringify(sessionId)}`);
    assert.deepEqual(out.commands, [], `nothing is written for session id ${JSON.stringify(sessionId)}`);
    assert.deepEqual(out.verdicts.map(v => [v.verdict, v.reason]), [['refused', 'invalid']]);
    t.mock.restoreAll();
  }
});

test('REQ-19: an agent that is not a PM Agent still writes under its display name, with or without a session id', async (t) => {
  registerTask('backend-agent');
  const out = harness(t, { assignee: 'backend-agent' });
  await handleA2ASubmission(envelope({ parts: op({ operation: 'comment' }, 'note'), sessionId: null }), PROJECT);
  const [comment] = commandsOf(out, 'appendComment');
  assert.doesNotMatch(comment.payload.actor, /:/);
  assert.doesNotMatch(comment.payload.actor, /pm-/);
});

test('REQ-19: when Core cannot be read for a Task first dispatched to a PM Agent, the submission raises so the entry is retried', async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t, { readFails: true });
  await assert.rejects(handleA2ASubmission(envelope({ parts: op({ operation: 'comment' }, 'note') }), PROJECT), /core is unreachable/);
  assert.deepEqual(out.commands, []);
});

// ---------------------------------------------------------------------------
// REQ-03 — create_subtask's actor is the current agent assignee; Core decides
// ---------------------------------------------------------------------------

function subtask(agent) {
  return op({ operation: 'create_subtask', summary: 'Settle: which store?', description: 'Question key: k-1', agentFieldValue: agent });
}

test('REQ-03: a drafting task\'s create_subtask naming pm-adjudicating-agent is forwarded with the PM actor', async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t);
  await handleA2ASubmission(envelope({ parts: subtask('pm-adjudicating-agent') }), PROJECT);
  const [materialize] = commandsOf(out, 'materializeDecomposition');
  assert.equal(materialize.payload.actor, `pm-drafting-agent:${SESSION}`);
  assert.equal(materialize.payload.message.subtasks[0].agent, 'pm-adjudicating-agent');
});

test('REQ-03: a Refinement Agent batch naming a PM Agent is forwarded unchecked, actor refinement-agent, for Core to reject', async (t) => {
  registerTask('refinement-agent');
  const out = harness(t, { assignee: 'refinement-agent' });
  await handleA2ASubmission(envelope({ parts: subtask('pm-drafting-agent'), sessionId: null }), PROJECT);
  const [materialize] = commandsOf(out, 'materializeDecomposition');
  assert.equal(materialize.payload.actor, 'refinement-agent');
  assert.equal(materialize.payload.message.subtasks[0].agent, 'pm-drafting-agent');
  assert.equal(commandsOf(out, 'appendComment').length, 0, 'the gateway writes no rejection report of its own');
});

test('REQ-03: reassigned refinement-agent -> pm-drafting-agent, its create_subtask is sent as the PM Agent; the reverse as refinement-agent', async (t) => {
  registerTask('refinement-agent');
  let out = harness(t, { assignee: 'pm-drafting-agent' });
  await handleA2ASubmission(envelope({ parts: subtask('pm-adjudicating-agent') }), PROJECT);
  assert.equal(commandsOf(out, 'materializeDecomposition')[0].payload.actor, `pm-drafting-agent:${SESSION}`);
  t.mock.restoreAll();

  registerTask('pm-drafting-agent');
  out = harness(t, { assignee: 'refinement-agent' });
  await handleA2ASubmission(envelope({ parts: subtask('pm-drafting-agent') }), PROJECT);
  assert.equal(commandsOf(out, 'materializeDecomposition')[0].payload.actor, 'refinement-agent');
});

test('REQ-03: when the current assignee cannot be read, a non-PM Task\'s create_subtask is sent with no actor', async (t) => {
  registerTask('backend-agent');
  const out = harness(t, { readFails: true });
  await handleA2ASubmission(envelope({ parts: subtask('frontend-agent'), sessionId: null }), PROJECT);
  const [materialize] = commandsOf(out, 'materializeDecomposition');
  assert.equal('actor' in materialize.payload, false);
});

test('REQ-03: the gateway calls no validateAssignment and writes no rejection report of its own', () => {
  const source = fs.readFileSync(path.join(__dirname, 'gateway.js'), 'utf8');
  assert.doesNotMatch(source, /validateAssignment/);
  assert.doesNotMatch(source, /reportAssignmentRejection|reportAgentRejection/);
});

// ---------------------------------------------------------------------------
// REQ-24 — a PM Agent task that reports `completed` moves to `done`
// ---------------------------------------------------------------------------

function completed(extra = {}) {
  return envelope({ state: 'completed', parts: [buildTextPart('PRD drafted')], ...extra });
}

test('REQ-24: a PM Agent task with no child that reports completed moves to done, named by <agentId>:<sessionId>', async (t) => {
  for (const agent of ['pm-drafting-agent', 'pm-adjudicating-agent']) {
    registerTask(agent);
    const out = harness(t, { assignee: agent });
    const env = completed();
    await handleA2ASubmission(env, PROJECT);
    const transitions = commandsOf(out, 'transitionStatus');
    assert.equal(transitions.length, 1);
    assert.deepEqual(transitions[0].payload, { command: 'transitionStatus', actor: `${agent}:${SESSION}`, workItemId: WORK_ITEM_ID, status: 'done' });
    assert.deepEqual(transitions[0].opts, { dedupeKey: `${env.messageId}:pm-completed-done` });
    assert.match(commandsOf(out, 'appendComment')[0].payload.body, /PRD drafted/);
    t.mock.restoreAll();
  }
});

test('REQ-24: a redelivered completed report sends the same keyed transition, which Core applies once', async (t) => {
  const env = completed();
  const keys = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // A restarted ScrumMaster rebuilds the Task; the gateway entry is the same.
    registerTask('pm-drafting-agent');
    const out = harness(t);
    await handleA2ASubmission(env, PROJECT);
    keys.push(...commandsOf(out, 'transitionStatus').map(c => c.opts.dedupeKey));
    t.mock.restoreAll();
  }
  assert.deepEqual(keys, [`${env.messageId}:pm-completed-done`, `${env.messageId}:pm-completed-done`]);
});

test('REQ-24: a PM Agent task with a child that is not done stays as it is', async (t) => {
  for (const status of ['in-progress', 'proposed', 'cancelled', 'needs-clarification']) {
    registerTask('pm-drafting-agent');
    const out = harness(t, { children: [{ id: 'c-1', status: 'done' }, { id: 'c-2', status }] });
    await handleA2ASubmission(completed(), PROJECT);
    assert.equal(commandsOf(out, 'transitionStatus').length, 0, `a child at ${status} holds the task open`);
    t.mock.restoreAll();
  }
});

test("SC REQ-04: a PM Agent's own completed item of type story gets the comment and no move", async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t, { type: 'story', children: [{ id: 'c-1', status: 'done' }] });
  await handleA2ASubmission(completed(), PROJECT);
  assert.match(commandsOf(out, 'appendComment')[0].payload.body, /PRD drafted/);
  assert.equal(commandsOf(out, 'transitionStatus').length, 0, 'only a person moves a story to done');
});

test('REQ-24: a requested subtask Core has not created yet holds the task open; all children done closes it', async (t) => {
  registerTask('pm-drafting-agent');
  const fakeRedis = fakeRedisClient();
  let out = harness(t, { fakeRedis });
  await handleA2ASubmission(envelope({ parts: subtask('pm-adjudicating-agent') }), PROJECT);
  const subtaskId = commandsOf(out, 'materializeDecomposition')[0].payload.message.subtasks[0].id;
  assert.deepEqual([...fakeRedis.sets.get(`vertair:gateway:task-subtasks:${WORK_ITEM_ID}`)], [subtaskId]);

  // Core has not applied the create_subtask yet: the list has no such child.
  await assert.rejects(handleA2ASubmission(completed(), PROJECT), { retryWithoutAttempt: true });
  assert.equal(commandsOf(out, 'transitionStatus').length, 0);
  t.mock.restoreAll();

  // A later completed report, once the child exists and is done.
  registerTask('pm-drafting-agent');
  out = harness(t, { fakeRedis, children: [{ id: subtaskId, status: 'done' }] });
  await handleA2ASubmission(completed(), PROJECT);
  assert.deepEqual(commandsOf(out, 'transitionStatus').map(c => c.payload.status), ['done']);
});

test('REQ-24, SC REQ-13: a requested subtask that Core refused keeps the task open for 25 minutes, and the report then closes it', async (t) => {
  registerTask('pm-drafting-agent');
  const fakeRedis = fakeRedisClient();
  const out = harness(t, { fakeRedis, children: [{ id: 'c-1', status: 'done' }] });
  await handleA2ASubmission(envelope({ parts: subtask('pm-adjudicating-agent') }), PROJECT);
  const report = completed();
  for (const minutes of [0, 12, 12]) {
    fakeRedis.pass(minutes * 60);
    await assert.rejects(handleA2ASubmission(report, PROJECT), { retryWithoutAttempt: true });
    assert.equal(commandsOf(out, 'transitionStatus').length, 0);
  }
  fakeRedis.pass(2 * 60);
  await handleA2ASubmission(report, PROJECT);
  assert.deepEqual(commandsOf(out, 'transitionStatus').map(c => c.payload.status), ['done']);
  const sources = new Set(commandsOf(out, 'appendComment').map(c => c.payload.sourceMessageId));
  assert.equal(sources.size, 1, 'Core stores the comment once');
});

test('REQ-24: a report that waited leaves a task that a person has cancelled', async (t) => {
  registerTask('pm-drafting-agent');
  const fakeRedis = fakeRedisClient();
  const out = harness(t, { fakeRedis });
  await handleA2ASubmission(envelope({ parts: subtask('pm-adjudicating-agent') }), PROJECT);
  const report = completed();
  await assert.rejects(handleA2ASubmission(report, PROJECT), { retryWithoutAttempt: true });
  out.status = 'cancelled';
  fakeRedis.pass(26 * 60);
  await handleA2ASubmission(report, PROJECT);
  assert.equal(commandsOf(out, 'transitionStatus').length, 0);
});

test('REQ-24: a subtask Core created keeps the task open after the recorded id has expired', async (t) => {
  registerTask('pm-drafting-agent');
  const fakeRedis = fakeRedisClient();
  const out = harness(t, { fakeRedis });
  await handleA2ASubmission(envelope({ parts: subtask('pm-adjudicating-agent') }), PROJECT);
  out.children = [{ id: commandsOf(out, 'materializeDecomposition')[0].payload.message.subtasks[0].id, status: 'in-progress' }];
  fakeRedis.pass(24 * 60 * 60);
  await handleA2ASubmission(completed(), PROJECT);
  assert.equal(commandsOf(out, 'transitionStatus').length, 0);
});

test('REQ-24: a PM Agent task reporting completed with a pull-request artifact keeps its status and gets the PR comment', async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t);
  const artifact = buildArtifact({
    artifactId: 'pr-art-1', taskId: WORK_ITEM_ID, name: 'pull-request',
    parts: [{ kind: 'file', file: { name: 'pull-request', mimeType: 'text/uri-list', uri: 'https://example.test/pr/1' } }],
  });
  await handleA2ASubmission(completed({ artifacts: [artifact] }), PROJECT);
  assert.equal(commandsOf(out, 'transitionStatus').length, 0);
  assert.match(commandsOf(out, 'appendComment')[0].payload.body, /PR opened and ready for review: https:\/\/example\.test\/pr\/1/);
});

test('REQ-24: an agent that is not a PM Agent reporting completed keeps its status, and its comment is posted', async (t) => {
  registerTask('backend-agent');
  const out = harness(t, { assignee: 'backend-agent' });
  await handleA2ASubmission(completed({ sessionId: null }), PROJECT);
  assert.equal(commandsOf(out, 'transitionStatus').length, 0);
  assert.match(commandsOf(out, 'appendComment')[0].payload.body, /PRD drafted/);
});

test('REQ-24: a pm-drafting-agent item reassigned to an agent that is not a PM Agent makes no transition on completed', async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t, { assignee: 'backend-agent' });
  await handleA2ASubmission(completed(), PROJECT);
  assert.equal(commandsOf(out, 'transitionStatus').length, 0);
});

// ---------------------------------------------------------------------------
// The operations PM Agents adds (REQ-12, REQ-14, REQ-15, REQ-17, REQ-25) and v8.2's create_link
// ---------------------------------------------------------------------------

const PM_OPERATIONS = {
  create_work_item: op({ operation: 'create_work_item', type: 'urn:vertair:ontology:lifecycleStep2', parentId: 'v-1', displayName: '2 Draft the PRD', status: 'proposed' }),
  add_artifact_link: op({ operation: 'add_artifact_link', workItemId: 'step-2', artifactId: 'art-9' }),
  create_person_task: op({ operation: 'create_person_task', assigneeUser: 'owner', parentId: 'step-2', displayName: 'Which port?', description: 'Question key: k-2' }),
  record_decision: op({ operation: 'record_decision', record: { id: 'd-1', question: 'q' } }),
  update_open_decision: op({ operation: 'update_open_decision' }, 'Recorded.'),
  create_link: op({ operation: 'create_link', fromWorkItemId: 'check-1', toWorkItemId: 'pass-1', linkType: 'blocks' }),
};

test('REQ-25: each PM operation from an agent that is not a PM Agent creates nothing, and the comment lists every supported operation', async (t) => {
  for (const [name, parts] of Object.entries(PM_OPERATIONS)) {
    registerTask('backend-agent');
    const out = harness(t, { assignee: 'backend-agent' });
    assert.equal(await handleA2ASubmission(envelope({ parts, sessionId: null }), PROJECT), null);
    assert.deepEqual(out.commands.map(c => c.payload.command), ['transitionStatus', 'appendComment'], name);
    assert.equal(out.commands[0].payload.status, 'needs-clarification');
    const body = out.commands[1].payload.body;
    assert.match(body, new RegExp(`Cannot carry out the requested operation "${name}"`));
    assert.match(body, /Supported operations are comment, reassign, create_subtask, create_work_item, add_artifact_link, create_person_task, record_decision, update_open_decision and create_link \(the last six from a PM Agent task only\)\./);
    t.mock.restoreAll();
  }
});

test('REQ-25: create_work_item from a PM Agent task creates the item as the agent, keyed so a redelivery creates one', async (t) => {
  const env = envelope({
    parts: op({
      operation: 'create_work_item', type: 'task', parentId: 'step-2', displayName: 'Draft the PRD',
      description: 'Major-version PRD, folder prds/v9', status: 'ready', agentFieldValue: 'pm-drafting-agent',
    }),
  });
  const fakeRedis = fakeRedisClient();
  const sent = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    registerTask('pm-drafting-agent');
    const out = harness(t, { fakeRedis });
    const outcome = await handleA2ASubmission(env, PROJECT);
    const [create] = commandsOf(out, 'create');
    assert.deepEqual(outcome, { workItemId: create.payload.input.id });
    sent.push(create);
    t.mock.restoreAll();
  }
  const [first, second] = sent;
  assert.deepEqual(first.payload, {
    command: 'create', actor: `pm-drafting-agent:${SESSION}`,
    input: {
      id: first.payload.input.id, project: PROJECT, type: 'task', parentId: 'step-2', displayName: 'Draft the PRD',
      description: 'Major-version PRD, folder prds/v9', status: 'ready', assigneeAgentId: 'pm-drafting-agent',
    },
  });
  assert.match(first.payload.input.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(second.payload, first.payload, 'the redelivery sends the same id');
  assert.deepEqual(first.opts, { dedupeKey: `${env.messageId}:create` });
  assert.deepEqual(second.opts, first.opts);
});

test('REQ-25: create_work_item for a step item sends no assignee', async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t);
  await handleA2ASubmission(envelope({ parts: PM_OPERATIONS.create_work_item }), PROJECT);
  const { input } = commandsOf(out, 'create')[0].payload;
  assert.equal(input.type, 'urn:vertair:ontology:lifecycleStep2');
  assert.equal(input.status, 'proposed');
  assert.equal('assigneeAgentId' in input, false);
  assert.equal(input.description, '');
});

test('REQ-25: add_artifact_link from a PM Agent task links the document, keyed on the message', async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t);
  const env = envelope({ parts: PM_OPERATIONS.add_artifact_link });
  await handleA2ASubmission(env, PROJECT);
  const [link] = commandsOf(out, 'addArtifactLink');
  assert.deepEqual(link.payload, { command: 'addArtifactLink', actor: `pm-drafting-agent:${SESSION}`, workItemId: 'step-2', artifactId: 'art-9' });
  assert.deepEqual(link.opts, { dedupeKey: `${env.messageId}:add-artifact-link` });
});

test('REQ-12, REQ-17: create_person_task with a record task creates the open decision, its proposed record task and the records link', async (t) => {
  registerTask('pm-adjudicating-agent');
  const out = harness(t, { assignee: 'pm-adjudicating-agent' });
  const description = 'Question key: k-1\n### Decision 1: Which store?';
  const env = envelope({
    parts: op({
      operation: 'create_person_task', assigneeUser: 'owner', parentId: 'step-2', displayName: 'Decide the store',
      description, artifactId: 'art-9', recordTaskDescription: 'Question key: k-1',
    }),
  });
  const outcome = await handleA2ASubmission(env, PROJECT);
  const actor = `pm-adjudicating-agent:${SESSION}`;
  assert.deepEqual(out.commands.map(c => c.payload.command), ['create', 'create', 'createLink']);
  const [person, record, link] = out.commands;
  assert.deepEqual(person.payload, {
    command: 'create', actor,
    input: {
      id: outcome.personTaskId, project: PROJECT, type: 'task', parentId: 'step-2', displayName: 'Decide the store',
      description, status: 'ready', assigneeUser: 'owner', artifactLinks: ['art-9'],
    },
  });
  assert.deepEqual(record.payload, {
    command: 'create', actor,
    input: {
      id: outcome.recordTaskId, project: PROJECT, type: 'task', parentId: 'step-2',
      displayName: 'Record the answer: Decide the store', description: 'Question key: k-1',
      status: 'proposed', assigneeAgentId: 'pm-adjudicating-agent',
    },
  });
  assert.deepEqual(link.payload, {
    command: 'createLink', actor, fromWorkItemId: outcome.recordTaskId, toWorkItemId: outcome.personTaskId, linkType: 'records',
  });
  assert.deepEqual(out.commands.map(c => c.opts.dedupeKey), [
    `${env.messageId}:create-person-task`, `${env.messageId}:create-record-task`, `${env.messageId}:records-link`,
  ]);
});

test('REQ-14: create_person_task without a record task creates only the person\'s task', async (t) => {
  registerTask('pm-adjudicating-agent');
  const out = harness(t, { assignee: 'pm-adjudicating-agent' });
  const outcome = await handleA2ASubmission(envelope({ parts: PM_OPERATIONS.create_person_task }), PROJECT);
  assert.deepEqual(out.commands.map(c => c.payload.command), ['create']);
  assert.deepEqual(Object.keys(outcome), ['personTaskId']);
  assert.equal(out.commands[0].payload.input.assigneeUser, 'owner');
  assert.equal('artifactLinks' in out.commands[0].payload.input, false);
});

test('REQ-12: a redelivered create_person_task sends the same ids', async (t) => {
  const env = envelope({ parts: op({ operation: 'create_person_task', assigneeUser: 'owner', parentId: 'p', displayName: 'D', description: 'd', recordTaskDescription: 'r' }) });
  const fakeRedis = fakeRedisClient();
  const runs = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    registerTask('pm-adjudicating-agent');
    const out = harness(t, { assignee: 'pm-adjudicating-agent', fakeRedis });
    await handleA2ASubmission(env, PROJECT);
    runs.push(out.commands.map(c => [c.payload, c.opts]));
    t.mock.restoreAll();
  }
  assert.deepEqual(runs[1], runs[0]);
});

test('REQ-15: record_decision forwards the decision record\'s fields as one recordDecision command, actor the PM Agent', async (t) => {
  registerTask('pm-adjudicating-agent');
  const out = harness(t, { assignee: 'pm-adjudicating-agent' });
  const record = {
    id: 'd-1', question: 'Which store?', background: 'b', premises: [], options: [{ number: 1 }, { number: 2 }],
    menuPick: 1, chosen: 2, reason: 'no reason given', decidedBy: 'owner', decidedAt: '2026-12-21T10:00:00+00:00',
    sources: [], supersedes: null, workItemIds: ['wi-1'], notAField: 'dropped', actor: 'spoofed',
  };
  const env = envelope({ parts: op({ operation: 'record_decision', record }) });
  const outcome = await handleA2ASubmission(env, PROJECT);
  assert.deepEqual(outcome, { decisionRecordId: 'd-1' });
  const [command] = commandsOf(out, 'recordDecision');
  const { notAField, actor, ...forwarded } = record;
  assert.deepEqual(command.payload, { command: 'recordDecision', actor: `pm-adjudicating-agent:${SESSION}`, ...forwarded });
  assert.deepEqual(command.opts, { dedupeKey: `${env.messageId}:record-decision` });
});

test('REQ-17: update_open_decision comments on the open decision its records link names and, with close, moves it to done', async (t) => {
  registerTask('pm-adjudicating-agent');
  const out = harness(t, {
    assignee: 'pm-adjudicating-agent',
    links: [{ from_work_item_id: WORK_ITEM_ID, to_work_item_id: 'decision-1', link_type: 'records' }],
  });
  const env = envelope({ parts: op({ operation: 'update_open_decision', close: true }, 'Recorded as decision d-1.') });
  const outcome = await handleA2ASubmission(env, PROJECT);
  assert.deepEqual(outcome, { openDecisionId: 'decision-1', closed: true });
  const actor = `pm-adjudicating-agent:${SESSION}`;
  const [comment] = commandsOf(out, 'appendComment');
  assert.equal(comment.payload.workItemId, 'decision-1');
  assert.equal(comment.payload.actor, actor);
  assert.equal(comment.payload.body, `[${actor}] Recorded as decision d-1.\nTicket: decision-1`);
  assert.equal(comment.payload.sourceMessageId, env.messageId);
  const [close] = commandsOf(out, 'transitionStatus');
  assert.deepEqual(close.payload, { command: 'transitionStatus', actor, workItemId: 'decision-1', status: 'done' });
  assert.deepEqual(close.opts, { dedupeKey: `${env.messageId}:close-open-decision` });
});

test('REQ-15: update_open_decision without close comments and leaves the open decision open', async (t) => {
  registerTask('pm-adjudicating-agent');
  const out = harness(t, {
    assignee: 'pm-adjudicating-agent',
    links: [{ from_work_item_id: WORK_ITEM_ID, to_work_item_id: 'decision-1', link_type: 'records' }],
  });
  await handleA2ASubmission(envelope({ parts: op({ operation: 'update_open_decision' }, 'Re-presented as decision-2.') }), PROJECT);
  assert.equal(commandsOf(out, 'appendComment').length, 1);
  assert.equal(commandsOf(out, 'transitionStatus').length, 0);
});

test('PM operations missing what their handler needs are reported on the task, which is flagged, and create nothing', async (t) => {
  const cases = [
    [op({ operation: 'create_work_item', parentId: 'p', displayName: 'x', status: 'ready' }), /Cannot create_work_item — the request is missing type\./],
    [op({ operation: 'create_work_item', type: 'task', parentId: 'p', displayName: 'x', status: 'done' }), /missing a status of "proposed", "ready" or "waiting-on-dependency"/],
    [op({ operation: 'add_artifact_link', workItemId: 'p' }), /Cannot add_artifact_link — the request is missing artifactId\./],
    [op({ operation: 'create_person_task', parentId: 'p', displayName: 'x', description: 'd' }), /Cannot create_person_task — the request is missing assigneeUser\./],
    [op({ operation: 'record_decision', record: [1] }), /Cannot record_decision — the request is missing a record object\./],
    [op({ operation: 'update_open_decision' }), /Cannot update_open_decision — the request is missing the comment text\./],
    [op({ operation: 'update_open_decision' }, 'x'), /missing a "records" link from this task to an open decision/],
  ];
  for (const [parts, expected] of cases) {
    registerTask('pm-adjudicating-agent');
    const out = harness(t, { assignee: 'pm-adjudicating-agent' });
    assert.equal(await handleA2ASubmission(envelope({ parts }), PROJECT), null);
    assert.deepEqual(out.commands.map(c => c.payload.command), ['transitionStatus', 'appendComment']);
    assert.equal(out.commands[0].payload.status, 'needs-clarification');
    assert.match(out.commands[1].payload.body, expected);
    t.mock.restoreAll();
  }
});

// ---------------------------------------------------------------------------
// The submit tool into the gateway: the session id the tool writes is the
// one the PM actor names (REQ-19, REQ-20), and each operation the tool sends
// is the one the gateway reads.
// ---------------------------------------------------------------------------

const CONSTRUCTOR_PATH = path.join(__dirname, '../../../setup/commons/tools/a2a-submit.js');
const TEST_REDIS = {
  host: process.env.REDIS_TEST_HOST || 'localhost',
  port: process.env.REDIS_TEST_PORT || '16399',
};

async function submitThroughTool(args) {
  const stream = `vertair:gateway:${PROJECT}`;
  const dispatchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-agents-tool-'));
  fs.mkdirSync(path.join(dispatchDir, 'state'));
  const env = {
    ...process.env,
    PROJECT_NAME: PROJECT,
    REDIS_HOST: TEST_REDIS.host,
    REDIS_PORT: TEST_REDIS.port,
    A2A_TASK_ID: WORK_ITEM_ID,
    A2A_CONTEXT_ID: CONTEXT_ID,
    A2A_LAST_MESSAGE_ID: DISPATCH_MESSAGE_ID,
    VERTAIR_COMMONS_DIR: path.join(dispatchDir, 'commons'),
    CLAUDE_CODE_SESSION_ID: 'tool-session-1',
    NODE_PATH: path.join(__dirname, '../node_modules'),
  };
  const client = createRedisClient({ url: `redis://${TEST_REDIS.host}:${TEST_REDIS.port}` });
  await client.connect();
  try {
    await client.del(stream);
    const run = await new Promise(resolve => {
      execFile(process.execPath, [CONSTRUCTOR_PATH, ...args], { env }, (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stdout, stderr }));
    });
    assert.equal(run.code, 0, `the tool must publish: ${run.stderr}`);
    const entries = await client.xRange(stream, '-', '+');
    assert.equal(entries.length, 1);
    await client.del(stream);
    return fromStreamFields(entries[0].message);
  } finally {
    await client.quit().catch(() => {});
    fs.rmSync(dispatchDir, { recursive: true, force: true });
  }
}

test('tool to gateway: create-person-task and record-decision from the submit tool are carried out as the PM Agent and its session', async (t) => {
  registerTask('pm-adjudicating-agent');
  const personEnvelope = await submitThroughTool([
    'create-person-task', '--user', 'owner', '--parent', 'step-2', '--display-name', 'Decide the store',
    '--description', 'Question key: k-1', '--record-task-description', 'Question key: k-1', '--artifact', 'art-9',
  ]);
  const decisionEnvelope = await submitThroughTool(['record-decision', '--record', JSON.stringify({ id: 'd-7', question: 'q', chosen: 2 })]);
  const workEnvelope = await submitThroughTool(['create-work-item', '--type', 'task', '--parent', 'step-2', '--display-name', 'Draft', '--status', 'ready', '--agent', 'pm-drafting-agent']);
  const linkEnvelope = await submitThroughTool(['add-artifact-link', '--work-item', 'step-2', '--artifact', 'art-9']);

  const out = harness(t, {
    assignee: 'pm-adjudicating-agent',
    links: [{ from_work_item_id: WORK_ITEM_ID, to_work_item_id: 'decision-1', link_type: 'records' }],
  });
  for (const env of [personEnvelope, decisionEnvelope, workEnvelope, linkEnvelope]) {
    assert.notEqual(await handleA2ASubmission(env, PROJECT), null);
  }
  const updateEnvelope = await submitThroughTool(['update-open-decision', '--text', 'Recorded.', '--close', 'true']);
  assert.notEqual(await handleA2ASubmission(updateEnvelope, PROJECT), null);

  const actor = 'pm-adjudicating-agent:tool-session-1';
  assert.deepEqual(out.commands.map(c => [c.payload.command, c.payload.actor]), [
    ['create', actor], ['create', actor], ['createLink', actor],
    ['recordDecision', actor],
    ['create', actor],
    ['addArtifactLink', actor],
    ['appendComment', actor], ['transitionStatus', actor],
  ]);
  assert.equal(out.commands[0].payload.input.assigneeUser, 'owner');
  assert.deepEqual(out.commands[0].payload.input.artifactLinks, ['art-9']);
  assert.equal(out.commands[3].payload.id, 'd-7');
  assert.equal(out.commands[3].payload.chosen, 2);
  assert.equal(out.commands[4].payload.input.assigneeAgentId, 'pm-drafting-agent');
  assert.equal(out.commands[7].payload.workItemId, 'decision-1');
});

// ---------------------------------------------------------------------------
// v8.2 gateway widening: Story Foundry REQ-01, REQ-05, REQ-07 (E6) and Shovel
// Ready Audit Story REQ-01 (Escalation 10)
// ---------------------------------------------------------------------------

const STORY_DETAIL = {
  behavior: 'b', acceptanceCriteria: 'a', constraints: 'c', edgeCases: 'e', outOfScope: 'o',
};

test('Story Foundry REQ-05, REQ-07: a story\'s create carries storyDetail, specificationLink and refinement-agent, with no parentId', async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t);
  const env = envelope({
    parts: op({
      operation: 'create_work_item', type: 'story', displayName: 'REQ-04 Requirement resolution', status: 'proposed',
      agentFieldValue: 'refinement-agent', storyDetail: { ...STORY_DETAIL, notAField: 'dropped' },
      specificationLink: { artifactId: 'art-spec', requirementId: 'REQ-04', extra: 'dropped' },
    }),
  });
  const outcome = await handleA2ASubmission(env, PROJECT);
  const [create] = commandsOf(out, 'create');
  assert.deepEqual(outcome, { workItemId: create.payload.input.id });
  assert.deepEqual(create.payload, {
    command: 'create', actor: `pm-drafting-agent:${SESSION}`,
    input: {
      id: create.payload.input.id, project: PROJECT, type: 'story', displayName: 'REQ-04 Requirement resolution',
      description: '', status: 'proposed', assigneeAgentId: 'refinement-agent',
      storyDetail: STORY_DETAIL, specificationLink: { artifactId: 'art-spec', requirementId: 'REQ-04' },
    },
  });
  assert.equal('parentId' in create.payload.input, false, 'no parentId is sent');
  assert.deepEqual(create.opts, { dedupeKey: `${env.messageId}:create` });
});

test('Story Foundry REQ-06: a story\'s empty storyDetail field is forwarded empty, not dropped or filled', async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t);
  await handleA2ASubmission(envelope({
    parts: op({ operation: 'create_work_item', type: 'story', displayName: 'S', status: 'proposed', storyDetail: { ...STORY_DETAIL, outOfScope: '' } }),
  }), PROJECT);
  assert.equal(commandsOf(out, 'create')[0].payload.input.storyDetail.outOfScope, '');
});

test('Story Foundry REQ-01: only a story is created without a parentId; another type is refused naming parentId', async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t);
  assert.equal(await handleA2ASubmission(envelope({
    parts: op({ operation: 'create_work_item', type: 'task', displayName: 'T', status: 'proposed' }),
  }), PROJECT), null);
  assert.equal(commandsOf(out, 'create').length, 0);
  assert.match(out.commands[1].payload.body, /Cannot create_work_item — the request is missing parentId\./);
});

test('Story Foundry REQ-01: a story that names a parentId still sends it, and an empty one is refused', async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t);
  await handleA2ASubmission(envelope({
    parts: op({ operation: 'create_work_item', type: 'story', parentId: 'step-3', displayName: 'S', status: 'proposed' }),
  }), PROJECT);
  assert.equal(commandsOf(out, 'create')[0].payload.input.parentId, 'step-3');
  t.mock.restoreAll();

  registerTask('pm-drafting-agent');
  const refused = harness(t);
  assert.equal(await handleA2ASubmission(envelope({
    parts: op({ operation: 'create_work_item', type: 'story', parentId: '', displayName: 'S', status: 'proposed' }),
  }), PROJECT), null);
  assert.equal(commandsOf(refused, 'create').length, 0);
});

test('Shovel Ready Audit Story REQ-01: create_work_item accepts waiting-on-dependency', async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t);
  await handleA2ASubmission(envelope({
    parts: op({
      operation: 'create_work_item', type: 'task', parentId: 'story-1', displayName: 'audit-pass 1',
      status: 'waiting-on-dependency', agentFieldValue: 'pm-drafting-agent',
    }),
  }), PROJECT);
  const [create] = commandsOf(out, 'create');
  assert.equal(create.payload.input.status, 'waiting-on-dependency');
  assert.equal(create.payload.input.assigneeAgentId, 'pm-drafting-agent');
});

test('Story Foundry E6: a malformed storyDetail or specificationLink is refused on the task and creates nothing', async (t) => {
  const cases = [
    [{ storyDetail: 'text' }, /a well-formed storyDetail \(present, but not an object\)/],
    [{ storyDetail: [1] }, /a well-formed storyDetail \(present, but not an object\)/],
    [{ storyDetail: { behavior: 3, outOfScope: 4 } }, /a well-formed storyDetail \(present, but behavior, outOfScope not a string\)/],
    [{ specificationLink: { artifactId: 'a' } }, /a well-formed specificationLink/],
    [{ specificationLink: 'REQ-04' }, /a well-formed specificationLink/],
  ];
  for (const [extra, expected] of cases) {
    registerTask('pm-drafting-agent');
    const out = harness(t);
    assert.equal(await handleA2ASubmission(envelope({
      parts: op({ operation: 'create_work_item', type: 'story', displayName: 'S', status: 'proposed', ...extra }),
    }), PROJECT), null);
    assert.deepEqual(out.commands.map(c => c.payload.command), ['transitionStatus', 'appendComment']);
    assert.equal(out.commands[0].payload.status, 'needs-clarification');
    assert.match(out.commands[1].payload.body, expected);
    t.mock.restoreAll();
  }
});

test('Story Foundry E6: a redelivered story create sends the same id, storyDetail and link', async (t) => {
  const env = envelope({
    parts: op({
      operation: 'create_work_item', type: 'story', displayName: 'S', status: 'proposed', agentFieldValue: 'refinement-agent',
      storyDetail: STORY_DETAIL, specificationLink: { artifactId: 'art-spec', requirementId: 'REQ-01' },
    }),
  });
  const fakeRedis = fakeRedisClient();
  const sent = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    registerTask('pm-drafting-agent');
    const out = harness(t, { fakeRedis });
    await handleA2ASubmission(env, PROJECT);
    sent.push(commandsOf(out, 'create')[0]);
    t.mock.restoreAll();
  }
  assert.deepEqual(sent[1].payload, sent[0].payload);
  assert.deepEqual(sent[1].opts, sent[0].opts);
});

test('Shovel Ready Audit Story REQ-01: create_link from a PM Agent task publishes createLink as the agent, keyed on the message', async (t) => {
  registerTask('pm-drafting-agent');
  const out = harness(t);
  const env = envelope({ parts: PM_OPERATIONS.create_link });
  const outcome = await handleA2ASubmission(env, PROJECT);
  assert.deepEqual(outcome, { fromWorkItemId: 'check-1', toWorkItemId: 'pass-1', linkType: 'blocks' });
  const [link] = commandsOf(out, 'createLink');
  assert.deepEqual(link.payload, {
    command: 'createLink', actor: `pm-drafting-agent:${SESSION}`,
    fromWorkItemId: 'check-1', toWorkItemId: 'pass-1', linkType: 'blocks',
  });
  assert.deepEqual(link.opts, { dedupeKey: `${env.messageId}:create-link` });
  assert.equal(out.commands.length, 1);
});

test('Shovel Ready Audit Story REQ-01: a redelivered create_link sends the same command and key', async (t) => {
  const env = envelope({ parts: PM_OPERATIONS.create_link });
  const runs = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    registerTask('pm-drafting-agent');
    const out = harness(t);
    await handleA2ASubmission(env, PROJECT);
    runs.push(out.commands.map(c => [c.payload, c.opts]));
    t.mock.restoreAll();
  }
  assert.deepEqual(runs[1], runs[0]);
});

test('Shovel Ready Audit Story REQ-01: create_link missing a field is reported on the task and publishes nothing', async (t) => {
  for (const [data, expected] of [
    [{ toWorkItemId: 'b', linkType: 'blocks' }, /Cannot create_link — the request is missing fromWorkItemId\./],
    [{ fromWorkItemId: 'a', linkType: 'blocks' }, /missing toWorkItemId\./],
    [{ fromWorkItemId: 'a', toWorkItemId: 'b' }, /missing linkType\./],
  ]) {
    registerTask('pm-drafting-agent');
    const out = harness(t);
    assert.equal(await handleA2ASubmission(envelope({ parts: op({ operation: 'create_link', ...data }) }), PROJECT), null);
    assert.equal(commandsOf(out, 'createLink').length, 0);
    assert.equal(out.commands[0].payload.status, 'needs-clarification');
    assert.match(out.commands[1].payload.body, expected);
    t.mock.restoreAll();
  }
});

test('v8.2 operations: create_link and a story create from an agent that is not a PM Agent are refused as unsupported, writing nothing', async (t) => {
  for (const parts of [
    PM_OPERATIONS.create_link,
    op({ operation: 'create_work_item', type: 'story', displayName: 'S', status: 'proposed', storyDetail: STORY_DETAIL }),
  ]) {
    registerTask('backend-agent');
    const out = harness(t, { assignee: 'backend-agent' });
    assert.equal(await handleA2ASubmission(envelope({ parts, sessionId: null }), PROJECT), null);
    assert.deepEqual(out.commands.map(c => c.payload.command), ['transitionStatus', 'appendComment']);
    assert.match(out.commands[1].payload.body, /Cannot carry out the requested operation/);
    t.mock.restoreAll();
  }
});

test('tool to gateway: create-work-item for a story and create-link from the submit tool are carried out as the PM Agent and its session', async (t) => {
  registerTask('pm-drafting-agent');
  const storyEnvelope = await submitThroughTool([
    'create-work-item', '--type', 'story', '--display-name', 'REQ-04 Requirement resolution', '--status', 'proposed',
    '--agent', 'refinement-agent', '--story-detail', JSON.stringify(STORY_DETAIL),
    '--specification-artifact', 'art-spec', '--specification-requirement', 'REQ-04',
  ]);
  const waitingEnvelope = await submitThroughTool([
    'create-work-item', '--type', 'task', '--parent', 'story-1', '--display-name', 'audit-pass 1',
    '--status', 'waiting-on-dependency', '--agent', 'pm-drafting-agent',
  ]);
  const linkEnvelope = await submitThroughTool(['create-link', '--from', 'check-1', '--to', 'pass-1', '--link-type', 'blocks']);

  const out = harness(t);
  for (const env of [storyEnvelope, waitingEnvelope, linkEnvelope]) {
    assert.notEqual(await handleA2ASubmission(env, PROJECT), null);
  }
  const actor = 'pm-drafting-agent:tool-session-1';
  assert.deepEqual(out.commands.map(c => [c.payload.command, c.payload.actor]), [
    ['create', actor], ['create', actor], ['createLink', actor],
  ]);
  const story = out.commands[0].payload.input;
  assert.equal(story.type, 'story');
  assert.equal('parentId' in story, false);
  assert.equal(story.assigneeAgentId, 'refinement-agent');
  assert.deepEqual(story.storyDetail, STORY_DETAIL);
  assert.deepEqual(story.specificationLink, { artifactId: 'art-spec', requirementId: 'REQ-04' });
  assert.equal(out.commands[1].payload.input.status, 'waiting-on-dependency');
  assert.deepEqual(
    [out.commands[2].payload.fromWorkItemId, out.commands[2].payload.toWorkItemId, out.commands[2].payload.linkType],
    ['check-1', 'pass-1', 'blocks'],
  );
});
