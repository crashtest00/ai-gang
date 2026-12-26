'use strict';

// Verdict Check and Rework (REQ-05 to REQ-08): what a verdict on a pull request
// does to the item that delivered it.
//
// verifications.js ends a verification in `close`, which records the verdict
// here first. `advance` then takes each recorded verdict as far as it can go:
// a `fail` becomes a dispatch of the item's agent, or parks the item, and a
// `pass` takes the marker away. What cannot be decided yet is looked at again
// by the next check.
//
// A project's record holds, per delivered item, its verdicts and the time from
// which its rounds count:
//   { <item id>: { countedSince, verdicts: [{ key, verificationId, url, commit,
//     verdict, at, state, roundAt }] } }
// `state` is `pending`, or what became of the verdict. A round is a verdict
// with a `roundAt`. A record that is gone is built again from Core.

const redis = require('./redis');
const registry = require('./registry');
const admission = require('./admission');
const canonicalWorkItems = require('./canonicalWorkItems');
const { fencedBlock, neutralise, oneLine, reworkKeyOf } = require('./prompt');

// REQ-07.
const MAX_ROUNDS = 2;

// The hold of a rework dispatch carries it, and an offer comes back through
// gateway.js's redispatchImplementationOwner.
const PATH = 'failed-verification';

const ACTOR = 'scrummaster';
// The causes that a verdict on the present head, `pass`, takes away. A story's
// check has markers of its own on the same items (Story Gate).
const VERDICT_CAUSES = ['rework-exhausted', 'no-verdict'];
const UNSETTLED = ['ambiguous', 'unverifiable'];

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

const recordKey = project => admission.recordsKey('rework', project);

async function readRecord(project) {
  const value = await redis.getClient().get(recordKey(project));
  return value ? JSON.parse(value) : null;
}

// The project's record, built from Core when there is none.
async function loadRecord(project) {
  const held = await readRecord(project);
  if (held) return held;
  const built = await rebuild(project);
  return admission.inProjectQueue(project, async () => {
    const meanwhile = await readRecord(project);
    if (meanwhile) return meanwhile;
    await redis.getClient().set(recordKey(project), JSON.stringify(built));
    return built;
  });
}

// Change one item's part of the record.
async function updateItem(project, itemId, change) {
  await loadRecord(project);
  return admission.inProjectQueue(project, async () => {
    const record = await readRecord(project) || {};
    const item = record[itemId] || { countedSince: null, verdicts: [] };
    change(item);
    record[itemId] = item;
    await redis.getClient().set(recordKey(project), JSON.stringify(record));
    return item;
  });
}

function updateVerdict(project, itemId, key, fields) {
  return updateItem(project, itemId, item => {
    const verdict = item.verdicts.find(v => v.key === key);
    if (verdict) Object.assign(verdict, fields);
  });
}

const dispatchIdOf = key => `rework:${key}`;

// One verdict of one verification. A person can have a verification judged
// again, so its newest move to `ready` is part of the key.
function keyOf(full) {
  const row = require('./verifications').statusRows(full).filter(({ new_value: value }) => value === 'ready').at(-1);
  return `${full.id}:${row ? row.id : 'none'}`;
}

// REQ-07: the rounds and the verdicts of every delivered item, from the
// verifications that ended and the dispatches that carry their ids.
async function rebuild(project) {
  const { listVerifyItems, verificationOf, verdictOf, statusOf } = require('./verifications');
  const record = {};
  const delivered = new Map();
  let parked = null;
  for (const row of (await listVerifyItems(project)).filter(item => statusOf(item) === 'done')) {
    const full = await canonicalWorkItems.getWorkItem(String(row.id), { full: true });
    const verifies = full && verificationOf(full);
    if (!verifies || verifies.kind !== 'pull-request') continue;
    const task = await canonicalWorkItems.getA2ATask(String(full.id));
    const verdict = verdictOf(full, task);
    if (!verdict) continue;

    const itemId = verifies.deliveredId;
    parked = parked || await readParked(project);
    if (!delivered.has(itemId)) {
      const item = await canonicalWorkItems.getWorkItem(itemId, { full: true });
      delivered.set(itemId, {
        since: item && countedSince(item, parked[itemId], null),
        isParked: Boolean(parked[itemId] && parked[itemId].parked),
        dispatches: dispatchesOf(await canonicalWorkItems.getA2ATask(itemId)),
      });
    }
    const { since, isParked, dispatches } = delivered.get(itemId);
    const entry = entryOf(full, verifies, verdict, task);
    const round = dispatches.find(message => carriedKey(message) === entry.key);
    if (round) Object.assign(entry, { state: 'round', roundAt: round.timestamp });
    // A verdict that the person who took the item back has seen starts nothing,
    // and neither does a `fail` on an item that is still parked.
    else if (isAfter(since, entry.at) || (verdict === 'fail') === isParked) entry.state = 'settled';
    record[itemId] = record[itemId] || { countedSince: since, verdicts: [] };
    record[itemId].verdicts.push(entry);
  }
  return record;
}

