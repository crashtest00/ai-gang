'use strict';

const crypto = require('crypto');
const redis = require('./redis');
const registry = require('./registry');
const streams = require('./streams');
const idempotency = require('./idempotency');
const dependencies = require('./dependencies');
const canonicalWorkItems = require('./canonicalWorkItems');
const dispatchContext = require('./dispatchContext');
const admission = require('./admission');
const reprompt = require('./reprompt');
const { deriveAgentFromSummary } = require('./summaryAgent');
const taskStore = require('./a2a/taskStore');
const schema = require('./a2a/schema');
const { buildEnvelope, KIND, fromStreamFields } = require('./envelope');
// Required lazily inside the one function that needs them: handlers.js and
// dispatchConsumer.js are loaded by index.js alongside this module, and
// dispatchConsumer requires handlers, so requiring either at the top here
// would add a second edge to that graph for the sake of one call site.
function dispatchModules() {
  return {
    handlers: require('./handlers'),
    dispatchConsumer: require('./dispatchConsumer'),
    buildRetryPrompt: require('./prompt').buildRetryPrompt,
    conflictRecovery: require('./conflictRecovery'),
    rebuilds: require('./rebuilds'),
    admission: require('./admission'),
  };
}

// One durable consumer per project's gateway stream (vertair:gateway:{project},
// group "scrummaster"). Project identity comes from which stream a consumer is
// bound to, never from message content.
const consumers = [];

// A container's subscriber can only report whether the agent process exited
// cleanly — it has no way to know that the gateway side effect one of its
// submissions asked for was itself rejected or never landed. handleTaskStatus
// covers the case where that rejection happened synchronously, within the
// same delivery, by marking the message failed before returning (see its own
// comment). It has no way to cover a submission whose gateway-side handling
// merely errored transiently and was later dead-lettered after exhausting
// retries on a wholly separate delivery — nothing calls markMessageFailed for
// that path otherwise, so the Task keeps reading as if the submission were
// still pending, its successor stays deferred forever (taskStore's
// requireSuccessfulReference/retryWithoutAttempt), and a container that
// happens to exit cleanly anyway is reported completed. This is the other
// half of that guarantee: whatever the gateway stream ever dead-letters is
// also reflected onto the Task it belonged to.
//
// A submission can dead-letter before it was ever recorded on the Task at
// all, though: a Redis lookup findAcceptedPredecessor depends on erroring,
// or the submission's own referenceMessageId turning out unresolvable, both
// throw ahead of applyTransition ever running. recordDeadLetteredMessageFailure
// writes the failure regardless of whether an entry already existed, so a
// successor that names this messageId as its own referenceMessageId is
// still rejected outright by taskStore's lineage check instead of reading it
// as merely unresolved (accepted-but-not-yet-applied) and deferring forever.
//
// From v6.0 the hook also tells core what it recorded (Durable A2A Message
// Record REQ-04): `'updated'` — the message already had an outcome in
// taskStore — publishes the outcome `failed`; `'recorded'` or `'unknown-task'`
// — no Task this process holds had recorded the message — publishes the
// verdict `refused`, `dead_lettered`. The consumer calls the hook with the
// envelope, reason and attempt count only, so it is given the stream's
// project by `gatewayConsumerOptions` below.
async function markDeadLetteredSubmissionFailed(envelope, projectName) {
  const taskId = envelope && envelope.taskId;
  const messageId = envelope && envelope.payload && envelope.payload.message && envelope.payload.message.messageId;
  if (!taskId || !messageId) return;
  const result = taskStore.recordDeadLetteredMessageFailure(taskId, messageId);
  if (result === 'unknown-task') {
    console.warn(`[gateway] Dead-lettered message ${messageId} names unknown task ${taskId} — nothing to record`);
  } else if (result === 'recorded') {
    console.error(
      `[gateway] Dead-lettered message ${messageId} for task ${taskId} was never recorded on the Task — ` +
      `recording its failure directly so a successor referencing it as its own predecessor is not deferred forever`
    );
  }
  const verdict = result === 'updated'
    ? { outcome: 'failed' }
    : { verdict: 'refused', reason: 'dead_lettered' };
  await publishVerdictLogged(projectName, { taskId, messageId, sourceMessageId: envelope.messageId, ...verdict });
}

// The exact handler/onDeadLetter wiring one project's gateway stream
// consumer uses — factored out so a test can drive it through
// streams.createConsumer with its own (fast) retry timing instead of
// production's, while still exercising the real wiring rather than a
// reimplementation of it.
//
// The handler is told when a delivery is the entry's last one: a re-run that
// cannot be started is then reported instead of dead-lettered (Delivery
// Monitoring REQ-07). The dead-letter hook is best effort, so it is not the
// place for that report.
function gatewayConsumerOptions(projectName) {
  const { maxAttempts } = streams.DEFAULTS;
  return {
    maxAttempts,
    handler: (envelope, { attemptNumber } = {}) =>
      handleGatewayEnvelope(envelope, projectName, { lastAttempt: attemptNumber >= maxAttempts }),
    onDeadLetter: envelope => markDeadLetteredSubmissionFailed(envelope, projectName),
  };
}

// ScrumMaster's verdict on one A2A submission, or an outcome update for it
// (Durable A2A Message Record REQ-04), as a `recordA2AVerdict` command on the
// project's existing command stream: no new stream and no new envelope kind.
// `fields` carries `taskId`, `messageId` (the A2A message's own),
// `sourceMessageId` (the gateway envelope's), and either `verdict` (with
// `reason`, and `finishedState`, for a refusal) or `outcome`.
//
// Published without a `dedupeKey`, as `postComment` publishes
// `appendComment`, because none is needed: a repeated command is harmless.
// Core stores a redelivery once, and a re-publication changes no verdict or
// outcome.
async function publishVerdict(projectName, fields) {
  await canonicalWorkItems.publishCommand(projectName, {
    command: 'recordA2AVerdict',
    actor: 'scrummaster',
    ...fields,
  });
}

// Every verdict publication but `applied` is caught and logged, never raised:
// an outcome follows the projection, so raising would run the projection
// again on the redelivery; a refusal is acknowledged on its first delivery
// deliberately (reportTaskAlreadyFinished), and raising would retry it into a
// dead letter recorded against the Task. A lost refusal or outcome leaves the
// message without a verdict, or reading `pending`, in core; nothing here
// changes because of it.
async function publishVerdictLogged(projectName, fields) {
  try {
    await publishVerdict(projectName, fields);
  } catch (err) {
    const what = fields.verdict ? `verdict "${fields.verdict}"` : `outcome "${fields.outcome}"`;
    console.error(
      `[gateway] Could not publish the ${what} for message ${fields.messageId} of task ${fields.taskId} ` +
      `to core: ${err.message} — core's record of it will lack this update`
    );
  }
}

async function startGatewaySubscriber() {
  const client = redis.getClient();
  const consumerName = process.env.SCRUMMASTER_CONSUMER_ID || require('os').hostname();

  for (const projectName of registry.getProjectNames()) {
    // A retry admitted here waits for the project's flight records to be
    // corrected from Core (Dispatch Admission REQ-01).
    admission.requireRebuild(projectName);
    const stream = registry.gatewayStreamName(projectName);
    const consumer = streams.createConsumer(client, {
      stream,
      group: registry.GATEWAY_GROUP,
      consumerName,
      ...gatewayConsumerOptions(projectName),
    });
    await consumer.start();
    consumers.push(consumer);
    console.log(`[gateway] Consuming ${stream} as ${registry.GATEWAY_GROUP}/${consumerName}`);
  }
}

async function stopGatewaySubscriber() {
  await Promise.all(consumers.splice(0).map(c => c.stop()));
}

// Top-level entry point for every gateway stream entry. Rejects a payload
// whose declared project doesn't match the stream it arrived on (dead-letters
// without ever reaching a handler), then runs the operation exactly
// once per messageId so a redelivered entry that already completed
// doesn't repeat its side effects.
async function handleGatewayEnvelope(envelope, projectName, delivery) {
  const expectedProject = registry.normalizeProjectName(projectName);
  if (envelope.project !== expectedProject) {
    const err = new Error(
      `gateway envelope declares project "${envelope.project}", does not match destination stream's project "${expectedProject}"`
    );
    err.permanent = true;
    throw err;
  }

  const client = redis.getClient();
  const { duplicate, outcome } = await idempotency.once(client, 'gateway', envelope.messageId, () =>
    dispatchGatewayOperation(envelope, projectName, delivery)
  );

  if (duplicate) {
    console.log(`[gateway] Duplicate delivery of ${envelope.messageId} on ${projectName} — already applied, outcome:`, outcome);
  }
  return outcome;
}

// Routes a gateway envelope to the right handler family:
//  - kind=TASK_STATUS: the project container's own subscriber reporting an
//    execution outcome — infrastructure-level, not agent-authored A2A
//    content.
//  - operation=materializeDecomposition: dependency handling's own
//    structured-data contract.
//  - type=beta_deployed: Jenkins-originated, relayed to core (V5.2 Canonical
//    Delivery State REQ-01). ScrumMaster decides nothing about it.
//  - type=pipeline_retry: Jenkins-originated too, in two shapes on one
//    stream — Jenkins' own, which is relayed to core, and core's own, which
//    carries the canonical workItemId and is the one this service acts on.
//    Jenkins' own with the mark `infrastructure` starts the build again first
//    (Delivery Monitoring REQ-07).
//  - type=late_branch_push: Jenkins-originated, relayed to core (Repository
//    Hygiene REQ-04). ScrumMaster decides nothing about it and dispatches
//    nobody.
//  - everything else: agent-authored A2A content — comment, reassign,
//    create_subtask, blocked, and completed (with an optional pull-request
//    Artifact) all arrive here as one canonical
//    `{ state, message, artifacts? }` submission.
//
// The two kinds an agent sends, the decomposition and the submission, mark
// their item as submitted for before anything decides whether to accept them
// (Delivery Monitoring REQ-04). Jenkins' messages are no agent's, and mark
// nothing.
async function dispatchGatewayOperation(envelope, projectName, delivery) {
  if (envelope.kind === KIND.TASK_STATUS) {
    return handleTaskStatus(envelope, projectName);
  }

  const msg = envelope.payload || {};

  if (msg.operation === 'materializeDecomposition') {
    await reprompt.markSubmitted(projectName, msg.parentWorkItemId);
    return handleMaterializeDecomposition(msg, projectName);
  }

  if (msg.type === 'beta_deployed') {
    return relayToCore('recordBetaDeployment', msg, envelope, projectName);
  }

  if (msg.type === 'pipeline_retry') {
    return handlePipelineRetry(msg, envelope, projectName, delivery);
  }

  if (msg.type === 'late_branch_push') {
    return relayToCore('recordLateBranchPush', msg, envelope, projectName);
  }

  if (envelope.taskId) await reprompt.markSubmitted(projectName, envelope.taskId);
  return handleA2ASubmission(envelope, projectName);
}

