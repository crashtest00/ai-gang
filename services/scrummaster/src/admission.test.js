'use strict';

// The dispatch admission gate (Dispatch Admission REQ-01, REQ-02, REQ-05 to
// REQ-11), driven through the real entries of its paths: the dispatch
// consumer's event handler and the gateway's pipeline retry. Core is an
// in-memory stand-in that applies ScrumMaster's commands, and Redis is a Map
// that outlives a restart. The write-set comparison is writeSets.test.js's.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FIXTURE_TABLES, useAgentDocs } = require('../test/support/agentDocs');
const AGENT_DOCS = useAgentDocs({ tables: { ...FIXTURE_TABLES, tools: { ...FIXTURE_TABLES.tools, 'qe-report': [] } } });
const CONFIG = fs.mkdtempSync(path.join(os.tmpdir(), 'scrummaster-admission-'));
process.env.PROJECTS_CONFIG_PATH = path.join(CONFIG, 'projects.json');
const PROJECT = 'acme';
fs.writeFileSync(process.env.PROJECTS_CONFIG_PATH, JSON.stringify({
  projects: [{
    name: PROJECT,
    agents: ['backend-agent', 'frontend-agent', 'refinement-agent', 'quality-engineer-agent', 'pm-drafting-agent'],
  }],
}));
process.env.MEMORY_API_URL = '';
test.after(() => { for (const dir of [AGENT_DOCS, CONFIG]) fs.rmSync(dir, { recursive: true, force: true }); });

const axios = require('axios');
const redis = require('./redis');
const { fromStreamFields } = require('./envelope');
const handlers = require('./handlers');
const canonicalWorkItems = require('./canonicalWorkItems');
const taskStore = require('./a2a/taskStore');
const admission = require('./admission');
const registry = require('./registry');
const streams = require('./streams');
const { handleWorkItemEventEnvelope, offerHeldWork, startDispatchConsumers, stopDispatchConsumers, _resetOffers } = require('./dispatchConsumer');
const {
  _handlePipelineRetry: handlePipelineRetry,
  _redispatchImplementationOwner: redispatchImplementationOwner,
} = require('./gateway');

// ---------------------------------------------------------------------------
// The world: Core, Redis and the agents' streams
// ---------------------------------------------------------------------------

const LOCAL = 'local';
const EXTERNAL = 'jira';

function world(t, { mode = LOCAL } = {}) {
  // A test that builds several worlds must not stack their mocks: they would be
  // restored in the order they were made, and one would stay for the next test.
  t.mock.reset();
  const w = { items: {}, archive: {}, sent: [], commands: [], redis: new Map(), reachable: true, delay: 0, afterReads: null };
  let clock = Date.now();
  let rowId = 0;
  const now = () => { clock = Math.max(clock + 1, Date.now()); return new Date(clock).toISOString(); };

  // An item that has reached `status` by the moves that a person makes.
  w.add = (id, { status = 'ready', agent = 'backend-agent', files = null, services = null, ...over } = {}) => {
    w.items[id] = {
      id, project: PROJECT, type: 'task', status: 'proposed', baseline: 'proposed', external_key: null, parent_id: null,
      display_name: `Item ${id}`, description: '', comments: [], links: [], assignee_agent_id: agent, assignee_user: null,
      writes_files: files, writes_services: services, history: [], ...over,
    };
    if (status !== 'proposed') w.move(id, status);
  };
  w.move = (id, status, { actor = 'a-person', baseline = status } = {}) => {
    const item = w.items[id];
    if (item.status === status) return;
    rowId += 1;
    item.history.push({ id: `row-${rowId}`, field: 'status', old_value: item.status, new_value: status, actor, occurred_at: now() });
    item.status = status;
    item.baseline = baseline;
  };
  // Core gives a link with the items at both of its ends.
  w.block = (id, by) => {
    for (const end of [id, by]) {
      if (w.items[end]) w.items[end].links.push({ link_type: 'blocks', from_work_item_id: by, to_work_item_id: id });
    }
  };
  // A dispatch message in Core's archive.
  w.archived = (id, metadata = { effectiveConfiguration: { agentId: w.items[id].assignee_agent_id, tools: { granted: ['edit-file'] }, versions: {} } }) => {
    (w.archive[id] = w.archive[id] || []).push({ messageId: `archived-${id}-${rowId}`, direction: 'dispatch', timestamp: now(), metadata });
  };

  const read = async answer => {
    if (w.delay) await new Promise(resolve => setTimeout(resolve, w.delay));
    if (!w.reachable) throw new Error('connect ECONNREFUSED');
    return answer === null ? null : structuredClone(answer);
  };
  t.mock.method(canonicalWorkItems, 'getWorkItem', async id => read(w.items[id] || null));
  t.mock.method(canonicalWorkItems, 'getMode', async () => ({ mode, jiraProjectKey: null }));
  t.mock.method(canonicalWorkItems, 'getA2ATask', async id => read(w.archiveDown ? raise('archive unreadable') : w.archive[id] ? { taskId: id, messages: w.archive[id] } : null));
  t.mock.method(canonicalWorkItems, 'getNewestBetaDeployment', async () => ({ deployedSha: 'b'.repeat(40), buildIdentifier: 'build-1', betaUrl: null, recordedAt: 'x' }));
  t.mock.method(admission, 'listProjectWorkItems', async () => read(Object.values(w.items).map(({ baseline, history, links, ...row }) => row)));

  const commandKeys = new Set();
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload, { dedupeKey } = {}) => {
    if (w.stopped || (w.failCommand && w.failCommand(payload))) throw new Error('Redis went away');
    if (dedupeKey && commandKeys.has(dedupeKey)) return;
    if (dedupeKey) commandKeys.add(dedupeKey);
    w.commands.push(payload);
    const item = w.items[payload.workItemId];
    if (payload.command === 'transitionStatus') {
      w.move(payload.workItemId, payload.status, { actor: mode === EXTERNAL ? 'tracker-webhook' : payload.actor });
    } else if (payload.command === 'appendComment' && !item.comments.some(c => c.source === payload.sourceMessageId)) {
      item.comments.push({ author: payload.author, body: payload.body, source: payload.sourceMessageId, created_at: now() });
    }
  });

  t.mock.method(redis, 'getClient', () => ({
    async set(key, value, opts = {}) {
      if (w.stopped) throw new Error('this process has stopped');
      if (opts.NX && w.redis.has(key)) return null;
      w.redis.set(key, value);
      return 'OK';
    },
    async get(key) {
      if (w.stopped) throw new Error('this process has stopped');
      return w.redis.has(key) ? w.redis.get(key) : null;
    },
    // streams.publish's script: the dedupe key and an agent's stream together.
    // Core's archive reads the stream later: at once here, or never while
    // `archiveLags`.
    async eval(script, { keys: [, idemKey], arguments: [messageId, , ...pairs] }) {
      if (w.failSend) throw new Error('Redis went away');
      if (w.redis.has(idemKey)) return null;
      const message = fromStreamFields({ [pairs[0]]: pairs[1] }).payload;
      w.redis.set(idemKey, messageId);
      w.sent.push({ id: message.taskId, prompt: message.parts[0].text });
      if (!w.archiveLags) {
        (w.archive[message.taskId] = w.archive[message.taskId] || [])
          .push({ messageId: message.messageId, direction: 'dispatch', timestamp: now(), metadata: message.metadata });
      }
      // Nothing that a stopped process would have written reaches Redis.
      if (w.stopAfterSend) w.stopped = true;
      if (w.loseAddReply) throw new Error('Redis went away');
      return '1-0';
    },
  }));
  t.mock.method(redis, 'releaseOnce', async key => { w.redis.delete(key); });

  t.mock.method(handlers, 'findBlockedMarker', async () => null);
  t.mock.method(console, 'log', () => {});
  w.errors = [];
  t.mock.method(console, 'error', (...args) => { w.errors.push(args.join(' ')); });

  w.sentTo = id => w.sent.filter(message => message.id === id).length;
  w.records = kind => JSON.parse(w.redis.get(admission.recordsKey(kind, PROJECT)) || '{}');
  w.hold = id => w.records('holds')[id];
  w.comments = id => w.items[id].comments.map(comment => comment.body);
  w.moves = id => w.commands.filter(c => c.command === 'transitionStatus' && c.workItemId === id).map(c => c.status);
  // A new process: what it held in memory is gone, and Redis is not.
  w.restart = () => {
    admission._reset();
    taskStore._reset();
    _resetOffers();
    admission.requireRebuild(PROJECT);
  };
  admission._reset();
  taskStore._reset();
  _resetOffers();
  return w;
}

function raise(message) { throw new Error(message); }

let messages = 0;
const nextId = () => { messages += 1; return `msg-${messages}`; };

function envelope(eventType, id, { messageId = nextId(), data = { id } } = {}) {
  return { messageId, payload: { eventType, workItemId: id, data } };
}
// Each path of the gate, as the event that starts it.
const arrive = (id, messageId) => handleWorkItemEventEnvelope(envelope('work_item.created', id, { messageId }), PROJECT);
const statusChanged = (id, messageId) => handleWorkItemEventEnvelope(envelope('work_item.status_changed', id, { messageId }), PROJECT);
const clearBlock = (id, messageId) =>
  handleWorkItemEventEnvelope(envelope('work_item.jira_side_effect', id, { messageId, data: { kind: 'blocked_cleared' } }), PROJECT);
const retry = (id, messageId = nextId(), build = 7) =>
  handlePipelineRetry({ type: 'pipeline_retry', workItemId: id, build_url: `http://j/${build}`, build_number: build }, { messageId, project: PROJECT }, PROJECT);
const conflict = (id, messageId = nextId()) =>
  redispatchImplementationOwner(id, { kind: 'merge_conflict', build_number: null }, { dispatchId: messageId, path: 'conflict' });

// Every path that dispatches: the status its item has, and the event.
const PATHS = {
  arrival: { status: 'ready', run: arrive },
  rework: {
    status: 'in-progress',
    prepare: (w, id) => { w.move(id, 'in-review'); w.move(id, 'in-progress'); },
    run: statusChanged,
  },
  'cleared-block': { status: 'in-progress', run: clearBlock },
  'pipeline-retry': { status: 'done', run: retry },
  conflict: { status: 'in-review', run: conflict },
};
function addOn(w, name, id, fields) {
  const { status, prepare } = PATHS[name];
  w.add(id, { ...fields, status: prepare ? 'proposed' : status });
  if (prepare) prepare(w, id);
}

// Whether an item is in flight, as the gate shows it: a writer that declares
// the same directory is held behind it.
async function inFlight(w, id) {
  const probe = `probe-${nextId()}`;
  w.add(probe, { files: w.items[id].writes_files });
  await arrive(probe);
  const held = Boolean(w.hold(probe));
  assert.equal(w.sentTo(probe), held ? 0 : 1);
  if (held) assert.deepEqual(w.hold(probe).reasons.map(reason => reason.workItemId), [id]);
  w.move(probe, 'cancelled');
  return held;
}

// ---------------------------------------------------------------------------
// REQ-01 — flight
// ---------------------------------------------------------------------------

const OPEN = ['proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress', 'in-review', 'needs-clarification', 'failed'];
const FINAL = ['done', 'cancelled'];

