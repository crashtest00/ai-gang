'use strict';

// ScrumMaster's client onto the core service. Two interfaces:
//
//  - getMode(): a direct, synchronous HTTP read — not a Streams
//    round-trip, since it has no state-changing effect.
//  - publishCommand(): every write goes over Redis Streams using
//    the SAME envelope/streams machinery ScrumMaster already uses for every
//    other flow (envelope.js/streams.js) — this module does not invent a
//    second write mechanism, it targets a different stream.
//
// Reused, not duplicated: stream naming here matches
// services/core/workitems/stream_topology.py's commandStreamName() exactly
// (documented in that module as the shared contract both sides must agree
// on). Kept as a small local literal rather than a cross-service require in
// this direction — see services/core/workitems/store.py's module comment for
// why the coupling runs the OTHER way (core requires
// ScrumMaster's pure validation/streams modules) and not this one: a
// deployed ScrumMaster should not need core's source tree on
// its filesystem, only the stream-naming contract they both already share.

const axios = require('axios');
const redis = require('./redis');
const streams = require('./streams');
const registry = require('./registry');
const { buildEnvelope, KIND } = require('./envelope');

// The longest one read of Core may take. Without a limit, a read that Core
// never answers would hold back every later dispatch of its project, and the
// five-minute offer of held work with it (Dispatch Admission REQ-08).
const READ_TIMEOUT_MS = 30 * 1000;

function baseUrl() {
  return process.env.WORKITEM_SERVICE_URL || 'http://core:9100';
}

function commandStreamName(project) {
  return `vertair:workitems:${registry.normalizeProjectName(project)}`;
}

// Direct read. `client` is axios by default, injectable for testing.
async function getMode(project, { client = axios } = {}) {
  const { data } = await client.get(`${baseUrl()}/projects/${encodeURIComponent(project)}/mode`, { timeout: READ_TIMEOUT_MS });
  return data; // { project, mode, jiraProjectKey }
}

async function getWorkItem(id, { client = axios, full = false } = {}) {
  try {
    const { data } = await client.get(`${baseUrl()}/work-items/${encodeURIComponent(id)}${full ? '?full=true' : ''}`, { timeout: READ_TIMEOUT_MS });
    return data;
  } catch (err) {
    if (err.response && err.response.status === 404) return null;
    throw err;
  }
}

// The children of one work item, through Core's work-item list by `parentId`
// (`GET /work-items?parentId=`). Each row is Core's plain work-item shape —
// id, type, display_name, status, assignee_agent_id, assignee_user,
// parent_id, project — with no links or comments. Read by the gateway's
// `completed` path for a PM Agent task (PM Agents REQ-24), which makes no
// transition while a child is not `done`. A failed read raises: the caller
// cannot tell "no children" from "could not look", so it must not guess.
async function listChildren(parentId, { client = axios } = {}) {
  const { data } = await client.get(`${baseUrl()}/work-items`, { params: { parentId }, timeout: READ_TIMEOUT_MS });
  if (!Array.isArray(data)) {
    throw new Error(`Core's work-item list for parentId ${parentId} did not return an array`);
  }
  return data;
}

// The work items of a project that record a pull request, in the order in which
// they recorded it, at any status (`GET /work-items?project=&pullRequest=`, Pull
// Request Verification REQ-04). Core normalizes the reference. The rows are
// those of listChildren, and a failed read raises.
async function listWorkItemsForPullRequest(project, reference, { client = axios } = {}) {
  const { data } = await client.get(`${baseUrl()}/work-items`, { params: { project, pullRequest: reference }, timeout: READ_TIMEOUT_MS });
  if (!Array.isArray(data)) {
    throw new Error(`Core's work-item list for pull request ${reference} did not return an array`);
  }
  return data;
}

// One Task's durable A2A record from Core's archive (`GET /a2a/tasks/<id>`,
// Durable A2A Message Record REQ-06): its messages in stream order, each with
// the `metadata` it was sent with, its `steps`, and in `values` the thread's
// `qe-verdict` and `qe-report`. Read before a redispatch to compare the
// previous dispatch's recorded versions with the new ones (Agent Definitions
// REQ-07). Null when Core holds no record for the Task; any other failure
// raises, so the caller can say the versions could not be compared.
async function getA2ATask(taskId, { client = axios } = {}) {
  try {
    const { data } = await client.get(`${baseUrl()}/a2a/tasks/${encodeURIComponent(taskId)}`, {
      headers: { 'X-Actor': 'scrummaster' }, timeout: READ_TIMEOUT_MS,
    });
    return data;
  } catch (err) {
    if (err.response && err.response.status === 404) return null;
    throw err;
  }
}

// Every item of the project that is parked or was once (`GET
// /projects/<project>/parked-items`), each { workItemId, parked, lastCleared }:
// its open marker and its newest clearing, or null (Verdict Check and Rework
// REQ-08).
async function listParkedItems(project, { client = axios } = {}) {
  const { data } = await client.get(`${baseUrl()}/projects/${encodeURIComponent(registry.normalizeProjectName(project))}/parked-items`, { timeout: READ_TIMEOUT_MS });
  if (!Array.isArray(data)) throw new Error(`Core's parked items of ${project} did not come as an array`);
  return data;
}

// The newest Beta deployment record of the project, or null for none (`GET
// /projects/<project>/newest-beta-deployment`, Story Gate REQ-04):
// { deployedSha, buildIdentifier, betaUrl, recordedAt }, with a `betaUrl` of
// null when the project has no address. A failed read raises.
async function getNewestBetaDeployment(project, { client = axios } = {}) {
  const { data } = await client.get(`${baseUrl()}/projects/${encodeURIComponent(registry.normalizeProjectName(project))}/newest-beta-deployment`, { timeout: READ_TIMEOUT_MS });
  return data || null;
}

// Publish a command onto the internal API's Streams command
// channel. `payload` is the same { command, actor, ... } shape
// services/core/workitems/command_consumer.py expects.
// `dedupeTtlSeconds` is how long `dedupeKey` holds back the same command, and
// is streams.publish's seven days when it is not given.
async function publishCommand(project, payload, { redisClient, dedupeKey, dedupeTtlSeconds } = {}) {
  const client = redisClient || redis.getClient();
  const envelope = buildEnvelope({
    kind: KIND.WORK_ITEM_COMMAND,
    project: registry.normalizeProjectName(project),
    payload,
  });
  return streams.publish(client, commandStreamName(project), envelope, { dedupeKey, dedupeTtlSeconds });
}

module.exports = { READ_TIMEOUT_MS, commandStreamName, getMode, getWorkItem, getA2ATask, listChildren, listWorkItemsForPullRequest, listParkedItems, getNewestBetaDeployment, publishCommand };
