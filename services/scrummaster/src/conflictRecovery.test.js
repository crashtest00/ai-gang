'use strict';

// Conflict Recovery REQ-03 to REQ-08, driven through checkProject as the timer
// runs it, with a stand-in for the change request source. The dispatch goes
// through the gateway and the admission gate. Core is an in-memory stand-in
// that applies ScrumMaster's commands, and Redis is a Map that outlives a
// restart, as in admission.test.js. The runtime's steps are written by hand.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FIXTURE_TABLES, useAgentDocs } = require('../test/support/agentDocs');
const AGENT_DOCS = useAgentDocs({ tables: FIXTURE_TABLES });
const CONFIG = fs.mkdtempSync(path.join(os.tmpdir(), 'scrummaster-conflict-'));
process.env.PROJECTS_CONFIG_PATH = path.join(CONFIG, 'projects.json');
const PROJECT = 'acme';
fs.writeFileSync(process.env.PROJECTS_CONFIG_PATH, JSON.stringify({
  projects: [{ name: PROJECT, agents: ['backend-agent', 'frontend-agent'] }],
}));
process.env.MEMORY_API_URL = '';
test.after(() => { for (const dir of [AGENT_DOCS, CONFIG]) fs.rmSync(dir, { recursive: true, force: true }); });

const redis = require('./redis');
const { fromStreamFields } = require('./envelope');
const handlers = require('./handlers');
const canonicalWorkItems = require('./canonicalWorkItems');
const taskStore = require('./a2a/taskStore');
const admission = require('./admission');
const conflictRecovery = require('./conflictRecovery');
const { handleWorkItemEventEnvelope, offerHeldWork, _resetOffers } = require('./dispatchConsumer');
const { buildArtifact, buildMessage, buildTextPart } = require('./a2a/parts');
const { _handlePipelineRetry: handlePipelineRetry, _handleTaskStatus: handleTaskStatus, _handleA2ASubmission: handleA2ASubmission } = require('./gateway');

// ---------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------

const url = n => `https://github.com/acme/app/pull/${n}`;
const DEV = 'dev-head-1';

function world(t) {
  t.mock.reset();
  const w = { items: {}, archive: {}, steps: {}, pending: [], sent: [], commands: [], redis: new Map(), open: [], integrationHead: DEV };
  let ids = 0;
  // Every time of the world is later than what the code stamped before it, and
  // earlier than what the code stamps after it.
  const tick = () => { const from = Date.now(); while (Date.now() === from); return Date.now(); };
  const now = () => { const at = tick(); tick(); return new Date(at).toISOString(); };

  w.add = (id, { status = 'ready', agent = 'backend-agent', ...over } = {}) => {
    w.items[id] = {
      id, project: PROJECT, type: 'task', status: 'proposed', baseline: 'proposed', external_key: null, parent_id: null,
      display_name: `Item ${id}`, description: '', comments: [], links: [], artifacts: [], assignee_agent_id: agent, assignee_user: null,
      writes_files: null, writes_services: null, history: [], ...over,
    };
    w.move(id, status);
  };
  w.move = (id, status, { actor = 'a-person', baseline = status } = {}) => {
    const item = w.items[id];
    if (item.status === status) return;
    item.history.push({ id: `row-${++ids}`, field: 'status', old_value: item.status, new_value: status, actor, occurred_at: now() });
    Object.assign(item, { status, baseline });
  };
  w.block = (id, by) => {
    for (const end of [id, by]) w.items[end].links.push({ link_type: 'blocks', from_work_item_id: by, to_work_item_id: id });
  };
  w.records_pr = (id, reference) => w.items[id].artifacts.push({ artifact_type: 'pull_request', reference, created_at: now() });
  w.say = (id, body) => w.items[id].comments.push({ author: 'jane', body, source: `person-${++ids}`, created_at: now() });

  const read = value => {
    if (w.coreDown) throw new Error('connect ECONNREFUSED');
    return value ? structuredClone(value) : null;
  };
  t.mock.method(canonicalWorkItems, 'getWorkItem', async id => read(w.items[id]));
  t.mock.method(canonicalWorkItems, 'getMode', async () => ({ mode: 'local', jiraProjectKey: null }));
  t.mock.method(canonicalWorkItems, 'getA2ATask', async id => {
    if (w.archiveDown) throw new Error('archive unreadable');
    return read(w.archive[id] && { taskId: id, messages: w.archive[id], steps: w.steps[id] || [] });
  });
  t.mock.method(admission, 'listProjectWorkItems', async () => read(Object.values(w.items).map(({ baseline, history, links, ...row }) => row)));

  const alive = () => { if (w.stopped) throw new Error('this process has stopped'); };
  const keys = new Set();
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload, { dedupeKey } = {}) => {
    alive();
    if (w.failCommand && w.failCommand(payload)) throw new Error('Redis went away');
    if (dedupeKey && keys.has(dedupeKey)) return;
    if (dedupeKey) keys.add(dedupeKey);
    w.commands.push({ ...payload, dedupeKey });
    const item = w.items[payload.workItemId];
    if (payload.command === 'transitionStatus') w.move(payload.workItemId, payload.status, { actor: payload.actor });
    else if (payload.command === 'appendComment' && !item.comments.some(c => c.source === payload.sourceMessageId)) {
      item.comments.push({ author: payload.author, body: payload.body, source: payload.sourceMessageId, created_at: now() });
    }
    if (w.stopAfterCommand && w.stopAfterCommand(payload)) w.stopped = true;
  });
  t.mock.method(redis, 'getClient', () => ({
    async set(key, value, opts = {}) {
      alive();
      if (opts.NX && w.redis.has(key)) return null;
      w.redis.set(key, value);
      if (w.stopAfterSet && key === admission.recordsKey(w.stopAfterSet, PROJECT)) w.stopped = true;
      return 'OK';
    },
    async get(key) { alive(); return w.redis.has(key) ? w.redis.get(key) : null; },
    async sMembers() { alive(); return []; },
    async eval(script, { keys: [, idemKey], arguments: [messageId, , ...pairs] }) {
      alive();
      if (w.failSend) throw new Error('Redis went away');
      if (w.redis.has(idemKey)) return null;
      const envelope = fromStreamFields({ [pairs[0]]: pairs[1] });
      const message = envelope.payload;
      w.redis.set(idemKey, messageId);
      w.sent.push({ id: message.taskId, prompt: message.parts[0].text });
      w.pending.push({ id: message.taskId, row: { messageId: message.messageId, direction: 'dispatch', timestamp: now(), metadata: message.metadata, envelope } });
      if (!w.archiveLags) w.archiveNow();
      if (w.stopAfterSend) w.stopped = true;
      return '1-0';
    },
  }));
  w.archiveNow = () => {
    for (const { id, row } of w.pending.splice(0)) (w.archive[id] = w.archive[id] || []).push(row);
  };
  t.mock.method(redis, 'releaseOnce', async key => { w.redis.delete(key); });
  t.mock.method(handlers, 'findBlockedMarker', async () => null);
  w.logs = [];
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => { w.logs.push(args.join(' ')); });

  // The runtime: a turn of the newest dispatch, whose step names the envelope.
  w.startTurn = id => {
    const session = w.archive[id].at(-1).envelope.messageId;
    (w.steps[id] = w.steps[id] || []).push({ id: `step-${++ids}`, session, messageId: session, startedAt: now(), endedAt: null });
  };
  w.endTurn = id => { w.steps[id].at(-1).endedAt = now(); };
  w.turn = id => { w.startTurn(id); w.endTurn(id); };

  w.sentTo = id => w.sent.filter(message => message.id === id).length;
  w.records = kind => JSON.parse(w.redis.get(admission.recordsKey(kind, PROJECT)) || '{}');
  w.record = n => w.records('conflicts')[url(n)];
  w.hold = id => w.records('holds')[id];
  w.comments = (id, pattern = /conflict/) => w.items[id].comments.filter(c => c.author === 'system' && pattern.test(c.body)).map(c => c.body);
  w.moves = (id, status) => w.commands.filter(c => c.command === 'transitionStatus' && c.workItemId === id && c.status === status).length;
  // The dispatches and the conflict comments an item got since it was set up.
  w.got = id => [w.sentTo(id) - w.items[id].base, w.comments(id, /was sent back to its owner/).length];
  w.stops = id => w.comments(id, /makes no further attempt/).length;

  // One pull request's reading.
  w.reads = (n, mergeState, headCommit = 'head-1') => {
    w.open = w.open.filter(request => request.url !== url(n));
    if (mergeState) w.open.push({ url: url(n), headCommit, mergeState });
  };
  // How long after everything before it a check runs. By default the report of
  // each session that has ended had its two minutes (REQ-07).
  w.checkedAfter = 2 * 60 * 1000;
  w.check = () => conflictRecovery.checkProject(PROJECT, {
    now: () => Date.now() + w.checkedAfter,
    read: async () => (w.sourceDown ? { ok: false, failure: 'network', cause: 'down' }
      : { ok: true, integrationHead: w.integrationHead, changeRequests: structuredClone(w.open) }),
  });
  w.checks = async n => { for (let i = 0; i < n; i += 1) await w.check(); };
  w.restart = () => {
    w.stopped = w.stopAfterSend = false;
    w.stopAfterCommand = w.stopAfterSet = w.failCommand = null;
    admission._reset();
    taskStore._reset();
    _resetOffers();
    admission.requireRebuild(PROJECT);
  };
  w.restart();
  return w;
}