for (const [how, restart] of [['the running process', false], ['a restart with every record deleted', true]]) {
  test(`REQ-01: each cell of the flight table holds in ${how}`, async t => {
    for (const status of [...OPEN, ...FINAL]) {
      for (const past of ['never dispatched', 'finished since', 'dispatched and not finished since']) {
        const w = world(t);
        w.add('A', { files: ['src/a/'], status: 'ready' });
        if (past !== 'never dispatched') await arrive('A');
        if (past === 'finished since') w.move('A', 'done');
        if (past === 'finished since' && status === 'done') w.move('A', 'in-progress');
        w.move('A', status);
        if (restart) { w.redis.clear(); w.restart(); }
        const expected = past === 'dispatched and not finished since' && OPEN.includes(status);
        assert.equal(await inFlight(w, 'A'), expected, `${status}, ${past}`);
      }
    }
  });
}

test('REQ-01: an item that failed before any step was recorded still holds an overlapping item', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  w.move('A', 'failed');
  assert.equal(await inFlight(w, 'A'), true);
});

test('REQ-01: an item cancelled with an unended step holds nothing', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'], steps: [{ started_at: '2026-12-24T00:00:00Z', ended_at: null }] });
  await arrive('A');
  w.move('A', 'cancelled');
  assert.equal(await inFlight(w, 'A'), false);
});

test('REQ-01: a custom status counts as its baseline', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  w.move('A', 'in-qa', { baseline: 'in-review' });
  assert.equal(await inFlight(w, 'A'), true);
  w.move('A', 'shipped', { baseline: 'done' });
  assert.equal(await inFlight(w, 'A'), false);
});

test('REQ-01: a flight record holds the item, the dispatch, the time, the writer flag and the newest status row', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  const row = w.items.A.history.at(-1).id;
  await arrive('A');
  const { admittedAt, publishedAt, latestDispatch: { at, ...latest }, ...rest } = w.records('flights').A;
  assert.deepEqual(rest, { workItemId: 'A', dispatchId: `ready:A:${row}`, writer: true, fromReview: false, statusRowId: row });
  assert.deepEqual(latest, { dispatchId: `ready:A:${row}`, path: 'arrival', evidence: null });
  assert.equal(at, admittedAt);
  assert.ok(Date.parse(admittedAt) <= Date.parse(publishedAt));
});

for (const mode of [LOCAL, EXTERNAL]) {
  for (const records of ['deleted', 'stale']) {
    test(`REQ-01: a restart with ${records} records restores the flights from Core, in ${mode} mode`, async t => {
      const w = world(t, { mode });
      for (const id of ['working', 'failed', 'done', 'cancelled', 'by-hand', 'retried', 'uninstalled', 'archived-late']) {
        w.add(id, { files: [`src/${id}/`] });
        await arrive(id);
      }
      w.add('person', { agent: null, assignee_user: 'pat', status: 'in-progress', files: ['src/person/'] });
      const stale = w.redis.get(admission.recordsKey('flights', PROJECT));
      w.move('failed', 'failed');
      w.move('done', 'done');
      w.move('cancelled', 'cancelled');
      w.move('by-hand', 'done');
      w.move('by-hand', 'in-progress');
      w.move('retried', 'done');
      await retry('retried');
      w.items.uninstalled.assignee_agent_id = 'gone-agent';
      w.archive.uninstalled.at(-1).metadata.effectiveConfiguration.agentId = 'gone-agent';
      const expected = Object.keys(w.records('flights')).filter(id => !['done', 'cancelled', 'by-hand'].includes(id)).sort();
      assert.deepEqual(expected, ['archived-late', 'failed', 'retried', 'uninstalled', 'working']);

      if (records === 'deleted') w.redis.delete(admission.recordsKey('flights', PROJECT));
      else {
        w.redis.set(admission.recordsKey('flights', PROJECT), stale);
        // Core archives a message some time after it is sent: a record that
        // only lacks its archived dispatch is kept.
        delete w.archive['archived-late'];
      }
      w.restart();
      await admission.rebuildNow(PROJECT);
      const flights = w.records('flights');
      assert.deepEqual(Object.keys(flights).sort(), expected);
      assert.ok(Object.values(flights).every(flight => flight.writer));
      for (const id of ['by-hand', 'person']) assert.equal(await inFlight(w, id), false, id);
      for (const id of ['failed', 'retried', 'uninstalled']) assert.equal(await inFlight(w, id), true, id);
    });
  }
}

test('REQ-01: with Core unreachable at start-up nothing is admitted until the rebuild succeeds', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  w.add('B', { files: ['src/b/'] });
  await arrive('A');
  w.redis.delete(admission.recordsKey('flights', PROJECT));
  w.restart();
  admission.listProjectWorkItems.mock.mockImplementation(async () => { throw new Error('connect ECONNREFUSED'); });
  assert.equal(await admission.rebuildNow(PROJECT), false);
  assert.match(w.errors.join('\n'), /could not be rebuilt/);
  await assert.rejects(arrive('B', 'ev-b'), /ECONNREFUSED/);
  assert.equal(w.sentTo('B'), 0);
  admission.listProjectWorkItems.mock.mockImplementation(async () => Object.values(w.items));
  assert.equal(await admission.rebuildNow(PROJECT), true);
  await arrive('B', 'ev-b');
  assert.equal(w.sentTo('B'), 1);
  assert.deepEqual(Object.keys(w.records('flights')).sort(), ['A', 'B']);
});

test('REQ-01: the project list is read from Core by project, and an answer that is no list raises', async t => {
  const calls = [];
  let data = [{ id: 'A' }];
  t.mock.method(axios, 'get', async (url, options) => { calls.push([url, options]); return { data }; });
  assert.deepEqual(await admission.listProjectWorkItems(PROJECT), [{ id: 'A' }]);
  assert.match(calls[0][0], /\/work-items$/);
  assert.deepEqual(calls[0][1], { params: { project: PROJECT }, timeout: 30000 });
  data = { error: 'no' };
  await assert.rejects(admission.listProjectWorkItems(PROJECT), /did not return an array/);
});

test('REQ-08: every read of Core has a time limit, so one that is never answered cannot strand held work', async () => {
  const limits = [];
  const client = { get: async (url, options) => { limits.push(options && options.timeout); return { data: [] }; } };
  await canonicalWorkItems.getMode(PROJECT, { client });
  await canonicalWorkItems.getWorkItem('A', { client });
  await canonicalWorkItems.getWorkItem('A', { client, full: true });
  await canonicalWorkItems.listChildren('A', { client });
  await canonicalWorkItems.getA2ATask('A', { client });
  assert.deepEqual(limits, Array(5).fill(30000));
});

test("REQ-01: a person's task at in-progress holds nothing, and an item reassigned to a person stays in flight", async t => {
  const w = world(t);
  w.add('P', { agent: null, assignee_user: 'pat', status: 'in-progress', files: ['src/p/'] });
  assert.equal(await inFlight(w, 'P'), false);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  Object.assign(w.items.A, { assignee_agent_id: null, assignee_user: 'pat' });
  assert.equal(await inFlight(w, 'A'), true);
});

test('REQ-01: an item moved to done and back to in-progress by a person is not in flight until it is dispatched', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  w.move('A', 'done');
  w.move('A', 'in-progress');
  assert.equal(await inFlight(w, 'A'), false);
  await clearBlock('A');
  assert.equal(w.sentTo('A'), 2);
  assert.equal(await inFlight(w, 'A'), true);
});

for (const [name, run] of [['a pipeline retry', retry], ['a cleared block', clearBlock]]) {
  test(`REQ-01: ${name} of a failed item moves it to in-progress once, and it stays in flight throughout`, async t => {
    const w = world(t);
    w.add('A', { files: ['src/a/'] });
    await arrive('A');
    w.move('A', 'failed');
    assert.equal(await inFlight(w, 'A'), true);
    w.commands.length = 0;
    await run('A', 'ev-again');
    await run('A', 'ev-again');
    assert.equal(w.sentTo('A'), 2);
    assert.deepEqual(w.moves('A'), ['in-progress']);
    assert.equal(w.items.A.status, 'in-progress');
    assert.equal(await inFlight(w, 'A'), true);
  });
}

test('REQ-01: an arrival at ready of an item already in flight is dispatched and moves it to in-progress', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  w.move('A', 'ready');
  w.commands.length = 0;
  await arrive('A');
  assert.equal(w.sentTo('A'), 2);
  assert.deepEqual(w.moves('A'), ['in-progress']);
  assert.equal(await inFlight(w, 'A'), true);
});

for (const name of Object.keys(PATHS)) {
  test(`Delivery Monitoring REQ-04: the ${name} path writes the latest dispatch, on a new flight and on one that is held already`, async t => {
    for (const inFlightFirst of [false, true]) {
      const w = world(t);
      addOn(w, name, 'A', { files: ['src/a/'] });
      if (inFlightFirst) {
        await clearBlock('A', 'first');
        assert.equal(w.records('flights').A.latestDispatch.dispatchId, 'first');
        if (name === 'arrival') { w.move('A', 'waiting-on-dependency'); w.move('A', 'ready'); }
        if (name === 'rework') { w.move('A', 'in-review'); w.move('A', 'in-progress'); }
      }
      const before = new Date().toISOString();
      await PATHS[name].run('A');
      const { latestDispatch } = w.records('flights').A;
      assert.equal(w.sentTo('A'), inFlightFirst ? 2 : 1);
      assert.equal(latestDispatch.path, name);
      assert.notEqual(latestDispatch.dispatchId, 'first');
      assert.ok(latestDispatch.at >= before);
    }
  });
}

test('Delivery Monitoring REQ-04: a redelivered dispatch leaves the latest dispatch and its time as they are', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'], status: 'in-progress' });
  await clearBlock('A', 'one');
  const first = w.records('flights').A.latestDispatch;
  await clearBlock('A', 'one');
  assert.deepEqual(w.records('flights').A.latestDispatch, first);
  await retry('A', 7, 'two');
  const second = w.records('flights').A.latestDispatch;
  await clearBlock('A', 'one');
  assert.deepEqual(w.records('flights').A.latestDispatch, second, 'an older one that was sent does not displace it');
  assert.equal(w.sentTo('A'), 2);
});

test('REQ-01: a pipeline retry of an in-flight item at in-review changes no status', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  w.move('A', 'in-review');
  w.commands.length = 0;
  await retry('A');
  assert.equal(w.sentTo('A'), 2);
  assert.deepEqual(w.moves('A'), []);
  assert.equal(w.items.A.status, 'in-review');
});

test("REQ-01: the gate's own move from in-review to in-progress is not taken for a person's rework, and a later rework is", async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'], status: 'in-review' });
  await retry('A');
  assert.deepEqual(w.moves('A'), ['in-progress']);
  await statusChanged('A');
  assert.equal(w.sentTo('A'), 1, 'the echo of the move dispatches nothing');
  w.move('A', 'in-review');
  w.move('A', 'in-progress');
  await statusChanged('A');
  assert.equal(w.sentTo('A'), 2);
});

test("REQ-01: a person's rework of an item whose record was rebuilt at in-review is dispatched", async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  w.move('A', 'in-review');
  w.redis.clear();
  w.restart();
  await admission.rebuildNow(PROJECT);
  w.move('A', 'in-progress');
  await statusChanged('A');
  assert.equal(w.sentTo('A'), 2);
});

// ---------------------------------------------------------------------------
// REQ-02 — writers only
// ---------------------------------------------------------------------------

const NON_WRITERS = {
  'a Quality Engineer item': { agent: 'quality-engineer-agent', type: 'story', display_name: 'Verify story: target' },
  'a refinement story': { agent: 'refinement-agent', type: 'story' },
  'a PM Agent task': { agent: 'pm-drafting-agent' },
};

