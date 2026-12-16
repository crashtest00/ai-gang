'use strict';

// Shared stubs for the semantic-evaluation tests: tiny HTTP servers standing in
// for memory-api, Core and the semantic query interface, and a builder for the
// answers a memory-api with known coverage would give for the real, frozen set.
// Nothing here talks to a real deployment.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const { readSet } = require('../evaluation/evalset');

const SET_DIR = path.join(__dirname, '..', '..', 'memory', 'tests', 'fixtures', 'semantic_evalset');

function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

// handler(req, body Buffer, res) -> void. Returns { url, close, seen }.
async function startServer(handler) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: body.toString('utf8') });
    handler(req, body, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`, seen,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }),
  };
}

function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(value));
}

// Deployment ids for every key of the set, as `load` would have recorded them.
function fakeMap() {
  const set = readSet(SET_DIR);
  const map = { format: 'semantic-evaluation-map/1', documents: {}, records: {}, assertions: {}, platformDocuments: ['sampling-temperature'] };
  set.documents.filter(d => d.scope !== 'platform').forEach((d, i) => { map.documents[d.key] = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`; });
  [...set.recordsByKey.keys()].forEach((k, i) => { map.records[k] = `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`; });
  return { set, map };
}

// A passage whose source reference overlaps the judged location, in the shape
// memory-api returns (retrieval/service.py `_passage`, index/models.py references).
function passageCovering(set, map, location, rank, text) {
  const base = { unitId: `u-${rank}-${location.document || location.record}`, rank, score: 1 / rank, scope: 'project', text: text || `passage ${rank}`,
    writtenAt: '2026-12-01T00:00:00+00:00', ageSeconds: 100, writtenAtKnown: true, sourceStatus: null,
    source: { owner: 'core', read: '/x' } };
  if (location.document !== undefined) {
    return { ...base, class: 'specification', reference: { artifactId: map.documents[location.document],
      lineStart: location.lines[0], lineEnd: location.lines[1], offset: 0, end: 10 } };
  }
  const record = set.recordsByKey.get(location.record);
  const id = map.records[location.record];
  const fields = [{ path: ['x', location.field], span: [0, 5], valueOffset: 0 }];
  if (record.collection === 'work_items') return { ...base, class: 'work_item', reference: { workItemId: id, section: 'fields', offset: 0, end: 10, fields } };
  if (record.collection === 'comments') return { ...base, class: 'work_item_comment', reference: { commentId: id, workItemId: map.records[record.work_item], offset: 0, end: 10, fields } };
  return { ...base, class: 'delivery_artifact', reference: { deliveryArtifactId: id, workItemId: map.records[record.work_item], offset: 0, end: 10, fields } };
}

// A passage that covers nothing in the set.
function noise(rank, text) {
  return { unitId: `noise-${rank}`, rank, score: 0.1, scope: 'project', text: text || `noise ${rank}`, class: 'library_file',
    reference: { artifactId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', lineStart: 1, lineEnd: 1, offset: 0, end: 5 },
    writtenAt: '2026-12-01T00:00:00+00:00', ageSeconds: 100, writtenAtKnown: true, sourceStatus: null, source: { owner: 'core', read: '/y' } };
}

test('the support stubs serve and record a request', async () => {
  const stub = await startServer((req, body, res) => json(res, 200, { ok: true }));
  const reply = await fetch(`${stub.url}/x`, { method: 'POST', body: 'hi' });
  assert.deepEqual(await reply.json(), { ok: true });
  assert.equal(stub.seen[0].body, 'hi');
  await stub.close();
  assert.ok(fakeMap().map.documents['yard-appointments']);
});

module.exports = { SET_DIR, startServer, json, fakeMap, passageCovering, noise };