let messages = 0;
const nextId = () => { messages += 1; return `msg-${messages}`; };
const event = (eventType, id) => handleWorkItemEventEnvelope({ messageId: nextId(), payload: { eventType, workItemId: id, data: { id } } }, PROJECT);
const arrive = id => event('work_item.created', id);
async function moved(w, id, status) {
  w.move(id, status);
  await event('work_item.status_changed', id);
}
const retry = (id, buildUrl, messageId = nextId()) =>
  handlePipelineRetry({ type: 'pipeline_retry', workItemId: id, build_url: buildUrl, build_number: 7 }, { messageId, project: PROJECT }, PROJECT);

// Item A in review with pull request `n`, its first turn over. Each item writes
// its own files, so none waits for another.
async function delivered(w, id = 'A', n = 1, fields = {}) {
  w.add(id, { writes_files: [`src/${id}/`], ...fields });
  await arrive(id);
  w.turn(id);
  if (n) w.records_pr(id, url(n));
  w.move(id, 'in-review');
  w.items[id].base = w.sentTo(id);
}
// ... whose pull request conflicts.
async function conflicting(t, fields) {
  const w = world(t);
  await delivered(w, 'A', 1, fields);
  w.reads(1, 'conflicting');
  return w;
}

// ---------------------------------------------------------------------------
// REQ-06 — exactly once across restarts
// ---------------------------------------------------------------------------

test('REQ-06 exactly once across restarts: ten checks with a restart after the fifth make one comment and one dispatch', async t => {
  const w = await conflicting(t);
  for (let i = 1; i <= 10; i += 1) {
    // One head commit is one conflict, also when the integration branch moves.
    w.integrationHead = `dev-head-${i}`;
    await w.check();
    if (i === 5) w.restart();
  }
  assert.deepEqual(w.got('A'), [1, 1]);
  assert.equal(w.record(1).dispatches, 1);
  assert.equal(w.stops('A'), 0);
});

const STOPS = {
  'after the record': w => { w.stopAfterSet = 'conflicts'; },
  'after the comment': w => { w.stopAfterCommand = payload => /sent back/.test(payload.body || ''); },
  'after the dispatch': w => { w.stopAfterSend = true; },
  'after the dispatch, which Core has not archived yet': w => { w.stopAfterSend = w.archiveLags = true; },
};
for (const [when, stop] of Object.entries(STOPS)) {
  test(`REQ-06 exactly once across restarts: a stop ${when} ends with one comment and one dispatch after a restart and one check`, async t => {
    const w = await conflicting(t);
    stop(w);
    await w.check().catch(() => {});
    assert.equal(w.stopped, true, 'the process stopped where the test says');
    const { episodeId } = w.record(1);
    w.restart();
    await w.check();
    assert.deepEqual(w.got('A'), [1, 1]);
    assert.equal(w.record(1).episodeId, episodeId);
    assert.deepEqual([w.record(1).dispatched, w.record(1).dispatches], [true, 1]);
    await w.checks(3);
    w.restart();
    await w.checks(2);
    assert.deepEqual([w.got('A'), w.record(1).dispatches, w.stops('A')], [[1, 1], 1, 0]);
  });
}

test('REQ-06 exactly once across restarts: a dispatch that fails to send is made by the next check, with one comment', async t => {
  const w = await conflicting(t);
  w.failSend = true;
  await w.checks(2);
  assert.deepEqual(w.got('A'), [0, 1]);
  assert.equal(w.record(1).dispatched, false);
  assert.ok(w.logs.some(line => /pull\/1 on A was not finished/.test(line)));
  w.failSend = false;
  w.restart();
  await w.checks(2);
  assert.deepEqual([w.got('A'), w.record(1).dispatches], [[1, 1], 1]);
});

test('REQ-06 exactly once across restarts: a stop between recovery\'s comment and its move ends with one of each', async t => {
  const w = await conflicting(t);
  await w.check();
  w.turn('A');
  w.stopAfterCommand = payload => /no further attempt/.test(payload.body || '');
  await w.check().catch(() => {});
  assert.equal(w.stopped, true);
  assert.equal(w.moves('A', 'needs-clarification'), 0);
  w.restart();
  await w.checks(3);
  assert.deepEqual([w.stops('A'), w.moves('A', 'needs-clarification'), w.got('A')], [1, 1, [1, 1]]);
});