// Relay one Jenkins-originated gateway payload to core as a canonical
// command (V5.2 Canonical Delivery State REQ-01). Jenkins is not an agent and
// its payload is not an A2A message; ScrumMaster makes no decision about it
// and resolves nothing — core resolves the promoted pull requests, applies
// the deployment or the failure, and publishes what this service has to act
// on.
//
// The relay carries THIS envelope's messageId as the command's
// `sourceMessageId`, not the command envelope's own: `publishCommand` mints a
// fresh messageId on every relay, and REQ-01's and REQ-05's deduplication
// keys have to survive a re-relay of the same Jenkins message.
//
// **It must not drop the event on a failure.** A refused or failed relay is
// logged at error level naming the entry's messageId and then RAISES rather
// than returning, so `handleGatewayEnvelope`'s `idempotency.once` records no
// completion for that messageId: the gateway entry stays pending and the
// stream's existing retry and dead-letter redeliver it. (`once` claims
// nothing before running its function — it reads the recorded outcome and
// writes one only after the function resolves — so a raise leaves no claim
// to release, and the redelivery runs the handler again.)
async function relayToCore(command, msg, envelope, projectName) {
  const { type, ...fields } = msg;
  try {
    await canonicalWorkItems.publishCommand(projectName, {
      command,
      actor: 'jenkins',
      type,
      sourceMessageId: envelope.messageId,
      ...fields,
    });
  } catch (err) {
    console.error(
      `[gateway] Could not relay ${type} entry ${envelope.messageId} on ${projectName} to core as ` +
      `${command}: ${err.message} — the entry stays pending and will be redelivered`
    );
    throw err;
  }
  console.log(`[gateway] Relayed ${type} entry ${envelope.messageId} to core as ${command}`);
  return { relayed: command, sourceMessageId: envelope.messageId };
}

// Forward a Refinement Agent decomposition to core, in every mode:
// dependencies.js's routeMaterialization publishes one canonical
// materializeDecomposition command, and core's own materializer validates the
// proposed owners and applies the plan. A rejected or stalled decomposition is
// reported by core on the parent work item and dead-lettered there — this
// gateway sees no such failure, because it makes no decision about the plan.
// A failure raised here is a failure to publish, which the normal
// retry/dead-letter path handles, except one already flagged permanent, which
// dead-letters immediately rather than burning retry attempts.
async function handleMaterializeDecomposition(msg, projectName) {
  const result = await dependencies.routeMaterialization(
    { parentId: msg.parentWorkItemId, subtasks: msg.subtasks },
    projectName
  );
  console.log(`[gateway] Forwarded decomposition under ${msg.parentWorkItemId}`);
  return result;
}

// Handle a terminal Task outcome reported by a project container's
// subscriber. A 'completed' status is informational
// — the agent's own gateway submission already carries the human-readable
// summary. A 'failed' status (retry exhaustion, timeout, or an invalid
// message) has no such comment, so ScrumMaster must post one itself and
// surface the ticket as needing attention rather than leaving it silently
// stuck `in-progress`. Also mirrors the outcome into the A2A Task record
// where one exists — best-effort: a process restart or a race with the
// agent's own completion report can mean there's nothing (or an
// already-terminal record) to update, which is not itself an error.
//
// Every report is also judged once (Delivery Monitoring REQ-04): a session that
// completed and submitted nothing is dispatched again, or a person is asked.
// That comes last, because it reopens the Task this report ends. A repeat of
// the report leaves the Task alone, which may be the re-prompted session's by
// then.
async function handleTaskStatus(envelope, projectName) {
  const { status, ticket_key, agent_name, reason, diagnostic } = envelope.payload || {};
  const taskId = envelope.taskId;

  if (!taskId) {
    console.warn('[gateway] task_status envelope missing taskId — dropping');
    return null;
  }

  const { silent, repeated } = await reprompt.judgeReport(projectName, envelope);

  // A container's subscriber reports only whether the agent process exited
  // cleanly. It cannot see that one of the submissions that process sent was
  // rejected here, or that a later one was dead-lettered for depending on a
  // rejected predecessor. Believing such a report is what let a story whose
  // subtask was never created still log as completed, so a Task carrying a
  // failed submission is recorded and logged as failed regardless of what
  // the container reports.
  const failedMessages = status === 'completed' ? taskStore.failedMessageIds(taskId) : [];
  const effectiveStatus = failedMessages.length > 0 ? 'failed' : status;

  if (!repeated && (effectiveStatus === 'completed' || effectiveStatus === 'failed')) {
    try {
      taskStore.applyTransition(taskId, { state: effectiveStatus });
    } catch (err) {
      // Unknown task (restart) or already terminal (race with the agent's
      // own report) — the canonical-projection behavior below still applies.
    }
  }

  if (status === 'completed') {
    if (failedMessages.length > 0) {
      console.error(
        `[gateway] Task ${taskId} reported completed by its container (agent=${agent_name || 'unknown'}) ` +
        `but ${failedMessages.length} of its gateway submission(s) failed (${failedMessages.join(', ')}) — recording it as failed`
      );
      if (silent) await reprompt.answerSilentSession(projectName, envelope);
      return { taskId, status: 'failed', failedMessageIds: failedMessages };
    }
    console.log(`[gateway] Task ${taskId} completed (agent=${agent_name || 'unknown'})`);
    if (silent) await reprompt.answerSilentSession(projectName, envelope);
    return { taskId, status };
  }

  if (status === 'failed') {
    const key = ticket_key || taskId;
    const label = agent_name || 'Agent';
    const outcome = reason === 'retries_exhausted' ? ' and retries were exhausted' : '';
    let comment = `[${label}] Execution failed for this task${outcome}.\n\nReason: ${reason || '(no reason provided)'}`;
    if (diagnostic) comment += `\n\nDiagnostic: ${diagnostic}`;
    comment += `\nTicket: ${key}`;

    await canonicalWorkItems.publishCommand(projectName, {
      command: 'transitionStatus', actor: label, workItemId: key, status: 'failed',
    });
    await postComment(key, { projectName, messageId: envelope.messageId }, label, comment, null);
    console.error(`[gateway] Task ${taskId} failed — ${key} blocked, reason: ${reason}`);
    return { taskId, status };
  }

  console.warn(`[gateway] Unknown task_status "${status}" for task ${taskId}`);
  return null;
}

// Handle a pipeline-failure retry. TWO messages share this type and this
// stream (V5.2 Canonical Delivery State REQ-01), and they are told apart by
// one field:
//
//  - **Jenkins'**, which carries the promoted pull requests and no canonical
//    id, because the Jira-key regex that used to name a ticket is gone. It is
//    relayed to core as `recordPipelineFailure`; ScrumMaster takes no action
//    on it itself and looks nothing up, unless it is marked (see below).
//  - **core's**, which carries the canonical `workItemId` core resolved from
//    those pull requests. Only this one names a work item, and this is the
//    one this service acts on: it redispatches the owner the canonical record
//    names, deduplicated per (work item, build) as it was before v5.1.
//
// v5.1 reduced this handler to logging the message, because it could not use
// a tracker key to find anything and nothing supplied it with a canonical id.
// It now has one.
//
// Jenkins' message with the mark `infrastructure` is not a failure of the
// project's code, so it goes to rebuilds.js before anything else here: it
// takes no dedupe key and dispatches nobody (Delivery Monitoring REQ-07).
// `delivery.lastAttempt` is true when the stream will not deliver it again.
async function handlePipelineRetry(msg, envelope, projectName, { lastAttempt = false } = {}) {
  const { workItemId, build_url, build_number, failed_stage, failure_log } = msg;

  if (msg.infrastructure === true) {
    return dispatchModules().rebuilds.handleInfrastructureFailure(projectName, msg, {
      messageId: envelope.messageId,
      lastAttempt,
      relay: () => relayToCore('recordPipelineFailure', msg, envelope, projectName),
    });
  }

  if (!workItemId) {
    return relayToCore('recordPipelineFailure', msg, envelope, projectName);
  }

  // A domain-level dedupe independent of this message's own messageId: core
  // publishes one retry per resolved work item, and two distinct failures of
  // the same build must not dispatch the owner twice. Keyed on the CANONICAL
  // id, never on a tracker key — which is the whole reason v5.1 deleted the
  // helper this calls.
  //
  // The key holds the message id of the retry that took it, as an arrival's
  // claim does. A redelivery of that message, after a stop between the flight
  // record and the agent's message, continues (Dispatch Admission REQ-05).
  const dedupeKey = `retry-dispatch:${workItemId}:${build_url || build_number || 'unknown'}`;
  const client = redis.getClient();
  const taken = await client.set(dedupeKey, envelope.messageId, { NX: true, EX: 3600 });
  if (taken !== 'OK' && (await client.get(dedupeKey)) !== envelope.messageId) {
    console.log(`[gateway] Duplicate pipeline_retry for ${workItemId} (build ${build_number || build_url}) — skipping`);
    return { workItemId, skipped: true };
  }

  // The item is marked as a repair when the integration branch's build failed
  // (Conflict Recovery REQ-09).
  const retry = { project: projectName, workItemId, buildUrl: build_url, dispatchId: envelope.messageId };
  // If the redispatch throws, give the key back. Otherwise the redelivery is
  // skipped as a duplicate and nobody is dispatched for the next hour.
  try {
    await dispatchModules().conflictRecovery.withRepairMark(retry, () => redispatchImplementationOwner(workItemId, {
      kind: 'pipeline_failure',
      build_url: build_url || null,
      build_number: build_number || null,
      // BF-027: the failing stage and the log's tail, which core forwards
      // when the build message carried them.
      failed_stage: failed_stage || null,
      failure_log: failure_log || null,
    }, { dispatchId: envelope.messageId }));
  } catch (err) {
    await redis.releaseOnce(dedupeKey);
    throw err;
  }
  return { workItemId, skipped: false };
}

