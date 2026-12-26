'use strict';

// Delivery Monitoring REQ-04 and REQ-05: what a session that ended without
// submitting anything leads to. The reports and the submissions go through the
// gateway's own routing, and the dispatches through the real admission queue.
// The session is a stand-in: the test sends what the session would send. Core
// is an in-memory stand-in that applies ScrumMaster's commands, and Redis is a
// Map that outlives a restart, as in conflictRecovery.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { FIXTURE_TABLES, useAgentDocs } = require('../test/support/agentDocs');
const AGENT_DOCS = useAgentDocs({ tables: FIXTURE_TABLES });
const CONFIG = fs.mkdtempSync(path.join(os.tmpdir(), 'scrummaster-reprompt-'));
process.env.PROJECTS_CONFIG_PATH = path.join(CONFIG, 'projects.json');
const PROJECT = 'acme';
fs.writeFileSync(process.env.PROJECTS_CONFIG_PATH, JSON.stringify({
  projects: [{ name: PROJECT, agents: ['backend-agent', 'refinement-agent'] }],
}));
process.env.MEMORY_API_URL = '';
test.after(() => { for (const dir of [AGENT_DOCS, CONFIG]) fs.rmSync(dir, { recursive: true, force: true }); });

const redis = require('./redis');
const { fromStreamFields } = require('./envelope');
const handlers = require('./handlers');
const canonicalWorkItems = require('./canonicalWorkItems');
const taskStore = require('./a2a/taskStore');
const { buildMessage, buildTextPart } = require('./a2a/parts');
const admission = require('./admission');
const { handleWorkItemEventEnvelope, offerHeldWork, _resetOffers } = require('./dispatchConsumer');
const { withLastSessionSection } = require('./prompt');
const {
  _dispatchGatewayOperation: dispatchGatewayOperation,
  _redispatchImplementationOwner: redispatchImplementationOwner,
} = require('./gateway');

// ---------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------

