'use strict';

/**
 * The constructor entry point — an agent's path
 * (V5.0 Deterministic Gateway Message Tooling REQ-01, REQ-02, REQ-03;
 * Agent Commons REQ-03's "builds a correctly addressed and chained submission
 * with no id passed as an argument").
 *
 * Every case runs `a2a-submit.js` as a real child process, from a copy of the
 * commons laid out the way a dispatch lays it out —
 * `<dispatch>/commons/tools/` beside an empty `<dispatch>/state/` — with the
 * seven environment variables the subscriber exports — and the harness's own
 * CLAUDE_CODE_SESSION_ID, set here to a fixed value rather than taken from
 * whatever runs the suite (V6 Durable A2A Message Record REQ-12) — against the real test
 * Redis (redis://localhost:16399, services/core/docker-compose.test.yml; start
 * it first if it is not up, never `down` it). No internal function is called
 * in the tool's place, and what is asserted is the entry that reached the
 * gateway stream.
 *
 * Run through setup/commons/tools/test.sh, which holds
 * /tmp/v4-wis-suite.lock and sets NODE_PATH.
 */

const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createClient } = require('redis');
const { fromStreamFields } = require('./envelope');

const REDIS_URL = process.env.REDIS_TEST_URL || 'redis://localhost:16399';
// The child's port comes from the same URL, so a lane other than 1 works (v10.1 brief, Open item 2).
const REDIS_PORT = String(new URL(REDIS_URL).port || 6379);
const PROJECT = 'v5-constructor-test';
const STREAM = `vertair:gateway:${PROJECT}`;
const TASK_ID = 'HW-1';
const CONTEXT_ID = 'HW-CTX-1';
const DISPATCH_MESSAGE_ID = 'msg-dispatch-abc';
// The harness session id every submission carries (REQ-12). Fixed, so no case
// depends on whether the runner's own environment exports one.
const SESSION_ID = '0a99a2fd-1c2b-4d3e-8f40-5a6b7c8d9e0f';
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

let client;
let root;

before(async () => {
  client = createClient({ url: REDIS_URL });
  await client.connect();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-submit-test-'));
});

beforeEach(async () => {
  await client.del(STREAM);
});

after(async () => {
  await client.del(STREAM);
  await client.quit();
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * One dispatch's layout: the commons snapshot, and the empty `state/`
 * directory the subscriber creates beside it. Each call is a fresh session, so
 * the chain starts empty — which is what the chain tests need.
 */
function newDispatch() {
  const dispatchDir = fs.mkdtempSync(path.join(root, 'dispatch-'));
  const toolsDir = path.join(dispatchDir, 'commons', 'tools');
  fs.cpSync(__dirname, toolsDir, {
    recursive: true,
    filter: src => !src.endsWith('.test.js'),
  });
  fs.mkdirSync(path.join(dispatchDir, 'state'));
  return {
    dispatchDir,
    commonsDir: path.join(dispatchDir, 'commons'),
    tool: path.join(toolsDir, 'a2a-submit.js'),
    stateDir: path.join(dispatchDir, 'state'),
  };
}

function submit(dispatch, args, { env = {}, unset = [], taskId = TASK_ID } = {}) {
  const childEnv = {
    ...process.env,
    PROJECT_NAME: PROJECT,
    REDIS_HOST: 'localhost',
    REDIS_PORT: REDIS_PORT,
    A2A_TASK_ID: taskId,
    A2A_CONTEXT_ID: CONTEXT_ID,
    A2A_LAST_MESSAGE_ID: DISPATCH_MESSAGE_ID,
    VERTAIR_COMMONS_DIR: dispatch.commonsDir,
    CLAUDE_CODE_SESSION_ID: SESSION_ID,
    ...env,
  };
  // Deleted from the child's environment, not left to the runner's.
  for (const name of unset) delete childEnv[name];
  return new Promise(resolve => {
    execFile(
      process.execPath,
      [dispatch.tool, ...args],
      {
        env: childEnv,
      },
      (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr })
    );
  });
}

async function entries() {
  return (await client.xRange(STREAM, '-', '+')).map(e => fromStreamFields(e.message));
}

async function onlyEntry(result) {
  assert.equal(result.code, 0, `expected a successful submission: ${result.stderr}`);
  const published = await entries();
  assert.equal(published.length, 1, 'exactly one entry');
  return published[0];
}

function textPart(message) {
  return message.parts.find(p => p.kind === 'text');
}

function dataPart(message) {
  return message.parts.find(p => p.kind === 'data');
}

// Every regular file under `dir`, path -> sha256, so a snapshot can be shown
// unchanged (Agent Commons REQ-02: nothing writes into it).
function fingerprint(dir, prefix = '') {
  const out = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, fingerprint(path.join(dir, entry.name), rel));
    else out[rel] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, entry.name))).digest('hex');
  }
  return out;
}

// ---------------------------------------------------------------------------
// REQ-01 — every operation, constructed from valid arguments alone
// ---------------------------------------------------------------------------