// Redispatch the owner the canonical record names, following
// dispatchConsumer.js's canonical pattern (the owner from
// `assignee_agent_id`, the agent from the registry, the prompt from
// `buildRetryPrompt`'s evidence). `e39e9ab`'s Jira-reading
// `redispatchImplementationOwner`, which read the owner off a live tracker
// issue fetch, does not return.
//
// A person's task — a User Assignee and no agent — dispatches no one and is
// logged once as a person's task (human-work-items.md REQ-05).
//
// A work item with no assignee is logged at error level as unresolved, naming
// the workItemId and the message, and dispatches no one — the same shape an
// unresolved reference takes in core (REQ-02). An assignee no installed
// module offers is refused with a not-dispatched comment keyed by this retry
// (Agent Discovery REQ-07).
//
// `dispatchId` names this dispatch: the retry's message id, or Conflict
// Recovery's own with `path` 'conflict'. The item may be held instead of
// dispatched, and the hold then carries the evidence (Dispatch Admission
// REQ-05, REQ-07). A conflict's dispatch marks its record here, so that the
// offer of a hold marks it too (Conflict Recovery REQ-06).
async function redispatchImplementationOwner(workItemId, evidence, { dispatchId, path = 'pipeline-retry' }) {
  const conflict = evidence?.kind === 'merge_conflict';
  const cause = conflict ? 'merge conflict' : 'pipeline_retry';
  const full = await canonicalWorkItems.getWorkItem(workItemId, { full: true });
  if (!full) {
    console.error(
      `[gateway] Unresolved ${cause} for ${workItemId} — no canonical work item by that id, ` +
      `so no agent was redispatched (evidence: ${JSON.stringify(evidence)})`
    );
    return null;
  }
  if (!full.assignee_agent_id && full.assignee_user) {
    // A person's task (human-work-items.md REQ-05): nobody is dispatched, and
    // this is its one log line for the retry, in place of the unresolved one.
    console.log(
      `[gateway] ${cause} for ${workItemId} — a person's task (User Assignee "${full.assignee_user}"), ` +
      `so no agent was redispatched (evidence: ${JSON.stringify(evidence)})`
    );
    return null;
  }
  if (!full.assignee_agent_id) {
    console.error(
      `[gateway] Unresolved ${cause} for ${workItemId} — the work item has no assignee, ` +
      `so no agent was redispatched (evidence: ${JSON.stringify(evidence)})`
    );
    return null;
  }

  const { handlers, dispatchConsumer, buildRetryPrompt, conflictRecovery } = dispatchModules();
  // Prepared as on every dispatch path: an assignee no installed module
  // offers is refused (Agent Discovery REQ-07), a PM Agent task gets its
  // identity, model and lifecycle entry (PM Agents REQ-20 to REQ-22), and the
  // definition is resolved or refused (Agent Definitions REQ-06 to REQ-12),
  // each refusal keyed by this retry or this conflict.
  const refusalKey = conflict
    ? `merge-conflict:${workItemId}:${evidence.episode_id}`
    : `pipeline-retry:${workItemId}:${evidence?.build_number ?? ''}`;
  const prepared = await dispatchConsumer.prepareDispatch(full, refusalKey, { path, dispatchId, evidence });
  if (!prepared || prepared.held) return null;
  const { agent, effectiveConfiguration } = prepared;
  await admission.dispatchAdmitted(full, prepared.admission, async () => {
    const issueLike = await dispatchConsumer.preparedIssueLike(full, prepared);
    const { retrieved, record: memoryRecord } = await dispatchContext.retrieveForDispatch(issueLike);
    await handlers.dispatchTask(issueLike, agent, {
      dispatchId,
      promptFactory: (task, message) => buildRetryPrompt(issueLike, agent, evidence, task, message, retrieved),
      memoryRecord,
      effectiveConfiguration,
    });
  });
  if (conflict) await conflictRecovery.markDispatched(full.project, evidence);
  return { workItemId, agentId: agent.id };
}

// The Task a submission names, or null when Core has no such work item or no
// dispatch for it. After a restart this process holds no Task, so the record is
// built from Core's work item and Core's A2A record of the Task. Core is also
// read when the Task is held and the message its report refers to is not, or
// has no outcome here: that message may be from before the restart, and Core
// archives a message and its outcome a moment after the fact.
//
// A failed read raises, so the entry is redelivered and the report is not lost.
// For a held Task it is logged, and the lineage check decides, which defers a
// message whose predecessor is still in work without using up an attempt.
async function findTask(taskId, referenceMessageId) {
  const held = taskStore.getTaskById(taskId);
  if (held && (!referenceMessageId || taskStore.hasSettled(taskId, referenceMessageId))) return held;

  const item = held ? null : await canonicalWorkItems.getWorkItem(taskId);
  if (!held && !item) return null;
  let archived;
  try {
    archived = await canonicalWorkItems.getA2ATask(taskId);
  } catch (err) {
    if (!held) throw err;
    console.warn(`[gateway] Could not read Core's A2A record of task ${taskId}: ${err.message}`);
    return held;
  }
  const rows = archived?.messages || [];
  const lastDispatch = rows.findLastIndex(row => row.direction === 'dispatch');
  // A dispatch may have registered the Task during the reads.
  if (lastDispatch < 0) return taskStore.getTaskById(taskId);

  const messages = [];
  const artifacts = [];
  let state = 'working';
  rows.forEach((row, i) => {
    const { messageId, message } = row;
    if (row.direction === 'dispatch') messages.push({ messageId, message, outcome: 'succeeded' });
    else if (row.verdict === 'applied') {
      // A dispatch supersedes the failures before it, as handlers.js's reopen does.
      const outcome = row.outcome === 'failed' && i < lastDispatch ? 'superseded' : row.outcome;
      messages.push({ messageId, message, outcome });
      artifacts.push(...(row.artifacts || []).map(({ artifact }) => artifact));
      if (i > lastDispatch) state = row.state;
    } else if (row.reason === 'dead_lettered') {
      messages.push({ messageId, outcome: i < lastDispatch ? 'superseded' : 'failed' });
    }
  });
  // A reference Core does not hold may be a newer dispatch it has not archived
  // yet, so the Task is not taken as finished.
  if (referenceMessageId && !messages.some(m => m.messageId === referenceMessageId)) state = 'working';

  return taskStore.restore({
    id: taskId,
    contextId: archived.contextId || item?.parent_id || taskId,
    metadata: {
      projectName: item?.project || archived.project,
      agentId: rows[lastDispatch].metadata?.effectiveConfiguration?.agentId || item?.assignee_agent_id,
    },
    state,
    messages,
    artifacts,
  });
}

