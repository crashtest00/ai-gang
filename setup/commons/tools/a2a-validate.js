'use strict';

/**
 * Construction-time validation for everything published onto
 * `vertair:gateway:{project}` (V5.0 Deterministic Gateway Message Tooling
 * REQ-01, REQ-02, REQ-07).
 *
 * Both entry points of the publish tool run this before any `XADD`, so no
 * producer has to remember to call it first:
 *
 *   a2a-submit.js       the constructor an agent invokes with an operation
 *                       and its fields; validates what it built
 *   gateway-publish.js  the raw file/stdin entry point Jenkins and any
 *                       producer that already holds a message uses
 *
 * What it checks mirrors what the server does with the same payload, and it
 * is routed the same way: `services/scrummaster/src/gateway.js`'s
 * `dispatchGatewayOperation` branches on `operation === 'materializeDecomposition'`,
 * then `type === 'beta_deployed'`, then `type === 'pipeline_retry'`, then
 * falls through to `handleA2ASubmission`. `DEFINITIONS` below is that routing
 * table, and adding validation for a further structured action is a new entry
 * in it — no second checker and no third entry point (REQ-07).
 *
 * `beta_deployed` is that further structured action (V5.2 Canonical Delivery
 * State REQ-07, SUCCESS-04/AC-04): a non-agent producer's action, on the same
 * route `pipeline_retry` takes, with no A2A message shape. It is an entry
 * below and nothing else.
 *
 * Two rules here are deliberately stricter than the gateway handler, both
 * product-owner-approved (READINESS_DECISIONS.md item 4, spec REQ-02): a
 * `create_subtask` request must carry `description`, and it must carry
 * `agentFieldValue`. Source states both as required in every place an agent
 * can read them (setup/SCRUMMASTER_SPEC_v1.md's operations table,
 * setup/modules/core/instructions/refinement-agent.md); the handler's defaulting and its
 * derive-from-the-summary recovery stay in place as the platform's backstop
 * for producers that do not use this tool.
 *
 * Two further rules refuse here what the gateway refuses *after* the durable
 * write, which is the silent server-side refusal REQ-01 exists to close (V5.0
 * audit row 37): a submission's `role` must be `agent`, not merely one of A2A's
 * two roles, and a `data.operation` must be one the gateway routes. In both
 * cases the server drops the message with a `console.warn` no producer reads,
 * having already written it to the stream.
 *
 * That third class has a limit, and it is the one this file keeps having to
 * learn: the server must make the refusal *on that input*. Where a handler
 * never reads a field there is no server-side refusal to move earlier, so
 * refusing it here would refuse input the gateway simply ignores. Two checks
 * are gated on that and nothing else is: `data.operation`, read only in the
 * non-terminal, non-interrupted branch (V5.0 audit row 84), and
 * `data.reference`, which only three of the gateway's paths receive (row 113,
 * `strategy/v5.0/BUILD_DECISIONS.md` item 16, Management repository).
 */

const schema = require('./a2a-schema');

