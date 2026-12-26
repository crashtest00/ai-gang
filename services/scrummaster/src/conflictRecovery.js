'use strict';

// Conflict Recovery: what a check of a project's open pull requests does
// (REQ-03, REQ-05 to REQ-08), and the repair marks of the pipeline retry
// (REQ-09). changeRequests.js reads the pull requests and runs the timer.
// gateway.js's redispatchImplementationOwner makes the dispatch. The same check
// hands what it read to stallChecks.js (Delivery Monitoring REQ-01) and to
// verifications.js (Pull Request Verification REQ-04).
//
// THE RECORD. One Redis string per project, kept and written as admission.js's
// records are: one JSON object, every write inside
// `admission.inProjectQueue(project, fn)`, never expired. Its fields are pull
// request URLs in Core's normalized form.
//
//   vertair:dispatch:conflicts:{project}
//     url          the pull request, as the change request source gives it
//     workItemId   the item that is sent back
//     headCommit   the pull request's head commit. One head is one conflict
//     episodeId    the conflict's id. The ids of its comments, its dispatch and
//                  its stop derive from it, so a repeat adds nothing
//     startedAt    when the episode began (ISO 8601, UTC)
//     dispatched   true when this episode's dispatch has gone out
//     dispatches   the conflict dispatches so far, over every episode since the
//                  pull request last read mergeable
//     stopped      true when recovery has stopped and asks for a person
//
// The record is written before the comment, the dispatch or the stop, so a
// check after a stop of this process finds the episode and finishes it.

const crypto = require('crypto');
const redis = require('./redis');
const registry = require('./registry');
const admission = require('./admission');
const canonicalWorkItems = require('./canonicalWorkItems');
const { readChangeRequests, startChangeRequestChecks } = require('./changeRequests');
const stallChecks = require('./stallChecks');
const verifications = require('./verifications');

// REQ-08: the conflict dispatches one pull request gets before a person is
// asked, while it never reads mergeable.
const MAX_DISPATCHES = 3;

// REQ-07: how long a turn still counts as open after its last step has ended.
// The runtime records the end of a step before it publishes the session's
// report, and the report of a silent session dispatches the item again.
const REPORT_GRACE_MS = 2 * 60 * 1000;

// ---------------------------------------------------------------------------
// The records
// ---------------------------------------------------------------------------

async function readRecords(kind, project) {
  const value = await redis.getClient().get(admission.recordsKey(kind, project));
  return value ? JSON.parse(value) : {};
}

// Change one record: `next` gets the current one, or undefined, and returns
// the new one, or null for none.
function updateRecord(kind, project, key, next) {
  return admission.inProjectQueue(project, async () => {
    const records = await readRecords(kind, project);
    const record = next(records[key]);
    if (record === records[key]) return record;
    if (record) records[key] = record;
    else delete records[key];
    await redis.getClient().set(admission.recordsKey(kind, project), JSON.stringify(records));
    return record;
  });
}

const readConflicts = project => readRecords('conflicts', project);

// Mark an episode's dispatch as made, and count it, once. gateway.js calls it
// after the dispatch, also when an offer of held work made it. A record that
// has gone on to another episode, or is gone, is left as it is.
function markDispatched(project, { pull_request_url: url, episode_id: episodeId }) {
  return updateRecord('conflicts', project, normalizeReference(url), record =>
    (record && record.episodeId === episodeId && !record.dispatched
      ? { ...record, dispatched: true, dispatches: record.dispatches + 1 }
      : record));
}

// ---------------------------------------------------------------------------
// What Core's record says
// ---------------------------------------------------------------------------