// Apply an incoming agent submission to the stored A2A Task, then translate
// the resulting state/message/artifacts into canonical-state side effects
// (comment, needs-clarification, assign, create_subtask, open_pr), routed
// through core's Streams command channel. There is no mode branch from v5.1:
// ScrumMaster publishes the same canonical commands in every mode, and for a
// project in Jira mode core's write gate refuses each gated one and
// dead-letters it as WRITE_GATE_REJECTED.
//
// The Task's own id is the work item's canonical id, in every mode
// (handlers.js's dispatchTask registers it as `issue.key`, which
// dispatchConsumer.js's issueLikeFromCanonical sets from the canonical
// record), so `record.id` below is the work item every side effect applies
// to.
async function handleA2ASubmission(envelope, projectName) {
  const msg = envelope.payload || {};
  const errors = [];
  if (!schema.TASK_STATES.includes(msg.state)) errors.push(`payload.state must be one of ${schema.TASK_STATES.join('/')}`);
  try {
    schema.validateMessage(msg.message);
  } catch (err) {
    errors.push(err.message);
  }
  for (const artifact of msg.artifacts || []) {
    try {
      schema.validateArtifact(artifact);
    } catch (err) {
      errors.push(err.message);
    }
  }
  // Durable A2A Message Record REQ-04: each exit below publishes
  // ScrumMaster's verdict on this submission to core.
  const refuse = (reason, extra = {}) => publishVerdictLogged(projectName, {
    taskId: envelope.taskId,
    messageId: msg.message.messageId,
    sourceMessageId: envelope.messageId,
    verdict: 'refused',
    reason,
    ...extra,
  });

  if (errors.length > 0) {
    console.warn(`[gateway] Rejected invalid A2A submission for task ${envelope.taskId}:`, errors.join('; '));
    // Only a message core can key — by its Task and its own messageId — is
    // given a verdict; core stores nothing for any other.
    if (typeof envelope.taskId === 'string' && envelope.taskId &&
        typeof msg.message?.messageId === 'string' && msg.message.messageId) {
      await refuse('invalid');
    }
    return null;
  }

  const taskId = envelope.taskId;
  const record = await findTask(taskId, msg.message.referenceMessageId);
  if (!record) {
    console.warn(`[gateway] Unknown task ${taskId} on ${registry.gatewayStreamName(projectName)} — dropping`);
    await refuse('unknown_task');
    return null;
  }

  const taskProjectName = record.metadata.projectName?.toLowerCase();
  if (taskProjectName && taskProjectName !== registry.normalizeProjectName(projectName)) {
    console.warn(`[gateway] Task ${taskId} belongs to project "${taskProjectName}", not "${projectName}" — dropping`);
    await refuse('wrong_project');
    return null;
  }

  const message = msg.message;
  if (message.role !== 'agent') {
    console.warn(`[gateway] Task ${taskId} submission has role "${message.role}", expected "agent" — dropping`);
    await refuse('wrong_role');
    return null;
  }

  // PM Agents REQ-19, REQ-24: who the work item is assigned to NOW decides
  // whether this is a PM Agent task, and so whose name every write below
  // carries. Read once, before anything is applied, from the work item's own
  // record — never from `record.metadata.agentId`, which a reopened Task keeps
  // from its first dispatch (handlers.js's dispatchTask).
  const current = await readCurrentAssignment(record);
  let pmActor = null;
  if (current && registry.isPmAgent(current.agentId)) {
    const sessionId = message.metadata?.sessionId;
    if (!isNameableSessionId(sessionId)) {
      // REQ-19: "A write that cannot name a session MUST fail, not fall back
      // to an unnamed actor." Refused before it is applied, so nothing at all
      // is written for it.
      console.warn(
        `[gateway] Task ${taskId} is a ${current.agentId} task and message ${message.messageId} carries no usable ` +
        `metadata.sessionId — refused, nothing written`
      );
      await refuse('invalid');
      return null;
    }
    pmActor = `${current.agentId}:${sessionId}`;
  }

  const acceptedMessageIds = await findAcceptedPredecessor(record, message, projectName);
  const stateBeforeApplying = record.state;
  try {
    taskStore.applyTransition(taskId, {
      state: msg.state,
      message,
      artifacts: msg.artifacts,
      acceptedMessageIds,
      requireSuccessfulReference: true,
    });
  } catch (err) {
    if (err instanceof taskStore.A2ATerminalTaskError) {
      await refuse('task_finished', { finishedState: stateBeforeApplying });
      await reportTaskAlreadyFinished(record, stateBeforeApplying, projectName, envelope);
      return { ticket_key: record.id, alreadyFinished: stateBeforeApplying };
    }
    throw err;
  }

  // applyTransition returned: taskStore has recorded the message and moved
  // the Task to its state (or found it already succeeded). Published before
  // any of the projection and RAISED on failure, as a failed appendComment
  // publication is: idempotency.once then records no outcome, the entry stays
  // pending, and its redelivery applies the still-pending message again
  // without recording it twice, and publishes this again.
  try {
    await publishVerdict(projectName, {
      taskId, messageId: message.messageId, sourceMessageId: envelope.messageId, verdict: 'applied',
    });
  } catch (err) {
    console.error(
      `[gateway] Could not publish the "applied" verdict for message ${message.messageId} of task ${taskId} ` +
      `to core: ${err.message} — the entry stays pending and will be redelivered`
    );
    throw err;
  }

  const workItemId = record.id;

  let outcome;
  let waiting = null;
  try {
    const ctx = { projectName, messageId: envelope.messageId };

    // A PM Agent task's writes name `<agentId>:<sessionId>` as actor and
    // author (PM Agents REQ-19); every other agent's keep the catalog's
    // display name, as before.
    const agentName = pmActor || deriveAgentDisplayName(record);
    const textPart = message.parts.find(p => p.kind === 'text');
    const dataPart = message.parts.find(p => p.kind === 'data');
    const body = textPart?.text;
    const operation = dataPart?.data?.operation;
    const reference = dataPart?.data?.reference;

    if (schema.INTERRUPTED_STATES.includes(msg.state)) {
      await handleInterrupted(workItemId, agentName, msg.state, body, reference, ctx);
      outcome = { ticket_key: workItemId };
    } else if (msg.state === 'completed') {
      const closedByPr = await handleCompleted(workItemId, agentName, body, msg.artifacts, ctx);
      // A report handled again after its item was dispatched again closes
      // nothing: the newer dispatch has its own report.
      const applied = record.messages.findIndex(m => m.messageId === message.messageId);
      const redispatched = record.messages.slice(applied + 1).some(m => m.role === 'client');
      if (!closedByPr && !redispatched) {
        try {
          const closed = pmActor
            ? await closeCompletedPmTask(workItemId, current, pmActor, ctx)
            : await closeCompletedSubtask(workItemId, agentName, ctx);
          if (!closed) await reportUnchangedRepair(workItemId, ctx);
        } catch (err) {
          if (!(err instanceof RequestedSubtasksPendingError)) throw err;
          waiting = err;
        }
      }
      outcome = { ticket_key: workItemId };
    } else if (msg.state === 'failed' || msg.state === 'canceled' || msg.state === 'rejected') {
      await handleTerminalFailure(workItemId, agentName, msg.state, body, ctx);
      outcome = { ticket_key: workItemId };
    } else {
      // Non-terminal, non-interrupted (submitted/working): branch on the
      // requested operation, if any.
      switch (operation) {
        case 'comment':
          await postFormattedComment(workItemId, agentName, body, reference, ctx);
          outcome = { ticket_key: workItemId };
          break;
        case 'reassign':
          outcome = await handleReassign(record, dataPart.data.agentFieldValue, agentName, ctx)
            ? { ticket_key: workItemId }
            : null;
          break;
        case 'create_subtask':
          outcome = await handleCreateSubtask(record, dataPart.data, ctx, { current, pmActor });
          break;
        case 'create_work_item':
        case 'add_artifact_link':
        case 'create_person_task':
        case 'record_decision':
        case 'update_open_decision':
        case 'create_link':
          // PM Agents REQ-25 (and REQ-12, REQ-14, REQ-15, REQ-17): accepted
          // only from a PM Agent task, as REQ-24 recognises one. From any other
          // agent each is reported exactly as an unsupported operation is.
          if (!pmActor) {
            await reportUnsupportedOperation(workItemId, operation, ctx);
            outcome = null;
          } else {
            outcome = await handlePmOperation(operation, dataPart.data, body, {
              workItemId, project: current.project || projectName, pmActor, ctx,
            });
          }
          break;
        case undefined:
          // A working-state message with no data part is a plain progress note.
          if (body) await postFormattedComment(workItemId, agentName, body, reference, ctx);
          outcome = { ticket_key: workItemId };
          break;
        default:
          await reportUnsupportedOperation(workItemId, operation, ctx);
          outcome = null;
      }
    }
  } catch (err) {
    if (err?.permanent) taskStore.markMessageFailed(taskId, message.messageId);
    throw err;
  }

  if (outcome === null) taskStore.markMessageFailed(taskId, message.messageId);
  else taskStore.markMessageSucceeded(taskId, message.messageId);
  await publishVerdictLogged(projectName, {
    taskId,
    messageId: message.messageId,
    sourceMessageId: envelope.messageId,
    outcome: outcome === null ? 'failed' : 'succeeded',
  });
  // Raised only now, with the message recorded as succeeded: a message that
  // refers to it does not wait, and its redelivery leaves the Task's state alone.
  if (waiting) throw waiting;
  return outcome;
}

// A genuinely new submission that arrives after its Task has already
// finished. This is not a redelivery of something already applied — that is
// recognised a layer up, by messageId, and costs nothing. This is a later
// message with its own identity, and there is no longer anything to apply it
// to.
//
// Retrying it cannot help: the Task's state will not become non-terminal on
// its own, so every attempt fails identically until the entry is
// dead-lettered — and dead-lettering it records that message as failed
// against the Task (markDeadLetteredSubmissionFailed above), which then
// turns the container's later, truthful "completed" report into "failed"
// (handleTaskStatus consults failedMessageIds). One stray late message would
// cost a Task that genuinely finished its own outcome.
//
// So the entry is acknowledged on its first delivery instead: no retries, no
// dead letter, nothing recorded against the Task. What an operator needs —
// that a further update arrived too late to be applied, and what the work had
// already finished as — is written where they will see it, on the work item
// itself. Nothing else about the item changes: its recorded outcome is
// exactly what this is protecting.
async function reportTaskAlreadyFinished(record, finishedState, projectName, envelope) {
  const ticketKey = record.id;
  const ctx = { projectName, messageId: envelope.messageId };
  const comment =
    `[system] A further update arrived for this work item after its assigned work had already finished ` +
    `(${finishedState}), so it was not applied and the recorded outcome stands.\n\n` +
    `Restarting work on this item is a fresh dispatch of it, not a resend.\n` +
    `Ticket: ${ticketKey}`;

  await postComment(ticketKey, ctx, 'system', comment, null);
  console.warn(
    `[gateway] Task ${record.id} is already ${finishedState} — a later message was acknowledged without being ` +
    `applied, and reported on ${ticketKey}`
  );
}

// A reference absent from in-memory history may still be a valid predecessor
// already durably accepted onto this Task's gateway stream. The producer's
// existing reference chain is the causal contract; Redis fetch batches do
// not create an additional submission/batch protocol.
async function findAcceptedPredecessor(record, message, projectName) {
  const referenceMessageId = message.referenceMessageId;
  if (!referenceMessageId || record.messages.some(candidate => candidate.messageId === referenceMessageId)) {
    return undefined;
  }

  const client = redis.getClient();
  const stream = registry.gatewayStreamName(projectName);
  const entries = await client.xRange(stream, '-', '+');
  for (const entry of entries) {
    const accepted = fromStreamFields(entry.message);
    if (
      accepted?.taskId === record.id &&
      accepted.payload?.message?.taskId === record.id &&
      accepted.payload.message.messageId === referenceMessageId
    ) {
      return new Set([referenceMessageId]);
    }
  }
  return undefined;
}

function deriveAgentDisplayName(record) {
  const agent = registry.getAgent(record.metadata.agentId);
  return agent?.displayName || record.metadata.agentId || 'Agent';
}

function formatReference(reference) {
  if (!reference) return null;
  return typeof reference === 'string'
    ? reference
    : `${reference.file}${reference.function ? ` → ${reference.function}` : ''}`;
}

// `reference` is untyped agent-supplied data (dataPart.data.reference) —
// either a plain string or a { file, function } pair. The internal API's
// appendComment command has dedicated referenceFile/referenceFunction
// fields, so pull them out structurally when available; a bare string
// reference has nothing to split and still
// reaches the reader via the formatted comment body itself.
function referenceFields(reference) {
  if (reference && typeof reference === 'object') {
    return { referenceFile: reference.file || null, referenceFunction: reference.function || null };
  }
  return { referenceFile: null, referenceFunction: null };
}

// Post one comment. `formattedBody` is the exact text, routed through core's
// appendComment Streams command — the only destination in every mode.
// `ctx.messageId` is threaded through as the comment's
// sourceMessageId so a redelivered gateway entry can't double-post it
// (append_comment's own redelivery guard).
async function postComment(ticketKey, ctx, agentName, formattedBody, reference) {
  const { referenceFile, referenceFunction } = referenceFields(reference);
  await canonicalWorkItems.publishCommand(ctx.projectName, {
    command: 'appendComment',
    actor: agentName,
    workItemId: ticketKey,
    author: agentName,
    body: formattedBody,
    referenceFile,
    referenceFunction,
    sourceMessageId: ctx.messageId || null,
  });
}

// Enforce the Agent Comment Standard from the spec
async function postFormattedComment(ticketKey, agentName, body, reference, ctx) {
  let formatted = `[${agentName}] ${body || '(no summary provided)'}`;
  const ref = formatReference(reference);
  if (ref) {
    formatted += `\n\nReference: ${ref}`;
  }
  formatted += `\nTicket: ${ticketKey}`;

  await postComment(ticketKey, ctx, agentName, formatted, reference);
  console.log(`[gateway] Posted comment on ${ticketKey}`);
}

// 'needs-clarification' is the minimum-vocabulary status that means
// "blocked / needs input", so an interrupted submission transitions the work
// item into it.
async function handleInterrupted(ticketKey, agentName, state, body, reference, ctx) {
  const label = state === 'auth-required' ? 'AUTHORIZATION REQUIRED' : 'BLOCKED';
  let comment = `[${agentName}] ${label} — ${body || '(no reason provided)'}`;
  const ref = formatReference(reference);
  if (ref) comment += `\n\nReference: ${ref}`;
  comment += `\nTicket: ${ticketKey}`;

  await canonicalWorkItems.publishCommand(ctx.projectName, {
    command: 'transitionStatus', actor: agentName, workItemId: ticketKey, status: 'needs-clarification',
  });
  await postComment(ticketKey, ctx, agentName, comment, reference);
  console.log(`[gateway] Set ${state} on ${ticketKey}`);
}

