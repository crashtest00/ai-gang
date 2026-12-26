'use strict';

// The world of the tests of pull request verifications and of what follows from
// a verdict: verifications.test.js, rework.test.js and storyChecks.test.js. Core and the change
// request source are HTTP servers. Core applies the commands that reach its
// stream, and its events reach the dispatch consumer. Redis is a Map that
// outlives a restart.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { FIXTURE_TABLES, useAgentDocs } = require('./agentDocs');
const AGENT_DOCS = useAgentDocs({ tables: { ...FIXTURE_TABLES, tools: { ...FIXTURE_TABLES.tools, 'qe-report': [] } } });
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'scrummaster-verifications-'));
const PROJECT = 'acme';
const QE = 'quality-engineer-agent';
process.env.PROJECTS_CONFIG_PATH = path.join(ROOT, 'projects.json');
process.env.PROJECTS_BASE_PATH = ROOT;
process.env.MEMORY_API_URL = '';
fs.writeFileSync(process.env.PROJECTS_CONFIG_PATH, JSON.stringify({ projects: [{ name: PROJECT, agents: ['backend-agent', QE] }] }));
fs.mkdirSync(path.join(ROOT, PROJECT, 'src', '.git'), { recursive: true });
fs.writeFileSync(path.join(ROOT, PROJECT, 'src', '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/Acme/App.git\n');

const axios = require('axios');
const redis = require('../../src/redis');
const registry = require('../../src/registry');
const { fromStreamFields } = require('../../src/envelope');
const handlers = require('../../src/handlers');
const taskStore = require('../../src/a2a/taskStore');
const admission = require('../../src/admission');
const conflictRecovery = require('../../src/conflictRecovery');
const { handleWorkItemEventEnvelope, handleBlockedClearedSideEffect, offerHeldWork, _resetOffers } = require('../../src/dispatchConsumer');
const { buildArtifact, buildMessage, buildTextPart } = require('../../src/a2a/parts');
const { _dispatchGatewayOperation: dispatchGatewayOperation, _handleA2ASubmission: handleA2ASubmission } = require('../../src/gateway');

const MINUTE = 60 * 1000;
const url = n => `https://github.com/acme/app/pull/${n}`;
const sha = n => String(n).repeat(40).slice(0, 40);
const CRITERIA = '1. An unknown id answers 404.\n   - also for `<b>` ids\n2. The list is sorted.';
const FULL_DETAIL = criteria => ({ behavior: 'b', acceptance_criteria: criteria, constraints: 'c', edge_cases: 'e', out_of_scope: 'o' });

// ---------------------------------------------------------------------------
// The two servers
// ---------------------------------------------------------------------------

let w = null;
// The world of the running test, for the test files.
const current = new Proxy({}, {
  get: (_, name) => w[name],
  set: (_, name, value) => { w[name] = value; return true; },
});

// The clock of the world, which a check moves on.
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length > 0 ? args : [Date.now()])); }
  static now() { return RealDate.now() + (w ? w.offset : 0); }
};

const servers = [];
async function serve(answer) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const [status, body] = answer(new URL(req.url, 'http://stand-in'), raw && JSON.parse(raw));
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  // `npm test` also runs this file by itself, with no test that would end it.
  server.unref();
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

function core(address) {
  if (w.coreDown) return [503, {}];
  const parts = address.pathname.split('/').slice(1).map(decodeURIComponent);
  if (parts[2] === 'parked-items') {
    return [200, Object.entries(w.parking).map(([workItemId, { parked, lastCleared }]) => ({ workItemId, parked, lastCleared }))];
  }
  if (parts[2] === 'newest-beta-deployment') return w.beta === undefined ? [404, {}] : [200, w.beta];
  if (parts[0] === 'projects') return [200, { project: PROJECT, mode: w.mode, jiraProjectKey: null }];
  if (parts[0] === 'a2a') {
    const id = parts[2];
    if (w.unreadableTasks.has(id)) return [500, {}];
    return w.archive[id] ? [200, { taskId: id, messages: w.archive[id], steps: w.steps[id] || [], values: w.values[id] || {} }] : [404, {}];
  }
  if (parts[1]) return w.items[parts[1]] ? [200, w.items[parts[1]]] : [404, {}];
  const row = ({ history, links, comments, artifacts, storyDetail, ...plain }) => plain;
  let items = Object.values(w.items);
  if (address.searchParams.has('parentId')) items = items.filter(item => item.parent_id === address.searchParams.get('parentId'));
  const reference = address.searchParams.get('pullRequest');
  if (reference) {
    if (reference === w.unlistedReference) return [500, {}];
    const at = item => (item.artifacts.find(a => a.reference === reference) || {}).created_at;
    items = items.filter(at).sort((a, b) => at(a).localeCompare(at(b)));
  }
  return [200, items.map(row)];
}

