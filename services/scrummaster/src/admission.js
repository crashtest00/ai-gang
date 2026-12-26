'use strict';

// The dispatch admission gate (Dispatch Admission): which work is in flight,
// which work is held, and why. dispatchConsumer.js's prepareDispatch asks it
// on every dispatch path. dispatchConsumer.js's offerHeldWork asks it again for
// the work it holds (REQ-08).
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
//                  has just finished, until an admission or the next offer
//                  pass removes it.
//     latestDispatch  the newest dispatch the gate admitted for the item
//                  (Delivery Monitoring REQ-04): { dispatchId, at, path,
//                  evidence }. `at` is when it was admitted, `path` is one of
//                  the hold's paths below, and `evidence` is as there. Written
//                  with the flight, before the message goes out, so it does not
//                  prove that the message did. Absent on a rebuilt record until
//                  its next dispatch
//     submitted    true when an agent's message for the item has been handled
//                  since the last session's report, or absent (reprompt.js)
//     reports      the latest 20 session reports that were judged, oldest
//                  first: [{ id, silent }]. Absent before the first
//                  (reprompt.js)
//
//   vertair:dispatch:holds:{project}     held work (REQ-07)
//     workItemId     the held item's id
//     status         its status when it was held
//     statusRowId    the id of its newest status row then, or null when it had
//                    none. Another status, or another newest row, means that
//                    the item has left the status it was held in
//     path           'arrival' | 'rework' | 'cleared-block' | 'pipeline-retry'
//                    | 'conflict' | 're-prompt'
//     dispatchId     the dispatch id the release will use
//     evidence       the retry's evidence object, as buildRetryPrompt takes it;
//                    for a re-prompt, { kind: 're_prompt', endedDispatchId,
//                    path, evidence }, which names the dispatch whose session
//                    reported nothing and holds its path and evidence; or null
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
//                  A hold is deleted after its dispatch has gone out and the
//                  item has moved. A stop before that leaves the hold, and its
//                  next offer sends nothing twice and finishes the rest.
//
//   vertair:dispatch:repairs:{project}   repair marks (Conflict Recovery REQ-09)
//     workItemId   the item that repairs a failed integration build
//     buildUrl     the failed build's URL
//     markedAt     when the mark was set
//                  A mark holds other arrivals while its item is in flight and
//                  not held. It ends when its item reaches `done` or
//                  `cancelled` after `markedAt`, or when the item's hold is
//                  removed with no dispatch and the item is not in flight.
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
  RE_PROMPT: 're-prompt',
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
const writeFlights = (project, flights) => writeRecords('flights', project, flights);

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

