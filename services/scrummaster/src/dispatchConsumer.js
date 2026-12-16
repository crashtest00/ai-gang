'use strict';

// Dispatch is triggered by canonical domain events, not by ingestion path.
// A work item's transition into a dispatch-eligible state MUST trigger
// agent dispatch via the SAME mechanism regardless of which mode or
// ingress produced that transition — an externally-originated event
// validated by core, a Django Admin Panel write, or any
// future ingress. This is that single mechanism: one durable Streams
// consumer on core's outbound canonical-event stream
// (aigang:workitems:{project}:events), as one consumer group among the
// groups any interested subscriber creates there.
//
// Every side effect this module performs is a canonical one, decided in
// Django and executed here against the canonical store or Jenkins. From v5.1
// no ScrumMaster module calls an external tracker at all (REQ-04, REQ-05), so
// the side-effect events this consumer acts on are the canonical ones alone:
// a cleared-block redispatch, and a release event it can resolve to a
// canonical work item.
//
// Known simplification (flagged in the final report): dispatch-eligibility
// below checks `status === 'ready'` literally rather than resolving a
// project's custom status configuration to its baseline — ScrumMaster has
// no local copy of ProjectStatusConfig and no HTTP endpoint currently
// exposes it. A project
// using ONLY the ten fixed minimum-vocabulary statuses (the common case,
// and the only case any test in this repo exercises) is unaffected; a
// project that renames 'ready' via a custom status would not dispatch
// through this literal check.

const redis = require('./redis');
const registry = require('./registry');
const streams = require('./streams');
const canonicalWorkItems = require('./canonicalWorkItems');
const taskStore = require('./a2a/taskStore');
const handlers = require('./handlers');
const { buildTaskPrompt, buildUnblockPrompt, buildRetryPrompt } = require('./prompt');
const dispatchContext = require('./dispatchContext');

const consumers = [];

async function startDispatchConsumers() {
  const client = redis.getClient();
  const consumerName = process.env.SCRUMMASTER_CONSUMER_ID || require('os').hostname();

  for (const projectName of registry.getProjectNames()) {
    const stream = registry.workItemEventStreamName(projectName);
    const consumer = streams.createConsumer(client, {
      stream,
      group: registry.DISPATCH_GROUP,
      consumerName,
      handler: envelope => handleWorkItemEventEnvelope(envelope, projectName),
    });
    await consumer.start();
    consumers.push(consumer);
    console.log(`[dispatch] Consuming ${stream} as ${registry.DISPATCH_GROUP}/${consumerName}`);
  }
}

async function stopDispatchConsumers() {
  await Promise.all(consumers.splice(0).map(c => c.stop()));
}

// Map a canonical work item (core's full-record HTTP shape,
// serializers.serialize_work_item_full) into the "issue"-shaped object the
// dispatchTask/buildTaskPrompt/buildUnblockPrompt/buildRetryPrompt pipeline
// takes. From v5.1 this is the only such object ScrumMaster ever builds, in
// every mode, and every name on it is a canonical one.
//
// `mode` is the project's own configuration (canonicalWorkItems.getMode's
// result) or null. It decides two display-only fields and nothing else: the
// work item's `externalKey`, carried for the prompt's `External key:` line
// and set only for a project in Jira mode, and the project's own tracker key.
// Neither is read to resolve anything, here or anywhere else in ScrumMaster
// (REQ-07).
function issueLikeFromCanonical(full, mode = null) {
  const detail = full.storyDetail || {};
  const jiraMode = !!mode && mode.mode === 'jira';
  return {
    key: full.id,
    externalKey: jiraMode ? (full.external_key || null) : null,
    jiraProjectKey: (mode && mode.jiraProjectKey) || null,
    projectName: full.project,
    parent: full.parent_id || null,
    summary: full.display_name,
    description: full.description || '',
    status: full.status,
    type: full.type,
    agent: full.assignee_agent_id,
    behavior: detail.behavior || null,
    acceptanceCriteria: detail.acceptance_criteria || null,
    constraints: detail.constraints || null,
    edgeCases: detail.edge_cases || null,
    outOfScope: detail.out_of_scope || null,
    comments: (full.comments || []).map(c => ({ author: c.author, body: c.body, timestamp: c.created_at })),
    // v4.1 agent-artifact-automation.md REQ-04 (build brief §1b
    // carry-forward 1) — the `?full=true` read already returns both
    // (serializers.serialize_work_item_full), so no read-API change was
    // needed; this mapping was the only place dropping them.
    specificationLink: full.specification_link
      ? { artifactId: full.specification_link.artifact_id, requirementId: full.specification_link.requirement_id }
      : null,
    artifactLinks: (full.artifact_links || []).map(l => l.artifact_id),
  };
}