function entryOf(full, { url, commit }, verdict, task) {
  return {
    key: keyOf(full), verificationId: String(full.id), url, commit, verdict,
    at: task.values['qe-verdict'].recordedAt, state: 'pending', roundAt: null,
  };
}

// ---------------------------------------------------------------------------
// What Core's records say
// ---------------------------------------------------------------------------

const isAfter = (a, b) => Boolean(a) && (!b || Date.parse(a) > Date.parse(b));

async function readParked(project) {
  const rows = await canonicalWorkItems.listParkedItems(project);
  return Object.fromEntries(rows.map(row => [String(row.workItemId), row]));
}

const dispatchesOf = task => ((task && task.messages) || []).filter(message => message.direction === 'dispatch');

// The key of the verdict that a dispatch in Core's archive answers, or null.
function carriedKey(message) {
  const { parts } = message.message || (message.envelope && message.envelope.payload) || message;
  const [part] = parts || [];
  return reworkKeyOf(part && part.text);
}

// A status row holds the name of who moved the item: a person's, an agent's id,
// or a part of the platform.
const isPerson = actor => Boolean(actor) && !/^(?:system|scrummaster|core)(?::|$)/.test(actor) && !registry.getAgent(actor);

// REQ-07: the last time that a person resumed the item, or moved it out of
// `needs-clarification`. Core gives an item's newest clearing only, so the time
// that the record holds stays when it is later.
function countedSince(full, parkedRow, held) {
  const moved = require('./verifications').statusRows(full)
    .filter(row => row.old_value === 'needs-clarification' && isPerson(row.actor)).at(-1);
  const cleared = parkedRow && parkedRow.lastCleared;
  const resumed = cleared && ['resumed', 'moved'].includes(cleared.how) ? cleared.at : null;
  return [moved ? moved.occurred_at : null, resumed].reduce((latest, at) => (isAfter(at, latest) ? at : latest), held || null);
}

// REQ-10: who resumed the item, when its newest move to `ready` is a Resume,
// or null. Resume clears the marker and moves the item in one transaction.
async function resumedBy(full) {
  const row = require('./verifications').statusRows(full).filter(({ new_value: value }) => value === 'ready').at(-1);
  if (!row || row.old_value !== 'needs-clarification' || !isPerson(row.actor)) return null;
  const { lastCleared } = (await readParked(full.project))[String(full.id)] || {};
  const apart = lastCleared && Math.abs(Date.parse(row.occurred_at) - Date.parse(lastCleared.at));
  return lastCleared && lastCleared.how === 'resumed' && lastCleared.actor === row.actor && apart < 60 * 1000
    ? row.actor : null;
}

// The entries of the report that the verifier recorded with its verdict.
function reportOf(task) {
  let value = task && task.values && task.values['qe-report'] && task.values['qe-report'].value;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { value = null; }
  }
  return Array.isArray(value) ? value.filter(entry => entry && typeof entry === 'object') : [];
}

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

// A comment goes into the prompts of the item's agent, so whatever the verifier
// quoted stands in it as quoted text.
const quoted = text => fencedBlock(neutralise(String(text ?? '')));