test('REQ-06 exactly once across restarts: a held conflict is commented once, held once, and dispatched once when its blocker is done', async t => {
  const w = await conflicting(t);
  w.add('Y', { status: 'in-progress' });
  w.block('A', 'Y');
  await w.check();
  assert.deepEqual(w.got('A'), [0, 1]);
  assert.equal(w.hold('A').path, 'conflict');
  const comments = w.items.A.comments.length;
  await w.checks(5);
  w.restart();
  await w.checks(5);
  assert.deepEqual([w.got('A'), w.items.A.comments.length, w.stops('A')], [[0, 1], comments, 0]);
  assert.deepEqual([w.record(1).dispatched, w.record(1).dispatches], [false, 0]);
  w.move('Y', 'done');
  await offerHeldWork(PROJECT);
  assert.deepEqual(w.got('A'), [1, 1]);
  assert.deepEqual([w.record(1).dispatched, w.record(1).dispatches], [true, 1]);
  assert.match(w.sent.at(-1).prompt, /pull\/1/);
  await w.checks(3);
  assert.deepEqual([w.got('A'), w.stops('A')], [[1, 1], 0]);
});

test('REQ-06 exactly once across restarts: a stop after the offer of a held conflict counts its dispatch once', async t => {
  const w = await conflicting(t);
  w.add('Y', { status: 'in-progress' });
  w.block('A', 'Y');
  await w.check();
  w.move('Y', 'done');
  w.stopAfterSend = true;
  await offerHeldWork(PROJECT);
  assert.equal(w.record(1).dispatched, false);
  w.restart();
  await w.check();
  await offerHeldWork(PROJECT);
  await w.checks(3);
  assert.deepEqual([w.got('A'), w.record(1).dispatches, w.stops('A')], [[1, 1], 1, 0]);
  w.turn('A');
  await w.check();
  assert.equal(w.stops('A'), 1);
});

test('REQ-06: a hold that ends without a dispatch is finished by the next check', async t => {
  const w = await conflicting(t);
  w.add('Y', { status: 'in-progress' });
  w.block('A', 'Y');
  await w.check();
  w.items.A.links = [];
  w.items.Y.links = [];
  w.redis.delete(admission.recordsKey('holds', PROJECT));
  await w.checks(2);
  assert.deepEqual([w.got('A'), w.record(1).dispatches], [[1, 1], 1]);
});

test('REQ-06: a dispatch that was recorded and not published is sent once at a later check, also when the pull request has a new head commit', async t => {
  for (const head of ['head-1', 'head-2']) {
    const w = await conflicting(t);
    w.failSend = true;
    await w.check();
    assert.deepEqual([w.got('A'), w.record(1).dispatched], [[0, 1], false]);
    w.failSend = false;
    w.restart();
    w.reads(1, 'conflicting', head);
    await w.checks(3);
    // Each head commit is a conflict with a comment of its own (REQ-06).
    assert.deepEqual([w.got('A'), w.stops('A')], [[1, head === 'head-1' ? 1 : 2], 0]);
  }
});

test('REQ-06: the record ends when the pull request is no longer open, and when its item finishes or fails', async t => {
  const ends = {
    'merged or closed': w => w.reads(1, null),
    mergeable: w => w.reads(1, 'mergeable'),
    done: w => w.move('A', 'done'),
    cancelled: w => w.move('A', 'cancelled'),
    failed: w => w.move('A', 'failed'),
    'a custom status for done': w => w.move('A', 'shipped', { baseline: 'done' }),
  };
  for (const [how, end] of Object.entries(ends)) {
    const w = await conflicting(t);
    await w.check();
    w.turn('A');
    assert.ok(w.record(1), how);
    end(w);
    await w.checks(2);
    assert.equal(w.record(1), undefined, how);
    assert.deepEqual([w.got('A'), w.stops('A')], [[1, 1], 0], how);
  }
});

// ---------------------------------------------------------------------------
// REQ-04 — sequences of readings
// ---------------------------------------------------------------------------

test('REQ-04: unknown, conflicting, unknown, conflicting on one head makes one dispatch and one comment', async t => {
  const w = await conflicting(t);
  for (const state of ['unknown', 'conflicting', 'unknown', 'conflicting']) {
    w.reads(1, state);
    const before = state === 'unknown' ? w.records('conflicts') : null;
    await w.check();
    if (before) assert.deepEqual(w.records('conflicts'), before, 'unknown changes no record');
  }
  assert.deepEqual(w.got('A'), [1, 1]);
});

test('REQ-04, REQ-06: conflicting, unknown, mergeable, conflicting makes two dispatches and two comments', async t => {
  const w = await conflicting(t);
  for (const state of ['conflicting', 'unknown', 'mergeable', 'conflicting']) {
    w.reads(1, state);
    await w.check();
    if (w.steps.A.length < w.archive.A.length) w.turn('A');
  }
  assert.deepEqual([w.got('A'), w.stops('A')], [[2, 2], 0]);
});

test('REQ-02: a failed reading changes nothing', async t => {
  const w = await conflicting(t);
  await w.check();
  const before = new Map(w.redis);
  w.sourceDown = true;
  await w.check();
  assert.deepEqual([...w.redis], [...before]);
  assert.deepEqual(w.got('A'), [1, 1]);
});

// ---------------------------------------------------------------------------
// REQ-03 — whose pull request it is
// ---------------------------------------------------------------------------

test('REQ-03: of three conflicting pull requests only the one of an item in flight is sent back', async t => {
  const w = world(t);
  await delivered(w, 'A', 1);
  await delivered(w, 'D', 2);
  w.move('D', 'done');
  // The same branch name or title in an item is no match: nothing recorded it.
  await delivered(w, 'N', null, { display_name: 'pull request 3', description: url(3) });
  for (const n of [1, 2, 3]) w.reads(n, 'conflicting');
  await w.checks(2);
  assert.deepEqual([w.got('A'), w.got('D'), w.got('N')], [[1, 1], [0, 0], [0, 0]]);
  assert.deepEqual(Object.keys(w.records('conflicts')), [url(1)]);
});

test('REQ-03: a pull request that two items in flight recorded goes to the owner of the first recorder', async t => {
  const w = world(t);
  await delivered(w, 'late', null, { agent: 'backend-agent' });
  await delivered(w, 'early', null, { agent: 'frontend-agent' });
  w.records_pr('early', url(1));
  w.records_pr('late', url(1));
  w.reads(1, 'conflicting');
  await w.checks(2);
  assert.deepEqual([w.got('early'), w.got('late')], [[1, 1], [0, 0]]);
  assert.match(w.comments('early')[0], /its owner, frontend-agent/);
});

