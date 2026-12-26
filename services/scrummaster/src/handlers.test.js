'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const axios = require('axios');

require('../test/support/agentDocs').useAgentDocs();
process.env.PROJECTS_CONFIG_PATH = path.join(__dirname, '../config/projects.json');

const redis = require('./redis');
const streams = require('./streams');
const registry = require('./registry');
const jenkins = require('./jenkins');
const canonicalWorkItems = require('./canonicalWorkItems');
const taskStore = require('./a2a/taskStore');
const schema = require('./a2a/schema');
const { dispatchTask, handleDone, handleReleaseRequested, handleReleaseAbandoned, findBlockedMarker } = require('./handlers');

// The shape dispatchConsumer.js's issueLikeFromCanonical builds, which from
// v5.1 is the only issue-like object any dispatch path passes in: `key` is the
// work item's canonical id in every mode.
const ISSUE = {
  key: 'wi-42-canonical',
  externalKey: null,
  jiraProjectKey: 'GANG',
  projectName: 'hello-world',
  parent: null,
};

function mockPublish(t) {
  const published = [];
  t.mock.method(redis, 'getClient', () => ({}));
  t.mock.method(streams, 'publish', async (_client, stream, envelope, opts) => {
    published.push({ stream, envelope, opts });
    return { deduped: false, entryId: '0-1', messageId: envelope.messageId };
  });
  return published;
}

test.beforeEach(() => taskStore._reset());

// dispatchTask is the sole place that builds and publishes an A2A Task
// dispatch/continuation envelope: one Task per work item for its whole
// lifecycle.

test('dispatchTask publishes a schema-valid Message payload for a fresh Task', async (t) => {
  const published = mockPublish(t);
  const agent = registry.getAgent('backend-agent');

  await dispatchTask(ISSUE, agent, {
    dispatchId: 'wh-1',
    promptFactory: (task, message) => `prompt referencing ${task.id}/${task.contextId}/${message.messageId}`,
  });

  assert.equal(published.length, 1);
  const { stream, envelope, opts } = published[0];
  assert.equal(stream, 'vertair:agent:hello-world:backend');
  assert.equal(envelope.kind, 'task');
  assert.equal(envelope.taskId, ISSUE.key);
  schema.validateMessage(envelope.payload);
  assert.equal(envelope.payload.role, 'client');
  assert.equal(envelope.payload.taskId, ISSUE.key);
  assert.equal(opts.dedupeKey, 'dispatch:wh-1');

  const record = taskStore.getTaskById(ISSUE.key);
  assert.equal(record.state, 'submitted');
});

// REQ-06 — the Task's id is the work item's canonical id, and its metadata
// carries the project's canonical name. The Task id IS the work item, so a
// second copy of the work item's identity under a tracker-specific name would
// be exactly the handle REQ-07 forbids keying on: the record and its metadata
// are asserted by their full key sets, so any such field reappearing fails
// here.
test('a registered Task is keyed by the canonical work item id and carries no tracker-named id', async (t) => {
  mockPublish(t);
  const agent = registry.getAgent('backend-agent');

  await dispatchTask(ISSUE, agent, { promptFactory: () => 'prompt' });

  const record = taskStore.getTaskById(ISSUE.key);
  assert.equal(record.id, 'wi-42-canonical');
  assert.equal(record.metadata.projectName, 'hello-world');
  assert.equal(record.metadata.jiraProjectKey, 'GANG');
  assert.deepEqual(Object.keys(record).sort(),
    ['artifacts', 'contextId', 'id', 'messages', 'metadata', 'state']);
  assert.deepEqual(Object.keys(record.metadata).sort(),
    ['agentId', 'jiraProjectKey', 'projectName']);
});

test('the prompt factory receives the Task id/contextId before publishing', async (t) => {
  mockPublish(t);
  const agent = registry.getAgent('backend-agent');

  let seen = null;
  await dispatchTask(ISSUE, agent, {
    promptFactory: (task, message) => {
      seen = { taskId: task.id, contextId: task.contextId, messageId: message.messageId };
      return 'prompt text';
    },
  });

  assert.ok(seen.taskId && seen.contextId && seen.messageId);
  assert.equal(seen.taskId, ISSUE.key);
});