// The canonical record IS the full record, in every mode: from v5.1 no
// ScrumMaster module reads a tracker (REQ-05), so there is no live issue to
// fetch and no branch on a work item's external key. The project's mode is
// read for one reason only — whether the issue-like object carries the work
// item's external key and the project's tracker key for display
// (issueLikeFromCanonical above).
async function issueLikeFor(full) {
  const mode = await canonicalWorkItems.getMode(full.project);
  return issueLikeFromCanonical(full, mode);
}

// One arrival at 'ready' is one dispatch, whichever events report it (BF-053).
// An agent that creates a subtask and moves it proposed -> ready a moment later
// produces a work_item.created and a work_item.status_changed that can both
// read the item as 'ready'; each carries its own messageId, so neither the
// event id nor the publish's dedupeKey built from it tells them apart.
//
// What both reads share is the status-history row that moved the item to
// 'ready': core appends one for every status write, the creating one included
// (store.py's _append_history), and returns the rows in its full read. So
// the arrival is identified by that row's id. Only when no such row is there
// (a record with no status history) does it fall back to the triggering
// event's own messageId, which is the per-event behaviour this replaced.
function readyArrivalId(full, envelope) {
  const statusRows = (full.history || []).filter(h => h.field === 'status');
  const last = statusRows[statusRows.length - 1];
  if (last && last.id && last.new_value === 'ready') return `ready:${full.id}:${last.id}`;
  return `event:${envelope.messageId}`;
}

// Long enough for a dead-lettered event replayed within the dead-letter
// retention (30 days, streams.trimDeadLetters) still to find its claim.
const ARRIVAL_CLAIM_TTL_SECONDS = 30 * 24 * 60 * 60;

// Claim an arrival for one triggering event, atomically (SET NX), before the
// Task is read or touched. Returns true when this event holds the claim: it
// took it now, or it took it on an earlier attempt and this is a retry of the
// same event (same messageId), which must be free to finish work a partial
// failure left undone. A different event reporting the same arrival gets
// false and does nothing.
async function claimArrival(arrivalId, envelope) {
  const client = redis.getClient();
  const key = `aigang:dispatch:arrival:${arrivalId}`;
  const claimant = String(envelope.messageId);
  const taken = await client.set(key, claimant, { NX: true, EX: ARRIVAL_CLAIM_TTL_SECONDS });
  if (taken === 'OK') return true;
  return (await client.get(key)) === claimant;
}

// A person's task: a work item with a User Assignee and no Agent Assignee
// (human-work-items.md REQ-05). Nothing dispatches it on any path; each event
// that reaches it writes this one line instead of skipping in silence. The
// record of the task is the item's own User Assignee and its history row.
// Written by maybeDispatch for a created or status-changed event — so a
// status change, which also runs maybeRedispatchForRework, still writes one
// line — and by handleBlockedClearedSideEffect for a cleared block. The
// pipeline retry's line is gateway.js's.
function logPersonsTask(full, trigger) {
  if (full.assignee_agent_id || !full.assignee_user) return;
  console.log(
    `[dispatch] ${full.id} is a person's task (User Assignee "${full.assignee_user}") — ` +
    `${trigger} dispatches no agent`
  );
}