// A2A's canceled/rejected states have no dedicated entry in the minimum
// canonical vocabulary (status_vocabulary.py) — both fold into 'cancelled',
// the closest terminal status meaning "will not be retried, not a genuine
// execution failure".
function mapTerminalStateToStatus(state) {
  return state === 'failed' ? 'failed' : 'cancelled';
}

async function handleTerminalFailure(ticketKey, agentName, state, body, ctx) {
  const comment = `[${agentName}] Task ${state.toUpperCase()} — ${body || '(no detail provided)'}\nTicket: ${ticketKey}`;

  await canonicalWorkItems.publishCommand(ctx.projectName, {
    command: 'transitionStatus', actor: agentName, workItemId: ticketKey, status: mapTerminalStateToStatus(state),
  });
  await postComment(ticketKey, ctx, agentName, comment, null);
  console.log(`[gateway] Task ${state} on ${ticketKey}`);
}

// Read the work item's own persisted status. Only for reporting: the
// gateway's in-memory Task state is not the work item's status, and a report
// with a pull request does not change that status, so a log line that names a
// status has to go and look rather than assert one. A failed read must never turn a
// successful projection into a retry, so it degrades to "not known" and says
// so.
async function persistedStatus(ticketKey, ctx) {
  try {
    const item = await canonicalWorkItems.getWorkItem(ticketKey);
    return item && item.status ? item.status : null;
  } catch (err) {
    console.warn(`[gateway] Could not read the persisted status of ${ticketKey}: ${err.message}`);
    return null;
  }
}

// Handle a completed Task. A "pull-request" Artifact means the agent opened
// a PR — record the association and post a comment. Opening a PR must not
// move the work item out of whatever status it is in, or change its recorded
// owner: Core moves it once tests pass and the merge and the beta deploy
// succeed, a subtask of a story to `done` and any other item into review
// (Subtask Completion). So there is no status transition to make here. An item
// completed with no pull request is moved, when it may be, by
// closeCompletedPmTask or closeCompletedSubtask after this.
//
// **The association is V5.2 REQ-03.** The PR url was already parsed out of
// the Artifact and used only to compose the comment; it is now ALSO recorded
// as a `pull_request` association on the work item, through the same
// `publishCommand` path every other canonical write uses. That is the signal
// REQ-02's resolver reads to turn a deployed pull request back into the work
// item that delivered it — which needs no new A2A operation, no
// agent-documentation change and no new ingress, because the agent already
// supplies the PR and this call site already holds both the work-item id and
// the url. Idempotence for a repeated completion is core's
// (`store.attach_artifact`): `publishCommand`'s `dedupeKey` expires, so a
// second completion must not leave a second row, and the row's reference is
// normalized on the way in.
//
// The Artifact is optional and stays optional: a task completed without one
// leaves no association, which REQ-02 handles by recording the later
// deployment as unresolved rather than dropping it.
async function handleCompleted(ticketKey, agentName, body, artifacts, ctx) {
  const prArtifact = (artifacts || []).find(a => a.name === 'pull-request');

  if (prArtifact) {
    const filePart = prArtifact.parts.find(p => p.kind === 'file');
    const summaryPart = prArtifact.parts.find(p => p.kind === 'text');
    const prUrl = filePart?.file?.uri;

    if (prUrl) {
      await canonicalWorkItems.publishCommand(ctx.projectName, {
        command: 'attachArtifact',
        actor: agentName,
        workItemId: ticketKey,
        artifactType: 'pull_request',
        reference: prUrl,
      });
    }

    const comment = `[${agentName}] PR opened and ready for review: ${prUrl}${summaryPart ? `\n\n${summaryPart.text}` : ''}\n\nTicket: ${ticketKey}`;
    await postComment(ticketKey, ctx, agentName, comment, null);

    const status = await persistedStatus(ticketKey, ctx);
    console.log(
      `[gateway] PR opened for ${ticketKey} — comment posted, no transition made here; ` +
      (status ? `${ticketKey} is "${status}"` : `${ticketKey}'s status could not be read`)
    );
    return true;
  }

  if (body) {
    await postComment(ticketKey, ctx, agentName, `[${agentName}] ${body}\nTicket: ${ticketKey}`, null);
  }
  console.log(`[gateway] Task completed for ${ticketKey}`);
  return false;
}

// Move a work item into the state that means "a human has to look at this":
// 'needs-clarification'. Every request the gateway refuses to act on ends
// here, so that a refusal is one visible state rather than a different one
// per refusal reason.
async function flagForAttention(ticketKey, actor, ctx) {
  await canonicalWorkItems.publishCommand(ctx.projectName, {
    command: 'transitionStatus', actor, workItemId: ticketKey, status: 'needs-clarification',
  });
}

// Every operation the gateway carries out, as the unsupported-operation
// comment lists them (PM Agents REQ-25; Shovel Ready Audit Story REQ-01's
// `create_link`). The last six are accepted from a PM Agent task only.
const SUPPORTED_OPERATIONS = [
  'comment', 'reassign', 'create_subtask',
  'create_work_item', 'add_artifact_link', 'create_person_task', 'record_decision', 'update_open_decision',
  'create_link',
];
const SUPPORTED_OPERATIONS_TEXT =
  `${SUPPORTED_OPERATIONS.slice(0, -1).join(', ')} and ${SUPPORTED_OPERATIONS[SUPPORTED_OPERATIONS.length - 1]}` +
  ' (the last six from a PM Agent task only)';

// Report an operation request that cannot be acted on because required data
// was missing, mode-aware. A dropped request used to leave the parent work
// item with no subtask/no reassignment, no comment, and no status change —
// nothing a human or the requesting agent could see — so the parent always
// gets a comment naming the missing field(s), with `detailLines` supplying
// whatever operation-specific context helps recovery (e.g. create_subtask's
// requested summary, or the project's permitted agent ids).
//
// This is not recoverable by the requesting agent resending, so the comment
// is written for a human, not the agent: a running agent never reads
// comments, and even one that somehow did could not usefully act on this —
// a resend that references the rejected message is refused by the same
// lineage check that makes markMessageFailed's failure durable (see
// taskStore.js's checkMessageLineage). The one real recovery is a fresh
// dispatch of this ticket, which taskStore.js's controlled-reopen path also
// clears the stale failure for.
//
// The work item is moved to the same needs-a-human state an unsupported
// operation moves it to (flagForAttention above). A dropped request leaves
// the parent with no subtask and no reassignment, and the comment is a row
// in a thread nobody is watching; without the state change the parent still
// reads as ready to work on, which is the one thing it is not. Both
// refusals are the same event — a request the gateway would not act on —
// and they must not leave the work item in two different states. An agent
// the gateway forwards and core refuses is not one of them: core's one
// rejection comment reports it, and the item keeps its status
// (human-work-items.md REQ-12, Escalation 1).
async function reportMissingFields(ticketKey, operation, missingFields, detailLines, ctx) {
  const comment =
    `[system] Cannot ${operation} — the request is missing ${missingFields.join(' and ')}.\n\n` +
    detailLines.map(line => `${line}\n`).join('') +
    `\nThis cannot be fixed by resending: the agent that made this request cannot see this comment, ` +
    `and a resend referencing the same rejected request would be refused for the same reason. A human ` +
    `must correct the request or the project's configuration and trigger a fresh dispatch of this ticket.\n` +
    `Ticket: ${ticketKey}`;

  await flagForAttention(ticketKey, 'system', ctx);
  await postComment(ticketKey, ctx, 'system', comment, null);
  console.error(`[gateway] ${operation} rejected on ${ticketKey} — missing ${missingFields.join(', ')}`);
}

// Report a request naming an operation this gateway has no handler for.
// Such a request used to be logged and dropped, leaving the work item with
// no record of it at all: the agent believed it had asked for something, the
// gateway did nothing, and the only trace was a container log line. Reported
// on the work item and flagged the same way every other refused request is.
async function reportUnsupportedOperation(ticketKey, operation, ctx) {
  const comment =
    `[system] Cannot carry out the requested operation "${operation}" — this gateway has no handler for it.\n\n` +
    `Supported operations are ${SUPPORTED_OPERATIONS_TEXT}.\n\n` +
    `This cannot be fixed by resending: the agent that made this request cannot see this comment, ` +
    `and a resend referencing the same rejected request would be refused for the same reason. A human ` +
    `must correct the request and trigger a fresh dispatch of this ticket.\n` +
    `Ticket: ${ticketKey}`;

  await flagForAttention(ticketKey, 'system', ctx);
  await postComment(ticketKey, ctx, 'system', comment, null);
  console.error(`[gateway] unsupported operation "${operation}" rejected on ${ticketKey}`);
}

// v4.1 agent-artifact-automation.md REQ-01 — a create_subtask request's
// optional specificationLink/artifactLinks, validated for shape only (never
// whether the artifact id actually resolves — that check lives in the
// core service, work-items.md REQ-04, and its rejection is reported
// through the materializeDecomposition dead-letter path, not this one).
// Returns phrases, not bare field names — carry-forward 5 (build brief
// §1b): reportMissingFields' "the request is missing ..." sentence must
// read as a reason a PRESENT field was refused, not as an absent one, so a
// malformed reference is never mistaken for a missing one.
function validateReferenceShape(data) {
  const problems = [];
  const { specificationLink, artifactLinks } = data;

  if (specificationLink !== undefined && specificationLink !== null) {
    const isWellFormed = specificationLink
      && typeof specificationLink === 'object'
      && !Array.isArray(specificationLink)
      && typeof specificationLink.artifactId === 'string' && specificationLink.artifactId.length > 0
      && typeof specificationLink.requirementId === 'string' && specificationLink.requirementId.length > 0;
    if (!isWellFormed) {
      problems.push(
        'a well-formed specificationLink (present, but not an object with non-empty "artifactId" and "requirementId" strings)'
      );
    }
  }

  if (artifactLinks !== undefined && artifactLinks !== null) {
    const isWellFormed = Array.isArray(artifactLinks) && artifactLinks.every(id => typeof id === 'string' && id.length > 0);
    if (!isWellFormed) {
      problems.push(
        'a well-formed artifactLinks list (present, but not an array of non-empty artifact id strings)'
      );
    }
  }

  return problems;
}

