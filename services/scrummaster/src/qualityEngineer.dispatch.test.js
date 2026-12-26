'use strict';

// Quality Engineer REQ-01, REQ-02, REQ-03 and REQ-06, through the real
// dispatch path: dispatchConsumer.maybeDispatch (and the rework, cleared
// block and pipeline-retry paths) -> prepareDispatch -> its Quality Engineer
// check -> dispatchResolver -> prompt.js -> the real handlers.dispatchTask ->
// streams.publish, which is where a message would reach an agent stream. Only
// the edges are stubbed: Core's reads and command stream
// (canonicalWorkItems), and Redis. The modules are the real setup/modules.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { useAgentDocs, FIXTURE_TABLES, SETUP } = require('../test/support/agentDocs');
const { tempRoot, writeProjects } = require('../test/support/testModules');
const { subscriberLaunch } = require('../test/support/subscriberLaunch');

// The fixture tables with a row for qe-report, a script tool mapped to no
// harness tool, as the binding's table gives it.
const TABLES = { ...FIXTURE_TABLES, tools: { ...FIXTURE_TABLES.tools, 'qe-report': [] } };
const AGENT_DOCS = useAgentDocs({ tables: TABLES });
const CONFIG = tempRoot('scrummaster-projects-');
const QE = 'quality-engineer-agent';
process.env.PROJECTS_CONFIG_PATH = writeProjects(CONFIG, [
  { name: 'acme', agents: ['backend-agent', QE] },
  { name: 'other', agents: ['backend-agent', QE] },
  { name: 'norepo', agents: [QE] },
]);
// The projects mount: acme's checkout has an origin; norepo has no checkout.
const PROJECTS = tempRoot('scrummaster-projects-mount-');
for (const [name, url] of [['acme', 'https://github.com/Acme-Org/Widget.git'], ['other', 'git@github.com:acme-org/gadget.git']]) {
  fs.mkdirSync(path.join(PROJECTS, name, 'src', '.git'), { recursive: true });
  fs.writeFileSync(path.join(PROJECTS, name, 'src', '.git', 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "upstream"]\n\turl = https://github.com/someone/else.git\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "dev"]\n\tremote = origin\n`);
}
process.env.PROJECTS_BASE_PATH = PROJECTS;
process.env.MEMORY_API_URL = '';

const redis = require('./redis');
const streams = require('./streams');
const canonicalWorkItems = require('./canonicalWorkItems');
const taskStore = require('./a2a/taskStore');
const handlers = require('./handlers');
const { maybeDispatch, maybeRedispatchForRework, handleBlockedClearedSideEffect } = require('./dispatchConsumer');
const { _handlePipelineRetry: handlePipelineRetry } = require('./gateway');
const { prompts } = require(path.join(SETUP, 'modules', 'quality-engineer', 'definitions.ts'));

test.after(() => {
  for (const dir of [AGENT_DOCS, CONFIG, PROJECTS]) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------

const PR_URL = 'https://github.com/acme-org/widget/pull/12';

function item(id, agentId, { project = 'acme', type = 'story', summary = `Verify pull request: ${PR_URL}`, status = 'ready', history, ...over } = {}) {
  return {
    id, project, type, status, external_key: null, parent_id: null,
    display_name: summary, description: '', comments: [], links: [],
    storyDetail: { acceptance_criteria: '1. It works' },
    assignee_agent_id: agentId, assignee_user: null,
    history: history || [{ id: `h-${id}`, field: 'status', old_value: 'proposed', new_value: 'ready' }],
    ...over,
  };
}

function fakeRedisClient() {
  const keys = new Map();
  return {
    async set(key, value, opts = {}) {
      if (opts.NX && keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    },
    async get(key) { return keys.has(key) ? keys.get(key) : null; },
  };
}

// What Beta runs (Story Gate REQ-04).
const DEPLOYED = 'b'.repeat(40);

function harness(t, items) {
  taskStore._reset();
  const fakeRedis = fakeRedisClient();
  const once = new Set();
  t.mock.method(redis, 'getClient', () => fakeRedis);
  t.mock.method(redis, 'acquireOnce', async key => { if (once.has(key)) return false; once.add(key); return true; });
  t.mock.method(redis, 'releaseOnce', async key => { once.delete(key); });
  const out = { dispatched: [], comments: [], commands: [] };
  t.mock.method(canonicalWorkItems, 'getWorkItem', async id => (items[id] ? structuredClone(items[id]) : null));
  t.mock.method(canonicalWorkItems, 'getMode', async () => ({ mode: 'local', jiraProjectKey: null }));
  t.mock.method(canonicalWorkItems, 'getNewestBetaDeployment', async () => ({ deployedSha: DEPLOYED, buildIdentifier: 'build-1', betaUrl: null, recordedAt: 'x' }));
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    out.commands.push({ project, payload });
    if (payload.command === 'appendComment') out.comments.push(payload);
  });
  t.mock.method(canonicalWorkItems, 'getA2ATask', async taskId => {
    const messages = out.dispatched.filter(d => d.taskId === taskId).map(d => ({ metadata: d.metadata }));
    return messages.length ? { taskId, messages } : null;
  });
  t.mock.method(streams, 'publish', async (_client, stream, envelope) => {
    const message = envelope.payload;
    out.dispatched.push({ stream, taskId: message.taskId, prompt: message.parts[0].text, metadata: message.metadata || {} });
    return { deduped: false };
  });
  t.mock.method(handlers, 'findBlockedMarker', async () => null);
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  return out;
}

const readyEvent = id => ({ messageId: `env-${id}`, payload: { eventType: 'work_item.created', workItemId: id } });
const block = prompt => prompt.slice(0, prompt.indexOf('\n\n'));
const fields = prompt => Object.fromEntries(block(prompt).split('\n').slice(1).map(line => {
  const at = line.indexOf(': ');
  return [line.slice(0, at), line.slice(at + 2)];
}));

async function dispatchOne(t, agentId, options = {}, extra = {}) {
  const items = { 'wi-1': item('wi-1', agentId, options), ...extra };
  const out = harness(t, items);
  await maybeDispatch('wi-1', readyEvent('wi-1'));
  return out;
}

// One refused dispatch: one not-dispatched comment naming every one of
// `named`, nothing on any stream, and a redelivery of the same event sends
// the same comment key, which Core posts once.
async function assertRefused(t, options, named, extra = {}) {
  const items = { 'wi-1': item('wi-1', QE, options), ...extra };
  const out = harness(t, items);
  await maybeDispatch('wi-1', readyEvent('wi-1'));
  assert.equal(out.dispatched.length, 0, 'nothing reaches any agent stream');
  assert.equal(out.comments.length, 1, 'one comment');
  const comment = out.comments[0];
  assert.match(comment.body, new RegExp(`^\\[system\\] Not dispatched to ${QE}: `));
  for (const term of named) assert.ok(comment.body.includes(term), `the comment names ${term}: ${comment.body}`);
  assert.equal(comment.sourceMessageId, 'ready:wi-1:h-wi-1:pm-not-dispatched');
  assert.ok(!out.commands.some(c => c.payload.command === 'transitionStatus'), 'its status is left as it is');
  await maybeDispatch('wi-1', readyEvent('wi-1'));
  assert.equal(out.comments.length, 2);
  assert.equal(out.comments[1].sourceMessageId, comment.sourceMessageId, 'a redelivery repeats the key, so Core adds no second comment');
  assert.equal(out.dispatched.length, 0);
  return comment;
}

const FORMS = ['`Verify pull request: https://github.com/<owner>/<repo>/pull/<number>`', '`Verify story: <work item id>`'];

// ---------------------------------------------------------------------------
// REQ-02 — the summary forms and their Pin
// ---------------------------------------------------------------------------

test("REQ-02: a story whose summary is `Verify pull request: <url>` of the project's own repository is dispatched with that pull request's Pin", async (t) => {
  const out = await dispatchOne(t, QE);
  assert.equal(out.dispatched.length, 1);
  assert.equal(out.comments.length, 0);
  assert.equal(out.dispatched[0].stream, 'vertair:agent:acme:quality');
  assert.equal(fields(out.dispatched[0].prompt).Pin, 'refs/pull/12/head');
});

test('REQ-02: the owner and repository are compared without regard to case, and the origin may be an ssh url', async (t) => {
  const upper = await dispatchOne(t, QE, { summary: 'Verify pull request: https://github.com/ACME-ORG/widget/pull/7' });
  assert.equal(fields(upper.dispatched[0].prompt).Pin, 'refs/pull/7/head');
  const ssh = await dispatchOne(t, QE, { project: 'other', summary: 'Verify pull request: https://github.com/acme-org/gadget/pull/3' });
  assert.equal(fields(ssh.dispatched[0].prompt).Pin, 'refs/pull/3/head');
});

test('REQ-02: a story whose summary is `Verify story: <id>` of a work item of the project is dispatched with the commit that Beta runs as its Pin', async (t) => {
  const out = await dispatchOne(t, QE, { summary: 'Verify story: wi-9' }, { 'wi-9': item('wi-9', 'backend-agent', { type: 'subtask' }) });
  assert.equal(out.dispatched.length, 1);
  assert.equal(fields(out.dispatched[0].prompt).Pin, DEPLOYED);
});

test("REQ-02: the runtime's own launch reads each form's block and takes its Pin (Agent Runtime REQ-08)", async (t) => {
  const pull = await dispatchOne(t, QE);
  const story = await dispatchOne(t, QE, { summary: 'Verify story: wi-9' }, { 'wi-9': item('wi-9', 'backend-agent', { type: 'subtask' }) });
  for (const [out, pin] of [[pull, 'refs/pull/12/head'], [story, DEPLOYED]]) {
    const { ok, error } = subscriberLaunch(out.dispatched[0].prompt);
    assert.equal(error, undefined, `the runtime reads the block: ${error}`);
    assert.equal(ok.agentId, QE);
    assert.equal(ok.pin, pin);
    assert.equal(ok.maxSessionTurns, 3);
    assert.deepEqual(ok.tools, ['read-file', 'search-files', 'run-shell', 'fetch-web', 'memory-query', 'qe-report']);
  }
});

test('REQ-02: the rework, cleared-block and pipeline-retry dispatches carry the same Pin as the ready dispatch', async (t) => {
  const items = { 'wi-1': item('wi-1', QE) };
  const out = harness(t, items);
  await maybeDispatch('wi-1', readyEvent('wi-1'));
  items['wi-1'].status = 'in-progress';
  items['wi-1'].history.push({ id: 'h-2', field: 'status', old_value: 'in-review', new_value: 'in-progress' });
  await maybeRedispatchForRework('wi-1', { messageId: 'env-rework' });
  await handleBlockedClearedSideEffect('wi-1', { messageId: 'env-unblock' });
  await handlePipelineRetry({ type: 'pipeline_retry', workItemId: 'wi-1', build_url: 'http://j/7', build_number: '7' },
    { messageId: 'env-retry', project: 'acme' }, 'acme');
  assert.equal(out.dispatched.length, 4);
  for (const d of out.dispatched) assert.equal(fields(d.prompt).Pin, 'refs/pull/12/head');
});

test("REQ-02: every other agent's dispatch block carries no Pin (Agent Runtime REQ-12)", async (t) => {
  const out = await dispatchOne(t, 'backend-agent', { type: 'subtask' });
  assert.equal(out.dispatched.length, 1);
  assert.equal(fields(out.dispatched[0].prompt).Pin, undefined);
  assert.doesNotMatch(block(out.dispatched[0].prompt), /^Pin:/m);
});

// ---------------------------------------------------------------------------
// REQ-02 — the refusals
// ---------------------------------------------------------------------------

test('REQ-02: a task assigned to the Quality Engineer is refused once, with a reason naming its type', async (t) => {
  await assertRefused(t, { type: 'task' }, ['this work item is a `task`']);
});

test('REQ-02: a story whose summary is in neither form is refused once, naming the expected forms', async (t) => {
  await assertRefused(t, { summary: 'Please check PR 12' }, FORMS);
  await assertRefused(t, { summary: `Verify pull request: ${PR_URL}/files` }, FORMS);
});

test('REQ-02: a `Verify story` id that is not a work item of the project is refused once, naming the id', async (t) => {
  await assertRefused(t, { summary: 'Verify story: wi-missing' }, ['`wi-missing` is not a work item of project acme']);
  await assertRefused(t, { summary: 'Verify story: wi-9' }, ['`wi-9` is not a work item of project acme'],
    { 'wi-9': item('wi-9', 'backend-agent', { project: 'other' }) });
});

test("REQ-02: a `Verify pull request` url of another repository is refused once as in neither form", async (t) => {
  const comment = await assertRefused(t, { summary: 'Verify pull request: https://github.com/acme-org/gadget/pull/12' }, FORMS);
  assert.ok(!comment.body.includes('unknown'));
  await assertRefused(t, { summary: 'Verify pull request: https://example.com/acme-org/widget/pull/12' }, FORMS);
});

test("REQ-02: a pull request url for a project whose repository cannot be read is refused, saying the repository is unknown", async (t) => {
  await assertRefused(t, { project: 'norepo', summary: PR_URL.replace(/^/, 'Verify pull request: ') }, [...FORMS, "this project's repository is unknown"]);
});

// ---------------------------------------------------------------------------
// REQ-01, REQ-03, REQ-06 — the dispatch block and the recorded configuration
// ---------------------------------------------------------------------------

test("REQ-01: the dispatch block's Model, Tools and Skills are the quality-engineer prompt's, and its ## ROLE names that prompt's instruction file", async (t) => {
  const prompt = prompts['quality-engineer'];
  const out = await dispatchOne(t, QE);
  const f = fields(out.dispatched[0].prompt);
  assert.equal(f['Agent id'], QE);
  assert.equal(f.Model, TABLES.models[prompt.model]);
  assert.equal(f.Tools, prompt.tools.join(','));
  assert.equal(f.Skills, prompt.skills.join(','));
  assert.equal(f['Max session turns'], '3');
  assert.equal(f['Max steps'], undefined, 'a handler side has no maxSteps');
  const instruction = prompt.instructions[0].replace(/^\.\//, '');
  assert.match(out.dispatched[0].prompt,
    new RegExp(`\\n\\n## ROLE\\nYou are the Quality Engineer Agent\\. Read your full agent definition before taking any action:\\n/agent-docs/modules/quality-engineer/${instruction.replace(/\./g, '\\.')}\\n`));
});

test('REQ-03: the recorded effective grant holds neither edit-file nor write-file', async (t) => {
  const out = await dispatchOne(t, QE);
  const { tools } = out.dispatched[0].metadata.effectiveConfiguration;
  assert.deepEqual(tools.granted, ['read-file', 'search-files', 'run-shell', 'fetch-web', 'memory-query', 'qe-report']);
  for (const list of [tools.requested, tools.granted]) {
    assert.ok(!list.includes('edit-file'));
    assert.ok(!list.includes('write-file'));
  }
});

test('REQ-06: the recorded effective skills include quality-engineer with its version', async (t) => {
  const out = await dispatchOne(t, QE);
  const config = out.dispatched[0].metadata.effectiveConfiguration;
  assert.deepEqual(config.skills, ['quality-engineer', 'memory-query']);
  assert.match(config.versions['skill quality-engineer'], /^[0-9a-f]{64}$/);
});