function entryLines(entry, index) {
  const lines = [`${index + 1}. ${oneLine(entry.verdict)}: ${oneLine(entry.criterion)}`];
  if (entry.verdict === 'ambiguous') return [...lines, ...(entry.readings || []).map(reading => `   - Reading: ${oneLine(reading)}`)];
  return [...lines, entry.verdict === 'unverifiable' ? 'What the verifier needed:' : 'Proof:', ...quoted(entry.proof)];
}

function comment(project, itemId, sourceMessageId, lines) {
  return canonicalWorkItems.publishCommand(project, {
    command: 'appendComment', actor: ACTOR, workItemId: itemId, author: 'system',
    body: `[system] ${lines.join('\n')}\nTicket: ${itemId}`, sourceMessageId,
  }, { dedupeKey: `${sourceMessageId}:comment` });
}

// REQ-08. Core makes the marker, the comment and the status one transaction,
// and a cause key that the item had before changes nothing.
function park(project, itemId, { cause, causeKey, reason, verificationId, pullRequest, newStatus }) {
  console.log(`[rework] ${project}: ${itemId} is parked (${causeKey}): ${reason}`);
  return canonicalWorkItems.publishCommand(project, {
    command: 'park', actor: ACTOR, workItemId: itemId, cause, causeKey, reason, verificationId, pullRequest,
    comment: `[system] ${reason} The item is parked until a person resumes it.\nTicket: ${itemId}`,
    ...(newStatus ? { newStatus } : {}),
  }, { dedupeKey: `park:${itemId}:${causeKey}` });
}

// Core applies the status only when parking had set the one that the item has.
function unpark(project, itemId, why, key) {
  console.log(`[rework] ${project}: ${itemId} is no longer parked: ${why}`);
  return canonicalWorkItems.publishCommand(project, {
    command: 'unpark', actor: ACTOR, workItemId: itemId, why, newStatus: 'in-progress',
  }, { dedupeKey: `unpark:${itemId}:${why}:${key}` });
}

// No comment, round or marker in a project with an external tracker.
const isExternal = async project => (await canonicalWorkItems.getMode(project)).mode === 'jira';

// The failures this process has parked an item for. Core knows them all by
// their cause keys, so this only spares each check the command.
const parkedFor = new Set();

// REQ-08: a verification failed and has no second try. A check calls it for as
// long as the verification is `failed`.
async function parkWithoutVerdict(full, { deliveredId, url, commit }) {
  const causeKey = `no-verdict:${keyOf(full)}`;
  if (parkedFor.has(causeKey) || await isExternal(full.project)) return;
  await park(full.project, deliveredId, {
    cause: 'no-verdict', causeKey, verificationId: String(full.id), pullRequest: url,
    reason: `The verification ${full.id} of ${url} at commit ${commit} ended without a verdict, and ScrumMaster does not try again.`,
  });
  parkedFor.add(causeKey);
}

// ---------------------------------------------------------------------------
// A verdict
// ---------------------------------------------------------------------------

// The first part, before the verification is `done`: the record, then the one
// comment (REQ-05, REQ-06). A stop between any two steps has the next check
// repeat all of them, and each has an id of its own.
async function recordVerdict(full, verifies, verdict, task) {
  if (verifies.kind !== 'pull-request' || await isExternal(full.project)) return;
  const { deliveredId, url, commit } = verifies;
  const entry = entryOf(full, verifies, verdict, task);
  await updateItem(full.project, deliveredId, item => {
    if (!item.verdicts.some(v => v.key === entry.key)) item.verdicts.push(entry);
  });
  const report = reportOf(task);
  if (verdict === 'fail') {
    await comment(full.project, deliveredId, `${dispatchIdOf(entry.key)}:report`, [
      `The verifier failed ${url} at commit ${commit} (verification ${full.id}). Its report:`,
      ...(report.length > 0 ? report.flatMap(entryLines) : ['No report was recorded with the verdict.']),
    ]);
    return;
  }
  const unsettled = report.filter(({ verdict: of }) => UNSETTLED.includes(of));
  if (unsettled.length === 0) return;
  await comment(full.project, deliveredId, `${dispatchIdOf(entry.key)}:unsettled`, [
    `The verifier passed ${url} at commit ${commit} (verification ${full.id}), and could not settle these criteria. They did not count as failed:`,
    ...unsettled.flatMap(entryLines),
  ]);
}

