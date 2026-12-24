'use strict';

// Which streams the runtime consumes, from the module manifests (Agent
// Migration REQ-07, REQ-09). These tests were setup/subscriber.test.js's
// suffix section; the module itself, setup/channel-suffixes.js, is now read by
// setup/runtime/main.ts.
//
// Run through setup/commons/tools/test.sh.

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveSuffixes, suffixesOrExit } = require('./channel-suffixes');

const MODULES = path.join(__dirname, 'modules');

const scratch = [];
after(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// Suffix resolution, from the manifests
// ---------------------------------------------------------------------------

test('no suffix set lists the project agents\' suffixes, the Archivist\'s and the Quality Engineer\'s among them: no PM Agent suffix and no desktop suffix (C12)', () => {
  const expected = ['archivist', 'backend', 'devops', 'frontend', 'quality', 'refinement'];
  assert.deepStrictEqual(resolveSuffixes({}, MODULES).sort(), expected);
  assert.deepStrictEqual(resolveSuffixes({}).sort(), expected,
    'the default modules directory is the one beside the module');
});

test('the retired desktop suffix is unknown, so a container naming it exits at start', () => {
  assert.throws(() => resolveSuffixes({ AGENT_CHANNEL_SUFFIX: 'desktop' }, MODULES), /"desktop"/);
  const codes = [];
  suffixesOrExit({ AGENT_CHANNEL_SUFFIXES: 'backend,desktop' }, { exit: code => codes.push(code), log: () => {} });
  assert.deepStrictEqual(codes, [1]);
});

test('an unknown AGENT_CHANNEL_SUFFIX throws naming the suffix', () => {
  assert.throws(() => resolveSuffixes({ AGENT_CHANNEL_SUFFIX: 'mobile' }, MODULES), /mobile/);
});

test('an unknown entry in AGENT_CHANNEL_SUFFIXES throws naming the suffix', () => {
  assert.throws(() => resolveSuffixes({ AGENT_CHANNEL_SUFFIXES: 'backend, web' }, MODULES), /web/);
});

test('the PM Agents container suffixes are accepted', () => {
  assert.deepStrictEqual(
    resolveSuffixes({ AGENT_CHANNEL_SUFFIXES: 'pm-drafting,pm-adjudicating' }, MODULES),
    ['pm-drafting', 'pm-adjudicating'],
  );
});

test('a single known AGENT_CHANNEL_SUFFIX is returned alone', () => {
  assert.deepStrictEqual(resolveSuffixes({ AGENT_CHANNEL_SUFFIX: 'devops' }, MODULES), ['devops']);
});

test('VERTAIR_MODULES_PATH selects the modules; every module\'s manifest counts, and a directory without one does not', () => {
  const dir = tempDir('modules-');
  const write = (rel, body) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), JSON.stringify(body));
  };
  write('beta/package.json', { vertair: { agents: { y: { routing: { channelSuffix: 'second' } } } } });
  write('alpha/package.json', {
    vertair: {
      agents: {
        x: { routing: { channelSuffix: 'only' } },
        pm: { routing: { channelSuffix: 'pm' }, assignableByRefinement: false, exception: 'Work that cannot be defined in advance.' },
        verifier: { routing: { channelSuffix: 'verify' }, assignableByRefinement: false },
      },
    },
  });
  write('not-a-module/notes.json', {});
  // `pm` carries `exception`, so a container naming no suffix leaves it out; `verify` is
  // only kept out of the Refinement offer, so the default container consumes it (C12).
  assert.deepStrictEqual(resolveSuffixes({ VERTAIR_MODULES_PATH: dir }), ['only', 'verify', 'second']);
  assert.deepStrictEqual(resolveSuffixes({ VERTAIR_MODULES_PATH: dir, AGENT_CHANNEL_SUFFIX: 'pm' }), ['pm']);
});

test('a modules directory with no agent fails start-up rather than consuming nothing', () => {
  const dir = tempDir('modules-empty-');
  const logged = [];
  const codes = [];
  suffixesOrExit({ VERTAIR_MODULES_PATH: dir }, { exit: code => codes.push(code), log: line => logged.push(line) });
  assert.deepStrictEqual(codes, [1]);
  assert.match(logged.join('\n'), /no module under .* names an agent/);
});

test('start-up exits non-zero with the suffix in the message when it is unknown', () => {
  const logged = [];
  const codes = [];
  suffixesOrExit(
    { AGENT_CHANNEL_SUFFIX: 'mobile', VERTAIR_MODULES_PATH: MODULES },
    { exit: code => codes.push(code), log: line => logged.push(line) },
  );
  assert.deepStrictEqual(codes, [1]);
  assert.match(logged.join('\n'), /mobile/);
});

test('the runtime resolves its suffixes through suffixesOrExit', () => {
  const source = fs.readFileSync(path.join(__dirname, 'runtime', 'main.ts'), 'utf8');
  assert.match(source, /suffixesOrExit\(process\.env\)/);
  assert.doesNotMatch(source, /DEFAULT_SUFFIXES/);
});