// Refinement Blockers and Write Sets REQ-01 and REQ-05 — a create_subtask
// request's own id and its three declarations, checked for shape only: the
// tool checks what a path or a sibling is, and Core stays the authority on
// blockers (REQ-07). Phrases for reportMissingFields, like the function above.
const SUBTASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateDeclarationShape(data) {
  const problems = [];
  const { subtaskId, blockedBy, writesFiles, writesServices } = data;

  if (subtaskId !== undefined && subtaskId !== null && !(typeof subtaskId === 'string' && SUBTASK_ID.test(subtaskId))) {
    problems.push('a subtaskId that is a UUID (present, but not a UUID)');
  }
  const lists = [['blockedBy', blockedBy], ['writesFiles', writesFiles], ['writesServices', writesServices]];
  for (const [name, value] of lists) {
    if (value === undefined || value === null) continue;
    const isWellFormed = Array.isArray(value) && value.length > 0 && value.every(v => typeof v === 'string' && v.length > 0);
    if (!isWellFormed) {
      problems.push(`a well-formed ${name} list (present, but not a non-empty array of non-empty strings)`);
    }
  }
  return problems;
}

// The agents a project permits that an installed module offers, for a
// refusal's text: an absent agent is left out (Agent Discovery REQ-06), as
// getEffectiveAgents leaves it out.
function permittedAgentsText(projectName) {
  const ids = registry.getEffectiveAgents(projectName).map(agent => agent.id);
  return ids.length > 0 ? ids.join(', ') : '(none configured for this project)';
}

// Report a create_subtask request that cannot be acted on — reportMissingFields
// with the create_subtask-specific context (the requested summary, and, when
// agentFieldValue is what's missing, the project's permitted agent ids).
async function reportSubtaskRejection(parentTicketKey, summary, missingFields, ctx) {
  const permitted = permittedAgentsText(ctx.projectName);

  const detailLines = [`Requested summary: ${summary ? `"${summary}"` : '(none supplied)'}`];
  if (missingFields.includes('agentFieldValue')) {
    detailLines.push(`Permitted agents for this project: ${permitted}`);
    if (summary) {
      detailLines.push(`The summary's "<Role>: ..." prefix named no single one of them, so no agent could be derived from it.`);
    }
  }

  await reportMissingFields(parentTicketKey, 'create_subtask', missingFields, detailLines, ctx);
}

// Change a work item's recorded implementation owner. The gateway checks
// nothing about the requested agent and forwards it: core is the only
// assignment validator (human-work-items.md REQ-12), and an agent it refuses
// leaves core's one rejection comment on the work item.
async function handleReassign(record, agentFieldValue, agentName, ctx) {
  const ticketKey = record.id;
  if (!agentFieldValue) {
    const permitted = permittedAgentsText(ctx.projectName);
    await reportMissingFields(ticketKey, 'reassign', ['agentFieldValue'], [`Permitted agents for this project: ${permitted}`], ctx);
    return false;
  }

  await canonicalWorkItems.publishCommand(ctx.projectName, {
    command: 'assign', actor: agentName, workItemId: ticketKey, agentId: agentFieldValue,
  });
  console.log(`[gateway] Assigned ${ticketKey} to ${agentFieldValue}`);
  return true;
}

// Create a subtask under the requesting Task's own work item.
//
// This operation has no counterpart of its own: in every mode it reuses the
// exact same core materializeDecomposition command dependencies.js's
// routeMaterialization already sends for Refinement Agent decompositions (a
// single-subtask, no-dependency decomposition is a degenerate case of the
// same contract; materialize.py creates it and immediately transitions it to
// 'ready'). This is deliberate, not a shortcut: every dispatch-eligible
// transition must go through the same core-event -> dispatchConsumer.js path
// regardless of ingress, so this function must NOT call dispatchTask
// directly — dispatchConsumer.js's existing consumer on
// work_item.status_changed picks up the 'ready' transition and dispatches it
// the same way it dispatches every other work item. The subtask id is minted
// here when the request carries none (a bare UUID — WorkItem.id is a
// UUIDField, a Vertair-issued id; the tool sends the one it printed as
// `subtaskId`) and guarded by the getOutcome/recordOutcome idempotency pattern, so a
// from-scratch retry reuses the same id instead of materializing a second
// work item.
async function handleCreateSubtask(record, data, ctx, { current = null, pmActor = null } = {}) {
  const { summary, description, specificationLink, artifactLinks } = data;
  const parentTicketKey = record.id;

  // An omitted agentFieldValue is recoverable when the summary's own
  // `<Role>: ...` prefix names exactly one agent this project has, other
  // than the requester itself — the id the request should have carried is
  // then implied by the request, not guessed, and cannot be the requester's
  // own id, which would route the subtask straight back to the agent that
  // asked for it. Everything else is reported on the parent work item below,
  // never dropped in silence.
  let agentFieldValue = data.agentFieldValue;
  if (!agentFieldValue && summary) {
    const derived = deriveAgentFromSummary(ctx.projectName, summary, {
      excludeAgentId: record.metadata.agentId,
    });
    if (derived) {
      agentFieldValue = derived.id;
      console.log(`[gateway] create_subtask under ${parentTicketKey} omitted agentFieldValue — derived "${agentFieldValue}" from the summary's role prefix`);
    }
  }

  const missing = [];
  if (!summary) missing.push('summary');
  if (!agentFieldValue) missing.push('agentFieldValue');
  // v4.1 REQ-01 — a malformed reference rejects the whole request the same
  // way a missing required field does: nothing is created, and nothing is
  // ever forwarded half-validated.
  missing.push(...validateReferenceShape(data));
  missing.push(...validateDeclarationShape(data));
  if (missing.length > 0) {
    console.warn(`[gateway] create_subtask missing required fields (${missing.join(', ')}) — reporting on ${parentTicketKey}. Received:`, JSON.stringify(data));
    await reportSubtaskRejection(parentTicketKey, summary, missing, ctx);
    return null;
  }

  // The agent is forwarded unchecked: core's materializer validates the
  // whole batch before any write and rejects it with one comment on the
  // parent (human-work-items.md REQ-12).
  const client = redis.getClient();
  const messageId = ctx.messageId;

  let subtaskId = await idempotency.getOutcome(client, 'subtask-create', messageId);
  if (subtaskId === undefined) {
    // The id the tool minted, so the agent can name this subtask as a blocker
    // (Refinement Blockers and Write Sets REQ-01); a message from an older
    // copy of the tool carries none, and gets one here as it always did.
    subtaskId = data.subtaskId || crypto.randomUUID();
    // v4.1 REQ-01 — the two optional references ride inside this
    // subtask entry untouched, forwarded unchanged to materialize.py,
    // which passes them through create_work_item exactly as `create`
    // does (work-items.md REQ-01, REQ-02). Included only when the
    // request actually carried them, so an unreferenced subtask's
    // canonical command is byte-for-byte what it was before this
    // feature.
    const subtaskEntry = { id: subtaskId, displayName: summary, description: description || '', agent: agentFieldValue };
    if (specificationLink) subtaskEntry.specificationLink = specificationLink;
    if (artifactLinks) subtaskEntry.artifactLinks = artifactLinks;
    // REQ-05 — the declarations ride unchanged, under the key the materializer
    // already reads for blockers. Absent stays absent: an undeclared write set
    // is the absence of both lists (REQ-04), never an empty one.
    if (data.blockedBy) subtaskEntry['Blocked By'] = data.blockedBy;
    if (data.writesFiles) subtaskEntry.writesFiles = data.writesFiles;
    if (data.writesServices) subtaskEntry.writesServices = data.writesServices;
    // The requesting agent is the actor (human-work-items.md REQ-12): the
    // work item's CURRENT agent assignee, read from its own record, so a
    // reassigned item's request is not attributed to the agent it was first
    // dispatched to (PM Agents REQ-03), and a PM Agent task's is
    // `<agentId>:<sessionId>` (REQ-19). Core's materializer rejects a
    // Refinement Agent batch naming a PM Agent by that actor's agent id. When
    // the work item could not be read, or names no agent assignee, no
    // `actor` is sent and Core's command consumer applies its own default.
    const command = {
      command: 'materializeDecomposition',
      message: {
        parentWorkItemId: parentTicketKey,
        subtasks: [subtaskEntry],
      },
    };
    const actor = pmActor || (current && current.agentId) || null;
    if (actor) command.actor = actor;
    else console.warn(`[gateway] create_subtask under ${parentTicketKey}: no current agent assignee was read, so no actor is sent`);
    await canonicalWorkItems.publishCommand(ctx.projectName, command);
    // PM Agents REQ-24, Subtask Completion REQ-13: a `completed` report makes
    // no transition while a child a create_subtask of the item's own published
    // is not yet in Core's list, so the ids are kept per work item — the
    // idempotency record above is keyed by message and cannot be listed by
    // task.
    await recordPublishedSubtask(client, parentTicketKey, subtaskId);
    await idempotency.recordOutcome(client, 'subtask-create', messageId, subtaskId);
    console.log(`[gateway] Materialized subtask ${subtaskId} under ${parentTicketKey} — dispatch follows from its own ready event`);
  } else {
    console.log(`[gateway] Reusing already-materialized subtask ${subtaskId} for messageId ${messageId}`);
  }
  return { subtaskId };
}

// ---------------------------------------------------------------------------
// PM Agent tasks (PM Agents REQ-03, REQ-12, REQ-14, REQ-15, REQ-17, REQ-19,
// REQ-24, REQ-25)
// ---------------------------------------------------------------------------

// The work item's current agent assignee and project, read once per
// submission through Core's own read (`getWorkItem`). Returns null when the
// read failed: the gateway then cannot tell a PM Agent task from any other,
// logs the failed read, and goes on exactly as before this feature — unless
// the Task was first dispatched to a PM Agent, when it raises instead, so the
// entry is redelivered rather than written under a name REQ-19 forbids. A
// work item Core does not have reads as one with no agent assignee.
async function readCurrentAssignment(record) {
  try {
    const item = await canonicalWorkItems.getWorkItem(record.id);
    return {
      agentId: (item && item.assignee_agent_id) || null,
      project: (item && item.project) || null,
      type: (item && item.type) || null,
      status: (item && (item.baseline || item.status)) || null,
    };
  } catch (err) {
    console.error(`[gateway] Could not read work item ${record.id} to learn its current agent assignee: ${err.message}`);
    if (registry.isPmAgent(record.metadata.agentId)) throw err;
    return null;
  }
}