const CASES = [
  {
    name: 'comment',
    args: ['comment', '--text', 'migration written', '--reference-file', 'db/migrate.sql', '--reference-function', 'up'],
    state: 'working',
    text: 'migration written',
    data: { operation: 'comment', reference: { file: 'db/migrate.sql', function: 'up' } },
  },
  {
    name: 'comment without a reference',
    args: ['comment', '--text', 'plain comment'],
    state: 'working',
    text: 'plain comment',
    data: { operation: 'comment' },
  },
  {
    name: 'progress',
    args: ['progress', '--text', 'halfway'],
    state: 'working',
    text: 'halfway',
    data: null,
  },
  {
    name: 'progress with a reference',
    args: ['progress', '--text', 'halfway', '--reference-file', 'src/app.js'],
    state: 'working',
    text: 'halfway',
    data: { reference: { file: 'src/app.js' } },
  },
  {
    name: 'input-required',
    args: ['input-required', '--text', 'which column is canonical?', '--reference-file', 'models.py'],
    state: 'input-required',
    text: 'which column is canonical?',
    data: { reference: { file: 'models.py' } },
  },
  {
    name: 'auth-required',
    args: ['auth-required', '--text', 'the deploy key is missing'],
    state: 'auth-required',
    text: 'the deploy key is missing',
    data: null,
  },
  {
    name: 'reassign',
    args: ['reassign', '--agent', 'frontend-agent'],
    state: 'working',
    text: null,
    data: { operation: 'reassign', agentFieldValue: 'frontend-agent' },
  },
  {
    name: 'create-subtask',
    args: [
      'create-subtask',
      '--summary', 'Frontend Agent: wire the form',
      '--description', 'Bind the new endpoint to the signup form.',
      '--agent', 'frontend-agent',
    ],
    state: 'working',
    text: null,
    data: {
      operation: 'create_subtask',
      summary: 'Frontend Agent: wire the form',
      description: 'Bind the new endpoint to the signup form.',
      agentFieldValue: 'frontend-agent',
    },
  },
  {
    name: 'create-subtask with both optional references',
    args: [
      'create-subtask',
      '--summary', 'Frontend Agent: wire the form',
      '--description', 'Bind the new endpoint to the signup form.',
      '--agent', 'frontend-agent',
      '--specification-artifact', 'ART-1',
      '--specification-requirement', 'REQ-03',
      '--artifact-link', 'ART-2',
      '--artifact-link', 'ART-3',
    ],
    state: 'working',
    text: null,
    data: {
      operation: 'create_subtask',
      summary: 'Frontend Agent: wire the form',
      description: 'Bind the new endpoint to the signup form.',
      agentFieldValue: 'frontend-agent',
      specificationLink: { artifactId: 'ART-1', requirementId: 'REQ-03' },
      artifactLinks: ['ART-2', 'ART-3'],
    },
  },
  {
    name: 'completed',
    args: ['completed', '--text', 'all green'],
    state: 'completed',
    text: 'all green',
    data: null,
  },
  {
    name: 'failed',
    args: ['failed', '--text', 'the toolchain is missing'],
    state: 'failed',
    text: 'the toolchain is missing',
    data: null,
  },
  {
    name: 'canceled',
    args: ['canceled', '--text', 'superseded by HW-9'],
    state: 'canceled',
    text: 'superseded by HW-9',
    data: null,
  },
  {
    name: 'rejected',
    args: ['rejected', '--text', 'this is frontend work'],
    state: 'rejected',
    text: 'this is frontend work',
    data: null,
  },
];

for (const testCase of CASES) {
  test(`REQ-01: the constructor builds and publishes a valid "${testCase.name}" submission from its fields alone`, async () => {
    const dispatch = newDispatch();
    const published = await onlyEntry(await submit(dispatch, testCase.args));
    const message = published.payload.message;

    assert.equal(published.payload.state, testCase.state);
    assert.equal(published.kind, 'gateway_operation');
    assert.equal(published.project, PROJECT);
    assert.equal(message.kind, 'message');
    assert.equal(message.role, 'agent');
    assert.equal(message.taskId, TASK_ID, 'addressed from A2A_TASK_ID, not from an argument');
    assert.equal(message.contextId, CONTEXT_ID, 'addressed from A2A_CONTEXT_ID, not from an argument');
    assert.match(message.messageId, /^[0-9a-f-]{36}$/, 'the tool mints the message id');
    assert.notEqual(message.messageId, published.messageId, 'the message id is never the envelope id');

    if (testCase.text === null) assert.equal(textPart(message), undefined);
    else assert.equal(textPart(message).text, testCase.text);

    if (testCase.data === null) assert.equal(dataPart(message), undefined);
    else {
      // The one id the tool mints for the agent to name (RB REQ-01): checked
      // as a UUID, then left out of the comparison of what the agent typed.
      const { subtaskId, ...data } = dataPart(message).data;
      if (testCase.data.operation === 'create_subtask') assert.match(subtaskId, UUID_PATTERN);
      else assert.equal(subtaskId, undefined);
      assert.deepEqual(data, testCase.data);
    }

    // Nothing an agent typed is an id, and no argument in this case was one.
    assert.equal(testCase.args.some(a => a === TASK_ID || a === CONTEXT_ID || a === DISPATCH_MESSAGE_ID), false);
  });
}

test('REQ-01: a completed submission with a pull request carries the artifact handleCompleted reads', async () => {
  const dispatch = newDispatch();
  const published = await onlyEntry(await submit(dispatch, [
    'completed', '--text', 'PR open', '--pull-request', 'https://example.test/pull/4',
  ]));

  assert.equal(published.payload.artifacts.length, 1);
  const artifact = published.payload.artifacts[0];
  assert.equal(artifact.kind, 'artifact');
  assert.equal(artifact.name, 'pull-request');
  assert.equal(artifact.taskId, TASK_ID);
  assert.match(artifact.artifactId, /^[0-9a-f-]{36}$/);
  assert.equal(artifact.parts.find(p => p.kind === 'file').file.uri, 'https://example.test/pull/4');
  assert.equal(artifact.parts.find(p => p.kind === 'text').text, 'PR open');
});

test('REQ-01: --pull-request-summary sets the artifact summary independently of the message text', async () => {
  const dispatch = newDispatch();
  const published = await onlyEntry(await submit(dispatch, [
    'completed', '--text', 'closing note', '--pull-request', 'https://example.test/pull/5',
    '--pull-request-summary', 'Adds the endpoint and its tests',
  ]));
  const artifact = published.payload.artifacts[0];
  assert.equal(artifact.parts.find(p => p.kind === 'text').text, 'Adds the endpoint and its tests');
  assert.equal(textPart(published.payload.message).text, 'closing note');
});

// ---------------------------------------------------------------------------
// The chain, tracked by the tool (REQ-01, Agent Commons REQ-03)
// ---------------------------------------------------------------------------

test('REQ-01: the first submission references the dispatch message and the second references the first, with no id passed as an argument', async () => {
  const dispatch = newDispatch();

  await submit(dispatch, ['comment', '--text', 'first']);
  await submit(dispatch, ['comment', '--text', 'second']);

  const published = await entries();
  assert.equal(published.length, 2);

  assert.equal(published[0].payload.message.referenceMessageId, DISPATCH_MESSAGE_ID,
    "the first submission chains to A2A_LAST_MESSAGE_ID, the dispatch message's own A2A id");
  assert.equal(published[1].payload.message.referenceMessageId, published[0].payload.message.messageId,
    "the second chains to the first's message.messageId");
  assert.notEqual(published[1].payload.message.referenceMessageId, published[0].messageId,
    'never the envelope id — a submission chained to that one is refused by taskStore');
});

test('REQ-01: the chain is kept per task', async () => {
  const dispatch = newDispatch();

  await submit(dispatch, ['comment', '--text', 'on HW-1'], { taskId: 'HW-1' });
  await submit(dispatch, ['comment', '--text', 'on HW-2'], { taskId: 'HW-2' });
  await submit(dispatch, ['comment', '--text', 'again on HW-1'], { taskId: 'HW-1' });

  const published = await entries();
  assert.equal(published[1].payload.message.referenceMessageId, DISPATCH_MESSAGE_ID,
    "HW-2's first submission chains to its own dispatch, not to HW-1's last message");
  assert.equal(published[2].payload.message.referenceMessageId, published[0].payload.message.messageId,
    "HW-1's second submission chains to HW-1's own last message");
});

