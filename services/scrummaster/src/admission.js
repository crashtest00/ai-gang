'use strict';

// The dispatch admission gate (Dispatch Admission): which work is in flight,
// which work is held, and why. dispatchConsumer.js's prepareDispatch asks it
// on every dispatch path.
//
// THE RECORDS. Three Redis strings per project, each one JSON object whose
// fields are work item ids (canonical UUIDs) and whose values are the records
// below. A missing key is an empty object, and a value read with GET is the
// whole project's set. `{project}` is registry.normalizeProjectName's form,
// as in `vertair:workitems:{project}`. None of the keys expires. Times are
// ISO 8601 strings in UTC. A field marked "or null" is always present.
//
//   vertair:dispatch:flights:{project}   work in flight (REQ-01)
//     workItemId   the item's id
//     dispatchId   the id of the dispatch that started this flight; for a
//                  record rebuilt at start-up, its archived message's id
//     admittedAt   when the gate admitted it: the time of its dispatch
//     publishedAt  when this process recorded that an agent's message of this
//                  flight had gone out, or null before that. After a stop or a
//                  failed send, null does not prove that nothing went out
//     writer       true when the file rule compares the item (REQ-02)
//     fromReview   true when the gate moved the item from `in-review` to
//                  `in-progress` at admission, which is no person's rework
//     statusRowId  the id of the newest status row in the item's history at
//                  admission, or null when it had none. The flight ends when a
//                  later row moves the item to `done` or `cancelled`. A reader
//                  other than the gate may therefore see a record whose item
//                  has just finished, until the next admission removes it.
//
//   vertair:dispatch:holds:{project}     held work (REQ-07)
//     workItemId     the held item's id
//     status         its status when it was held
//     path           'arrival' | 'rework' | 'cleared-block' | 'pipeline-retry'
//                    | 'conflict'
//     dispatchId     the dispatch id the release will use
//     evidence       the retry's evidence object, as buildRetryPrompt takes it,
//                    or null
//     firstHeldAt    the time of the first hold
//     reasons        every current reason, a non-empty list. Each has `kind`,
//                    `workItemId` (the item waited for) and `text` (one
//                    sentence part, as the item's comment says it), and:
//                      kind 'blocker'  status: the blocker's status, or null
//                                      when Core has no such item
//                      kind 'overlap'  files: [{ held, inFlight }], the
//                                      overlapping file entries as declared;
//                                      services: [name];
//                                      undeclared: the ids, of the held item
//                                      and the item in flight, that have no
//                                      declared files. When it is not empty,
//                                      files and services are empty and `text`
//                                      says "no declared files"
//                      kind 'repair'   buildUrl: the failed build's URL
//     commentedFor   the ids of the items a comment has already named
//     repairBuildUrl the build URL of the held item's own repair mark, or null
//
//   vertair:dispatch:repairs:{project}   repair marks (Conflict Recovery REQ-09)
//     workItemId   the item that repairs a failed integration build
//     buildUrl     the failed build's URL
//     markedAt     when the mark was set
//
// This process is the only writer (a2a/taskStore.js already depends on there
// being one ScrumMaster). A write reads the whole object, changes one field
// and writes it back, so every write, a repair mark's included, MUST run
// inside `inProjectQueue(project, fn)`.

const axios = require('axios');
const redis = require('./redis');
const registry = require('./registry');
const canonicalWorkItems = require('./canonicalWorkItems');
const { resolveDispatch } = require('./dispatchResolver');
const { overlapOf } = require('./writeSets');

const PATHS = Object.freeze({
  ARRIVAL: 'arrival',
  REWORK: 'rework',
  CLEARED_BLOCK: 'cleared-block',
  PIPELINE_RETRY: 'pipeline-retry',
  CONFLICT: 'conflict',
});

// Bounds the walk up an item's parents, as dispatchConsumer.js's walk is.
const MAX_PARENT_WALK = 32;

// ---------------------------------------------------------------------------
// The records and their queue
// ---------------------------------------------------------------------------

function recordsKey(kind, project) {
  return `vertair:dispatch:${kind}:${registry.normalizeProjectName(project)}`;
}

async function readRecords(kind, project) {
  const value = await redis.getClient().get(recordsKey(kind, project));
  return value ? JSON.parse(value) : {};
}

