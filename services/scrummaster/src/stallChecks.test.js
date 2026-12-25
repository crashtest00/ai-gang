'use strict';

// Delivery Monitoring REQ-01 to REQ-03, driven through checkProject as the
// timer runs it, with a stand-in for the change request source and a fake
// clock. The flight and hold records are written as admission.js describes
// them. Core is an in-memory stand-in that stores a comment with a known id
// once, and Redis is a Map that outlives a restart.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FIXTURE_TABLES, useAgentDocs } = require('../test/support/agentDocs');
const AGENT_DOCS = useAgentDocs({ tables: FIXTURE_TABLES });
const CONFIG = fs.mkdtempSync(path.join(os.tmpdir(), 'scrummaster-stalls-'));
process.env.PROJECTS_CONFIG_PATH = path.join(CONFIG, 'projects.json');
fs.writeFileSync(process.env.PROJECTS_CONFIG_PATH, JSON.stringify({
  projects: [
    { name: 'acme', agents: [] },
    { name: 'quick', agents: [], stallMinutes: { pullRequestBuild: 7, verification: 11 } },
  ],
}));
test.after(() => { for (const dir of [AGENT_DOCS, CONFIG]) fs.rmSync(dir, { recursive: true, force: true }); });

const redis = require('./redis');
const canonicalWorkItems = require('./canonicalWorkItems');
const admission = require('./admission');
const conflictRecovery = require('./conflictRecovery');

const MINUTE = 60 * 1000;
const START = Date.parse('2026-12-25T08:00:00.000Z');
const url = n => `https://github.com/acme/app/pull/${n}`;
const QE = 'quality-engineer-agent';

