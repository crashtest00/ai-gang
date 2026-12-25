'use strict';

// The dispatch admission gate (Dispatch Admission REQ-01, REQ-02, REQ-05 to
// REQ-07, REQ-10), driven through the real entries of its paths: the dispatch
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
const { handleWorkItemEventEnvelope } = require('./dispatchConsumer');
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
  w.block = (id, by) => w.items[id].links.push({ link_type: 'blocks', from_work_item_id: by, to_work_item_id: id });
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
  t.mock.method(admission, 'listProjectWorkItems', async () => read(Object.values(w.items).map(({ baseline, history, links, ...row }) => row)));

  const commandKeys = new Set();
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload, { dedupeKey } = {}) => {
    if (w.failCommand && w.failCommand(payload)) throw new Error('Redis went away');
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
      if (w.failSend && key.startsWith('vertair:idem:publish:')) throw new Error('Redis went away');
      if (opts.NX && w.redis.has(key)) return null;
      w.redis.set(key, value);
      return 'OK';
    },
    async get(key) { return w.redis.has(key) ? w.redis.get(key) : null; },
    // An agent's stream. Core's archive reads it later: at once here, or never
    // while `archiveLags`.
    async xAdd(stream, id, fields) {
      const message = fromStreamFields(fields).payload;
      w.sent.push({ id: message.taskId, prompt: message.parts[0].text });
      if (!w.archiveLags) {
        (w.archive[message.taskId] = w.archive[message.taskId] || [])
          .push({ messageId: message.messageId, direction: 'dispatch', timestamp: now(), metadata: message.metadata });
      }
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
    admission.requireRebuild(PROJECT);
  };
  admission._reset();
  taskStore._reset();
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
  const { admittedAt, publishedAt, ...rest } = w.records('flights').A;
  assert.deepEqual(rest, { workItemId: 'A', dispatchId: `ready:A:${row}`, writer: true, fromReview: false, statusRowId: row });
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
  await admission.rebuildNow(PROJECT);
  assert.match(w.errors.join('\n'), /could not be rebuilt/);
  await assert.rejects(arrive('B', 'ev-b'), /ECONNREFUSED/);
  assert.equal(w.sentTo('B'), 0);
  admission.listProjectWorkItems.mock.mockImplementation(async () => Object.values(w.items));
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
  assert.deepEqual(calls[0][1], { params: { project: PROJECT } });
  data = { error: 'no' };
  await assert.rejects(admission.listProjectWorkItems(PROJECT), /did not return an array/);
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

test('REQ-05: dispatchTask is called in dispatchConsumer.js three times and in gateway.js once, and nowhere else', () => {
  const found = {};
  for (const dir of ['src', 'scripts']) {
    const root = path.join(__dirname, '..', dir);
    for (const file of fs.readdirSync(root, { recursive: true })) {
      if (!/\.js$/.test(file) || /\.test\.js$/.test(file)) continue;
      const count = (fs.readFileSync(path.join(root, file), 'utf8').match(/dispatchTask\(/g) || []).length;
      if (count) found[`${dir}/${file}`] = count;
    }
  }
  assert.deepEqual(found, { 'src/dispatchConsumer.js': 3, 'src/gateway.js': 1, 'src/handlers.js': 1 });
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
  assert.deepEqual(rest, {
    workItemId: 'B', status: 'done', path: 'pipeline-retry', dispatchId: 'ev-b',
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
