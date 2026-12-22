'use strict';

// Suffix resolution only: nothing here loads `redis` (setup/ has no package.json).
// Run: node --test setup/subscriber.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveSuffixes, suffixesOrExit } = require('./channel-suffixes');

const CATALOG = path.join(__dirname, '..', 'services', 'scrummaster', 'config', 'agents.json');

test('no suffix set lists all five implementation-role suffixes and no PM Agent suffix', () => {
  assert.deepStrictEqual(
    resolveSuffixes({}, CATALOG).sort(),
    ['backend', 'desktop', 'devops', 'frontend', 'refinement'],
  );
});

test('an unknown AGENT_CHANNEL_SUFFIX throws naming the suffix', () => {
  assert.throws(() => resolveSuffixes({ AGENT_CHANNEL_SUFFIX: 'mobile' }, CATALOG), /mobile/);
});

test('an unknown entry in AGENT_CHANNEL_SUFFIXES throws naming the suffix', () => {
  assert.throws(() => resolveSuffixes({ AGENT_CHANNEL_SUFFIXES: 'backend, web' }, CATALOG), /web/);
});

test('the PM Agents container suffixes are accepted', () => {
  assert.deepStrictEqual(
    resolveSuffixes({ AGENT_CHANNEL_SUFFIXES: 'pm-drafting,pm-adjudicating' }, CATALOG),
    ['pm-drafting', 'pm-adjudicating'],
  );
});

test('a single known AGENT_CHANNEL_SUFFIX is returned alone', () => {
  assert.deepStrictEqual(resolveSuffixes({ AGENT_CHANNEL_SUFFIX: 'desktop' }, CATALOG), ['desktop']);
});

test('AGENTS_CONFIG_PATH selects the catalog', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suffixes-'));
  const file = path.join(dir, 'agents.json');
  fs.writeFileSync(file, JSON.stringify({ agents: [{ id: 'x', routing: { channelSuffix: 'only' } }] }));
  assert.deepStrictEqual(resolveSuffixes({ AGENTS_CONFIG_PATH: file }), ['only']);
});

test('start-up exits non-zero with the suffix in the message when it is unknown', () => {
  const logged = [];
  const codes = [];
  suffixesOrExit(
    { AGENT_CHANNEL_SUFFIX: 'mobile', AGENTS_CONFIG_PATH: CATALOG },
    { exit: code => codes.push(code), log: line => logged.push(line) },
  );
  assert.deepStrictEqual(codes, [1]);
  assert.match(logged.join('\n'), /mobile/);
});

test('the subscriber resolves its suffixes through suffixesOrExit', () => {
  const source = fs.readFileSync(path.join(__dirname, 'subscriber.js'), 'utf8');
  assert.match(source, /suffixesOrExit\(process\.env\)/);
  assert.doesNotMatch(source, /DEFAULT_SUFFIXES/);
});
