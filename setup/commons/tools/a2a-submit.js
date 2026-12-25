#!/usr/bin/env node
'use strict';

/**
 * a2a-submit.js — the constructor entry point of Vertair's gateway publish
 * tool (V5.0 Deterministic Gateway Message Tooling REQ-01, REQ-02, REQ-03).
 *
 * An agent names an operation and gives it its fields. Everything else comes
 * from the dispatch: the project name and the task this session is working,
 * from the environment the runtime exports (Agent Commons REQ-03); the
 * message id, the `kind`, the `role`, the Part wrapping and the transport
 * envelope, from this tool; and the chain — which message this one replies to
 * — from per-session state this tool keeps beside the commons snapshot. No id
 * is ever passed in, printed for an agent to remember, or typed by one, with
 * one exception: `create-subtask` mints the new subtask's id, sends it as
 * `subtaskId` and prints it as `subtask <id>`, so that the agent can name that
 * subtask in `--blocked-by` of the next one (Refinement Blockers and Write
 * Sets REQ-01, REQ-02).
 *
 * The built message is validated by a2a-validate.js before any write to
 * Streams. A failure exits non-zero and names the failing field(s) on stderr,
 * in the same call the agent made, and publishes nothing.
 *
 *   a2a-submit.js help                  the operations and their arguments
 *   a2a-submit.js <operation> [flags]
 *
 * Reads: PROJECT_NAME, A2A_TASK_ID, A2A_CONTEXT_ID, A2A_LAST_MESSAGE_ID,
 * VERTAIR_COMMONS_DIR (whose sibling `state/` directory holds the chain),
 * REDIS_HOST/REDIS_PORT for the connection, VERTAIR_CORE_URL (Core's API,
 * http://core:9100 by default) for the one read `--blocked-by` makes, and
 * CLAUDE_CODE_SESSION_ID — the
 * session id the agent harness assigned to this run, which every message
 * carries as `metadata.sessionId` (V6 Durable A2A Message Record REQ-12).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { parseArgs } = require('util');
const { createClient } = require('redis');
const { buildEnvelope, KIND, toStreamFields } = require('./envelope');
const { validateGatewayPayload, GatewayValidationError } = require('./a2a-validate');

const TOOL = 'a2a-submit.js';

// Redis is reached over the container network, and an unreachable one used to
// retry for ever: one ECONNREFUSED per attempt on stderr and no exit, bounded
// only by the runtime's 30-minute session kill (V5.0 audit row 9). Three
// connection attempts, each itself bounded, then the strategy returns an Error
// — which makes `connect()` reject, so this tool exits non-zero with the reason
// on stderr within seconds. gateway-publish.js, the raw entry point, carries
// the same two options for the same reason; Jenkins runs that one.
const CONNECT_TIMEOUT_MS = 5000;
const CONNECT_ATTEMPTS = 3;

function boundedSocket(redisUrl) {
  return {
    connectTimeout: CONNECT_TIMEOUT_MS,
    reconnectStrategy: retries => (
      retries + 1 >= CONNECT_ATTEMPTS
        ? new Error(`${redisUrl} is unreachable — gave up after ${CONNECT_ATTEMPTS} connection attempts`)
        : Math.min(200 * 2 ** retries, 1000)
    ),
  };
}

// Flags shared by more than one operation, declared once so the same argument
// means the same thing everywhere it appears.
const TEXT = { text: { type: 'string' } };
const REFERENCE = {
  'reference-file': { type: 'string' },
  'reference-function': { type: 'string' },
};

// `--reference-function` is the context *inside* the file `--reference-file`
// names, so on its own it reaches nothing: `withReference` below drops it, and
// the agent is never told. Refused instead, the same way the other two
// paired-flag cases are (`create-subtask`'s two specification flags,
// `completed`'s two pull-request flags) — SKILL.md already says "only with
// --reference-file" and nothing enforced it (V5.0 audit row 49). Shared by the
// four operations that take a reference at all.
function checkReferencePair(args, problems) {
  if (args['reference-function'] !== undefined && args['reference-file'] === undefined) {
    problems.push('--reference-function names the context inside the file --reference-file names, which was not given');
  }
}

/**
 * The argument surface. One entry per operation an agent can submit, holding
 * the A2A `state` it submits under, which flags it takes, which of those are
 * required, and how the `data` Part is built from them.
 *
 * `reference` appears on exactly the paths the gateway consumes it on: the
 * `comment` operation, a working-state progress submission with no
 * `operation`, and the `input-required`/`auth-required` states. The other
 * operations have no such flag because a value there would reach nothing.
 */