for (const [name, fields] of Object.entries(NON_WRITERS)) {
  test(`REQ-02: ${name} is dispatched while an undeclared writer is in flight, and holds no writer`, async t => {
    const w = world(t);
    w.add('target', { status: 'in-review' });
    w.add('W', { files: null });
    await arrive('W');
    w.add('N', fields);
    await arrive('N');
    assert.equal(w.sentTo('N'), 1, JSON.stringify(w.comments('N')));
    assert.equal(w.records('flights').N.writer, false);

    w.move('W', 'done');
    w.add('W2', { files: null });
    await arrive('W2');
    assert.equal(w.sentTo('W2'), 1);
  });

  test(`REQ-02: ${name} is still no writer after a restart with every record deleted`, async t => {
    const w = world(t);
    w.add('target', { status: 'in-review' });
    w.add('N', fields);
    await arrive('N');
    w.redis.clear();
    w.restart();
    await admission.rebuildNow(PROJECT);
    assert.equal(w.records('flights').N.writer, false);
  });
}

for (const agent of ['refinement-agent', 'backend-agent']) {
  test(`REQ-02: a subtask is dispatched while its parent, of the ${agent}, is in flight`, async t => {
    const w = world(t);
    w.add('parent', { agent, type: 'story' });
    await arrive('parent');
    w.add('middle', { parent_id: 'parent', status: 'proposed' });
    w.add('subtask', { parent_id: 'middle', files: ['src/a/'] });
    await arrive('subtask');
    assert.equal(w.sentTo('subtask'), 1);
  });
}

test('REQ-02: a rebuilt flight whose agent no longer resolves counts as a writer, whatever its dispatch was granted', async t => {
  const w = world(t);
  w.add('A', { agent: 'gone-agent', status: 'in-progress', files: ['src/a/'] });
  w.archived('A', { effectiveConfiguration: { agentId: 'gone-agent', tools: { granted: ['read-file'] } } });
  w.restart();
  assert.equal(await inFlight(w, 'A'), true);
});

// ---------------------------------------------------------------------------
// REQ-05 — one gate on every path
// ---------------------------------------------------------------------------

for (const name of Object.keys(PATHS)) {
  test(`REQ-05: ${name}: a blocker that is not done holds the item, and a done one does not`, async t => {
    const w = world(t);
    w.add('blocker', { status: 'in-review' });
    addOn(w, name, 'A', { files: ['src/a/'] });
    w.block('A', 'blocker');
    await PATHS[name].run('A');
    assert.equal(w.sentTo('A'), 0);
    assert.deepEqual(Object.keys(w.records('holds')), ['A']);
    const [reason] = w.hold('A').reasons;
    assert.deepEqual([reason.kind, reason.workItemId, reason.status], ['blocker', 'blocker', 'in-review']);
    assert.match(w.comments('A')[0], /blocked by blocker .*`in-review`/);
    assert.deepEqual(w.records('flights'), {});

    w.move('blocker', 'done');
    addOn(w, name, 'B', { files: ['src/b/'] });
    w.block('B', 'blocker');
    await PATHS[name].run('B');
    assert.equal(w.sentTo('B'), 1);
    assert.equal(w.hold('B'), undefined);
  });

  test(`REQ-05: ${name}: an item that is not in flight and overlaps work in flight is held`, async t => {
    const w = world(t);
    w.add('A', { files: ['src/a/'] });
    await arrive('A');
    addOn(w, name, 'B', { files: ['src/a/b.ts'] });
    const status = w.items.B.status;
    await PATHS[name].run('B', 'ev-b');
    assert.equal(w.sentTo('B'), 0);
    const held = w.hold('B');
    assert.equal(held.path, name);
    assert.equal(held.status, status);
    assert.deepEqual(held.reasons.map(reason => reason.workItemId), ['A']);
    assert.equal(w.items.B.status, status, 'a hold changes no status');
    if (name !== 'arrival') assert.equal(held.dispatchId, 'ev-b');
  });

  test(`REQ-05: ${name}: a cancelled item is not dispatched and not held`, async t => {
    const w = world(t);
    w.add('blocker');
    addOn(w, name, 'A', { files: ['src/a/'] });
    w.block('A', 'blocker');
    // The event's read shows the item cancelled in its baseline alone, so the
    // paths that look at the status themselves still reach the gate.
    w.items.A.baseline = 'cancelled';
    await PATHS[name].run('A');
    assert.equal(w.sentTo('A'), 0);
    assert.deepEqual(w.records('holds'), {});
    assert.deepEqual(w.comments('A'), []);
    assert.ok(console.log.mock.calls.some(call => /A is cancelled/.test(call.arguments[0])));
  });
}

test("REQ-05: a custom status of a blocker is read literally, as Core's ready gate reads it", async t => {
  const w = world(t);
  w.add('blocker');
  w.move('blocker', 'shipped', { baseline: 'done' });
  w.add('A');
  w.block('A', 'blocker');
  await arrive('A');
  assert.equal(w.hold('A').reasons[0].status, 'shipped');
});

test('REQ-05: a blocked item that its preparation would refuse is held, not refused', async t => {
  const w = world(t);
  w.add('blocker');
  w.add('Q', { agent: 'quality-engineer-agent', type: 'task' });
  w.block('Q', 'blocker');
  await arrive('Q');
  assert.ok(w.hold('Q'));
  assert.equal(w.comments('Q').length, 1);
  assert.doesNotMatch(w.comments('Q')[0], /Not dispatched to/);
});

test('REQ-05: an in-flight item is sent back for rework, and retried, while another in-flight item overlaps it', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  w.add('B', { files: ['src/b/'] });
  await arrive('A');
  await arrive('B');
  w.items.B.writes_files = ['src/a/'];
  w.move('A', 'in-review');
  w.move('A', 'in-progress');
  await statusChanged('A');
  assert.equal(w.sentTo('A'), 2, 'rework');
  await retry('A');
  assert.equal(w.sentTo('A'), 3, 'retry');
  assert.deepEqual(w.records('holds'), {});
});

test('REQ-05: the blocker rule still applies to an item in flight', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  w.add('blocker');
  w.block('A', 'blocker');
  await retry('A');
  assert.equal(w.sentTo('A'), 1);
  assert.ok(w.hold('A'));
  assert.ok(w.records('flights').A, 'the hold leaves the flight of the earlier dispatch');
});

test('REQ-05: every path passes its dispatch id to the agent stream', async t => {
  for (const name of Object.keys(PATHS)) {
    const w = world(t);
    addOn(w, name, 'A', { files: ['src/a/'] });
    await PATHS[name].run('A', 'ev-1');
    const expected = name === 'arrival' ? `ready:A:${w.items.A.history[0].id}` : 'ev-1';
    assert.equal(w.sentTo('A'), 1, name);
    assert.ok(w.redis.has(`vertair:idem:publish:dispatch:${expected}`), name);
  }
});

test('REQ-05: a throw after the flight record and before the publish frees the item, on every path', async t => {
  for (const name of Object.keys(PATHS)) {
    const w = world(t);
    addOn(w, name, 'A', { files: ['src/a/'] });
    w.failSend = true;
    await assert.rejects(PATHS[name].run('A', 'ev-1'), /Redis went away/, name);
    assert.deepEqual(w.records('flights'), {}, name);
    w.failSend = false;
    await PATHS[name].run('A', 'ev-1');
    assert.equal(w.sentTo('A'), 1, `${name}: the redelivery dispatches`);
  }
});

test('REQ-05: a throw in the version report, inside the gate, frees the item', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'], status: 'done' });
  w.archived('A', { effectiveConfiguration: { agentId: 'backend-agent', versions: { gone: '1' } } });
  w.failCommand = payload => /changed versions/.test(payload.body || '');
  await assert.rejects(retry('A'), /Redis went away/);
  assert.deepEqual(w.records('flights'), {});
});

test('REQ-05: a throw after the publish keeps the flight, because the work went out', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  w.failCommand = payload => payload.command === 'transitionStatus';
  await assert.rejects(arrive('A', 'ev-1'), /Redis went away/);
  assert.ok(w.records('flights').A.publishedAt);
  // The redelivery is held, and that must not free the work already sent.
  w.failCommand = null;
  w.add('blocker');
  w.block('A', 'blocker');
  await arrive('A', 'ev-1');
  assert.ok(w.hold('A'));
  assert.equal(await inFlight(w, 'A'), true);
});

test('REQ-05: ScrumMaster stopped between a retry\'s flight record and its publish sends one dispatch on redelivery', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'], status: 'done' });
  // The stop: the first delivery reaches the send and never returns.
  let reached;
  const stopped = new Promise(resolve => { reached = resolve; });
  t.mock.method(handlers, 'dispatchTask', () => { reached(); return new Promise(() => {}); }, { times: 1 });
  retry('A', 'ev-retry');
  await stopped;
  assert.equal(w.records('flights').A.publishedAt, null);
  assert.equal(w.sentTo('A'), 0);

  w.restart();
  await retry('A', 'ev-retry');
  assert.equal(w.sentTo('A'), 1);
  assert.deepEqual(w.moves('A'), ['in-progress']);
  await retry('A', 'ev-retry');
  assert.equal(w.sentTo('A'), 1, 'one dispatch, however often it is delivered');
});

// ScrumMaster stops during `run`: before the agent's message is sent, or after
// it is sent and before anything records that. Then a new process starts.
async function stopAt(t, w, when, run) {
  const send = handlers.dispatchTask;
  let reached;
  const stopped = new Promise(resolve => { reached = resolve; });
  const stop = t.mock.method(handlers, 'dispatchTask', async (...args) => {
    if (when === 'after the publish') await send(...args);
    reached();
    return new Promise(() => {});
  });
  run();
  await stopped;
  stop.mock.restore();
  assert.equal(w.records('flights').A.publishedAt, null);
  w.restart();
}

// The ways a redelivery ends without a dispatch of its own.
const REDELIVERIES = {
  refused: w => { w.items.A.assignee_agent_id = 'gone-agent'; },
  held: w => { w.add('blocker'); w.block('A', 'blocker'); },
  'stopped by a throw in the send': w => { w.failSend = true; },
  'stopped by a throw in the gate': w => {
    w.add('blocker');
    w.block('A', 'blocker');
    const answer = canonicalWorkItems.getWorkItem.mock;
    answer.mockImplementation(async id => (id === 'blocker' ? raise('connect ECONNREFUSED') : structuredClone(w.items[id] || null)));
  },
};
const recover = w => { w.failSend = false; canonicalWorkItems.getWorkItem.mock.mockImplementation(async id => structuredClone(w.items[id] || null)); };
const ARCHIVES = {
  'the archive holding it': () => {},
  'the archive lagging behind it': w => { w.archiveLags = true; },
  'the archive unreadable': w => { w.archiveDown = true; },
};

