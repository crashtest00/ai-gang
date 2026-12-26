'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const redis = require('./redis');
const registry = require('./registry');
const streams = require('./streams');
const jenkins = require('./jenkins');
const canonicalWorkItems = require('./canonicalWorkItems');
const taskStore = require('./a2a/taskStore');
const { newMessageId } = require('./a2a/ids');
const { buildTextPart, buildMessage, buildTask } = require('./a2a/parts');
const { buildEnvelope, KIND } = require('./envelope');

// Dispatch or continue the one A2A Task for a work item: one Task per work
// item for its whole lifecycle — assignment, unblock and redispatch are all
// continuations of the same Task, never a new assignment. `promptFactory(task,
// message)` receives the not-yet-
// published task id/contextId/messageId so prompt text can embed them for
// the agent to reference in its replies.
//
// `dispatchId` should be stable across retries of the *caller's* work (e.g.
// the triggering canonical event's own messageId, or — for a dispatch on
// arrival at 'ready' — the arrival dispatchConsumer.maybeDispatch claimed
// before calling in, BF-053) so that a partial-failure
// retry of the calling handler does not launch a second concurrent copy of
// the same task when the handler re-runs from scratch. Known limitation: such
// a retry does re-run this function and appends a second, never-actually-
// transmitted continuation message to the in-memory Task record before
// streams.publish's own dedupeKey discards the duplicate XADD — harmless
// (the agent never sees it, and lineage validation only requires the
// referenced id to appear somewhere in history, not to be the latest), but
// worth knowing about if the in-memory history ever looks one message longer
// than what an agent actually received.
//
// `memoryRecord` is what the caller's retrieval produced
// (dispatchContext.retrieveForDispatch's `record`). It is carried in the
// dispatch message's `metadata`, which Core archives whole, so the query and
// the passages placed in the prompt are recoverable from the archived dispatch
// (Dispatch Context Assembly REQ-08). Retrieval is awaited by the caller
// BEFORE this function runs: nothing between the taskStore read below and the
// Task's registration or reopening may await, or two consumers dispatching one
// work item could both read it as new.
//
// `effectiveConfiguration` is the resolved definition the session runs with
// (dispatchResolver.resolveDispatch's record: agent, definition, profile,
// model, skills, requested and granted tools, stop rules, and a version for
// each part). It is carried in the same `metadata`, so Core's archive holds
// it with the dispatch message (Agent Definitions REQ-07), and the next
// redispatch compares its versions with this one's.
async function dispatchTask(issue, agent, { dispatchId, promptFactory, memoryRecord, effectiveConfiguration }) {
  const contextId = taskStore.contextFor(issue);
  const existing = taskStore.getTaskById(issue.key);
  const messageId = newMessageId();
  const state = existing ? 'working' : 'submitted';
  const referenceMessageId = existing ? (taskStore.lastMessage(existing.id)?.messageId || null) : null;

  const taskRef = { id: issue.key, contextId: existing ? existing.contextId : contextId };
  const prompt = promptFactory(taskRef, { messageId });

  const message = buildMessage({
    messageId,
    taskId: taskRef.id,
    contextId: taskRef.contextId,
    role: 'client',
    parts: [buildTextPart(prompt)],
    referenceMessageId,
    metadata: dispatchMetadata(memoryRecord, effectiveConfiguration),
  });

  if (existing) {
    // Reaching this path means a fresh canonical dispatch event selected an
    // already-known Task. That is the one controlled reason a terminal Task
    // may reopen; agent-authored gateway messages do not receive this flag.
    //
    // A reopen turns every `failed` outcome on the Task `superseded`
    // (taskStore.applyTransition). Core keeps each message's outcome
    // (Durable A2A Message Record REQ-04), so each id the reopen turned is
    // published to it — read as the ids that left `failedMessageIds`. A
    // caller's retry turns only what failed since the previous call, usually
    // nothing, and then publishes nothing.
    const failedBefore = taskStore.failedMessageIds(taskRef.id);
    taskStore.applyTransition(taskRef.id, { state, message, reopen: true });
    const failedAfter = new Set(taskStore.failedMessageIds(taskRef.id));
    for (const supersededId of failedBefore.filter(id => !failedAfter.has(id))) {
      await publishSuperseded(issue.projectName, taskRef.id, supersededId, messageId);
    }
  } else {
    taskStore.register(buildTask({
      id: taskRef.id,
      contextId: taskRef.contextId,
      metadata: {
        // Display-only residue (RELEASE.md §5): the project's tracker key as
        // the canonical project configuration records it. No module resolves
        // anything by it.
        jiraProjectKey: issue.jiraProjectKey || null,
        projectName: issue.projectName,
        agentId: agent.id,
      },
      status: { state, timestamp: new Date().toISOString(), message },
    }));
  }

  const client = redis.getClient();
  const stream = registry.agentStreamName(issue.projectName, agent.routing.channelSuffix);
  const envelope = buildEnvelope({
    kind: KIND.TASK,
    project: registry.normalizeProjectName(issue.projectName),
    taskId: taskRef.id,
    contextId: taskRef.contextId,
    payload: message,
  });
  await streams.publish(client, stream, envelope, { dedupeKey: `dispatch:${dispatchId || newMessageId()}` });
  console.log(`[handler] Dispatched (${state}) for ${issue.key} to ${agent.id} on ${stream}`);
}