test('the chain lives beside the snapshot and never inside it', async () => {
  const dispatch = newDispatch();
  const before = fingerprint(dispatch.commonsDir);

  await submit(dispatch, ['comment', '--text', 'first']);

  assert.deepEqual(fingerprint(dispatch.commonsDir), before,
    'the snapshot is a content hash of what the session ran — nothing may write into it');
  const chainFile = path.join(dispatch.stateDir, 'a2a-chain.json');
  assert.ok(fs.existsSync(chainFile), 'the chain is in the state directory beside the snapshot');
  const chain = JSON.parse(fs.readFileSync(chainFile, 'utf8'));
  assert.deepEqual(Object.keys(chain), [TASK_ID], 'keyed by task id');
  const published = await entries();
  assert.equal(chain[TASK_ID], published[0].payload.message.messageId);
});

test('a rejected submission does not advance the chain', async () => {
  const dispatch = newDispatch();
  await submit(dispatch, ['comment', '--text', 'first']);
  const afterFirst = JSON.parse(fs.readFileSync(path.join(dispatch.stateDir, 'a2a-chain.json'), 'utf8'));

  const rejected = await submit(dispatch, ['create-subtask', '--summary', 'x', '--agent', 'backend-agent']);
  assert.notEqual(rejected.code, 0);

  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(dispatch.stateDir, 'a2a-chain.json'), 'utf8')),
    afterFirst
  );
  assert.equal(await client.xLen(STREAM), 1);
});

// ---------------------------------------------------------------------------
// REQ-02/REQ-03 — rejection at construction, naming the field, before any write
// ---------------------------------------------------------------------------

const ARGUMENT_REJECTIONS = [
  {
    id: 'create-subtask with no summary',
    args: ['create-subtask', '--description', 'd', '--agent', 'backend-agent'],
    expect: /--summary is required for "create-subtask" — it becomes data\.summary/,
  },
  {
    id: 'create-subtask with no description (approved tightening 1)',
    args: ['create-subtask', '--summary', 's', '--agent', 'backend-agent'],
    expect: /--description is required for "create-subtask" — it becomes data\.description/,
  },
  {
    id: 'create-subtask with no agentFieldValue (approved tightening 2)',
    args: ['create-subtask', '--summary', 's', '--description', 'd'],
    expect: /--agent is required for "create-subtask" — it becomes data\.agentFieldValue/,
  },
  {
    id: 'create-subtask naming a specification artifact but no requirement',
    args: ['create-subtask', '--summary', 's', '--description', 'd', '--agent', 'backend-agent',
      '--specification-artifact', 'ART-1'],
    expect: /--specification-artifact and --specification-requirement go together/,
  },
  {
    id: 'reassign with no agent',
    args: ['reassign'],
    expect: /--agent is required for "reassign" — it becomes data\.agentFieldValue/,
  },
  {
    id: 'comment with no text',
    args: ['comment'],
    expect: /--text is required for "comment"/,
  },
  {
    id: 'completed with a pull-request summary but no pull request',
    args: ['completed', '--text', 't', '--pull-request-summary', 's'],
    expect: /--pull-request-summary describes the pull request named by --pull-request/,
  },
  {
    id: 'an operation that does not exist',
    args: ['set-blocked', '--text', 't'],
    expect: /there is no "set-blocked" operation/,
  },
  {
    id: 'a reference on reassign, which consumes none',
    args: ['reassign', '--agent', 'backend-agent', '--reference-file', 'src/app.js'],
    expect: /Unknown option '--reference-file'/,
  },
  {
    id: 'a reference on create-subtask, which consumes none',
    args: ['create-subtask', '--summary', 's', '--description', 'd', '--agent', 'backend-agent',
      '--reference-file', 'src/app.js'],
    expect: /Unknown option '--reference-file'/,
  },
  {
    id: 'a reference on completed, which consumes none',
    args: ['completed', '--text', 't', '--reference-file', 'src/app.js'],
    expect: /Unknown option '--reference-file'/,
  },
  {
    id: 'an id offered as an argument',
    args: ['comment', '--text', 't', '--reference-message-id', 'msg-1'],
    expect: /Unknown option '--reference-message-id'/,
  },
  {
    id: 'a bare positional argument',
    args: ['comment', 'a note'],
    expect: /unexpected argument "a note"/,
  },
];

for (const testCase of ARGUMENT_REJECTIONS) {
  test(`REQ-02/REQ-03: ${testCase.id} is rejected at construction, before any Streams write`, async () => {
    const dispatch = newDispatch();
    const result = await submit(dispatch, testCase.args);
    assert.notEqual(result.code, 0, 'the exit status must be non-zero');
    assert.match(result.stderr, testCase.expect, 'the failing argument is named on stderr');
    assert.equal(await client.xLen(STREAM), 0, 'nothing may reach the stream');
  });
}

test('row 49: --reference-function with no --reference-file is refused on every operation that takes a reference', async () => {
  // `withReference` drops a function with no file, so the value reached nothing
  // and the agent was never told — while the tool's other two paired-flag cases
  // were both enforced. These four are every operation that takes a reference.
  for (const operation of ['comment', 'progress', 'input-required', 'auth-required']) {
    const dispatch = newDispatch();
    const result = await submit(dispatch, [operation, '--text', 'a note', '--reference-function', 'up']);
    assert.notEqual(result.code, 0, `"${operation}" accepted --reference-function with no --reference-file`);
    assert.match(result.stderr, /--reference-function names the context inside the file --reference-file names, which was not given/,
      `"${operation}" must name the missing flag`);
    assert.equal(await client.xLen(STREAM), 0, `"${operation}" wrote to the stream`);
  }
});

