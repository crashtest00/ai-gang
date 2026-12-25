'use strict';

// `load` against a stub Core and a stub semantic query interface. The stub Core
// enforces what the real one does for each call the loader makes: the admin's
// session login with its CSRF token for a form post and for the relayed
// assertion calls, and the external API's X-Actor for work items and comments.
// The stub interface answers the identity lookups and records every request, so
// the test can show that no assertion call ever went to Memory.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { loadSet } = require('../evaluation/loader');
const { SET_DIR, startServer, json } = require('./semantic-evaluation-support.test.js');
const { readSet } = require('../evaluation/evalset');

const PASSWORD = 'a-password-that-must-never-be-printed';
const set = readSet(SET_DIR);
const servers = [];
after(async () => { for (const s of servers) await s.close(); });

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').filter(Boolean).map(c => c.trim().split('=')));
}

function multipart(body, type) {
  const boundary = /boundary=(.+)$/.exec(type)[1];
  const fields = {};
  for (const part of body.toString('utf8').split(`--${boundary}`)) {
    const head = /name="([^"]+)"(?:; filename="([^"]*)")?\r\n(?:Content-Type: [^\r\n]+\r\n)?\r\n/.exec(part);
    if (head) fields[head[1]] = part.slice(head.index + head[0].length).replace(/\r\n$/, '');
  }
  return fields;
}

// refuseEntries: how many assertion entries are refused as "not followed yet"
// before one is accepted. events: a shared timeline.
async function stubCore({ events, refuseEntries = 0, password = PASSWORD } = {}) {
  const state = { artifacts: [], types: {}, workItems: new Map(), relays: [], forms: [], metadata: [], comments: 0, nextAssertion: 100 };
  let refused = 0;
  const server = await startServer((req, body, res) => {
    const url = new URL(req.url, 'http://core');
    const p = url.pathname;
    const jar = cookies(req);
    const authed = jar.sessionid === 'session-value';
    const csrfOk = req.headers['x-csrftoken'] === 'token-value' && jar.csrftoken === 'token-value';
    if (req.method === 'GET' && p === '/django-admin/login/') {
      res.writeHead(200, { 'Set-Cookie': ['csrftoken=token-value; Path=/'] });
      return res.end('<form>');
    }
    if (req.method === 'POST' && p === '/django-admin/login/') {
      const form = new URLSearchParams(body.toString());
      if (form.get('password') !== password || form.get('csrfmiddlewaretoken') !== 'token-value') { res.writeHead(200); return res.end('login again'); }
      res.writeHead(302, { 'Set-Cookie': ['sessionid=session-value; Path=/'], Location: '/django-admin/' });
      return res.end();
    }
    if (p.startsWith('/admin/work-items')) { // csrf-exempt external API, identified by X-Actor
      if (!req.headers['x-actor']) return json(res, 400, { error: 'no actor' });
      const parts = p.split('/');
      if (parts.length === 3) {
        const input = JSON.parse(body.toString());
        state.workItems.set(input.id, { input, comments: [], artifacts: [] });
        return json(res, 201, { id: input.id });
      }
      const item = state.workItems.get(parts[3]);
      const comment = { id: crypto.randomUUID(), author: req.headers['x-actor'], body: JSON.parse(body.toString()).body };
      item.comments.push(comment);
      return json(res, 201, comment);
    }
    if (!authed) return json(res, 401, { error: 'authentication required' });
    if (req.method === 'GET' && p === '/artifacts') return json(res, 200, { artifacts: state.artifacts.map(id => ({ id })), hasMore: false, nextCursor: null });
    if (req.method === 'GET' && p.startsWith('/work-items/')) {
      const item = state.workItems.get(p.split('/')[2]);
      return json(res, 200, { id: p.split('/')[2], comments: item.comments, artifacts: item.artifacts });
    }
    if (req.method === 'POST' && !csrfOk && !/^multipart|^application\/x-www-form/.test(req.headers['content-type'] || '')) {
      return json(res, 403, { error: 'csrf' });
    }
    if (p === '/django-admin/artifacts/artifact/add/') {
      const fields = multipart(body, req.headers['content-type']);
      if (fields.csrfmiddlewaretoken !== 'token-value') { res.writeHead(403); return res.end(); }
      const id = crypto.randomUUID();
      state.artifacts.push(id);
      state.forms.push({ kind: 'upload', id, name: fields.original_filename, content: fields.file });
      res.writeHead(302, { Location: '/django-admin/artifacts/artifact/' });
      return res.end();
    }
    if (/^\/artifacts\/[^/]+\/metadata$/.test(p)) {
      state.metadata.push({ id: p.split('/')[2], body: JSON.parse(body.toString()), csrf: csrfOk });
      return json(res, 200, {});
    }
    if (p === '/django-admin/workitems/workitemartifact/add/') {
      const form = new URLSearchParams(body.toString());
      if (form.get('csrfmiddlewaretoken') !== 'token-value') { res.writeHead(403); return res.end(); }
      const item = state.workItems.get(form.get('work_item'));
      item.artifacts.push({ id: crypto.randomUUID(), artifact_type: form.get('artifact_type'), reference: form.get('reference').replace(/\/+$/, '') });
      state.forms.push({ kind: 'delivery', type: form.get('artifact_type') });
      res.writeHead(302, { Location: '/django-admin/workitems/workitemartifact/' });
      return res.end();
    }
    if (/^\/assertions(\/\d+\/(promote|reject))?$/.test(p) && req.method === 'POST') {
      if (!csrfOk) return json(res, 403, { error: 'csrf' });
      const sent = { path: p, body: JSON.parse(body.toString()), cookie: jar.sessionid };
      events.push(`relay:${p.split('/').slice(-1)[0] === 'assertions' ? 'enter' : p.split('/').slice(-1)[0]}`);
      if (p === '/assertions' && refused < refuseEntries) { refused += 1; return json(res, 422, { error: 'evidence-unresolved', message: 'not yet' }); }
      state.relays.push(sent);
      if (p === '/assertions') return json(res, 201, { id: state.nextAssertion++ });
      return json(res, 200, { state: p.endsWith('promote') ? 'promoted' : 'rejected' });
    }
    return json(res, 404, { error: `no route ${req.method} ${p}` });
  });
  servers.push(server);
  return { server, state };
}