for (const [ending, prepare] of Object.entries(REDELIVERIES)) {
  for (const [state, setArchive] of Object.entries(ARCHIVES)) {
    test(`REQ-01: a stop after the publish, then a redelivery that is ${ending}, with ${state}: the flight stays`, async t => {
      const w = world(t);
      w.add('A', { files: ['src/a/'] });
      if (state !== 'the archive unreadable') setArchive(w);
      await stopAt(t, w, 'after the publish', () => arrive('A', 'ev-1'));
      // The rebuild has read Core before the archive goes away.
      await admission.rebuildNow(PROJECT);
      setArchive(w);
      prepare(w);
      const redelivery = arrive('A', 'ev-1');
      if (/throw/.test(ending)) await assert.rejects(redelivery);
      else await redelivery;
      recover(w);
      assert.equal(w.sentTo('A'), 1);
      assert.ok(w.records('flights').A.publishedAt, 'the record now says the message went out');
      assert.equal(await inFlight(w, 'A'), true, 'an overlapping writer is held');
    });
  }

  test(`REQ-05: a stop before the publish, then a redelivery that is ${ending}: the record goes away`, async t => {
    const w = world(t);
    w.add('A', { files: ['src/a/'] });
    await stopAt(t, w, 'before the publish', () => arrive('A', 'ev-1'));
    await admission.rebuildNow(PROJECT);
    assert.ok(w.records('flights').A, 'the rebuild keeps what it cannot judge');
    prepare(w);
    const redelivery = arrive('A', 'ev-1');
    if (/throw/.test(ending)) await assert.rejects(redelivery);
    else await redelivery;
    recover(w);
    assert.equal(w.sentTo('A'), 0);
    assert.deepEqual(w.records('flights'), {});
  });
}

test('REQ-01: a send that throws after its message was published keeps the flight, on every path', async t => {
  for (const name of Object.keys(PATHS)) {
    const w = world(t);
    addOn(w, name, 'A', { files: ['src/a/'] });
    w.loseAddReply = true;
    await assert.rejects(PATHS[name].run('A', 'ev-1'), /Redis went away/, name);
    w.loseAddReply = false;
    assert.equal(w.sentTo('A'), 1, name);
    assert.ok(w.records('flights').A.publishedAt, name);
    assert.equal(await inFlight(w, 'A'), true, name);
  }
});

test('REQ-01: a claim that has expired proves nothing, so an old record stays', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await stopAt(t, w, 'after the publish', () => arrive('A', 'ev-1'));
  for (const key of w.redis.keys()) if (key.startsWith('vertair:idem:publish:')) w.redis.delete(key);
  const flights = w.records('flights');
  flights.A.admittedAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
  w.redis.set(admission.recordsKey('flights', PROJECT), JSON.stringify(flights));
  REDELIVERIES.refused(w);
  await arrive('A', 'ev-1');
  assert.ok(w.records('flights').A);
});

test('REQ-01: another dispatch that goes out on an unpublished flight keeps it when the first is refused', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await stopAt(t, w, 'before the publish', () => arrive('A', 'ev-1'));
  await clearBlock('A', 'ev-2');
  assert.equal(w.sentTo('A'), 1);
  w.items.A.status = 'ready';
  REDELIVERIES.refused(w);
  await arrive('A', 'ev-1');
  assert.equal(await inFlight(w, 'A'), true);
});

test('REQ-05: a second retry message for the same item and build sends none, and another build dispatches', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'], status: 'done' });
  await retry('A', 'ev-1');
  assert.deepEqual(await retry('A', 'ev-2'), { workItemId: 'A', skipped: true });
  assert.equal(w.sentTo('A'), 1);
  await retry('A', 'ev-3', 8);
  assert.equal(w.sentTo('A'), 2);
});

test('REQ-05: dispatchTask is called in dispatchConsumer.js four times and in gateway.js once, and nowhere else', () => {
  const found = {};
  for (const dir of ['src', 'scripts']) {
    const root = path.join(__dirname, '..', dir);
    for (const file of fs.readdirSync(root, { recursive: true })) {
      if (!/\.js$/.test(file) || /\.test\.js$/.test(file)) continue;
      const count = (fs.readFileSync(path.join(root, file), 'utf8').match(/dispatchTask\(/g) || []).length;
      if (count) found[`${dir}/${file}`] = count;
    }
  }
  assert.deepEqual(found, { 'src/dispatchConsumer.js': 4, 'src/gateway.js': 1, 'src/handlers.js': 1 });
});

// ---------------------------------------------------------------------------
// REQ-06 — two admissions never pass each other
// ---------------------------------------------------------------------------

// Slow answers from Core, and an unrelated writer in flight: each admission
// then waits for Core between reading the flights and writing its own, which is
// where an admission outside the queue would pass the other.
async function addSlowReads(w) {
  w.add('F', { files: ['src/f/'] });
  await arrive('F');
  w.sent.length = 0;
  w.delay = 20;
}

test('REQ-06: two overlapping items that arrive together, one on each consumer, give one dispatch and one hold', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  w.add('B', { files: ['src/a/b.ts'], status: 'done' });
  await addSlowReads(w);
  await Promise.all([arrive('A'), retry('B')]);
  assert.equal(w.sent.length, 1);
  const [other] = ['A', 'B'].filter(id => id !== w.sent[0].id);
  assert.deepEqual(Object.keys(w.records('holds')), [other]);
  assert.deepEqual(w.hold(other).reasons.map(reason => reason.workItemId), [w.sent[0].id]);
});

test('REQ-06: two items that do not overlap and arrive together give two dispatches', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  w.add('B', { files: ['src/b/'], status: 'done' });
  await addSlowReads(w);
  await Promise.all([arrive('A'), retry('B')]);
  assert.deepEqual(w.sent.map(message => message.id).sort(), ['A', 'B']);
  assert.deepEqual(Object.keys(w.records('flights')).sort(), ['A', 'B', 'F'], 'neither write lost the other');
});

test('REQ-06: when Core cannot be read inside the section nothing is dispatched, and the event is retried', async t => {
  const w = world(t);
  w.add('F', { files: ['src/f/'] });
  await arrive('F');
  w.add('A', { files: ['src/a/'] });
  w.add('B', { files: ['src/b/'], status: 'done' });
  // The items' own reads succeed; the read of the item in flight does not.
  let down = true;
  canonicalWorkItems.getWorkItem.mock.mockImplementation(async id => {
    if (down && id === 'F') throw new Error('connect ECONNREFUSED');
    return structuredClone(w.items[id] || null);
  });
  const results = await Promise.allSettled([arrive('A', 'ev-a'), retry('B', 'ev-b')]);
  assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected']);
  assert.deepEqual([w.sentTo('A'), w.sentTo('B')], [0, 0]);
  assert.deepEqual(Object.keys(w.records('flights')), ['F']);
  down = false;
  await Promise.all([arrive('A', 'ev-a'), retry('B', 'ev-b')]);
  assert.deepEqual([w.sentTo('A'), w.sentTo('B')], [1, 1]);
});

test('REQ-06: a failed section does not stop the next one, and one project does not wait for another', async () => {
  admission._reset();
  await assert.rejects(admission.inProjectQueue('acme', async () => { throw new Error('one'); }), /one/);
  assert.equal(await admission.inProjectQueue(' ACME ', async () => 'next'), 'next');
  let finish;
  const slow = admission.inProjectQueue('acme', () => new Promise(resolve => { finish = resolve; }));
  assert.equal(await admission.inProjectQueue('other', async () => 'free'), 'free');
  finish();
  await slow;
});

// ---------------------------------------------------------------------------
// REQ-07 — the hold
// ---------------------------------------------------------------------------

test('REQ-07: PRD 7.3: B and D are held behind A with their entries, C and the Quality Engineer are dispatched', async t => {
  const w = world(t);
  w.add('A', { files: ['src/api/'], services: ['core'] });
  await arrive('A');
  w.add('B', { files: ['src/api/users.ts'] });
  w.add('C', { files: ['src/web/'] });
  w.add('D', { files: ['db/schema.sql'], services: ['core'] });
  w.add('Q', { ...NON_WRITERS['a Quality Engineer item'], display_name: 'Verify story: A' });
  for (const id of ['B', 'C', 'D', 'Q']) await arrive(id);
  assert.deepEqual(w.sent.map(message => message.id), ['A', 'C', 'Q']);
  assert.deepEqual(Object.keys(w.records('holds')).sort(), ['B', 'D']);

  const [b] = w.hold('B').reasons;
  assert.deepEqual([b.kind, b.workItemId, b.files, b.services, b.undeclared],
    ['overlap', 'A', [{ held: 'src/api/users.ts', inFlight: 'src/api/' }], [], []]);
  const [d] = w.hold('D').reasons;
  assert.deepEqual([d.workItemId, d.files, d.services], ['A', [], ['core']]);
  assert.equal(w.comments('B').length, 1);
  assert.match(w.comments('B')[0], /^\[system\] Held/);
  assert.match(w.comments('B')[0], /A \("Item A"\) is in flight.*`src\/api\/users\.ts`.*`src\/api\/`/);
  assert.match(w.comments('B')[0], /ScrumMaster will dispatch this item by itself/);
  assert.match(w.comments('D')[0], /the service `core`/);
});

test('REQ-07: the record holds the item, its status, the path, the dispatch id, the evidence and the first hold time', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  w.add('B', { files: ['src/a/'], status: 'done' });
  await retry('B', 'ev-b');
  const { firstHeldAt, reasons, ...rest } = w.hold('B');
  const row = w.items.B.history.at(-1).id;
  assert.deepEqual(rest, {
    workItemId: 'B', status: 'done', statusRowId: row, path: 'pipeline-retry', dispatchId: 'ev-b',
    evidence: { kind: 'pipeline_failure', build_url: 'http://j/7', build_number: 7, failed_stage: null, failure_log: null },
    commentedFor: ['A'], repairBuildUrl: null,
  });
  assert.equal(reasons.length, 1);
  assert.ok(Date.parse(firstHeldAt));
});

test('REQ-04, REQ-07: an undeclared write set is held in both directions, and the record and comment say "no declared files"', async t => {
  for (const [first, second, undeclared] of [[['src/a/'], null, 'B'], [null, ['src/b/'], 'A']]) {
    const w = world(t);
    w.add('A', { files: first });
    await arrive('A');
    w.add('B', { files: second, services: ['core'] });
    await arrive('B');
    const [reason] = w.hold('B').reasons;
    assert.deepEqual(reason.undeclared, [undeclared]);
    assert.match(reason.text, /no declared files/);
    assert.match(w.comments('B')[0], /no declared files/);
  }
});

test('REQ-07: every current reason is named: two blockers, or two items in flight', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  w.add('B', { files: ['src/b/'] });
  await arrive('A');
  await arrive('B');
  w.add('H', { files: ['src/'] });
  await arrive('H');
  assert.deepEqual(w.hold('H').reasons.map(reason => reason.workItemId).sort(), ['A', 'B']);
  w.add('H2');
  w.block('H2', 'A');
  w.block('H2', 'missing');
  await arrive('H2');
  assert.deepEqual(w.hold('H2').reasons.map(reason => [reason.workItemId, reason.status]), [['A', 'in-progress'], ['missing', null]]);
  assert.equal(w.comments('H2').length, 1);
  assert.match(w.comments('H2')[0], /blocked by A[^]*blocked by missing/);
});

test('REQ-07: a held repair carries its own mark\'s build URL', async t => {
  const w = world(t);
  w.redis.set(admission.recordsKey('repairs', PROJECT), JSON.stringify({ R: { workItemId: 'R', buildUrl: 'http://j/9', markedAt: 'x' } }));
  w.add('A');
  await arrive('A');
  w.add('R');
  await arrive('R');
  assert.equal(w.hold('R').repairBuildUrl, 'http://j/9');
});

// An offer of a held item, as the release will make it: the same attempt again.
const offer = (w, id) => {
  const { dispatchId, evidence } = w.hold(id);
  const path = w.hold(id).path;
  return require('./dispatchConsumer').prepareDispatch(structuredClone(w.items[id]), dispatchId, { path, dispatchId, evidence });
};

