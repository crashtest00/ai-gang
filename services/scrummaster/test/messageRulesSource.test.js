'use strict';

// BF-034: the message rules (a2a-schema.js) and the stream envelope
// (envelope.js) exist once, in the agent commons. ScrumMaster's
// src/a2a/schema.js and src/envelope.js load that one source: from
// $VERTAIR_AGENT_DOCS_PATH (default /agent-docs) under commons/tools/, else from
// this checkout's setup/commons/tools/, and they refuse to load, naming both
// paths, when neither has it.
//
// Each case runs in its own Node process, because the source is chosen when
// the module first loads and Node caches the result.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRUMMASTER_DIR = path.join(__dirname, '..');
const COMMONS_TOOLS = path.join(SCRUMMASTER_DIR, '..', '..', 'setup', 'commons', 'tools');

const MODULES = [
  { name: 'schema', thin: path.join('src', 'a2a', 'schema.js'), source: 'a2a-schema.js' },
  { name: 'envelope', thin: path.join('src', 'envelope.js'), source: 'envelope.js' },
];

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'message-rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Runs `script` in a fresh Node process from `cwd`, with only the agent
// documents path changed, and returns its exit code, stdout and stderr.
function run(script, { cwd = SCRUMMASTER_DIR, agentDocs }) {
  const env = { ...process.env, VERTAIR_AGENT_DOCS_PATH: agentDocs };
  const result = spawnSync(process.execPath, ['-e', script], { cwd, env, encoding: 'utf8', timeout: 30000 });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function runJson(script, options) {
  const result = run(script, options);
  assert.equal(result.code, 0, `child process failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

// A mount that holds a copy of the commons tools, as /agent-docs does.
function mountWithCommons(t) {
  const docs = tempDir(t);
  const tools = path.join(docs, 'commons', 'tools');
  fs.mkdirSync(tools, { recursive: true });
  for (const file of ['a2a-schema.js', 'a2a-validate.js', 'envelope.js']) {
    fs.copyFileSync(path.join(COMMONS_TOOLS, file), path.join(tools, file));
  }
  return { docs, tools };
}

for (const { name, thin, source } of MODULES) {
  test(`${name}: the file under the agent documents mount is the one ScrumMaster uses`, (t) => {
    const { docs, tools } = mountWithCommons(t);
    const result = runJson(`
      const used = require(${JSON.stringify('./' + thin)});
      const mounted = require(${JSON.stringify(path.join(tools, source))});
      const checkout = require(${JSON.stringify(path.join(COMMONS_TOOLS, source))});
      console.log(JSON.stringify({ mounted: used === mounted, checkout: used === checkout }));
    `, { agentDocs: docs });
    assert.deepEqual(result, { mounted: true, checkout: false });
  });

  test(`${name}: a checkout without the mount uses the repository's setup/commons/tools`, (t) => {
    const emptyDocs = tempDir(t);
    const result = runJson(`
      const used = require(${JSON.stringify('./' + thin)});
      const checkout = require(${JSON.stringify(path.join(COMMONS_TOOLS, source))});
      console.log(JSON.stringify({ checkout: used === checkout }));
    `, { agentDocs: emptyDocs });
    assert.deepEqual(result, { checkout: true });
  });

  test(`${name}: a missing source stops the load with a message that names both paths`, (t) => {
    // A copy of the ScrumMaster file in a tree that has no setup/ beside it,
    // with an agent documents path that has no commons either.
    const emptyDocs = tempDir(t);
    const tree = tempDir(t);
    const copied = path.join(tree, 'services', 'scrummaster', thin);
    fs.mkdirSync(path.dirname(copied), { recursive: true });
    fs.copyFileSync(path.join(SCRUMMASTER_DIR, thin), copied);

    const result = run(`require(${JSON.stringify(copied)})`, { cwd: tree, agentDocs: emptyDocs });
    assert.notEqual(result.code, 0, 'loading must fail');
    assert.match(result.stderr, /ScrumMaster cannot start/);
    assert.ok(result.stderr.includes(path.join(emptyDocs, 'commons', 'tools', source)),
      `the message names the mount path: ${result.stderr}`);
    assert.ok(result.stderr.includes(path.join(tree, 'setup', 'commons', 'tools', source)),
      `the message names the checkout path: ${result.stderr}`);
  });
}

test('the message rules: ScrumMaster\'s schema is the commons schema, the same functions and not a copy', () => {
  const docs = path.join(COMMONS_TOOLS, '..', '..');
  const result = runJson(`
    const used = require('./src/a2a/schema');
    const commons = require(${JSON.stringify(path.join(COMMONS_TOOLS, 'a2a-schema.js'))});
    console.log(JSON.stringify({ same: used === commons }));
  `, { agentDocs: docs });
  assert.deepEqual(result, { same: true });
});

// The acceptance: one rule changed in a2a-schema.js changes the answer of both
// the agent's validator and ScrumMaster, with no second edit.
test('one rule changed in a2a-schema.js changes both the agent\'s validator and ScrumMaster', (t) => {
  const { docs, tools } = mountWithCommons(t);
  const schemaFile = path.join(tools, 'a2a-schema.js');
  const original = fs.readFileSync(schemaFile, 'utf8');
  const marker = `'completed', 'failed', 'canceled', 'rejected',\n]);`;
  assert.ok(original.includes(marker), 'the TASK_STATES list is where this test expects it');

  const verdicts = () => runJson(`
    const scrumMaster = require('./src/a2a/schema');
    const { validateGatewayPayload } = require(${JSON.stringify(path.join(tools, 'a2a-validate.js'))});
    const refusesState = (fn) => {
      try { fn(); return false; } catch (err) { return /state must be one of/.test(err.message); }
    };
    const task = {
      kind: 'task', id: 'task-1', contextId: 'ctx-1', status: { state: 'paused' },
    };
    const submission = {
      state: 'paused',
      message: { kind: 'message', messageId: 'msg-1', role: 'agent', parts: [{ kind: 'text', text: 'hi' }] },
    };
    console.log(JSON.stringify({
      scrumMaster: refusesState(() => scrumMaster.validateTask(task)),
      agent: refusesState(() => validateGatewayPayload(submission)),
    }));
  `, { agentDocs: docs });

  assert.deepEqual(verdicts(), { scrumMaster: true, agent: true }, 'today neither side knows the state "paused"');

  fs.writeFileSync(schemaFile, original.replace(marker, `'completed', 'failed', 'canceled', 'rejected', 'paused',\n]);`));
  assert.deepEqual(verdicts(), { scrumMaster: false, agent: false }, 'one edit teaches both sides the new state');
});