// answersAfter: polls of an identity that find nothing before it is known.
async function stubSemantics({ answersAfter = 0, never = [] } = {}) {
  const polls = new Map();
  const server = await startServer((req, body, res) => {
    const identity = JSON.parse(/aig:identity (".*") \}/.exec(body.toString())[1]);
    polls.set(identity, (polls.get(identity) || 0) + 1);
    const known = !never.includes(identity) && polls.get(identity) > answersAfter;
    return json(res, 200, { head: { vars: ['node'] }, results: { bindings: known ? [{ node: { type: 'uri', value: `urn:vertair:entity:${identity}` } }] : [] } });
  });
  servers.push(server);
  return server;
}

function options(core, semantics, events, extra = {}) {
  return {
    setDir: SET_DIR, coreUrl: core.url, semanticsUrl: semantics.url, project: 'evalset', user: 'v72eval', password: PASSWORD,
    freshnessSeconds: 60, settleSeconds: 600, sleep: async s => { events.push(`sleep:${s}`); }, log: line => events.push(`log:${line}`), ...extra,
  };
}

test('the corpus is written through Core and the assertions through Core\'s relay, as a logged-in person', async () => {
  const events = [];
  const { server: core, state } = await stubCore({ events });
  const semantics = await stubSemantics();
  const map = await loadSet(options(core, semantics, events));

  // documents: every project document, byte for byte, typed as the manifest says
  const uploads = state.forms.filter(f => f.kind === 'upload');
  const projectDocs = set.documents.filter(d => d.scope === 'project');
  assert.equal(uploads.length, projectDocs.length);
  for (const doc of projectDocs) {
    const upload = uploads.find(u => u.name === doc.original_filename);
    assert.equal(upload.content, doc.text, doc.key);
    assert.equal(map.documents[doc.key], upload.id);
  }
  assert.deepEqual(state.metadata.map(m => m.body.type).sort(), projectDocs.filter(d => d.document_type).map(d => d.document_type).sort());
  assert.ok(state.metadata.every(m => m.csrf), 'the metadata call carries the session and the CSRF token');
  // Governing PRD Link REQ-08: the PRD is typed first, and each of the seven
  // specifications is typed with its id; no other document carries one.
  assert.deepEqual(state.metadata[0], { id: map.documents['product-requirements'], body: { type: 'Major-version PRD' }, csrf: true });
  const specifications = projectDocs.filter(d => d.document_type === 'Feature Specification');
  assert.equal(specifications.length, 7);
  for (const doc of specifications) {
    assert.deepEqual(state.metadata.find(m => m.id === map.documents[doc.key]).body,
      { type: 'Feature Specification', governingPrd: map.documents['product-requirements'] }, doc.key);
  }
  assert.equal(state.metadata.filter(m => 'governingPrd' in m.body).length, 7);
  assert.deepEqual(map.platformDocuments, ['sampling-temperature'], 'the platform document goes through the platform path, not Core');

  // work items, with the link to their requirement, their comments and delivery artifacts
  assert.equal(state.workItems.size, set.records.work_items.length);
  const wi01 = set.records.work_items[0];
  const created = state.workItems.get(map.records['wi-01']).input;
  assert.deepEqual(created.specificationLink, { artifactId: map.documents['yard-appointments'], requirementId: 'REQ-04' });
  assert.equal(created.project, 'evalset');
  assert.equal(created.displayName, wi01.display_name);
  assert.equal(created.status, 'proposed');
  assert.deepEqual(created.storyDetail, { acceptanceCriteria: wi01.acceptance_criteria });
  const c01 = set.records.comments[0];
  assert.equal(state.workItems.get(map.records['wi-01']).comments.find(c => c.body === c01.body).author, c01.author);
  assert.equal(state.forms.filter(f => f.kind === 'delivery').length, set.records.delivery_artifacts.length);
  assert.equal(Object.keys(map.records).length, 30 + 38 + 14);

  // assertions: only through Core's routes, with the session
  assert.equal(state.relays.length, 8 + 5 + 1);
  assert.ok(state.relays.every(r => r.cookie === 'session-value'));
  const entered = state.relays.filter(r => r.path === '/assertions');
  assert.equal(state.relays.filter(r => r.path.endsWith('/promote')).length, 5);
  const rejection = state.relays.find(r => r.path.endsWith('/reject'));
  assert.equal(rejection.body.reason, set.assertions.find(a => a.state === 'rejected').reason);
  assert.equal(map.assertions['as-06'], Number(rejection.path.split('/')[2]));
  assert.ok(semantics.seen.every(r => r.url === '/sparql' && r.method === 'POST'), 'Memory is only read, never written');

  // what each assertion names
  const as01 = entered[0].body;
  assert.deepEqual(as01.about, ['urn:vertair:entity:FEATURE-FIXTURE#REQ-04', 'urn:vertair:entity:BRIEF-COLDLINE-2#§1.1']);
  assert.deepEqual(as01.evidence, [{ artifactId: map.documents['release-2-brief'], lineStart: 15, lineEnd: 15 }]);
  const as03 = entered[2].body;
  assert.deepEqual(as03.about, [`urn:vertair:work-item:${map.records['wi-03']}`]);
  const as05 = entered[4].body;
  assert.equal(as05.about[0], 'urn:vertair:pull-request:https://git.example.com/coldline/warehouse/pull/212');
  assert.deepEqual(as05.evidence, [{ owner: 'core', recordClass: 'work_item', recordId: map.records['wi-06'],
    recordField: `comments[${map.records['c-06']}].body` }]);
  assert.equal(entered[7].body.about[0], `urn:vertair:work-item:${map.records['wi-10']}`);

  // the freshness wait comes before any assertion and after the last decision
  const timeline = events.filter(e => e.startsWith('sleep:') || e.startsWith('relay:'));
  assert.equal(timeline[0], 'sleep:60');
  assert.equal(timeline[timeline.length - 1], 'sleep:60');
  assert.ok(timeline.indexOf('relay:enter') > 0);
  assert.equal(map.set.digest.length, 64);
  assert.ok(events.every(e => !e.includes(PASSWORD)), 'the password is never logged');
});

