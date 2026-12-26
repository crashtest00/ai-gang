'use strict';

// Dispatch is triggered by canonical domain events, not by ingestion path.
// A work item's transition into a dispatch-eligible state MUST trigger
// agent dispatch via the SAME mechanism regardless of which mode or
// ingress produced that transition — an externally-originated event
// validated by core, a Django Admin Panel write, or any
// future ingress. This is that single mechanism: one durable Streams
// consumer on core's outbound canonical-event stream
// (vertair:workitems:{project}:events), as one consumer group among the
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
const { buildTaskPrompt, buildUnblockPrompt, buildResumedPrompt, buildRetryPrompt, withLastSessionSection, oneLine } = require('./prompt');
const dispatchContext = require('./dispatchContext');
const lifecycle = require('./lifecycle');
const { resolveDispatch } = require('./dispatchResolver');
const admission = require('./admission');
const rework = require('./rework');
const storyChecks = require('./storyChecks');
const { criteriaOf } = require('./criteria');
const {
  QUALITY_ENGINEER_ID, VERIFY_PULL_REQUEST, VERIFY_STORY, PULL_REQUEST_URL, isVerifyItem, verificationOf,
} = require('./verifications');

const consumers = [];

// How long held work waits at most for its next offer when no event offers it
// (Dispatch Admission REQ-08).
const OFFER_INTERVAL_MS = 5 * 60 * 1000;
let offerTimer = null;
let offersStopped = false;