test('REQ-03: a session with no dispatch context is refused, naming the variables', async () => {
  const dispatch = newDispatch();
  const result = await submit(dispatch, ['comment', '--text', 'hello'], {
    env: { A2A_TASK_ID: '', A2A_LAST_MESSAGE_ID: '' },
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /A2A_TASK_ID/);
  assert.match(result.stderr, /A2A_LAST_MESSAGE_ID/);
  assert.equal(await client.xLen(STREAM), 0);
});

// ---------------------------------------------------------------------------
// V6 Durable A2A Message Record REQ-12 — every message names its session
// ---------------------------------------------------------------------------

test('REQ-12: every operation\'s message carries the harness session id as metadata.sessionId', async () => {
  for (const { name, args } of CASES) {
    await client.del(STREAM);
    const dispatch = newDispatch();
    const entry = await onlyEntry(await submit(dispatch, args));
    assert.deepEqual(entry.payload.message.metadata, { sessionId: SESSION_ID },
      `"${name}" must carry the session id CLAUDE_CODE_SESSION_ID names, and nothing else in metadata`);
  }
});

test('REQ-12: each run\'s own session id is the one written, not one shared across runs', async () => {
  const first = await onlyEntry(await submit(newDispatch(), ['comment', '--text', 'one'],
    { env: { CLAUDE_CODE_SESSION_ID: 'session-one' } }));
  await client.del(STREAM);
  const second = await onlyEntry(await submit(newDispatch(), ['comment', '--text', 'two'],
    { env: { CLAUDE_CODE_SESSION_ID: 'session-two' } }));
  assert.equal(first.payload.message.metadata.sessionId, 'session-one');
  assert.equal(second.payload.message.metadata.sessionId, 'session-two');
});

test('REQ-12: with CLAUDE_CODE_SESSION_ID unset the tool refuses, naming the cause, even beside a transcript', async () => {
  // A transcript the harness wrote, where a guess would look: the tool must
  // not take the session id from it, because parallel runs in one container
  // would make "the most recent transcript" ambiguous.
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const projectsDir = path.join(home, '.claude', 'projects', '-workspace');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.writeFileSync(path.join(projectsDir, `${crypto.randomUUID()}.jsonl`), '{"type":"user"}\n');

  const dispatch = newDispatch();
  const result = await submit(dispatch, ['comment', '--text', 'hello'], {
    env: { HOME: home }, unset: ['CLAUDE_CODE_SESSION_ID'],
  });
  assert.notEqual(result.code, 0, 'a submission without a session id must not be published');
  assert.match(result.stderr, /CLAUDE_CODE_SESSION_ID is not set/);
  assert.match(result.stderr, /Nothing was published/);
  assert.equal(await client.xLen(STREAM), 0, 'nothing reaches the gateway stream');
});

test('REQ-12: an empty CLAUDE_CODE_SESSION_ID is refused like an unset one', async () => {
  const result = await submit(newDispatch(), ['comment', '--text', 'hello'], { env: { CLAUDE_CODE_SESSION_ID: '' } });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /CLAUDE_CODE_SESSION_ID is not set/);
  assert.equal(await client.xLen(STREAM), 0);
});

// ---------------------------------------------------------------------------
// REQ-01 — a fault injected into the constructor is caught by the validator
// ---------------------------------------------------------------------------

// The constructor's own copy is patched, so the validator is the only thing
// standing between the fault and the stream. The fields these faults break are
// exactly the ones no argument can set, which is what makes them unreachable
// from this entry point rather than merely unlikely.
function faultyDispatch(find, replace) {
  const dispatch = newDispatch();
  const source = fs.readFileSync(dispatch.tool, 'utf8');
  assert.ok(source.includes(find), `the fault injection site "${find}" must exist in a2a-submit.js`);
  fs.writeFileSync(dispatch.tool, source.replace(find, replace));
  return dispatch;
}

test('REQ-01: a constructor that drops the role is stopped by the validator, not published', async () => {
  const dispatch = faultyDispatch("    role: 'agent',\n", '');
  const result = await submit(dispatch, ['comment', '--text', 'hello']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /message\.role must be one of client\/agent/);
  assert.equal(await client.xLen(STREAM), 0);
});

test('row 37: a constructor that submits as the client role is stopped by the validator, not published', async () => {
  // The validator is stricter than the schema here on purpose: both A2A roles
  // are well-formed messages, but only `agent` is a submission, and the gateway
  // drops the other one after the durable write.
  const dispatch = faultyDispatch("    role: 'agent',\n", "    role: 'client',\n");
  const result = await submit(dispatch, ['comment', '--text', 'hello']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /message\.role must be "agent"/);
  assert.equal(await client.xLen(STREAM), 0);
});

test('REQ-01: a constructor that leaves a Part unwrapped is stopped by the validator, not published', async () => {
  const dispatch = faultyDispatch('    parts,\n', '    parts: parts[0],\n');
  const result = await submit(dispatch, ['comment', '--text', 'hello']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /message\.parts must be a non-empty array of Parts/);
  assert.equal(await client.xLen(STREAM), 0);
});

// ---------------------------------------------------------------------------
// Rows 9 and 35 — what the exit status means after the connection is opened
// ---------------------------------------------------------------------------

test('row 9: an unreachable Redis exits non-zero within seconds instead of retrying for ever', async () => {
  // Port 1 is privileged and nothing listens on it: the connection is refused
  // immediately and every retry is refused the same way, which is the shape
  // that used to loop until the subscriber's 30-minute session kill.
  const dispatch = newDispatch();
  const started = Date.now();
  const result = await submit(dispatch, ['comment', '--text', 'nobody is listening'], {
    env: { REDIS_HOST: '127.0.0.1', REDIS_PORT: '1' },
  });
  const elapsed = Date.now() - started;

  assert.notEqual(result.code, 0, 'nothing was published, so the exit status must say so');
  assert.match(result.stderr, /Failed to durably enqueue the "comment" submission/);
  assert.match(result.stderr, /redis:\/\/127\.0\.0\.1:1 is unreachable/,
    'the reason names the unreachable server, on stderr');
  assert.match(result.stderr, /gave up after 3 connection attempts/);
  assert.ok(elapsed < 30000, `the tool must give up in seconds, not hang: took ${elapsed} ms`);
  assert.equal(await client.xLen(STREAM), 0);
});

test('row 35: a chain record that fails after a successful publish warns but still exits 0', async () => {
  const dispatch = newDispatch();
  // The chain file's own path, occupied by a non-empty directory: readChain
  // falls back to {}, the temporary file is written, and the atomic rename onto
  // a directory fails — the one recordChain failure that happens *after* the
  // XADD, which is the case the exit code used to misreport.
  const chainFile = path.join(dispatch.stateDir, 'a2a-chain.json');
  fs.mkdirSync(chainFile);
  fs.writeFileSync(path.join(chainFile, 'occupied'), 'x');

  const result = await submit(dispatch, ['create-subtask',
    '--summary', 'Frontend Agent: wire the form',
    '--description', 'Bind the new endpoint to the signup form.',
    '--agent', 'frontend-agent']);

  // The tool's own contract — its usage text and the a2a-submit skill — is that
  // a non-zero exit means nothing was published and the call should be made
  // again. A re-run of create-subtask materialises a second subtask, since
  // handleCreateSubtask's idempotency key is the envelope id.
  assert.equal(result.code, 0,
    `the submission was published, so the exit status must not say otherwise: ${result.stderr}`);
  assert.match(result.stdout, /^Accepted: create-subtask on task HW-1 /m,
    'the accepted line is still printed');
  assert.match(result.stderr, /Published, but could not record the chain for task HW-1/,
    'the flattened chain is still reported, on stderr');
  const published = await entries();
  assert.equal(published.length, 1,
    'exactly one entry, and nothing telling the agent to create a second subtask');
});

