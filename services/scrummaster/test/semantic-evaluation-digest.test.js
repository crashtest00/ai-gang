'use strict';

// REQ-12: the harness refuses to score a set whose digest differs from the
// recorded one, and says which file and both digests.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { RECORDED, DigestRefusal, verifySet, setDigest, sha256 } = require('../evaluation/digests');
const { main } = require('../evaluation/cli');
const { runSet } = require('../evaluation/run');
const { loadSet } = require('../evaluation/loader');
const { SET_DIR } = require('./semantic-evaluation-support.test.js');

function copySet() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evalset-'));
  fs.cpSync(SET_DIR, dir, { recursive: true });
  return dir;
}

function io() {
  const out = [];
  const err = [];
  return { out: s => out.push(s), err: s => err.push(s), env: {}, lines: { out, err } };
}

test('the recorded table names exactly the files the manifest lists, and the real set matches it', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(SET_DIR, 'manifest.json'), 'utf8'));
  assert.deepEqual(Object.keys(RECORDED).sort(), [...manifest.files].sort());
  const digests = verifySet(SET_DIR);
  assert.equal(Object.keys(digests).length, 19);
  assert.match(setDigest(digests), /^[0-9a-f]{64}$/);
});

test('altering one judgment refuses, naming the file, the recorded digest and the actual one', () => {
  const dir = copySet();
  const file = path.join(dir, 'items.json');
  const original = fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(original);
  parsed.items[0].relevant[0].lines = [40, 41];
  const altered = JSON.stringify(parsed, null, 2);
  assert.notEqual(altered, original, 'the test must change a judgment');
  fs.writeFileSync(file, altered);
  assert.throws(() => verifySet(dir), err => {
    assert.ok(err instanceof DigestRefusal);
    assert.equal(err.file, 'items.json');
    assert.equal(err.recorded, RECORDED['items.json']);
    assert.equal(err.actual, sha256(Buffer.from(altered)));
    for (const needle of ['items.json', RECORDED['items.json'], sha256(Buffer.from(altered))]) assert.ok(err.message.includes(needle), err.message);
    return true;
  });
});

test('a missing file refuses, and so does a changed corpus document', () => {
  const dir = copySet();
  fs.rmSync(path.join(dir, 'records.json'));
  assert.throws(() => verifySet(dir), err => err instanceof DigestRefusal && err.file === 'records.json' && err.actual === 'missing');
  const other = copySet();
  fs.appendFileSync(path.join(other, 'corpus', 'quality-memo.md'), '\nA new line.\n');
  assert.throws(() => verifySet(other), err => err instanceof DigestRefusal && err.file === 'corpus/quality-memo.md');
});

test('verify, run and load all refuse an altered set before touching any deployment', async () => {
  const dir = copySet();
  fs.appendFileSync(path.join(dir, 'manifest.json'), ' ');
  const harness = io();
  assert.equal(await main(['verify', '--set', dir], harness), 2);
  assert.match(harness.lines.err[0], /DigestRefusal: refusing to score: manifest\.json has SHA-256 [0-9a-f]{64}, but the recorded digest is cbdf0c45/);

  // An address nothing listens on: a refusal is raised before any call is made.
  const base = { setDir: dir, memoryUrl: 'http://127.0.0.1:9', coreUrl: 'http://127.0.0.1:9', mapFile: __filename, label: 'on' };
  await assert.rejects(runSet(base), DigestRefusal);
  await assert.rejects(loadSet({ setDir: dir, coreUrl: 'http://127.0.0.1:9', semanticsUrl: 'http://127.0.0.1:9', user: 'u', password: 'p', project: 'p' }), DigestRefusal);
});