async function startDispatchConsumers() {
  offersStopped = false;
  const client = redis.getClient();
  const consumerName = process.env.SCRUMMASTER_CONSUMER_ID || require('os').hostname();

  for (const projectName of registry.getProjectNames()) {
    // The flight records are corrected from Core before the first admission
    // (Dispatch Admission REQ-01).
    admission.requireRebuild(projectName);
    admission.rebuildNow(projectName);
    offerHeldWork(projectName);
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

  clearInterval(offerTimer);
  offerTimer = setInterval(() => registry.getProjectNames().forEach(offerHeldWork), OFFER_INTERVAL_MS);
  offerTimer.unref();
}

// A pass of offers that is running ends after the item it is on. The holds it
// did not reach are offered when ScrumMaster starts again.
async function stopDispatchConsumers() {
  offersStopped = true;
  clearInterval(offerTimer);
  offerTimer = null;
  await Promise.all(consumers.splice(0).map(c => c.stop()));
  await Promise.all([...passes.values()].map(pass => pass.waiting || pass.running));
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

// Whether every dispatch of the work item gets the full task prompt. The
// Refinement Agent's needs the project's allowed-agent set. A verifier starts
// in a new session with nothing of the last one, so it always needs the
// criteria (Pull Request Verification REQ-03).
function needsTaskPrompt(full) {
  return full.assignee_agent_id === 'refinement-agent' || isVerifyItem(full);
}

// The project's allowed-agent set, for the Refinement Agent's prompt only: less
// every agent the catalog marks as not assignable by it (PM Agents REQ-03).
function allowedAgentsFor(full) {
  return full.assignee_agent_id === 'refinement-agent' ? registry.getRefinementAssignableAgents(full.project) : undefined;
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
//
// The row is the most recent one that moved the item to 'ready', not the last
// status row. Core's full read takes the item and its history in separate
// queries, so a read that races the dispatch's own move to 'in-progress' can
// show status 'ready' with history already ending ready -> in-progress. Keyed
// on the last row, that read fell back to its own event id, won a second claim
// and dispatched the task again (v8.2 live run: an "Apply the answer" task ran
// twice and its second run found its marker already gone).
function readyArrivalId(full, envelope) {
  return recordedArrivalId(full) || `event:${envelope.messageId}`;
}

function recordedArrivalId(full) {
  const statusRows = (full.history || []).filter(h => h.field === 'status');
  const arrival = statusRows.filter(h => h.new_value === 'ready').pop();
  return arrival && arrival.id ? `ready:${full.id}:${arrival.id}` : null;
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
  const key = `vertair:dispatch:arrival:${arrivalId}`;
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

// ---------------------------------------------------------------------------
// PM Agent dispatch (PM Agents REQ-17, REQ-20 to REQ-22, REQ-25)
//
// For a work item whose current agent assignee is a PM Agent, dispatch adds
// what the session needs and nothing for any other agent:
//
//  - its identity (REQ-20): the catalog id, which prompt.js puts in the
//    prompt's leading `## DISPATCH` block for the subscriber to hand to the
//    session; the session id is the harness's own;
//  - its step's lifecycle entry (REQ-22), read fresh from `GET /lifecycle`,
//    or, for an `Open version` or `Open feature` task, the step list (REQ-25);
//  - its step's model (REQ-21), when the step names one the deployment lists
//    as runnable;
//  - for a record task, the open decision its `records` link names (REQ-17).
//
// A task the lifecycle cannot serve is not dispatched: a comment on it says
// why, and its status is left as it is.
// ---------------------------------------------------------------------------

const OPEN_TASK_NAMES = ['Open version', 'Open feature'];
// Bounds the walk up a task's parents; a deeper chain is treated as having no
// step item above it.
const MAX_PARENT_WALK = 32;

// PM Agents Decision 1: the models this deployment's harness can run, from
// ScrumMaster's RUNNABLE_MODELS setting (comma-separated, empty by default).
// A step naming a model not listed here is a model the harness cannot run.
function runnableModels() {
  return (process.env.RUNNABLE_MODELS || '').split(',').map(m => m.trim()).filter(Boolean);
}

// Where a task sits in the lifecycle. An `Open version` or `Open feature`
// task is a `task` whose parent is a `version` and whose displayName is that
// name (REQ-25). Any other task's step is the type of the first item above it
// whose type is in the step namespace (REQ-21); none means no step item.
async function locateStep(full) {
  if (!full.parent_id) return { openTask: null, stepIri: null };
  let item = await canonicalWorkItems.getWorkItem(full.parent_id);
  if (item && item.type === 'version' && full.type === 'task' && OPEN_TASK_NAMES.includes(full.display_name)) {
    return { openTask: full.display_name, stepIri: null };
  }
  const seen = new Set([String(full.id)]);
  for (let depth = 0; item && depth < MAX_PARENT_WALK; depth += 1) {
    if (lifecycle.isStepType(item.type)) return { openTask: null, stepIri: item.type };
    if (!item.parent_id || seen.has(String(item.id))) break;
    seen.add(String(item.id));
    item = await canonicalWorkItems.getWorkItem(item.parent_id);
  }
  return { openTask: null, stepIri: null };
}

// A record task's open decision (REQ-17): the target of the `records` link
// from the task, in the task's own full read, read in full once more so its
// description (the key line and the menu) and its comments reach the prompt.
async function recordedOpenDecision(full) {
  const link = (full.links || []).find(l =>
    l.link_type === 'records' && String(l.from_work_item_id) === String(full.id));
  if (!link) return null;
  const decision = await canonicalWorkItems.getWorkItem(link.to_work_item_id, { full: true });
  if (!decision) return { id: String(link.to_work_item_id), missing: true };
  return {
    id: decision.id,
    summary: decision.display_name,
    status: decision.status,
    assigneeUser: decision.assignee_user || null,
    description: decision.description || '',
    // relayedBy names the session that relayed an answer (Decision Card REQ-11). The author stays the owner.
    comments: (decision.comments || []).map(c => ({ author: c.author, body: c.body, timestamp: c.created_at, relayedBy: c.relayed_by || null })),
  };
}

async function reportNotDispatched(full, refusalKey, reason) {
  console.error(`[dispatch] ${full.id} (${full.assignee_agent_id}) not dispatched — ${reason}`);
  await canonicalWorkItems.publishCommand(full.project, {
    command: 'appendComment',
    actor: 'system',
    workItemId: full.id,
    author: 'system',
    body: `[system] Not dispatched to ${full.assignee_agent_id}: ${reason}\nTicket: ${full.id}`,
    sourceMessageId: `${refusalKey}:pm-not-dispatched`,
  });
}

// The Quality Engineer's dispatch (Quality Engineer REQ-02). Its work item is a
// story whose summary names what to verify, in one of two forms, and the form
// gives the `Pin` the runtime builds its verifier snapshot at:
//
//   Verify pull request: https://github.com/<owner>/<repo>/pull/<number>
//     -> refs/pull/<number>/head, for the project's own repository only, or the
//        judged commit when ScrumMaster made the work item (Pull Request
//        Verification REQ-03)
//   Verify story: <work item id>
//     -> the commit that Beta runs, for a work item of the project (Story Gate
//        REQ-04), and dev where an external tracker holds the status
//
// Returns undefined for any other agent (no `Pin`: Agent Runtime REQ-12),
// null when the work item is refused (the comment saying why is posted,
// keyed by `refusalKey`, so a redelivery posts no second comment), or
// `{ pin }`, with the deployment record as `beta` for a story check. No empty-criteria check is made here: Core refuses to move a story
// out of `proposed` while its acceptance criteria field is empty.
const fs = require('fs');
const path = require('path');

const EXPECTED_FORMS = 'the summary must be `Verify pull request: https://github.com/<owner>/<repo>/pull/<number>`, '
  + 'for a pull request of this project\'s repository, or `Verify story: <work item id>`';

async function prepareQualityEngineerDispatch(full, refusalKey) {
  if (full.assignee_agent_id !== QUALITY_ENGINEER_ID) return undefined;
  if (full.type !== 'story') {
    await reportNotDispatched(full, refusalKey, `the Quality Engineer verifies a story, which carries the acceptance criteria to judge; this work item is a \`${full.type}\`.`);
    return null;
  }
  const summary = String(full.display_name || '').trim();

  const story = VERIFY_STORY.exec(summary);
  if (story) {
    const target = await canonicalWorkItems.getWorkItem(story[1]);
    if (!target || target.project !== full.project) {
      await reportNotDispatched(full, refusalKey, `\`${story[1]}\` is not a work item of project ${full.project}.`);
      return null;
    }
    if ((await canonicalWorkItems.getMode(full.project)).mode === 'jira') return { pin: 'dev' };
    return prepareStoryCheck(full, refusalKey);
  }

  const pull = VERIFY_PULL_REQUEST.exec(summary);
  const url = pull && PULL_REQUEST_URL.exec(pull[1]);
  const own = url && projectRepository(full.project);
  if (url && own && url[1].toLowerCase() === own.owner && url[2].toLowerCase() === own.repo) {
    const verification = verificationOf(full);
    return { pin: verification ? verification.commit : `refs/pull/${url[3]}/head` };
  }
  const unknown = url && !own ? ` (this project's repository is unknown: its checkout under ${projectsBasePath()} has no origin to compare)` : '';
  await reportNotDispatched(full, refusalKey, `${EXPECTED_FORMS}${unknown}.`);
  return null;
}

// Story Gate REQ-04: a story check judges the application that runs on Beta, so
// it reads what the newest deployment record says at this dispatch. A failed
// read raises, and the event is tried again.
async function prepareStoryCheck(full, refusalKey) {
  let beta;
  try {
    beta = await canonicalWorkItems.getNewestBetaDeployment(full.project);
  } catch (err) {
    if (!err.response || err.response.status !== 404) throw err;
    await reportNotDispatched(full, refusalKey, 'Core cannot give the newest Beta deployment record. It may be older than ScrumMaster.');
    return null;
  }
  if (!beta) {
    await reportNotDispatched(full, refusalKey, `project ${full.project} has no Beta deployment record, so there is no running application to judge.`);
    return null;
  }
  if (!/^[0-9a-f]{40}$/.test(beta.deployedSha)) {
    await reportNotDispatched(full, refusalKey, 'the newest Beta deployment record names no full commit id, so the code that runs on Beta is not known.');
    return null;
  }
  return { pin: beta.deployedSha, beta };
}

// The one comment that says what a dispatch of a story check judges, so that
// its verdict does too.
async function reportBeta(full, { deployedSha, buildIdentifier, betaUrl }, dispatchId) {
  await canonicalWorkItems.publishCommand(full.project, {
    command: 'appendComment',
    actor: 'system',
    workItemId: full.id,
    author: 'system',
    body: `[system] This check judges what Beta runs.\nRevision: ${deployedSha}\nBuild: ${oneLine(buildIdentifier)}\nBeta address: ${betaUrl ? oneLine(betaUrl) : 'none recorded'}\nTicket: ${full.id}`,
    sourceMessageId: `${dispatchId}:beta`,
  });
}

function projectsBasePath() {
  return process.env.PROJECTS_BASE_PATH || '/projects';
}

// The project's own repository, as `{ owner, repo }` in lower case: the
// `origin` remote of the project's checkout, which ScrumMaster reads through
// its read-only projects mount (the one findBlockedMarker searches). Only the
// owner and repository are taken from the url; nothing else in it is kept or
// logged. Null when the checkout or its origin cannot be read.
function projectRepository(projectName) {
  let config;
  try {
    config = fs.readFileSync(path.join(projectsBasePath(), projectName, 'src', '.git', 'config'), 'utf8');
  } catch {
    return null;
  }
  const section = /^\s*\[remote "origin"\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(config);
  const line = section && /^\s*url\s*=\s*(\S+)\s*$/m.exec(section[1]);
  const match = line && /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(line[1]);
  return match ? { owner: match[1].toLowerCase(), repo: match[2].toLowerCase() } : null;
}

// Returns undefined for a work item that is not a PM Agent's (dispatch goes
// on exactly as before), null when the task must not be dispatched (the
// comment saying why is already posted), or what the prompt carries for it.
// `refusalKey` names this dispatch, so a redelivery posts no second comment.
async function preparePmDispatch(full, refusalKey) {
  if (!registry.isPmAgent(full.assignee_agent_id)) return undefined;
  const pm = { agentId: full.assignee_agent_id, model: null, lifecycle: null, openDecision: null };

  const { openTask, stepIri } = await locateStep(full);
  // REQ-22: a task with no step item above it that is neither an Open version
  // nor an Open feature task reads no view and runs on the default model.
  if (openTask || stepIri) {
    let steps;
    try {
      steps = await lifecycle.readSteps();
    } catch (err) {
      if (!(err instanceof lifecycle.LifecycleUnavailable)) throw err;
      await reportNotDispatched(full, refusalKey, `the lifecycle is unavailable (${err.message}), so this task's lifecycle entry could not be read. Once the lifecycle view answers, move it out of ready and back: a task already in ready is not dispatched again, and a new move into ready is what records a new arrival.`);
      return null;
    }
    if (openTask) {
      pm.lifecycle = { openTask, steps: steps.map(lifecycle.stepListEntry) };
    } else {
      const step = steps.find(candidate => candidate.iri === stepIri);
      if (!step) {
        await reportNotDispatched(full, refusalKey, `its step ${stepIri} is not in the loaded lifecycle, so it has no lifecycle entry.`);
        return null;
      }
      pm.lifecycle = { step: lifecycle.stepEntry(step) };
      if (step.model) {
        // REQ-21 and Decision 1: a named model the harness cannot run is
        // never replaced by a default.
        if (!runnableModels().includes(step.model)) {
          await reportNotDispatched(full, refusalKey, `its step names the model "${step.model}", which this deployment cannot run (it is not in RUNNABLE_MODELS). No default model is substituted.`);
          return null;
        }
        pm.model = step.model;
      }
    }
  }

  pm.openDecision = await recordedOpenDecision(full);
  return pm;
}

// The latest archived dispatch message of a Task that records an effective
// configuration: undefined when Core holds none, null when the archive could
// not be read.
async function previousConfiguration(taskId) {
  let record;
  try {
    record = await canonicalWorkItems.getA2ATask(taskId);
  } catch (err) {
    console.error(`[dispatch] ${taskId}: Core's A2A archive could not be read (${err.message})`);
    return null;
  }
  const messages = (record && Array.isArray(record.messages)) ? record.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const configuration = messages[i] && messages[i].metadata && messages[i].metadata.effectiveConfiguration;
    if (configuration && typeof configuration === 'object') return configuration;
  }
  return undefined;
}

// Agent Definitions REQ-07 and Decision 4: a redispatch runs the current
// versions, and every part whose version changed, or that was added or
// removed, since the Task's previous recorded dispatch is named on the work
// item. Each comment is keyed by this dispatch's refusal key and the part, so
// a redelivered event posts no second comment.
async function reportVersionChanges(full, configuration, refusalKey) {
  const agentId = configuration.agentId;
  const previous = await previousConfiguration(String(full.id));
  if (previous === undefined) return;
  if (previous === null) {
    await canonicalWorkItems.publishCommand(full.project, {
      command: 'appendComment',
      actor: 'system',
      workItemId: full.id,
      author: 'system',
      body: `[system] Redispatched ${agentId}: the versions it runs could not be compared with its previous dispatch, because Core's A2A archive could not be read.\nTicket: ${full.id}`,
      sourceMessageId: `${refusalKey}:version-change:unreadable`,
    });
    return;
  }
  const before = (previous.versions && typeof previous.versions === 'object') ? previous.versions : {};
  const after = configuration.versions;
  const parts = [...Object.keys(before), ...Object.keys(after).filter(part => !(part in before))];
  for (const part of parts) {
    const oldVersion = before[part] || '(none)';
    const newVersion = after[part] || '(none)';
    if (oldVersion === newVersion) continue;
    await canonicalWorkItems.publishCommand(full.project, {
      command: 'appendComment',
      actor: 'system',
      workItemId: full.id,
      author: 'system',
      body: `[system] Redispatched ${agentId} on changed versions: ${part} ${oldVersion}→${newVersion}\nTicket: ${full.id}`,
      sourceMessageId: `${refusalKey}:version-change:${part}`,
    });
  }
}

// Everything a dispatch needs before its Task is read, on every one of the
// dispatch paths, or null when the task must not be dispatched (the comment
// saying why is already posted, keyed by `refusalKey`, unless the item is
// cancelled or no longer needs its re-prompt), or `{ held }`, the hold record,
// when the task must wait (Dispatch Admission REQ-05). The third argument is
// the attempt: { path, dispatchId, evidence }. In order:
//
//  - a cancelled item is dispatched on no path and is not held;
//  - a hold of the item from a status it has left is removed (REQ-08);
//  - the assignee's index entry; an agent no installed module offers is
//    refused (Agent Discovery REQ-07);
//  - its blockers, before anything that could refuse it: a blocked item is
//    held, not refused. An item at `ready` whose blocker is cancelled or
//    failed goes to a person instead (REQ-09);
//  - for an arrival, the integration repairs in flight (REQ-11);
//  - a PM Agent's lifecycle entry and step model (PM Agents REQ-20 to REQ-22);
//  - the resolved definition: the `## DISPATCH` block's terms and the
//    effective configuration the dispatch message records, or a refusal of a
//    term the binding cannot apply (Agent Definitions REQ-06 to REQ-12);
//  - the file rule, which holds the item or records its flight;
//  - the comparison with the Task's previous recorded versions (REQ-07).
//
// All of it is awaited here, before the caller reads the Task: nothing
// awaited may sit between that read and dispatchTask's registration (I-07).
// A flight recorded by this dispatch is removed again on every other outcome,
// and so is this dispatch's hold when the answer is null. A throw keeps the
// hold, and the next offer tries it again. An offer whose hold another dispatch
// has dealt with meanwhile also answers `{ held }`: it does nothing more.
async function prepareDispatch(full, refusalKey, attempt) {
  let prepared = null;
  try {
    prepared = await passGate(full, refusalKey, attempt);
  } finally {
    if (!prepared || prepared.held) await admission.release(full, attempt);
  }
  if (!prepared) await admission.dropHold(full, attempt.dispatchId);
  return prepared;
}

async function passGate(full, refusalKey, attempt) {
  if (admission.isCancelled(full)) {
    console.log(`[dispatch] ${full.id} is cancelled — not dispatched (${attempt.path})`);
    return null;
  }
  if (await admission.settleOldHold(full, attempt)) return null;
  // Asked again where the attempt is admitted or held. Asked here first, so
  // that an item that no longer needs its re-prompt gets no refusal comment.
  if (!(await admission.itemStillWanting(full, attempt))) return null;

  const agent = registry.getAgent(full.assignee_agent_id);
  if (!agent) {
    await reportNotDispatched(full, refusalKey, `no installed module offers agent \`${full.assignee_agent_id}\`.`);
    return null;
  }

  const blocked = await admission.holdForBlockers(full, attempt);
  if (blocked) return blocked.held ? blocked : null;

  const repairing = await admission.holdForRepairs(full, attempt);
  if (repairing) return { held: repairing };

  const verifier = await prepareQualityEngineerDispatch(full, refusalKey);
  if (verifier === null) return null;

  const pm = await preparePmDispatch(full, refusalKey);
  if (pm === null) return null;

  const resolution = resolveDispatch({
    agent,
    projectName: full.project,
    description: full.description || '',
    stepModel: pm ? pm.model : null,
  });
  if (resolution.refusal) {
    await reportNotDispatched(full, refusalKey, `${resolution.refusal}.`);
    return null;
  }

  if (verifier) resolution.dispatch.pin = verifier.pin;

  const admitted = await admission.admit(full, resolution.effectiveConfiguration.tools.granted, attempt);
  if (admitted.unwanted) return null;
  if (admitted.held) return admitted;

  await reportVersionChanges(full, resolution.effectiveConfiguration, refusalKey);
  const beta = verifier && verifier.beta;
  if (beta) await reportBeta(full, beta, attempt.dispatchId);
  return {
    agent,
    pm,
    beta,
    dispatch: resolution.dispatch,
    effectiveConfiguration: resolution.effectiveConfiguration,
    admission: { attempt, move: admitted.move },
  };
}

// The issue-like object for a prepared dispatch: the work item's, with the
// `## DISPATCH` block's terms and, for a PM Agent, its own sections.
async function preparedIssueLike(full, prepared) {
  const issueLike = await issueLikeFor(full);
  issueLike.dispatch = prepared.dispatch;
  if (prepared.pm) issueLike.pm = prepared.pm;
  if (prepared.beta) issueLike.beta = prepared.beta;
  // The description of ScrumMaster's own verification names the commit and
  // quotes the builder, so its prompt carries it (Pull Request Verification
  // REQ-09).
  issueLike.isVerification = verificationOf(full) !== null;
  return issueLike;
}

async function maybeDispatch(workItemId, envelope) {
  if (!workItemId) return;
  const full = await canonicalWorkItems.getWorkItem(workItemId, { full: true });
  if (!full) return;
  logPersonsTask(full, 'this event');
  if (!full.assignee_agent_id) return;
  if (full.status !== 'ready') return;

  const arrivalId = readyArrivalId(full, envelope);
  if (!(await claimArrival(arrivalId, envelope))) {
    console.log(`[dispatch] ${workItemId}'s arrival at ready (${arrivalId}) is already claimed by another event — not dispatching again`);
    return;
  }
  await dispatchArrival(full, arrivalId);
}

// The dispatch of an arrival, for its event and for the offer of its hold.
async function dispatchArrival(full, arrivalId) {
  // The assignee is looked up after the arrival is claimed, so an absent
  // agent's refusal is keyed by the arrival (Agent Discovery REQ-07).
  const prepared = await prepareDispatch(full, arrivalId, { path: admission.PATHS.ARRIVAL, dispatchId: arrivalId });
  if (!prepared || prepared.held) return;
  const { agent, effectiveConfiguration } = prepared;
  await admission.dispatchAdmitted(full, prepared.admission, async () => {
    const issueLike = await preparedIssueLike(full, prepared);
    // Retrieved before the Task is read, and before dispatchTask is called: the
    // awaited retrieval must not sit between reading whether the work item has a
    // Task and dispatchTask registering or reopening it, or two consumers
    // dispatching one work item could both read it as new (I-07).
    const { retrieved, record: memoryRecord } = await dispatchContext.retrieveForDispatch(issueLike);
    const resumed = await rework.resumedBy(full);
    const existingTask = taskStore.getTaskById(issueLike.key);

    let promptFactory;
    if (needsTaskPrompt(full)) {
      // Never the bare unblock prompt, whether this is the story's first
      // dispatch or a later one, such as a redispatch after the Refinement
      // Agent's required fields were filled in.
      const allowedAgents = allowedAgentsFor(full);
      promptFactory = (task, message) => buildTaskPrompt(issueLike, agent, { allowedAgents, task, message, retrieved });
    } else if (resumed) {
      // Verdict Check and Rework REQ-10. Also after a restart, when this
      // process holds no Task of the item.
      promptFactory = (task, message) => buildResumedPrompt(issueLike, agent, task, message, { criteria: criteriaOf(full), retrieved });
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
    await handlers.dispatchTask(issueLike, agent, { dispatchId: arrivalId, promptFactory, memoryRecord, effectiveConfiguration });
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
  if (await admission.isOwnMove(full)) return;
  await dispatchRework(full, envelope.messageId);
}

async function dispatchRework(full, dispatchId) {
  const prepared = await prepareDispatch(full, dispatchId, { path: admission.PATHS.REWORK, dispatchId });
  if (!prepared || prepared.held) return;
  const { agent, effectiveConfiguration } = prepared;
  await admission.dispatchAdmitted(full, prepared.admission, async () => {
    const issueLike = await preparedIssueLike(full, prepared);
    const { retrieved, record: memoryRecord } = await dispatchContext.retrieveForDispatch(issueLike);
    // A rejected story assigned to the Refinement Agent gets the prompt of its
    // arrival at ready: the rework prompt says a pull request has merged and
    // tells the agent to open another, and it lacks the allowed-agent set the
    // Refinement Agent needs to create subtasks (Subtask Completion REQ-12).
    const promptFactory = needsTaskPrompt(full)
      ? (task, message) => buildTaskPrompt(issueLike, agent, { allowedAgents: allowedAgentsFor(full), task, message, retrieved })
      : (task, message) => buildRetryPrompt(issueLike, agent, { kind: 'human_rework' }, task, message, retrieved);
    await handlers.dispatchTask(issueLike, agent, {
      dispatchId,
      promptFactory,
      memoryRecord,
      effectiveConfiguration,
    });
  });
}

// A cleared block on a dev-agent work item already mid-implementation —
// redispatch as a continuation using the BLOCKED-marker search. Django makes
// no status transition for this case (webhook_consumer.py's
// `_handle_blocked_field_change`). The admission gate can hold the dispatch,
// and it moves an admitted item to `in-progress` when the item was `failed` or
// not in flight.
async function handleBlockedClearedSideEffect(workItemId, envelope) {
  if (!workItemId) return;
  const full = await canonicalWorkItems.getWorkItem(workItemId, { full: true });
  if (full) logPersonsTask(full, 'the cleared block');
  if (!full || !full.assignee_agent_id) return;
  await dispatchClearedBlock(full, envelope.messageId);
}

async function dispatchClearedBlock(full, dispatchId) {
  const prepared = await prepareDispatch(full, dispatchId, { path: admission.PATHS.CLEARED_BLOCK, dispatchId });
  if (!prepared || prepared.held) return;
  const { agent, effectiveConfiguration } = prepared;
  await admission.dispatchAdmitted(full, prepared.admission, async () => {
    const issueLike = await preparedIssueLike(full, prepared);
    const blockedMarker = await handlers.findBlockedMarker(issueLike.key);
    const { retrieved, record: memoryRecord } = await dispatchContext.retrieveForDispatch(issueLike);
    await handlers.dispatchTask(issueLike, agent, {
      dispatchId,
      promptFactory: isVerifyItem(full)
        ? (task, message) => buildTaskPrompt(issueLike, agent, { task, message, retrieved })
        : (task, message) => buildUnblockPrompt(issueLike, agent, task, message, blockedMarker, retrieved),
      memoryRecord,
      effectiveConfiguration,
    });
  });
}

// The item's last session ended without reporting anything (Delivery Monitoring
// REQ-04): give its agent the same prompt again, with one more section.
// `evidence` names the ended dispatch, and holds its path and evidence.
async function dispatchRePrompt(full, dispatchId, evidence) {
  const prepared = await prepareDispatch(full, dispatchId, { path: admission.PATHS.RE_PROMPT, dispatchId, evidence });
  if (!prepared || prepared.held) return;
  const { agent, effectiveConfiguration } = prepared;
  await admission.dispatchAdmitted(full, prepared.admission, async () => {
    const issueLike = await preparedIssueLike(full, prepared);
    const buildEndedPrompt = await endedPrompt(full, issueLike, agent, evidence);
    const { retrieved, record: memoryRecord } = await dispatchContext.retrieveForDispatch(issueLike);
    await handlers.dispatchTask(issueLike, agent, {
      dispatchId,
      promptFactory: (task, message) => withLastSessionSection(buildEndedPrompt(task, message, retrieved)),
      memoryRecord,
      effectiveConfiguration,
    });
  });
}

// The prompt that the ended dispatch's path and evidence give, chosen as each
// path above chooses it.
async function endedPrompt(full, issueLike, agent, { endedDispatchId, path: endedPath, evidence }) {
  const { ARRIVAL, REWORK, CLEARED_BLOCK } = admission.PATHS;
  if (endedPath === ARRIVAL && !needsTaskPrompt(full) && await rework.resumedBy(full)) {
    return (task, message, retrieved) => buildResumedPrompt(issueLike, agent, task, message, { criteria: criteriaOf(full), retrieved });
  }
  if (isVerifyItem(full) || (needsTaskPrompt(full) && [ARRIVAL, REWORK].includes(endedPath)) || (endedPath === ARRIVAL && await startedTask(full, endedDispatchId))) {
    const allowedAgents = allowedAgentsFor(full);
    return (task, message, retrieved) => buildTaskPrompt(issueLike, agent, { allowedAgents, task, message, retrieved });
  }
  if (endedPath === ARRIVAL || endedPath === CLEARED_BLOCK) {
    const blockedMarker = await handlers.findBlockedMarker(issueLike.key);
    return (task, message, retrieved) => buildUnblockPrompt(issueLike, agent, task, message, blockedMarker, retrieved);
  }
  const retry = endedPath === REWORK ? { kind: 'human_rework' } : evidence;
  return (task, message, retrieved) => buildRetryPrompt(issueLike, agent, retry, task, message, retrieved);
}

// Whether an arrival's dispatch started its item's Task, and so had the full
// task prompt. The Task exists now in either case, so Core's archive decides:
// the message that started a Task refers to no earlier one. A dispatch that
// Core has not archived counts as a first one, because the full prompt holds
// everything that the shorter one does except the BLOCKED marker.
async function startedTask(full, dispatchId) {
  const sent = await redis.getClient().get(admission.publishClaim(dispatchId));
  const task = await canonicalWorkItems.getA2ATask(String(full.id));
  const ended = ((task && task.messages) || []).find(message => message.envelope && message.envelope.messageId === sent);
  return !ended || !ended.referenceMessageId;
}

// ---------------------------------------------------------------------------
// Offers of held work (Dispatch Admission REQ-08, REQ-09)
//
// One pass offers a project's held items again. It runs when an item of the
// project finishes, once at start-up, and every OFFER_INTERVAL_MS. The timer
// needs no event, so it bounds the wait when an event is lost, and for every
// change that has no event of its own here: an edited write set, assignee or
// priority, a removed link, a failed dispatch, a repair that became held.
// ---------------------------------------------------------------------------

// Each project's passes: `running`, and `waiting`, the one that starts after
// it. A pass requested while one runs must start later, because the change
// behind the request may concern an item the running pass has already read.
const passes = new Map();

// Resolves when a pass that began after this call has ended. Never rejects.
function offerHeldWork(projectName) {
  const name = registry.normalizeProjectName(projectName);
  if (!passes.has(name)) passes.set(name, { running: null, waiting: null });
  const pass = passes.get(name);
  const begin = () => {
    pass.waiting = null;
    pass.running = runOfferPass(projectName)
      .catch(err => console.error(`[dispatch] ${projectName}: held work could not be offered (${err.message}) — the next pass tries again`))
      .finally(() => { pass.running = null; });
    return pass.running;
  };
  if (pass.waiting) return pass.waiting;
  if (!pass.running) return begin();
  pass.waiting = pass.running.then(begin);
  return pass.waiting;
}

async function runOfferPass(projectName) {
  const listed = await admission.listProjectWorkItems(projectName);

  // REQ-09 for the dependents no event moved: a blocker that stopped before
  // the item was linked to it, before this rule existed, or unnoticed.
  for (const { id } of listed.filter(item => item.status === 'waiting-on-dependency')) {
    await tryOne(id, async () => {
      const full = await canonicalWorkItems.getWorkItem(id, { full: true });
      if (full) await admission.clarifyForStoppedBlockers(full);
    });
  }
  await tryOne('the flight records', () => admission.dropEndedFlights(projectName));
  await tryOne('the repair marks', () => admission.dropEndedRepairs(projectName));

  const priorities = new Map(listed.map(item => [String(item.id), item.priority]));
  const holds = Object.values(await admission.readHolds(projectName)).sort((a, b) =>
    priorityRank(priorities.get(a.workItemId)) - priorityRank(priorities.get(b.workItemId))
    || Date.parse(a.firstHeldAt) - Date.parse(b.firstHeldAt));
  for (const { workItemId } of holds) {
    await tryOne(workItemId, () => offerHeldItem(projectName, workItemId));
  }
}

// Core's own order: 1 to 4, then 0, which means no priority.
function priorityRank(priority) {
  return priority >= 1 && priority <= 4 ? priority : 5;
}

// One item's failure is its own: the pass goes on to the next.
async function tryOne(what, run) {
  if (offersStopped) return;
  try {
    await run();
  } catch (err) {
    console.error(`[dispatch] Offer of ${what} failed (${err.message}) — the next pass tries again`);
  }
}

// Offer one held item: its hold and its record are read again here, because
// the pass may have taken a while to reach it. The dispatch id is the held
// one, so an offer that repeats a dispatch adds no second message.
async function offerHeldItem(projectName, workItemId) {
  const held = (await admission.readHolds(projectName))[workItemId];
  if (!held) return;
  const full = await canonicalWorkItems.getWorkItem(workItemId, { full: true });
  if (!full) {
    await admission.dropHold({ id: workItemId, project: projectName }, held.dispatchId);
    return;
  }
  if (admission.hasLeftHeldStatus(held, full)) {
    await admission.dropHold(full, held.dispatchId);
    // It may be back at `ready`. That arrival has its own event, and its own
    // dispatch id, so this offer covers a lost event and repeats nothing.
    const arrivalId = recordedArrivalId(full);
    if (full.status === 'ready' && full.assignee_agent_id && arrivalId) await dispatchArrival(full, arrivalId);
    return;
  }
  if (!full.assignee_agent_id) {
    logPersonsTask(full, 'the offer of its hold');
    await admission.dropHold(full, held.dispatchId);
    return;
  }
  await admission.asOffer(workItemId, held.dispatchId, () => dispatchHeld(full, held));
}

function dispatchHeld(full, { path: heldPath, dispatchId, evidence }) {
  const { ARRIVAL, REWORK, CLEARED_BLOCK, RE_PROMPT } = admission.PATHS;
  if (heldPath === ARRIVAL) return dispatchArrival(full, dispatchId);
  if (heldPath === REWORK) return dispatchRework(full, dispatchId);
  if (heldPath === CLEARED_BLOCK) return dispatchClearedBlock(full, dispatchId);
  if (heldPath === RE_PROMPT) return dispatchRePrompt(full, dispatchId, evidence);
  // A pipeline retry or a conflict. Required here, because gateway.js requires
  // this module.
  return require('./gateway')._redispatchImplementationOwner(full.id, evidence, { dispatchId, path: heldPath });
}

// What an item's new status does to the items that wait for it: dependents of
// a stopped blocker go to a person (REQ-09), and a finished item frees held
// work (REQ-08). A dependent that fails does not keep the others, and the
// throw at the end has the event delivered again.
async function releaseWaitingItems(workItemId) {
  if (!workItemId) return;
  const full = await canonicalWorkItems.getWorkItem(workItemId, { full: true });
  if (!full) return;
  const failures = [];
  if (admission.isStopped(full)) {
    const dependents = new Set((full.links || [])
      .filter(link => link.link_type === 'blocks' && String(link.from_work_item_id) === String(full.id))
      .map(link => String(link.to_work_item_id)));
    for (const id of dependents) {
      try {
        const dependent = await canonicalWorkItems.getWorkItem(id, { full: true });
        if (dependent) await admission.clarifyForStoppedBlockers(dependent);
      } catch (err) {
        failures.push(err);
      }
    }
  }
  if (admission.isFinished(full)) await offerHeldWork(full.project);
  if (failures.length > 0) throw failures[0];
}

function _resetOffers() {
  passes.clear();
  offersStopped = false;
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
//
// `messageId` is the release event envelope's own id. Each handler receives it
// as `{ messageId }`, and keys on it the one comment a failed trigger posts on
// the Release (Delivery Monitoring REQ-10), so the event's retries add none.
async function routeReleaseEvent(data, projectName, messageId) {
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
    await handlers.handleReleaseRequested(ref, { messageId });
  } else if (kind === 'abandoned') {
    await handlers.handleReleaseAbandoned(ref, { messageId });
  } else if (kind === 'done') {
    await handlers.handleDone(ref, { messageId });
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
      await releaseWaitingItems(data.id);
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
    await routeReleaseEvent(data, projectName, envelope.messageId);
    return;
  }

  if (eventType === 'work_item.story_check_due') {
    await storyChecks.startCheck(projectName, data, envelope.createdAt);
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
  offerHeldWork,
  _resetOffers,
  maybeDispatch,
  maybeRedispatchForRework,
  handleBlockedClearedSideEffect,
  issueLikeFromCanonical,
  // Exported for gateway.js's restored pipeline-retry redispatch (V5.2
  // Canonical Delivery State REQ-01), which "follows dispatchConsumer.js's
  // canonical pattern": it prepares its dispatch exactly as every dispatch
  // path here does (the assignee's lookup, a PM Agent's entry, the resolved
  // definition and the version comparison), and builds its issue-like object
  // here, so the ONE mode read this module keeps (the dispatch prompt's
  // display line, REQ-09's kept exception) stays the only one.
  prepareDispatch,
  preparedIssueLike,
  // Exported for reprompt.js, which decides when a session was silent.
  dispatchRePrompt,
  // Exported for conflictRecovery.js's reading of the open pull requests.
  projectRepository,
};