// What the item's agent gets (REQ-06).
async function evidenceOf(entry) {
  const report = reportOf(await canonicalWorkItems.getA2ATask(entry.verificationId));
  return {
    kind: 'failed_verification',
    pull_request_url: entry.url,
    head_commit: entry.commit,
    rework_key: entry.key,
    failures: report.filter(({ verdict }) => verdict === 'fail').map(({ criterion, proof }) => ({ criterion, proof })),
  };
}

// Count a dispatch as a round, once. gateway.js calls it after the dispatch,
// also when an offer of held work made it.
function markDispatched(project, itemId, { rework_key: key }, at = new Date().toISOString()) {
  return updateItem(project, String(itemId), item => {
    const entry = item.verdicts.find(v => v.key === key);
    if (entry && !entry.roundAt) Object.assign(entry, { state: 'round', roundAt: at });
  });
}

const roundsOf = item => item.verdicts.filter(({ roundAt }) => isAfter(roundAt, item.countedSince)).length;

// REQ-06: what a pending `fail` leads to now: `stale`, `settled`, `wait`,
// `exhausted` or `start`. `ownHold` is true for the offer of its own hold.
async function judge(project, full, item, entry, { isParked, readHead, now, ownHold = false }) {
  const { statusOf, hasOpenTurn } = require('./verifications');
  const head = await readHead(entry.url, entry.verificationId);
  if (!head) return 'wait';
  if (!head.isOpen || head.headCommit !== entry.commit) return 'stale';
  if (statusOf(full) === 'cancelled' || !full.assignee_agent_id || isParked) return 'settled';
  if (['done', 'failed', 'needs-clarification', 'ready'].includes(statusOf(full))) return 'wait';
  const hold = (await admission.readHolds(project))[String(full.id)];
  if (hold && !(ownHold && hold.dispatchId === dispatchIdOf(entry.key))) return 'wait';
  if (await hasOpenTurn(project, full, entry.url, now)) return 'wait';
  return roundsOf(item) >= MAX_ROUNDS ? 'exhausted' : 'start';
}

// The offer of a held rework dispatch: whether it may still go out. One that no
// longer may, loses its hold.
async function mayStart(full, { rework_key: key }) {
  const itemId = String(full.id);
  const item = (await loadRecord(full.project))[itemId];
  const entry = item && item.verdicts.find(v => v.key === key);
  const parkedRow = (await readParked(full.project))[itemId];
  const outcome = !entry || entry.state !== 'pending' ? 'settled'
    : await judge(full.project, full, { ...item, countedSince: countedSince(full, parkedRow, item.countedSince) }, entry, {
      isParked: Boolean(parkedRow && parkedRow.parked), readHead: headReader(full.project, { now: Date.now }), now: Date.now, ownHold: true,
    });
  if (outcome === 'stale' || outcome === 'settled') {
    if (entry && entry.state === 'pending') await updateVerdict(full.project, itemId, key, { state: outcome });
    await admission.dropHold(full, dispatchIdOf(key));
  }
  return outcome === 'start';
}

// ---------------------------------------------------------------------------
// One pass
// ---------------------------------------------------------------------------

// The head of a pull request that the verification `verificationId` judges,
// from the list that a check requested at `requestedAt`, or by its own address.
// Null when the source gave no answer, and `open` is then false for a whole
// check. `isOpen` is true for a pull request that is open and targets the
// integration branch. `isClosed` is true only when the source said that it is
// no longer open: one that is open and targets another branch is neither.
//
// A list that was requested before the verification was created or last moved
// to `ready` can name an older head, as verifications.js's `decide` says, so the
// pull request is then read by its own address.
function headReader(project, { open = null, requestedAt = null, now }) {
  const read = new Map();
  const begun = new Map();
  const isFresh = async verificationId => {
    if (requestedAt === null || !verificationId) return false;
    if (!begun.has(verificationId)) {
      const full = await canonicalWorkItems.getWorkItem(String(verificationId), { full: true });
      begun.set(verificationId, full ? require('./verifications').begunAt(full) : null);
    }
    const at = begun.get(verificationId);
    return at !== null && requestedAt >= at;
  };
  return async (url, verificationId) => {
    if (open === false) return null;
    if (open && open.has(url) && await isFresh(verificationId)) {
      return { isOpen: true, isClosed: false, headCommit: open.get(url).headCommit };
    }
    if (!read.has(url)) {
      const { reading } = await require('./verifications').readByAddress(project, url, now);
      read.set(url, reading.ok ? {
        isOpen: Boolean(reading.isOpen && reading.targetsIntegration), isClosed: !reading.isOpen, headCommit: reading.headCommit,
      } : null);
    }
    return read.get(url);
  };
}