// ---------------------------------------------------------------------------
// The usage text, which the a2a-submit skill defers argument syntax to
// ---------------------------------------------------------------------------

test('the usage text names every operation and its arguments', async () => {
  const dispatch = newDispatch();
  const result = await submit(dispatch, ['help']);
  assert.equal(result.code, 0, result.stderr);

  for (const operation of [
    'comment', 'progress', 'input-required', 'auth-required', 'reassign',
    'create-subtask', 'completed', 'failed', 'canceled', 'rejected',
  ]) {
    assert.match(result.stdout, new RegExp(`\\n  ${operation}  \\(state: `), `${operation} is missing from the usage text`);
  }

  for (const flag of [
    '--text', '--reference-file', '--reference-function', '--agent', '--summary',
    '--description', '--specification-artifact', '--specification-requirement',
    '--artifact-link', '--pull-request', '--pull-request-summary',
  ]) {
    assert.ok(result.stdout.includes(flag), `${flag} is missing from the usage text`);
  }

  // No id is an argument, and the usage text says where they come from instead.
  assert.doesNotMatch(result.stdout, /--message-id|--task-id|--context-id|--reference-message-id/);
  assert.match(result.stdout, /reads them from the dispatch/);
});

test('help for one operation lists only that operation', async () => {
  const dispatch = newDispatch();
  const result = await submit(dispatch, ['help', 'create-subtask']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /create-subtask/);
  assert.doesNotMatch(result.stdout, /\n  reassign  \(state: /);
});

// ---------------------------------------------------------------------------
// Agent Commons REQ-02's acceptance clause about this tool: "invoking the
// constructor by name from that session runs it — no node and no path"
// ---------------------------------------------------------------------------

test('the per-dispatch snapshot marks the constructor executable, and it runs by bare name from PATH', async () => {
  const { createSnapshot, removeSnapshot } = require('../../dispatch-snapshot');

  // A stand-in for the mounted /agent-docs, holding the real tools. Every entry
  // the snapshot carries has to be there, modules and handbooks included:
  // a dispatch that cannot carry one fails rather than leaving it on the mount
  // (Agent Commons REQ-02, Amendment 1).
  const source = fs.mkdtempSync(path.join(root, 'agent-docs-source-'));
  fs.cpSync(__dirname, path.join(source, 'commons', 'tools'), {
    recursive: true,
    filter: src => !src.endsWith('.test.js'),
  });
  fs.mkdirSync(path.join(source, 'commons', 'skills'));
  fs.mkdirSync(path.join(source, 'modules', 'core', 'instructions'), { recursive: true });
  fs.writeFileSync(path.join(source, 'modules', 'core', 'instructions', 'devops-agent.md'), '# DevOps Agent\n');
  fs.writeFileSync(path.join(source, 'DEVOPS_HANDBOOK_v1.md'), '# DevOps handbook\n');
  fs.writeFileSync(path.join(source, 'DESKTOP_HANDBOOK_v1.md'), '# Desktop handbook\n');

  const snapshot = createSnapshot({ source, root: fs.mkdtempSync(path.join(root, 'snapshot-root-')) });
  try {
    assert.ok(snapshot.executables.includes('tools/a2a-submit.js'),
      'a file starting with #! is marked executable by the snapshot');

    const result = await new Promise(resolve => {
      execFile('a2a-submit.js', ['help'], {
        env: {
          ...process.env,
          PATH: `${snapshot.toolsDir}:${process.env.PATH}`,
          VERTAIR_COMMONS_DIR: snapshot.commonsDir,
        },
      }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }));
    });

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Usage: a2a-submit\.js <operation> \[arguments\]/);
  } finally {
    removeSnapshot(snapshot);
  }
});

// ---------------------------------------------------------------------------
// PM Agents REQ-12, REQ-14, REQ-15, REQ-17, REQ-25 — the submit tool's entry
// for each gateway operation PM Agents adds. Each is published exactly as the
// gateway reads it (services/scrummaster/src/pmAgents.gateway.test.js runs the
// same tool into the gateway).
// ---------------------------------------------------------------------------

const DECISION_RECORD = {
  id: '6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f',
  question: 'Which store?',
  background: 'Two stores exist.',
  premises: [{ statement: 'Both are supported', kind: 'choice', binding: null }],
  options: [
    { number: 1, whatHappens: 'Use A', example: 'a', cost: 'low' },
    { number: 2, whatHappens: 'Use B', example: 'b', cost: 'high' },
    { number: 3, whatHappens: 'Need more info', example: '—', cost: '—' },
  ],
  menuPick: 1,
  chosen: 2,
  reason: 'no reason given',
  decidedBy: 'owner',
  decidedAt: '2026-12-21T10:00:00+00:00',
  workItemIds: ['7a1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f'],
};

const STORY_DETAIL = {
  behavior: 'b', acceptanceCriteria: 'a', constraints: 'c', edgeCases: 'e', outOfScope: '',
};