const OPERATIONS = {
  comment: {
    summary: 'Post a comment on the work item and keep working.',
    state: 'working',
    flags: { ...TEXT, ...REFERENCE },
    required: ['text'],
    check: checkReferencePair,
    data: args => withReference({ operation: 'comment' }, args),
  },

  progress: {
    summary: 'Post a plain progress note — a comment with no operation attached.',
    state: 'working',
    flags: { ...TEXT, ...REFERENCE },
    required: ['text'],
    check: checkReferencePair,
    // Deliberately no `operation`: this is the gateway's plain-progress path.
    data: args => withReference({}, args),
  },

  'input-required': {
    summary: 'Stop and ask a human: you need a clarification only a person can give.',
    state: 'input-required',
    flags: { ...TEXT, ...REFERENCE },
    required: ['text'],
    check: checkReferencePair,
    data: args => withReference({}, args),
  },

  'auth-required': {
    summary: 'Stop and ask a human: you are missing a credential or an authorization.',
    state: 'auth-required',
    flags: { ...TEXT, ...REFERENCE },
    required: ['text'],
    check: checkReferencePair,
    data: args => withReference({}, args),
  },

  reassign: {
    summary: "Hand the work item's recorded owner to another agent this project permits.",
    state: 'working',
    flags: { ...TEXT, agent: { type: 'string' } },
    required: ['agent'],
    data: args => ({ operation: 'reassign', agentFieldValue: args.agent }),
  },

  'create-subtask': {
    summary: 'Request a new subtask under the work item you are working on.',
    state: 'working',
    flags: {
      ...TEXT,
      summary: { type: 'string' },
      description: { type: 'string' },
      agent: { type: 'string' },
      'specification-artifact': { type: 'string' },
      'specification-requirement': { type: 'string' },
      'artifact-link': { type: 'string', multiple: true },
      'blocked-by': { type: 'string', multiple: true },
      'writes-file': { type: 'string', multiple: true },
      'writes-service': { type: 'string', multiple: true },
    },
    required: ['summary', 'description', 'agent'],
    check(args, problems) {
      if (args['writes-service'] !== undefined && args['writes-file'] === undefined) {
        problems.push('--writes-service is given without --writes-file: a set with unknown files is not a declared set. Give the files too, or give neither flag to leave the write set undeclared');
      }
      const artifact = args['specification-artifact'];
      const requirement = args['specification-requirement'];
      if ((artifact === undefined) !== (requirement === undefined)) {
        problems.push('--specification-artifact and --specification-requirement go together: give both or neither');
      }
    },
    data(args) {
      const data = {
        operation: 'create_subtask',
        subtaskId: crypto.randomUUID(),
        summary: args.summary,
        description: args.description,
        agentFieldValue: args.agent,
      };
      if (args['specification-artifact'] !== undefined) {
        data.specificationLink = {
          artifactId: args['specification-artifact'],
          requirementId: args['specification-requirement'],
        };
      }
      if (args['artifact-link'] !== undefined) data.artifactLinks = args['artifact-link'];
      if (args['blocked-by'] !== undefined) data.blockedBy = unique(args['blocked-by']);
      if (args['writes-file'] !== undefined) data.writesFiles = unique(args['writes-file']);
      if (args['writes-service'] !== undefined) data.writesServices = unique(args['writes-service']);
      return data;
    },
  },

  // PM Agents only (PM Agents REQ-25). The gateway carries this out for a
  // PM Agent task alone and reports it as unsupported from any other agent.
  'create-work-item': {
    summary: 'PM Agents only: create a work item (a step item, a task or a story with --agent) under --parent; a story needs no --parent.',
    state: 'working',
    flags: {
      ...TEXT,
      type: { type: 'string' },
      parent: { type: 'string' },
      'display-name': { type: 'string' },
      description: { type: 'string' },
      status: { type: 'string' },
      agent: { type: 'string' },
      'story-detail': { type: 'string' },
      'specification-artifact': { type: 'string' },
      'specification-requirement': { type: 'string' },
    },
    required: ['type', 'display-name', 'status'],
    check(args, problems) {
      const statuses = ['proposed', 'ready', 'waiting-on-dependency'];
      if (args.status !== undefined && !statuses.includes(args.status)) {
        problems.push('--status is "proposed", "ready" or "waiting-on-dependency"');
      }
      // Only a story is created without a parent.
      if ((args.parent === undefined || args.parent === '') && args.type !== 'story') {
        problems.push('--parent is required for "create-work-item" unless --type is "story"');
      }
      if ((args['specification-artifact'] === undefined) !== (args['specification-requirement'] === undefined)) {
        problems.push('--specification-artifact and --specification-requirement go together: give both or neither');
      }
      if (args['story-detail'] !== undefined) {
        try {
          const parsed = JSON.parse(args['story-detail']);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) problems.push('--story-detail is a JSON object');
        } catch (err) {
          problems.push(`--story-detail is not JSON: ${err.message}`);
        }
      }
    },
    data(args) {
      const data = {
        operation: 'create_work_item',
        type: args.type,
        displayName: args['display-name'],
        status: args.status,
      };
      if (args.parent !== undefined) data.parentId = args.parent;
      if (args.description !== undefined) data.description = args.description;
      if (args.agent !== undefined) data.agentFieldValue = args.agent;
      if (args['story-detail'] !== undefined) data.storyDetail = JSON.parse(args['story-detail']);
      if (args['specification-artifact'] !== undefined) {
        data.specificationLink = {
          artifactId: args['specification-artifact'],
          requirementId: args['specification-requirement'],
        };
      }
      return data;
    },
  },

  // PM Agents only (PM Agents REQ-25, REQ-04 step 5).
  'add-artifact-link': {
    summary: 'PM Agents only: link a registered document (--artifact) to a work item (--work-item).',
    state: 'working',
    flags: { ...TEXT, 'work-item': { type: 'string' }, artifact: { type: 'string' } },
    required: ['work-item', 'artifact'],
    data: args => ({ operation: 'add_artifact_link', workItemId: args['work-item'], artifactId: args.artifact }),
  },

  // PM Agents only (Shovel Ready Audit Story REQ-01): Core's `createLink`.
  'create-link': {
    summary: 'PM Agents only: link work item --from to work item --to with the link type --link-type (for example blocks).',
    state: 'working',
    flags: { ...TEXT, from: { type: 'string' }, to: { type: 'string' }, 'link-type': { type: 'string' } },
    required: ['from', 'to', 'link-type'],
    data: args => ({ operation: 'create_link', fromWorkItemId: args.from, toWorkItemId: args.to, linkType: args['link-type'] }),
  },

  // PM Agents only (PM Agents REQ-12, REQ-14, REQ-17). With
  // --record-task-description it is an open decision, and the gateway also
  // creates its record task, linked to it by `records`.
  'create-person-task': {
    summary: "PM Agents only: create a person's work item (--user) under --parent; add --record-task-description for an open decision.",
    state: 'working',
    flags: {
      ...TEXT,
      user: { type: 'string' },
      parent: { type: 'string' },
      'display-name': { type: 'string' },
      description: { type: 'string' },
      artifact: { type: 'string' },
      'record-task-description': { type: 'string' },
    },
    required: ['user', 'parent', 'display-name', 'description'],
    data(args) {
      const data = {
        operation: 'create_person_task',
        assigneeUser: args.user,
        parentId: args.parent,
        displayName: args['display-name'],
        description: args.description,
      };
      if (args.artifact !== undefined) data.artifactId = args.artifact;
      if (args['record-task-description'] !== undefined) data.recordTaskDescription = args['record-task-description'];
      return data;
    },
  },

  // PM Agents only (PM Agents REQ-15): Core's `recordDecision` command, its
  // fields given as one JSON object.
  'record-decision': {
    summary: 'PM Agents only: write a decision record; --record is the record as a JSON object.',
    state: 'working',
    flags: { ...TEXT, record: { type: 'string' } },
    required: ['record'],
    check(args, problems) {
      if (args.record === undefined) return;
      let parsed;
      try {
        parsed = JSON.parse(args.record);
      } catch (err) {
        problems.push(`--record is not JSON: ${err.message}`);
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) problems.push('--record is a JSON object');
    },
    data: args => ({ operation: 'record_decision', record: JSON.parse(args.record) }),
  },

  // PM Agents only (PM Agents REQ-17): acts on the open decision this record
  // task's `records` link names.
  'update-open-decision': {
    summary: "PM Agents only: comment on the open decision this record task records; --close true also moves it to done.",
    state: 'working',
    flags: { ...TEXT, close: { type: 'string' } },
    required: ['text'],
    check(args, problems) {
      if (args.close !== undefined && args.close !== 'true' && args.close !== 'false') {
        problems.push('--close is "true" or "false"');
      }
    },
    data(args) {
      const data = { operation: 'update_open_decision' };
      if (args.close !== undefined) data.close = args.close === 'true';
      return data;
    },
  },

  completed: {
    summary: 'Your work on this task is done. Add --pull-request when you opened one.',
    state: 'completed',
    flags: {
      ...TEXT,
      'pull-request': { type: 'string' },
      'pull-request-summary': { type: 'string' },
    },
    required: ['text'],
    check(args, problems) {
      if (args['pull-request-summary'] !== undefined && args['pull-request'] === undefined) {
        problems.push('--pull-request-summary describes the pull request named by --pull-request, which was not given');
      }
    },
    // The one operation that carries an Artifact. `handleCompleted` finds it by
    // name, reads the url from its file Part and the summary from its text
    // Part.
    artifacts(args, { taskId }) {
      if (args['pull-request'] === undefined) return undefined;
      const summary = args['pull-request-summary'] !== undefined ? args['pull-request-summary'] : args.text;
      return [{
        kind: 'artifact',
        artifactId: crypto.randomUUID(),
        taskId,
        name: 'pull-request',
        parts: [
          { kind: 'file', file: { name: 'pull-request', mimeType: 'text/uri-list', uri: args['pull-request'] } },
          { kind: 'text', text: summary },
        ],
      }];
    },
  },

  failed: {
    summary: 'You cannot finish this task: something broke that you cannot get past.',
    state: 'failed',
    flags: { ...TEXT },
    required: ['text'],
  },

  canceled: {
    summary: 'This task should not be carried out after all.',
    state: 'canceled',
    flags: { ...TEXT },
    required: ['text'],
  },

  rejected: {
    summary: 'You are refusing this task — it is not work this role should do.',
    state: 'rejected',
    flags: { ...TEXT },
    required: ['text'],
  },
};