function world(t, project = 'acme') {
  t.mock.reset();
  const w = { now: START, items: {}, steps: {}, comments: [], commands: [], published: 0, open: [], redis: new Map(), logs: [], reads: 0 };
  const at = () => new Date(w.now).toISOString();
  const recordsOf = kind => JSON.parse(w.redis.get(admission.recordsKey(kind, project)) || '{}');
  const write = (kind, id, record) => {
    const records = recordsOf(kind);
    if (record) records[id] = record;
    else delete records[id];
    w.redis.set(admission.recordsKey(kind, project), JSON.stringify(records));
  };

  // An item in flight, moved to `status` by its dispatch. `published: false`
  // is a dispatch that never went out.
  w.dispatch = (id, dispatchId, { published = true } = {}) => {
    const flight = recordsOf('flights')[id];
    write('flights', id, {
      workItemId: id, dispatchId, admittedAt: at(), publishedAt: published ? at() : null, writer: false, fromReview: false, statusRowId: null,
      ...flight, latestDispatch: { dispatchId, at: at(), path: 'arrival', evidence: null },
    });
    if (published) w.redis.set(admission.publishClaim(dispatchId), `envelope-of-${dispatchId}`);
  };
  w.add = (id, { status = 'in-progress', agent = 'backend-agent', pulls = [] } = {}) => {
    w.items[id] = {
      id, project, status, baseline: status, assignee_agent_id: agent, history: [], links: [],
      artifacts: pulls.map(n => ({ artifact_type: 'pull_request', reference: url(n), created_at: at() })),
    };
    w.dispatch(id, `dispatch-1-of-${id}`);
  };
  w.move = (id, status) => {
    const item = w.items[id];
    item.history.push({ id: `row-${item.history.length + 1}-of-${id}`, field: 'status', old_value: item.status, new_value: status, occurred_at: at() });
    Object.assign(item, { status, baseline: status });
  };
  w.hold = (id, kind) => write('holds', id, kind && {
    workItemId: id, status: 'ready', statusRowId: null, path: 'arrival', dispatchId: `held-of-${id}`, evidence: null, firstHeldAt: at(),
    reasons: [{ kind, workItemId: null, text: 'held' }], commentedFor: [], repairBuildUrl: null,
  });
  w.step = (id, dispatchId, ended) => {
    (w.steps[id] = w.steps[id] || []).push({ id: `step-of-${dispatchId}`, session: `envelope-of-${dispatchId}`, startedAt: at(), endedAt: ended ? at() : null });
  };
  // The source's reading of one pull request, or null for one not open.
  w.pull = (n, reading = {}) => {
    w.open = w.open.filter(request => request.url !== url(n));
    if (reading) w.open.push({ url: url(n), headCommit: 'head-1', mergeState: 'mergeable', hasBuild: false, ...reading });
  };

  const read = value => {
    if (w.coreDown) throw new Error('connect ECONNREFUSED');
    return value ? structuredClone(value) : null;
  };
  const alive = () => { if (w.stopped) throw new Error('this process has stopped'); };
  t.mock.method(canonicalWorkItems, 'getWorkItem', async id => read(w.items[id]));
  t.mock.method(canonicalWorkItems, 'getA2ATask', async id => {
    if (w.archiveDown) throw new Error('archive unreadable');
    return read(w.steps[id] && { taskId: id, messages: [], steps: w.steps[id] });
  });
  t.mock.method(admission, 'listProjectWorkItems', async () => []);
  t.mock.method(canonicalWorkItems, 'publishCommand', async (_, payload) => {
    alive();
    if (w.failCommand) throw new Error('Redis went away');
    w.commands.push(payload);
    if (!w.comments.some(comment => comment.sourceMessageId === payload.sourceMessageId)) w.comments.push({ ...payload, at: w.now });
    if (w.stopAfterComment) w.stopped = true;
  });
  t.mock.method(redis, 'getClient', () => ({
    async get(key) { alive(); return w.redis.has(key) ? w.redis.get(key) : null; },
    async set(key, value) { alive(); w.redis.set(key, value); return 'OK'; },
    async eval() { w.published += 1; return '1-0'; },
  }));
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => { w.logs.push(args.join(' ')); });

  w.options = {
    now: () => w.now,
    read: async () => {
      w.reads += 1;
      return w.sourceDown ? { ok: false, failure: 'request-failed', cause: 'down' }
        : { ok: true, integrationHead: 'dev-head', changeRequests: structuredClone(w.open) };
    },
  };
  w.check = () => conflictRecovery.checkProject(project, w.options);
  // The five-minute checks up to and including `minutes` from now.
  // Something that happens during the check, after its first read of the item, or
  // of its thread.
  w.duringCheck = (change, read = 'getWorkItem') => {
    let done = false;
    const original = canonicalWorkItems[read];
    t.mock.method(canonicalWorkItems, read, async (...args) => {
      const value = await original(...args);
      if (!done) { done = true; change(); }
      return value;
    });
  };
  w.pass = async minutes => {
    for (let left = minutes; left > 0; left -= 5) {
      w.now += Math.min(5, left) * MINUTE;
      await w.check();
    }
  };
  w.tenMore = async () => { for (let i = 0; i < 10; i += 1) { w.now += 5 * MINUTE; await w.check(); } };
  w.restart = () => {
    w.stopped = w.stopAfterComment = false;
    admission._reset();
    admission.requireRebuild(project);
  };
  w.records = () => Object.values(recordsOf('stalls'));
  w.keys = () => Object.keys(recordsOf('stalls'));
  w.raw = () => w.redis.get(admission.recordsKey('stalls', project));
  w.minutesOf = comment => (comment.at - START) / MINUTE;
  w.restart();
  return w;
}

// Both stalls, each with its bound and the ways it is staged and cleared.
const STALLS = {
  'a pull request with no build': {
    bound: 60,
    stage: w => { w.add('A', { pulls: [1] }); w.pull(1); },
    clear: w => w.pull(1, { hasBuild: true }),
    again: w => w.pull(1),
    text: /pull\/1 \(head commit head-1\) has had no build for 1 h\./,
    key: `pull-request-build:A:${url(1)}@head-1`,
  },
  'a verification with no verdict': {
    bound: 90,
    stage: w => w.add('A', { agent: QE }),
    clear: w => w.step('A', 'dispatch-1-of-A', true),
    again: w => w.dispatch('A', 'dispatch-2-of-A'),
    text: /This verification has had no verdict for 1 h 30 min\./,
    key: 'verification:A:dispatch-1-of-A',
  },
};