// A continuation reuses the existing Task and context, with a new Message identity

test('dispatchTask resumes an interrupted Task with a new Message, same identity', async (t) => {
  mockPublish(t);
  const agent = registry.getAgent('backend-agent');

  await dispatchTask(ISSUE, agent, { promptFactory: () => 'initial prompt' });
  const firstMessageId = taskStore.lastMessage(ISSUE.key).messageId;
  taskStore.applyTransition(ISSUE.key, { state: 'input-required' });

  await dispatchTask(ISSUE, agent, { promptFactory: () => 'continuation prompt' });

  const record = taskStore.getTaskById(ISSUE.key);
  assert.equal(record.id, ISSUE.key, 'Task identity must not change');
  assert.equal(record.state, 'working');
  const secondMessageId = taskStore.lastMessage(ISSUE.key).messageId;
  assert.notEqual(secondMessageId, firstMessageId, 'a new Message identity is created for the continuation');
});

test('dispatchTask does not create a second Task for the same work item', async (t) => {
  mockPublish(t);
  const agent = registry.getAgent('backend-agent');

  await dispatchTask(ISSUE, agent, { promptFactory: () => 'initial prompt' });
  taskStore.applyTransition(ISSUE.key, { state: 'input-required' });
  await dispatchTask(ISSUE, agent, { promptFactory: () => 'continuation prompt' });

  assert.equal(taskStore.getTaskById(ISSUE.key).id, ISSUE.key);
});

test('dispatchTask reopens a completed Task under the same identity and retains its history', async (t) => {
  const published = mockPublish(t);
  const agent = registry.getAgent('backend-agent');

  await dispatchTask(ISSUE, agent, { promptFactory: () => 'initial prompt' });
  const firstMessageId = taskStore.lastMessage(ISSUE.key).messageId;
  taskStore.applyTransition(ISSUE.key, { state: 'completed' });

  await dispatchTask(ISSUE, agent, { dispatchId: 'canonical-ready-2', promptFactory: () => 'redispatch prompt' });

  const record = taskStore.getTaskById(ISSUE.key);
  assert.equal(record.id, ISSUE.key);
  assert.equal(record.state, 'working');
  assert.equal(record.messages[0].messageId, firstMessageId);
  assert.equal(record.messages.length, 2);
  assert.equal(published.length, 2);
  assert.equal(published[1].envelope.taskId, ISSUE.key);
  assert.equal(published[1].envelope.payload.referenceMessageId, firstMessageId);
});

test('a subtask under a story shares its contextId with the parent', async (t) => {
  mockPublish(t);
  const agent = registry.getAgent('backend-agent');
  const subtask = { ...ISSUE, key: 'wi-43-canonical', parent: 'wi-42-canonical' };

  await dispatchTask(subtask, agent, { promptFactory: () => 'prompt' });

  assert.equal(taskStore.getTaskById('wi-43-canonical').contextId, 'wi-42-canonical');
});

// Handler 5 — handleReleaseRequested triggers Jenkins for a release event
// dispatchConsumer.js has already resolved to a canonical work item. The
// beta-queue check ran in Django before the event was published.

test('handleReleaseRequested triggers release-candidate with the canonical work item id', async (t) => {
  let triggered = null;
  t.mock.method(jenkins, 'triggerReleaseCandidate', async (ref, projectName) => {
    triggered = { ref, projectName };
  });

  await handleReleaseRequested({ workItemId: 'wi-release-1', project: 'hello-world' });

  assert.deepEqual(triggered, { ref: { workItemId: 'wi-release-1' }, projectName: 'hello-world' });
});

// Handler 4 — handleDone promotes to production using the release work item's
// own recorded Candidate SHA.

test('handleDone promotes using the release work item\'s recorded Candidate SHA', async (t) => {
  t.mock.method(canonicalWorkItems, 'getWorkItem', async () => ({
    id: 'wi-release-1', releaseDetail: { candidate_sha: 'def5678' },
  }));
  let triggered = null;
  t.mock.method(jenkins, 'triggerProductionPromote', async (ref, projectName, candidateSha) => {
    triggered = { ref, projectName, candidateSha };
  });

  await handleDone({ workItemId: 'wi-release-1', project: 'hello-world' });

  assert.deepEqual(triggered, { ref: { workItemId: 'wi-release-1' }, projectName: 'hello-world', candidateSha: 'def5678' });
});