function unique(values) {
  return [...new Set(values)];
}

function withReference(data, args) {
  const file = args['reference-file'];
  if (file === undefined) return Object.keys(data).length ? data : null;
  const reference = { file };
  if (args['reference-function'] !== undefined) reference.function = args['reference-function'];
  return { ...data, reference };
}

// The flag name an argument-level message should show for a wire field, so an
// agent is told what to type rather than what the message ended up looking
// like.
const WIRE_FIELD = {
  text: 'the message\'s text Part',
  agent: 'data.agentFieldValue',
  summary: 'data.summary',
  description: 'data.description',
};

function usage(operationName) {
  const lines = [];
  const names = operationName ? [operationName] : Object.keys(OPERATIONS);

  if (!operationName) {
    lines.push(`Usage: ${TOOL} <operation> [arguments]`);
    lines.push('');
    lines.push('Submits one A2A message to the ScrumMaster gateway for the task this');
    lines.push('session was dispatched for. The task, the project, the ids and the chain');
    lines.push('are not arguments: this tool reads them from the dispatch.');
    lines.push('');
    lines.push(`  ${TOOL} help <operation>   the arguments for one operation`);
    lines.push('');
    lines.push('Operations:');
  }

  for (const name of names) {
    const op = OPERATIONS[name];
    lines.push('');
    lines.push(`  ${name}  (state: ${op.state})`);
    lines.push(`      ${op.summary}`);
    const required = op.required || [];
    for (const flag of Object.keys(op.flags)) {
      const kind = op.flags[flag].multiple ? ' (repeatable)' : '';
      const need = required.includes(flag) ? 'required' : 'optional';
      lines.push(`      --${flag} <value>${kind}  ${need}`);
    }
  }

  lines.push('');
  lines.push('Examples:');
  lines.push(`  ${TOOL} comment --text "Migration written, tests next" --reference-file db/migrate.sql`);
  lines.push(`  ${TOOL} create-subtask --summary "Frontend Agent: wire the form" \\`);
  lines.push('      --description "Bind the new endpoint to the signup form." --agent frontend-agent');
  lines.push(`  ${TOOL} create-subtask --summary "Frontend Agent: wire the form" \\`);
  lines.push('      --description "Bind the endpoint." --agent frontend-agent --blocked-by <id printed by the backend subtask> \\');
  lines.push('      --writes-file src/app/signup/ --writes-file CLAUDE.md --writes-service database');
  lines.push(`  ${TOOL} completed --text "Done — PR open." --pull-request https://github.com/o/r/pull/7`);
  lines.push('');
  lines.push('A non-zero exit means nothing was published. The reason is on stderr.');
  return lines.join('\n');
}