// ---------------------------------------------------------------------------
// REQ-01, for each stall
// ---------------------------------------------------------------------------

for (const [name, stall] of Object.entries(STALLS)) {
  test(`REQ-01: ${name} gets no comment before its bound, one at it, and none from ten further checks`, async t => {
    const w = world(t);
    stall.stage(w);
    await w.check();
    const [record] = w.records();
    assert.deepEqual(w.keys(), [stall.key]);
    assert.deepEqual({ ...record, id: typeof record.id }, {
      id: 'string', kind: stall.key.split(':')[0], workItemId: 'A', subject: stall.key.split(':').slice(2).join(':'),
      firstSeen: new Date(START).toISOString(), reported: false,
    });
    await w.pass(stall.bound - 1);
    assert.equal(w.comments.length, 0);
    w.now += MINUTE;
    await w.check();
    assert.equal(w.comments.length, 1);
    assert.match(w.comments[0].body, stall.text);
    assert.equal(w.comments[0].workItemId, 'A');
    assert.equal(w.comments[0].sourceMessageId, `stall:${record.id}`);
    await w.tenMore();
    assert.equal(w.commands.length, 1);
    assert.deepEqual(w.records().map(r => [r.id, r.reported]), [[record.id, true]]);
  });

  test(`REQ-01: ${name} changes no status and dispatches nothing`, async t => {
    const w = world(t);
    stall.stage(w);
    const flights = w.redis.get(admission.recordsKey('flights', 'acme'));
    await w.check();
    await w.pass(stall.bound);
    await w.tenMore();
    assert.deepEqual(w.commands.map(command => command.command), ['appendComment']);
    assert.equal(w.published, 0);
    assert.equal(w.redis.get(admission.recordsKey('flights', 'acme')), flights);
  });

  test(`REQ-01: ${name}, cleared for one check and staged again, gets a second comment after a full bound`, async t => {
    const w = world(t);
    stall.stage(w);
    await w.check();
    await w.pass(stall.bound);
    assert.equal(w.comments.length, 1);
    w.now += 5 * MINUTE;
    stall.clear(w);
    await w.check();
    assert.deepEqual(w.records(), []);
    w.now += 5 * MINUTE;
    stall.again(w);
    await w.check();
    await w.pass(stall.bound - 1);
    assert.equal(w.comments.length, 1);
    w.now += MINUTE;
    await w.check();
    await w.tenMore();
    assert.equal(w.comments.length, 2);
    assert.notEqual(w.comments[0].sourceMessageId, w.comments[1].sourceMessageId);
  });

  test(`REQ-01: ${name} is reported once at the original time when ScrumMaster restarts before the bound`, async t => {
    const w = world(t);
    stall.stage(w);
    await w.check();
    await w.pass(stall.bound - 5);
    w.restart();
    await w.check();
    assert.equal(w.comments.length, 0);
    await w.pass(5);
    await w.tenMore();
    assert.deepEqual(w.comments.map(w.minutesOf), [stall.bound]);
  });

  test(`REQ-01: ${name} is reported once at the original time when ScrumMaster stops between the comment and the mark`, async t => {
    const w = world(t);
    stall.stage(w);
    await w.check();
    await w.pass(stall.bound - 5);
    w.stopAfterComment = true;
    await w.pass(5).catch(() => {});
    assert.equal(w.stopped, true);
    assert.equal(w.records()[0].reported, false);
    w.restart();
    await w.tenMore();
    assert.equal(w.commands.length, 2, 'the comment was posted again');
    assert.equal(w.commands[0].sourceMessageId, w.commands[1].sourceMessageId);
    assert.deepEqual(w.comments.map(w.minutesOf), [stall.bound]);
    assert.equal(w.records()[0].reported, true);
  });

  test(`REQ-01: ${name} whose comment can't be posted is reported by the next check`, async t => {
    const w = world(t);
    stall.stage(w);
    await w.check();
    w.failCommand = true;
    await w.pass(stall.bound);
    assert.deepEqual([w.comments.length, w.records()[0].reported], [0, false]);
    w.failCommand = false;
    await w.pass(5);
    assert.deepEqual([w.comments.length, w.records()[0].reported], [1, true]);
  });

  test(`REQ-01: ${name} is reported at the project's own bound`, async t => {
    const w = world(t, 'quick');
    stall.stage(w);
    const bound = stall.bound === 60 ? 7 : 11;
    await w.check();
    w.now += bound * MINUTE - 1;
    await w.check();
    assert.equal(w.comments.length, 0);
    w.now += 1;
    await w.check();
    assert.equal(w.comments.length, 1);
  });
}