async function maybeDispatch(workItemId, envelope) {
  if (!workItemId) return;
  const full = await canonicalWorkItems.getWorkItem(workItemId, { full: true });
  if (!full) return;
  logPersonsTask(full, 'this event');
  if (!full.assignee_agent_id) return;
  if (full.status !== 'ready') return;

  const agent = registry.getAgent(full.assignee_agent_id);
  if (!agent) {
    console.error(`[dispatch] Unknown agent "${full.assignee_agent_id}" for work item ${workItemId} — skipping dispatch`);
    return;
  }

  const arrivalId = readyArrivalId(full, envelope);
  if (!(await claimArrival(arrivalId, envelope))) {
    console.log(`[dispatch] ${workItemId}'s arrival at ready (${arrivalId}) is already claimed by another event — not dispatching again`);
    return;
  }

  const issueLike = await issueLikeFor(full);
  // Retrieved before the Task is read, and before dispatchTask is called: the
  // awaited retrieval must not sit between reading whether the work item has a
  // Task and dispatchTask registering or reopening it, or two consumers
  // dispatching one work item could both read it as new (I-07).
  const { retrieved, record: memoryRecord } = await dispatchContext.retrieveForDispatch(issueLike);
  const isRefinement = full.assignee_agent_id === 'refinement-agent';
  const existingTask = taskStore.getTaskById(issueLike.key);

  let promptFactory;
  if (isRefinement) {
    // The Refinement Agent always gets the full task prompt (with the
    // project's allowed-agent set), never the bare unblock prompt, whether
    // this is the story's first dispatch or a redispatch after its required
    // fields were filled in.
    const allowedAgents = registry.getEffectiveAgents(full.project);
    promptFactory = (task, message) => buildTaskPrompt(issueLike, agent, { allowedAgents, task, message, retrieved });
  } else if (!existingTask) {
    // A fresh dispatch: the first time this item has ever been assigned a
    // Task.
    promptFactory = (task, message) => buildTaskPrompt(issueLike, agent, { task, message, retrieved });
  } else {
    // A dev-agent item reaching 'ready' again after already having a Task
    // (e.g. a dependency-blocked subtask unblocked, then re-readied) —
    // resume via the BLOCKED-marker search.
    const blockedMarker = await handlers.findBlockedMarker(issueLike.key);
    promptFactory = (task, message) => buildUnblockPrompt(issueLike, agent, task, message, blockedMarker, retrieved);
  }

  // Keyed on the arrival, not the event: a retry of the claiming event then
  // finds its first attempt's publish already made and adds no second Task
  // message (streams.publish's dedupeKey).
  await handlers.dispatchTask(issueLike, agent, { dispatchId: arrivalId, promptFactory, memoryRecord });

  // Post-dispatch, the work item must stop reading as merely waiting to be
  // picked up: an agent now has it, and the only place an operator can see
  // that is the item's own status. So the item itself is moved to
  // 'in-progress' — for every dispatch made here, in every mode, refinement
  // included: nothing else ever moves it off 'ready', and an item being
  // decomposed is being worked just as much as one being implemented. Until
  // this, an item could be dispatched, worked, and have a pull request
  // opened on it while still displaying as ready to pick up.
  //
  // One command, no mode branch (REQ-04): for a project in Jira mode core's
  // own write gate refuses this command and dead-letters it as
  // WRITE_GATE_REJECTED, which is what "Jira mode is off" means in v5.1 —
  // ScrumMaster publishes the same canonical command either way and decides
  // nothing about the tracker.
  //
  // That transition echoes back as a status-changed event this same
  // consumer reads. It costs nothing and repeats nothing: maybeDispatch's
  // own `status !== 'ready'` guard above rejects the echo, and
  // maybeRedispatchForRework acts only on an 'in-review' -> 'in-progress'
  // history entry, which this is not.
  await canonicalWorkItems.publishCommand(full.project, {
    command: 'transitionStatus', actor: full.assignee_agent_id, workItemId: full.id, status: 'in-progress',
  });
}

// A human sent a work item back for rework after review. Detected from the
// item's own append-only history — the canonical status_changed event and the
// history row behind it are all this needs.
async function maybeRedispatchForRework(workItemId, envelope) {
  if (!workItemId) return;
  const full = await canonicalWorkItems.getWorkItem(workItemId, { full: true });
  if (!full || full.status !== 'in-progress' || !full.assignee_agent_id) return;

  const statusHistory = (full.history || []).filter(h => h.field === 'status');
  const last = statusHistory[statusHistory.length - 1];
  if (!last || last.old_value !== 'in-review' || last.new_value !== 'in-progress') return;

  const agent = registry.getAgent(full.assignee_agent_id);
  if (!agent) return;

  const issueLike = await issueLikeFor(full);
  const { retrieved, record: memoryRecord } = await dispatchContext.retrieveForDispatch(issueLike);
  await handlers.dispatchTask(issueLike, agent, {
    dispatchId: envelope.messageId,
    promptFactory: (task, message) => buildRetryPrompt(issueLike, agent, { kind: 'human_rework' }, task, message, retrieved),
    memoryRecord,
  });
}