function fail(lines) {
  for (const line of Array.isArray(lines) ? lines : [lines]) console.error(line);
  process.exit(1);
}

// The dispatch context, from the environment the runtime exports. A missing
// value is a broken session rather than a mistake an agent made, so it is
// named as such.
function dispatchContext() {
  const missing = [];
  const read = name => {
    const value = process.env[name];
    if (!value) missing.push(name);
    return value;
  };
  const context = {
    project: (read('PROJECT_NAME') || '').toLowerCase(),
    taskId: read('A2A_TASK_ID'),
    contextId: read('A2A_CONTEXT_ID'),
    lastMessageId: read('A2A_LAST_MESSAGE_ID'),
    commonsDir: read('VERTAIR_COMMONS_DIR'),
  };
  if (missing.length) {
    fail([
      `${TOOL}: this session is missing its dispatch context (${missing.join(', ')}).`,
      'This tool runs inside an agent session the Vertair subscriber started, which exports it.',
      'Nothing was published.',
    ]);
  }
  return context;
}

// The session id the agent harness assigned to the run that is calling this
// tool (V6 Durable A2A Message Record REQ-12). The harness assigns it, not the
// dispatcher, so it is read from the harness as its binding states: Claude
// Code exports it to the commands its tools run as CLAUDE_CODE_SESSION_ID,
// equal to the run's transcript file name without `.jsonl`. It is never
// guessed from the most recently written transcript, which parallel runs in
// one container would make ambiguous — so without the variable this tool
// refuses, and publishes nothing.
const SESSION_ID_VARIABLE = 'CLAUDE_CODE_SESSION_ID';

