'use strict';

// Deliveries that stopped moving (Delivery Monitoring REQ-01 to REQ-03): an
// open pull request with no build, and a verification with no verdict.
// conflictRecovery.js's checkProject runs both checks on its own timer and
// hands them what it read. A check reports a stall once, as a comment on the
// work item. It changes no status and dispatches nothing.
//
// THE RECORD. One Redis string per project, kept and written as admission.js's
// records are: one JSON object, every write inside
// `admission.inProjectQueue(project, fn)`, never expired. Its fields are
// `{kind}:{workItemId}:{subject}`.
//
//   vertair:dispatch:stalls:{project}
//     id           a random id. The comment's id derives from it, so a comment
//                  that is posted again after a stop of this process adds nothing
//     kind         'pull-request-build' | 'verification'
//     workItemId   the item that gets the comment
//     subject      a pull request build's is `{url}@{head commit}`, with the URL
//                  in Core's normalized form. A verification's is the id of the
//                  dispatch
//     firstSeen    when the stall began (ISO 8601, UTC). The project's bound for
//                  the kind runs from it
//     reported     true when the comment has been posted
//
// A record is deleted by the first check that finds its stall ended, so the
// same stall is a new record when it returns.

const crypto = require('crypto');
const redis = require('./redis');
const registry = require('./registry');
const admission = require('./admission');
const canonicalWorkItems = require('./canonicalWorkItems');

const KINDS = Object.freeze({ PULL_REQUEST_BUILD: 'pull-request-build', VERIFICATION: 'verification' });

const QUALITY_ENGINEER_ID = 'quality-engineer-agent';

// The kind of the hold reason that a usage-limit pause gives (Quota-Aware
// Dispatch).
const PAUSE_REASON = 'usage-limit';

// How long streams.publish keeps the publish record of a dispatch.
const PUBLISH_RECORD_MS = 7 * 24 * 60 * 60 * 1000;

const MINUTE_MS = 60 * 1000;

// ---------------------------------------------------------------------------
// The life of a record (REQ-01)
// ---------------------------------------------------------------------------

async function readStalls(project) {
  const value = await redis.getClient().get(admission.recordsKey('stalls', project));
  return value ? JSON.parse(value) : {};
}

// Change the project's records in one section of its queue. `change` edits the
// object it gets and returns whether it changed anything.
function updateStalls(project, change) {
  return admission.inProjectQueue(project, async () => {
    const records = await readStalls(project);
    if (change(records)) await redis.getClient().set(admission.recordsKey('stalls', project), JSON.stringify(records));
    return records;
  });
}

const keyOf = ({ kind, workItemId, subject }) => `${kind}:${workItemId}:${subject}`;

// Bring the records of one kind to what its check found. `stalls` holds each
// stall found, as `{ full, subject, firstSeen, describe, lasts }`, where
// `describe` gives the comment's text for a duration, and `lasts(item)` says
// whether the item, read again by readAgain, still has the stall. `undecided(record)` says that the
// check could not tell whether the record's stall still lasts. A check calls
// this after its last read, so a read that fails changes no record.
async function settle(project, kind, { stalls, undecided, boundMinutes, now }) {
  const found = new Map(stalls.map(stall => {
    const record = { id: crypto.randomUUID(), kind, workItemId: String(stall.full.id), subject: stall.subject, firstSeen: stall.firstSeen, reported: false };
    return [keyOf(record), { stall, record }];
  }));
  const records = await updateStalls(project, current => {
    let changed = false;
    for (const [key, record] of Object.entries(current)) {
      if (record.kind !== kind || found.has(key) || undecided(record)) continue;
      delete current[key];
      changed = true;
    }
    for (const [key, { record }] of found) {
      if (current[key]) continue;
      current[key] = record;
      changed = true;
    }
    return changed;
  });

  for (const [key, { stall }] of found) {
    const record = records[key];
    const lasted = now - Date.parse(record.firstSeen);
    if (record.reported || lasted < boundMinutes * MINUTE_MS) continue;
    try {
      await report(project, key, record, stall, lasted);
    } catch (err) {
      console.error(`[stalls] ${project}: the stall ${key} was not reported (${err.message}) — the next check tries again`);
    }
  }
}

// The item as it is now: `{ full, flight, held }`, or null when it is no longer
// in flight. The hold is read first, for the reason checkVerifications gives.
async function readAgain(project, id) {
  const held = (await admission.readHolds(project))[id];
  const flight = (await admission.readFlights(project))[id];
  const full = flight && await canonicalWorkItems.getWorkItem(id, { full: true });
  return full && !admission.hasEnded(flight, full) ? { full, flight, held } : null;
}

// The comment, then the mark. The item was read before every other item of the
// check, so it is read again first. One that no longer has the stall gets no
// comment, and the next check ends its record. A stop between the two posts the same comment id
// again, which Core drops.
async function report(project, key, record, { describe, lasts }, lasted) {
  const item = await readAgain(project, record.workItemId);
  if (!item || !await lasts(item)) return;
  const { full } = item;
  console.log(`[stalls] ${project}: ${key} has lasted ${durationText(lasted)}`);
  await canonicalWorkItems.publishCommand(full.project, {
    command: 'appendComment',
    actor: 'system',
    workItemId: full.id,
    author: 'system',
    body: `[system] ${describe(durationText(lasted))}\nTicket: ${full.id}`,
    sourceMessageId: `stall:${record.id}`,
  });
  await updateStalls(project, current => {
    if (!current[key] || current[key].id !== record.id) return false;
    current[key].reported = true;
    return true;
  });
}