// The session part of `<agentId>:<sessionId>` (REQ-19): the harness's own
// session id, which the submit tool puts in every message's
// `metadata.sessionId`. A value that is empty, or that could not be read back
// out of the actor and the comment-thread header it also appears in, names
// no session.
function isNameableSessionId(sessionId) {
  return typeof sessionId === 'string' && /^[^\s:|\]]+$/.test(sessionId);
}

// The ids of the subtasks a task's own create_subtask requests published, per
// work item. An id is needed only until Core has created the subtask, which
// takes seconds: from then on Core's own list of children has it. Core creates
// nothing for a request it refuses, and the id of such a request would keep its
// parent open. The ids are kept for 25 minutes after the newest request, which
// is longer than Core's three tries of a command take, ten minutes apart.
const PUBLISHED_SUBTASKS_SECONDS = 25 * 60;

// Only requested subtasks that Core has not created keep an item open. Nothing
// but its report would close it if Core has refused them, so the entry stays
// pending, without using up an attempt, until Core has them or their ids have
// expired. The stream's other entries are handled meanwhile.
class RequestedSubtasksPendingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RequestedSubtasksPendingError';
    this.retryWithoutAttempt = true;
  }
}

function publishedSubtasksKey(workItemId) {
  return `vertair:gateway:task-subtasks:${workItemId}`;
}

async function recordPublishedSubtask(client, workItemId, subtaskId) {
  const key = publishedSubtasksKey(workItemId);
  await client.sAdd(key, String(subtaskId));
  await client.expire(key, PUBLISHED_SUBTASKS_SECONDS);
}

// Why the children of an item keep it from closing, as one text, or null when
// nothing does: a child in Core's list by parentId is not `done`, or a subtask
// the item's own create_subtask requests published is not in that list yet.
// Raises when only such requested subtasks keep it open
// (RequestedSubtasksPendingError), and on a failed list read.
async function openChildren(workItemId) {
  const children = await canonicalWorkItems.listChildren(workItemId);
  const listed = new Set(children.map(child => String(child.id)));
  const open = children.filter(child => child.status !== 'done').map(child => `${child.id} (${child.status})`);
  const published = await redis.getClient().sMembers(publishedSubtasksKey(workItemId));
  const unseen = published.filter(id => !listed.has(id));
  const waitsFor = unseen.length ? `requested subtasks not yet created: ${unseen.join(', ')}` : null;
  if (waitsFor && open.length === 0) throw new RequestedSubtasksPendingError(`${workItemId} reported completed: ${waitsFor}`);
  return [open.length ? `children not done: ${open.join(', ')}` : null, waitsFor].filter(Boolean).join('; ') || null;
}

// PM Agents REQ-24: a PM Agent task whose session reports `completed` (with no
// pull request) is moved to `done`, with `<agentId>:<sessionId>` as actor —
// unless a child keeps it open (openChildren). Then nothing moves: Core's
// parent rollup closes it when its last child is done, so it never closes
// ahead of work it has delegated. A failed list read raises, so the entry is
// redelivered; the comment already posted is not posted twice (its
// sourceMessageId). A story is never moved: only a person accepts one
// (Subtask Completion REQ-04). Neither is a task that has ended meanwhile.
async function closeCompletedPmTask(workItemId, { type, status }, pmActor, ctx) {
  if (type === 'story') {
    console.log(`[gateway] ${workItemId} reported completed but is not moved to done: it is a story, and a person accepts it`);
    return false;
  }
  if (['done', 'cancelled'].includes(status)) {
    console.log(`[gateway] ${workItemId} reported completed but is not moved to done: its status is "${status}"`);
    return false;
  }
  const open = await openChildren(workItemId);
  if (open) {
    console.log(`[gateway] ${workItemId} reported completed but is not moved to done: ${open}`);
    return false;
  }
  await canonicalWorkItems.publishCommand(ctx.projectName, {
    command: 'transitionStatus', actor: pmActor, workItemId, status: 'done',
  }, { dedupeKey: `${ctx.messageId}:pm-completed-done` });
  console.log(`[gateway] ${workItemId} reported completed by ${pmActor} — moved to done`);
  return true;
}

// Subtask Completion REQ-13: a subtask of a story that its agent reports
// `completed` with no pull request is moved to `done`, with that agent as the
// actor. No deployment report will ever name it, so nothing else would move
// it. It stays where it is when Core holds a pull request for it (its
// deployment moves it), when its status does not stand for `ready` or
// `in-progress`, or when a child keeps it open.
//
// Runs after the report's comment. Every read raises on failure, so the entry
// is redelivered and the comment is not posted twice (its sourceMessageId).
async function closeCompletedSubtask(workItemId, agentName, ctx) {
  const stays = (why) => {
    console.log(`[gateway] ${workItemId} reported completed but is not moved to done: ${why}`);
    return false;
  };

  const item = await canonicalWorkItems.getWorkItem(workItemId, { full: true });
  if (!item || !item.parent_id) return stays('it is not a subtask of a story');
  if (item.type === 'story') return stays('it is a story, and a person accepts it');
  if (!['ready', 'in-progress'].includes(item.baseline || item.status)) return stays(`its status is "${item.status}"`);
  if ((item.artifacts || []).some(artifact => artifact.artifact_type === 'pull_request')) {
    return stays('it has a pull request, whose deployment moves it');
  }
  const parent = await canonicalWorkItems.getWorkItem(item.parent_id);
  if (parent?.type !== 'story') return stays('it is not a subtask of a story');
  const open = await openChildren(workItemId);
  if (open) return stays(open);

  await canonicalWorkItems.publishCommand(ctx.projectName, {
    command: 'transitionStatus', actor: agentName, workItemId, status: 'done',
  }, { dedupeKey: `${ctx.messageId}:subtask-completed-done` });
  console.log(`[gateway] ${workItemId} reported completed by ${agentName} — moved to done`);
  return true;
}