test('handleDone does not promote when no Candidate SHA is recorded', async (t) => {
  t.mock.method(canonicalWorkItems, 'getWorkItem', async () => ({ id: 'wi-release-1', releaseDetail: null }));
  let called = false;
  t.mock.method(jenkins, 'triggerProductionPromote', async () => { called = true; });

  await handleDone({ workItemId: 'wi-release-1', project: 'hello-world' });

  assert.equal(called, false);
});

// Handler 6 — handleReleaseAbandoned tears down the preview container so it
// doesn't outlive an abandoned release.

test('handleReleaseAbandoned tears down the preview container', async (t) => {
  let triggered = null;
  t.mock.method(jenkins, 'triggerPreviewTeardown', async (ref, projectName) => {
    triggered = { ref, projectName };
  });

  await handleReleaseAbandoned({ workItemId: 'wi-release-1', project: 'hello-world' });

  assert.deepEqual(triggered, { ref: { workItemId: 'wi-release-1' }, projectName: 'hello-world' });
});

// Delivery Monitoring REQ-10 — a release trigger that fails is commented on
// the Release. Driven through the real jenkins.js, with only axios.post stood
// in, so the error each handler catches is the one axios really raises: one
// whose config carries the address and the token. Core is stood in by a fake
// that keeps one comment per sourceMessageId, which is core's own contract
// (store.py _append_comment_core: a redelivery "MUST NOT produce a second
// row"). Each handler call below is one attempt of the same release event, as
// the stream's retry makes it (streams.js createConsumer, maxAttempts 3).

const CI_URL = 'https://ci-user:ci-secret@jenkins.example.com';
const RELEASE_MESSAGE_ID = 'msg-release-event-1';

function fakeCore(t) {
  const commands = [];
  const comments = new Map();
  t.mock.method(canonicalWorkItems, 'getWorkItem', async () => ({
    id: 'wi-release-1', releaseDetail: { candidate_sha: 'def5678' },
  }));
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload, opts) => {
    commands.push({ project, payload, opts });
    if (payload.command === 'appendComment') {
      const key = payload.sourceMessageId || `unkeyed-${commands.length}`;
      if (!comments.has(key)) comments.set(key, payload);
    }
  });
  return { commands, comments: () => [...comments.values()] };
}

function withCiUrl(t) {
  const prev = process.env.JENKINS_URL;
  process.env.JENKINS_URL = CI_URL;
  t.after(() => {
    if (prev === undefined) delete process.env.JENKINS_URL;
    else process.env.JENKINS_URL = prev;
  });
}

function axiosError(url, payload, config, fields) {
  return Object.assign(new Error(fields.message), {
    isAxiosError: true,
    config: { url, data: JSON.stringify(payload), params: config.params, headers: { Authorization: 'Basic Y2ktdXNlcjpjaS1zZWNyZXQ=' } },
    ...fields,
  });
}

const REFUSED = (url, payload, config) =>
  axiosError(url, payload, config, { message: `Request failed with status code 503 at ${url}`, response: { status: 503, data: 'down' } });
const NO_SERVER = (url, payload, config) =>
  axiosError(url, payload, config, { message: `connect ECONNREFUSED ${url}`, code: 'ECONNREFUSED' });

// axios.post answering each attempt in turn: an error factory rejects, null answers.
function ciAnswers(t, answers) {
  const calls = [];
  t.mock.method(axios, 'post', async (url, payload, config) => {
    const answer = answers[calls.length];
    calls.push({ url, payload, config });
    if (answer) throw answer(url, payload, config);
    return { status: 200 };
  });
  return calls;
}