test('an entity or evidence the layer has not followed yet is polled for, up to the settle bound', async () => {
  const events = [];
  const { server: core, state } = await stubCore({ events, refuseEntries: 2 });
  const semantics = await stubSemantics({ answersAfter: 2 });
  await loadSet(options(core, semantics, events));
  assert.equal(state.relays.filter(r => r.path === '/assertions').length, 8, 'refused attempts are not counted as entries');
  const waits = events.filter(e => e === 'sleep:10').length;
  assert.ok(waits >= 4, `polled with the poll interval, saw ${waits}`);

  const stuck = [];
  const { server: core2 } = await stubCore({ events: stuck });
  const never = await stubSemantics({ never: ['FEATURE-FIXTURE#REQ-04'] });
  await assert.rejects(loadSet(options(core2, never, stuck, { settleSeconds: 30 })), /identity FEATURE-FIXTURE#REQ-04: HTTP 404.*still not followed after 30 s/);
});

test('a login Core refuses stops the load before anything is written, and never prints the password', async () => {
  const events = [];
  const { server: core, state } = await stubCore({ events, password: 'something-else' });
  const semantics = await stubSemantics();
  await assert.rejects(loadSet(options(core, semantics, events)), err => {
    assert.match(err.message, /did not log v72eval in/);
    assert.ok(!err.message.includes(PASSWORD));
    return true;
  });
  assert.equal(state.forms.length, 0);
  assert.equal(state.workItems.size, 0);
});

// Governing PRD Link REQ-08. The recorded digests admit one set only, so another
// set's documents reach the loader through the reader it calls.
async function loadWithDocuments(documents, opts) {
  const evalset = require('../evaluation/evalset');
  const path = require.resolve('../evaluation/loader');
  const { readSet: real } = evalset;
  const cached = require.cache[path];
  delete require.cache[path];
  evalset.readSet = dir => ({ ...real(dir), documents });
  try {
    return await require('../evaluation/loader').loadSet(opts);
  } finally {
    evalset.readSet = real;
    require.cache[path] = cached;
  }
}

test('a set whose Feature Specifications have no PRD, or more than one, stops the load before anything is written', async () => {
  const prd = set.documents.find(d => d.document_type === 'Major-version PRD');
  for (const [documents, count] of [
    [set.documents.filter(d => d !== prd), 0],
    [[...set.documents, { ...prd, key: 'second-prd' }], 2],
  ]) {
    const events = [];
    const { server: core, state } = await stubCore({ events });
    const semantics = await stubSemantics();
    await assert.rejects(loadWithDocuments(documents, options(core, semantics, events)),
      new RegExp(`holds Feature Specifications and ${count} documents of type "Major-version PRD", expected exactly one`));
    assert.equal(state.artifacts.length + state.metadata.length + state.workItems.size, 0);
  }
});

test('the PRD is typed before the specifications wherever the set lists it', async () => {
  const events = [];
  const { server: core, state } = await stubCore({ events });
  const map = await loadWithDocuments([...set.documents].reverse(), options(core, await stubSemantics(), events));
  assert.deepEqual(state.metadata[0], { id: map.documents['product-requirements'], body: { type: 'Major-version PRD' }, csrf: true });
  assert.equal(state.metadata.filter(m => m.body.governingPrd === map.documents['product-requirements']).length, 7);
});
