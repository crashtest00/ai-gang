'use strict';

// Dispatch Admission REQ-03 and REQ-04: the comparison of two write sets.
const test = require('node:test');
const assert = require('node:assert/strict');

const { isUndeclared, overlapOf, pathsOverlap } = require('./writeSets');

function assertPaths(first, second, expected, why) {
  assert.equal(pathsOverlap(first, second), expected, `${first} / ${second}: ${why}`);
  assert.equal(pathsOverlap(second, first), expected, `${second} / ${first}: ${why}`);
}
const set = (files, services = null) => ({ writes_files: files, writes_services: services });

test('REQ-03: each row of the path table gives its result in both orders', () => {
  assertPaths('src/api/users.ts', 'src/api/users.ts', true, 'equal paths');
  assertPaths('src/api/', 'src/api/users.ts', true, 'a directory contains everything below it');
  assertPaths('src/api', 'src/api/users.ts', true, 'a trailing / makes no difference');
  assertPaths('src/api', 'src/api/', true, 'a trailing / makes no difference');
  assertPaths('src/api/', 'src/api2/users.ts', false, 'paths are compared by whole segment');
  assertPaths('src/api', 'src/api2', false, 'paths are compared by whole segment');
  assertPaths('src/api/', 'src/web/', false, 'neither contains the other');
});

test('REQ-03: the comparison is case-sensitive, for paths and for services', () => {
  assertPaths('src/API/', 'src/api/users.ts', false, 'case differs');
  assert.equal(overlapOf(set(['a'], ['Core']), set(['b'], ['core'])), null);
});

test('REQ-03: equal service names overlap and different ones do not, in both orders', () => {
  const a = set(['src/a/'], ['core', 'memory']);
  const b = set(['src/b/'], [' core ']);
  assert.deepEqual(overlapOf(a, b), { undeclared: { first: false, second: false }, files: [], services: ['core'] });
  assert.deepEqual(overlapOf(b, a).services, ['core']);
  assert.equal(overlapOf(a, set(['src/b/'], ['redis'])), null);
  assert.equal(overlapOf(set(['src/b/'], ['redis']), a), null);
});

test('REQ-03: surrounding spaces, a leading ./ and a leading / are ignored', () => {
  for (const entry of ['  src/api/  ', './src/api', '/src/api/', ' ./src/api/ ', '././src/api', '//src/api']) {
    assertPaths(entry, 'src/api/users.ts', true, 'the same directory');
    assertPaths(entry, 'src/web/', false, 'a different directory');
  }
});

test('REQ-03: an entry with * counts as the directory before the first segment that holds one', () => {
  assertPaths('src/*/index.ts', 'src/web/other.ts', true, 'counts as src/');
  assertPaths('src/api/user*.ts', 'src/api/orders.ts', true, 'counts as src/api/');
  assertPaths('src/api/*', 'src/web/a.ts', false, 'counts as src/api/');
  assertPaths('src/**/a/*.ts', 'docs/a.md', false, 'counts as src/');
});

test('REQ-03: square brackets are ordinary characters', () => {
  assertPaths('src/app/[id]/page.tsx', 'src/app/[id]/page.tsx', true, 'equal paths');
  assertPaths('src/app/[id]/', 'src/app/i/page.tsx', false, 'not a character class');
});

test('REQ-03: ., /, a .. segment and a leading * segment each count as the whole repository', () => {
  for (const entry of ['.', '/', './', ' . ', '..', '../other', 'src/../web', 'src/*/../a', '*', '*.md', '**/a.ts', '/*']) {
    assertPaths(entry, 'docs/readme.md', true, 'the whole repository');
  }
  assertPaths('src/..config/a', 'docs/a', false, 'a name that only starts with two dots is no .. segment');
});

test('REQ-03: blank entries are ignored beside real ones', () => {
  assert.equal(overlapOf(set(['', '  ', 'src/a/']), set(['src/b/', ' '])), null);
  assert.equal(overlapOf(set(['src/a/'], ['', ' ']), set(['src/b/'], ['', ' '])), null, 'two blank services are not equal names');
});

test('REQ-03: every overlapping pair is named with its entries as declared, in the order asked', () => {
  const a = set(['src/api/', 'docs/a.md']);
  const b = set(['src/api/users.ts', './docs/', 'src/web/']);
  assert.deepEqual(overlapOf(a, b).files, [
    { first: 'src/api/', second: 'src/api/users.ts' }, { first: 'docs/a.md', second: './docs/' },
  ]);
  assert.deepEqual(overlapOf(b, a).files, [
    { first: 'src/api/users.ts', second: 'src/api/' }, { first: './docs/', second: 'docs/a.md' },
  ]);
});

test('REQ-03: the fixtures of PRD 7.3: B and D overlap A, C does not', () => {
  const A = set(['src/api/'], ['core']);
  assert.deepEqual(overlapOf(set(['src/api/users.ts']), A).files, [{ first: 'src/api/users.ts', second: 'src/api/' }]);
  assert.equal(overlapOf(set(['src/web/']), A), null);
  assert.deepEqual(overlapOf(set(['db/schema.sql'], ['core']), A).services, ['core']);
});

test('REQ-04: null, an empty list, blank entries and services alone are each undeclared, and overlap every set in both directions', () => {
  const declared = set(['src/web/']);
  for (const [name, undeclared] of Object.entries({
    null: set(null), absent: {}, empty: set([]), blank: set(['', '  ']), 'services only': set(null, ['core']),
  })) {
    assert.equal(isUndeclared(undeclared), true, name);
    assert.deepEqual(overlapOf(undeclared, declared), { undeclared: { first: true, second: false }, files: [], services: [] }, name);
    assert.deepEqual(overlapOf(declared, undeclared), { undeclared: { first: false, second: true }, files: [], services: [] }, name);
    assert.ok(overlapOf(undeclared, undeclared), name);
  }
  assert.equal(isUndeclared(declared), false);
});