function assertTriggerComment(comment, job, reason) {
  assert.equal(comment.command, 'appendComment');
  assert.equal(comment.actor, 'system');
  assert.equal(comment.author, 'system');
  assert.equal(comment.workItemId, 'wi-release-1');
  assert.equal(comment.sourceMessageId, `release-trigger-failed:${RELEASE_MESSAGE_ID}`);
  assert.match(comment.body, new RegExp(`\\b${job}\\b`));
  assert.match(comment.body, reason);
  assert.match(comment.body, /tries again a limited number of times/);
  // No address, credentials, body, headers or query: the address holds the trigger token.
  for (const secret of ['jenkins.example.com', 'ci-secret', 'ci-user', 'generic-webhook-trigger', 'token', 'Basic ', 'def5678', 'hello-world', 'http']) {
    assert.ok(!comment.body.includes(secret), `the comment must not contain "${secret}": ${comment.body}`);
  }
}

const RELEASE_JOBS = [
  ['handleReleaseRequested', 'release-candidate', handleReleaseRequested],
  ['handleDone', 'production-promote', handleDone],
  ['handleReleaseAbandoned', 'release-preview-teardown', handleReleaseAbandoned],
];

for (const [name, job, handler] of RELEASE_JOBS) {
  for (const [failure, answer, reason] of [
    ['the CI server refuses', REFUSED, /HTTP 503/],
    ['finds no CI server', NO_SERVER, /ECONNREFUSED/],
  ]) {
    test(`REQ-10: ${name} — a ${job} trigger that ${failure} on every attempt leaves one comment, rethrows each time, and changes no status`, async (t) => {
      withCiUrl(t);
      t.mock.method(console, 'error', () => {});
      const core = fakeCore(t);
      const calls = ciAnswers(t, [answer, answer, answer]);

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await assert.rejects(
          () => handler({ workItemId: 'wi-release-1', project: 'hello-world' }, { messageId: RELEASE_MESSAGE_ID }),
          err => err.isAxiosError === true,
          'the trigger\'s own error continues, so the stream retry applies'
        );
      }

      assert.equal(calls.length, 3);
      const comments = core.comments();
      assert.equal(comments.length, 1, 'one comment for the release event, however many attempts');
      assertTriggerComment(comments[0], job, reason);
      assert.deepEqual(core.commands.map(c => c.payload.command), ['appendComment', 'appendComment', 'appendComment'],
        'nothing but the comment is sent to core: the Release\'s status does not change');
      for (const { project, opts } of core.commands) {
        assert.equal(project, 'hello-world');
        assert.deepEqual(opts, { dedupeKey: `release-trigger-failed:${RELEASE_MESSAGE_ID}` });
      }
    });
  }

  test(`REQ-10: ${name} — a ${job} trigger refused once and then accepted leaves one comment and one successful trigger`, async (t) => {
    withCiUrl(t);
    t.mock.method(console, 'error', () => {});
    t.mock.method(console, 'log', () => {});
    const core = fakeCore(t);
    const calls = ciAnswers(t, [REFUSED, null]);

    await assert.rejects(() => handler({ workItemId: 'wi-release-1', project: 'hello-world' }, { messageId: RELEASE_MESSAGE_ID }));
    await handler({ workItemId: 'wi-release-1', project: 'hello-world' }, { messageId: RELEASE_MESSAGE_ID });

    assert.equal(calls.length, 2, 'one refused trigger, then one successful trigger');
    assert.equal(calls[1].config.params.token, job);
    const comments = core.comments();
    assert.equal(comments.length, 1);
    assertTriggerComment(comments[0], job, /HTTP 503/);
  });
}

test('REQ-10: a trigger that succeeds posts no comment', async (t) => {
  withCiUrl(t);
  t.mock.method(console, 'log', () => {});
  const core = fakeCore(t);
  ciAnswers(t, [null, null, null]);

  for (const [, , handler] of RELEASE_JOBS) {
    await handler({ workItemId: 'wi-release-1', project: 'hello-world' }, { messageId: RELEASE_MESSAGE_ID });
  }

  assert.deepEqual(core.commands, []);
});

test('REQ-10: a trigger that runs out of time is commented with its timeout code', async (t) => {
  withCiUrl(t);
  t.mock.method(console, 'error', () => {});
  const core = fakeCore(t);
  ciAnswers(t, [(url, payload, config) =>
    axiosError(url, payload, config, { message: 'timeout of 30000ms exceeded', code: 'ECONNABORTED' })]);

  await assert.rejects(() => handleReleaseRequested({ workItemId: 'wi-release-1', project: 'hello-world' }, { messageId: RELEASE_MESSAGE_ID }));

  assertTriggerComment(core.comments()[0], 'release-candidate', /ECONNABORTED/);
});

