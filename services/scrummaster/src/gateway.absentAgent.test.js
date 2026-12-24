'use strict';

// Agent Discovery REQ-06, ScrumMaster's side: the two gateway refusals that
// list a project's agents leave out an agent the project names but no
// installed module offers. The project here names `ghost-agent`, which no
// module provides; the create_subtask rejection (reportSubtaskRejection) and
// the reassign rejection (handleReassign) each list the project's other
// agents and not it. The real modules are loaded; only Core's command stream
// is stubbed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { tempRoot, writeProjects } = require('../test/support/testModules');

const AGENT_DOCS = require('../test/support/agentDocs').useAgentDocs();
const CONFIG = tempRoot('scrummaster-projects-');
const PROJECT_NAME = 'absent-world';
const PRESENT = ['refinement-agent', 'backend-agent', 'frontend-agent'];
const ABSENT = 'ghost-agent';
process.env.PROJECTS_CONFIG_PATH = writeProjects(CONFIG, [
  { name: PROJECT_NAME, jiraProjectKey: 'AW', agents: ['refinement-agent', 'backend-agent', ABSENT, 'frontend-agent'] },
]);
process.env.MEMORY_API_URL = '';

const registry = require('./registry');
const canonicalWorkItems = require('./canonicalWorkItems');
canonicalWorkItems.getA2ATask = async () => null;
const taskStore = require('./a2a/taskStore');
const { newMessageId } = require('./a2a/ids');
const { buildTextPart, buildDataPart, buildMessage, buildTask } = require('./a2a/parts');
const { _handleA2ASubmission: handleA2ASubmission } = require('./gateway');

const WORK_ITEM_ID = 'wi-absent-1';

test.after(() => {
  fs.rmSync(CONFIG, { recursive: true, force: true });
  fs.rmSync(AGENT_DOCS, { recursive: true, force: true });
});

function registerTask(agentId) {
  taskStore._reset();
  const contextId = 'ctx-absent-test';
  const messageId = newMessageId();
  const message = buildMessage({
    messageId, taskId: WORK_ITEM_ID, contextId, role: 'client', parts: [buildTextPart('dispatch prompt')],
  });
  taskStore.register(buildTask({
    id: WORK_ITEM_ID,
    contextId,
    status: { state: 'submitted', timestamp: new Date().toISOString(), message },
    metadata: { projectName: PROJECT_NAME, agentId },
  }));
  return { contextId, messageId };
}

function envelope({ contextId, referenceMessageId, parts }) {
  return {
    schemaVersion: '1',
    messageId: newMessageId(),
    kind: 'gateway_operation',
    project: PROJECT_NAME,
    taskId: WORK_ITEM_ID,
    contextId,
    createdAt: new Date().toISOString(),
    payload: {
      state: 'working',
      message: buildMessage({ messageId: newMessageId(), taskId: WORK_ITEM_ID, contextId, role: 'agent', parts, referenceMessageId }),
    },
  };
}

function mockCanonicalWrites(t) {
  const calls = [];
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    if (payload.command !== 'recordA2AVerdict') calls.push({ project, payload });
    return { deduped: false };
  });
  t.mock.method(canonicalWorkItems, 'getWorkItem', async id => ({ id, status: 'ready' }));
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  return calls;
}

// The one comment's "Permitted agents" line names every present agent and
// not the absent one.
function assertPermittedLine(calls) {
  const comments = calls.filter(c => c.payload.command === 'appendComment');
  assert.equal(comments.length, 1, 'one rejection comment');
  const line = comments[0].payload.body.split('\n').find(l => l.includes('Permitted agents for this project:'));
  assert.ok(line, `the comment lists the permitted agents: ${comments[0].payload.body}`);
  for (const id of PRESENT) assert.ok(line.includes(id), `${id} is listed: ${line}`);
  assert.ok(!line.includes(ABSENT), `the absent agent is left out: ${line}`);
}

test('the fixture project names an agent no installed module offers', () => {
  assert.equal(registry.getAgent(ABSENT), null);
  assert.deepEqual(registry.getEffectiveAgents(PROJECT_NAME).map(a => a.id).sort(), [...PRESENT].sort());
});

test('a create_subtask with no agent is rejected listing the project\'s agents without the absent one', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask('refinement-agent');
  const outcome = await handleA2ASubmission(envelope({
    contextId, referenceMessageId: messageId,
    parts: [buildTextPart('Creating subtask'), buildDataPart({ operation: 'create_subtask', summary: 'Implement the endpoint', description: 'full desc' })],
  }), PROJECT_NAME);
  assert.equal(outcome, null);
  assert.equal(calls.some(c => c.payload.command === 'materializeDecomposition'), false);
  assertPermittedLine(calls);
});

test('a reassign with no agent is rejected listing the project\'s agents without the absent one', async (t) => {
  const calls = mockCanonicalWrites(t);
  const { contextId, messageId } = registerTask('backend-agent');
  const outcome = await handleA2ASubmission(envelope({
    contextId, referenceMessageId: messageId,
    parts: [buildTextPart('handing off'), buildDataPart({ operation: 'reassign' })],
  }), PROJECT_NAME);
  assert.equal(outcome, null);
  assert.equal(calls.some(c => c.payload.command === 'assign'), false);
  assertPermittedLine(calls);
});
