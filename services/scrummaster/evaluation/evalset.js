'use strict';

// Reads the evaluation set (services/memory/tests/fixtures/semantic_evalset/)
// as files. The set names a location by its own keys: a corpus document with a
// line range, or a record (work item, comment or delivery artifact) with a
// field. Nothing here knows an id a deployment assigns; the loader maps each
// key to one (loader.js) and the scorer reads that map (scorer.js).

const fs = require('fs');
const path = require('path');

function readJson(dir, file) {
  return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
}

// The collection a record key belongs to, by the records file's own sections.
const COLLECTIONS = ['work_items', 'comments', 'delivery_artifacts'];

function readSet(dir) {
  const manifest = readJson(dir, 'manifest.json');
  const records = readJson(dir, manifest.records);
  const items = readJson(dir, manifest.items).items;
  const documents = manifest.documents.map(d => ({ ...d, text: fs.readFileSync(path.join(dir, d.file), 'utf8') }));
  const recordsByKey = new Map();
  for (const collection of COLLECTIONS) {
    for (const record of records[collection]) recordsByKey.set(record.key, { ...record, collection });
  }
  return { manifest, documents, records, recordsByKey, items, assertions: records.assertions };
}

module.exports = { readSet, COLLECTIONS };