test('REQ-07: a redelivery and ten offers that change nothing, or find fewer reasons, add no comment', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  w.add('B', { files: ['src/b/'] });
  await arrive('A');
  await arrive('B');
  w.add('H', { files: ['src/'] });
  await arrive('H', 'ev-h');
  const first = w.hold('H');
  await arrive('H', 'ev-h');
  for (let i = 0; i < 10; i += 1) assert.ok((await offer(w, 'H')).held);
  assert.deepEqual(w.hold('H'), first);
  w.move('A', 'done');
  await offer(w, 'H');
  assert.deepEqual(w.hold('H').reasons.map(reason => reason.workItemId), ['B']);
  assert.equal(w.comments('H').length, 1);
  assert.equal(w.commands.filter(c => c.command === 'appendComment').length, 1);
});

test('REQ-07: an item held behind A and then behind B has two comments, one naming each', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  w.add('B', { files: ['src/b/'] });
  await arrive('A');
  w.add('H', { files: ['src/'] });
  await arrive('H');
  await arrive('B');
  w.move('A', 'done');
  await offer(w, 'H');
  const comments = w.comments('H');
  assert.equal(comments.length, 2);
  assert.match(comments[0], /Item A/);
  assert.doesNotMatch(comments[0], /Item B/);
  assert.match(comments[1], /Item B/);
  assert.doesNotMatch(comments[1], /Item A/);
});

test('REQ-07: a stop between the record and the comment posts the comment once after a restart', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  w.add('H', { files: ['src/a/'] });
  w.failCommand = payload => payload.command === 'appendComment';
  await assert.rejects(arrive('H', 'ev-h'), /Redis went away/);
  assert.ok(w.hold('H'), 'the record is written before the comment');
  assert.equal(w.comments('H').length, 0);
  w.failCommand = null;
  w.restart();
  await offer(w, 'H');
  await offer(w, 'H');
  assert.equal(w.comments('H').length, 1);
});

test('REQ-07: a stop between the comment and the note that it was posted adds no second comment', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  w.add('H', { files: ['src/a/'] });
  await arrive('H');
  const holds = w.records('holds');
  holds.H.commentedFor = [];
  w.redis.set(admission.recordsKey('holds', PROJECT), JSON.stringify(holds));
  await offer(w, 'H');
  assert.equal(w.comments('H').length, 1, 'the comment\'s key repeats');
});

test('REQ-07: a later attempt on another path replaces the path, the dispatch id and the evidence, and keeps the first hold time', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  w.add('H', { files: ['src/a/'], status: 'in-review' });
  await retry('H', 'ev-1');
  const first = w.hold('H');
  await new Promise(resolve => setTimeout(resolve, 5));
  await clearBlock('H', 'ev-2');
  const second = w.hold('H');
  assert.deepEqual([second.path, second.dispatchId, second.evidence], ['cleared-block', 'ev-2', null]);
  assert.equal(second.firstHeldAt, first.firstHeldAt);
  assert.equal(w.comments('H').length, 1);
});

test('REQ-07: the hold is deleted when the item is dispatched', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  w.add('H', { files: ['src/a/'], status: 'in-review' });
  await retry('H', 'ev-1');
  w.move('A', 'done');
  await clearBlock('H', 'ev-2');
  assert.equal(w.sentTo('H'), 1);
  assert.deepEqual(w.records('holds'), {});
});

// ---------------------------------------------------------------------------
// REQ-10 — changes outside the declaration
// ---------------------------------------------------------------------------

test('REQ-10: two items with separate declarations are both dispatched, whatever undeclared file their pull requests share', async t => {
  const w = world(t);
  const pull = number => ({ artifact_type: 'pull_request', reference: `https://github.com/acme/app/pull/${number}`, files: ['package.json'] });
  w.add('A', { files: ['src/a/'], artifacts: [pull(1)] });
  await arrive('A');
  w.add('B', { files: ['src/b/'], artifacts: [pull(2)] });
  await arrive('B');
  assert.deepEqual(w.sent.map(message => message.id), ['A', 'B']);
  assert.deepEqual(w.records('holds'), {});
  assert.deepEqual([w.items.A.writes_files, w.items.B.writes_files], [['src/a/'], ['src/b/']]);
  assert.ok(w.commands.every(command => ['transitionStatus', 'appendComment'].includes(command.command)), 'no command changes a write set');
});

// ---------------------------------------------------------------------------
// REQ-08 — offers
// ---------------------------------------------------------------------------

const FIVE_MINUTES = 5 * 60 * 1000;

// The next process's pass over the same records.
async function offerAgain(w) {
  w.restart();
  await offerHeldWork(PROJECT);
}
// A person moves an item, and ScrumMaster hears of it.
async function moved(w, id, status, messageId) {
  w.move(id, status);
  await statusChanged(id, messageId);
}
// B held on a path behind A, which is in flight.
async function heldBehindA(t, name = 'arrival', fields = {}) {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  await arrive('A');
  addOn(w, name, 'B', { files: ['src/a/b.js'], ...fields });
  await PATHS[name].run('B', 'ev-b');
  assert.ok(w.hold('B'), name);
  assert.equal(w.sentTo('B'), 0, name);
  return w;
}
// ScrumMaster's own start and stop, with the consumers' streams left out.
function startable(t, w) {
  t.mock.method(registry, 'getProjectNames', () => [PROJECT]);
  t.mock.method(streams, 'createConsumer', () => ({ start: async () => {}, stop: async () => {} }));
  return startDispatchConsumers;
}
const settled = () => new Promise(resolve => setImmediate(resolve));
async function offersSettled() {
  for (let i = 0; i < 50; i += 1) await settled();
}
async function until(condition) {
  for (let i = 0; i < 20000 && !condition(); i += 1) await settled();
  assert.ok(condition());
}

for (const name of Object.keys(PATHS)) {
  for (const end of FINAL) {
    test(`REQ-08: ${name}: work held behind A is dispatched once when A is ${end}, with no write to it`, async t => {
      const w = await heldBehindA(t, name);
      await moved(w, 'A', end, 'ev-a');
      assert.equal(w.sentTo('B'), 1);
      assert.equal(w.hold('B'), undefined);
      assert.ok(w.records('flights').B.publishedAt);
      if (name === 'pipeline-retry') assert.match(w.sent.find(m => m.id === 'B').prompt, /http:\/\/j\/7/);
      await statusChanged('A', 'ev-a');
      await offerHeldWork(PROJECT);
      assert.equal(w.sentTo('B'), 1);
    });
  }
}

test('REQ-08: held items go in Core\'s priority order, then the oldest hold, and one admitted early holds a later one', async t => {
  const w = world(t);
  w.add('A', { files: ['src/'] });
  await arrive('A');
  const held = [['none', 0], ['low', 4], ['late', 2], ['first', 1], ['later', 2]];
  for (const [id, priority] of held) {
    w.add(id, { priority, files: [`src/${id}/`] });
    await arrive(id);
  }
  w.add('E', { priority: 3, files: ['src/first/e.js'] });
  await arrive('E');
  const holds = w.records('holds');
  ['later', 'late', 'none', 'low', 'first', 'E'].forEach((id, i) => { holds[id].firstHeldAt = new Date(1e12 + i * 1000).toISOString(); });
  w.redis.set(admission.recordsKey('holds', PROJECT), JSON.stringify(holds));
  w.sent.length = 0;
  await moved(w, 'A', 'done');
  assert.deepEqual(w.sent.map(message => message.id), ['first', 'later', 'late', 'low', 'none']);
  assert.deepEqual(w.hold('E').reasons.map(reason => reason.workItemId), ['first']);
});

test('REQ-08: after a stop with B held and A finished, the start offers B once', async t => {
  const w = await heldBehindA(t);
  w.restart();
  w.move('A', 'done');
  const start = startable(t, w);
  try {
    await start();
    await until(() => w.sentTo('B') === 1 && !w.hold('B'));
  } finally { await stopDispatchConsumers(); }
});