function dispatchMetadata(memoryRecord, effectiveConfiguration) {
  const metadata = {};
  if (memoryRecord) metadata.memoryRetrieval = memoryRecord;
  if (effectiveConfiguration) metadata.effectiveConfiguration = effectiveConfiguration;
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

// One `superseded` outcome update for core (REQ-04), as a `recordA2AVerdict`
// command whose `sourceMessageId` is the reopening dispatch message's id. Caught
// and logged, never raised: the reopen has already happened in taskStore, and a
// lost update leaves core reading the message's earlier outcome.
async function publishSuperseded(projectName, taskId, messageId, dispatchMessageId) {
  try {
    await canonicalWorkItems.publishCommand(projectName, {
      command: 'recordA2AVerdict',
      actor: 'scrummaster',
      taskId,
      messageId,
      sourceMessageId: dispatchMessageId,
      outcome: 'superseded',
    });
  } catch (err) {
    console.error(
      `[handler] Could not publish the "superseded" outcome for message ${messageId} of task ${taskId} ` +
      `to core: ${err.message} — core's record of it will lack this update`
    );
  }
}

// A release trigger that Jenkins refused, or that could not be sent
// (Delivery Monitoring REQ-10), is reported as one system comment on the
// Release, and the error is thrown again, so the release event's stream
// retry (streams.js createConsumer, maxAttempts) still applies. The Release's
// status is not touched.
//
// The comment is keyed `release-trigger-failed:<message id>`, the release
// event envelope's own id, so the event's further attempts add no second
// comment: core keeps one comment per sourceMessageId, and the same key
// dedupes the command's publication here. Without a message id the comment
// is posted unkeyed rather than under a key every such event would share.
//
// The comment names the job and gives the reason as an HTTP status or an
// error code only. It never carries the request's address, body, headers or
// the error's message: the address and the request config hold the trigger
// token.
async function runReleaseTrigger(job, ref, messageId, trigger) {
  try {
    await trigger();
  } catch (err) {
    await commentReleaseTriggerFailed(job, ref, messageId, err);
    throw err;
  }
}

function releaseTriggerFailureReason(err) {
  const status = err && err.response && err.response.status;
  if (Number.isInteger(status)) return `Jenkins answered HTTP ${status}`;
  if (err && typeof err.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(err.code)) return `the request failed with ${err.code}`;
  return 'the request could not be sent';
}

async function commentReleaseTriggerFailed(job, ref, messageId, err) {
  const { workItemId, project } = ref;
  const reason = releaseTriggerFailureReason(err);
  console.error(`[handler] Release ${workItemId} — ${job} trigger failed: ${reason}`);
  const sourceMessageId = messageId ? `release-trigger-failed:${messageId}` : undefined;
  try {
    await canonicalWorkItems.publishCommand(project, {
      command: 'appendComment',
      actor: 'system',
      workItemId,
      author: 'system',
      body:
        `[system] The Jenkins job ${job} was not triggered: ${reason}. ` +
        `ScrumMaster tries again a limited number of times.\nTicket: ${workItemId}`,
      ...(sourceMessageId ? { sourceMessageId } : {}),
    }, sourceMessageId ? { dedupeKey: sourceMessageId } : {});
  } catch (commentErr) {
    // The trigger's own error is the one that continues; a lost comment
    // must not replace it.
    console.error(`[handler] Could not comment the failed ${job} trigger on release ${workItemId}: ${commentErr.message}`);
  }
}

// A release work item reached `done`: start production-promote. In a project
// where Core records status, only a person's approval in the work item modal
// moves a release to `done`, and the job checks that approval and ships the
// candidate that Core recorded. In a project with an external tracker, the move
// of the release ticket to Done starts it, and the job ships the candidate
// passed here. `ref` is `{ workItemId, project }`
// — dispatchConsumer.js resolves every release event to a canonical work item
// before calling in, and logs as unresolved any it cannot. The second
// argument carries the release event envelope's `messageId`, which keys the
// comment on a failed trigger (runReleaseTrigger above).
//
// core's store.transition_status already runs the local-mode-native
// dependency unblock (_unblock_dependents) for every work item that reaches a
// terminal status, release or otherwise, so there is nothing to re-derive
// here.
async function handleDone(ref, { messageId } = {}) {
  const { workItemId, project } = ref;

  console.log(`[handler] Done: release ${workItemId}`);
  const full = await canonicalWorkItems.getWorkItem(workItemId, { full: true });
  const candidateSha = full && full.releaseDetail && full.releaseDetail.candidate_sha;
  if (!candidateSha) {
    console.error(`[handler] Release ${workItemId} has no Candidate SHA recorded — cannot promote`);
    return;
  }

  await runReleaseTrigger('production-promote', ref, messageId,
    () => jenkins.triggerProductionPromote({ workItemId }, project, candidateSha));
}

// A release work item was requested: start release-candidate. In a project
// where Core records status, the request is the release's `proposed` ->
// `in-progress` move, and it checks nothing about the queue. The job pins the
// commit that Beta runs, and Core applies the gate to what that candidate
// contains when the job reports the cut. In a project with an external tracker,
// the request is the release ticket's creation, and the gate runs at the
// request, before this event is published. Either way, nothing is checked here.
async function handleReleaseRequested(ref, { messageId } = {}) {
  const { workItemId, project } = ref;

  console.log(`[handler] Release requested: ${workItemId}`);
  await runReleaseTrigger('release-candidate', ref, messageId,
    () => jenkins.triggerReleaseCandidate({ workItemId }, project));
  console.log(`[handler] Release ${workItemId} — triggered release-candidate for ${project}`);
}

// A release work item reached `cancelled`: start release-preview-teardown,
// which tears down its preview container, closes its release/<sha> -> prod
// pull request and deletes its branch, so none of them outlives the release.
async function handleReleaseAbandoned(ref, { messageId } = {}) {
  const { workItemId, project } = ref;

  console.log(`[handler] Release abandoned: ${workItemId}`);
  await runReleaseTrigger('release-preview-teardown', ref, messageId,
    () => jenkins.triggerPreviewTeardown({ workItemId }, project));
}

// Search a work item's own working tree for its BLOCKED {workItemId} marker
// (Writer Working Trees REQ-11): `<project>/trees/<name>` under the projects
// mount, and no other tree, because a marker that was committed and merged is
// in other items' trees too. The runtime names the tree after the item's id
// (setup/runtime/thread-dir.ts), and the encoding below is the same one.
// Returns { file, line, text } or null, with `file` relative to the tree,
// which is the agent's working directory. Keyed on the canonical work item id:
// the marker convention the agent role documents give is
// `BLOCKED <work item id>`, in each file's own comment syntax.
async function findBlockedMarker(workItemId) {
  const workItem = await canonicalWorkItems.getWorkItem(workItemId);
  if (!workItem || !workItem.project) return null;

  const basePath = process.env.PROJECTS_BASE_PATH || '/projects';
  const name = encodeURIComponent(workItemId).replace(/\./g, '%2E');
  let tree;
  try {
    tree = path.join(fs.realpathSync(basePath), workItem.project, 'trees', name);
    // A link in the tree's place would lead the search out of it.
    if (fs.realpathSync(tree) !== tree) return null;
  } catch {
    return null; // no tree
  }

  return new Promise(resolve => {
    // Only options that BusyBox's grep has too: it is the one in this
    // service's image. `-r` follows no symbolic link.
    execFile('grep', ['-rnF', '-e', `BLOCKED ${workItemId}`, '.'], { cwd: tree }, (_err, stdout) => {
      // grep output: ./path/to/file:42:  // BLOCKED <work item id> waiting for auth endpoint
      for (const found of (stdout || '').split('\n')) {
        const match = /^(?:\.\/)?(.+?):(\d+):(.*)$/.exec(found);
        // git's own files hold commit messages, which can quote the marker.
        if (!match || match[1].startsWith('.git/')) continue;
        resolve({ file: match[1], line: parseInt(match[2], 10), text: match[3].trim() });
        return;
      }
      resolve(null);
    });
  });
}

module.exports = {
  handleDone,
  handleReleaseRequested,
  handleReleaseAbandoned,
  // Exported for reuse by dispatchConsumer.js's dispatch paths, which must go
  // through the same dispatch and A2A Task registration.
  dispatchTask,
  findBlockedMarker,
};