test('REQ-03: the association is matched in Core\'s normalized form', async t => {
  const w = world(t);
  await delivered(w, 'A', null);
  w.records_pr('A', '  HTTPS://GitHub.com/Acme/App/pull/1/?diff=split#files ');
  w.reads(1, 'conflicting');
  await w.check();
  assert.deepEqual(w.got('A'), [1, 1]);
  const cases = {
    'https://Host.example/Own/Repo/Pull/A/': 'https://host.example/own/repo/Pull/A',
    'https://host.example/own/repo?x=1#y': 'https://host.example/own/repo',
    ' APP-12 ': 'APP-12',
  };
  for (const [given, expected] of Object.entries(cases)) assert.equal(conflictRecovery.normalizeReference(given), expected);
});

test('REQ-03: two conflicting pull requests of one item are sent back one after the other', async t => {
  const w = await conflicting(t);
  w.records_pr('A', url(2));
  w.reads(2, 'conflicting');
  await w.checks(2);
  assert.deepEqual(w.got('A'), [1, 1]);
  w.reads(1, 'mergeable');
  w.turn('A');
  await w.check();
  assert.deepEqual(w.got('A'), [2, 2]);
  assert.match(w.sent.at(-1).prompt, /pull\/2/);
});

// ---------------------------------------------------------------------------
// REQ-05 — the comment and the dispatch
// ---------------------------------------------------------------------------

test('REQ-05: the item gets one system comment with both head commits, and its owner a prompt for the conflict, with no status change', async t => {
  const w = await conflicting(t);
  const rows = w.items.A.history.length;
  await w.check();
  const [body] = w.comments('A');
  assert.match(body, /^\[system\] /);
  for (const part of [url(1), 'head-1', DEV, 'was sent back to its owner']) assert.ok(body.includes(part), part);
  assert.ok(body.endsWith('\nTicket: A'));
  const { prompt } = w.sent.at(-1);
  assert.ok(prompt.includes(url(1)));
  assert.doesNotMatch(prompt, /has already merged/);
  assert.deepEqual([w.items.A.status, w.items.A.history.length], ['in-review', rows]);
});

test('REQ-05: a person\'s task gets one comment that asks the person, and no dispatch', async t => {
  const w = await conflicting(t);
  Object.assign(w.items.A, { assignee_agent_id: null, assignee_user: 'jane' });
  await w.checks(3);
  assert.equal(w.sentTo('A'), w.items.A.base);
  assert.equal(w.comments('A').length, 1);
  assert.match(w.comments('A')[0], /a person has to resolve the conflict/);
  assert.equal(w.record(1).dispatches, 0);
  // Given back to an agent, it is sent back.
  Object.assign(w.items.A, { assignee_agent_id: 'backend-agent', assignee_user: null });
  await w.check();
  assert.deepEqual(w.got('A'), [1, 1]);
});

test('REQ-05: a refused assignee gets the not-dispatched comment, keyed by the conflict, and the conflict stays unfinished until an agent can take it', async t => {
  const w = await conflicting(t);
  w.items.A.assignee_agent_id = 'gone-agent';
  await w.checks(3);
  assert.equal(w.sentTo('A'), w.items.A.base);
  const refusals = w.items.A.comments.filter(c => /^(?!conflict:)/.test(c.source) && c.author === 'system');
  assert.equal(refusals.length, 1);
  assert.match(refusals[0].source, /merge-conflict:A:/);
  assert.doesNotMatch(refusals[0].source, /pipeline-retry/);
  assert.deepEqual([w.record(1).dispatched, w.record(1).dispatches, w.stops('A')], [false, 0, 0]);
  w.items.A.assignee_agent_id = 'backend-agent';
  await w.checks(2);
  assert.deepEqual([w.got('A'), w.record(1).dispatches], [[1, 1], 1]);
});

test('REQ-05: a log line of a conflict that finds nobody names the conflict', async t => {
  const w = await conflicting(t);
  const { _redispatchImplementationOwner: redispatch } = require('./gateway');
  const evidence = { kind: 'merge_conflict', pull_request_url: url(1), episode_id: 'e' };
  await redispatch('missing', evidence, { dispatchId: 'x', path: 'conflict' });
  for (const user of ['jane', null]) {
    Object.assign(w.items.A, { assignee_agent_id: null, assignee_user: user });
    await redispatch('A', evidence, { dispatchId: 'x', path: 'conflict' });
  }
  const lines = w.logs.filter(line => /no agent was redispatched/.test(line));
  assert.equal(lines.length, 3);
  for (const line of lines) {
    assert.match(line, /merge conflict/);
    assert.doesNotMatch(line, /pipeline_retry/);
  }
});

// ---------------------------------------------------------------------------
// REQ-07 — a turn that is queued or running
// ---------------------------------------------------------------------------

const OPEN_TURNS = {
  'a step that has not ended': w => { w.startTurn('A'); return () => w.endTurn('A'); },
  'a dispatch with no step yet': w => () => w.turn('A'),
};
for (const [what, open] of Object.entries(OPEN_TURNS)) {
  for (const after of ['conflicting', 'mergeable']) {
    test(`REQ-07: ${what} gets nothing, across a restart, and when it ends a pull request that reads ${after} gets ${after === 'conflicting' ? 'one of each' : 'none'}`, async t => {
      const w = world(t);
      w.add('A');
      await arrive('A');
      w.records_pr('A', url(1));
      w.items.A.base = 1;
      w.reads(1, 'conflicting');
      const end = open(w);
      await w.checks(2);
      w.restart();
      await w.check();
      assert.deepEqual([w.got('A'), w.record(1)], [[0, 0], undefined]);
      end();
      w.reads(1, after);
      await w.check();
      assert.deepEqual(w.got('A'), after === 'conflicting' ? [1, 1] : [0, 0]);
    });
  }
}

test('REQ-07: a dispatch that Core has not archived yet is a queued turn, across a restart', async t => {
  const w = await conflicting(t);
  w.archiveLags = true;
  await w.check();
  w.restart();
  await w.checks(3);
  assert.deepEqual([w.got('A'), w.stops('A')], [[1, 1], 0]);
  w.archiveNow();
  await w.check();
  assert.equal(w.stops('A'), 0);
  w.turn('A');
  await w.check();
  assert.equal(w.stops('A'), 1);
});

test('REQ-07: a first dispatch that Core has not archived yet is a queued turn', async t => {
  const w = world(t);
  w.archiveLags = true;
  w.add('A');
  w.records_pr('A', url(1));
  await arrive('A');
  w.items.A.base = 1;
  w.reads(1, 'conflicting');
  await w.checks(2);
  assert.deepEqual(w.got('A'), [0, 0]);
});

test('REQ-07: a turn that began during a hold does not hide that the conflict\'s own dispatch is not archived yet', async t => {
  const w = await conflicting(t);
  w.add('Y', { status: 'in-progress' });
  w.block('A', 'Y');
  await w.check();
  // Another message reached the agent while the conflict was held.
  const late = structuredClone(w.archive.A[0]);
  late.messageId = 'other';
  late.envelope.messageId = 'other-envelope';
  late.timestamp = new Date(Date.now() + 1).toISOString();
  w.archive.A.push(late);
  w.turn('A');
  w.move('Y', 'done');
  w.archiveLags = true;
  await offerHeldWork(PROJECT);
  await w.checks(2);
  assert.deepEqual([w.got('A'), w.stops('A')], [[1, 1], 0]);
});