// Take the project's verdicts as far as they can go. `open` is the list that a
// check requested at `requestedAt`. `only` names one item, at the end of its
// verifier's turn. An error in one item stops no other.
async function advance(project, { open = null, requestedAt = null, now, only = null }) {
  if (await isExternal(project)) return;
  const record = await loadRecord(project);
  const parked = await readParked(project);
  const readHead = headReader(project, { open, requestedAt, now });
  const attempt = async (itemId, run) => {
    try {
      await run();
    } catch (err) {
      console.error(`[rework] ${project}: ${itemId} could not be taken on (${err.message}) — the next check tries again`);
    }
  };
  for (const row of Object.values(parked).filter(({ workItemId }) => !only || String(workItemId) === only)) {
    await attempt(row.workItemId, () => clearForNewHead(project, row, readHead));
  }
  const itemIds = only ? [only] : Object.keys(record);
  if (itemIds.length === 0) return;
  // Only an item in work can have had a round that changed nothing.
  const statuses = only ? new Map() : new Map((await admission.listProjectWorkItems(project)).map(row => [String(row.id), admission.baselineStatus(row)]));
  const resting = ['done', 'cancelled', 'failed', 'needs-clarification', 'ready'];
  for (const itemId of itemIds) {
    const item = record[itemId];
    if (!item || (resting.includes(statuses.get(itemId)) && !item.verdicts.some(({ state }) => state === 'pending'))) continue;
    await attempt(itemId, () => advanceItem(project, itemId, item, { parkedRow: parked[itemId], readHead, now }));
  }
}

// REQ-08: a new head commit takes away the marker of a verification that gave
// no verdict on the old one, and so does a pull request that the source says is
// no longer open: its verification is then `cancelled`, and nothing else would
// take the marker away. A source that gives no answer, and a pull request that
// is open and targets another branch, leave it.
async function clearForNewHead(project, row, readHead) {
  if (!row.parked || row.parked.cause !== 'no-verdict') return;
  const full = await canonicalWorkItems.getWorkItem(String(row.parked.verificationId), { full: true });
  const verifies = full && require('./verifications').verificationOf(full);
  if (!verifies || verifies.kind !== 'pull-request') return;
  const head = await readHead(verifies.url, String(full.id));
  if (!head) return;
  const why = head.isClosed ? 'pull-request-closed'
    : head.isOpen && head.headCommit !== verifies.commit ? 'new-head' : null;
  if (!why) return;
  await unpark(project, row.workItemId, why, row.parked.causeKey);
  row.parked = null;
}