const PM_CASES = [
  {
    name: 'create-work-item (a story: no parent, story detail, specification link)',
    args: ['create-work-item', '--type', 'story', '--display-name', 'REQ-04 Requirement resolution', '--status', 'proposed',
      '--agent', 'refinement-agent', '--story-detail', JSON.stringify(STORY_DETAIL),
      '--specification-artifact', 'artifact-spec', '--specification-requirement', 'REQ-04'],
    data: {
      operation: 'create_work_item', type: 'story', displayName: 'REQ-04 Requirement resolution', status: 'proposed',
      agentFieldValue: 'refinement-agent', storyDetail: STORY_DETAIL,
      specificationLink: { artifactId: 'artifact-spec', requirementId: 'REQ-04' },
    },
  },
  {
    name: 'create-work-item (a task waiting on its blockers)',
    args: ['create-work-item', '--type', 'task', '--parent', 'story-1', '--display-name', 'audit-pass 1',
      '--status', 'waiting-on-dependency', '--agent', 'pm-drafting-agent'],
    data: {
      operation: 'create_work_item', type: 'task', parentId: 'story-1', displayName: 'audit-pass 1',
      status: 'waiting-on-dependency', agentFieldValue: 'pm-drafting-agent',
    },
  },
  {
    name: 'create-link',
    args: ['create-link', '--from', 'check-1', '--to', 'pass-1', '--link-type', 'blocks'],
    data: { operation: 'create_link', fromWorkItemId: 'check-1', toWorkItemId: 'pass-1', linkType: 'blocks' },
  },
  {
    name: 'create-work-item (a step item)',
    args: ['create-work-item', '--type', 'urn:vertair:ontology:lifecycleStep2', '--parent', 'version-1',
      '--display-name', '2 Draft the PRD', '--status', 'proposed'],
    data: {
      operation: 'create_work_item', type: 'urn:vertair:ontology:lifecycleStep2', parentId: 'version-1',
      displayName: '2 Draft the PRD', status: 'proposed',
    },
  },
  {
    name: 'create-work-item (a drafting task)',
    args: ['create-work-item', '--type', 'task', '--parent', 'step-2', '--display-name', 'Draft the PRD',
      '--description', 'Major-version PRD in prds/v9', '--status', 'ready', '--agent', 'pm-drafting-agent'],
    data: {
      operation: 'create_work_item', type: 'task', parentId: 'step-2', displayName: 'Draft the PRD',
      description: 'Major-version PRD in prds/v9', status: 'ready', agentFieldValue: 'pm-drafting-agent',
    },
  },
  {
    name: 'add-artifact-link',
    args: ['add-artifact-link', '--work-item', 'step-2', '--artifact', 'artifact-9'],
    data: { operation: 'add_artifact_link', workItemId: 'step-2', artifactId: 'artifact-9' },
  },
  {
    name: 'create-person-task (an open decision)',
    args: ['create-person-task', '--user', 'owner', '--parent', 'step-2', '--display-name', 'Decide the store',
      '--description', 'Question key: k-1\n### Decision 1: Which store?', '--artifact', 'artifact-9',
      '--record-task-description', 'Question key: k-1'],
    data: {
      operation: 'create_person_task', assigneeUser: 'owner', parentId: 'step-2', displayName: 'Decide the store',
      description: 'Question key: k-1\n### Decision 1: Which store?', artifactId: 'artifact-9',
      recordTaskDescription: 'Question key: k-1',
    },
  },
  {
    name: "create-person-task (a person's task asking for a fact)",
    args: ['create-person-task', '--user', 'owner', '--parent', 'step-2', '--display-name', 'Which port?',
      '--description', 'Question key: k-2\nAnswer on the adjudication task.'],
    data: {
      operation: 'create_person_task', assigneeUser: 'owner', parentId: 'step-2', displayName: 'Which port?',
      description: 'Question key: k-2\nAnswer on the adjudication task.',
    },
  },
  {
    name: 'record-decision',
    args: ['record-decision', '--record', JSON.stringify(DECISION_RECORD)],
    data: { operation: 'record_decision', record: DECISION_RECORD },
  },
  {
    name: 'update-open-decision',
    args: ['update-open-decision', '--text', 'Recorded as decision 6f1c2d3e.', '--close', 'true'],
    text: 'Recorded as decision 6f1c2d3e.',
    data: { operation: 'update_open_decision', close: true },
  },
  {
    name: 'update-open-decision (comment only)',
    args: ['update-open-decision', '--text', 'Re-presented as a new open decision.'],
    text: 'Re-presented as a new open decision.',
    data: { operation: 'update_open_decision' },
  },
];

for (const testCase of PM_CASES) {
  test(`PM Agents: the constructor accepts and publishes "${testCase.name}"`, async () => {
    const published = await onlyEntry(await submit(newDispatch(), testCase.args));
    const message = published.payload.message;
    assert.equal(published.payload.state, 'working');
    assert.deepEqual(dataPart(message).data, testCase.data);
    if (testCase.text) assert.equal(textPart(message).text, testCase.text);
    else assert.equal(textPart(message), undefined);
    assert.deepEqual(message.metadata, { sessionId: SESSION_ID }, 'the session the gateway names a PM Agent write by');
  });
}

test('PM Agents: each operation refuses a request missing what it needs, and publishes nothing', async () => {
  const refusals = [
    [['create-work-item', '--type', 'task', '--parent', 'p', '--display-name', 'x'], /--status is required/],
    [['create-work-item', '--type', 'task', '--parent', 'p', '--display-name', 'x', '--status', 'done'], /--status is "proposed", "ready" or "waiting-on-dependency"/],
    [['create-work-item', '--type', 'task', '--display-name', 'x', '--status', 'ready'], /--parent is required for "create-work-item" unless --type is "story"/],
    [['create-work-item', '--type', 'story', '--display-name', 'x', '--status', 'proposed', '--specification-artifact', 'a'], /--specification-artifact and --specification-requirement go together/],
    [['create-work-item', '--type', 'story', '--display-name', 'x', '--status', 'proposed', '--story-detail', '{no'], /--story-detail is not JSON/],
    [['create-work-item', '--type', 'story', '--display-name', 'x', '--status', 'proposed', '--story-detail', '[1]'], /--story-detail is a JSON object/],
    [['create-link', '--from', 'a', '--to', 'b'], /--link-type is required/],
    [['create-link', '--from', 'a', '--link-type', 'blocks'], /--to is required/],
    [['add-artifact-link', '--work-item', 'p'], /--artifact is required/],
    [['create-person-task', '--user', 'owner', '--parent', 'p', '--display-name', 'x'], /--description is required/],
    [['record-decision', '--record', '{not json'], /--record is not JSON/],
    [['record-decision', '--record', '[1,2]'], /--record is a JSON object/],
    [['update-open-decision', '--close', 'true'], /--text is required/],
    [['update-open-decision', '--text', 'x', '--close', 'yes'], /--close is "true" or "false"/],
  ];
  for (const [args, expected] of refusals) {
    await client.del(STREAM);
    const result = await submit(newDispatch(), args);
    assert.notEqual(result.code, 0, `${args[0]} must be refused: ${args.join(' ')}`);
    assert.match(result.stderr, expected);
    assert.equal((await entries()).length, 0, 'nothing was published');
  }
});

test('PM Agents: the usage text names each new operation', async () => {
  const result = await submit(newDispatch(), ['help']);
  assert.equal(result.code, 0, result.stderr);
  for (const operation of ['create-work-item', 'add-artifact-link', 'create-person-task', 'record-decision', 'update-open-decision', 'create-link']) {
    assert.match(result.stdout, new RegExp(`\\n  ${operation}  \\(state: working\\)`), `${operation} is missing from the usage text`);
  }
});

// ---------------------------------------------------------------------------
// Coding-Agent Tool Suite REQ-02 / PRD AC-04 — the first tool refuses a
// malformed subtask payload before the gateway, saying what to fix. Each case
// runs the real tool as a child process and observes the gateway stream, which
// must stay empty (INV-01).
// ---------------------------------------------------------------------------