test('REQ-07: while Core does not answer, nothing is done', async t => {
  for (const down of ['coreDown', 'archiveDown']) {
    const w = await conflicting(t);
    w[down] = true;
    await w.check().catch(() => {});
    assert.deepEqual([w.got('A'), w.record(1)], [[0, 0], undefined], down);
    w[down] = false;
    await w.check();
    assert.deepEqual(w.got('A'), [1, 1], down);
  }
});

test('REQ-07: a failed item whose dispatch has no step gets nothing, and one of each once a person moves it to in-progress', async t => {
  const w = world(t);
  w.add('A');
  await arrive('A');
  w.records_pr('A', url(1));
  w.items.A.base = 1;
  w.reads(1, 'conflicting');
  w.move('A', 'failed', { actor: 'system' });
  await w.checks(3);
  assert.deepEqual([w.got('A'), w.record(1)], [[0, 0], undefined]);
  w.move('A', 'in-progress');
  await w.checks(2);
  assert.deepEqual(w.got('A'), [1, 1]);
});

test('REQ-07: a failed item moved to ready is dispatched, and gets one of each when that turn ends with the conflict', async t => {
  const w = await conflicting(t);
  await w.check();
  w.move('A', 'failed', { actor: 'system' });
  await w.check();
  assert.equal(w.record(1), undefined);
  await moved(w, 'A', 'ready');
  w.items.A.base = w.sentTo('A');
  const before = w.comments('A').length;
  await w.checks(2);
  assert.equal(w.got('A')[0], 0);
  w.turn('A');
  await w.checks(2);
  assert.deepEqual([w.got('A')[0], w.comments('A').length - before, w.stops('A')], [1, 1, 0]);
});

test('REQ-07: an item that needs clarification is left alone', async t => {
  const w = await conflicting(t);
  w.move('A', 'needs-clarification');
  await w.checks(3);
  assert.deepEqual([w.got('A'), w.record(1)], [[0, 0], undefined]);
});

// ---------------------------------------------------------------------------
// REQ-08 — when recovery stops
// ---------------------------------------------------------------------------

test('REQ-08: a turn that pushed nothing gets one stop comment, the move to needs-clarification and no second dispatch', async t => {
  const w = await conflicting(t);
  await w.check();
  w.turn('A');
  await w.checks(4);
  assert.deepEqual([w.got('A'), w.stops('A'), w.moves('A', 'needs-clarification')], [[1, 1], 1, 1]);
  assert.equal(w.items.A.status, 'needs-clarification');
  const [body] = w.comments('A', /no further attempt/);
  assert.match(body, /pull\/1 still conflicts .* after 1 attempt .*head commit is still head-1/);
  const { episodeId } = w.record(1);
  const own = w.commands.filter(c => (c.sourceMessageId || c.dedupeKey || '').startsWith('conflict:'));
  assert.equal(own.length, 3);
  for (const command of own) assert.ok((command.sourceMessageId || command.dedupeKey).includes(episodeId));
});

test('REQ-08: a new conflicting head after each turn gets three dispatches, and then the stop', async t => {
  const w = await conflicting(t);
  for (let push = 1; push <= 5; push += 1) {
    w.reads(1, 'conflicting', `head-${push}`);
    await w.checks(2);
    if (w.steps.A.length < w.archive.A.length) w.turn('A');
  }
  assert.deepEqual([w.got('A'), w.stops('A'), w.moves('A', 'needs-clarification')], [[3, 3], 1, 1]);
  assert.match(w.comments('A', /no further attempt/)[0], /after 3 attempts .*new head commit, head-4/);
});

test('REQ-08: a mergeable reading starts the count again', async t => {
  const w = await conflicting(t);
  for (let push = 1; push <= 4; push += 1) {
    w.reads(1, 'conflicting', `head-${push}`);
    await w.check();
    w.turn('A');
    if (push === 2) { w.reads(1, 'mergeable', 'head-2b'); await w.check(); }
  }
  assert.deepEqual([w.got('A'), w.stops('A')], [[4, 4], 0]);
});

test('REQ-08: after a person answers and moves the item to in-progress, one new conflict dispatch carries the answer', async t => {
  const w = await conflicting(t);
  await w.check();
  w.turn('A');
  await w.check();
  assert.equal(w.items.A.status, 'needs-clarification');
  w.say('A', 'Keep the new parser and drop the old one.');
  w.move('A', 'in-progress');
  await w.checks(3);
  assert.deepEqual([w.got('A'), w.stops('A')], [[2, 2], 1]);
  assert.match(w.sent.at(-1).prompt, /Keep the new parser and drop the old one\./);
  assert.equal(w.record(1).dispatches, 1);
});

test('REQ-08: the same after the agent\'s own input-required, with no stop comment', async t => {
  const w = await conflicting(t);
  await w.check();
  w.turn('A');
  w.move('A', 'needs-clarification', { actor: 'backend-agent' });
  await w.check();
  assert.equal(w.stops('A'), 0);
  w.say('A', 'Both cannot stay: keep ours.');
  w.move('A', 'in-progress');
  await w.checks(3);
  assert.deepEqual([w.got('A'), w.stops('A')], [[2, 2], 0]);
  assert.match(w.sent.at(-1).prompt, /Both cannot stay: keep ours\./);
});

test('REQ-08: a stopped record is repeated until the history shows the move, and never dispatches', async t => {
  const w = await conflicting(t);
  await w.check();
  w.turn('A');
  w.failCommand = payload => payload.status === 'needs-clarification';
  await w.checks(3);
  assert.deepEqual([w.stops('A'), w.items.A.status], [1, 'in-review']);
  w.reads(1, 'conflicting', 'head-2');
  w.failCommand = null;
  await w.checks(3);
  assert.deepEqual([w.stops('A'), w.items.A.status, w.got('A')], [1, 'needs-clarification', [1, 1]]);
});

test('REQ-08: a person\'s task that is stopped gets the comment and is not moved', async t => {
  const w = await conflicting(t);
  await w.check();
  w.turn('A');
  Object.assign(w.items.A, { assignee_agent_id: null, assignee_user: 'jane' });
  await w.checks(3);
  assert.deepEqual([w.stops('A'), w.moves('A', 'needs-clarification'), w.items.A.status], [1, 0, 'in-review']);
});

// ---------------------------------------------------------------------------
// REQ-09 — repair marks, and Dispatch Admission REQ-11 with real marks
// ---------------------------------------------------------------------------

const DEV_BUILD = 'https://jenkins.example.com/job/acme/job/dev/41/';
const PR_BUILD = 'https://jenkins.example.com/job/acme/job/PR-7/3/';
const marks = w => w.records('repairs');