function durationText(ms) {
  const minutes = Math.floor(ms / MINUTE_MS);
  const parts = [];
  if (minutes >= 60) parts.push(`${Math.floor(minutes / 60)} h`);
  if (minutes % 60 > 0 || minutes < 60) parts.push(`${minutes % 60} min`);
  return parts.join(' ');
}

const boundsOf = project => registry.getProject(project).stallMinutes;

// ---------------------------------------------------------------------------
// An open pull request with no build (REQ-02)
// ---------------------------------------------------------------------------

// Whether the pull request is stalled: true, false, or null when the source did
// not say. One condition that is known to be false settles it.
function hasNoBuild({ mergeState, hasBuild }, full, held) {
  if (!['in-progress', 'in-review'].includes(admission.baselineStatus(full))) return false;
  if (held && held.reasons.some(reason => reason.kind === PAUSE_REASON)) return false;
  if (mergeState === 'conflicting' || hasBuild === true) return false;
  return mergeState === 'mergeable' && hasBuild === false ? true : null;
}

// `matched` holds the open pull requests that an item in flight recorded, each
// as `{ url, request, full }`: the URL in normalized form, the reading of
// changeRequests.js and the item. `holds` was read before the items.
async function checkPullRequestBuilds(project, { matched, holds, now }) {
  const stalls = [];
  const unknown = [];
  for (const { url, request, full } of matched) {
    const stalled = hasNoBuild(request, full, holds[String(full.id)]);
    if (stalled === null) unknown.push({ url, request, full });
    if (!stalled) continue;
    stalls.push({
      full,
      subject: `${url}@${request.headCommit}`,
      firstSeen: new Date(now).toISOString(),
      lasts: async item => hasNoBuild(request, item.full, item.held) === true,
      describe: lasted => `${request.url} (head commit ${request.headCommit}) has had no build for ${lasted}. `
        + 'The CI server has posted no status for this commit, so the pull request cannot merge. '
        + 'ScrumMaster only reports this, and a person must see why no build started.',
    });
  }
  // The build's status can be that of an older commit than the pull request's
  // head. The source then does not say which commit is the newest (null), and
  // no record of that pull request is judged.
  const undecided = record => unknown.some(({ url, request, full }) => record.workItemId === String(full.id)
    && (record.subject === `${url}@${request.headCommit}`
      || (request.hasBuild === null && record.subject.startsWith(`${url}@`))));
  await settle(project, KINDS.PULL_REQUEST_BUILD, {
    stalls, undecided, boundMinutes: boundsOf(project).pullRequestBuild, now,
  });
}

// ---------------------------------------------------------------------------
// A verification with no verdict (REQ-03)
// ---------------------------------------------------------------------------

// Whether the item is one whose verification the check judges.
const isVerifying = (full, flight, held) => full.assignee_agent_id === QUALITY_ENGINEER_ID
  && admission.baselineStatus(full) === 'in-progress' && Boolean(flight.latestDispatch) && !held;

// Whether the item's latest dispatch never ended: true, false, or null when its
// publish record has expired, because its steps can then not be told apart. A
// step of the dispatch names the envelope that carried it. A dispatch that was
// not published has no step. The step of a Quality Engineer completes only with
// an accepted verdict, and a failure is commented already, so an ended step
// settles the question.
async function hasNoVerdict(full, { dispatchId, at }, now) {
  const envelopeId = await redis.getClient().get(admission.publishClaim(dispatchId));
  if (!envelopeId) return now - Date.parse(at) < PUBLISH_RECORD_MS ? true : null;
  const task = await canonicalWorkItems.getA2ATask(String(full.id));
  return !((task && task.steps) || []).some(step => step.session === envelopeId && step.endedAt);
}

// `items` holds every item in flight with its flight record, as
// `{ full, flight }`. `holds` was read before them: a hold ends after its
// dispatch is on the flight record, so an item that was not held then has its
// newest dispatch here.
async function checkVerifications(project, { items, holds, now }) {
  const stalls = [];
  const unknown = new Set();
  for (const { full, flight } of items) {
    const latest = flight.latestDispatch;
    if (!isVerifying(full, flight, holds[String(full.id)])) continue;
    const stalled = await hasNoVerdict(full, latest, now);
    if (stalled === null) unknown.add(keyOf({ kind: KINDS.VERIFICATION, workItemId: String(full.id), subject: latest.dispatchId }));
    if (!stalled) continue;
    stalls.push({
      full,
      subject: latest.dispatchId,
      firstSeen: latest.at,
      lasts: async item => isVerifying(item.full, item.flight, item.held)
        && item.flight.latestDispatch.dispatchId === latest.dispatchId && await hasNoVerdict(item.full, latest, now) === true,
      describe: lasted => `This verification has had no verdict for ${lasted}. It was dispatched to ${QUALITY_ENGINEER_ID} at ${latest.at}, `
        + 'and no session has ended for that dispatch. '
        + 'ScrumMaster only reports this, and a person must see why the verification does not end.',
    });
  }
  await settle(project, KINDS.VERIFICATION, {
    stalls, undecided: record => unknown.has(keyOf(record)), boundMinutes: boundsOf(project).verification, now,
  });
}

module.exports = { checkPullRequestBuilds, checkVerifications };