function isFinished(full) {
  return FINISHED.includes(full.status) || FINISHED.includes(baselineStatus(full));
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
// failure is logged and left to the next admission. Resolves to whether the
// records are right.
function rebuildNow(project) {
  return inProjectQueue(project, () => ensureRebuilt(project)).then(() => true, err => {
    console.error(`[admission] ${project}: flight records could not be rebuilt from Core (${err.message}) — admitting nothing until they are`);
    return false;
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
  const { data } = await axios.get(`${baseUrl}/work-items`, {
    params: { project }, timeout: canonicalWorkItems.READ_TIMEOUT_MS,
  });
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
  await writeFlights(project, flights);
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

// An offer puts a held item through the gate again, and events for the same
// item can arrive meanwhile. Two facts about this process keep them apart:
//
//  - `offering`: the dispatch id each item is now being offered under;
//  - `sending`: each item's attempts between admission and the end of
//    dispatchAdmitted.
//
// Both are read and written inside the project's queue, or with no wait
// between the two, so an offer and an event cannot both act on one hold.
const offering = new Map();
const sending = new Map();

async function asOffer(id, dispatchId, run) {
  offering.set(String(id), dispatchId);
  try {
    return await run();
  } finally {
    offering.delete(String(id));
  }
}

const isOffer = (full, attempt) => offering.get(String(full.id)) === attempt.dispatchId;
const attemptsSending = id => sending.get(String(id)) || new Set();

function startSending(id, attempt) {
  sending.set(String(id), attemptsSending(id).add(attempt));
}

function stopSending(id, attempt) {
  const attempts = attemptsSending(id);
  attempts.delete(attempt);
  if (attempts.size === 0) sending.delete(String(id));
}

// An offer has nothing left to do when its hold is gone or now carries another
// dispatch, or while another attempt for the item is being sent. `current` is
// the item's hold now.
function offerIsOver(full, attempt, current) {
  return isOffer(full, attempt)
    && (!current || current.dispatchId !== attempt.dispatchId || attemptsSending(full.id).size > 0);
}

// So has a repeat of a dispatch that went out already, once a later dispatch of
// the item is held: it would send nothing, and the later one would be lost with
// the hold it took over.
async function attemptIsOver(full, attempt, current) {
  return offerIsOver(full, attempt, current)
    || Boolean(current && current.dispatchId !== attempt.dispatchId && await wasSent(attempt.dispatchId));
}

// A read without the held status row is older than the hold, and says nothing
// about it.
function isOlderThanHold(full, held) {
  return held.statusRowId !== null && !statusRows(full).some(row => row.id === held.statusRowId);
}

function hasLeftHeldStatus(held, full) {
  if (isOlderThanHold(full, held)) return false;
  return held.status !== full.status || held.statusRowId !== newestStatusRowId(full);
}

// Remove an item's hold with no dispatch (REQ-08), when it still carries this
// dispatch. A repair that is not in flight loses its mark with its hold, and
// loses it first: a stop between the two leaves a hold that is removed again.
function dropHold(full, dispatchId) {
  return inProjectQueue(full.project, () => removeHold(full, dispatchId));
}

async function removeHold(full, dispatchId) {
  const id = String(full.id);
  const holds = await readHolds(full.project);
  if (!holds[id] || holds[id].dispatchId !== dispatchId) return;
  await ensureRebuilt(full.project);
  const repairs = await readRepairs(full.project);
  const flight = (await readFlights(full.project))[id];
  if (repairs[id] && (!flight || hasEnded(flight, full))) {
    delete repairs[id];
    await writeRecords('repairs', full.project, repairs);
  }
  delete holds[id];
  await writeRecords('holds', full.project, holds);
  console.log(`[admission] ${id} is no longer held (${dispatchId}) — not dispatched`);
}

// Before the gate: remove the hold of an item that has left the status it was
// held in, so that a new event starts a new hold. Returns whether this attempt
// is the offer of that hold, which then has nothing left to do.
function settleOldHold(full, attempt) {
  return inProjectQueue(full.project, async () => {
    const current = (await readHolds(full.project))[String(full.id)];
    if (!current || !hasLeftHeldStatus(current, full)) return false;
    if (isOffer(full, attempt) || current.dispatchId !== attempt.dispatchId) await removeHold(full, current.dispatchId);
    return isOffer(full, attempt);
  });
}

// Every blocker of the item, as `{ id, item }`, in id order. `item` is null
// when Core has no such item.
async function readBlockers(full) {
  const ids = new Set((full.links || [])
    .filter(link => link.link_type === 'blocks' && String(link.to_work_item_id) === String(full.id))
    .map(link => String(link.from_work_item_id)));
  const blockers = [];
  for (const id of [...ids].sort()) {
    blockers.push({ id, item: await canonicalWorkItems.getWorkItem(id, { full: true }) });
  }
  return blockers;
}

// REQ-09: a blocker that is `cancelled` or `failed` will not reach `done` by
// itself, so a dependent that waits for it goes to a person. One in flight
// keeps its status. The comment comes first, so a stop between the two leaves
// an item that the next offer moves, and its key is the same whichever event
// or offer posts it. Runs inside the project's queue. Returns whether it moved
// the item.
const STOPPED = ['cancelled', 'failed'];
async function clarify(full, blockers) {
  const stopped = blockers.filter(({ item }) => item && STOPPED.includes(baselineStatus(item)));
  if (stopped.length === 0) return false;
  await ensureRebuilt(full.project);
  const flight = (await readFlights(full.project))[String(full.id)];
  if (flight && !hasEnded(flight, full)) return false;

  const [first] = stopped;
  await canonicalWorkItems.publishCommand(full.project, {
    command: 'appendComment',
    actor: 'system',
    workItemId: full.id,
    author: 'system',
    body: `[system] Not dispatched, and a person must decide: this item is blocked by ${stopped
      .map(({ id, item }) => `${nameOf(item, id)}, which is \`${item.status}\``).join(', and by ')}.\n`
      + 'Reopen the blocker or remove the link, and then move this item to `ready`.\n'
      + `Ticket: ${full.id}`,
    sourceMessageId: `stopped-blocker:${full.id}:${first.id}:${newestStatusRowId(first.item)}`,
  });
  await canonicalWorkItems.publishCommand(full.project, {
    command: 'transitionStatus', actor: 'system', workItemId: full.id, status: 'needs-clarification',
  }, { dedupeKey: `needs-clarification:${full.id}:${newestStatusRowId(full)}` });
  const held = (await readHolds(full.project))[String(full.id)];
  if (held) await removeHold(full, held.dispatchId);
  return true;
}

// The same rule for a dependent that no dispatch attempt has reached.
const WAITING = ['ready', 'waiting-on-dependency'];
async function clarifyForStoppedBlockers(full) {
  if (!WAITING.includes(full.status)) return false;
  const blockers = await readBlockers(full);
  return inProjectQueue(full.project, () => clarify(full, blockers));
}

// The item to go on with: `full`, or for a re-prompt the item read again,
// because it may have changed since the attempt began. Null for a re-prompt
// that its item no longer needs (Delivery Monitoring REQ-04). Decides inside
// the project's queue only: outside it, the answer is a first look.
async function itemStillWanting(full, attempt) {
  if (attempt.path !== PATHS.RE_PROMPT) return full;
  const current = await canonicalWorkItems.getWorkItem(full.id, { full: true });
  const flight = (await readFlights(full.project))[String(full.id)];
  const held = (await readHolds(full.project))[String(full.id)];
  // Required here, because reprompt.js requires this module.
  const { isWanted } = require('./reprompt');
  if (isWanted(current, flight, held, [attempt.evidence.endedDispatchId, attempt.dispatchId])) return current;
  console.log(`[admission] ${full.id} does not need the re-prompt ${attempt.dispatchId} — not dispatched`);
  return null;
}

// REQ-05 step 2: hold the item while a blocker is not `done`. The status is
// read literally, as Core's own `ready` gate reads it. Returns `{ held }`,
// `{ clarified: true }` for an item at `ready` that goes to a person instead
// (REQ-09), `{ unwanted: true }` for a re-prompt that its item no longer needs,
// or null when nothing blocks.
async function holdForBlockers(full, attempt) {
  const blockers = await readBlockers(full);
  const reasons = [];
  for (const { id, item: blocker } of blockers) {
    if (blocker && blocker.status === 'done') continue;
    const status = blocker ? blocker.status : null;
    reasons.push({
      kind: 'blocker', workItemId: id, status,
      text: `it is blocked by ${nameOf(blocker, id)}, ${status ? `which is \`${status}\`` : 'which Core does not hold'}`,
    });
  }
  if (reasons.length === 0) return null;
  return inProjectQueue(full.project, async () => {
    const item = await itemStillWanting(full, attempt);
    if (!item) return { unwanted: true };
    if (item.status === 'ready' && await clarify(item, blockers)) return { clarified: true };
    return { held: await hold(item, attempt, reasons) };
  });
}

// REQ-05 step 3 and REQ-11: hold an arrival while a marked repair is in flight
// and not itself held. A marked item waits for no repair, and a repair's own
// subtask does not wait for it. A verification that ScrumMaster made waits for
// none: it writes nothing to the working tree, and the repair's own pull
// request needs it (Pull Request Verification REQ-04). Returns the hold, or
// null.
function holdForRepairs(full, attempt) {
  if (attempt.path !== PATHS.ARRIVAL || require('./verifications').verificationOf(full)) return null;
  return inProjectQueue(full.project, async () => {
    const repairs = await readRepairs(full.project);
    const own = repairs[String(full.id)];
    if (Object.keys(repairs).length === 0 || (own && !repairHasEnded(own, full))) return null;
    await ensureRebuilt(full.project);
    const flights = await readFlights(full.project);
    const holds = await readHolds(full.project);
    const reasons = [];
    for (const repair of Object.values(repairs)) {
      const flight = flights[repair.workItemId];
      if (!flight || isHeldBack(holds[repair.workItemId], flight)) continue;
      const item = await canonicalWorkItems.getWorkItem(repair.workItemId, { full: true });
      if (!item || hasEnded(flight, item) || repairHasEnded(repair, item)) continue;
      reasons.push({
        kind: 'repair', workItemId: repair.workItemId, buildUrl: repair.buildUrl,
        text: `${nameOf(item, repair.workItemId)} is repairing the failed integration build ${repair.buildUrl}`,
      });
    }
    if (reasons.length === 0) return null;
    const ancestors = await ancestorsOf(full);
    const waitsFor = reasons.filter(reason => !ancestors.has(reason.workItemId));
    return waitsFor.length > 0 ? hold(full, attempt, waitsFor) : null;
  });
}

// Whether a hold still keeps its item back. The hold of an admitted dispatch
// stays until the dispatch has gone out, and keeps nothing back.
function isHeldBack(held, flight) {
  if (!held || held.dispatchId === flight.dispatchId) return false;
  return ![...attemptsSending(held.workItemId)].some(attempt => attempt.dispatchId === held.dispatchId);
}

// Whether the item finished after it was marked. A finish before the mark is
// the merge that the failed build followed.
function repairHasEnded(repair, full) {
  return statusRows(full).some(row => row.finished && row.at > Date.parse(repair.markedAt));
}

// The repair mark an unfinished item carries, or null.
async function repairOf(full) {
  const repair = (await readRepairs(full.project))[String(full.id)];
  return repair && !repairHasEnded(repair, full) ? repair : null;
}

// Remove the flight of each item that has finished, or that Core no longer
// holds. An admission removes such a record too, but only when it meets it: a
// flight of an agent that delivers no file change is compared with no item.
function dropEndedFlights(project) {
  return inProjectQueue(project, async () => {
    const flights = await readFlights(project);
    let ended = false;
    for (const flight of Object.values(flights)) {
      const item = await canonicalWorkItems.getWorkItem(flight.workItemId, { full: true });
      if (item && !hasEnded(flight, item)) continue;
      delete flights[flight.workItemId];
      ended = true;
    }
    if (ended) await writeFlights(project, flights);
  });
}

function dropEndedRepairs(project) {
  return inProjectQueue(project, async () => {
    const repairs = await readRepairs(project);
    let ended = false;
    for (const repair of Object.values(repairs)) {
      const item = await canonicalWorkItems.getWorkItem(repair.workItemId, { full: true });
      if (item && !repairHasEnded(repair, item)) continue;
      delete repairs[repair.workItemId];
      ended = true;
    }
    if (ended) await writeRecords('repairs', project, repairs);
  });
}

// REQ-05 step 5, one item at a time for each project: hold the item behind
// the writers in flight that its write set overlaps, or record its flight. An
// item already in flight is not compared again. Returns `{ held }`,
// `{ unwanted: true }` for a re-prompt that its item no longer needs, or
// `{ move }`: whether its status must move to `in-progress` after the dispatch.
// A re-prompt has no move of its own.
function admit(requested, grantedTools, attempt) {
  return inProjectQueue(requested.project, async () => {
    await ensureRebuilt(requested.project);
    const flights = await readFlights(requested.project);
    const id = String(requested.id);
    const holds = await readHolds(requested.project);
    if (await attemptIsOver(requested, attempt, holds[id])) return { held: holds[id] || attempt };
    const full = await itemStillWanting(requested, attempt);
    if (!full) return { unwanted: true };
    const isRePrompt = attempt.path === PATHS.RE_PROMPT;
    const writer = isWriter(full.assignee_agent_id, grantedTools);
    const failed = baselineStatus(full) === 'failed';

    const own = flights[id];
    if (own && !hasEnded(own, full)) {
      const latestDispatch = await latestDispatchOf(own, attempt);
      if ((writer && !own.writer) || latestDispatch !== own.latestDispatch) {
        Object.assign(own, { writer: writer || own.writer, latestDispatch });
        await writeFlights(full.project, flights);
      }
      await startAdmitted(full, attempt, holds);
      // A redelivery that finds its own flight still owes the move that its
      // first delivery did not reach.
      const unmoved = newestStatusRowId(full) === own.statusRowId;
      if (isRePrompt) {
        // So does the re-prompt of the dispatch that began the flight.
        return { move: unmoved && own.dispatchId === attempt.evidence.endedDispatchId && baselineStatus(full) !== 'in-progress' };
      }
      return { move: failed || (unmoved && own.dispatchId === attempt.dispatchId) };
    }
    // Put back when nothing goes out: it holds the verdict on each report.
    attempt.replaced = own;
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
      fromReview: !isRePrompt && baselineStatus(full) === 'in-review',
      statusRowId: newestStatusRowId(full),
      latestDispatch: await latestDispatchOf(own, attempt),
      // What a session submitted, and which reports were judged, belong to the
      // item's sessions and not to one flight.
      ...(own && own.submitted ? { submitted: true } : {}),
      ...(own && own.reports ? { reports: own.reports } : {}),
    };
    await writeFlights(full.project, flights);
    await startAdmitted(full, attempt, holds);
    return { move: !isRePrompt };
  });
}

// The latest-dispatch fields of an item once this attempt is admitted. An
// attempt that repeats the dispatch they name changes nothing. Neither does a
// repeat of an older one that has gone out already: it sends nothing, so the
// newer dispatch is still the item's latest.
async function latestDispatchOf(flight, { dispatchId, path, evidence }) {
  const latest = flight && flight.latestDispatch;
  if (latest && (latest.dispatchId === dispatchId || await wasSent(dispatchId))) return latest;
  return { dispatchId, at: new Date().toISOString(), path, evidence: evidence || null };
}

// An event admitted while an older dispatch of its item is held takes the hold
// over: the older one is not offered, and this one is if its send fails.
async function startAdmitted(full, attempt, holds) {
  const held = holds[String(full.id)];
  if (held && held.dispatchId !== attempt.dispatchId) {
    Object.assign(held, {
      ...heldStatus(full, held),
      path: attempt.path, dispatchId: attempt.dispatchId, evidence: attempt.evidence || null,
    });
    await writeRecords('holds', full.project, holds);
  }
  startSending(full.id, attempt);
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

// The status an attempt is held in: the newest of its own read and the hold's.
function heldStatus(full, before) {
  return before && isOlderThanHold(full, before)
    ? { status: before.status, statusRowId: before.statusRowId }
    : { status: full.status, statusRowId: newestStatusRowId(full) };
}

// Write the hold record, then the comment that shows it (REQ-07). Runs inside
// the project's queue. The record comes first, so a stop between the two
// leaves a hold whose next offer posts the comment. The comment is posted only
// for an item that no comment has named, and its key repeats with it. An
// attempt that is over writes nothing.
async function hold(full, attempt, reasons) {
  const holds = await readHolds(full.project);
  const repairs = await readRepairs(full.project);
  const id = String(full.id);
  const before = holds[id];
  if (await attemptIsOver(full, attempt, before)) return before || attempt;
  const record = {
    workItemId: id,
    ...heldStatus(full, before),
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

// streams.publish sets this key in the same Redis script that adds the message
// to the agent's stream, and keeps it for seven days. Within that time, the key
// is there exactly when the message was sent. Core's archive cannot show that:
// it reads the stream some time later, and its messages do not name their
// dispatch.
const publishClaim = dispatchId => `vertair:idem:publish:dispatch:${dispatchId}`;
const PUBLISH_CLAIM_MS = 7 * 24 * 60 * 60 * 1000;

async function wasSent(dispatchId) {
  return Boolean(await redis.getClient().get(publishClaim(dispatchId)));
}

// A preparation or a send that failed, or was refused or held, frees its item:
// remove the flight this dispatch started, unless the agent's message went out,
// and put back the ended one it replaced, which holds nothing.
// An earlier delivery of the same dispatch may have sent it and stopped before
// it recorded that, so the claim decides, and the record catches up with it. A
// record older than the claim's life cannot be judged, and stays. While another
// attempt for the item is still sending, the flight is that attempt's too, and
// stays. The last of them to fail removes it, whichever of them started it.
function release(full, attempt) {
  const wasSending = attemptsSending(full.id).has(attempt);
  stopSending(full.id, attempt);
  return inProjectQueue(full.project, async () => {
    if (attemptsSending(full.id).size > 0) return;
    const flights = await readFlights(full.project);
    const own = flights[String(full.id)];
    if (!own || own.publishedAt) return;
    if (own.dispatchId !== attempt.dispatchId && !wasSending) return;
    if (await wasSent(own.dispatchId) || await wasSent(attempt.dispatchId)) own.publishedAt = new Date().toISOString();
    else if (Date.now() - Date.parse(own.admittedAt) >= PUBLISH_CLAIM_MS) return;
    else if (attempt.replaced) flights[String(full.id)] = attempt.replaced;
    else delete flights[String(full.id)];
    await writeFlights(full.project, flights);
  });
}

// Run the rest of an admitted dispatch: `send` ends by publishing the agent's
// message. A throw before that frees the item. After it, the flight is marked
// published, even when an earlier dispatch started it. The item then moves to
// `in-progress`, on every arrival and when `admission.move` says so on the
// other paths. Its hold goes last: an offer has no event that is delivered
// again, so a stop before the move must leave the hold to be offered again.
//
// Post-dispatch, the work item must stop reading as merely waiting to be
// picked up: an agent now has it, and the only place an operator can see
// that is the item's own status. So an arrival is moved to 'in-progress' for
// every dispatch, in every mode, refinement included: nothing else ever moves
// it off 'ready', and an item being decomposed is being worked just as much as
// one being implemented.
//
// One command, no mode branch (REQ-04): for a project in Jira mode core's
// own write gate refuses this command and dead-letters it as
// WRITE_GATE_REJECTED, which is what "Jira mode is off" means in v5.1 —
// ScrumMaster publishes the same canonical command either way and decides
// nothing about the tracker.
//
// That transition echoes back as a status-changed event the dispatch consumer
// reads. It costs nothing and repeats nothing: maybeDispatch's own
// `status !== 'ready'` guard rejects the echo, and maybeRedispatchForRework
// acts only on an 'in-review' -> 'in-progress' history entry, which this is
// not (isOwnMove below is for the other paths).
async function dispatchAdmitted(full, { attempt, move }, send) {
  try {
    await send();
  } catch (err) {
    await release(full, attempt);
    throw err;
  }
  try {
    await finishDispatch(full, attempt, move);
  } finally {
    stopSending(full.id, attempt);
  }
}

async function finishDispatch(full, attempt, move) {
  const id = String(full.id);
  await inProjectQueue(full.project, async () => {
    const flights = await readFlights(full.project);
    if (flights[id] && !flights[id].publishedAt) {
      flights[id].publishedAt = new Date().toISOString();
      await writeFlights(full.project, flights);
    }
  });
  const arrival = attempt.path === PATHS.ARRIVAL;
  if (move || arrival) {
    await canonicalWorkItems.publishCommand(full.project, {
      command: 'transitionStatus', actor: full.assignee_agent_id, workItemId: full.id, status: 'in-progress',
    }, arrival ? {} : { dedupeKey: `in-progress:${attempt.dispatchId}` });
  }
  await inProjectQueue(full.project, async () => {
    const holds = await readHolds(full.project);
    if (!holds[id] || holds[id].dispatchId !== attempt.dispatchId) return;
    delete holds[id];
    await writeRecords('holds', full.project, holds);
  });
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
  offering.clear();
  sending.clear();
}

module.exports = {
  PATHS,
  recordsKey,
  readFlights,
  readHolds,
  readRepairs,
  writeFlights,
  inProjectQueue,
  requireRebuild,
  rebuildNow,
  listProjectWorkItems,
  baselineStatus,
  isCancelled,
  isFinished,
  hasEnded,
  isStopped: full => STOPPED.includes(baselineStatus(full)),
  asOffer,
  hasLeftHeldStatus,
  dropHold,
  settleOldHold,
  clarifyForStoppedBlockers,
  itemStillWanting,
  holdForBlockers,
  holdForRepairs,
  repairOf,
  dropEndedFlights,
  dropEndedRepairs,
  admit,
  publishClaim,
  wasSent,
  release,
  dispatchAdmitted,
  isOwnMove,
  _reset,
};