// A cleared block on a dev-agent work item already mid-implementation —
// redispatch as a continuation using the BLOCKED-marker search, without
// touching status (Django never attempted a status transition for this
// case — see webhook_consumer.py's `_handle_blocked_field_change`).
async function handleBlockedClearedSideEffect(workItemId, envelope) {
  if (!workItemId) return;
  const full = await canonicalWorkItems.getWorkItem(workItemId, { full: true });
  if (full) logPersonsTask(full, 'the cleared block');
  if (!full || !full.assignee_agent_id) return;

  const agent = registry.getAgent(full.assignee_agent_id);
  if (!agent) return;

  const issueLike = await issueLikeFor(full);
  const blockedMarker = await handlers.findBlockedMarker(issueLike.key);
  const { retrieved, record: memoryRecord } = await dispatchContext.retrieveForDispatch(issueLike);
  await handlers.dispatchTask(issueLike, agent, {
    dispatchId: envelope.messageId,
    promptFactory: (task, message) => buildUnblockPrompt(issueLike, agent, task, message, blockedMarker, retrieved),
    memoryRecord,
  });
}

// Route one release event to its Jenkins job, or log it as unresolved.
//
// A release event ScrumMaster can act on names a canonical work item
// (`workItemId`). Every release event `core` publishes does, in every mode
// (V5.2 Canonical Delivery State REQ-08): in local mode from
// `store.py`'s `publish_release_event`, the one writer of every release event
// in both modes (release-mode-parity.md REQ-10), called from the status
// transition in local mode and from `webhook_consumer.py`'s release handlers
// in Jira mode, each event carrying the materialized Release's
// canonical id and, as `project`, the project it belongs to — the former
// Jira-mode early return here (which used to read the project's mode and
// decline every such event, because nothing published one with a
// `workItemId` before this stage) is gone, so this function triggers
// Jenkins the same way for either mode. One kind still cannot be acted on:
//
//  - one carrying no `workItemId`, which `core` would publish straight
//    from a tracker webhook it could not resolve and identify by an
//    external key alone, if one ever reached this consumer.
//
// It is not rebuilt from the canonical replica, because the local-mode
// sibling relies on Django having already run its own gates (REQ-04). It
// is logged at error level, naming the kind, and triggers no Jenkins job.
async function routeReleaseEvent(data, projectName) {
  const { kind, workItemId, project } = data;

  if (!workItemId) {
    console.error(
      `[dispatch] Unresolved release event (kind "${kind}") on ${projectName} — it names no canonical work item, ` +
      `so no Jenkins job was triggered`
    );
    return;
  }

  const ref = { workItemId, project };
  if (kind === 'requested') {
    await handlers.handleReleaseRequested(ref);
  } else if (kind === 'abandoned') {
    await handlers.handleReleaseAbandoned(ref);
  } else if (kind === 'done') {
    await handlers.handleDone(ref);
  }
}

// The outbound event stream is a fan-out: every event type
// core emits arrives here, not just the ones this consumer
// acts on, so a non-matching event type is expected and silently ignored.
async function handleWorkItemEventEnvelope(envelope, projectName) {
  const payload = envelope.payload || {};
  const eventType = payload.eventType;
  const data = payload.data || {};

  if (eventType === 'work_item.created' || eventType === 'work_item.status_changed') {
    await maybeDispatch(data.id, envelope);
    if (eventType === 'work_item.status_changed') {
      await maybeRedispatchForRework(data.id, envelope);
    }
    return;
  }

  if (eventType === 'work_item.jira_side_effect') {
    // `blocked_cleared` is the one side-effect kind ScrumMaster acts on from
    // v5.1. Every other kind is recorded by core and has no consumer here
    // until v5.2's writer.
    const { kind } = data;
    if (kind === 'blocked_cleared') {
      await handleBlockedClearedSideEffect(payload.workItemId, envelope);
    }
    return;
  }

  if (eventType === 'work_item.jira_release_event') {
    await routeReleaseEvent(data, projectName);
    return;
  }

  // work_item.jira_event_received, work_item.assigned, work_item.comment_added,
  // etc. — recorded by core already; nothing for this
  // consumer to do.
}

module.exports = {
  startDispatchConsumers,
  stopDispatchConsumers,
  handleWorkItemEventEnvelope,
  maybeDispatch,
  maybeRedispatchForRework,
  handleBlockedClearedSideEffect,
  issueLikeFromCanonical,
  // Exported for gateway.js's restored pipeline-retry redispatch (V5.2
  // Canonical Delivery State REQ-01), which "follows dispatchConsumer.js's
  // canonical pattern". Exported rather than reimplemented so the ONE mode
  // read this module keeps (line 112, the dispatch prompt's display line,
  // REQ-09's kept exception) stays the only one: a second caller building
  // its own issue-like object would need its own getMode call, which is
  // exactly the mode leak REQ-09's search forbids.
  issueLikeFor,
};