const CREATE_SUBTASK_COMPLETE = [
  '--summary', 'Add the export endpoint',
  '--description', 'Expose GET /export and test it',
  '--agent', 'backend-agent',
];

function without(args, flag) {
  const at = args.indexOf(flag);
  return [...args.slice(0, at), ...args.slice(at + 2)];
}

test('AC-04 missing field: create-subtask without --agent is refused, naming the flag and its wire field, and publishes nothing', async () => {
  const dispatch = newDispatch();
  const result = await submit(dispatch, ['create-subtask', ...without(CREATE_SUBTASK_COMPLETE, '--agent')]);
  assert.notEqual(result.code, 0, 'the exit status must be non-zero');
  assert.match(result.stderr, /"create-subtask" is missing something, so nothing was published:/);
  assert.match(result.stderr, /--agent is required for "create-subtask" — it becomes data\.agentFieldValue/);
  assert.match(result.stderr, /a2a-submit\.js help create-subtask/, 'the help command to run is named');
  assert.equal(await client.xLen(STREAM), 0, 'nothing may reach the gateway stream');
});

test('AC-04 missing field: an empty --agent is refused like a missing one', async () => {
  const dispatch = newDispatch();
  const result = await submit(dispatch, ['create-subtask', ...without(CREATE_SUBTASK_COMPLETE, '--agent'), '--agent', '']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /--agent is required for "create-subtask" — it becomes data\.agentFieldValue/);
  assert.equal(await client.xLen(STREAM), 0);
});

test('AC-04 malformed input: create-subtask with an unknown flag is refused, naming the flag and printing the operation\'s usage', async () => {
  const dispatch = newDispatch();
  const result = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE, '--agnet', 'backend-agent']);
  assert.notEqual(result.code, 0, 'the exit status must be non-zero');
  assert.match(result.stderr, /Unknown option '--agnet'/, 'the unknown flag is named');
  assert.match(result.stderr, /create-subtask {2}\(state: /, "the operation's usage follows");
  assert.match(result.stderr, /--agent\b/, 'the usage names the flag to use instead');
  assert.match(result.stderr, /Nothing was published\./);
  assert.equal(await client.xLen(STREAM), 0, 'nothing may reach the gateway stream');
});

test('AC-04 malformed input: a flag given no value is refused with the usage, and publishes nothing', async () => {
  const dispatch = newDispatch();
  const result = await submit(dispatch, ['create-subtask', '--summary', 's', '--description', 'd', '--agent']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /--agent/);
  assert.match(result.stderr, /create-subtask {2}\(state: /);
  assert.match(result.stderr, /Nothing was published\./);
  assert.equal(await client.xLen(STREAM), 0);
});

test('AC-04 malformed input: a bare word is refused, saying every value goes with a named flag', async () => {
  const dispatch = newDispatch();
  const result = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE, 'stray']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /unexpected argument "stray" — every value goes with a named flag\./);
  assert.match(result.stderr, /Nothing was published\./);
  assert.equal(await client.xLen(STREAM), 0);
});

test('AC-04 malformed input: a JSON object offered as an argument is refused, because the tool takes flags only', async () => {
  const dispatch = newDispatch();
  const result = await submit(dispatch, ['create-subtask', '{"operation":"create_subtask","summary":"s"']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /unexpected argument/);
  assert.match(result.stderr, /Nothing was published\./);
  assert.equal(await client.xLen(STREAM), 0);
});

test('AC-04: --specification-artifact without --specification-requirement is refused naming both flags, and the reverse likewise', async () => {
  for (const [given, other] of [
    ['--specification-artifact', '--specification-requirement'],
    ['--specification-requirement', '--specification-artifact'],
  ]) {
    const dispatch = newDispatch();
    const result = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE, given, 'X']);
    assert.notEqual(result.code, 0, `${given} alone`);
    assert.ok(result.stderr.includes(given) && result.stderr.includes(other), `${given} alone names both flags`);
    assert.match(result.stderr, /go together: give both or neither/);
    assert.equal(await client.xLen(STREAM), 0);
  }
});

test('AC-04: the complete create-subtask is published, so the refusals above are the checks and not a tool that refuses everything', async () => {
  const dispatch = newDispatch();
  const entry = await onlyEntry(await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE]));
  const data = dataPart(entry.payload.message).data;
  assert.equal(data.operation, 'create_subtask');
  assert.equal(data.agentFieldValue, 'backend-agent');
});

test('AC-04: the help lists no create-subtask flag that takes a JSON payload', async () => {
  const dispatch = newDispatch();
  const result = await submit(dispatch, ['help']);
  assert.equal(result.code, 0, result.stderr);
  const block = result.stdout.split(/\n(?=  \S)/).find(b => /^ {2}create-subtask {2}\(state: /.test(`\n${b}`.replace(/^\n/, '')));
  assert.ok(block, 'the usage has a create-subtask section');
  const flags = [...block.matchAll(/--[a-z][a-z-]*/g)].map(m => m[0]);
  assert.ok(flags.includes('--agent'), 'the section lists the flags');
  for (const flag of flags) {
    // `--writes-file` takes one path of the repository, not a file of content
    // (Refinement Blockers and Write Sets REQ-03).
    if (flag === '--writes-file') continue;
    assert.doesNotMatch(flag, /json|payload|stdin|body|file$/, `${flag} must not take a payload`);
  }
  assert.doesNotMatch(block, /\bJSON\b/i);
});

// ---------------------------------------------------------------------------
// Refinement Blockers and Write Sets REQ-01 to REQ-04, against a stand-in Core
// ---------------------------------------------------------------------------

const SIBLING = '0b9d6a52-1f3c-4c0e-8f1a-2d5e6a7b8c9d';
const OTHER_STORY_CHILD = '7c1e4d2a-9b3f-4a6e-8d10-5e2f3a4b6c71';
const UNKNOWN_ID = '11111111-2222-4333-8444-555555555555';

// A stand-in for Core's `GET /work-items?parentId=`: the children of each
// story it knows, and a count of the requests it answered.
async function standInCore(children) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    const url = new URL(req.url, 'http://stand-in');
    const parent = url.searchParams.get('parentId');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify((children[parent] || []).map(id => ({ id, parent_id: parent }))));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

// A port nothing listens on, for "Core is down".
async function deadCoreUrl() {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  await new Promise(resolve => server.close(resolve));
  return url;
}

test('RB REQ-01: create-subtask prints a UUID as "subtask <id>" and the message carries the same UUID as subtaskId', async () => {
  const dispatch = newDispatch();
  const result = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE]);
  const entry = await onlyEntry(result);
  const printed = result.stdout.match(new RegExp(`, subtask (${UUID_PATTERN.source})\\)`));
  assert.ok(printed, `the success line names the subtask: ${result.stdout}`);
  assert.equal(dataPart(entry.payload.message).data.subtaskId, printed[1]);
});