test('REQ-09: a failed integration build dispatches the owner and marks the item, across a restart and `failed`, until it finishes', async t => {
  for (const end of ['done', 'cancelled']) {
    const w = world(t);
    await delivered(w);
    await retry('A', DEV_BUILD);
    assert.equal(w.sentTo('A'), 2);
    assert.equal(marks(w).A.buildUrl, DEV_BUILD);
    assert.ok(Date.parse(marks(w).A.markedAt) <= Date.now());
    w.restart();
    await offerHeldWork(PROJECT);
    assert.ok(marks(w).A);
    await moved(w, 'A', 'failed');
    await offerHeldWork(PROJECT);
    assert.ok(marks(w).A);
    await moved(w, 'A', end);
    await offerHeldWork(PROJECT);
    assert.equal(marks(w).A, undefined, end);
  }
});

test('REQ-09: a pull request\'s build, no build, a person\'s task, a refused owner and an unpromoted failure leave no mark', async t => {
  const cases = {
    'pull request': w => retry('A', PR_BUILD),
    'pull request of a job called dev': w => retry('A', 'https://jenkins.example.com/job/dev/job/PR-7/3/'),
    'no build url': w => retry('A', undefined),
    person: w => { Object.assign(w.items.A, { assignee_agent_id: null, assignee_user: 'jane' }); return retry('A', DEV_BUILD); },
    refused: w => { w.items.A.assignee_agent_id = 'gone-agent'; return retry('A', DEV_BUILD); },
    unpromoted: w => retry(undefined, DEV_BUILD),
  };
  for (const [name, run] of Object.entries(cases)) {
    const w = world(t);
    await delivered(w);
    await run(w);
    assert.deepEqual(marks(w), {}, name);
  }
});

// The newest dispatch's agent reports `completed`, with a pull request or not.
function completed(w, id, { pullRequest = null } = {}) {
  const { messageId: referenceMessageId } = w.archive[id].at(-1);
  const { contextId } = taskStore.getTaskById(id);
  return {
    schemaVersion: '1', messageId: nextId(), kind: 'gateway_operation', project: PROJECT, taskId: id, contextId, createdAt: new Date().toISOString(),
    payload: {
      state: 'completed',
      message: buildMessage({ messageId: nextId(), taskId: id, contextId, role: 'agent', parts: [buildTextPart('Nothing to change')], referenceMessageId }),
      ...(pullRequest ? { artifacts: [buildArtifact({
        artifactId: `pr-${id}`, taskId: id, name: 'pull-request',
        parts: [{ kind: 'file', file: { name: 'pull-request', mimeType: 'text/uri-list', uri: pullRequest } }],
      })] } : {}),
    },
  };
}
const AGAIN = /integration build/;

test('REQ-09: a repair completed with no pull request gets one comment that names the build, and keeps its mark', async t => {
  const w = world(t);
  await delivered(w);
  await retry('A', DEV_BUILD);
  t.mock.method(canonicalWorkItems, 'listChildren', async () => []);
  const report = completed(w, 'A');
  await handleA2ASubmission(report, PROJECT);
  await handleA2ASubmission(report, PROJECT);
  const comments = w.comments('A', AGAIN);
  assert.equal(comments.length, 1);
  assert.ok(comments[0].includes(DEV_BUILD));
  assert.match(comments[0], /run .* again/);
  assert.match(comments[0], /by hand/);
  assert.match(comments[0], /If this item has no open pull request, no new build starts by itself, and/);
  assert.equal(marks(w).A.buildUrl, DEV_BUILD);
  assert.notEqual(w.items.A.status, 'done');
});

test('REQ-09: no such comment for a repair with a pull request, one that has finished, one its report finishes, or an item with no mark', async t => {
  const cases = {
    'a pull request': async w => { await delivered(w); await retry('A', DEV_BUILD); await handleA2ASubmission(completed(w, 'A', { pullRequest: url(2) }), PROJECT); },
    finished: async w => { await delivered(w); await retry('A', DEV_BUILD); w.move('A', 'done'); await handleA2ASubmission(completed(w, 'A'), PROJECT); },
    'moved to done': async w => {
      w.add('S', { type: 'story', status: 'in-progress' });
      await delivered(w, 'A', 0, { parent_id: 'S' });
      await retry('A', DEV_BUILD);
      w.move('A', 'in-progress');
      await handleA2ASubmission(completed(w, 'A'), PROJECT);
      assert.equal(w.items.A.status, 'done');
    },
    'no mark': async w => { await delivered(w); await retry('A', PR_BUILD); await handleA2ASubmission(completed(w, 'A'), PROJECT); },
  };
  for (const [name, run] of Object.entries(cases)) {
    const w = world(t);
    t.mock.method(canonicalWorkItems, 'listChildren', async () => []);
    w.redis.sMembers = [];
    await run(w);
    assert.equal(w.items.A.comments.some(c => c.body.includes('Nothing to change') || c.body.includes('PR opened')), true, name);
    assert.deepEqual(w.comments('A', AGAIN), [], name);
  }
});

test('REQ-09: no such comment for a repair that an open child keeps open', async t => {
  const w = world(t);
  await delivered(w);
  await retry('A', DEV_BUILD);
  t.mock.method(canonicalWorkItems, 'listChildren', async () => [{ id: 'c-1', status: 'in-progress' }]);
  await handleA2ASubmission(completed(w, 'A'), PROJECT);
  assert.deepEqual(w.comments('A', AGAIN), []);
  assert.equal(marks(w).A.buildUrl, DEV_BUILD);
});

test('REQ-09: a redispatch that throws takes its mark back, and its redelivery marks and dispatches once', async t => {
  const w = world(t);
  await delivered(w);
  w.failSend = true;
  await assert.rejects(retry('A', DEV_BUILD, 'ev-1'));
  assert.deepEqual(marks(w), {});
  w.failSend = false;
  await retry('A', DEV_BUILD, 'ev-1');
  await retry('A', DEV_BUILD, 'ev-2');
  assert.deepEqual([w.sentTo('A'), marks(w).A.buildUrl], [2, DEV_BUILD]);
});

test('REQ-09: a later build whose redispatch throws gives the earlier build\'s mark back', async t => {
  const w = world(t);
  await delivered(w);
  await retry('A', DEV_BUILD);
  const first = marks(w).A;
  w.failSend = true;
  await assert.rejects(retry('A', DEV_BUILD.replace('41', '42')));
  assert.deepEqual(marks(w).A, first);
});

test('REQ-09: two items sent back by one build are both marked and both dispatched', async t => {
  const w = world(t);
  await delivered(w, 'A', 1);
  await delivered(w, 'B', 2);
  await retry('A', DEV_BUILD);
  await retry('B', DEV_BUILD);
  assert.deepEqual([w.sentTo('A'), w.sentTo('B'), Object.keys(marks(w)).sort()], [2, 2, ['A', 'B']]);
});