// The reason comes from the status or the code alone, never from the error's
// own message (Delivery Monitoring audit F5). An error with neither, whose
// message holds the address and the token, leaves both out of the comment.
for (const [name, job, handler] of RELEASE_JOBS) {
  test(`REQ-10: ${name} — a ${job} trigger failing with neither a status nor a code keeps the error's message out of the comment`, async (t) => {
    withCiUrl(t);
    t.mock.method(console, 'error', () => {});
    const core = fakeCore(t);
    let raised;
    ciAnswers(t, [(url, payload, config) => {
      raised = axiosError(url, payload, config, { message: `socket closed while posting to ${url}?token=${config.params.token}` });
      return raised;
    }]);

    await assert.rejects(
      () => handler({ workItemId: 'wi-release-1', project: 'hello-world' }, { messageId: RELEASE_MESSAGE_ID }),
      err => err === raised,
      'the trigger\'s own error continues'
    );

    assert.equal('response' in raised, false, 'the error has no status');
    assert.equal('code' in raised, false, 'the error has no code');
    assert.ok(raised.message.includes(CI_URL), 'the error\'s message holds the address');
    assert.ok(raised.message.includes(`token=${job}`), 'the error\'s message holds the token');
    const comments = core.comments();
    assert.equal(comments.length, 1);
    assertTriggerComment(comments[0], job, /the request could not be sent/);
    assert.equal(comments[0].body.includes(raised.message), false, 'the comment holds the error\'s message');
    assert.equal(comments[0].body.includes(CI_URL), false, 'the comment holds the address');
    assert.equal(comments[0].body.includes(`token=${job}`), false, 'the comment holds the token');
    assert.doesNotMatch(comments[0].body, /socket closed/);
  });
}

test('REQ-10: a comment that cannot be posted does not replace the trigger\'s error', async (t) => {
  withCiUrl(t);
  t.mock.method(console, 'error', () => {});
  t.mock.method(canonicalWorkItems, 'publishCommand', async () => { throw new Error('redis down'); });
  ciAnswers(t, [NO_SERVER]);

  await assert.rejects(
    () => handleReleaseAbandoned({ workItemId: 'wi-release-1', project: 'hello-world' }, { messageId: RELEASE_MESSAGE_ID }),
    { code: 'ECONNREFUSED' }
  );
});

test('REQ-10: a handler called without a message id posts its comment unkeyed rather than under a shared key', async (t) => {
  withCiUrl(t);
  t.mock.method(console, 'error', () => {});
  const core = fakeCore(t);
  ciAnswers(t, [REFUSED]);

  await assert.rejects(() => handleReleaseRequested({ workItemId: 'wi-release-1', project: 'hello-world' }));

  assert.equal(core.commands.length, 1);
  assert.equal('sourceMessageId' in core.commands[0].payload, false);
  assert.doesNotMatch(JSON.stringify(core.commands[0]), /undefined/);
  assert.deepEqual(core.commands[0].opts, {});
});

// REQ-07 — `findBlockedMarker` greps for `BLOCKED <work item id>`, keyed on the
// canonical id, and the agent instruction files (the core module's, Agent
// Migration REQ-08) are where an agent learns to write
// that marker. The two have to agree or a resumed dispatch silently finds
// nothing, so the documents are read here rather than trusted.
test('every agent role document teaches the marker format findBlockedMarker searches for', () => {
  const rolesDir = path.join(__dirname, '..', '..', '..', 'setup', 'modules', 'core', 'instructions');
  for (const name of ['backend-agent.md', 'frontend-agent.md', 'devops-agent.md']) {
    const doc = fs.readFileSync(path.join(rolesDir, name), 'utf8');
    assert.match(doc, /BLOCKED <work item id>/,
      `${name} must teach the marker keyed on the canonical work item id`);
    assert.doesNotMatch(doc, /BLOCKED GANG-/,
      `${name} must not teach a marker keyed on a tracker key`);
  }
});