class GatewayValidationError extends Error {
  constructor(kind, errors) {
    super(`Invalid ${kind}: ${errors.join('; ')}`);
    this.name = 'GatewayValidationError';
    this.kind = kind;
    this.errors = errors;
  }
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

// ---------------------------------------------------------------------------
// The A2A submission: `{ state, message, artifacts? }`
// ---------------------------------------------------------------------------

// The `data` Part carries the requested operation and its fields; the gateway
// reads it the same way (`gateway.js` `handleA2ASubmission`).
function dataOf(message) {
  const part = (message && Array.isArray(message.parts) ? message.parts : [])
    .find(p => isPlainObject(p) && p.kind === 'data');
  return isPlainObject(part) && isPlainObject(part.data) ? part.data : null;
}

// `data.reference` is optional everywhere and consumed on three paths (a
// `comment` operation, a working-state submission with no `operation`, and the
// `input-required`/`auth-required` states). Producer documents show the object
// form; `gateway.js`'s formatReference also accepts a bare string, so both are
// well-formed here — shape only, and only when present.
function checkReference(reference, errors, path) {
  if (reference === undefined || reference === null) return;
  if (typeof reference === 'string') {
    if (!isNonEmptyString(reference)) errors.push(`${path} must be a non-empty string when given as a string`);
    return;
  }
  if (!isPlainObject(reference)) {
    errors.push(`${path} must be an object with a non-empty "file" string (an optional "function" string), or a non-empty string`);
    return;
  }
  if (!isNonEmptyString(reference.file)) errors.push(`${path}.file must be a non-empty string`);
  if (reference.function !== undefined && reference.function !== null && !isNonEmptyString(reference.function)) {
    errors.push(`${path}.function must be a non-empty string when present`);
  }
}

// v4.1 agent-artifact-automation.md REQ-01, mirrored from `gateway.js`'s
// validateReferenceShape: shape only, never whether an artifact id resolves —
// that depends on server-side state this tool cannot see.
function checkSubtaskReferences(data, errors, path) {
  const { specificationLink, artifactLinks } = data;

  if (specificationLink !== undefined && specificationLink !== null) {
    const wellFormed = isPlainObject(specificationLink)
      && isNonEmptyString(specificationLink.artifactId)
      && isNonEmptyString(specificationLink.requirementId);
    if (!wellFormed) {
      errors.push(`${path}.specificationLink is present but is not an object with non-empty "artifactId" and "requirementId" strings`);
    }
  }

  if (artifactLinks !== undefined && artifactLinks !== null) {
    const wellFormed = Array.isArray(artifactLinks) && artifactLinks.every(isNonEmptyString);
    if (!wellFormed) {
      errors.push(`${path}.artifactLinks is present but is not an array of non-empty artifact id strings`);
    }
  }
}

// Refinement Blockers and Write Sets REQ-01 to REQ-04: a create_subtask
// request's own id, its blockers and its declared write set. The gateway
// checks the shape of the same fields (REQ-05); the format of a path and of a
// service name is this file's, because the tool is where an agent can still
// correct it.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SERVICE_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

// The rule an entry breaks, or null. A trailing `/` marks a directory, so the
// empty segment that split() leaves after it is not a fault.
function brokenPathRule(entry) {
  if (entry === '') return 'is empty';
  if (entry.startsWith('/')) return 'starts with "/": a path is relative to the repository root';
  if (entry.includes('\\')) return 'contains a backslash: use "/" as the separator';
  if (entry.includes('*')) return 'contains "*": a path names one file, or a directory with a trailing "/", and has no wildcard';
  const segments = (entry.endsWith('/') ? entry.slice(0, -1) : entry).split('/');
  if (segments.some(segment => segment === '')) return 'has an empty path segment';
  if (segments.some(segment => segment === '.' || segment === '..')) return 'has a "." or ".." segment';
  return null;
}

function checkSubtaskDeclarations(data, errors, path) {
  const { subtaskId, blockedBy, writesFiles, writesServices } = data;

  if (subtaskId !== undefined && subtaskId !== null && !(typeof subtaskId === 'string' && UUID.test(subtaskId))) {
    errors.push(`${path}.subtaskId is present but is not a UUID`);
  }

  if (blockedBy !== undefined && blockedBy !== null) {
    if (!Array.isArray(blockedBy) || blockedBy.length === 0 || !blockedBy.every(isNonEmptyString)) {
      errors.push(`${path}.blockedBy is present but is not a non-empty array of non-empty subtask id strings`);
    }
  }

  const hasFiles = writesFiles !== undefined && writesFiles !== null;
  if (hasFiles) {
    if (!Array.isArray(writesFiles) || writesFiles.length === 0 || !writesFiles.every(e => typeof e === 'string')) {
      errors.push(`${path}.writesFiles is present but is not a non-empty array of path strings: leave it out to leave the write set undeclared`);
    } else {
      for (const entry of writesFiles) {
        const rule = brokenPathRule(entry);
        if (rule) errors.push(`${path}.writesFiles entry "${entry}" ${rule}`);
      }
    }
  }

  if (writesServices !== undefined && writesServices !== null) {
    if (!Array.isArray(writesServices) || writesServices.length === 0 || !writesServices.every(e => typeof e === 'string')) {
      errors.push(`${path}.writesServices is present but is not a non-empty array of service names: leave it out when the subtask changes no service`);
    } else {
      for (const entry of writesServices) {
        if (!SERVICE_NAME.test(entry)) {
          errors.push(`${path}.writesServices entry "${entry}" is not a service name: lower-case letters, digits and single hyphens, such as "database"`);
        }
      }
    }
    if (!hasFiles) {
      errors.push(`${path}.writesServices is given without writesFiles: a set with unknown files is not a declared set`);
    }
  }
}

// The operations `gateway.js`'s `handleA2ASubmission` switch routes. Anything
// else falls to its `default`, which calls reportUnsupportedOperation — after
// the entry is already durably on the stream. `undefined` is the plain-progress
// path and is not in this list because absence is not a value.
//
// The last six are PM Agents' (PM Agents REQ-12, REQ-14, REQ-15, REQ-17,
// REQ-25; `create_link`, Shovel Ready Audit Story REQ-01). The gateway carries them out only for a PM Agent task and reports
// them as unsupported from any other; that is decided by the work item's
// current assignee, which this tool cannot see, so here they are checked for
// their fields alone.
const ROUTED_OPERATIONS = [
  'comment', 'reassign', 'create_subtask',
  'create_work_item', 'add_artifact_link', 'create_person_task', 'record_decision', 'update_open_decision',
  'create_link',
];

// The statuses `gateway.js`'s `handleCreateWorkItem` accepts, and the fields of
// the `storyDetail` it forwards (Story Foundry E6; Shovel Ready Audit Story
// Escalation 10).
const CREATE_WORK_ITEM_STATUSES = ['proposed', 'ready', 'waiting-on-dependency'];
const STORY_DETAIL_FIELDS = [
  'behavior', 'acceptanceCriteria', 'constraints', 'edgeCases', 'outOfScope', 'valueHypothesis', 'testMeasurement',
];

// `handleA2ASubmission` only reaches that switch, and so only reads
// `data.operation`, in the non-terminal, non-interrupted branch: a
// `completed`/`failed`/`canceled`/`rejected` submission is handled by
// handleCompleted/handleTerminalFailure, and an `input-required`/
// `auth-required` one by handleInterrupted — neither branch looks at
// `operation` at all, routed or not. Refusing an unrouted operation on one
// of those submissions would refuse input the gateway simply ignores, which
// is outside every class of divergence REQ-05 admits (see the header).
function gatewayReadsOperation(state) {
  return !schema.TERMINAL_STATES.includes(state) && !schema.INTERRUPTED_STATES.includes(state);
}

// `handleA2ASubmission` reads `data.reference` once (`gateway.js:375`) and
// passes it on three paths only: handleInterrupted (`:378`), and
// postFormattedComment for a `comment` (`:391`) or for a plain progress note
// (`:404`). handleCompleted, handleTerminalFailure, handleReassign and
// handleCreateSubtask never receive it, so a malformed reference on one of those
// submissions is input the gateway ignores. REQ-05's justification for refusing
// it — that `formatReference` accepts anything and would post a comment built
// from whatever was supplied — reaches exactly the paths that render it.
// `create_subtask`'s own reference fields are a different pair and keep their
// own check (V5.0 audit row 113).
function gatewayReadsReference(state, operation) {
  if (schema.INTERRUPTED_STATES.includes(state)) return true;
  if (schema.TERMINAL_STATES.includes(state)) return false;
  return operation === 'comment' || operation === undefined;
}

// REQ-02 — the fields the corresponding gateway handler requires for the
// requested operation, on top of the message shape REQ-01 checks.
function checkOperationFields(payload, errors) {
  const data = dataOf(payload.message);
  const path = 'message.parts[data].data';

  const operation = data ? data.operation : undefined;

  if (data && gatewayReadsReference(payload.state, operation)) {
    checkReference(data.reference, errors, `${path}.reference`);
  }

  if (gatewayReadsOperation(payload.state) && operation !== undefined && !ROUTED_OPERATIONS.includes(operation)) {
    errors.push(
      `${path}.operation must be one of ${ROUTED_OPERATIONS.join('/')}, or absent for a plain progress note` +
      ` — the gateway refuses any other operation after the submission is already durably written`
    );
  }

  // Behind the same guard as the allow-list above, and for the same reason:
  // these fields are what `handleCreateSubtask` and `handleReassign` require,
  // and `handleA2ASubmission` reaches those two handlers only from the
  // non-terminal, non-interrupted `switch (operation)` branch. Its other three
  // branches — handleInterrupted for `input-required`/`auth-required`,
  // handleCompleted for `completed`, handleTerminalFailure for
  // `failed`/`canceled`/`rejected` — never look at `operation`, so they never
  // read `summary`, `description` or `agentFieldValue` either. Requiring them
  // on such a submission would refuse input the gateway simply ignores, which
  // the header above promises this file does not do (V5.0 audit row 84).
  if (gatewayReadsOperation(payload.state)) {
    if (operation === 'create_subtask') {
      if (!isNonEmptyString(data.summary)) errors.push(`${path}.summary must be a non-empty string for the "create_subtask" operation`);
      // Stricter than the handler, by approved decision — see the header.
      if (!isNonEmptyString(data.description)) errors.push(`${path}.description must be a non-empty string for the "create_subtask" operation`);
      if (!isNonEmptyString(data.agentFieldValue)) errors.push(`${path}.agentFieldValue must be a non-empty string for the "create_subtask" operation`);
      checkSubtaskReferences(data, errors, path);
      checkSubtaskDeclarations(data, errors, path);
    }

    if (operation === 'reassign') {
      if (!isNonEmptyString(data.agentFieldValue)) errors.push(`${path}.agentFieldValue must be a non-empty string for the "reassign" operation`);
    }

    // The fields gateway.js's PM Agent handlers require (PM Agents REQ-12,
    // REQ-14, REQ-15, REQ-17, REQ-25), each refused there with a comment
    // after the entry is durably written.
    const required = (fields, op) => {
      for (const field of fields) {
        if (!isNonEmptyString(data[field])) errors.push(`${path}.${field} must be a non-empty string for the "${op}" operation`);
      }
    };
    const optional = (fields, op) => {
      for (const field of fields) {
        if (data[field] !== undefined && !isNonEmptyString(data[field])) {
          errors.push(`${path}.${field} is present but is not a non-empty string for the "${op}" operation`);
        }
      }
    };

    if (operation === 'create_work_item') {
      required(['type', 'displayName'], operation);
      // Only a story may be created without a parent (Story Foundry REQ-01).
      if (data.parentId !== undefined || data.type !== 'story') required(['parentId'], operation);
      optional(['agentFieldValue'], operation);
      if (data.description !== undefined && typeof data.description !== 'string') {
        errors.push(`${path}.description is present but is not a string for the "create_work_item" operation`);
      }
      if (!CREATE_WORK_ITEM_STATUSES.includes(data.status)) {
        errors.push(`${path}.status must be "proposed", "ready" or "waiting-on-dependency" for the "create_work_item" operation`);
      }
      if (data.storyDetail !== undefined) {
        if (!isPlainObject(data.storyDetail)) {
          errors.push(`${path}.storyDetail is present but is not an object for the "create_work_item" operation`);
        } else {
          for (const field of STORY_DETAIL_FIELDS) {
            if (data.storyDetail[field] !== undefined && typeof data.storyDetail[field] !== 'string') {
              errors.push(`${path}.storyDetail.${field} is present but is not a string for the "create_work_item" operation`);
            }
          }
        }
      }
      if (data.specificationLink !== undefined) checkSubtaskReferences({ specificationLink: data.specificationLink }, errors, path);
    }

    if (operation === 'create_link') required(['fromWorkItemId', 'toWorkItemId', 'linkType'], operation);

    if (operation === 'add_artifact_link') required(['workItemId', 'artifactId'], operation);

    if (operation === 'create_person_task') {
      required(['assigneeUser', 'parentId', 'displayName', 'description'], operation);
      optional(['artifactId', 'recordTaskDescription'], operation);
    }

    if (operation === 'record_decision' && !isPlainObject(data.record)) {
      errors.push(`${path}.record must be an object, the decision record, for the "record_decision" operation`);
    }

    if (operation === 'update_open_decision') {
      const text = (payload.message.parts || []).find(p => isPlainObject(p) && p.kind === 'text');
      if (!text || !isNonEmptyString(text.text)) {
        errors.push('message.parts must carry a non-empty text Part, the comment, for the "update_open_decision" operation');
      }
      if (data.close !== undefined && typeof data.close !== 'boolean') {
        errors.push(`${path}.close is present but is not true or false for the "update_open_decision" operation`);
      }
    }
  }

  // A `completed` submission's optional pull-request Artifact: `handleCompleted`
  // reads the PR url out of its `file` Part, so an artifact by that name with
  // no reachable uri posts a comment that says "PR opened" and names nothing.
  if (payload.state === 'completed') {
    for (const [i, artifact] of (payload.artifacts || []).entries()) {
      if (!isPlainObject(artifact) || artifact.name !== 'pull-request') continue;
      const filePart = (Array.isArray(artifact.parts) ? artifact.parts : [])
        .find(p => isPlainObject(p) && p.kind === 'file');
      if (!filePart || !isNonEmptyString(filePart.file && filePart.file.uri)) {
        errors.push(`artifacts[${i}] is named "pull-request" and must carry a file Part whose file.uri is a non-empty string`);
      }
    }
  }
}

// REQ-01 — the submission's own `state`, the message shape in full, and every
// artifact, by the same rules a2a-schema.js enforces server-side.
function checkA2ASubmission(payload, errors) {
  if (!schema.TASK_STATES.includes(payload.state)) {
    errors.push(`state must be one of ${schema.TASK_STATES.join('/')}`);
  }
  try {
    schema.validateMessage(payload.message);
  } catch (err) {
    errors.push(err.message);
  }
  // Stricter than `schema.MESSAGE_ROLES`, which allows both A2A roles because
  // the schema describes messages in both directions. A submission is an agent
  // reporting on its own task: `handleA2ASubmission` drops any other role with a
  // `console.warn`, after the durable write, so `role: 'client'` is accepted
  // here today and silently does nothing.
  if (isPlainObject(payload.message) && payload.message.role !== 'agent') {
    errors.push('message.role must be "agent" — a submission is an agent reporting on its own task, and the gateway drops any other role after the submission is already durably written');
  }
  for (const [i, artifact] of (payload.artifacts || []).entries()) {
    try {
      schema.validateArtifact(artifact, `artifacts[${i}]`);
    } catch (err) {
      errors.push(err.message);
    }
  }
  // Only worth reading the data Part once the message itself is sound.
  if (errors.length === 0) checkOperationFields(payload, errors);
}

// The promoted pull requests both Jenkins messages carry in place of the
// tracker key the regex used to find (V5.2 REQ-01). A promoted commit with no
// merged pull request is carried as its SHA and resolves to nothing, which
// core records as unresolved — so an entry's shape is checked, never its
// resolvability, which depends on server-side state this tool cannot see.
// The array may be empty: a dev build can promote only direct commits.
function checkPromotedReferences(payload, errors, kind) {
  const { pull_requests: references } = payload;
  if (!Array.isArray(references)) {
    errors.push(`pull_requests must be an array of pull-request URLs (or commit SHAs, for a promoted commit with no merged pull request) for a "${kind}" message`);
    return;
  }
  for (const [i, reference] of references.entries()) {
    if (!isNonEmptyString(reference)) {
      errors.push(`pull_requests[${i}] must be a non-empty string for a "${kind}" message`);
    }
  }
}

// The branch of each pull request a Jenkins message names (Delivery Monitoring
// REQ-08): an object from the pull request's URL to its branch. A build that
// knows no branch leaves the field out, so an older build file stays valid.
function checkBranches(payload, errors, kind) {
  const { branches } = payload;
  if (branches === undefined) return;
  if (branches === null || typeof branches !== 'object' || Array.isArray(branches)) {
    errors.push(`branches must be an object from pull-request URL to branch name when present on a "${kind}" message`);
    return;
  }
  for (const [url, branch] of Object.entries(branches)) {
    if (!isNonEmptyString(url) || !isNonEmptyString(branch)) {
      errors.push(`branches[${JSON.stringify(url)}] must name a pull request and hold a non-empty branch name for a "${kind}" message`);
    }
  }
}


// ---------------------------------------------------------------------------
// The routing table (REQ-07)
// ---------------------------------------------------------------------------

// One entry per structured action carried on the gateway stream, in the order
// `gateway.js`'s dispatchGatewayOperation tests them. `matches` is that
// function's own branch condition; `check` pushes a field-naming message per
// problem. Extending the tool to a further action is an entry here and nothing
// else. The last entry has no `matches`: it is the fall-through, the same way
// `handleA2ASubmission` is the server's.
//
// "An entry here and nothing else" is true of the *validation*, with two
// footnotes about the rest of the tool (V5.0 audit row 48):
//
//  1. The transport envelope's `taskId` comes from `gateway-publish.js`'s own
//     fallback chain (`payload.message?.taskId || payload.ticket_key || ...`),
//     so a further action that carries its own id field needs that chain
//     extended too, or its entries reach the stream with a null taskId.
//  2. Both entry points hard-code `kind: KIND.GATEWAY_OPERATION`
//     (`a2a-submit.js`, `gateway-publish.js`), which makes
//     dispatchGatewayOperation's `KIND.TASK_STATUS` branch unreachable from
//     either of them — a future `task_status` producer needs a `kind` argument,
//     not just an entry below.
const DEFINITIONS = [
  {
    // `gateway.js` -> handleMaterializeDecomposition -> dependencies.js
    // materializeDecomposition, which requires exactly these two. The array
    // may be empty, as it may be there: anything narrower would refuse a
    // payload the gateway accepts.
    id: 'materializeDecomposition',
    matches: payload => payload.operation === 'materializeDecomposition',
    check(payload, errors) {
      if (!isNonEmptyString(payload.parentWorkItemId)) {
        errors.push('parentWorkItemId must be a non-empty string for the "materializeDecomposition" operation');
      }
      if (!Array.isArray(payload.subtasks)) {
        errors.push('subtasks must be an array for the "materializeDecomposition" operation');
      }
    },
  },
  {
    // Jenkins' successful post-merge dev build (setup/Jenkinsfile.template's
    // beta-promotion stage) -> gateway.js's relay -> core's
    // recordBetaDeployment, which reads the promoted pull requests, the
    // deployed SHA, the build identifier, the build URL and the beta URL
    // (V5.2 REQ-01). The deployed SHA and the build identifier are what
    // core deduplicates the deployment on, so neither may be empty; the
    // beta URL is the one value core cannot derive, since Jenkins builds it
    // from the project name.
    id: 'beta_deployed',
    matches: payload => payload.type === 'beta_deployed',
    check(payload, errors) {
      for (const field of ['deployed_sha', 'build_identifier', 'build_url', 'beta_url']) {
        if (!isNonEmptyString(payload[field])) {
          errors.push(`${field} must be a non-empty string for a "beta_deployed" message`);
        }
      }
      checkPromotedReferences(payload, errors, 'beta_deployed');
      checkBranches(payload, errors, 'beta_deployed');
    },
  },
  {
    // Jenkins' pipeline-failure handler (setup/Jenkinsfile.template's
    // `post { failure { ... } }`) -> gateway.js's relay -> core's
    // recordPipelineFailure, which resolves the promoted pull requests to
    // canonical work items and publishes the retry with the canonical id.
    // The tracker key this message used to carry is gone with the regex
    // that found it (V5.2 REQ-01), so there is no key field left to check;
    // what the handler reads now is the reference list, the build URL and
    // the build number.
    id: 'pipeline_retry',
    matches: payload => payload.type === 'pipeline_retry',
    check(payload, errors) {
      checkPromotedReferences(payload, errors, 'pipeline_retry');
      // core defaults both to null, so they are optional; an empty string is
      // what a broken `jq` interpolation produces, and that is worth naming
      // rather than forwarding.
      for (const field of ['build_url', 'build_number']) {
        const value = payload[field];
        if (value !== undefined && value !== null && !isNonEmptyString(value) && typeof value !== 'number') {
          errors.push(`${field} must be a non-empty string when present on a "pipeline_retry" message`);
        }
      }
      checkBranches(payload, errors, 'pipeline_retry');
      // Delivery Monitoring REQ-06: the mark is `true` or absent, and the head
      // commit is the full hash, which ScrumMaster keys a rebuild on.
      if (payload.infrastructure !== undefined && payload.infrastructure !== true) {
        errors.push('infrastructure must be true when present on a "pipeline_retry" message');
      }
      if (payload.head_commit !== undefined
          && !(typeof payload.head_commit === 'string' && /^[0-9a-f]{40}$/.test(payload.head_commit))) {
        errors.push('head_commit must be a full commit hash of 40 hexadecimal characters when present on a "pipeline_retry" message');
      }
    },
  },
  {
    // Jenkins' jenkins/scripts/merged-branches.sh, which found a commit on the
    // branch of a pull request that had already merged -> gateway.js's relay ->
    // core's recordLateBranchPush, which comments on the work items that
    // recorded the pull request (Repository Hygiene REQ-04). core deduplicates
    // the comment on the pull request and the commit, so the commit must be
    // the full hash.
    id: 'late_branch_push',
    matches: payload => payload.type === 'late_branch_push',
    check(payload, errors) {
      for (const field of ['pull_request', 'branch', 'head_commit']) {
        if (!isNonEmptyString(payload[field])) {
          errors.push(`${field} must be a non-empty string for a "late_branch_push" message`);
        }
      }
      if (isNonEmptyString(payload.head_commit) && !/^[0-9a-f]{40}$/.test(payload.head_commit)) {
        errors.push('head_commit must be a full commit hash of 40 hexadecimal characters for a "late_branch_push" message');
      }
    },
  },
  {
    id: 'a2a_submission',
    check: checkA2ASubmission,
  },
];

function definitionFor(payload) {
  return DEFINITIONS.find(d => !d.matches || d.matches(payload));
}

/**
 * Validate one gateway payload, whichever producer built it. Returns the
 * payload unchanged; throws GatewayValidationError, whose `.errors` is one
 * field-naming message per problem, when it is not publishable.
 */
function validateGatewayPayload(payload) {
  if (!isPlainObject(payload)) {
    throw new GatewayValidationError('gateway payload', ['the payload must be a JSON object']);
  }
  const definition = definitionFor(payload);
  const errors = [];
  definition.check(payload, errors);
  if (errors.length) throw new GatewayValidationError(definition.id, errors);
  return payload;
}

module.exports = {
  GatewayValidationError,
  validateGatewayPayload,
};