// Core's normalize_reference (services/core/workitems/store.py): lower-case
// scheme, host, owner and repository; no trailing slash, query or fragment.
function normalizeReference(reference) {
  const text = String(reference ?? '').trim();
  const parsed = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)([^?#]*)/i.exec(text);
  if (!parsed) return text;
  const segments = parsed[3].replace(/\/+$/, '').split('/');
  for (const index of [1, 2]) {
    if (segments.length > index) segments[index] = segments[index].toLowerCase();
  }
  return `${parsed[1].toLowerCase()}://${parsed[2].toLowerCase()}${segments.join('/')}`;
}

const baselineStatus = full => full.baseline || full.status;

// The item's status rows, oldest first. A custom status counts as its baseline
// in the newest row alone, because Core gives no baseline for an older one.
function statusRows(full) {
  const rows = (full.history || []).filter(row => row.field === 'status');
  return rows.map((row, i) => {
    const newest = i === rows.length - 1 && row.new_value === full.status;
    return { id: String(row.id), at: Date.parse(row.occurred_at), values: newest ? [row.new_value, full.baseline] : [row.new_value] };
  });
}

// Whether the item entered `status` after `time`.
function enteredSince(full, status, time) {
  return statusRows(full).some(row => row.values.includes(status) && row.at > Date.parse(time));
}

// Every item in flight, with its flight record. A read that fails raises: the
// first recorder of a pull request cannot be told without all of them.
async function readItemsInFlight(project) {
  const items = [];
  for (const flight of Object.values(await admission.readFlights(project))) {
    const full = await canonicalWorkItems.getWorkItem(flight.workItemId, { full: true });
    if (full && !admission.hasEnded(flight, full)) items.push({ full, flight });
  }
  return items;
}

// REQ-03: the item in flight whose association with the pull request was
// recorded first, or null.
function firstRecorder(items, url) {
  let first = null;
  for (const item of items) {
    for (const artifact of item.full.artifacts || []) {
      if (artifact.artifact_type !== 'pull_request' || normalizeReference(artifact.reference) !== url) continue;
      const at = Date.parse(artifact.created_at);
      if (!first || at < first.at) first = { item, at };
    }
  }
  return first && first.item;
}

// REQ-07: whether a turn is queued or running on the item's thread. Read from
// Core, because this process's own Task store is empty after a restart.
//
// Core archives a dispatch a moment after it is sent, so a dispatch that went
// out and is not in Core yet is a queued turn too: the record's own, or the one
// that began the flight. A turn whose last step has just ended is open too:
// its report may not have been handled yet.
//
// An item that is not in flight has a null `flight`. Its newest dispatch alone
// is judged, and one that was never dispatched has no turn (Pull Request
// Verification REQ-04).
async function turnIsOpen({ full, flight }, record, now) {
  const task = await canonicalWorkItems.getA2ATask(String(full.id));
  const steps = (task && task.steps) || [];
  if (steps.some(step => !step.endedAt || now() - Date.parse(step.endedAt) < REPORT_GRACE_MS)) return true;

  const dispatches = ((task && task.messages) || []).filter(message => message.direction === 'dispatch');
  const newest = dispatches.reduce((a, b) => (a && Date.parse(a.timestamp) > Date.parse(b.timestamp) ? a : b), null);
  if (!newest) return Boolean(flight);
  if (flight && Date.parse(newest.timestamp) < Date.parse(flight.admittedAt)) return true;
  if (record && record.dispatched) {
    const sent = await sentEnvelopeId(record);
    const archived = sent
      ? dispatches.some(message => message.envelope && message.envelope.messageId === sent)
      : Date.parse(newest.timestamp) > Date.parse(record.startedAt);
    if (!archived) return true;
  }

  // A session's steps name the envelope that carried its dispatch.
  const ids = [newest.messageId, newest.envelope && newest.envelope.messageId].filter(Boolean);
  const hasStep = steps.some(step => ids.includes(step.messageId) || ids.includes(step.session));
  return !hasStep && !enteredSince(full, 'failed', newest.timestamp);
}

// ---------------------------------------------------------------------------
// One check of one project
// ---------------------------------------------------------------------------

async function checkProject(project, { read = readChangeRequests, now = Date.now } = {}) {
  // Required here, because dispatchConsumer.js reaches this module again
  // through gateway.js.
  const { projectRepository } = require('./dispatchConsumer');
  const requestedAt = now();
  const answer = await read(project, { repository: projectRepository(project) });
  const open = answer.ok && new Map(answer.changeRequests.map(request => [normalizeReference(request.url), request]));
  const at = now();
  // Core is read at most once, by the first of the two that needs it.
  let state = null;
  const readState = () => { state = state || readProjectState(project); return state; };
  // Conflict Recovery and the verifications of the pull requests first: they act
  // on what the source said, which grows older while the stall checks read Core.
  try {
    // The reading has logged why. A failed check changes nothing (REQ-02).
    if (open) await recoverConflicts(project, open, answer.integrationHead, readState, now);
  } finally {
    // It never throws, and it runs also when the source gave no answer.
    await verifications.checkVerifications(project, { open, requestedAt, now });
    await checkStalls(project, open, readState, at);
  }
}

// What one check reads from Core: whether the flight records are right, the
// holds, and every item in flight. The holds are read before the items:
// stallChecks.js's checkVerifications says why.
async function readProjectState(project) {
  const rebuilt = await admission.rebuildNow(project);
  const holds = await admission.readHolds(project);
  return { rebuilt, holds, items: await readItemsInFlight(project) };
}

async function recoverConflicts(project, open, integrationHead, readState, now) {
  const conflicting = [...open].filter(([, request]) => request.mergeState === 'conflicting');
  if (conflicting.length === 0 && Object.keys(await readConflicts(project)).length === 0) return;

  const { items } = await readState();
  await removeEndedRecords(project, open, items);
  const sentBack = new Set();
  for (const [url, request] of conflicting) {
    const item = firstRecorder(items, url);
    // A second conflict of the same item waits for the turn the first one got.
    if (!item || sentBack.has(item.full.id)) continue;
    try {
      if (await recover(project, url, request, item, integrationHead, now)) sentBack.add(item.full.id);
    } catch (err) {
      sentBack.add(item.full.id);
      console.error(`[conflict] ${project}: ${request.url} on ${item.full.id} was not finished (${err.message}) — the next check tries again`);
    }
  }
}

// Delivery Monitoring REQ-01: both stall checks, at every check of the project.
// `open` is false when the source could not be read, and the verifications,
// which only Core knows, are still checked. An error in one check does not stop
// the other. Without right flight records an item in flight can be missing, so
// neither check runs.
async function checkStalls(project, open, readState, at) {
  const attempt = async (name, run) => {
    try {
      await run();
    } catch (err) {
      console.error(`[stalls] ${project}: ${name} could not be checked (${err.message}) — the next check tries again`);
    }
  };
  await attempt('stalls', async () => {
    const { rebuilt, holds, items } = await readState();
    if (!rebuilt) throw new Error('the flight records are not rebuilt');
    await attempt('verifications', () => stallChecks.checkVerifications(project, { items, holds, now: at }));
    if (!open) return;
    const matched = [...open]
      .map(([url, request]) => ({ url, request, item: firstRecorder(items, url) }))
      .filter(({ item }) => item)
      .map(({ url, request, item }) => ({ url, request, full: item.full }));
    await attempt('pull request builds', () => stallChecks.checkPullRequestBuilds(project, { matched, holds, now: at }));
  });
}

// REQ-06: a record ends when its pull request reads mergeable or is no longer
// open, and when its item leaves flight or is `failed`. While the item has a
// hold the record stays, because the offer of the hold marks it.
async function removeEndedRecords(project, open, items) {
  const holds = await admission.readHolds(project);
  for (const [url, record] of Object.entries(await readConflicts(project))) {
    if (holds[record.workItemId]) continue;
    const request = open.get(url);
    const item = items.find(({ full }) => String(full.id) === record.workItemId);
    if (request && request.mergeState !== 'mergeable' && item && baselineStatus(item.full) !== 'failed') continue;
    await updateRecord('conflicts', project, url, () => null);
  }
}

// One conflicting pull request of one item in flight. Returns whether it sent
// the item back or asked for a person.
async function recover(project, url, request, item, integrationHead, now) {
  const { full } = item;
  const id = String(full.id);
  if ((await admission.readHolds(project))[id]) return false;
  if (['failed', 'needs-clarification'].includes(baselineStatus(full))) return false;

  let record = (await readConflicts(project))[url];
  // The item came back from `needs-clarification`, so a person has answered,
  // and what still conflicts is a new conflict (REQ-08).
  if (record && (record.workItemId !== id || enteredSince(full, 'needs-clarification', record.startedAt))) {
    record = await updateRecord('conflicts', project, url, () => null);
  }
  // A stop of this process between the dispatch and its mark.
  if (record && !record.dispatched && await sentEnvelopeId(record)) {
    record = await markDispatched(project, evidenceOf(record, integrationHead));
  }
  if (await turnIsOpen(item, record, now)) return false;

  const write = next => updateRecord('conflicts', project, url, () => next);
  if (record && record.stopped) return stopRecovery(full, record);
  if (record && record.headCommit === request.headCommit) {
    if (record.dispatched) return stopRecovery(full, await write({ ...record, stopped: true }));
    return sendBack(full, record, integrationHead);
  }
  const dispatches = record ? record.dispatches : 0;
  const next = await write({
    url: request.url,
    workItemId: id,
    headCommit: request.headCommit,
    episodeId: crypto.randomUUID(),
    startedAt: new Date().toISOString(),
    dispatched: false,
    dispatches,
    stopped: dispatches >= MAX_DISPATCHES,
  });
  return next.stopped ? stopRecovery(full, next) : sendBack(full, next, integrationHead);
}

const dispatchIdOf = record => `conflict:${record.episodeId}`;

// The id of the envelope that carried this episode's dispatch, or null when
// none went out. streams.publish keeps this key for seven days once a dispatch
// is on its agent's stream, and a check runs every five minutes.
function sentEnvelopeId(record) {
  return redis.getClient().get(`vertair:idem:publish:dispatch:${dispatchIdOf(record)}`);
}

function evidenceOf(record, integrationHead) {
  return {
    kind: 'merge_conflict',
    pull_request_url: record.url,
    head_commit: record.headCommit,
    integration_head: integrationHead || null,
    episode_id: record.episodeId,
  };
}

// REQ-05: the comment, then the owner's dispatch, or the comment alone for an
// item that has no agent. redispatchImplementationOwner marks the record.
async function sendBack(full, record, integrationHead) {
  const conflict = `${record.url} (head commit ${record.headCommit}) conflicts with the integration branch`
    + `${integrationHead ? ` (head commit ${integrationHead})` : ''}.`;
  if (!full.assignee_agent_id) {
    await comment(full, `${dispatchIdOf(record)}:person`, `${conflict} This item has no agent, so a person has to resolve the conflict.`);
    return false;
  }
  await comment(full, dispatchIdOf(record), `${conflict} The item was sent back to its owner, ${full.assignee_agent_id}, to resolve the conflict.`);
  await require('./gateway')._redispatchImplementationOwner(full.id, evidenceOf(record, integrationHead), {
    dispatchId: dispatchIdOf(record), path: admission.PATHS.CONFLICT,
  });
  return true;
}

// REQ-08: the comment, then the move, except for a person's task. A stopped
// record repeats both until the item has entered `needs-clarification`.
async function stopRecovery(full, record) {
  const reason = record.dispatched
    ? `the last attempt ended and the head commit is still ${record.headCommit}`
    : `it conflicts again at a new head commit, ${record.headCommit}, and it was never mergeable in between`;
  const attempts = record.dispatches === 1 ? '1 attempt' : `${record.dispatches} attempts`;
  await comment(full, `${dispatchIdOf(record)}:stopped`,
    `${record.url} still conflicts with the integration branch after ${attempts} to resolve it: ${reason}. `
    + 'ScrumMaster makes no further attempt, and a person must decide how to go on.');
  if (full.assignee_agent_id) {
    await canonicalWorkItems.publishCommand(full.project, {
      command: 'transitionStatus', actor: 'system', workItemId: full.id, status: 'needs-clarification',
    }, { dedupeKey: `${dispatchIdOf(record)}:needs-clarification` });
  }
  return Boolean(full.assignee_agent_id);
}

function comment(full, sourceMessageId, text) {
  return canonicalWorkItems.publishCommand(full.project, {
    command: 'appendComment',
    actor: 'system',
    workItemId: full.id,
    author: 'system',
    body: `[system] ${text}\nTicket: ${full.id}`,
    sourceMessageId,
  });
}

// REQ-01: the timer over every registered project. `options` are checkProject's,
// for tests. Returns `{ stop }`.
function startConflictChecks(options) {
  return startChangeRequestChecks({ projects: () => registry.getProjectNames(), check: name => checkProject(name, options) });
}

// ---------------------------------------------------------------------------
// Repair marks (REQ-09)
// ---------------------------------------------------------------------------

// Whether the last job in the URL is the integration branch's. A pull request's
// build ends in its own, such as `/job/PR-7/`, also below a folder or a
// pipeline that is itself called `dev`.
const isIntegrationBuild = buildUrl => typeof buildUrl === 'string' && /\/job\/dev(?!.*\/job\/)\//.test(buildUrl);

// Run a pipeline retry's redispatch with its item marked as the repair of the
// failed integration build. The mark comes first, so a hold carries it, and an
// arrival waits for the repair from its first moment. It is taken back when the
// redispatch throws or dispatches nobody, except when the gate holds it or an
// earlier delivery of the same dispatch already sent it. An earlier build's mark
// then comes back. A redelivery keeps the mark's time.
async function withRepairMark({ project, workItemId, buildUrl, dispatchId }, redispatch) {
  if (!isIntegrationBuild(buildUrl)) return redispatch();
  let before = null;
  await updateRecord('repairs', project, workItemId, current => {
    if (current && current.buildUrl === buildUrl) return current;
    before = current || null;
    return { workItemId, buildUrl, markedAt: new Date().toISOString() };
  });
  const takeBack = async () => {
    if (await admission.wasSent(dispatchId)) return;
    await updateRecord('repairs', project, workItemId, current =>
      (current && current.buildUrl === buildUrl ? before : current));
  };
  let result;
  try {
    result = await redispatch();
  } catch (err) {
    await takeBack();
    throw err;
  }
  if (!result) {
    const held = (await admission.readHolds(project))[workItemId];
    if (!held || held.dispatchId !== dispatchId) await takeBack();
  }
  return result;
}

module.exports = { checkProject, startConflictChecks, markDispatched, withRepairMark, readConflicts, normalizeReference, turnIsOpen };