async function advanceItem(project, itemId, held, { parkedRow, readHead, now }) {
  const full = await canonicalWorkItems.getWorkItem(itemId, { full: true });
  if (!full) return;
  const since = countedSince(full, parkedRow, held.countedSince);
  let item = since === held.countedSince ? held : await updateItem(project, itemId, next => { next.countedSince = since; });
  let marker = parkedRow && parkedRow.parked;
  const settle = async (entry, state) => { item = await updateVerdict(project, itemId, entry.key, { state }); };
  const pending = item.verdicts.filter(({ state }) => state === 'pending').sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  for (const entry of pending) {
    if (marker && marker.cause === 'no-verdict' && String(marker.verificationId) === entry.verificationId) {
      await unpark(project, itemId, 'late-verdict', entry.key);
      marker = null;
    }
    if (entry.verdict === 'pass') {
      const isOurs = marker && VERDICT_CAUSES.includes(marker.cause);
      const head = isOurs ? await readHead(entry.url, entry.verificationId) : null;
      if (isOurs && !head) continue;
      if (isOurs && head.isOpen && head.headCommit === entry.commit) {
        await unpark(project, itemId, 'passed', entry.key);
        marker = null;
      }
      await settle(entry, 'settled');
      continue;
    }

    // A stop after the dispatch left it uncounted.
    const sent = dispatchesOf(await canonicalWorkItems.getA2ATask(itemId)).find(message => carriedKey(message) === entry.key);
    if (sent || await admission.wasSent(dispatchIdOf(entry.key))) {
      item = await markDispatched(project, itemId, { rework_key: entry.key }, sent && sent.timestamp);
      continue;
    }
    const outcome = await judge(project, full, item, entry, { isParked: Boolean(marker), readHead, now });
    if (outcome === 'stale' || outcome === 'settled') {
      await admission.dropHold(full, dispatchIdOf(entry.key));
      await settle(entry, outcome);
    } else if (outcome === 'exhausted') {
      await park(project, itemId, {
        cause: 'rework-exhausted', causeKey: dispatchIdOf(entry.key), verificationId: entry.verificationId, pullRequest: entry.url, newStatus: 'needs-clarification',
        reason: `The verifier failed ${entry.url} again at commit ${entry.commit}, after ${MAX_ROUNDS} rounds of rework.`,
      });
      await settle(entry, 'parked');
      return;
    } else if (outcome === 'start') {
      console.log(`[rework] ${project}: ${itemId} goes back to ${full.assignee_agent_id} for verdict ${entry.key}`);
      await require('./gateway')._redispatchImplementationOwner(itemId, await evidenceOf(entry), {
        dispatchId: dispatchIdOf(entry.key), path: PATH, isDecided: true,
      });
      return;
    }
  }
  if (!marker) await parkUnchanged(project, full, item, { readHead, now });
}

// REQ-07: a turn that was to answer a `fail` has ended, and the head is still
// the commit that failed, so no new verdict can come. The turn is a round of
// rework, or the one that a person started by taking the item back, and each
// parks the item once.
async function parkUnchanged(project, full, item, { readHead, now }) {
  const { statusOf, hasOpenTurn } = require('./verifications');
  const itemId = String(full.id);
  if (!full.assignee_agent_id || ['done', 'cancelled', 'failed', 'needs-clarification', 'ready'].includes(statusOf(full))) return;
  const since = item.countedSince;
  const newest = new Map(item.verdicts.map(entry => [entry.url, entry]));
  for (const entry of newest.values()) {
    if (entry.verdict !== 'fail' || entry.state === 'pending' || isAfter(entry.unchangedAt, since)) continue;
    const isRound = isAfter(entry.roundAt, since);
    if (!isRound && !isAfter(since, entry.at)) continue;
    const dispatches = dispatchesOf(await canonicalWorkItems.getA2ATask(itemId));
    if (!dispatches.some(message => (isRound ? carriedKey(message) === entry.key : isAfter(message.timestamp, since)))) continue;
    if ((await admission.readHolds(project))[itemId] || await hasOpenTurn(project, full, entry.url, now)) continue;
    const head = await readHead(entry.url, entry.verificationId);
    if (!head || !head.isOpen || head.headCommit !== entry.commit) continue;
    await park(project, itemId, {
      cause: 'rework-exhausted', causeKey: `${dispatchIdOf(entry.key)}:unchanged:${isRound ? 'round' : since}`,
      verificationId: entry.verificationId, pullRequest: entry.url, newStatus: 'needs-clarification',
      reason: `The last turn on this item ended, and the head of ${entry.url} is still ${entry.commit}, which the verifier failed. No new verdict can come.`,
    });
    await updateVerdict(project, itemId, entry.key, { unchangedAt: new Date().toISOString() });
    return;
  }
}

module.exports = {
  recordVerdict, advance, markDispatched, mayStart, parkWithoutVerdict, resumedBy,
  // What storyChecks.js shares with this module.
  keyOf, reportOf, entryLines, quoted, isExternal,
};
