'use strict';

// Quality Engineer REQ-05, from the tool to the gateway: the real qe-report,
// run from a real dispatch snapshot, publishes its comment into the test
// lane's Redis through the real a2a-submit, and the real
// gateway.handleA2ASubmission posts it. What the gateway sends Core is read
// off canonicalWorkItems.publishCommand. Core's work item read and thread
// store are an HTTP stand-in in this process; no model is called.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createClient: createRedisClient } = require('redis');

const { SETUP, useAgentDocs } = require('../test/support/agentDocs');

const CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qe-report-gateway-'));
const PROJECT = 'qe-world';
const QE = 'quality-engineer-agent';
fs.writeFileSync(path.join(CONFIG_DIR, 'projects.json'), JSON.stringify({ projects: [{ name: PROJECT, agents: [QE] }] }));
const AGENT_DOCS = useAgentDocs();
process.env.PROJECTS_CONFIG_PATH = path.join(CONFIG_DIR, 'projects.json');
process.env.MEMORY_API_URL = '';

const redis = require('./redis');
const canonicalWorkItems = require('./canonicalWorkItems');
canonicalWorkItems.getA2ATask = async () => null;
const taskStore = require('./a2a/taskStore');
const { buildTextPart, buildMessage, buildTask } = require('./a2a/parts');
const { fromStreamFields } = require('./envelope');
const { _handleA2ASubmission: handleA2ASubmission } = require('./gateway');
const { createSnapshot } = require(path.join(SETUP, 'dispatch-snapshot.js'));

const WORK_ITEM_ID = '7b0c2f4e-1d3a-4c55-9e7f-0a1b2c3d4e5f';
const CONTEXT_ID = 'ctx-qe-1';
const DISPATCH_MESSAGE_ID = 'dispatch-msg-qe-1';
const CRITERIA = '1. The endpoint returns 404 for an unknown id\n2. The list is sorted by date\n3. The page shows the total';
const TEST_REDIS = { host: process.env.REDIS_TEST_HOST || 'localhost', port: process.env.REDIS_TEST_PORT || '16399' };
// The harness session-id variable a2a-submit reads, from its own source, so
// no harness name is written here.
const SESSION_ID_VARIABLE = /const SESSION_ID_VARIABLE = '([^']+)'/
  .exec(fs.readFileSync(path.join(SETUP, 'commons', 'tools', 'a2a-submit.js'), 'utf8'))[1];

const snapshot = createSnapshot({ source: SETUP, root: CONFIG_DIR });

// Core's work item read and the thread's values, as the tool calls them.
const values = new Map();
const core = http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    const answer = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === `/work-items/${WORK_ITEM_ID}?full=true`) {
      return answer(200, { id: WORK_ITEM_ID, project: PROJECT, type: 'story', storyDetail: { acceptance_criteria: CRITERIA } });
    }
    const value = /^\/a2a\/tasks\/([^/]+)\/values\/([^/]+)$/.exec(req.url);
    if (req.method === 'PUT' && value && value[1] === WORK_ITEM_ID && req.headers.authorization === 'Bearer thread-token') {
      values.set(decodeURIComponent(value[2]), JSON.parse(raw));
      return answer(200, {});
    }
    return answer(404, { detail: 'Not found.' });
  });
});

test.before(() => new Promise(resolve => core.listen(0, '127.0.0.1', resolve)));
test.after(() => {
  core.close();
  fs.rmSync(CONFIG_DIR, { recursive: true, force: true });
  fs.rmSync(AGENT_DOCS, { recursive: true, force: true });
});

function registerTask() {
  taskStore._reset();
  const message = buildMessage({
    messageId: DISPATCH_MESSAGE_ID, taskId: WORK_ITEM_ID, contextId: CONTEXT_ID, role: 'client',
    parts: [buildTextPart('dispatch prompt')],
  });
  taskStore.register(buildTask({
    id: WORK_ITEM_ID,
    contextId: CONTEXT_ID,
    status: { state: 'submitted', timestamp: new Date().toISOString(), message },
    metadata: { projectName: PROJECT, agentId: QE },
  }));
}

