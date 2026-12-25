'use strict';

// Delivery Monitoring REQ-07: a pull-request build that the infrastructure
// failed is started once more, and reported to Core when that did not help.
// gateway.js's handlePipelineRetry brings every marked message here. Nothing
// here dispatches an agent.
//
// THE RECORD. One Redis string per project, kept and written as admission.js's
// records are: one JSON object, every write inside
// `admission.inProjectQueue(project, fn)`, never expired. It must outlive any
// later message for the same head commit. One field per pull request and head
// commit, `<url>@<head commit>`, with the url in Core's normalized form. A
// message that could not read the head commit has the url alone.
//
//   vertair:dispatch:reruns:{project}
//     state        `re-run` when the build is started again, `reported` when
//                  Core has been told
//     messageIds   the gateway messages that this record has handled
//     at           the last change (ISO 8601, UTC)
//
// The record is written before the trigger, so a redelivery after a stop of
// this process sends the trigger. A trigger that is sent twice does no harm:
// the build file allows one build of a pull request at a time. The report goes
// to Core before the record says so, because Core drops a repeated message.

const redis = require('./redis');
const admission = require('./admission');
const jenkins = require('./jenkins');
const { normalizeReference } = require('./conflictRecovery');

const RE_RUN = 're-run';
const REPORTED = 'reported';

async function readRecords(project) {
  const value = await redis.getClient().get(admission.recordsKey('reruns', project));
  return value ? JSON.parse(value) : {};
}

// The six rows of REQ-07's table: `rerun`, `report` or `nothing`.
function decide(record, messageId, headCommit) {
  if (!record) return 'rerun';
  const named = record.messageIds.includes(messageId);
  if (record.state === RE_RUN) return named ? 'rerun' : 'report';
  return headCommit || named ? 'nothing' : 'report';
}

function writeRecord(project, records, key, state, messageId) {
  const messageIds = (records[key] && records[key].messageIds) || [];
  records[key] = {
    state,
    messageIds: messageIds.includes(messageId) ? messageIds : [...messageIds, messageId],
    at: new Date().toISOString(),
  };
  return redis.getClient().set(admission.recordsKey('reruns', project), JSON.stringify(records));
}

// What this message leads to. A first message's record is written here.
function claimRerun(project, key, messageId, headCommit) {
  return admission.inProjectQueue(project, async () => {
    const records = await readRecords(project);
    const action = decide(records[key], messageId, headCommit);
    if (action === 'rerun' && !records[key]) await writeRecord(project, records, key, RE_RUN, messageId);
    return action;
  });
}

function markReported(project, key, messageId) {
  return admission.inProjectQueue(project, async () => {
    await writeRecord(project, await readRecords(project), key, REPORTED, messageId);
  });
}

// Handle one marked message. `relay` sends it to Core with its mark.
// `lastAttempt` says that the stream gives the message up after this delivery:
// a trigger that fails then is reported to Core instead of raised, or the
// failure would be lost.
async function handleInfrastructureFailure(project, msg, { messageId, lastAttempt = false, relay }) {
  const references = Array.isArray(msg.pull_requests) ? msg.pull_requests : [];
  const url = normalizeReference(references[0]);
  const number = /\/(\d+)$/.exec(url);
  if (!number) {
    console.error(`[rebuilds] Marked message ${messageId} on ${project} names no pull request to build again — reporting it to core`);
    return relay();
  }
  const headCommit = /^[0-9a-f]{40}$/.test(msg.head_commit) ? msg.head_commit : null;
  const key = headCommit ? `${url}@${headCommit}` : url;

  const report = async () => {
    const outcome = await relay();
    await markReported(project, key, messageId);
    return outcome;
  };

  const action = await claimRerun(project, key, messageId, headCommit);
  if (action === 'nothing') {
    console.log(`[rebuilds] The infrastructure failure of ${key} is already reported — ignoring ${messageId}`);
    return { pullRequest: url, skipped: true };
  }
  if (action === 'report') return report();

  try {
    await jenkins.triggerPullRequestRebuild({
      projectName: project,
      changeId: number[1],
      changeUrl: url,
      headCommit,
      buildUrl: msg.build_url,
      failedStage: msg.failed_stage,
    });
  } catch (err) {
    if (!lastAttempt) throw err;
    console.error(`[rebuilds] The build of ${key} could not be started again: ${err.message} — reporting it to core`);
    return report();
  }
  return { pullRequest: url, rerun: true };
}

module.exports = { handleInfrastructureFailure };