function harnessSessionId() {
  const sessionId = process.env[SESSION_ID_VARIABLE];
  if (!sessionId) {
    fail([
      `${TOOL}: this session's harness session id is not available (${SESSION_ID_VARIABLE} is not set).`,
      'Every message an agent submits carries the session id its harness assigned to the run that sent it,',
      `and this tool reads it only from ${SESSION_ID_VARIABLE}, which the agent harness exports to the commands its tools run.`,
      'Nothing was published.',
    ]);
  }
  return sessionId;
}

// Per-session state, in the `state/` directory beside the commons snapshot:
// the snapshot itself is a content-hashed copy nothing writes into, and this
// state is deleted with the session (Agent Commons REQ-02).
function chainFile(commonsDir) {
  return path.join(path.dirname(commonsDir), 'state', 'a2a-chain.json');
}

function readChain(file) {
  try {
    const chain = JSON.parse(fs.readFileSync(file, 'utf8'));
    return chain && typeof chain === 'object' ? chain : {};
  } catch {
    return {};
  }
}

// Written only after the message is durably on the stream, and written whole:
// a half-written chain would send every later submission of this task to a
// referenceMessageId the server never accepted.
//
// Read-modify-write with an atomic rename but no lock, and deliberately so
// (V5.0 audit row 47). Two invocations racing here could lose the earlier
// entry, but nothing can put them in that position: the state directory is
// the one session's, one session works one task, and an agent's tool calls
// run one after another. Other threads' sessions run at the same time, each
// with a state directory of its own, so they never reach this file. The worst
// a same-task race could do anyway is chain two submissions to one
// predecessor, and taskStore accepts that — they are siblings, not a
// rejection. A lock here would buy nothing and add a failure mode of its own.
function recordChain(file, taskId, messageId) {
  const chain = readChain(file);
  chain[taskId] = messageId;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(chain, null, 2)}\n`);
  fs.renameSync(temp, file);
}

// The subtasks this session has published, per task, beside the chain
// (Refinement Blockers and Write Sets REQ-02). `--blocked-by` accepts an id
// from here without asking Core, because Core has not yet created a subtask
// whose command is still on its way. Written whole, like the chain, and for
// the same reason it needs no lock.
function subtasksFile(commonsDir) {
  return path.join(path.dirname(commonsDir), 'state', 'a2a-subtasks.json');
}

function recordSubtask(file, taskId, subtaskId) {
  const record = readChain(file);
  record[taskId] = [...new Set([...(Array.isArray(record[taskId]) ? record[taskId] : []), subtaskId])];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(temp, file);
}

const CORE_TIMEOUT_MS = 5000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The ids Core lists as children of the story, or an Error when Core cannot
// be read: `GET /work-items?parentId=<story id>`, the query the Refinement
// Agent's instructions use too.
function listChildIds(taskId) {
  const base = (process.env.VERTAIR_CORE_URL || 'http://core:9100').replace(/\/+$/, '');
  const target = new URL(`${base}/work-items?parentId=${encodeURIComponent(taskId)}`);
  const lib = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.get(target, { headers: { Accept: 'application/json' }, timeout: CORE_TIMEOUT_MS }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try {
          if (res.statusCode < 200 || res.statusCode >= 300) throw new Error(`Core answered ${res.statusCode}`);
          const rows = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!Array.isArray(rows)) throw new Error('Core answered something that is not a list');
          resolve(new Set(rows.map(row => String(row.id).toLowerCase())));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`Core did not answer within ${CORE_TIMEOUT_MS} ms`)));
    req.on('error', reject);
  });
}

// REQ-02: a blocker is a sibling, a subtask of this story. An id this session
// published is one; any other is one only when Core lists it under the story.
// Everything else is refused before anything is published.
async function checkBlockers(context, blockedBy) {
  const recorded = readChain(subtasksFile(context.commonsDir))[context.taskId];
  const known = new Set((Array.isArray(recorded) ? recorded : []).map(id => String(id).toLowerCase()));
  const unknown = blockedBy.filter(id => !known.has(id.toLowerCase()));
  if (!unknown.length) return;

  let listed = null;
  let reason = '';
  if (unknown.some(id => UUID.test(id))) {
    try {
      listed = await listChildIds(context.taskId);
    } catch (err) {
      reason = err.message;
    }
  }
  const problems = [];
  for (const id of unknown) {
    if (listed && listed.has(id.toLowerCase())) continue;
    if (!UUID.test(id) || listed) {
      problems.push(`--blocked-by "${id}" is not a sibling subtask of this story: it is not the id of a subtask of task ${context.taskId}. Use the id that \`create-subtask\` printed as "subtask <id>", or one Core lists under the story.`);
    } else {
      problems.push(`--blocked-by "${id}" was not created by this session, and Core could not be read to see whether it is a sibling subtask of this story (${reason}). Try again.`);
    }
  }
  if (problems.length) {
    fail([`${TOOL}: a blocker is refused, so nothing was published:`, ...problems.map(p => `  - ${p}`)]);
  }
}

