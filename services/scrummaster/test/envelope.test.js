'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Point the loader at this checkout's setup/, so the envelope under test is the
// one in this tree, not whatever an /agent-docs mount on the test machine holds.
// messageRulesSource.test.js covers the mount, the fallback and a missing source.
const SETUP_DIR = path.join(__dirname, '..', '..', '..', 'setup');
process.env.VERTAIR_AGENT_DOCS_PATH = SETUP_DIR;

const { test } = require('node:test');
const assert = require('node:assert/strict');

const scrumMasterEnvelope = require('../src/envelope');
const commonsEnvelope = require('../../../setup/commons/tools/envelope');
const { buildEnvelope, validateEnvelope, KIND, toStreamFields, fromStreamFields } = scrumMasterEnvelope;

// BF-034: the envelope exists once. ScrumMaster's module is the commons
// module itself, so there is nothing left that could drift.
test('ScrumMaster\'s envelope is the commons envelope, the same functions and not a copy', () => {
  assert.strictEqual(scrumMasterEnvelope, commonsEnvelope);
});

test('buildEnvelope produces a schema-valid envelope with defaults', () => {
  const envelope = buildEnvelope({ kind: KIND.GATEWAY_OPERATION, project: 'hello-world', payload: { type: 'comment' } });
  assert.equal(envelope.schemaVersion, '1');
  assert.match(envelope.messageId, /^msg-/);
  assert.equal(envelope.taskId, null);
  assert.equal(envelope.contextId, null);
  assert.ok(!Number.isNaN(Date.parse(envelope.createdAt)));
});

test('task and task_status kinds require taskId and contextId', () => {
  assert.throws(() => buildEnvelope({ kind: KIND.TASK, project: 'p', payload: {} }), /taskId is required/);
  assert.doesNotThrow(() =>
    buildEnvelope({ kind: KIND.TASK, project: 'p', taskId: 'T-1', contextId: 'T-1', payload: {} })
  );
});

test('validateEnvelope rejects an unknown kind', () => {
  assert.throws(
    () => validateEnvelope({ schemaVersion: '1', messageId: 'm', kind: 'bogus', project: 'p', createdAt: new Date().toISOString(), payload: {} }),
    /kind must be one of/
  );
});

test('validateEnvelope rejects a wrong schemaVersion', () => {
  assert.throws(
    () => validateEnvelope({ schemaVersion: '2', messageId: 'm', kind: KIND.GATEWAY_OPERATION, project: 'p', createdAt: new Date().toISOString(), payload: {} }),
    /schemaVersion/
  );
});

test('toStreamFields/fromStreamFields round-trip', () => {
  const envelope = buildEnvelope({ kind: KIND.GATEWAY_OPERATION, project: 'p', payload: { type: 'comment', body: 'hi' } });
  const fields = toStreamFields(envelope);
  assert.deepEqual(Object.keys(fields), ['data']);
  const parsed = fromStreamFields(fields);
  assert.deepEqual(parsed, envelope);
});

test('fromStreamFields returns null instead of throwing on garbage', () => {
  assert.equal(fromStreamFields({ data: 'not json' }), null);
  assert.equal(fromStreamFields({ data: JSON.stringify({ schemaVersion: '1' }) }), null); // missing required fields
  assert.equal(fromStreamFields({}), null);
});

// v5.1 REQ-06 — the envelope schema has a second implementation, core's Python
// port (services/core/workitems/envelope.py), whose VALID_KINDS validates every
// envelope core publishes or consumes. The gateway kind had to be renamed in
// both at once: renaming it in one dead-letters every gateway entry the other
// publishes. The Python one is read as text, because that is the only way to
// compare it from here.
test('the gateway kind matches core\'s Python port of the envelope schema, and the retired name is in neither', () => {
  const pythonCopy = fs.readFileSync(
    path.join(__dirname, '..', '..', 'core', 'workitems', 'envelope.py'), 'utf8');
  const commonsSource = fs.readFileSync(path.join(SETUP_DIR, 'commons', 'tools', 'envelope.js'), 'utf8');

  assert.equal(KIND.GATEWAY_OPERATION, 'gateway_operation');
  assert.match(pythonCopy, /GATEWAY_OPERATION = 'gateway_operation'/,
    'core\'s port must declare the same name and value');
  assert.match(pythonCopy, /Kind\.GATEWAY_OPERATION/,
    'and must accept it as a valid kind');

  // The retired name, spelled out only here: an implementation that still
  // carries it would validate envelopes the other rejects.
  const retired = ['JIRA', 'OPERATION'].join('_');
  for (const [name, source] of [
    ['setup/commons/tools/envelope.js', commonsSource],
    ['services/core/workitems/envelope.py', pythonCopy],
  ]) {
    assert.ok(!source.includes(retired), `${name} must not carry the retired gateway kind`);
    assert.ok(!source.includes(retired.toLowerCase()), `${name} must not carry its retired value`);
  }
});

test('the librarian\'s artifact delivery kinds are valid kinds that need no task identity', () => {
  assert.equal(KIND.ARTIFACT_DELIVERY_REQUEST, 'artifact_delivery_request');
  assert.equal(KIND.ARTIFACT_DELIVERY_RESPONSE, 'artifact_delivery_response');
  assert.doesNotThrow(() => buildEnvelope({ kind: KIND.ARTIFACT_DELIVERY_REQUEST, project: 'p', payload: {} }));
  assert.doesNotThrow(() => buildEnvelope({ kind: KIND.ARTIFACT_DELIVERY_RESPONSE, project: 'p', payload: {} }));
});