// Conflict Recovery REQ-09: a repair of a failed integration build that is
// reported `completed` with no pull request starts no new build, so nothing
// would end its mark, and the mark holds the project's new work. Only a person
// can go on from there, so one comment says what to do. The mark stays. There
// is no comment while a child keeps the item open, because the end of the last
// child closes it. An open pull request from an earlier dispatch may still
// build, so the comment says what to do only if there is none. Raises on a
// failed read, so the entry is redelivered; the comment is posted once (its
// sourceMessageId).
async function reportUnchangedRepair(workItemId, ctx) {
  const { admission } = dispatchModules();
  const item = await canonicalWorkItems.getWorkItem(workItemId, { full: true });
  const repair = item && await admission.repairOf(item);
  if (!repair || await openChildren(workItemId)) return;
  await postComment(workItemId, { ...ctx, messageId: `${ctx.messageId}:unchanged-repair` }, 'system',
    `[system] This item repairs the failed integration build ${repair.buildUrl}, and its agent finished without a new pull request. ` +
    'New work in this project waits for this item. If this item has no open pull request, no new build starts by itself, and ' +
    `a person must run the integration build again, or move this item by hand to \`done\` or \`cancelled\`.\nTicket: ${workItemId}`, null);
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// One id per message and name, minted the first time and reused on every
// redelivery, so a retried request creates the same work item rather than a
// second one. Recorded before the command that uses it is published.
async function mintIdsOnce(client, namespace, messageId, names) {
  const stored = await idempotency.getOutcome(client, namespace, messageId);
  if (stored && typeof stored === 'object') return stored;
  const ids = Object.fromEntries(names.map(name => [name, crypto.randomUUID()]));
  await idempotency.recordOutcome(client, namespace, messageId, ids);
  return ids;
}

async function handlePmOperation(operation, data, body, op) {
  switch (operation) {
    case 'create_work_item': return handleCreateWorkItem(data, op);
    case 'add_artifact_link': return handleAddArtifactLink(data, op);
    case 'create_person_task': return handleCreatePersonTask(data, op);
    case 'record_decision': return handleRecordDecision(data, op);
    case 'update_open_decision': return handleUpdateOpenDecision(data, body, op);
    case 'create_link': return handleCreateLink(data, op);
    default: throw new Error(`handlePmOperation has no handler for "${operation}"`);
  }
}

// The statuses `create_work_item` accepts: a proposal, a ready item, and one
// that waits on its `blocks` links (Shovel Ready Audit Story REQ-01, step 4).
const CREATE_WORK_ITEM_STATUSES = ['proposed', 'ready', 'waiting-on-dependency'];

// The fields of Core's `create` command `storyDetail` (store.py, create_work_item).
// Only these are forwarded, each a string; an empty one is allowed, since
// Story Foundry REQ-06 leaves a field empty when the sources give no value.
const STORY_DETAIL_FIELDS = [
  'behavior', 'acceptanceCriteria', 'constraints', 'edgeCases', 'outOfScope', 'valueHypothesis', 'testMeasurement',
];

// Phrases for what is wrong with a present `storyDetail`, in the voice
// validateReferenceShape uses: reasons a present field was refused.
function validateStoryDetailShape(storyDetail) {
  if (storyDetail === undefined) return [];
  if (!storyDetail || typeof storyDetail !== 'object' || Array.isArray(storyDetail)) {
    return ['a well-formed storyDetail (present, but not an object)'];
  }
  const bad = STORY_DETAIL_FIELDS.filter(field => storyDetail[field] !== undefined && typeof storyDetail[field] !== 'string');
  return bad.length > 0 ? [`a well-formed storyDetail (present, but ${bad.join(', ')} not a string)`] : [];
}

// PM Agents REQ-25: Core's `create` command, for a step item (no assignee) or
// a task or story (`agentFieldValue`). The assignee is forwarded unchecked:
// Core validates it, as on every assignment write. v8.2 widens it (Story
// Foundry REQ-01, REQ-05, REQ-07, E6; Shovel Ready Audit Story REQ-01,
// Escalation 10): a story's create needs no `parentId`, the status may be
// `waiting-on-dependency`, and `storyDetail` and `specificationLink` are
// forwarded to Core's `create`.
async function handleCreateWorkItem(data, { workItemId, project, pmActor, ctx }) {
  const missing = [];
  for (const field of ['type', 'displayName']) {
    if (!nonEmpty(data[field])) missing.push(field);
  }
  // Only a story may be created without a parent (Story Foundry REQ-01).
  if (data.parentId !== undefined || data.type !== 'story') {
    if (!nonEmpty(data.parentId)) missing.push('parentId');
  }
  if (!CREATE_WORK_ITEM_STATUSES.includes(data.status)) {
    missing.push('a status of "proposed", "ready" or "waiting-on-dependency"');
  }
  if (data.agentFieldValue !== undefined && !nonEmpty(data.agentFieldValue)) missing.push('a non-empty agentFieldValue');
  missing.push(...validateStoryDetailShape(data.storyDetail));
  missing.push(...validateReferenceShape({ specificationLink: data.specificationLink }));
  if (missing.length > 0) {
    await reportMissingFields(workItemId, 'create_work_item', missing, [], ctx);
    return null;
  }
  const client = redis.getClient();
  const { id } = await mintIdsOnce(client, 'pm-create-work-item', ctx.messageId, ['id']);
  const input = {
    id,
    project,
    type: data.type,
    displayName: data.displayName,
    description: typeof data.description === 'string' ? data.description : '',
    status: data.status,
  };
  if (data.parentId !== undefined) input.parentId = data.parentId;
  if (data.agentFieldValue !== undefined) input.assigneeAgentId = data.agentFieldValue;
  if (data.storyDetail !== undefined) {
    input.storyDetail = Object.fromEntries(
      STORY_DETAIL_FIELDS.filter(field => data.storyDetail[field] !== undefined).map(field => [field, data.storyDetail[field]])
    );
  }
  if (data.specificationLink !== undefined && data.specificationLink !== null) {
    input.specificationLink = {
      artifactId: data.specificationLink.artifactId, requirementId: data.specificationLink.requirementId,
    };
  }
  await canonicalWorkItems.publishCommand(ctx.projectName, { command: 'create', actor: pmActor, input },
    { dedupeKey: `${ctx.messageId}:create` });
  console.log(
    `[gateway] create_work_item from ${workItemId}: published ${id} (${data.type})` +
    (data.parentId !== undefined ? ` under ${data.parentId}` : ' with no parent')
  );
  return { workItemId: id };
}

// PM Agents REQ-25: Core's `addArtifactLink`, which Core applies once per
// work item and artifact.
async function handleAddArtifactLink(data, { workItemId, pmActor, ctx }) {
  const missing = ['workItemId', 'artifactId'].filter(field => !nonEmpty(data[field]));
  if (missing.length > 0) {
    await reportMissingFields(workItemId, 'add_artifact_link', missing, [], ctx);
    return null;
  }
  await canonicalWorkItems.publishCommand(ctx.projectName, {
    command: 'addArtifactLink', actor: pmActor, workItemId: data.workItemId, artifactId: data.artifactId,
  }, { dedupeKey: `${ctx.messageId}:add-artifact-link` });
  console.log(`[gateway] add_artifact_link from ${workItemId}: ${data.artifactId} on ${data.workItemId}`);
  return { workItemId: data.workItemId, artifactId: data.artifactId };
}

// Shovel Ready Audit Story REQ-01 (Escalation 10): Core's `createLink`, with
// the PM Agent as actor. Core validates both items and applies it once per
// (from, to, type), so a redelivery changes nothing more.
async function handleCreateLink(data, { workItemId, pmActor, ctx }) {
  const missing = ['fromWorkItemId', 'toWorkItemId', 'linkType'].filter(field => !nonEmpty(data[field]));
  if (missing.length > 0) {
    await reportMissingFields(workItemId, 'create_link', missing, [], ctx);
    return null;
  }
  await canonicalWorkItems.publishCommand(ctx.projectName, {
    command: 'createLink', actor: pmActor,
    fromWorkItemId: data.fromWorkItemId, toWorkItemId: data.toWorkItemId, linkType: data.linkType,
  }, { dedupeKey: `${ctx.messageId}:create-link` });
  console.log(`[gateway] create_link from ${workItemId}: ${data.fromWorkItemId} ${data.linkType} ${data.toWorkItemId}`);
  return { fromWorkItemId: data.fromWorkItemId, toWorkItemId: data.toWorkItemId, linkType: data.linkType };
}

// The record task's display name, built from the open decision's.
function recordTaskDisplayName(displayName) {
  return `Record the answer: ${displayName}`;
}

// PM Agents REQ-12 and REQ-14: a person-assigned work item (an open decision,
// or a person's task asking for a fact), created `ready` with the person as
// User Assignee and no agent, so it is never dispatched. With
// `recordTaskDescription` (an open decision, REQ-17) the same request also
// creates its record task — assigned to pm-adjudicating-agent, `proposed`,
// under the same parent — and a `records` link from the record task to the
// open decision. Core validates the person, as on every assignment write.
async function handleCreatePersonTask(data, { workItemId, project, pmActor, ctx }) {
  const missing = ['assigneeUser', 'parentId', 'displayName', 'description'].filter(field => !nonEmpty(data[field]));
  if (data.artifactId !== undefined && !nonEmpty(data.artifactId)) missing.push('a non-empty artifactId');
  if (data.recordTaskDescription !== undefined && !nonEmpty(data.recordTaskDescription)) {
    missing.push('a non-empty recordTaskDescription');
  }
  if (missing.length > 0) {
    await reportMissingFields(workItemId, 'create_person_task', missing, [], ctx);
    return null;
  }
  const withRecordTask = data.recordTaskDescription !== undefined;
  const client = redis.getClient();
  const ids = await mintIdsOnce(client, 'pm-create-person-task', ctx.messageId,
    withRecordTask ? ['personTaskId', 'recordTaskId'] : ['personTaskId']);

  const personTask = {
    id: ids.personTaskId,
    project,
    type: 'task',
    parentId: data.parentId,
    displayName: data.displayName,
    description: data.description,
    status: 'ready',
    assigneeUser: data.assigneeUser,
  };
  if (data.artifactId !== undefined) personTask.artifactLinks = [data.artifactId];
  await canonicalWorkItems.publishCommand(ctx.projectName, { command: 'create', actor: pmActor, input: personTask },
    { dedupeKey: `${ctx.messageId}:create-person-task` });

  if (withRecordTask) {
    await canonicalWorkItems.publishCommand(ctx.projectName, {
      command: 'create',
      actor: pmActor,
      input: {
        id: ids.recordTaskId,
        project,
        type: 'task',
        parentId: data.parentId,
        displayName: recordTaskDisplayName(data.displayName),
        description: data.recordTaskDescription,
        status: 'proposed',
        assigneeAgentId: 'pm-adjudicating-agent',
      },
    }, { dedupeKey: `${ctx.messageId}:create-record-task` });
    await canonicalWorkItems.publishCommand(ctx.projectName, {
      command: 'createLink',
      actor: pmActor,
      fromWorkItemId: ids.recordTaskId,
      toWorkItemId: ids.personTaskId,
      linkType: 'records',
    }, { dedupeKey: `${ctx.messageId}:records-link` });
  }
  console.log(
    `[gateway] create_person_task from ${workItemId}: ${ids.personTaskId} for "${data.assigneeUser}"` +
    (withRecordTask ? `, record task ${ids.recordTaskId} linked to it by "records"` : '')
  );
  return ids;
}

// The fields of Core's `recordDecision` command (decision-records.md REQ-07).
// Only these are forwarded from the agent's record, so neither `command` nor
// `actor` can be set by the agent.
const DECISION_RECORD_FIELDS = [
  'id', 'question', 'background', 'premises', 'options', 'menuPick', 'chosen', 'reason',
  'decidedBy', 'decidedAt', 'sources', 'supersedes', 'workItemIds',
];

// PM Agents REQ-15: the agent's decision record reaches Core as the
// `recordDecision` command, with `<agentId>:<sessionId>` as actor. Core
// validates the record and is idempotent on its caller-supplied id; a
// malformed one is dead-lettered by Core.
async function handleRecordDecision(data, { workItemId, pmActor, ctx }) {
  const record = data.record;
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    await reportMissingFields(workItemId, 'record_decision', ['a record object'], [], ctx);
    return null;
  }
  const command = { command: 'recordDecision', actor: pmActor };
  for (const field of DECISION_RECORD_FIELDS) {
    if (record[field] !== undefined) command[field] = record[field];
  }
  await canonicalWorkItems.publishCommand(ctx.projectName, command, { dedupeKey: `${ctx.messageId}:record-decision` });
  console.log(`[gateway] record_decision from ${workItemId}: published record ${record.id}`);
  return { decisionRecordId: record.id === undefined ? null : record.id };
}

// The open decision a record task acts on: the target of the `records` link
// from the calling work item, read from its own full record.
async function recordsLinkTarget(workItemId) {
  const full = await canonicalWorkItems.getWorkItem(workItemId, { full: true });
  const link = ((full && full.links) || []).find(l =>
    l.link_type === 'records' && String(l.from_work_item_id) === String(workItemId));
  return link ? String(link.to_work_item_id) : null;
}

// PM Agents REQ-17: a comment on the open decision this record task's
// `records` link names, and, with `close`, its move to `done`, both with
// `<agentId>:<sessionId>` as actor. A failed read raises, so the entry is
// redelivered.
async function handleUpdateOpenDecision(data, body, { workItemId, pmActor, ctx }) {
  const missing = [];
  if (!nonEmpty(body)) missing.push('the comment text');
  if (data.close !== undefined && typeof data.close !== 'boolean') missing.push('a close flag of true or false');
  const target = missing.length > 0 ? null : await recordsLinkTarget(workItemId);
  if (missing.length === 0 && !target) missing.push('a "records" link from this task to an open decision');
  if (missing.length > 0) {
    await reportMissingFields(workItemId, 'update_open_decision', missing, [], ctx);
    return null;
  }
  await postComment(target, ctx, pmActor, `[${pmActor}] ${body}\nTicket: ${target}`, null);
  if (data.close === true) {
    await canonicalWorkItems.publishCommand(ctx.projectName, {
      command: 'transitionStatus', actor: pmActor, workItemId: target, status: 'done',
    }, { dedupeKey: `${ctx.messageId}:close-open-decision` });
  }
  console.log(`[gateway] update_open_decision from ${workItemId}: commented on ${target}${data.close === true ? ' and closed it' : ''}`);
  return { openDecisionId: target, closed: data.close === true };
}

module.exports = {
  startGatewaySubscriber,
  stopGatewaySubscriber,
  _handleA2ASubmission: handleA2ASubmission,
  _handlePipelineRetry: handlePipelineRetry,
  _redispatchImplementationOwner: redispatchImplementationOwner,
  _dispatchGatewayOperation: dispatchGatewayOperation,
  _handleTaskStatus: handleTaskStatus,
  _gatewayConsumerOptions: gatewayConsumerOptions,
};