async function writeRecords(kind, project, records) {
  await redis.getClient().set(recordsKey(kind, project), JSON.stringify(records));
}

const readFlights = project => readRecords('flights', project);
const readHolds = project => readRecords('holds', project);
const readRepairs = project => readRecords('repairs', project);

// One section at a time for each project (REQ-06): each `fn` starts when the
// one before it has settled. In-process is enough, because one ScrumMaster
// serves every project. Not re-entrant: `fn` must not call this again.
const queues = new Map();
function inProjectQueue(project, fn) {
  const name = registry.normalizeProjectName(project);
  const result = (queues.get(name) || Promise.resolve()).then(() => fn());
  queues.set(name, result.catch(() => {}));
  return result;
}

// ---------------------------------------------------------------------------
// Flight (REQ-01, REQ-02)
// ---------------------------------------------------------------------------

const FINISHED = ['done', 'cancelled'];

// An item's status rows in order, each with whether it finished the item.
// Core gives the baseline of the item's current status only, so a custom
// status counts as its baseline in the newest row, and an older row is read
// by its own value.
function statusRows(full) {
  const rows = (full.history || []).filter(row => row.field === 'status');
  return rows.map((row, i) => ({
    id: String(row.id),
    at: Date.parse(row.occurred_at),
    finished: FINISHED.includes(row.new_value)
      || (i === rows.length - 1 && row.new_value === full.status && FINISHED.includes(full.baseline)),
  }));
}

function newestStatusRowId(full) {
  const rows = statusRows(full);
  return rows.length ? rows[rows.length - 1].id : null;
}

function baselineStatus(full) {
  return full.baseline || full.status;
}

// Whether Core's history ends this flight. A row id the history does not hold
// means one of the two reads is older than the other, or a stale record, and
// the time of admission then says which rows are later.
function hasEnded(flight, full) {
  const rows = statusRows(full);
  const known = rows.findIndex(row => row.id === flight.statusRowId);
  const later = flight.statusRowId !== null && known === -1
    ? rows.filter(row => row.at > Date.parse(flight.admittedAt))
    : rows.slice(known + 1);
  return later.some(row => row.finished);
}

const WRITE_TOOLS = ['edit-file', 'write-file'];

// REQ-02: the same test the runtime uses (setup/runtime/checkout.ts), less the
// two kinds of agent that are granted the tools and deliver no file change.
function isWriter(agentId, grantedTools) {
  if (agentId === 'refinement-agent' || registry.isPmAgent(agentId)) return false;
  return grantedTools.some(tool => WRITE_TOOLS.includes(tool));
}

// A rebuilt flight's writer flag, from the grants its dispatch recorded. An
// agent or a definition that no longer resolves counts as a writer.
function wasWriter(full, configuration) {
  const agentId = (configuration && configuration.agentId) || full.assignee_agent_id;
  if (agentId === 'refinement-agent' || registry.isPmAgent(agentId)) return false;
  const agent = registry.getAgent(agentId);
  if (!agent) return true;
  const resolution = resolveDispatch({
    agent, projectName: full.project, description: full.description || '', stepModel: null,
  });
  if (resolution.refusal) return true;
  const recorded = configuration && configuration.tools && configuration.tools.granted;
  return isWriter(agentId, Array.isArray(recorded) ? recorded : resolution.effectiveConfiguration.tools.granted);
}

// ---------------------------------------------------------------------------
// The rebuild at start-up (REQ-01)
// ---------------------------------------------------------------------------

// The projects whose records have not been corrected from Core since this
// process started. Nothing is admitted in one of them until its rebuild
// succeeds: each admission tries it again first.
const pendingRebuilds = new Set();

function requireRebuild(project) {
  pendingRebuilds.add(registry.normalizeProjectName(project));
}

// Try the rebuild now, so the records are right before the first event. A
// failure is logged and left to the next admission.
function rebuildNow(project) {
  return inProjectQueue(project, () => ensureRebuilt(project)).catch(err => {
    console.error(`[admission] ${project}: flight records could not be rebuilt from Core (${err.message}) — admitting nothing until they are`);
  });
}

async function ensureRebuilt(project) {
  const name = registry.normalizeProjectName(project);
  if (!pendingRebuilds.has(name)) return;
  await rebuildFlights(project);
  pendingRebuilds.delete(name);
}