test('REQ-09: a held repair of a done item stays marked, and the mark goes when the hold ends without a dispatch', async t => {
  const w = world(t);
  await delivered(w);
  w.move('A', 'done');
  w.add('Y', { status: 'in-progress' });
  w.block('A', 'Y');
  await retry('A', DEV_BUILD);
  assert.equal(w.hold('A').repairBuildUrl, DEV_BUILD);
  await offerHeldWork(PROJECT);
  assert.ok(marks(w).A);
  w.move('A', 'cancelled');
  await offerHeldWork(PROJECT);
  assert.deepEqual([w.hold('A'), marks(w).A, w.sentTo('A')], [undefined, undefined, 1]);
});

test('REQ-09: a held repair in flight keeps its mark when it is moved to ready', async t => {
  const w = world(t);
  await delivered(w);
  w.add('Y', { status: 'in-progress' });
  w.block('A', 'Y');
  await retry('A', DEV_BUILD);
  assert.ok(w.hold('A'));
  w.items.A.links = [];
  await moved(w, 'A', 'ready');
  assert.ok(marks(w).A);
  assert.equal(w.sentTo('A'), 2);
});

// A in flight as the repair of the failed integration build.
async function repairing(t) {
  const w = world(t);
  await delivered(w, 'A', 1, { writes_files: ['src/a/'] });
  await retry('A', DEV_BUILD);
  return w;
}

for (const end of ['done', 'cancelled']) {
  test(`DA REQ-11 with real marks: an arrival waits for the repair, with its build, across a restart, and is dispatched once when it is ${end}`, async t => {
    const w = await repairing(t);
    w.add('B', { writes_files: ['src/b/'] });
    await arrive('B');
    assert.deepEqual(w.hold('B').reasons.map(r => [r.kind, r.workItemId, r.buildUrl]), [['repair', 'A', DEV_BUILD]]);
    assert.ok(w.items.B.comments[0].body.includes(DEV_BUILD));
    w.restart();
    await offerHeldWork(PROJECT);
    assert.equal(w.sentTo('B'), 0);
    await moved(w, 'A', end);
    await offerHeldWork(PROJECT);
    await offerHeldWork(PROJECT);
    assert.equal(w.sentTo('B'), 1);
  });
}

test('DA REQ-11 with real marks: a failed repair keeps the hold, and is dispatched when moved to ready', async t => {
  const w = await repairing(t);
  w.add('B', { writes_files: ['src/b/'] });
  await arrive('B');
  await moved(w, 'A', 'failed');
  await offerHeldWork(PROJECT);
  await moved(w, 'A', 'ready');
  await offerHeldWork(PROJECT);
  assert.deepEqual([w.sentTo('A'), w.sentTo('B')], [3, 0]);
});

test('DA REQ-11 with real marks: only an arrival waits, so rework, a cleared block, a retry and a conflict go out', async t => {
  const paths = {
    rework: async w => { await moved(w, 'B', 'in-progress'); },
    'cleared-block': async w => {
      w.add('B', { status: 'in-progress', writes_files: ['src/B/'] });
      await handleWorkItemEventEnvelope({ messageId: nextId(), payload: { eventType: 'work_item.jira_side_effect', workItemId: 'B', data: { kind: 'blocked_cleared' } } }, PROJECT);
    },
    'pipeline-retry': async w => { w.add('B', { status: 'in-review', writes_files: ['src/B/'] }); await retry('B', PR_BUILD); },
    conflict: async w => { w.reads(2, 'conflicting'); await w.check(); },
  };
  for (const [name, run] of Object.entries(paths)) {
    const w = world(t);
    await delivered(w, 'A', 1, { writes_files: ['src/a/'] });
    // An arrival goes out before the repair is marked.
    if (['rework', 'conflict'].includes(name)) await delivered(w, 'B', 2);
    await retry('A', DEV_BUILD);
    const before = w.sentTo('B');
    await run(w);
    assert.equal(w.sentTo('B') - before, 1, name);
  }
});

test('DA REQ-11 with real marks: two marked repairs that failed are both dispatched when moved to ready', async t => {
  const w = world(t);
  await delivered(w, 'A', 1);
  await delivered(w, 'B', 2);
  for (const id of ['A', 'B']) await retry(id, DEV_BUILD);
  for (const id of ['A', 'B']) await moved(w, id, 'failed');
  for (const id of ['A', 'B']) await moved(w, id, 'ready');
  assert.deepEqual([w.sentTo('A'), w.sentTo('B')], [3, 3]);
});

test('DA REQ-11 with real marks: a held repair holds nothing until it is admitted, and its blocker is dispatched', async t => {
  const w = world(t);
  await delivered(w, 'A', 1, { writes_files: ['src/a/'] });
  w.move('A', 'done');
  w.add('Y', { writes_files: ['src/y/'] });
  w.block('A', 'Y');
  await retry('A', DEV_BUILD);
  assert.ok(marks(w).A);
  w.add('D', { writes_files: ['src/d/'] });
  for (const id of ['Y', 'D']) await arrive(id);
  assert.deepEqual([w.sentTo('Y'), w.sentTo('D')], [1, 1]);
  await moved(w, 'Y', 'done');
  await offerHeldWork(PROJECT);
  assert.equal(w.sentTo('A'), 2);
  w.add('E', { writes_files: ['src/e/'] });
  await arrive('E');
  assert.equal(w.hold('E').reasons[0].workItemId, 'A');
});

test('DA REQ-11 with real marks: a pull request build\'s retry holds no arrival', async t => {
  const w = world(t);
  await delivered(w, 'A', 1, { writes_files: ['src/a/'] });
  await retry('A', PR_BUILD);
  w.add('B', { writes_files: ['src/b/'] });
  await arrive('B');
  assert.equal(w.sentTo('B'), 1);
});