// Runs qe-report from the snapshot with a turn's environment, and returns
// what reached the gateway stream.
async function reportThroughTool(report) {
  const stream = `vertair:gateway:${PROJECT}`;
  const env = {
    ...process.env,
    PATH: `${snapshot.toolsDir}:${process.env.PATH}`,
    VERTAIR_COMMONS_DIR: snapshot.commonsDir,
    PROJECT_NAME: PROJECT,
    REDIS_HOST: TEST_REDIS.host,
    REDIS_PORT: TEST_REDIS.port,
    A2A_TASK_ID: WORK_ITEM_ID,
    A2A_CONTEXT_ID: CONTEXT_ID,
    A2A_LAST_MESSAGE_ID: DISPATCH_MESSAGE_ID,
    VERTAIR_THREAD_ID: WORK_ITEM_ID,
    VERTAIR_CORE_TOKEN: 'thread-token',
    VERTAIR_CORE_URL: `http://127.0.0.1:${core.address().port}`,
    [SESSION_ID_VARIABLE]: 'qe-session-1',
    NODE_PATH: path.join(__dirname, '../node_modules'),
  };
  const tool = path.join(snapshot.dispatchDir, 'modules', 'quality-engineer', 'tools', 'qe-report');
  const client = createRedisClient({ url: `redis://${TEST_REDIS.host}:${TEST_REDIS.port}` });
  await client.connect();
  try {
    await client.del(stream);
    const run = await new Promise(resolve => {
      execFile(tool, [JSON.stringify(report)], { env }, (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stdout, stderr }));
    });
    const entries = await client.xRange(stream, '-', '+');
    await client.del(stream);
    return { run, envelopes: entries.map(e => fromStreamFields(e.message)) };
  } finally {
    await client.quit().catch(() => {});
  }
}

function harness(t) {
  const out = { commands: [] };
  const keys = new Map();
  t.mock.method(redis, 'getClient', () => ({
    async set(key, value, opts = {}) { if (opts.NX && keys.has(key)) return null; keys.set(key, value); return 'OK'; },
    async get(key) { return keys.has(key) ? keys.get(key) : null; },
    async sAdd() { return 1; },
    async expire() { return true; },
    async sMembers() { return []; },
  }));
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    if (payload.command !== 'recordA2AVerdict') out.commands.push({ project, payload });
    return { deduped: false };
  });
  t.mock.method(canonicalWorkItems, 'getWorkItem', async id => (id === WORK_ITEM_ID
    ? { id, project: PROJECT, type: 'story', status: 'in-progress', assignee_agent_id: QE, links: [], comments: [], history: [] }
    : null));
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
  return out;
}

test("REQ-05: an accepted report reaches the work item as one comment whose first line is the gateway's prefix followed by the derived overall verdict", async (t) => {
  registerTask();
  values.clear();
  const { run, envelopes } = await reportThroughTool([
    { criterion: 'The endpoint returns 404 for an unknown id', verdict: 'pass', proof: 'api/views.py:42; test_unknown_id passed' },
    { criterion: 'The list is sorted by date', verdict: 'fail', proof: 'api/views.py:58 orders by id, not date' },
    { criterion: 'The page shows the total', verdict: 'unverifiable', proof: 'Needs a browser' },
  ]);
  assert.equal(run.code, 0, `qe-report must accept the report: ${run.stderr}`);
  assert.equal(envelopes.length, 1, 'one submission');
  assert.deepEqual(values.get('qe-verdict'), 'fail', 'the thread records the overall verdict');

  const out = harness(t);
  assert.notEqual(await handleA2ASubmission(envelopes[0], PROJECT), null);
  const comments = out.commands.filter(c => c.payload.command === 'appendComment');
  assert.equal(comments.length, 1, 'one comment');
  const lines = comments[0].payload.body.split('\n');
  assert.equal(lines[0], '[Quality Engineer Agent] fail');
  assert.ok(lines.includes('- unverifiable: The page shows the total'), 'the unverifiable criterion is listed under the verdict');
  assert.equal(lines[lines.length - 1], `Ticket: ${WORK_ITEM_ID}`);
  assert.equal(comments[0].payload.author, 'Quality Engineer Agent');
  assert.ok(!out.commands.some(c => c.payload.command === 'transitionStatus'), 'a comment moves no status');
});

test('REQ-05: a refused report reaches no gateway stream and records no verdict', async () => {
  values.clear();
  const { run, envelopes } = await reportThroughTool([
    { criterion: 'The endpoint returns 404 for an unknown id', verdict: 'pass', proof: 'x' },
    { criterion: 'The list is sorted by date', verdict: 'pass', proof: 'y' },
  ]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /The criterion "The page shows the total" has no entry/);
  assert.equal(envelopes.length, 0);
  assert.equal(values.has('qe-verdict'), false);
});