function parseOperationArgs(operation, argv) {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: operation.flags,
      strict: true,
      allowPositionals: true,
    });
    if (positionals.length) {
      fail([
        `${TOOL}: unexpected argument "${positionals[0]}" — every value goes with a named flag.`,
        'Nothing was published.',
      ]);
    }
    return values;
  } catch (err) {
    fail([`${TOOL}: ${err.message}`, '', usage(process.argv[2]), '', 'Nothing was published.']);
  }
}

function checkRequired(name, operation, args) {
  const problems = [];
  for (const flag of operation.required || []) {
    if (args[flag] === undefined || args[flag] === '') {
      const wire = WIRE_FIELD[flag];
      problems.push(`--${flag} is required for "${name}"${wire ? ` — it becomes ${wire}` : ''}`);
    }
  }
  if (operation.check) operation.check(args, problems);
  if (problems.length) {
    fail([
      `${TOOL}: "${name}" is missing something, so nothing was published:`,
      ...problems.map(p => `  - ${p}`),
      '',
      `Run \`${TOOL} help ${name}\` for this operation's arguments.`,
    ]);
  }
}

function dataOf(payload) {
  const part = payload.message.parts.find(p => p.kind === 'data');
  return part ? part.data : null;
}

function buildSubmission(name, operation, args, context) {
  const parts = [];
  if (args.text !== undefined) parts.push({ kind: 'text', text: args.text });
  const data = operation.data ? operation.data(args) : null;
  if (data) parts.push({ kind: 'data', data });

  const chain = chainFile(context.commonsDir);
  const previous = readChain(chain)[context.taskId];

  const message = {
    kind: 'message',
    messageId: crypto.randomUUID(),
    taskId: context.taskId,
    contextId: context.contextId,
    role: 'agent',
    referenceMessageId: previous || context.lastMessageId,
    parts,
    metadata: { sessionId: context.sessionId },
  };

  const artifacts = operation.artifacts ? operation.artifacts(args, context) : undefined;
  return { state: operation.state, message, ...(artifacts ? { artifacts } : {}) };
}