test('REQ-01: a failed read leaves every record as it was, also when the stalls have ended meanwhile', async t => {
  const w = world(t);
  w.add('A', { pulls: [1] });
  w.pull(1);
  w.add('V', { agent: QE });
  await w.check();
  const before = w.raw();
  assert.equal(w.records().length, 2);
  w.now += 3 * 60 * MINUTE;

  w.coreDown = true;
  await w.check();
  assert.equal(w.raw(), before, 'Core could not be read');
  w.coreDown = false;

  w.pull(1, null);
  w.step('V', 'dispatch-1-of-V', true);
  w.sourceDown = w.archiveDown = true;
  await w.check();
  assert.equal(w.raw(), before, 'neither the source nor the archive could be read');
  assert.equal(w.comments.length, 0);

  w.sourceDown = w.archiveDown = false;
  await w.check();
  assert.deepEqual([w.records(), w.comments.length], [[], 0]);
});

test('REQ-01: one unreadable verification leaves the records of every verification, and the pull request check still runs', async t => {
  const w = world(t);
  w.add('V', { agent: QE });
  w.add('W', { agent: QE });
  await w.check();
  w.add('A', { pulls: [1] });
  w.pull(1);
  w.move('V', 'done');
  w.archiveDown = true;
  await w.check();
  assert.deepEqual(w.records().map(r => r.workItemId).sort(), ['A', 'V', 'W']);
  assert.ok(w.logs.some(line => /verifications could not be checked \(archive unreadable\)/.test(line)));
});

test('REQ-01: the timer checks both stalls at start-up and every five minutes', async t => {
  const w = world(t);
  t.mock.method(require('./registry'), 'getProjectNames', () => ['acme']);
  w.add('A', { pulls: [1] });
  w.pull(1);
  w.add('V', { agent: QE });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const settled = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  const timer = conflictRecovery.startConflictChecks(w.options);
  t.after(timer.stop);
  await settled();
  assert.deepEqual([w.reads, w.records().length], [1, 2]);
  for (let i = 0; i < 18; i += 1) {
    w.now += 5 * MINUTE;
    t.mock.timers.tick(5 * MINUTE);
    await settled();
  }
  assert.equal(w.reads, 19);
  assert.deepEqual(w.comments.map(c => [c.workItemId, w.minutesOf(c)]), [['A', 60], ['V', 90]]);
});

// ---------------------------------------------------------------------------
// REQ-02 — an open pull request with no build
// ---------------------------------------------------------------------------

// Ten checks over 100 minutes, well past the bound of 60.
async function long(w) {
  await w.check();
  await w.pass(100);
}

test('REQ-02: the pull request of an in-progress item and of an in-review item are each reported once, with the head commit', async t => {
  const w = world(t);
  w.add('A', { status: 'in-progress', pulls: [1] });
  w.add('B', { status: 'in-review', pulls: [2] });
  w.pull(1, { headCommit: 'aaa111' });
  w.pull(2, { headCommit: 'bbb222' });
  await long(w);
  assert.deepEqual(w.comments.map(c => c.workItemId), ['A', 'B']);
  assert.ok(w.comments[0].body.includes(`${url(1)} (head commit aaa111)`));
  assert.ok(w.comments[1].body.includes(`${url(2)} (head commit bbb222)`));
});