// Writer Working Trees REQ-11 — the marker is read from the work item's own
// tree. `files` maps a path under the projects mount to its content.
function projectsMount(t, files, items = { 'wi-1': 'hello-web', 'wi-2': 'hello-web' }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blocked-marker-')));
  const before = process.env.PROJECTS_BASE_PATH;
  process.env.PROJECTS_BASE_PATH = root;
  t.after(() => {
    if (before === undefined) delete process.env.PROJECTS_BASE_PATH;
    else process.env.PROJECTS_BASE_PATH = before;
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  t.mock.method(canonicalWorkItems, 'getWorkItem', async (id) => (items[id] ? { id, project: items[id] } : null));
  return root;
}

test('WT REQ-11: each of two trees gives its own marker, with a path relative to the tree', async (t) => {
  const both = '// BLOCKED wi-1 merged long ago\n// BLOCKED wi-2 merged long ago\n';
  projectsMount(t, {
    'hello-web/trees/wi-1/src/auth.js': 'one\n  // BLOCKED wi-1 waiting for: the auth endpoint\n',
    'hello-web/trees/wi-2/lib/pay.js': '# BLOCKED wi-2 which currency?\n',
    'hello-web/src/old.js': both,
  });

  assert.deepEqual(await findBlockedMarker('wi-1'),
    { file: 'src/auth.js', line: 2, text: '// BLOCKED wi-1 waiting for: the auth endpoint' });
  assert.deepEqual(await findBlockedMarker('wi-2'),
    { file: 'lib/pay.js', line: 1, text: '# BLOCKED wi-2 which currency?' });
});

test('WT REQ-11: a marker in src, in another item\'s tree or in another project is not found', async (t) => {
  const marker = '// BLOCKED wi-1 question\n';
  projectsMount(t, {
    'hello-web/src/a.js': marker,
    'hello-web/trees/wi-2/a.js': marker,
    'hello-web/trees/wi-1.json': marker,
    'hello-desktop/trees/wi-1/a.js': marker,
  });
  assert.equal(await findBlockedMarker('wi-1'), null, 'the item has no tree');

  projectsMount(t, { 'hello-web/src/a.js': marker, 'hello-web/trees/wi-2/a.js': marker, 'hello-web/trees/wi-1/a.js': 'clean\n' });
  assert.equal(await findBlockedMarker('wi-1'), null, 'the item has a tree with no marker');
});

test('WT REQ-11: a marker quoted in git\'s own files is not the marker', async (t) => {
  projectsMount(t, {
    'hello-web/trees/wi-1/.git/COMMIT_EDITMSG': 'BLOCKED wi-1 in a commit message\n',
    'hello-web/trees/wi-1/z.js': '// BLOCKED wi-1 the real one\n',
  });
  assert.equal((await findBlockedMarker('wi-1')).file, 'z.js');
});

test('WT REQ-11: a link in place of the tree is not followed', async (t) => {
  const root = projectsMount(t, { 'hello-web/trees/wi-2/a.js': '// BLOCKED wi-1 question\n' });
  fs.symlinkSync('wi-2', path.join(root, 'hello-web/trees/wi-1'));
  assert.equal(await findBlockedMarker('wi-1'), null);
});

test('WT REQ-11: the tree is found by the encoded id, and the id is searched as plain text', async (t) => {
  const id = '../a.b c';
  projectsMount(t, {
    'hello-web/trees/%2E%2E%2Fa%2Eb%20c/a.js': `// BLOCKED ../aXb c no\n// BLOCKED ${id} yes\n`,
    'hello-web/a.b c/a.js': `// BLOCKED ${id} outside\n`,
  }, { [id]: 'hello-web' });
  assert.deepEqual(await findBlockedMarker(id), { file: 'a.js', line: 2, text: `// BLOCKED ${id} yes` });
});

test('WT REQ-11: an item that Core does not know has no marker', async (t) => {
  projectsMount(t, { 'hello-web/trees/wi-9/a.js': '// BLOCKED wi-9 question\n' });
  assert.equal(await findBlockedMarker('wi-9'), null);
});

// Durable A2A Message Record REQ-04 — a controlled reopen turns every `failed`
// outcome on the Task `superseded`, and dispatchTask tells core, once per
// message it turned, as a `recordA2AVerdict` command on the project's command
// stream.

function mockVerdicts(t, { fail = false } = {}) {
  const verdicts = [];
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    if (fail) throw new Error('core command stream unavailable');
    verdicts.push({ project, payload });
    return { deduped: false };
  });
  return verdicts;
}

