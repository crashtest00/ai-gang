'use strict';

// The one copy of Vertair's stream envelope: its schema, construction and
// (de)serialization. Agents load it from the commons, mounted read-only into
// every project container at /agent-docs/commons/tools, where streams.js,
// gateway-publish.js, a2a-submit.js and request-artifact.js require it.
// ScrumMaster loads this same file through services/scrummaster/src/envelope.js,
// from its own /agent-docs mount, so a change here changes both sides at once.
// It needs only Node's crypto.
//
// The kind strings mirror services/core/workitems/envelope.py's Kind class,
// core's Python port of this schema.
//
// messageId has the shape "msg-<uuid>", the A2A id convention
// (services/scrummaster/src/a2a/ids.js), so the two never mint competing shapes.
const crypto = require('crypto');

const SCHEMA_VERSION = '1';

const KIND = Object.freeze({
  TASK: 'task',
  TASK_STATUS: 'task_status',
  GATEWAY_OPERATION: 'gateway_operation',
  WEBHOOK_EVENT: 'webhook_event',
  // A command into, or an outbound change/rejection event out of, the
  // core service's canonical work-item store (V2). ScrumMaster and core
  // use them; no container-side caller.
  WORK_ITEM_COMMAND: 'work_item_command',
  WORK_ITEM_EVENT: 'work_item_event',
  // V4 — artifact custody. The librarian's request/response pair
  // (librarian/README.md, workitems/envelope.py's Kind class). Not a task:
  // TASK_KINDS below deliberately does not include either, so neither
  // requires taskId/contextId.
  ARTIFACT_DELIVERY_REQUEST: 'artifact_delivery_request',
  ARTIFACT_DELIVERY_RESPONSE: 'artifact_delivery_response',
});

const VALID_KINDS = new Set(Object.values(KIND));

// Kinds that carry A2A task identity and therefore require taskId/contextId.
const TASK_KINDS = new Set([KIND.TASK, KIND.TASK_STATUS]);

function newMessageId() {
  return `msg-${crypto.randomUUID()}`;
}

// Build a schema-valid envelope. Throws if required fields are missing.
function buildEnvelope({ kind, project, taskId, contextId, correlationId, payload, messageId, createdAt }) {
  const envelope = {
    schemaVersion: SCHEMA_VERSION,
    messageId: messageId || newMessageId(),
    kind,
    project,
    taskId: taskId || null,
    contextId: contextId || null,
    correlationId: correlationId || null,
    createdAt: createdAt || new Date().toISOString(),
    payload: payload || {},
  };
  validateEnvelope(envelope);
  return envelope;
}

// Validate an envelope's shape. Throws a descriptive Error on the first
// violation found. Does not validate payload contents — payload shape is
// owned by the kind-specific handler, not the transport.
function validateEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('envelope must be an object');
  }
  if (envelope.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`envelope.schemaVersion must be "${SCHEMA_VERSION}", got ${JSON.stringify(envelope.schemaVersion)}`);
  }
  if (typeof envelope.messageId !== 'string' || envelope.messageId.length === 0) {
    throw new Error('envelope.messageId is required');
  }
  if (!VALID_KINDS.has(envelope.kind)) {
    throw new Error(`envelope.kind must be one of ${[...VALID_KINDS].join(', ')}, got ${JSON.stringify(envelope.kind)}`);
  }
  if (typeof envelope.project !== 'string' || envelope.project.length === 0) {
    throw new Error('envelope.project is required');
  }
  if (TASK_KINDS.has(envelope.kind)) {
    if (typeof envelope.taskId !== 'string' || envelope.taskId.length === 0) {
      throw new Error(`envelope.taskId is required for kind=${envelope.kind}`);
    }
    if (typeof envelope.contextId !== 'string' || envelope.contextId.length === 0) {
      throw new Error(`envelope.contextId is required for kind=${envelope.kind}`);
    }
  }
  if (typeof envelope.createdAt !== 'string' || Number.isNaN(Date.parse(envelope.createdAt))) {
    throw new Error('envelope.createdAt must be an RFC 3339 timestamp string');
  }
  if (envelope.payload === undefined || envelope.payload === null || typeof envelope.payload !== 'object') {
    throw new Error('envelope.payload must be an object');
  }
  return envelope;
}

// Serialize an envelope into the field map used for XADD. A single 'data'
// field keeps the entry atomic to parse.
function toStreamFields(envelope) {
  return { data: JSON.stringify(envelope) };
}

// Parse the field map returned by XREADGROUP/XRANGE back into an envelope.
// Returns null (never throws) so callers can route parse failures to the
// dead-letter path instead of crashing the consumer loop.
function fromStreamFields(fields) {
  try {
    const raw = fields && fields.data;
    if (typeof raw !== 'string') return null;
    const envelope = JSON.parse(raw);
    validateEnvelope(envelope);
    return envelope;
  } catch {
    return null;
  }
}

module.exports = {
  SCHEMA_VERSION,
  KIND,
  newMessageId,
  buildEnvelope,
  validateEnvelope,
  toStreamFields,
  fromStreamFields,
};