function world(t) {
  t.mock.reset();
  const w = { items: {}, archive: {}, sent: [], commands: [], redis: new Map() };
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

  const read = value => (value ? structuredClone(value) : null);
  t.mock.method(canonicalWorkItems, 'getWorkItem', async id => {
    // What changes while the gate reads another item.
    if (w.onRead && w.onRead.id === id) { const { run } = w.onRead; w.onRead = null; run(); }
    return read(w.items[id]);
  });
  t.mock.method(canonicalWorkItems, 'getMode', async () => ({ mode: 'local', jiraProjectKey: null }));
  t.mock.method(canonicalWorkItems, 'getA2ATask', async id => {
    return read(w.archive[id] && { taskId: id, messages: w.archive[id], steps: [] });
  });
  t.mock.method(admission, 'listProjectWorkItems', async () => read(Object.values(w.items).map(({ baseline, history, links, ...row }) => row)));

  const alive = () => { if (w.stopped) throw new Error('this process has stopped'); };
  const keys = new Set();
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload, { dedupeKey } = {}) => {
    alive();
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
      if (w.stopAfterFlight && key === admission.recordsKey('flights', PROJECT) && w.stopAfterFlight(JSON.parse(value).A)) w.stopped = true;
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
      w.sent.push({ id: message.taskId, prompt: message.parts[0].text, envelopeId: messageId, dispatchId: idemKey.split(':dispatch:')[1] });
      (w.archive[message.taskId] = w.archive[message.taskId] || []).push( { messageId: message.messageId, direction: 'dispatch', timestamp: now(), referenceMessageId: message.referenceMessageId, metadata: message.metadata, envelope });
      if (w.stopAfterSend) w.stopped = true;
      return '1-0';
    },
  }));
  t.mock.method(redis, 'releaseOnce', async key => { w.redis.delete(key); });
  t.mock.method(handlers, 'findBlockedMarker', async () => null);
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, () => {});
  w.records = kind => JSON.parse(w.redis.get(admission.recordsKey(kind, PROJECT)) || '{}');
  w.flight = id => w.records('flights')[id];
  w.hold = id => w.records('holds')[id];
  w.sentTo = id => w.sent.filter(message => message.id === id);
  w.rePrompts = id => w.sentTo(id).filter(message => /^re-prompt:/.test(message.dispatchId));
  w.questions = id => w.items[id].comments.filter(c => /two sessions in a row/.test(c.body));
  w.asked = id => w.commands.filter(c => c.command === 'transitionStatus' && c.workItemId === id && c.status === 'needs-clarification').length;
  w.restart = () => {
    w.stopped = w.stopAfterSend = false;
    w.stopAfterCommand = w.stopAfterFlight = null;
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
const event = (eventType, id, data = { id }) => handleWorkItemEventEnvelope({ messageId: nextId(), payload: { eventType, workItemId: id, data } }, PROJECT);
const arrive = id => event('work_item.created', id);
async function moved(w, id, status) {
  w.move(id, status);
  await event('work_item.status_changed', id);
}
const clearBlock = id => event('work_item.jira_side_effect', id, { kind: 'blocked_cleared' });
const RETRY = { kind: 'pipeline_failure', build_url: 'http://j/7', build_number: 7 };
const CONFLICT = { kind: 'merge_conflict', pull_request_url: 'https://github.com/acme/app/pull/1', episode_id: 'e-1' };
const retry = (id, dispatchId = nextId()) => redispatchImplementationOwner(id, RETRY, { dispatchId });
const conflict = (id, dispatchId = nextId()) => redispatchImplementationOwner(id, CONFLICT, { dispatchId, path: 'conflict' });

// The report of the session that a sent message started, by default the item's
// newest. `deliver` hands it to the gateway, again when it is called again.
function reportOf(w, id, sent = w.sentTo(id).at(-1), status = 'completed') {
  return {
    kind: 'task_status', project: PROJECT, messageId: nextId(), taskId: id, contextId: 'ctx', correlationId: sent.envelopeId,
    payload: { status, ticket_key: id, agent_name: 'backend-agent' },
  };
}
const deliver = report => dispatchGatewayOperation(report, PROJECT);
async function endsSilent(w, id) {
  const report = reportOf(w, id);
  await deliver(report);
  return report;
}

// Item A, dispatched for its arrival. Its session runs.
async function running(t, fields = {}) {
  const w = world(t);
  w.add('A', { writes_files: ['src/a/'], ...fields });
  await arrive('A');
  assert.equal(w.sentTo('A').length, 1);
  return w;
}
// ... and B, which is not done, blocks it now.
function blockA(w, status = 'in-progress') {
  w.add('B', { status, agent: null, assignee_user: 'pat' });
  w.block('A', 'B');
}
async function unblockA(w) {
  w.move('B', 'done');
  await offerHeldWork(PROJECT);
}

// ---------------------------------------------------------------------------
// REQ-04 — one new dispatch
// ---------------------------------------------------------------------------

// How an item gets the dispatch whose session is silent.
const ENDED = {
  arrival: async w => { w.add('A'); await arrive('A'); },
  'a later arrival': async w => { w.add('A'); await arrive('A'); w.move('A', 'waiting-on-dependency'); await moved(w, 'A', 'ready'); },
  'a refinement arrival': async w => { w.add('A', { agent: 'refinement-agent' }); await arrive('A'); },
  rework: async w => { w.add('A'); await arrive('A'); w.move('A', 'in-review'); await moved(w, 'A', 'in-progress'); },
  'a refinement rework': async w => { w.add('A', { agent: 'refinement-agent' }); await arrive('A'); w.move('A', 'in-review'); await moved(w, 'A', 'in-progress'); },
  'a cleared block': async w => { w.add('A'); await arrive('A'); await clearBlock('A'); },
  'a pipeline retry': async w => { w.add('A'); await arrive('A'); await retry('A'); },
  'a conflict': async w => { w.add('A'); await arrive('A'); await conflict('A'); },
};
for (const [name, dispatch] of Object.entries(ENDED)) {
  test(`REQ-04: a silent session of ${name} causes one new dispatch, with its own prompt and the added section`, async t => {
    const w = world(t);
    await dispatch(w);
    const before = w.sentTo('A').length;
    const ended = w.sentTo('A').at(-1);
    const { path: endedPath, evidence } = w.flight('A').latestDispatch;

    const report = await endsSilent(w, 'A');
    assert.equal(w.sentTo('A').length, before + 1);
    const [again] = w.rePrompts('A');
    assert.equal(again.dispatchId, `re-prompt:${report.messageId}`);
    assert.equal(again.prompt, withLastSessionSection(ended.prompt));
    const { at, ...latest } = w.flight('A').latestDispatch;
    assert.ok(Date.parse(at));
    assert.deepEqual(latest, {
      dispatchId: `re-prompt:${report.messageId}`, path: 're-prompt',
      evidence: { kind: 're_prompt', endedDispatchId: ended.dispatchId, path: endedPath, evidence },
    });
  });
}

test('REQ-04: the prompt of a first arrival is given again after a restart, which leaves no Task in memory', async t => {
  const w = await running(t);
  w.restart();
  await endsSilent(w, 'A');
  assert.equal(w.rePrompts('A')[0].prompt, withLastSessionSection(w.sentTo('A')[0].prompt));
});

test('REQ-04: the same report delivered three times gives one re-prompt, and leaves the re-prompted Task open', async t => {
  const w = await running(t);
  const report = await endsSilent(w, 'A');
  assert.equal(taskStore.getTaskById('A').state, 'working');
  await deliver(report);
  await deliver(report);
  assert.equal(w.rePrompts('A').length, 1);
  assert.equal(taskStore.getTaskById('A').state, 'working');
  assert.deepEqual(w.flight('A').reports, [{ id: report.messageId, silent: true }]);
});

const STOPS = {
  'after the verdict': w => { w.stopAfterFlight = flight => Boolean(flight.reports) && flight.latestDispatch.path === 'arrival'; },
  'after the re-prompt is recorded': w => { w.stopAfterFlight = flight => flight.latestDispatch.path === 're-prompt'; },
  'after the publish': w => { w.stopAfterSend = true; },
};
for (const [when, stop] of Object.entries(STOPS)) {
  test(`REQ-04: ScrumMaster stopped ${when} sends one re-prompt in all`, async t => {
    const w = await running(t);
    const report = reportOf(w, 'A');
    stop(w);
    await assert.rejects(deliver(report));
    assert.equal(w.stopped, true, 'the process stopped where the test says');
    assert.equal(w.rePrompts('A').length, when === 'after the publish' ? 1 : 0);
    w.restart();
    await deliver(report);
    await deliver(report);
    assert.equal(w.rePrompts('A').length, 1);
    assert.equal(w.rePrompts('A')[0].prompt, withLastSessionSection(w.sentTo('A')[0].prompt));
    assert.equal(w.questions('A').length, 0);
  });
}

test('REQ-04: a re-prompt that fails to send goes out once, when the report is delivered again', async t => {
  const w = await running(t);
  const report = reportOf(w, 'A');
  w.failSend = true;
  await assert.rejects(deliver(report), /Redis went away/);
  w.failSend = false;
  await deliver(report);
  await deliver(report);
  assert.equal(w.rePrompts('A').length, 1);
});

test('REQ-04: a report of a dispatch that is not the latest causes none, and neither does one with no latest dispatch', async t => {
  const w = await running(t);
  await deliver({ ...reportOf(w, 'A'), correlationId: 'another-envelope' });
  await deliver({ ...reportOf(w, 'A'), correlationId: null });
  assert.equal(w.sentTo('A').length, 1);

  // A flight that was rebuilt from Core has no latest-dispatch fields.
  w.redis.delete(admission.recordsKey('flights', PROJECT));
  w.restart();
  await admission.rebuildNow(PROJECT);
  assert.equal(w.flight('A').latestDispatch, undefined);
  await endsSilent(w, 'A');
  assert.equal(w.sentTo('A').length, 1);
  assert.equal(w.flight('A').reports.at(-1).silent, false);
});

test('REQ-04: a flight record keeps the latest 20 verdicts', async t => {
  const w = await running(t);
  const reports = [];
  for (let i = 0; i < 25; i += 1) {
    const report = reportOf(w, 'A', undefined, 'interrupted');
    reports.push(report.messageId);
    await deliver(report);
  }
  assert.deepEqual(w.flight('A').reports.map(report => report.id), reports.slice(-20));
});

// ---------------------------------------------------------------------------
// REQ-04 — which sessions are silent
// ---------------------------------------------------------------------------

// What the session sends through a2a-submit, on the Task it was given.
function submission(id, state = 'completed', fields = {}) {
  const { contextId, messages: given } = taskStore.getTaskById(id);
  return {
    schemaVersion: '1', kind: 'gateway_operation', project: PROJECT, messageId: nextId(), taskId: id, contextId, createdAt: new Date().toISOString(),
    payload: {
      state,
      message: buildMessage({ messageId: randomUUID(), taskId: id, contextId, role: 'agent', parts: [buildTextPart('the work is done')], referenceMessageId: given.at(-1).messageId }),
      ...fields,
    },
  };
}

const SUBMITS = {
  'one that is accepted': { verdict: 'applied', envelope: () => submission('A') },
  'one that is refused': { verdict: 'refused', envelope: () => submission('A', 'no-such-state') },
  'a question': { verdict: 'applied', envelope: () => submission('A', 'input-required') },
};
for (const [name, { verdict, envelope }] of Object.entries(SUBMITS)) {
  for (const restarted of [false, true]) {
    test(`REQ-04: a session that submitted ${name} is not re-prompted${restarted ? ', also when ScrumMaster restarted since' : ''}`, async t => {
      const w = await running(t);
      const report = reportOf(w, 'A');
      await deliver(envelope());
      assert.ok(w.commands.some(c => c.command === 'recordA2AVerdict' && c.verdict === verdict), 'the gateway gave the verdict the test names');
      if (restarted) w.restart();
      await deliver(report);
      await deliver(report);
      assert.equal(w.sentTo('A').length, 1);
      assert.deepEqual(w.flight('A').reports, [{ id: report.messageId, silent: false }]);
      assert.equal(w.flight('A').submitted, undefined, 'the mark is for this session alone');
    });
  }
}

// The mark comes before the handling (Delivery Monitoring audit F4): a
// submission whose handling throws was still sent, so its session is not
// silent.
test('REQ-04: a session whose submission throws while it is handled is not re-prompted', async t => {
  const w = await running(t);
  const report = reportOf(w, 'A');
  const envelope = submission('A');
  const lookup = t.mock.method(taskStore, 'getTaskById', () => { throw new Error('the handling failed'); });
  await assert.rejects(deliver(envelope), /the handling failed/);
  assert.ok(lookup.mock.callCount() > 0, 'the handling ran, and threw');
  lookup.mock.restore();
  assert.equal(w.flight('A').submitted, true, 'the submission is marked although its handling threw');
  await deliver(report);
  await deliver(report);
  assert.equal(w.sentTo('A').length, 1, 'no second dispatch went out');
  assert.equal(w.rePrompts('A').length, 0);
  assert.deepEqual(w.flight('A').reports, [{ id: report.messageId, silent: false }]);
});

test('REQ-04: a session that sent a decomposition is not re-prompted', async t => {
  const w = await running(t, { agent: 'refinement-agent' });
  await deliver({ kind: 'gateway_operation', project: PROJECT, messageId: nextId(), taskId: null, payload: { operation: 'materializeDecomposition', parentWorkItemId: 'A', requestingAgentId: 'refinement-agent', subtasks: [] } }).catch(() => {});
  assert.equal(w.flight('A').submitted, true);
  await endsSilent(w, 'A');
  assert.equal(w.sentTo('A').length, 1);
});

for (const status of ['failed', 'interrupted', 'retries_exhausted']) {
  test(`REQ-04: a session reported ${status} is not re-prompted`, async t => {
    const w = await running(t);
    const report = reportOf(w, 'A', undefined, status);
    await deliver(report);
    await deliver(report);
    assert.equal(w.sentTo('A').length, 1);
    assert.deepEqual(w.flight('A').reports, [{ id: report.messageId, silent: false }]);
  });
}

test('REQ-04: a session that submits after its predecessor was silent asks nobody, and a repeat of the first report does not take its mark', async t => {
  const w = await running(t);
  const first = await endsSilent(w, 'A');
  await deliver(submission('A'));
  await deliver(first);
  assert.equal(w.flight('A').submitted, true);
  await endsSilent(w, 'A');
  assert.deepEqual([w.sentTo('A').length, w.questions('A').length, w.asked('A')], [2, 0, 0]);
});

test("REQ-04: Jenkins' messages do not count as a submission", async t => {
  const w = await running(t);
  for (const type of ['pipeline_retry', 'beta_deployed', 'late_branch_push']) {
    await deliver({ kind: 'gateway_operation', project: PROJECT, messageId: nextId(), taskId: 'A', payload: { type, pullRequests: [] } });
  }
  assert.equal(w.flight('A').submitted, undefined);
  await endsSilent(w, 'A');
  assert.equal(w.rePrompts('A').length, 1);
});

for (const status of ['in-review', 'in-progress']) {
  test(`REQ-04: an item at ${status} is re-prompted once and is not moved`, async t => {
    const w = world(t);
    w.add('A', { status: 'in-progress' });
    await clearBlock('A');
    if (status === 'in-review') w.move('A', 'in-review');
    const commands = w.commands.length;
    await endsSilent(w, 'A');
    assert.equal(w.rePrompts('A').length, 1);
    assert.equal(w.items.A.status, status);
    assert.equal(w.commands.length, commands);
  });
}

// ---------------------------------------------------------------------------
// REQ-04 — the conditions
// ---------------------------------------------------------------------------

const NOT_NEEDED = {
  done: w => w.move('A', 'done'),
  cancelled: w => w.move('A', 'cancelled'),
  failed: w => w.move('A', 'failed'),
  'needs-clarification': w => w.move('A', 'needs-clarification'),
  'at a custom status of baseline done': w => w.move('A', 'shipped', { baseline: 'done' }),
  "a person's task": w => Object.assign(w.items.A, { assignee_agent_id: null, assignee_user: 'pat' }),
};
for (const [name, change] of Object.entries(NOT_NEEDED)) {
  test(`REQ-04: a silent report whose item is ${name} causes no dispatch, no comment and no move`, async t => {
    const w = await running(t);
    change(w);
    const commands = w.commands.length;
    const report = await endsSilent(w, 'A');
    assert.deepEqual(w.flight('A').reports, [{ id: report.messageId, silent: true }]);
    assert.equal(w.sentTo('A').length, 1);
    assert.equal(w.commands.length, commands);
    assert.equal(w.hold('A'), undefined);
  });
}

for (const first of ['the report', 'the move']) {
  test(`REQ-04: an item that a person moves to ready during the session gets one dispatch, when ScrumMaster handles ${first} first`, async t => {
    const w = await running(t);
    w.move('A', 'ready');
    const report = reportOf(w, 'A');
    const handle = [() => deliver(report), () => event('work_item.status_changed', 'A')];
    if (first === 'the move') handle.reverse();
    for (const run of handle) await run();
    await deliver(report);
    assert.equal(w.sentTo('A').length, 2);
    assert.equal(w.rePrompts('A').length, 0);
  });

  test(`REQ-04: an item that a person sends back from review during the session gets one dispatch, when ScrumMaster handles ${first} first`, async t => {
    const w = await running(t);
    w.move('A', 'in-review');
    w.move('A', 'in-progress');
    const report = reportOf(w, 'A');
    const handle = [() => deliver(report), () => event('work_item.status_changed', 'A')];
    if (first === 'the move') handle.reverse();
    for (const run of handle) await run();
    assert.equal(w.sentTo('A').length, 2);
    assert.equal(w.rePrompts('A').length, 0);
  });
}

test("REQ-04: the gate's own move from in-review does not count as a move that dispatches, and a person's later one does", async t => {
  for (const personMoves of [false, true]) {
    const w = world(t);
    w.add('A', { status: 'in-review' });
    await conflict('A');
    assert.equal(w.items.A.status, 'in-progress', 'the gate moved the item');
    if (personMoves) {
      w.move('A', 'in-review');
      w.move('A', 'in-progress');
      w.move('A', 'assigned');
    }
    await endsSilent(w, 'A');
    assert.equal(w.rePrompts('A').length, personMoves ? 0 : 1);
  }
});

test('REQ-04: the conditions are read again where the re-prompt is admitted', async t => {
  const w = await running(t);
  blockA(w, 'done');
  // The gate reads B after its first look at A, and before it admits A.
  w.onRead = { id: 'B', run: () => w.move('A', 'ready') };
  await endsSilent(w, 'A');
  assert.equal(w.onRead, null);
  assert.equal(w.rePrompts('A').length, 0);
  assert.equal(w.flight('A').latestDispatch.path, 'arrival');
  await event('work_item.status_changed', 'A');
  assert.equal(w.sentTo('A').length, 2);
});

test('REQ-04: the conditions are read again where the re-prompt is held', async t => {
  const w = await running(t);
  blockA(w);
  const commands = w.commands.length;
  w.onRead = { id: 'B', run: () => w.move('A', 'done') };
  await endsSilent(w, 'A');
  assert.equal(w.onRead, null);
  assert.equal(w.hold('A'), undefined);
  assert.equal(w.commands.length, commands);
});

// ---------------------------------------------------------------------------
// REQ-04 — a pipeline retry or a conflict at the same time
// ---------------------------------------------------------------------------

for (const [name, redispatch, words] of [['pipeline retry', retry, /http:\/\/j\/7/], ['conflict', conflict, /can no longer be merged/]]) {
  test(`REQ-04: a ${name} that is queued when the report arrives goes out once, and there is no re-prompt`, async t => {
    const w = await running(t);
    const report = reportOf(w, 'A');
    await redispatch('A');
    await deliver(report);
    assert.equal(w.sentTo('A').length, 2);
    assert.match(w.sentTo('A')[1].prompt, words);
    assert.equal(w.rePrompts('A').length, 0);
  });

  test(`REQ-04: a ${name} that is held when the report arrives goes out once with its own evidence, and there is no re-prompt`, async t => {
    const w = await running(t);
    blockA(w);
    await redispatch('A', 'other-1');
    assert.equal(w.hold('A').dispatchId, 'other-1');
    await endsSilent(w, 'A');
    assert.equal(w.hold('A').dispatchId, 'other-1');
    await unblockA(w);
    assert.deepEqual(w.sentTo('A').slice(1).map(message => message.dispatchId), ['other-1']);
    assert.match(w.sentTo('A')[1].prompt, words);
  });

  test(`REQ-04: a ${name} that arrives after the re-prompt was published goes out behind it`, async t => {
    const w = await running(t);
    const report = await endsSilent(w, 'A');
    await redispatch('A', 'other-1');
    await deliver(report);
    assert.deepEqual(w.sentTo('A').slice(1).map(message => message.dispatchId), [`re-prompt:${report.messageId}`, 'other-1']);
  });

  test(`REQ-04: a ${name} that arrives while the re-prompt is held takes over its hold, and only that one goes out`, async t => {
    const w = await running(t);
    blockA(w);
    const report = await endsSilent(w, 'A');
    assert.equal(w.hold('A').path, 're-prompt');
    await redispatch('A', 'other-1');
    assert.equal(w.hold('A').dispatchId, 'other-1');
    await deliver(report);
    await unblockA(w);
    await offerHeldWork(PROJECT);
    assert.deepEqual(w.sentTo('A').slice(1).map(message => message.dispatchId), ['other-1']);
    assert.match(w.sentTo('A')[1].prompt, words);
  });
}

// ---------------------------------------------------------------------------
// REQ-04 — a held re-prompt
// ---------------------------------------------------------------------------

for (const reason of ['a blocker', 'a pause']) {
  test(`REQ-04: a re-prompt held for ${reason} goes out once when the hold ends, also after a restart and a repeated report`, async t => {
    const w = await running(t);
    blockA(w);
    const report = await endsSilent(w, 'A');
    if (reason === 'a pause') {
      // The hold as Quota-Aware Dispatch will write it: its reason names no item.
      const holds = w.records('holds');
      holds.A.reasons = [{ kind: 'usage-limit', workItemId: null, text: 'the project is paused at its usage limit' }];
      w.redis.set(admission.recordsKey('holds', PROJECT), JSON.stringify(holds));
    }
    await deliver(report);
    w.restart();
    await deliver(report);
    assert.equal(w.rePrompts('A').length, 0);
    const { path: heldPath, dispatchId, evidence } = w.hold('A');
    assert.deepEqual([heldPath, dispatchId, evidence.path], ['re-prompt', `re-prompt:${report.messageId}`, 'arrival']);

    await unblockA(w);
    await offerHeldWork(PROJECT);
    await deliver(report);
    assert.equal(w.rePrompts('A').length, 1);
    assert.equal(w.rePrompts('A')[0].prompt.startsWith(w.sentTo('A')[0].prompt.split('## TICKET CONTEXT')[0]), true);
    assert.match(w.rePrompts('A')[0].prompt, /## YOUR LAST SESSION DID NOT REPORT/);
    assert.equal(w.hold('A'), undefined);
  });
}

for (const [name, change] of Object.entries({
  'left the status it was held in': w => w.move('A', 'in-review'),
  'was given to a person': w => Object.assign(w.items.A, { assignee_agent_id: null, assignee_user: 'pat' }),
})) {
  test(`REQ-04: a held re-prompt whose item ${name} does not go out, and its hold ends`, async t => {
    const w = await running(t);
    blockA(w);
    await endsSilent(w, 'A');
    change(w);
    await unblockA(w);
    assert.equal(w.rePrompts('A').length, 0);
    assert.equal(w.hold('A'), undefined);
  });
}

test('REQ-04: a held re-prompt whose item a newer dispatch has reached does not go out', async t => {
  const w = await running(t);
  blockA(w);
  await endsSilent(w, 'A');
  // The dispatch of an item that is already in flight can go out in the time
  // that the offer needs to reach the gate.
  const flights = w.records('flights');
  flights.A.latestDispatch = { ...flights.A.latestDispatch, dispatchId: 'other-1', path: 'pipeline-retry', evidence: RETRY };
  w.redis.set(admission.recordsKey('flights', PROJECT), JSON.stringify(flights));
  await unblockA(w);
  assert.equal(w.rePrompts('A').length, 0);
  assert.equal(w.hold('A'), undefined);
});

// The ended dispatch D went out, and its own event is delivered again, because
// ScrumMaster stopped before it acknowledged the event.
const ENDED_AGAIN = {
  arrival: async w => {
    const envelope = { messageId: nextId(), payload: { eventType: 'work_item.created', workItemId: 'A', data: { id: 'A' } } };
    const again = () => handleWorkItemEventEnvelope(envelope, PROJECT);
    w.stopAfterSend = true;
    await assert.rejects(again());
    w.restart();
    return again;
  },
  'pipeline retry': async () => { await arrive('A'); await retry('A', 'ended-1'); return () => retry('A', 'ended-1'); },
  conflict: async () => { await arrive('A'); await conflict('A', 'ended-1'); return () => conflict('A', 'ended-1'); },
};
for (const [name, dispatch] of Object.entries(ENDED_AGAIN)) {
  for (const blocked of [true, false]) {
    test(`REQ-04: a repeat of the ended ${name} leaves the hold of its re-prompt as it is, when the item is ${blocked ? 'still blocked' : 'no longer blocked'}`, async t => {
      const w = world(t);
      w.add('A', { writes_files: ['src/a/'] });
      const again = await dispatch(w);
      const before = w.sentTo('A').length;
      blockA(w);
      const report = await endsSilent(w, 'A');
      if (!blocked) w.move('B', 'done');
      await again();
      assert.equal(w.hold('A').dispatchId, `re-prompt:${report.messageId}`);
      assert.equal(w.sentTo('A').length, before);
      await unblockA(w);
      await offerHeldWork(PROJECT);
      assert.deepEqual(w.sentTo('A').slice(before).map(message => message.dispatchId), [`re-prompt:${report.messageId}`]);
      assert.equal(w.hold('A'), undefined);
      assert.equal(w.items.A.status, 'in-progress');
    });
  }
}

test('REQ-04: a re-prompt that starts a new flight and fails to send keeps the verdict, and goes out when the report is delivered again', async t => {
  const w = await running(t);
  const report = reportOf(w, 'A');
  w.move('A', 'done');
  w.move('A', 'in-progress');
  w.failSend = true;
  await assert.rejects(deliver(report), /Redis went away/);
  assert.deepEqual(w.flight('A').reports, [{ id: report.messageId, silent: true }]);
  w.failSend = false;
  await deliver(report);
  await deliver(report);
  assert.equal(w.rePrompts('A').length, 1);
});

test('REQ-04: a re-prompt is held in the status its item has by then, and goes out when the hold ends', async t => {
  const w = await running(t);
  blockA(w);
  w.onRead = { id: 'B', run: () => w.move('A', 'in-review') };
  await endsSilent(w, 'A');
  assert.equal(w.onRead, null);
  assert.equal(w.hold('A').status, 'in-review');
  await unblockA(w);
  assert.equal(w.rePrompts('A').length, 1);
  assert.equal(w.items.A.status, 'in-review');
});

test('REQ-04: a re-prompt makes the move that a stop kept the ended dispatch from making', async t => {
  const w = world(t);
  w.add('A', { writes_files: ['src/a/'] });
  blockA(w);
  await arrive('A');
  w.stopAfterSend = true;
  w.move('B', 'done');
  await offerHeldWork(PROJECT).catch(() => {});
  assert.equal(w.stopped, true);
  w.restart();
  assert.deepEqual([w.sentTo('A').length, w.items.A.status], [1, 'ready']);
  await endsSilent(w, 'A');
  await offerHeldWork(PROJECT);
  assert.equal(w.rePrompts('A').length, 1);
  assert.equal(w.items.A.status, 'in-progress');
  assert.equal(w.hold('A'), undefined);
});

// ---------------------------------------------------------------------------
// REQ-05 — a second silent session
// ---------------------------------------------------------------------------

test('REQ-05: two silent sessions in a row leave the item at needs-clarification with one comment and two dispatches', async t => {
  const w = await running(t);
  await endsSilent(w, 'A');
  const second = await endsSilent(w, 'A');
  await deliver(second);
  await deliver(second);
  assert.equal(w.items.A.status, 'needs-clarification');
  assert.equal(w.questions('A').length, 1);
  assert.equal(w.asked('A'), 1);
  assert.equal(w.sentTo('A').length, 2);
  assert.equal(w.questions('A')[0].source, `silent-twice:${second.messageId}`);
  assert.equal(w.commands.at(-1).dedupeKey, `silent-twice:${second.messageId}`);
  assert.ok(w.flight('A'), 'the item stays in flight');
});

test('REQ-05: ScrumMaster stopped between the comment and the move ends with one of each', async t => {
  const w = await running(t);
  await endsSilent(w, 'A');
  const second = reportOf(w, 'A');
  w.stopAfterCommand = payload => payload.command === 'appendComment';
  await assert.rejects(deliver(second));
  assert.equal(w.stopped, true);
  assert.deepEqual([w.questions('A').length, w.asked('A')], [1, 0]);
  w.restart();
  await deliver(second);
  await deliver(second);
  assert.deepEqual([w.questions('A').length, w.asked('A')], [1, 1]);
  assert.equal(w.sentTo('A').length, 2);
});

test("REQ-05: the first session's report delivered again after the re-prompt posts no comment and moves nothing", async t => {
  const w = await running(t);
  const first = await endsSilent(w, 'A');
  const commands = w.commands.length;
  w.restart();
  await deliver(first);
  assert.equal(w.commands.length, commands);
  assert.equal(w.sentTo('A').length, 2);
});

test('REQ-05: an item that a person moves to ready, and whose session is silent again, is re-prompted once more', async t => {
  const w = await running(t);
  await endsSilent(w, 'A');
  await endsSilent(w, 'A');
  await moved(w, 'A', 'ready');
  assert.equal(w.sentTo('A').length, 3);
  await endsSilent(w, 'A');
  assert.equal(w.rePrompts('A').length, 2);
  await endsSilent(w, 'A');
  assert.equal(w.items.A.status, 'needs-clarification');
  assert.equal(w.questions('A').length, 2);
  assert.equal(w.sentTo('A').length, 4);
});

for (const [name, change] of Object.entries({
  finished: w => w.move('A', 'done'),
  'moved to ready by a person': w => { w.move('A', 'assigned'); w.move('A', 'ready'); },
  "a person's task": NOT_NEEDED["a person's task"],
})) {
  test(`REQ-05: a second silent session of an item that is ${name} asks nobody`, async t => {
    const w = await running(t);
    await endsSilent(w, 'A');
    change(w);
    await endsSilent(w, 'A');
    assert.deepEqual([w.questions('A').length, w.asked('A'), w.sentTo('A').length], [0, 0, 2]);
  });
}

test('REQ-05: a hold that its item has left does not keep the second silent session from asking a person', async t => {
  const w = await running(t);
  await endsSilent(w, 'A');
  blockA(w);
  await retry('A', 'other-1');
  assert.equal(w.hold('A').dispatchId, 'other-1');
  w.move('A', 'in-review');
  await endsSilent(w, 'A');
  assert.equal(w.items.A.status, 'needs-clarification');
  assert.deepEqual([w.questions('A').length, w.asked('A'), w.sentTo('A').length], [1, 1, 2]);
  assert.equal(w.hold('A'), undefined);
});

test('REQ-05: a hold that still waits for its item is dispatched later, and the second silent session asks nobody', async t => {
  const w = await running(t);
  await endsSilent(w, 'A');
  blockA(w);
  await retry('A', 'other-1');
  await endsSilent(w, 'A');
  assert.deepEqual([w.questions('A').length, w.asked('A')], [0, 0]);
  await unblockA(w);
  assert.equal(w.sentTo('A').at(-1).dispatchId, 'other-1');
});