// Every work item of a project, in Core's plain shape. A failed read raises:
// the caller cannot tell "no items" from "could not look".
async function listProjectWorkItems(project) {
  const baseUrl = process.env.WORKITEM_SERVICE_URL || 'http://core:9100';
  const { data } = await axios.get(`${baseUrl}/work-items`, { params: { project } });
  if (!Array.isArray(data)) throw new Error(`Core's work-item list for project ${project} did not return an array`);
  return data;
}

// Core's history is the authority. A record whose flight Core has ended is
// dropped, and an item that Core's archive shows dispatched since it last
// finished gets the record it lacks. A record that only lacks an archived
// dispatch is kept, because Core archives a message some time after it is sent.
async function rebuildFlights(project) {
  const flights = await readFlights(project);
  for (const flight of Object.values(flights)) {
    const full = await canonicalWorkItems.getWorkItem(flight.workItemId, { full: true });
    if (!full || hasEnded(flight, full)) delete flights[flight.workItemId];
  }

  // Through the module's exports, so a test can answer for Core.
  for (const listed of await module.exports.listProjectWorkItems(project)) {
    if (flights[listed.id] || FINISHED.includes(listed.status)) continue;
    const full = await canonicalWorkItems.getWorkItem(listed.id, { full: true });
    if (!full || FINISHED.includes(baselineStatus(full))) continue;
    const task = await canonicalWorkItems.getA2ATask(String(listed.id));
    const dispatches = ((task && task.messages) || []).filter(message => message.direction === 'dispatch');
    const newest = dispatches.reduce((a, b) => (a && Date.parse(a.timestamp) >= Date.parse(b.timestamp) ? a : b), null);
    if (!newest) continue;
    const lastFinish = statusRows(full).filter(row => row.finished).pop();
    if (lastFinish && !(Date.parse(newest.timestamp) > lastFinish.at)) continue;
    flights[listed.id] = {
      workItemId: String(listed.id),
      dispatchId: newest.messageId,
      admittedAt: newest.timestamp,
      publishedAt: newest.timestamp,
      writer: wasWriter(full, newest.metadata && newest.metadata.effectiveConfiguration),
      fromReview: false,
      statusRowId: newestStatusRowId(full),
    };
  }
  await writeRecords('flights', project, flights);
}

// ---------------------------------------------------------------------------
// The two rules and the hold (REQ-02, REQ-05 to REQ-07)
//
// `attempt` is the dispatch attempt on every function below:
// { path, dispatchId, evidence }.
// ---------------------------------------------------------------------------

function isCancelled(full) {
  return full.status === 'cancelled' || full.baseline === 'cancelled';
}

const quoted = entries => entries.map(entry => `\`${entry}\``).join(', ');

function nameOf(item, id) {
  return item && item.display_name ? `${id} ("${item.display_name}")` : String(id);
}