test('REQ-08: with the event lost, the five-minute timer offers B', async t => {
  const w = await heldBehindA(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const start = startable(t, w);
  try {
    await start();
    await offersSettled();
    assert.equal(w.sentTo('B'), 0);
    w.move('A', 'done');
    t.mock.timers.tick(FIVE_MINUTES - 1);
    await offersSettled();
    assert.equal(w.sentTo('B'), 0);
    t.mock.timers.tick(1);
    await until(() => w.sentTo('B') === 1 && !w.hold('B'));
  } finally { await stopDispatchConsumers(); }
});

test('REQ-08: the timer does not keep the process alive, and a stop ends it', async t => {
  const w = await heldBehindA(t);
  const timers = [];
  const real = setInterval;
  t.mock.method(global, 'setInterval', (...args) => { const timer = real(...args); timers.push({ timer, every: args[1] }); return timer; });
  const cleared = t.mock.method(global, 'clearInterval');
  await startable(t, w)();
  await stopDispatchConsumers();
  assert.deepEqual(timers.map(({ every }) => every), [FIVE_MINUTES]);
  assert.equal(timers[0].timer.hasRef(), false);
  assert.ok(cleared.mock.calls.some(call => call.arguments[0] === timers[0].timer));
});

test('REQ-08: an item that leaves its held status loses its hold with no dispatch', async t => {
  for (const status of ['proposed', 'needs-clarification', 'in-progress', 'cancelled']) {
    const w = await heldBehindA(t);
    w.move('B', status);
    await moved(w, 'A', 'done');
    assert.equal(w.hold('B'), undefined, status);
    assert.equal(w.sentTo('B'), 0, status);
  }
});

test('REQ-08: an item that left `ready` and came back is dispatched once as its new arrival', async t => {
  for (const eventLost of [true, false]) {
    const w = await heldBehindA(t);
    w.move('B', 'proposed');
    w.move('B', 'ready');
    const arrival = `ready:B:${w.items.B.history.at(-1).id}`;
    await moved(w, 'A', 'done');
    assert.equal(w.records('flights').B.dispatchId, arrival);
    if (!eventLost) await statusChanged('B');
    assert.equal(w.sentTo('B'), 1);
    assert.equal(w.hold('B'), undefined);
  }
});

test('REQ-08: an event for a new status starts a new hold', async t => {
  const w = await heldBehindA(t);
  const old = w.hold('B');
  w.move('B', 'proposed');
  await new Promise(resolve => setTimeout(resolve, 2));
  await moved(w, 'B', 'ready');
  const fresh = w.hold('B');
  assert.notEqual(fresh.dispatchId, old.dispatchId);
  assert.ok(Date.parse(fresh.firstHeldAt) > Date.parse(old.firstHeldAt));
  assert.equal(w.comments('B').length, 2);
});

test('REQ-08: an item reassigned to a person or to nobody loses its hold with no dispatch', async t => {
  for (const assignee_user of ['pat', null]) {
    const w = await heldBehindA(t);
    Object.assign(w.items.B, { assignee_agent_id: null, assignee_user });
    await moved(w, 'A', 'done');
    assert.equal(w.hold('B'), undefined);
    assert.equal(w.sentTo('B'), 0);
  }
});

test('REQ-08: an item the gate refuses loses its hold, with the refusal\'s one comment', async t => {
  const w = await heldBehindA(t);
  w.items.B.assignee_agent_id = 'gone-agent';
  await moved(w, 'A', 'done');
  await offerHeldWork(PROJECT);
  assert.equal(w.hold('B'), undefined);
  assert.equal(w.sentTo('B'), 0);
  assert.equal(w.comments('B').filter(body => /no installed module offers agent `gone-agent`/.test(body)).length, 1);
});

test('REQ-08: an item Core no longer has loses its hold', async t => {
  const w = await heldBehindA(t);
  delete w.items.B;
  await offerHeldWork(PROJECT);
  assert.equal(w.hold('B'), undefined);
});

test('REQ-08: an edited write set, description or agent keeps the hold, and the next offer uses the new values', async t => {
  const w = await heldBehindA(t);
  const { firstHeldAt } = w.hold('B');
  Object.assign(w.items.B, { display_name: 'Item B, now with tests', description: 'New text.', assignee_agent_id: 'frontend-agent' });
  await offerHeldWork(PROJECT);
  assert.equal(w.hold('B').firstHeldAt, firstHeldAt);
  w.items.B.writes_files = ['src/elsewhere/'];
  await offerHeldWork(PROJECT);
  assert.equal(w.sentTo('B'), 1);
  assert.match(w.sent.at(-1).prompt, /Item B, now with tests/);
  assert.equal(w.commands.findLast(c => c.command === 'transitionStatus' && c.workItemId === 'B').actor, 'frontend-agent');
});

test('REQ-08: an item that loses its blocker link, or whose blocker is done, is dispatched by the next offer', async t => {
  for (const free of [w => { w.items.B.links = []; }, w => w.move('Y', 'done')]) {
    const w = world(t);
    w.add('Y', { status: 'in-progress' });
    w.add('B', { files: ['src/b/'] });
    w.block('B', 'Y');
    await arrive('B');
    await offerHeldWork(PROJECT);
    assert.equal(w.sentTo('B'), 0);
    free(w);
    await offerHeldWork(PROJECT);
    assert.equal(w.sentTo('B'), 1);
    assert.equal(w.hold('B'), undefined);
  }
});

for (const name of Object.keys(PATHS)) {
  test(`REQ-08: ${name}: a stop after the publish and before the hold's removal gives one message, and the next start finishes the rest`, async t => {
    const w = await heldBehindA(t, name);
    w.move('A', 'done');
    w.stopAfterSend = true;
    await offerHeldWork(PROJECT);
    assert.equal(w.stopped, true);
    assert.equal(w.sentTo('B'), 1);
    assert.ok(w.hold('B'));
    assert.equal(w.records('flights').B.publishedAt, null);
    w.stopAfterSend = w.stopped = false;
    w.restart();
    await offerHeldWork(PROJECT);
    assert.equal(w.sentTo('B'), 1);
    assert.equal(w.hold('B'), undefined);
    assert.ok(w.records('flights').B.publishedAt);
    assert.equal(w.items.B.status, 'in-progress');
  });
}

test('REQ-08: an offer whose move to `in-progress` fails keeps the hold, and the next one moves the item', async t => {
  const w = await heldBehindA(t);
  w.failCommand = payload => payload.command === 'transitionStatus' && payload.workItemId === 'B';
  await moved(w, 'A', 'done');
  assert.ok(w.hold('B'));
  assert.equal(w.items.B.status, 'ready');
  w.failCommand = null;
  await offerHeldWork(PROJECT);
  assert.equal(w.items.B.status, 'in-progress');
  assert.equal(w.hold('B'), undefined);
  assert.equal(w.sentTo('B'), 1);
});

test('REQ-08: an offer whose send fails keeps the hold and frees the item, and the next one sends it', async t => {
  const w = await heldBehindA(t);
  w.failSend = true;
  await moved(w, 'A', 'done');
  assert.ok(w.hold('B'));
  assert.equal(w.records('flights').B, undefined);
  w.failSend = false;
  await offerHeldWork(PROJECT);
  assert.equal(w.sentTo('B'), 1);
  assert.equal(w.hold('B'), undefined);
});

test('REQ-08: one item that fails does not end the pass for the others', async t => {
  const w = world(t);
  w.add('A', { files: ['src/'] });
  await arrive('A');
  for (const id of ['B', 'C', 'D']) { w.add(id, { files: [`src/${id}/`] }); await arrive(id); }
  w.add('W', { status: 'waiting-on-dependency' });
  const answer = canonicalWorkItems.getWorkItem.mock;
  answer.mockImplementation(async id => (['B', 'W'].includes(id) ? raise('connect ECONNREFUSED') : structuredClone(w.items[id] || null)));
  await moved(w, 'A', 'done');
  assert.deepEqual(['B', 'C', 'D'].map(w.sentTo), [0, 1, 1]);
  assert.equal(w.errors.filter(line => /Offer of (B|W) failed/.test(line)).length, 2);
  answer.mockImplementation(async id => structuredClone(w.items[id] || null));
  await offerHeldWork(PROJECT);
  assert.equal(w.sentTo('B'), 1);
});

test('REQ-08: a pass that cannot list the project offers nothing, and the next one does', async t => {
  const w = await heldBehindA(t);
  w.reachable = false;
  await offerHeldWork(PROJECT);
  assert.match(w.errors.join('\n'), /held work could not be offered/);
  w.reachable = true;
  w.move('A', 'done');
  await offerHeldWork(PROJECT);
  assert.equal(w.sentTo('B'), 1);
});

test('REQ-08: requests during a pass make one more pass, which starts after it', async t => {
  const w = await heldBehindA(t);
  w.delay = 1;
  let running = 0;
  let most = 0;
  const list = admission.listProjectWorkItems;
  const offerOf = t.mock.method(admission, 'listProjectWorkItems', async project => {
    running += 1;
    most = Math.max(most, running);
    const answer = await list(project);
    running -= 1;
    return answer;
  });
  const first = offerHeldWork(PROJECT);
  const later = [offerHeldWork(PROJECT), offerHeldWork(PROJECT), offerHeldWork(PROJECT)];
  await first;
  // A freed at this point was already read by the first pass.
  w.move('A', 'done');
  await Promise.all(later);
  assert.equal(offerOf.mock.callCount(), 2);
  assert.equal(most, 1);
  assert.equal(w.sentTo('B'), 1);
});

test('REQ-08: two events at once and the timer\'s pass dispatch each held item once', async t => {
  const w = world(t);
  for (const id of ['A1', 'A2']) { w.add(id, { files: [`src/${id}/`] }); await arrive(id); }
  for (const [id, files] of [['B1', ['src/A1/']], ['B2', ['src/A2/']], ['B3', ['src/A1/', 'src/A2/']]]) {
    w.add(id, { files });
    await arrive(id, `ev-${id}`);
  }
  w.delay = 1;
  await Promise.all([
    offerHeldWork(PROJECT), moved(w, 'A1', 'done'), moved(w, 'A2', 'cancelled'), offerHeldWork(PROJECT),
    // The held arrivals' own events, delivered again.
    arrive('B1', 'ev-B1'), arrive('B2', 'ev-B2'),
  ]);
  assert.deepEqual(['B1', 'B2', 'B3'].map(w.sentTo), [1, 1, 0]);
  assert.deepEqual(Object.keys(w.records('holds')), ['B3']);
  assert.ok(w.records('flights').B1.publishedAt && w.records('flights').B2.publishedAt);
});

// Runs `event` at the moment the pass reads the held item from Core.
function duringTheOffer(w, id, event) {
  const answer = canonicalWorkItems.getWorkItem.mock;
  let done = false;
  answer.mockImplementation(async asked => {
    const read = structuredClone(w.items[asked] || null);
    if (asked === id && !done) { done = true; await event(); }
    return read;
  });
}

test('REQ-08: an offer stands down when an event dispatches its item first', async t => {
  const w = await heldBehindA(t, 'cleared-block');
  w.move('A', 'done');
  duringTheOffer(w, 'B', () => clearBlock('B', 'ev-second'));
  await offerHeldWork(PROJECT);
  assert.equal(w.sentTo('B'), 1);
  assert.equal(w.records('flights').B.dispatchId, 'ev-second');
  assert.equal(w.hold('B'), undefined);
});

test('REQ-08: an offer leaves the hold of a newer event as it is', async t => {
  const w = await heldBehindA(t, 'cleared-block');
  duringTheOffer(w, 'B', () => clearBlock('B', 'ev-second'));
  await offerHeldWork(PROJECT);
  assert.equal(w.hold('B').dispatchId, 'ev-second');
  assert.equal(w.sentTo('B'), 0);
});

test('REQ-08: an offer that finds a blocker leaves the hold of a newer event as it is', async t => {
  const w = await heldBehindA(t, 'cleared-block');
  w.add('Y', { status: 'in-progress' });
  w.block('B', 'Y');
  duringTheOffer(w, 'B', () => clearBlock('B', 'ev-second'));
  await offerHeldWork(PROJECT);
  assert.equal(w.hold('B').dispatchId, 'ev-second');
});

test('REQ-08: an offer that read the item before it was assigned again leaves the hold of the new assignment', async t => {
  const w = await heldBehindA(t, 'cleared-block');
  w.items.B.assignee_agent_id = null;
  duringTheOffer(w, 'B', async () => {
    w.items.B.assignee_agent_id = 'backend-agent';
    await clearBlock('B', 'ev-second');
  });
  await offerHeldWork(PROJECT);
  assert.equal(w.hold('B').dispatchId, 'ev-second');
});

test('REQ-08: an attempt that read the item before its newest move leaves the hold of that move', async t => {
  const w = await heldBehindA(t, 'cleared-block');
  duringTheOffer(w, 'B', async () => {
    w.move('B', 'in-review');
    w.move('B', 'in-progress');
    await statusChanged('B', 'ev-rework');
  });
  await clearBlock('B', 'ev-stale');
  await offerHeldWork(PROJECT);
  const held = w.hold('B');
  assert.ok(held);
  await moved(w, 'A', 'done');
  assert.equal(w.sentTo('B'), 1);
});

test('REQ-08: a dispatch that ends leaves the hold of an event that came during its send', async t => {
  const w = world(t);
  w.add('B', { files: ['src/b/'], status: 'in-progress' });
  w.add('Y', { status: 'in-progress' });
  const send = handlers.dispatchTask;
  t.mock.method(handlers, 'dispatchTask', async (...args) => {
    w.block('B', 'Y');
    await clearBlock('B', 'ev-second');
    return send(...args);
  });
  await clearBlock('B', 'ev-first');
  assert.equal(w.sentTo('B'), 1);
  assert.equal(w.hold('B').dispatchId, 'ev-second');
});

test('REQ-08: an event admitted over a hold takes it over, so its failed send is offered again', async t => {
  const w = await heldBehindA(t, 'cleared-block');
  w.move('A', 'done');
  w.failSend = true;
  await assert.rejects(clearBlock('B', 'ev-second'));
  assert.equal(w.hold('B').dispatchId, 'ev-second');
  w.failSend = false;
  await offerHeldWork(PROJECT);
  assert.equal(w.sentTo('B'), 1);
  assert.equal(w.records('flights').B.dispatchId, 'ev-second');
});

test('REQ-08: an offer waits while an event of its item is being sent', async t => {
  const w = await heldBehindA(t, 'cleared-block');
  w.move('A', 'done');
  const send = handlers.dispatchTask;
  let go;
  const released = new Promise(resolve => { go = resolve; });
  const dispatches = t.mock.method(handlers, 'dispatchTask', async (...args) => { await released; return send(...args); });
  const event = clearBlock('B', 'ev-second');
  await until(() => dispatches.mock.callCount() === 1);
  await offerHeldWork(PROJECT);
  assert.equal(dispatches.mock.callCount(), 1, 'the offer did not start a second send');
  assert.ok(w.hold('B'), 'the hold stays until the send has ended');
  go();
  await event;
  assert.equal(w.sentTo('B'), 1);
  assert.equal(w.hold('B'), undefined);
});

test('REQ-08: a failed attempt keeps the flight while another attempt of its dispatch is being sent', async t => {
  const w = world(t);
  w.add('A', { files: ['src/a/'] });
  const attempts = [1, 2].map(() => ({ path: 'cleared-block', dispatchId: 'ev-1' }));
  for (const attempt of attempts) await admission.admit(w.items.A, ['edit-file'], attempt);
  await admission.release(w.items.A, attempts[0]);
  assert.ok(w.records('flights').A);
  await admission.release(w.items.A, attempts[1]);
  assert.equal(w.records('flights').A, undefined);
});

test('REQ-08: a stop in the middle of a pass ends it after its item, and the next start offers the rest', async t => {
  const w = world(t);
  w.add('A', { files: ['src/'] });
  await arrive('A');
  for (const id of ['B', 'C']) { w.add(id, { files: [`src/${id}/`] }); await arrive(id); }
  const start = startable(t, w);
  await start();
  await offerHeldWork(PROJECT);
  w.move('A', 'done');
  let stopping;
  duringTheOffer(w, 'B', () => {
    stopping = stopDispatchConsumers().then(() => assert.equal(w.hold('B'), undefined, 'the stop waits for the offer that is running'));
  });
  await offerHeldWork(PROJECT);
  await stopping;
  assert.deepEqual(['B', 'C'].map(w.sentTo), [1, 0]);
  assert.ok(w.hold('C'));
  w.restart();
  try {
    await start();
    await until(() => w.sentTo('C') === 1 && !w.hold('C'));
    assert.equal(w.sentTo('B'), 1);
  } finally { await stopDispatchConsumers(); }
});

// ---------------------------------------------------------------------------
// REQ-09 — a blocker that stopped
// ---------------------------------------------------------------------------

const STOPPED = ['cancelled', 'failed'];
const stoppedComments = (w, id) => w.comments(id).filter(body => /a person must decide/.test(body));

for (const status of STOPPED) {
  for (const waiting of ['waiting-on-dependency', 'ready']) {
    test(`REQ-09: a dependent at ${waiting} goes to a person once when its blocker is ${status}`, async t => {
      const w = world(t);
      w.add('Y', { status: 'in-progress' });
      w.add('B', { status: waiting, files: ['src/b/'] });
      w.block('B', 'Y');
      if (waiting === 'ready') { await arrive('B'); assert.ok(w.hold('B')); }
      const before = w.items.B.assignee_agent_id;
      await moved(w, 'Y', status, 'ev-y');
      assert.equal(w.items.B.status, 'needs-clarification');
      assert.equal(w.hold('B'), undefined);
      await statusChanged('Y', 'ev-y');
      await offerHeldWork(PROJECT);
      assert.deepEqual(w.moves('B'), ['needs-clarification']);
      assert.equal(stoppedComments(w, 'B').length, 1);
      assert.match(stoppedComments(w, 'B')[0], new RegExp(`Y \\("Item Y"\\), which is \`${status}\``));
      assert.equal(w.hold('B'), undefined);
      assert.equal(w.sentTo('B'), 0);
      assert.equal(w.items.B.assignee_agent_id, before);
      assert.ok(w.commands.every(c => ['appendComment', 'transitionStatus'].includes(c.command)));
    });
  }

  test(`REQ-09: a dependent in flight keeps its status when its blocker is ${status}, and its next dispatch is held`, async t => {
    const w = world(t);
    w.add('B', { files: ['src/b/'] });
    await arrive('B');
    w.add('Y', { status: 'in-progress' });
    w.block('B', 'Y');
    await moved(w, 'Y', status);
    assert.equal(w.items.B.status, 'in-progress');
    // Even back at a waiting status, the work it was given is still its own.
    for (const waiting of ['waiting-on-dependency', 'ready']) {
      w.move('B', waiting);
      await statusChanged('Y');
      assert.equal(w.items.B.status, waiting);
    }
    await statusChanged('B');
    assert.equal(w.items.B.status, 'ready');
    assert.match(w.comments('B').at(-1), new RegExp(`blocked by Y \\("Item Y"\\), which is \`${status}\``));
    assert.equal(w.sentTo('B'), 1);
  });

  test(`REQ-09: the offers find a dependent whose ${status} blocker no event reported, once`, async t => {
    const w = world(t);
    w.add('Y', { status });
    // Created after the blocker stopped; blocker stopped unnoticed.
    w.add('late', { status: 'waiting-on-dependency' });
    w.block('late', 'Y');
    w.add('Z', { status: 'in-progress' });
    w.add('missed', { status: 'waiting-on-dependency', agent: null });
    w.block('missed', 'Z');
    w.move('Z', status);
    w.restart();
    const start = startable(t, w);
    try {
      await start();
      await until(() => ['late', 'missed'].every(id => w.items[id].status === 'needs-clarification'));
    } finally { await stopDispatchConsumers(); }
    await offerAgain(w);
    for (const id of ['late', 'missed']) {
      assert.deepEqual(w.moves(id), ['needs-clarification'], id);
      assert.equal(stoppedComments(w, id).length, 1, id);
    }
  });

  test(`REQ-09: the gate sends an arrival at ready with a ${status} blocker to a person`, async t => {
    const w = world(t);
    w.add('Y', { status });
    w.add('B', { files: ['src/b/'] });
    w.block('B', 'Y');
    await arrive('B', 'ev-b');
    await arrive('B', 'ev-b');
    assert.deepEqual(w.moves('B'), ['needs-clarification']);
    assert.equal(w.comments('B').length, 1);
    assert.equal(w.hold('B'), undefined);
    assert.equal(w.sentTo('B'), 0);
  });
}

test('REQ-09: the next dispatch of an item that is not waiting is held behind a stopped blocker, and keeps its status', async t => {
  const w = world(t);
  w.add('Y', { status: 'failed' });
  w.add('B', { status: 'in-progress', files: ['src/b/'] });
  w.block('B', 'Y');
  await clearBlock('B');
  assert.ok(w.hold('B'));
  assert.equal(w.items.B.status, 'in-progress');
  assert.match(w.comments('B')[0], /blocked by Y \("Item Y"\), which is `failed`/);
});

test('REQ-09: a blocker with a custom status counts by its baseline', async t => {
  const w = world(t);
  w.add('Y', { status: 'in-progress' });
  w.add('B', { status: 'waiting-on-dependency' });
  w.block('B', 'Y');
  w.move('Y', 'wont-do', { baseline: 'cancelled' });
  await statusChanged('Y');
  assert.deepEqual(w.moves('B'), ['needs-clarification']);
});

test('REQ-09: a dependent whose blocker is only open gets no hold and no comment from an offer', async t => {
  const w = world(t);
  w.add('Y', { status: 'in-progress' });
  w.add('B', { status: 'waiting-on-dependency' });
  w.block('B', 'Y');
  await offerHeldWork(PROJECT);
  await statusChanged('Y');
  assert.equal(w.items.B.status, 'waiting-on-dependency');
  assert.equal(w.comments('B').length, 0);
  assert.equal(w.hold('B'), undefined);
});

test('REQ-09: a dependent that fails does not keep the others, and the event is delivered again', async t => {
  const w = world(t);
  w.add('Y', { status: 'in-progress' });
  for (const id of ['B', 'C']) { w.add(id, { agent: null }); w.block(id, 'Y'); }
  w.move('Y', 'failed');
  const answer = canonicalWorkItems.getWorkItem.mock;
  answer.mockImplementation(async id => (id === 'B' ? raise('connect ECONNREFUSED') : structuredClone(w.items[id] || null)));
  await assert.rejects(statusChanged('Y', 'ev-y'));
  assert.deepEqual(w.moves('C'), ['needs-clarification']);
  answer.mockImplementation(async id => structuredClone(w.items[id] || null));
  await statusChanged('Y', 'ev-y');
  for (const id of ['B', 'C']) assert.deepEqual([w.moves(id), w.comments(id).length], [['needs-clarification'], 1]);
});

test('REQ-09: a stop between the comment and the move leaves an item the next offer moves, with one comment', async t => {
  const w = world(t);
  w.add('Y', { status: 'failed' });
  w.add('B', { status: 'waiting-on-dependency' });
  w.block('B', 'Y');
  w.failCommand = payload => payload.command === 'transitionStatus';
  await offerHeldWork(PROJECT);
  assert.equal(w.comments('B').length, 1);
  w.failCommand = null;
  await offerHeldWork(PROJECT);
  assert.deepEqual([w.moves('B'), w.comments('B').length], [['needs-clarification'], 1]);
});

// ---------------------------------------------------------------------------
// REQ-11 — integration repairs
// ---------------------------------------------------------------------------

const BUILD = 'http://j/41';
function mark(w, id, { buildUrl = BUILD, markedAt = new Date(Date.now() + 1000).toISOString() } = {}) {
  w.redis.set(admission.recordsKey('repairs', PROJECT), JSON.stringify({ ...w.records('repairs'), [id]: { workItemId: id, buildUrl, markedAt } }));
}
// R in flight and marked, as Conflict Recovery leaves it.
async function repairing(t) {
  const w = world(t);
  w.add('R', { files: ['src/r/'] });
  await arrive('R');
  mark(w, 'R', { markedAt: new Date().toISOString() });
  await new Promise(resolve => setTimeout(resolve, 2));
  return w;
}
const repairReasons = (w, id) => w.hold(id).reasons.map(({ kind, workItemId, buildUrl }) => ({ kind, workItemId, buildUrl }));

for (const end of FINAL) {
  test(`REQ-11: an arrival is held behind a repair, with its build, and is dispatched once when the repair is ${end}`, async t => {
    const w = await repairing(t);
    w.add('B', { files: ['src/b/'] });
    w.add('V', { agent: 'quality-engineer-agent', type: 'story', display_name: 'Verify story: R' });
    await arrive('B');
    await arrive('V');
    for (const id of ['B', 'V']) {
      assert.deepEqual(repairReasons(w, id), [{ kind: 'repair', workItemId: 'R', buildUrl: BUILD }]);
      assert.match(w.comments(id)[0], /R \("Item R"\) is repairing the failed integration build http:\/\/j\/41/);
      assert.equal(w.sentTo(id), 0);
    }
    await moved(w, 'R', end);
    assert.deepEqual(['B', 'V'].map(w.sentTo), [1, 1]);
    assert.equal(w.records('repairs').R, undefined);
    await offerHeldWork(PROJECT);
    assert.deepEqual(['B', 'V'].map(w.sentTo), [1, 1]);
  });
}

test('REQ-11: a failed repair still holds arrivals, and is itself dispatched when it is moved to ready', async t => {
  const w = await repairing(t);
  w.add('B', { files: ['src/b/'] });
  await arrive('B');
  await moved(w, 'R', 'failed');
  await offerHeldWork(PROJECT);
  assert.equal(w.sentTo('B'), 0);
  assert.ok(w.records('repairs').R);
  await moved(w, 'R', 'ready');
  assert.equal(w.sentTo('R'), 2);
  await offerHeldWork(PROJECT);
  assert.equal(w.sentTo('B'), 0);
});

test('REQ-11: only an arrival waits for a repair', async t => {
  for (const name of Object.keys(PATHS).filter(path => path !== 'arrival')) {
    const w = await repairing(t);
    addOn(w, name, 'B', { files: ['src/b/'] });
    await PATHS[name].run('B');
    assert.equal(w.sentTo('B'), 1, name);
  }
});

test('REQ-11: two marked repairs that failed are both dispatched when moved to ready', async t => {
  const w = await repairing(t);
  w.add('S', { files: ['src/s/'], status: 'in-progress' });
  await clearBlock('S');
  mark(w, 'S', { buildUrl: 'http://j/42' });
  for (const id of ['R', 'S']) await moved(w, id, 'failed');
  w.sent.length = 0;
  for (const id of ['R', 'S']) await moved(w, id, 'ready');
  assert.deepEqual(['R', 'S'].map(w.sentTo), [1, 1]);
  w.add('B', { files: ['src/b/'] });
  await arrive('B');
  assert.deepEqual(repairReasons(w, 'B').map(reason => reason.buildUrl).sort(), ['http://j/41', 'http://j/42']);
});

test('REQ-11: a repair\'s own subtask does not wait for it', async t => {
  const w = await repairing(t);
  w.add('child', { parent_id: 'R', files: ['src/child/'] });
  w.add('grandchild', { parent_id: 'child', files: ['src/grandchild/'] });
  for (const id of ['child', 'grandchild']) await arrive(id);
  assert.deepEqual(['child', 'grandchild'].map(w.sentTo), [1, 1]);
});

test('REQ-11: a held repair holds nothing until it is admitted, and then holds the next arrival', async t => {
  const w = world(t);
  w.add('R', { files: ['src/r/'] });
  await arrive('R');
  w.move('R', 'done');
  w.add('C', { files: ['src/r/'] });
  await arrive('C');
  mark(w, 'R');
  await retry('R', 'ev-retry');
  assert.equal(w.hold('R').repairBuildUrl, BUILD);
  w.add('D', { files: ['src/d/'] });
  await arrive('D');
  assert.equal(w.sentTo('D'), 1);
  await offerHeldWork(PROJECT);
  assert.ok(w.records('repairs').R, 'the held repair keeps its mark');
  await moved(w, 'C', 'done');
  assert.equal(w.sentTo('R'), 2);
  w.add('E', { files: ['src/e/'] });
  await arrive('E');
  assert.deepEqual(repairReasons(w, 'E').map(reason => reason.workItemId), ['R']);
});

test('REQ-11: an arrival waits for a repair whose own dispatch is just being sent', async t => {
  const w = await repairing(t);
  w.add('Y', { status: 'in-progress' });
  w.block('R', 'Y');
  await clearBlock('R', 'ev-r');
  assert.ok(w.hold('R'));
  w.add('B', { files: ['src/b/'] });
  w.move('Y', 'done');
  const send = handlers.dispatchTask;
  t.mock.method(handlers, 'dispatchTask', async (issue, ...args) => {
    if (issue.key === 'R') await arrive('B');
    return send(issue, ...args);
  });
  await offerHeldWork(PROJECT);
  assert.equal(w.sentTo('R'), 2);
  assert.equal(w.sentTo('B'), 0);
  assert.deepEqual(repairReasons(w, 'B').map(reason => reason.workItemId), ['R']);
});

test('REQ-11: an arrival waits for a repair whose dispatch went out before a stop, though its hold is still there', async t => {
  const w = await repairing(t);
  w.add('Y', { status: 'in-progress' });
  w.block('R', 'Y');
  w.redis.delete(admission.recordsKey('flights', PROJECT));
  await clearBlock('R', 'ev-r');
  w.move('Y', 'done');
  w.stopAfterSend = true;
  await offerHeldWork(PROJECT);
  w.stopAfterSend = w.stopped = false;
  w.restart();
  assert.equal(w.hold('R').dispatchId, w.records('flights').R.dispatchId);
  w.add('B', { files: ['src/b/'] });
  await arrive('B');
  assert.deepEqual(repairReasons(w, 'B').map(reason => reason.workItemId), ['R']);
});

test('REQ-11: a marked item whose flight ended before the mark holds nothing', async t => {
  const w = world(t);
  w.add('R', { files: ['src/r/'] });
  await arrive('R');
  w.move('R', 'done');
  mark(w, 'R');
  assert.ok(w.records('flights').R, 'the ended record is still there');
  w.add('B', { files: ['src/b/'] });
  await arrive('B');
  assert.equal(w.sentTo('B'), 1);
});

test('REQ-11: a repair held for a blocker holds nothing, and the blocker is dispatched', async t => {
  const w = await repairing(t);
  w.add('Y', { files: ['src/y/'] });
  w.block('R', 'Y');
  await clearBlock('R');
  assert.equal(w.hold('R').reasons[0].kind, 'blocker');
  await arrive('Y');
  assert.equal(w.sentTo('Y'), 1);
});

test('REQ-11: with no mark, work in flight holds no arrival that it does not overlap', async t => {
  const w = world(t);
  w.add('R', { files: ['src/r/'] });
  await arrive('R');
  w.add('B', { files: ['src/b/'] });
  await arrive('B');
  assert.equal(w.sentTo('B'), 1);
});

test('REQ-11: a restart keeps B held behind the repair', async t => {
  const w = await repairing(t);
  w.add('B', { files: ['src/b/'] });
  await arrive('B');
  w.restart();
  await offerHeldWork(PROJECT);
  assert.equal(w.sentTo('B'), 0);
  assert.deepEqual(repairReasons(w, 'B').map(reason => reason.workItemId), ['R']);
});

test('REQ-11: a repair not in flight that loses its hold with no dispatch loses its mark', async t => {
  const ways = {
    'left its status': w => w.move('R', 'proposed'),
    cancelled: w => w.move('R', 'cancelled'),
    reassigned: w => { w.items.R.assignee_agent_id = null; },
    refused: w => { w.items.R.assignee_agent_id = 'gone-agent'; w.move('C', 'done'); },
  };
  for (const [way, act] of Object.entries(ways)) {
    const w = world(t);
    w.add('C', { files: ['src/r/'] });
    await arrive('C');
    w.add('R', { files: ['src/r/'], status: 'done' });
    // Marked long after it finished, so only the hold's end can end the mark.
    mark(w, 'R', { markedAt: new Date(Date.now() + 3600e3).toISOString() });
    await retry('R');
    assert.ok(w.hold('R'), way);
    act(w);
    await offerHeldWork(PROJECT);
    assert.equal(w.hold('R'), undefined, way);
    assert.equal(w.records('repairs').R, undefined, way);
  }
});

test('REQ-11: a repair in flight that is held and then moved to ready keeps its mark', async t => {
  const w = await repairing(t);
  w.add('Y', { status: 'in-progress' });
  w.block('R', 'Y');
  await clearBlock('R');
  assert.ok(w.hold('R'));
  w.items.R.links = [];
  await moved(w, 'R', 'ready');
  assert.ok(w.records('repairs').R);
  assert.equal(w.sentTo('R'), 2);
});

test('REQ-11: a mark set after its item finished survives a pass, and one that finished after it holds nothing', async t => {
  const w = await repairing(t);
  w.add('S', { status: 'done' });
  mark(w, 'S');
  w.move('R', 'done');
  w.move('R', 'in-progress');
  await clearBlock('R');
  w.add('B', { files: ['src/b/'] });
  await arrive('B');
  assert.equal(w.sentTo('B'), 1);
  await offerHeldWork(PROJECT);
  assert.deepEqual(Object.keys(w.records('repairs')), ['S']);
});

// ---------------------------------------------------------------------------
// Two attempts for one item, and records that no admission cleans up
// ---------------------------------------------------------------------------

// A, whose offer and whose cleared block are both waiting inside their send.
// `sends[0]` ends the offer's send and `sends[1]` the cleared block's.
async function sentTwiceAtOnce(t) {
  const w = world(t);
  w.add('blocker');
  w.add('A', { files: ['src/a/'] });
  w.block('A', 'blocker');
  await arrive('A', 'ev-1');
  w.items.blocker.history = [];
  w.move('blocker', 'done');
  const sends = [];
  const send = handlers.dispatchTask;
  const gate = t.mock.method(handlers, 'dispatchTask', async (...args) => {
    await new Promise((resolve, reject) => sends.push({ resolve, reject }));
    return send(...args);
  });
  const until = async count => { while (sends.length < count) await new Promise(resolve => setTimeout(resolve, 5)); };
  const offer = offerHeldWork(PROJECT);
  await until(1);
  const cleared = clearBlock('A', 'ev-2').then(() => null, err => err);
  await until(2);
  return { w, sends, offer, cleared, open: () => gate.mock.restore() };
}

for (const failsFirst of [0, 1]) {
  test(`REQ-01: a send that fails leaves the flight to the other attempt that is still sending (attempt ${failsFirst + 1} fails)`, async t => {
    const { w, sends, offer, cleared, open } = await sentTwiceAtOnce(t);
    const ends = [offer, cleared];
    sends[failsFirst].reject(new Error('Redis went away'));
    await ends[failsFirst];
    assert.ok(w.records('flights').A, 'the other attempt is still sending');
    sends[1 - failsFirst].resolve();
    await ends[1 - failsFirst];
    open();
    assert.equal(w.sentTo('A'), 1);
    assert.ok(w.records('flights').A.publishedAt);
    w.add('Y', { files: ['src/a/'] });
    await arrive('Y');
    assert.equal(w.sentTo('Y'), 0);
  });

  test(`REQ-01: when both attempts fail, the last one frees the item (attempt ${failsFirst + 1} fails first)`, async t => {
    const { w, sends, offer, cleared, open } = await sentTwiceAtOnce(t);
    const ends = [offer, cleared];
    for (const n of [failsFirst, 1 - failsFirst]) {
      sends[n].reject(new Error('Redis went away'));
      await ends[n];
    }
    open();
    assert.deepEqual(w.records('flights'), {});
    w.add('Y', { files: ['src/a/'] });
    await arrive('Y');
    assert.equal(w.sentTo('Y'), 1);
  });
}

test('REQ-09: a redelivered retry that throws keeps its mark when its dispatch already went out', async t => {
  const w = world(t);
  w.add('R', { files: ['src/r/'], status: 'done' });
  // Later than its merge, by the clock of this world.
  await new Promise(resolve => setTimeout(resolve, 10));
  const deliver = () => handlePipelineRetry(
    { type: 'pipeline_retry', workItemId: 'R', build_url: 'http://j/job/acme/job/dev/7/', build_number: 7 },
    { messageId: 'ev-R', project: PROJECT }, PROJECT);
  await deliver();
  const mark = w.records('repairs').R;
  // The process stopped before the event was acknowledged, and Core is not up yet.
  w.restart();
  w.reachable = false;
  await assert.rejects(deliver());
  w.reachable = true;
  assert.deepEqual(w.records('repairs').R, mark);
  w.add('Z', { files: ['src/z/'] });
  await arrive('Z');
  assert.equal(w.sentTo('Z'), 0);
});

test('REQ-01: an offer pass removes the flight of an item that finished, also when it was moved back since', async t => {
  const w = world(t);
  for (const id of ['D', 'M', 'W']) {
    w.add(id, { files: [`src/${id}/`] });
    await arrive(id);
  }
  w.add('N', { type: 'story' });
  w.items.N.assignee_agent_id = 'refinement-agent';
  await arrive('N');
  assert.deepEqual(Object.keys(w.records('flights')).sort(), ['D', 'M', 'N', 'W']);
  w.move('D', 'done');
  w.move('N', 'done');
  w.move('M', 'done');
  w.move('M', 'in-progress');
  await offerHeldWork(PROJECT);
  assert.deepEqual(Object.keys(w.records('flights')), ['W']);
});