const NO_REPORT = {
  'with a status of any state': w => { w.add('A', { pulls: [1] }); w.pull(1, { hasBuild: true }); },
  'that conflicts': w => { w.add('A', { pulls: [1] }); w.hold('A', 'blocker'); w.pull(1, { mergeState: 'conflicting' }); },
  'whose item is done': w => { w.add('A', { pulls: [1] }); w.move('A', 'done'); w.pull(1); },
  'whose item is at needs-clarification': w => { w.add('A', { pulls: [1] }); w.move('A', 'needs-clarification'); w.pull(1); },
  'that no item recorded': w => { w.add('A'); w.pull(1); },
  'whose item is held by a pause': w => { w.add('A', { pulls: [1] }); w.hold('A', 'usage-limit'); w.pull(1); },
};
for (const [name, stage] of Object.entries(NO_REPORT)) {
  test(`REQ-02: a pull request ${name} gets no comment`, async t => {
    const w = world(t);
    stage(w);
    await long(w);
    assert.deepEqual([w.comments, w.records()], [[], []]);
  });
}

test('REQ-02: a hold that is no pause does not stop the report', async t => {
  const w = world(t);
  w.add('A', { pulls: [1] });
  w.hold('A', 'blocker');
  w.pull(1);
  await long(w);
  assert.equal(w.comments.length, 1);
});

for (const [name, pause, resume] of [
  ['a pause that holds the item', w => w.hold('A', 'usage-limit'), w => w.hold('A', null)],
  ['a pause that returned the item to ready', w => w.move('A', 'ready'), w => w.move('A', 'in-progress')],
]) {
  test(`REQ-02: after ${name}, a full bound passes before the report`, async t => {
    const w = world(t);
    w.add('A', { pulls: [1] });
    w.pull(1);
    await w.check();
    await w.pass(55);
    pause(w);
    await w.pass(600);
    resume(w);
    await w.pass(5);
    await w.pass(55);
    assert.equal(w.comments.length, 0);
    await w.pass(5);
    assert.equal(w.comments.length, 1);
  });
}

test('REQ-02: a new head commit starts a new bound', async t => {
  const w = world(t);
  w.add('A', { pulls: [1] });
  w.pull(1);
  await w.check();
  await w.pass(55);
  w.pull(1, { headCommit: 'head-2' });
  await w.pass(5);
  assert.deepEqual(w.keys(), [`pull-request-build:A:${url(1)}@head-2`]);
  await w.pass(55);
  assert.equal(w.comments.length, 0);
  await w.pass(5);
  assert.match(w.comments[0].body, /head commit head-2/);
});

for (const [name, reading] of [['is closed', null], ['conflicts', { mergeState: 'conflicting' }]]) {
  test(`REQ-02: a pull request that ${name} ends its stall`, async t => {
    const w = world(t);
    w.add('A', { pulls: [1] });
    w.hold('A', 'blocker');
    w.pull(1);
    await w.check();
    assert.equal(w.records().length, 1);
    w.pull(1, reading);
    await w.check();
    assert.deepEqual(w.records(), []);
  });
}

for (const [name, reading] of [
  ['whether the pull request conflicts', { mergeState: 'unknown' }],
  ['whether the head commit has a status', { hasBuild: null }],
  ['which commit is the newest', { hasBuild: null, headCommit: 'head-2' }],
]) {
  test(`REQ-02: while the source does not say ${name}, no record is made, changed, reported or deleted`, async t => {
    const w = world(t);
    w.add('A', { pulls: [1] });
    w.pull(1, reading);
    await w.check();
    assert.deepEqual(w.records(), []);
    w.pull(1);
    await w.check();
    const before = w.raw();
    w.pull(1, reading);
    await w.pass(90);
    assert.deepEqual([w.raw(), w.comments.length], [before, 0]);
    w.pull(1);
    await w.check();
    assert.equal(w.comments.length, 1);
  });
}

test('REQ-02: a record ends with its item\'s status also while the source does not say whether the pull request conflicts', async t => {
  const w = world(t);
  w.add('A', { pulls: [1] });
  w.pull(1);
  await w.check();
  w.pull(1, { mergeState: 'unknown' });
  w.move('A', 'ready');
  await w.check();
  assert.deepEqual(w.records(), []);
});