// REQ-05 step 2: hold the item while a blocker is not `done`. The status is
// read literally, as Core's own `ready` gate reads it. Returns the hold, or
// null when nothing blocks.
async function holdForBlockers(full, attempt) {
  const blockers = new Set((full.links || [])
    .filter(link => link.link_type === 'blocks' && String(link.to_work_item_id) === String(full.id))
    .map(link => String(link.from_work_item_id)));
  const reasons = [];
  for (const id of blockers) {
    const blocker = await canonicalWorkItems.getWorkItem(id);
    if (blocker && blocker.status === 'done') continue;
    const status = blocker ? blocker.status : null;
    reasons.push({
      kind: 'blocker', workItemId: id, status,
      text: `it is blocked by ${nameOf(blocker, id)}, ${status ? `which is \`${status}\`` : 'which Core does not hold'}`,
    });
  }
  if (reasons.length === 0) return null;
  return inProjectQueue(full.project, () => hold(full, attempt, reasons));
}

// REQ-05 step 5, one item at a time for each project: hold the item behind
// the writers in flight that its write set overlaps, or record its flight. An
// item already in flight is not compared again. Returns `{ held }`, or
// `{ move }`: whether its status must move to `in-progress` after the dispatch.
function admit(full, grantedTools, attempt) {
  return inProjectQueue(full.project, async () => {
    await ensureRebuilt(full.project);
    const flights = await readFlights(full.project);
    const id = String(full.id);
    const writer = isWriter(full.assignee_agent_id, grantedTools);
    const failed = baselineStatus(full) === 'failed';

    const own = flights[id];
    if (own && !hasEnded(own, full)) {
      if (writer && !own.writer) {
        own.writer = true;
        await writeRecords('flights', full.project, flights);
      }
      // A redelivery that finds its own flight still owes the move that its
      // first delivery did not reach.
      const unmoved = own.dispatchId === attempt.dispatchId && newestStatusRowId(full) === own.statusRowId;
      return { move: failed || unmoved };
    }
    delete flights[id];

    if (writer) {
      const reasons = await overlappingFlights(full, flights);
      if (reasons.length > 0) return { held: await hold(full, attempt, reasons) };
    }
    flights[id] = {
      workItemId: id,
      dispatchId: attempt.dispatchId,
      admittedAt: new Date().toISOString(),
      publishedAt: null,
      writer,
      fromReview: baselineStatus(full) === 'in-review',
      statusRowId: newestStatusRowId(full),
    };
    await writeRecords('flights', full.project, flights);
    return { move: true };
  });
}

// The writers in flight whose write sets overlap this item's, as reasons for
// its hold. A flight that Core has ended is removed from `flights`.
async function overlappingFlights(full, flights) {
  const reasons = [];
  for (const flight of Object.values(flights).filter(other => other.writer)) {
    const other = await canonicalWorkItems.getWorkItem(flight.workItemId, { full: true });
    if (!other || hasEnded(flight, other)) {
      delete flights[flight.workItemId];
      continue;
    }
    const overlap = overlapOf(full, other);
    if (overlap) reasons.push(overlapReason(full, other, overlap));
  }
  if (reasons.length === 0) return reasons;
  // A parent finishes only after its subtasks, so an item waits for no
  // ancestor of its own (REQ-02).
  const ancestors = await ancestorsOf(full);
  return reasons.filter(reason => !ancestors.has(reason.workItemId));
}

async function ancestorsOf(full) {
  const ancestors = new Set();
  let parentId = full.parent_id;
  while (parentId && !ancestors.has(String(parentId)) && ancestors.size < MAX_PARENT_WALK) {
    ancestors.add(String(parentId));
    const parent = await canonicalWorkItems.getWorkItem(parentId);
    parentId = parent && parent.parent_id;
  }
  return ancestors;
}

function overlapReason(full, other, overlap) {
  const files = overlap.files.map(pair => ({ held: pair.first, inFlight: pair.second }));
  const undeclared = [
    ...(overlap.undeclared.first ? [String(full.id)] : []),
    ...(overlap.undeclared.second ? [String(other.id)] : []),
  ];
  const parts = [];
  if (overlap.undeclared.first) parts.push('this item has no declared files');
  if (overlap.undeclared.second) parts.push('that item has no declared files');
  for (const pair of files) {
    parts.push(pair.held === pair.inFlight
      ? `both declare \`${pair.held}\``
      : `this item declares \`${pair.held}\` and that item declares \`${pair.inFlight}\``);
  }
  if (overlap.services.length > 0) parts.push(`both declare the service ${quoted(overlap.services)}`);
  return {
    kind: 'overlap', workItemId: String(other.id), files, services: overlap.services, undeclared,
    text: `${nameOf(other, other.id)} is in flight, and ${parts.join('; ')}`,
  };
}

// Write the hold record, then the comment that shows it (REQ-07). Runs inside
// the project's queue. The record comes first, so a stop between the two
// leaves a hold whose next offer posts the comment. The comment is posted only
// for an item that no comment has named, and its key repeats with it.
async function hold(full, attempt, reasons) {
  const holds = await readHolds(full.project);
  const repairs = await readRepairs(full.project);
  const id = String(full.id);
  const before = holds[id];
  const repeated = before && before.dispatchId === attempt.dispatchId;
  const record = {
    workItemId: id,
    status: repeated ? before.status : full.status,
    path: attempt.path,
    dispatchId: attempt.dispatchId,
    evidence: attempt.evidence || null,
    firstHeldAt: before ? before.firstHeldAt : new Date().toISOString(),
    reasons,
    commentedFor: before ? before.commentedFor : [],
    repairBuildUrl: repairs[id] ? repairs[id].buildUrl : null,
  };
  holds[id] = record;
  await writeRecords('holds', full.project, holds);

  const unnamed = [...new Set(reasons.map(reason => reason.workItemId))]
    .filter(other => !record.commentedFor.includes(other)).sort();
  if (unnamed.length === 0) return record;
  console.log(`[admission] ${id} held (${attempt.path}): ${reasons.map(reason => reason.text).join('; ')}`);
  await canonicalWorkItems.publishCommand(full.project, {
    command: 'appendComment',
    actor: 'system',
    workItemId: full.id,
    author: 'system',
    body: '[system] Held, not dispatched yet:\n'
      + reasons.map(reason => `- ${reason.text}`).join('\n')
      + `\nScrumMaster will dispatch this item by itself when nothing holds it.\nTicket: ${full.id}`,
    sourceMessageId: `${attempt.dispatchId}:held:${unnamed.join(',')}`,
  });
  record.commentedFor = [...record.commentedFor, ...unnamed];
  await writeRecords('holds', full.project, holds);
  return record;
}