async function main() {
  const [, , first, ...rest] = process.argv;

  if (!first || first === 'help' || first === '--help' || first === '-h') {
    const requested = rest[0] || null;
    if (requested && !OPERATIONS[requested]) {
      fail([`${TOOL}: there is no "${requested}" operation.`, '', usage()]);
    }
    console.log(usage(requested || null));
    return;
  }

  const operation = OPERATIONS[first];
  if (!operation) {
    fail([
      `${TOOL}: there is no "${first}" operation. The operations are: ${Object.keys(OPERATIONS).join(', ')}.`,
      '',
      'Nothing was published.',
    ]);
  }

  const args = parseOperationArgs(operation, rest);
  checkRequired(first, operation, args);

  const context = { ...dispatchContext(), sessionId: harnessSessionId() };
  const payload = buildSubmission(first, operation, args, context);

  try {
    validateGatewayPayload(payload);
  } catch (err) {
    if (!(err instanceof GatewayValidationError)) throw err;
    fail([
      `${TOOL}: the "${first}" submission this tool built is not valid, so nothing was published:`,
      ...err.errors.map(e => `  - ${e}`),
      '',
      `Run \`${TOOL} help ${first}\` for this operation's arguments.`,
    ]);
  }

  const created = dataOf(payload);
  if (created && Array.isArray(created.blockedBy)) await checkBlockers(context, created.blockedBy);

  const stream = `vertair:gateway:${context.project}`;
  const envelope = buildEnvelope({
    kind: KIND.GATEWAY_OPERATION,
    project: context.project,
    taskId: context.taskId,
    contextId: context.contextId,
    payload,
  });

  const redisUrl = `redis://${process.env.REDIS_HOST || 'localhost'}:${process.env.REDIS_PORT || 6379}`;
  const client = createClient({ url: redisUrl, socket: boundedSocket(redisUrl) });
  client.on('error', err => console.error(`[${TOOL}] Redis error:`, err.message));

  try {
    await client.connect();
    const entryId = await client.xAdd(stream, '*', toStreamFields(envelope));
    // Only now is this message the one the next submission replies to. A
    // failure here has not lost the submission, and the exit status must say
    // so: this tool's own contract, in its usage text and in the a2a-submit
    // skill, is that a non-zero exit means nothing was published and the call
    // should be made again — and a re-run of `create-subtask` materialises a
    // second subtask, because handleCreateSubtask's idempotency key is the
    // envelope id, fresh on the re-run (V5.0 audit row 35). So this exits 0
    // and warns on stderr instead. What it costs is a flattened chain: the
    // next submission of this task chains to a superseded id, which taskStore
    // accepts — two messages off one accepted predecessor are siblings, not a
    // rejection.
    try {
      recordChain(chainFile(context.commonsDir), context.taskId, payload.message.messageId);
    } catch (chainErr) {
      console.error(
        `[${TOOL}] Published, but could not record the chain for task ${context.taskId}: ${chainErr.message}`
      );
    }
    const subtaskId = created && created.operation === 'create_subtask' ? created.subtaskId : undefined;
    if (subtaskId) {
      try {
        recordSubtask(subtasksFile(context.commonsDir), context.taskId, subtaskId);
      } catch (recordErr) {
        console.error(
          `[${TOOL}] Published, but could not record subtask ${subtaskId} for task ${context.taskId}: ${recordErr.message}. ` +
          'Core lists it under the story once it has created it.'
        );
      }
    }
    console.log(
      `Accepted: ${first} on task ${context.taskId} — ${stream} entry ${entryId} ` +
      `(message ${payload.message.messageId}, envelope ${envelope.messageId}` +
      `${subtaskId ? `, subtask ${subtaskId}` : ''})`
    );
  } catch (err) {
    console.error(`[${TOOL}] Failed to durably enqueue the "${first}" submission:`, err.message);
    process.exitCode = 1;
  } finally {
    await client.quit().catch(() => {});
  }
}

main().catch(err => {
  console.error(`[${TOOL}] ${err.stack || err.message}`);
  process.exit(1);
});