test('REQ-02: a reference that differs only in its spelling matches the pull request', async t => {
  const w = world(t);
  w.add('A', { pulls: [1] });
  w.items.A.artifacts[0].reference = 'https://GitHub.com/Acme/App/pull/1/';
  w.pull(1);
  await long(w);
  assert.equal(w.comments.length, 1);
});

// ---------------------------------------------------------------------------
// REQ-03 — a verification with no verdict
// ---------------------------------------------------------------------------

test('REQ-03: a step that runs and never ends is reported once, with its dispatch time', async t => {
  const w = world(t);
  w.add('V', { agent: QE });
  w.step('V', 'dispatch-1-of-V', false);
  await long(w);
  await w.tenMore();
  assert.equal(w.comments.length, 1);
  assert.ok(w.comments[0].body.includes(new Date(START).toISOString()));
});

test('REQ-03: a dispatch that was never published is reported once', async t => {
  const w = world(t);
  w.add('V', { agent: QE });
  w.dispatch('V', 'unsent', { published: false });
  await long(w);
  await w.tenMore();
  assert.equal(w.comments.length, 1);
});

test('REQ-03: the bound runs from the dispatch, also when the first check comes later', async t => {
  const w = world(t);
  w.add('V', { agent: QE });
  w.now += 85 * MINUTE;
  await w.check();
  assert.equal(w.records()[0].firstSeen, new Date(START).toISOString());
  assert.equal(w.comments.length, 0);
  await w.pass(5);
  assert.equal(w.comments.length, 1);
});

for (const [name, status] of [['with a verdict', 'in-progress'], ['with a verdict that finished the item', 'done'], ['as a failure', 'failed']]) {
  test(`REQ-03: a step that ended ${name} gets no comment`, async t => {
    const w = world(t);
    w.add('V', { agent: QE });
    w.step('V', 'dispatch-1-of-V', true);
    if (status !== 'in-progress') w.move('V', status);
    await long(w);
    assert.deepEqual([w.comments, w.records()], [[], []]);
  });
}

test('REQ-03: a new dispatch of a reported item starts a new bound, and the ended step of the old one does not settle it', async t => {
  const w = world(t);
  w.add('V', { agent: QE });
  await w.check();
  await w.pass(90);
  assert.equal(w.comments.length, 1);
  w.step('V', 'dispatch-1-of-V', true);
  w.dispatch('V', 'dispatch-2-of-V');
  await w.check();
  assert.deepEqual(w.keys(), ['verification:V:dispatch-2-of-V']);
  await w.pass(85);
  assert.equal(w.comments.length, 1);
  await w.pass(5);
  assert.equal(w.comments.length, 2);
});

for (const kind of ['usage-limit', 'blocker']) {
  test(`REQ-03: an item with a hold of kind ${kind} gets no comment, and its record ends`, async t => {
    const w = world(t);
    w.add('V', { agent: QE });
    await w.check();
    assert.equal(w.records().length, 1);
    w.hold('V', kind);
    await long(w);
    assert.deepEqual([w.comments, w.records()], [[], []]);
  });
}

test('REQ-03: a hold that ends with its dispatch during the check does not report the older dispatch', async t => {
  const w = world(t);
  w.add('V', { agent: QE });
  w.hold('V', 'blocker');
  w.now += 300 * MINUTE;
  await w.check();
  // The offer sends the held dispatch after the check's first read, whether
  // that is of the holds or of the item in flight.
  let sent = false;
  const thenSend = read => async (...args) => {
    const value = await read(...args);
    if (!sent) {
      sent = true;
      w.dispatch('V', 'dispatch-2-of-V');
      w.hold('V', null);
    }
    return value;
  };
  t.mock.method(admission, 'readHolds', thenSend(admission.readHolds));
  t.mock.method(canonicalWorkItems, 'getWorkItem', thenSend(canonicalWorkItems.getWorkItem));
  await w.check();
  assert.equal(sent, true);
  assert.deepEqual(w.comments, []);
});