test('RB REQ-01: two calls mint two different ids, and another operation sends none', async () => {
  const dispatch = newDispatch();
  const first = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE]);
  const second = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE]);
  const [a, b] = [first, second].map(r => r.stdout.match(new RegExp(`subtask (${UUID_PATTERN.source})`))[1]);
  assert.notEqual(a, b);
  const comment = await submit(dispatch, ['comment', '--text', 'x']);
  assert.doesNotMatch(comment.stdout, /subtask /);
});

test('RB REQ-02: a blocker printed by an earlier call of the session is accepted without a request to Core', async () => {
  const core = await standInCore({});
  try {
    const dispatch = newDispatch();
    const env = { VERTAIR_CORE_URL: core.url };
    const first = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE], { env });
    const id = first.stdout.match(new RegExp(`subtask (${UUID_PATTERN.source})`))[1];
    const second = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE, '--blocked-by', id, '--blocked-by', id], { env });
    assert.equal(second.code, 0, second.stderr);
    const [, entry] = await entries();
    assert.deepEqual(dataPart(entry.payload.message).data.blockedBy, [id], 'duplicates are removed');
    assert.deepEqual(core.requests, [], 'Core was not asked');
  } finally {
    await core.close();
  }
});

test('RB REQ-02: a blocker that Core lists under the story is accepted', async () => {
  const core = await standInCore({ [TASK_ID]: [SIBLING], 'OTHER-1': [OTHER_STORY_CHILD] });
  try {
    const dispatch = newDispatch();
    const result = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE, '--blocked-by', SIBLING],
      { env: { VERTAIR_CORE_URL: core.url } });
    const entry = await onlyEntry(result);
    assert.deepEqual(dataPart(entry.payload.message).data.blockedBy, [SIBLING]);
    assert.deepEqual(core.requests, [`/work-items?parentId=${TASK_ID}`]);
  } finally {
    await core.close();
  }
});

test('RB REQ-02: the story itself, a child of another story, an unknown id and the word "backend" are each refused, with nothing published', async () => {
  const core = await standInCore({ [TASK_ID]: [SIBLING], 'OTHER-1': [OTHER_STORY_CHILD] });
  try {
    for (const value of [TASK_ID, OTHER_STORY_CHILD, UNKNOWN_ID, 'backend']) {
      const dispatch = newDispatch();
      const result = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE, '--blocked-by', SIBLING, '--blocked-by', value],
        { env: { VERTAIR_CORE_URL: core.url } });
      assert.notEqual(result.code, 0, value);
      assert.ok(result.stderr.includes(`"${value}" is not a sibling subtask of this story`), `${value}: ${result.stderr}`);
      assert.doesNotMatch(result.stderr, /could not be read/);
      assert.equal(await client.xLen(STREAM), 0, `${value}: nothing on the stream`);
    }
  } finally {
    await core.close();
  }
});

test('RB REQ-02: an id outside the session record is refused as unreadable while Core is down', async () => {
  const dispatch = newDispatch();
  const result = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE, '--blocked-by', SIBLING],
    { env: { VERTAIR_CORE_URL: await deadCoreUrl() } });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, new RegExp(`"${SIBLING}" was not created by this session, and Core could not be read`));
  assert.match(result.stderr, /Try again/);
  assert.equal(await client.xLen(STREAM), 0);
});

test('RB REQ-02: an id the tool cannot record locally still succeeds, with a warning', async () => {
  const dispatch = newDispatch();
  const record = path.join(dispatch.stateDir, 'a2a-subtasks.json');
  fs.mkdirSync(record);
  fs.writeFileSync(path.join(record, 'occupied'), 'x');
  const result = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /Published, but could not record subtask/);
  assert.equal(await client.xLen(STREAM), 1);
});

test('RB REQ-03: --writes-file and --writes-service are carried as writesFiles and writesServices, without duplicates', async () => {
  const dispatch = newDispatch();
  const entry = await onlyEntry(await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE,
    '--writes-file', 'src/api/', '--writes-file', 'src/api/users.ts', '--writes-file', 'src/api/',
    '--writes-service', 'database', '--writes-service', 'database']));
  const data = dataPart(entry.payload.message).data;
  assert.deepEqual(data.writesFiles, ['src/api/', 'src/api/users.ts']);
  assert.deepEqual(data.writesServices, ['database']);
});

test('RB REQ-03: --writes-service alone is refused, and with --writes-file it is accepted', async () => {
  const dispatch = newDispatch();
  const alone = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE, '--writes-service', 'database']);
  assert.notEqual(alone.code, 0);
  assert.match(alone.stderr, /--writes-service is given without --writes-file/);
  assert.equal(await client.xLen(STREAM), 0);
  const both = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE, '--writes-service', 'database', '--writes-file', 'db/schema.sql']);
  assert.equal(both.code, 0, both.stderr);
});

test('RB REQ-03: a path that breaks the format is refused, naming the entry, and nothing is published', async () => {
  for (const entry of ['', '/src/api', './src', 'src/../lib', 'src//api', 'src\\api', 'src/*.ts']) {
    const dispatch = newDispatch();
    const result = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE, '--writes-file', entry]);
    assert.notEqual(result.code, 0, JSON.stringify(entry));
    assert.ok(result.stderr.includes(`writesFiles entry "${entry}"`), `${JSON.stringify(entry)}: ${result.stderr}`);
    assert.equal(await client.xLen(STREAM), 0);
  }
  const dispatch = newDispatch();
  const brackets = await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE, '--writes-file', 'src/app/[id]/page.tsx', '--writes-file', 'CLAUDE.md']);
  assert.equal(brackets.code, 0, brackets.stderr);
});

test('RB REQ-04: a create-subtask with no write-set flag carries neither field, which is the undeclared form', async () => {
  const dispatch = newDispatch();
  const entry = await onlyEntry(await submit(dispatch, ['create-subtask', ...CREATE_SUBTASK_COMPLETE]));
  const data = dataPart(entry.payload.message).data;
  assert.equal('writesFiles' in data, false);
  assert.equal('writesServices' in data, false);
  assert.equal('blockedBy' in data, false);
});

test('RB REQ-01 to REQ-03: the usage text and the skill document the three flags', async () => {
  const dispatch = newDispatch();
  const result = await submit(dispatch, ['help', 'create-subtask']);
  for (const flag of ['--blocked-by', '--writes-file', '--writes-service']) {
    assert.match(result.stdout, new RegExp(`${flag} <value> \\(repeatable\\)  optional`));
  }
});