// The pipeline of a customer's project is the template as it stands: nothing
// is substituted into it. Source's own is the repository-root Jenkinsfile.
for (const file of ['setup/Jenkinsfile.template', 'Jenkinsfile']) {
  test(`REQ-09: ${file} publishes the retry only for a failure, and no option aborts an earlier build`, () => {
    const code = fs.readFileSync(path.join(__dirname, '../../..', file), 'utf8')
      .split('\n').filter(line => !/^\s*(\/\/|#)/.test(line)).join('\n');
    const blockAt = from => {
      let depth = 0;
      for (let i = code.indexOf('{', from); i < code.length; i += 1) {
        if (code[i] === '{') depth += 1;
        else if (code[i] === '}' && --depth === 0) return [from, i];
      }
      throw new Error('unbalanced braces');
    };
    const [, postEnd] = blockAt(code.lastIndexOf('post {'));
    const [start, end] = blockAt(code.indexOf('failure {', code.lastIndexOf('post {')));
    assert.ok(end < postEnd);
    const published = [...code.matchAll(/type:"pipeline_retry"/g)].map(match => match.index);
    assert.equal(published.length, 1);
    assert.ok(published[0] > start && published[0] < end);
    assert.match(code, /disableConcurrentBuilds\(\s*\)/);
    assert.doesNotMatch(code, /abortPrevious|milestone\s*[({]/);
  });
}

// ---------------------------------------------------------------------------
// Delivery Monitoring REQ-04 — a conflict session that submits nothing
// ---------------------------------------------------------------------------

const silentReport = (w, id = 'A') => ({
  kind: 'task_status', project: PROJECT, messageId: nextId(), taskId: id, contextId: 'ctx',
  correlationId: w.archive[id].at(-1).envelope.messageId, payload: { status: 'completed', ticket_key: id, agent_name: 'backend-agent' },
});

test('Delivery Monitoring REQ-04: a conflict check within two minutes after a step ended dispatches nothing and posts nothing', async t => {
  const w = await conflicting(t);
  await w.check();
  w.turn('A');
  w.checkedAfter = 0;
  await w.checks(3);
  assert.deepEqual([w.got('A'), w.stops('A'), w.moves('A', 'needs-clarification')], [[1, 1], 0, 0]);
  w.checkedAfter = 2 * 60 * 1000;
  await w.check();
  assert.deepEqual([w.got('A'), w.stops('A'), w.moves('A', 'needs-clarification')], [[1, 1], 1, 1]);
});

test('Delivery Monitoring REQ-04: a silent conflict session is re-prompted with its conflict, and its pull request keeps its attempts', async t => {
  const w = await conflicting(t);
  await w.check();
  w.turn('A');
  w.checkedAfter = 0;
  await handleTaskStatus(silentReport(w), PROJECT);
  assert.deepEqual(w.got('A'), [2, 1]);
  assert.match(w.sent.at(-1).prompt, /pull\/1[\s\S]*## YOUR LAST SESSION DID NOT REPORT/);
  assert.equal(w.record(1).dispatches, 1);
  // The re-prompted session runs, so a check leaves the pull request alone.
  w.startTurn('A');
  w.checkedAfter = 2 * 60 * 1000;
  await w.checks(3);
  assert.deepEqual([w.got('A'), w.record(1).dispatches, w.stops('A')], [[2, 1], 1, 0]);
});

// ---------------------------------------------------------------------------
// Delivery Monitoring REQ-01 — the stall checks run at every check
// ---------------------------------------------------------------------------

// Item A in review with pull request 1, which has no build, and a Quality
// Engineer's item V whose dispatch never ended. Nothing conflicts.
async function stalled(t) {
  const w = world(t);
  await delivered(w);
  w.open = [{ url: url(1), headCommit: 'head-1', mergeState: 'mergeable', hasBuild: false }];
  w.add('V', { agent: 'quality-engineer-agent', status: 'in-progress' });
  const at = new Date().toISOString();
  const flights = w.records('flights');
  flights.V = {
    workItemId: 'V', dispatchId: 'verify-1', admittedAt: at, publishedAt: at, writer: false, fromReview: false, statusRowId: null,
    latestDispatch: { dispatchId: 'verify-1', at, path: 'arrival', evidence: null },
  };
  w.redis.set(admission.recordsKey('flights', PROJECT), JSON.stringify(flights));
  w.reported = () => [w.comments('A', /no build for/).length, w.comments('V', /no verdict for/).length];
  return w;
}
const HOURS = 60 * 60 * 1000;

test('Delivery Monitoring REQ-01: both stall checks run when no pull request conflicts and no conflict record exists', async t => {
  const w = await stalled(t);
  await w.check();
  assert.deepEqual(w.reported(), [0, 0]);
  w.checkedAfter = 2 * HOURS;
  await w.checks(3);
  assert.deepEqual(w.records('conflicts'), {});
  assert.deepEqual(w.reported(), [1, 1]);
});

test('Delivery Monitoring REQ-01: the verification check runs when the source can\'t be read, and no pull request record changes', async t => {
  const w = await stalled(t);
  await w.check();
  const builds = () => Object.values(w.records('stalls')).filter(record => record.kind === 'pull-request-build');
  const before = builds();
  assert.equal(before.length, 1);
  w.sourceDown = true;
  w.checkedAfter = 2 * HOURS;
  await w.checks(3);
  assert.deepEqual(w.reported(), [0, 1]);
  assert.deepEqual(builds(), before);
});

test('Delivery Monitoring REQ-01: a stall check that fails stops neither the other one nor Conflict Recovery', async t => {
  const stallChecks = require('./stallChecks');
  for (const [broken, reported] of [['checkVerifications', [1, 0]], ['checkPullRequestBuilds', [0, 1]]]) {
    const w = await stalled(t);
    await delivered(w, 'B', 2);
    w.reads(2, 'conflicting');
    await w.check();
    t.mock.method(stallChecks, broken, async () => { throw new Error('broken'); });
    w.checkedAfter = 2 * HOURS;
    await w.checks(2);
    assert.deepEqual(w.reported(), reported, broken);
    assert.deepEqual(w.got('B'), [1, 1]);
    assert.ok(w.logs.some(line => /could not be checked \(broken\)/.test(line)));
  }
});

test('Delivery Monitoring REQ-01: with a slow Core and 50 items in flight, a conflict fixed just after the reading is not sent to a person', async t => {
  const w = await conflicting(t);
  await w.check();
  assert.deepEqual(w.got('A'), [1, 1]);
  const flights = w.records('flights');
  for (let i = 1; i < 50; i += 1) {
    w.add(`I${i}`, { status: 'in-progress' });
    flights[`I${i}`] = { ...flights.A, workItemId: `I${i}`, dispatchId: `d-${i}`, latestDispatch: null, statusRowId: null };
  }
  w.redis.set(admission.recordsKey('flights', PROJECT), JSON.stringify(flights));
  w.restart();
  // Each read of an item takes Core one second of the check's clock.
  const getWorkItem = canonicalWorkItems.getWorkItem;
  let reads = 0;
  w.checkedAfter = 0;
  t.mock.method(canonicalWorkItems, 'getWorkItem', async (...args) => { reads += 1; w.checkedAfter += 1000; return getWorkItem(...args); });
  // The agent pushes its fix and ends its turn five seconds after the reading.
  w.startTurn('A');
  w.steps.A.at(-1).endedAt = new Date(Date.now() + 5000).toISOString();
  await w.check();
  assert.deepEqual([w.stops('A'), w.moves('A', 'needs-clarification')], [0, 0]);
  assert.equal(reads, 100, 'the rebuild and one shared read of the items');
});

test('Delivery Monitoring REQ-01: the stall checks run when Conflict Recovery fails', async t => {
  const w = await stalled(t);
  await w.check();
  const client = redis.getClient();
  t.mock.method(redis, 'getClient', () => ({ ...client, get: async key => {
    if (key === admission.recordsKey('conflicts', PROJECT)) throw new Error('conflict records unreadable');
    return client.get(key);
  } }));
  w.checkedAfter = 2 * HOURS;
  await assert.rejects(w.check(), /conflict records unreadable/);
  assert.deepEqual(w.reported(), [1, 1]);
});