function source(address, body) {
  if (body) {
    w.listRequests += 1;
    if (w.sourceDown || w.listDown) return [502, {}];
    const shown = Object.entries(w.pulls).filter(([, pull]) => pull.state === 'open' && pull.base === 'dev');
    const answer = [200, { data: { repository: {
      pullRequests: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: shown.map(([n, pull]) => ({ url: url(n), headRefOid: pull.head, mergeable: 'MERGEABLE' })),
      },
      ref: { target: { oid: sha('d') } },
    } } }];
    if (w.afterList) w.afterList();
    return answer;
  }
  const n = address.pathname.split('/').at(-1);
  w.pullRequests.push(address.pathname);
  if (w.sourceDown) return [502, {}];
  const pull = w.pulls[n];
  return pull ? [200, { state: pull.state, merged: Boolean(pull.merged), base: { ref: pull.base }, head: { sha: pull.head } }] : [404, {}];
}

let sourceUrl;
test.before(async () => {
  process.env.WORKITEM_SERVICE_URL = await serve(core);
  sourceUrl = await serve(source);
  // The binding's address is a constant, so its requests are led here.
  axios.interceptors.request.use(config => ({ ...config, url: config.url.replace('https://api.github.com', sourceUrl) }));
});
test.after(() => {
  for (const server of servers) server.close();
  for (const dir of [AGENT_DOCS, ROOT]) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------

// The project's enabled agents, as a restart after a change would load them.
const enable = agents => { registry.getProject(PROJECT).agents = agents; };

let ids = 0;
const nextId = kind => { ids += 1; return `${kind}-${ids}`; };

function world(t) {
  t.mock.reset();
  enable(['backend-agent', QE]);
  // One token for each world: a rate limit is remembered by token.
  fs.writeFileSync(path.join(ROOT, PROJECT, '.env'), `GH_TOKEN=${nextId('stand-in')}\n`);
  w = {
    items: {}, archive: {}, steps: {}, values: {}, events: [], held: [], sent: [], commands: [], rejected: [], logs: [], mode: 'local', parking: {},
    // The project's newest Beta deployment record. Null is none, and undefined
    // is a Core that does not know the read.
    beta: { deployedSha: sha('b'), buildIdentifier: 'build-1', betaUrl: 'https://beta.acme.test', recordedAt: '2026-01-01T00:00:00Z' },
    // `expiry` holds, by key, when a key that was given a lifetime lapses.
    redis: new Map(), expiry: new Map(), pulls: {}, pullRequests: [], listRequests: 0, unreadableTasks: new Set(),
    // The clock never goes back, also from one world to the next.
    offset: w ? w.offset : 0,
  };
  // Each time that is stamped lies after everything stamped before it.
  const tick = () => { const from = Date.now(); while (Date.now() === from); return Date.now(); };
  const now = () => { const at = tick(); tick(); return new Date(at).toISOString(); };

  w.add = (id, { status = 'in-progress', criteria = CRITERIA, ...over } = {}) => {
    w.items[id] = {
      id, project: PROJECT, type: 'story', status: 'proposed', baseline: 'proposed', external_key: null, parent_id: null,
      display_name: `Item ${id}`, description: '', comments: [], links: [], artifacts: [], assignee_agent_id: 'backend-agent', assignee_user: null,
      storyDetail: criteria === null ? null : FULL_DETAIL(criteria), writes_files: [`src/${id}/`], writes_services: null, history: [], created_at: now(), ...over,
    };
    w.move(id, status);
  };
  w.move = (id, status, actor = 'a-person') => {
    const item = w.items[id];
    if (item.status === status) return;
    // Core clears a marker for these moves (Verdict Check and Rework REQ-08).
    const isPerson = actor === 'a-person';
    if (['done', 'cancelled'].includes(status)) clear(id, status, actor);
    else if (status === 'in-review' && (w.parked(id) || {}).cause === 'story-check') clear(id, status, actor);
    else if (item.status === 'needs-clarification' && isPerson) clear(id, 'moved', actor);
    item.history.push({ id: nextId('row'), field: 'status', old_value: item.status, new_value: status, actor, occurred_at: now() });
    Object.assign(item, { status, baseline: status });
    w.events.push({ eventType: 'work_item.status_changed', id });
  };
  w.records_pr = (id, n) => w.items[id].artifacts.push({ artifact_type: 'pull_request', reference: url(n), created_at: now() });
  w.pull = (n, head = sha(n), over = {}) => { w.pulls[n] = { state: 'open', base: 'dev', head, ...over }; };

  // Core's markers, as services/core/workitems/parking.py keeps them.
  const clear = (id, how, actor) => {
    const parking = w.parking[id];
    if (!parking || !parking.parked) return false;
    parking.lastCleared = { at: now(), how, actor };
    parking.parked = null;
    return true;
  };
  const park = (item, payload) => {
    const parking = w.parking[item.id] = w.parking[item.id] || { parked: null, lastCleared: null, keys: [], movedAt: null };
    if (parking.keys.includes(payload.causeKey) || ['done', 'cancelled'].includes(item.status)) return;
    parking.keys.push(payload.causeKey);
    const moved = Boolean(parking.parked) && parking.moved;
    parking.parked = { cause: payload.cause, causeKey: payload.causeKey, reason: payload.reason, parkedAt: now(), verificationId: payload.verificationId, pullRequest: payload.pullRequest };
    item.comments.push({ author: 'system', body: payload.comment, source_message_id: `park:${payload.causeKey}`, created_at: now() });
    parking.moved = moved || Boolean(payload.newStatus && item.status !== payload.newStatus);
    if (payload.newStatus) w.move(item.id, payload.newStatus, payload.actor);
  };
  const unpark = (item, payload) => {
    if (!clear(item.id, payload.why, payload.actor)) return;
    const { moved } = w.parking[item.id];
    if (moved && payload.newStatus && item.status === 'needs-clarification') w.move(item.id, payload.newStatus, payload.actor);
  };
  // A person's Resume in Core.
  w.resume = (id, note = 'try again', actor = 'a-person') => {
    const { cause, verificationId, pullRequest } = w.parking[id].parked;
    clear(id, 'resumed', actor);
    if (cause === 'no-verdict') return w.move(verificationId, 'ready', actor);
    w.items[id].comments.push({ author: 'system', body: `${actor} resumed this item. Its open pull request is ${pullRequest}. ${note}`, created_at: now() });
    return w.move(id, 'ready', actor);
  };
  w.parked = id => (w.parking[id] && w.parking[id].parked) || null;

  // Core, applying one command. A refused one leaves a comment, as Core does.
  const apply = payload => {
    const refuse = why => { w.rejected.push(`${payload.command}: ${why}`); };
    // `w.refuses(payload)` names why Core refuses a command it would apply.
    const refused = w.refuses && w.refuses(payload);
    if (refused) return refuse(refused);
    if (payload.command === 'create') {
      const { input } = payload;
      if (w.items[input.id]) return refuse('exists');
      const detail = input.storyDetail;
      if (input.type === 'story') for (const name of ['behavior', 'acceptanceCriteria', 'constraints', 'edgeCases', 'outOfScope']) if (!detail[name]) refuse(`no ${name}`);
      w.items[input.id] = {
        id: input.id, project: input.project, type: input.type, status: input.status, baseline: input.status, external_key: null, parent_id: input.parentId || null,
        display_name: input.displayName, description: input.description, comments: [], links: [], artifacts: [], assignee_agent_id: input.assigneeAgentId,
        assignee_user: null, writes_files: null, writes_services: null, created_at: now(),
        history: [{ id: nextId('row'), field: 'status', old_value: null, new_value: input.status, actor: payload.actor, occurred_at: now() }],
        storyDetail: detail ? { behavior: detail.behavior, acceptance_criteria: detail.acceptanceCriteria, constraints: detail.constraints, edge_cases: detail.edgeCases, out_of_scope: detail.outOfScope } : null,
      };
      return w.events.push({ eventType: 'work_item.created', id: input.id });
    }
    if (payload.command === 'recordA2AVerdict') return undefined;
    const item = w.items[payload.workItemId || payload.fromWorkItemId];
    if (!item) return refuse('no such item');
    if (payload.command === 'transitionStatus') {
      if (payload.expectedStatus && payload.expectedStatus !== item.status) return refuse(`expected ${payload.expectedStatus}, is ${item.status}`);
      return w.move(item.id, payload.status, payload.actor);
    }
    if (payload.command === 'park') return park(item, payload);
    if (payload.command === 'unpark') return unpark(item, payload);
    if (payload.command === 'createLink') {
      const link = { link_type: payload.linkType, from_work_item_id: payload.fromWorkItemId, to_work_item_id: payload.toWorkItemId };
      for (const end of [item, w.items[payload.toWorkItemId]]) end.links.push(link);
    } else if (payload.command === 'attachArtifact') {
      if (!item.artifacts.some(a => a.reference === payload.reference)) item.artifacts.push({ artifact_type: 'pull_request', reference: payload.reference, created_at: now() });
    } else if (payload.command === 'appendComment' && !(payload.sourceMessageId && item.comments.some(c => c.source_message_id === payload.sourceMessageId))) {
      item.comments.push({ author: payload.author, body: payload.body, source_message_id: payload.sourceMessageId, created_at: now() });
    }
  };
  w.applyCommands = () => { w.coreLags = false; for (const payload of w.held.splice(0)) apply(payload); };

  const alive = () => { if (w.stopped) throw new Error('this process has stopped'); };
  // What reaches a stream: a command for Core, or a dispatch for a runtime.
  const publish = envelope => {
    if (envelope.kind === 'work_item_command') {
      w.commands.push(envelope.payload);
      if (w.coreLags) w.held.push(envelope.payload);
      else apply(envelope.payload);
      if (w.stopAfter && w.stopAfter(envelope.payload)) w.stopped = true;
      return;
    }
    const message = envelope.payload;
    w.sent.push({ id: message.taskId, prompt: message.parts[0].text, envelopeId: envelope.messageId });
    (w.archive[message.taskId] = w.archive[message.taskId] || []).push({ messageId: message.messageId, direction: 'dispatch', timestamp: now(), metadata: message.metadata, message, envelope });
  };
  const client = {
    async set(key, value, opts = {}) {
      alive();
      if (opts.NX && w.redis.has(key)) return null;
      w.redis.set(key, value);
      return 'OK';
    },
    async get(key) { alive(); return w.redis.has(key) ? w.redis.get(key) : null; },
    async del(key) { alive(); w.redis.delete(key); },
    async sMembers() { alive(); return []; },
    async xRange() { alive(); return []; },
    async xAdd(stream, id, fields) { alive(); publish(fromStreamFields(fields)); return '1-0'; },
    async eval(script, { keys: [, idemKey], arguments: [messageId, ttlSeconds, ...pairs] }) {
      alive();
      if (w.expiry.has(idemKey) && w.expiry.get(idemKey) <= Date.now()) w.redis.delete(idemKey);
      if (w.redis.has(idemKey)) return null;
      w.redis.set(idemKey, messageId);
      w.expiry.set(idemKey, Date.now() + Number(ttlSeconds) * 1000);
      publish(fromStreamFields({ [pairs[0]]: pairs[1] }));
      return '1-0';
    },
  };
  t.mock.method(redis, 'getClient', () => client);
  t.mock.method(redis, 'acquireOnce', async key => { alive(); if (w.redis.has(key)) return false; w.redis.set(key, '1'); return true; });
  t.mock.method(redis, 'releaseOnce', async key => { w.redis.delete(key); });
  t.mock.method(handlers, 'findBlockedMarker', async () => null);
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => { w.logs.push(args.join(' ')); });

  // Core's events reach the dispatch consumer, until none is left.
  w.settle = async () => {
    while (w.events.length > 0) {
      const { eventType, id, data = { id }, messageId = nextId('event'), createdAt } = w.events.shift();
      await handleWorkItemEventEnvelope({ messageId, createdAt, payload: { eventType, workItemId: id, data } }, PROJECT);
    }
  };
  w.check = async (after = 0) => {
    w.offset += after;
    await conflictRecovery.checkProject(PROJECT);
    if (!w.stopped) await w.settle();
  };
  // Core's event for a delivery of a story. Core writes it with the delivery,
  // and `w.events.push(due)` delivers it again.
  w.due = (storyId, checkId = crypto.randomUUID()) => {
    const due = { eventType: 'work_item.story_check_due', id: storyId, messageId: checkId, createdAt: now(), data: { workItemId: storyId, checkId } };
    w.events.push(due);
    return due;
  };
  w.checks = async n => { for (let i = 0; i < n; i += 1) await w.check(); };
  w.restart = () => {
    w.stopped = false;
    w.stopAfter = null;
    admission._reset();
    taskStore._reset();
    _resetOffers();
    admission.requireRebuild(PROJECT);
  };
  w.restart();

  // A runtime's turn of the item's newest dispatch.
  w.startTurn = id => {
    const { messageId } = w.archive[id].at(-1).envelope;
    (w.steps[id] = w.steps[id] || []).push({ id: nextId('step'), session: messageId, messageId, startedAt: now(), endedAt: null });
  };
  w.endTurn = id => { w.steps[id].at(-1).endedAt = now(); };
  w.verdict = (id, value = 'pass', report = null) => {
    w.values[id] = { 'qe-verdict': { value, recordedAt: now() }, ...(report ? { 'qe-report': { value: report, recordedAt: now() } } : {}) };
  };
  w.report = async (id, status = 'completed', reason = 'no verdict was given') => {
    const report = {
      kind: 'task_status', project: PROJECT, messageId: nextId('report'), taskId: id, contextId: 'ctx', correlationId: w.sentTo(id).at(-1).envelopeId,
      payload: { status, ticket_key: id, agent_name: QE, ...(status === 'failed' ? { reason } : {}) },
    };
    await dispatchGatewayOperation(report, PROJECT);
    await w.settle();
    return report;
  };
  // A verifier's turn that ends with this verdict, or fails with none.
  w.turn = async (id, value, report) => {
    w.startTurn(id);
    if (value) w.verdict(id, value, report);
    w.endTurn(id);
    return w.report(id, value ? 'completed' : 'failed');
  };

  w.sentTo = id => w.sent.filter(message => message.id === id);
  w.verifications = () => Object.values(w.items).filter(item => item.assignee_agent_id === QE);
  w.states = () => w.verifications().map(item => item.status);
  w.comments = (id, pattern = /./) => w.items[id].comments.filter(c => pattern.test(c.body)).map(c => c.body);
  w.made = (command, id) => w.commands.filter(c => c.command === command && (!id || c.workItemId === id)).length;
  return w;
}

// The item's agent reports its pull request `n` with a `completed` submission.
function submission(id, n, summary) {
  const { messageId: referenceMessageId } = w.archive[id].at(-1);
  const { contextId } = taskStore.getTaskById(id) || w.archive[id].at(-1).envelope.payload;
  return {
    schemaVersion: '1', messageId: nextId('msg'), kind: 'gateway_operation', project: PROJECT, taskId: id, contextId, createdAt: new Date().toISOString(),
    payload: {
      state: 'completed',
      message: buildMessage({ messageId: nextId('msg'), taskId: id, contextId, role: 'agent', parts: [buildTextPart('done')], referenceMessageId }),
      artifacts: [buildArtifact({
        artifactId: nextId('pr'), taskId: id, name: 'pull-request',
        parts: [{ kind: 'file', file: { name: 'pull-request', mimeType: 'text/uri-list', uri: url(n) } }, ...(summary ? [buildTextPart(summary)] : [])],
      })],
    },
  };
}
// Item `id` in the hands of its builder: dispatched, its turn running.
async function building(id = 'A', fields = {}) {
  w.add(id, { status: 'ready', ...fields });
  await w.settle();
  assert.equal(w.sentTo(id).length, 1);
  w.startTurn(id);
}
async function reports(id = 'A', n = 1, summary) {
  const report = submission(id, n, summary);
  await handleA2ASubmission(report, PROJECT);
  await w.settle();
  return report;
}
// Item `id` back in the hands of its builder, for one more turn.
async function again(id = 'A') {
  w.move(id, 'ready');
  await w.settle();
  w.startTurn(id);
}
// ... which has reported pull request 1, so its verification is dispatched.
async function verifying(t, fields) {
  world(t);
  await building('A', fields);
  w.pull(1);
  await reports();
  w.endTurn('A');
  const [verification] = w.verifications();
  assert.equal(verification.status, 'in-progress');
  return verification.id;
}
// Nothing that Core would refuse was sent, in any of these cases.
const accepted = () => assert.deepEqual(w.rejected, []);
const pinOf = prompt => (/^Pin: (.*)$/m.exec(prompt) || [])[1];

module.exports = {
  w: current, world, enable, nextId, submission, building, reports, again, verifying, accepted, pinOf,
  PROJECT, QE, ROOT, MINUTE, CRITERIA, FULL_DETAIL, url, sha,
};