function agentSubmission(messageId, referenceMessageId) {
  return {
    kind: 'message', messageId, taskId: ISSUE.key, contextId: ISSUE.key, role: 'agent',
    parts: [{ kind: 'text', text: 'agent work' }], referenceMessageId,
  };
}

test('REQ-04: a reopen publishes superseded once for each failed message it turned', async (t) => {
  mockPublish(t);
  const verdicts = mockVerdicts(t);
  const agent = registry.getAgent('backend-agent');

  await dispatchTask(ISSUE, agent, { dispatchId: 'first', promptFactory: () => 'prompt' });
  const dispatchMessageId = taskStore.lastMessage(ISSUE.key).messageId;
  taskStore.applyTransition(ISSUE.key, { state: 'working', message: agentSubmission('msg-a', dispatchMessageId) });
  taskStore.markMessageFailed(ISSUE.key, 'msg-a');
  taskStore.applyTransition(ISSUE.key, { state: 'working', message: agentSubmission('msg-b', 'msg-a') });
  taskStore.markMessageSucceeded(ISSUE.key, 'msg-b');
  // A dead-lettered message never recorded on the Task is failed too.
  taskStore.recordDeadLetteredMessageFailure(ISSUE.key, 'msg-dead');
  assert.equal(verdicts.length, 0, 'the first dispatch turns nothing');

  await dispatchTask(ISSUE, agent, { dispatchId: 'reopen', promptFactory: () => 'prompt' });
  const reopenMessageId = taskStore.lastMessage(ISSUE.key).messageId;

  assert.deepEqual(verdicts, ['msg-a', 'msg-dead'].map(messageId => ({
    project: 'hello-world',
    payload: {
      command: 'recordA2AVerdict',
      actor: 'scrummaster',
      taskId: ISSUE.key,
      messageId,
      sourceMessageId: reopenMessageId,
      outcome: 'superseded',
    },
  })));
  assert.deepEqual(taskStore.failedMessageIds(ISSUE.key), []);
});

test('REQ-04: a reopen that turns no failed message publishes nothing, and a retry publishes only what failed since', async (t) => {
  mockPublish(t);
  const verdicts = mockVerdicts(t);
  const agent = registry.getAgent('backend-agent');

  await dispatchTask(ISSUE, agent, { dispatchId: 'first', promptFactory: () => 'prompt' });
  await dispatchTask(ISSUE, agent, { dispatchId: 'continue', promptFactory: () => 'prompt' });
  assert.equal(verdicts.length, 0, 'nothing failed, so nothing is superseded');

  taskStore.recordDeadLetteredMessageFailure(ISSUE.key, 'msg-late');
  await dispatchTask(ISSUE, agent, { dispatchId: 'continue', promptFactory: () => 'prompt' });
  assert.deepEqual(verdicts.map(v => v.payload.messageId), ['msg-late']);
  await dispatchTask(ISSUE, agent, { dispatchId: 'continue', promptFactory: () => 'prompt' });
  assert.equal(verdicts.length, 1, "a caller's retry turns nothing new");
});

test('REQ-04: a superseded publication that fails is logged and the dispatch still goes out', async (t) => {
  const published = mockPublish(t);
  mockVerdicts(t, { fail: true });
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  const agent = registry.getAgent('backend-agent');

  await dispatchTask(ISSUE, agent, { dispatchId: 'first', promptFactory: () => 'prompt' });
  taskStore.recordDeadLetteredMessageFailure(ISSUE.key, 'msg-x');
  await dispatchTask(ISSUE, agent, { dispatchId: 'reopen', promptFactory: () => 'prompt' });

  assert.equal(published.length, 2, 'the continuation is dispatched regardless');
  assert.ok(errors.some(line => /superseded.*msg-x/.test(line)), 'the lost update is logged at error level');
  assert.deepEqual(taskStore.failedMessageIds(ISSUE.key), [], 'taskStore reopened as before');
});