test('REQ-03: a dispatch more than seven days old makes no record and leaves the one it has', async t => {
  const w = world(t);
  w.add('V', { agent: QE });
  w.step('V', 'dispatch-1-of-V', true);
  w.add('W', { agent: QE });
  await w.check();
  const before = w.raw();
  assert.deepEqual(w.keys(), ['verification:W:dispatch-1-of-W']);
  // The publish records have expired.
  for (const id of ['V', 'W']) w.redis.delete(admission.publishClaim(`dispatch-1-of-${id}`));
  w.now += 7 * 24 * 60 * MINUTE + MINUTE;
  await w.check();
  await w.tenMore();
  assert.deepEqual([w.comments, w.raw()], [[], before]);
  w.move('W', 'done');
  await w.check();
  assert.deepEqual(w.records(), []);
});

test('REQ-03: an in-review item with no Quality Engineer work item, and a flight with no latest dispatch, get no comment and hide no other stall', async t => {
  const w = world(t);
  w.add('A', { status: 'in-review', pulls: [1] });
  w.pull(1, { hasBuild: true });
  w.add('V', { agent: QE });
  w.add('W', { agent: QE });
  const key = admission.recordsKey('flights', 'acme');
  const flights = JSON.parse(w.redis.get(key));
  delete flights.V.latestDispatch;
  w.redis.set(key, JSON.stringify(flights));
  await long(w);
  assert.deepEqual(w.commands.map(command => command.workItemId), ['W']);
});

for (const status of ['ready', 'needs-clarification']) {
  test(`REQ-03: an item that returned to ${status} gets no comment, and its record ends`, async t => {
    const w = world(t);
    w.add('V', { agent: QE });
    await w.check();
    assert.equal(w.records().length, 1);
    w.move('V', status);
    await long(w);
    assert.deepEqual([w.comments, w.records()], [[], []]);
  });
}

// ---------------------------------------------------------------------------
// The item is read again before its comment
// ---------------------------------------------------------------------------

const DURING = {
  'finished': w => w.move('A', 'done'),
  'finished and was reopened': w => { w.move('A', 'done'); w.move('A', 'in-progress'); },
  'was held by a pause': w => w.hold('A', 'usage-limit'),
  'moved to needs-clarification': w => w.move('A', 'needs-clarification'),
  'returned to ready': w => w.move('A', 'ready'),
};
const DURING_VERIFICATION = {
  ...DURING,
  'was held by a blocker': w => w.hold('A', 'blocker'),
  'got its verdict': w => w.step('A', 'dispatch-1-of-A', true),
  'got a new dispatch': w => w.dispatch('A', 'dispatch-2-of-A'),
};
for (const [name, stall] of Object.entries(STALLS)) {
  for (const [what, change] of Object.entries(stall.bound === 60 ? DURING : DURING_VERIFICATION)) {
    test(`REQ-01: ${name} whose item ${what} during the check gets no comment, and the next check ends its record`, async t => {
      const w = world(t);
      stall.stage(w);
      await w.check();
      await w.pass(stall.bound - 5);
      const [{ id }] = w.records();
      w.duringCheck(() => change(w), what === 'got its verdict' ? 'getA2ATask' : 'getWorkItem');
      await w.pass(5);
      assert.deepEqual([w.commands, w.records().map(r => r.reported)], [[], [false]]);
      await w.pass(5);
      assert.deepEqual([w.commands, w.records().filter(r => r.id === id)], [[], []]);
    });
  }
}

test('REQ-01: a check whose flight records could not be rebuilt changes no record and posts nothing', async t => {
  const w = world(t);
  w.add('A', { pulls: [1] });
  w.pull(1);
  w.add('V', { agent: QE });
  await w.check();
  const before = w.raw();
  const key = admission.recordsKey('flights', 'acme');
  const flights = w.redis.get(key);
  w.now += 3 * 60 * MINUTE;
  // The flights are lost, and Core fails only while they are rebuilt.
  w.redis.delete(key);
  w.restart();
  t.mock.method(admission, 'listProjectWorkItems', async () => { throw new Error('connect ECONNREFUSED'); });
  await w.check();
  assert.deepEqual([w.raw(), w.commands], [before, []]);
  t.mock.method(admission, 'listProjectWorkItems', async () => []);
  w.redis.set(key, flights);
  await w.check();
  assert.equal(w.comments.length, 2);
});