// ---------------------------------------------------------------------------
// After the gate
// ---------------------------------------------------------------------------

// streams.publish takes this key immediately before it adds the message to the
// agent's stream, and keeps it for seven days. Without the key, therefore,
// nothing was sent. Core's archive cannot show that: it reads the stream some
// time later, and its messages do not name their dispatch.
const publishClaim = dispatchId => `vertair:idem:publish:dispatch:${dispatchId}`;
const PUBLISH_CLAIM_MS = 7 * 24 * 60 * 60 * 1000;

// A preparation or a send that failed, or was refused or held, frees its item:
// remove the flight this dispatch started, unless the agent's message went out.
// An earlier delivery of the same dispatch may have sent it and stopped before
// it recorded that, so the claim decides, and the record catches up with it. A
// record older than the claim's life cannot be judged, and stays.
function release(full, dispatchId) {
  return inProjectQueue(full.project, async () => {
    const flights = await readFlights(full.project);
    const own = flights[String(full.id)];
    if (!own || own.dispatchId !== dispatchId || own.publishedAt) return;
    if (await redis.getClient().get(publishClaim(dispatchId))) own.publishedAt = new Date().toISOString();
    else if (Date.now() - Date.parse(own.admittedAt) < PUBLISH_CLAIM_MS) delete flights[String(full.id)];
    else return;
    await writeRecords('flights', full.project, flights);
  });
}

// Run the rest of an admitted dispatch: `send` ends by publishing the agent's
// message. A throw before that frees the item. After it, the flight is marked
// published, even when an earlier dispatch started it. The item's hold is
// deleted, and the item moves to `in-progress` when `admission.move` says so.
// The arrival's path makes its own move, on every dispatch.
async function dispatchAdmitted(full, { attempt, move }, send) {
  try {
    await send();
  } catch (err) {
    await release(full, attempt.dispatchId);
    throw err;
  }
  const id = String(full.id);
  await inProjectQueue(full.project, async () => {
    const flights = await readFlights(full.project);
    if (flights[id] && !flights[id].publishedAt) {
      flights[id].publishedAt = new Date().toISOString();
      await writeRecords('flights', full.project, flights);
    }
    const holds = await readHolds(full.project);
    if (holds[id]) {
      delete holds[id];
      await writeRecords('holds', full.project, holds);
    }
  });
  if (move && attempt.path !== PATHS.ARRIVAL) {
    await canonicalWorkItems.publishCommand(full.project, {
      command: 'transitionStatus', actor: full.assignee_agent_id, workItemId: full.id, status: 'in-progress',
    }, { dedupeKey: `in-progress:${attempt.dispatchId}` });
  }
}

// Whether an item's newest status row, `in-review` to `in-progress`, is the
// move dispatchAdmitted made for a retry or a cleared block. That dispatch
// already went out, so the row is no person's rework.
async function isOwnMove(full) {
  const flight = (await readFlights(full.project))[String(full.id)];
  if (!flight || !flight.fromReview) return false;
  const rows = statusRows(full);
  return rows.length > 1 && rows[rows.length - 2].id === flight.statusRowId;
}

function _reset() {
  queues.clear();
  pendingRebuilds.clear();
}

module.exports = {
  PATHS,
  recordsKey,
  readFlights,
  readHolds,
  readRepairs,
  inProjectQueue,
  requireRebuild,
  rebuildNow,
  listProjectWorkItems,
  isCancelled,
  holdForBlockers,
  admit,
  release,
  dispatchAdmitted,
  isOwnMove,
  _reset,
};
