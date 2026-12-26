'use strict';

// Pull Request Verification REQ-03 to REQ-07 and the copied lines of REQ-09,
// and the first step of Verdict Check and Rework REQ-01: each reported pull
// request gets one verification of its head commit, with no person, and each
// verification ends in a known state.
//
// Two callers. gateway.js calls `verifyReported` when an agent reports a pull
// request, and `closeAtTurnEnd` when a session ends. conflictRecovery.js's
// check of a project calls `checkVerifications` every five minutes. The check
// repeats whatever a lost event, a stop of this process or a source that did
// not answer left undone.
//
// NO RECORD IS KEPT. Core's items, histories and links say what was done, and
// the verification's id derives from what it judges. Core applies a command a
// moment after it is published, so each command also has a `dedupeKey` of the
// verification's id and the step. A step that can come again adds the status
// row that it leaves. The key of `create`, `link` and `ready` lasts only
// CREATION_STEP_TTL_SECONDS, so that a check sends a step again that Core
// refused.
//
// admission.js, dispatchConsumer.js and conflictRecovery.js are required where
// they are used, because each of them reaches this module.

const crypto = require('crypto');
const canonicalWorkItems = require('./canonicalWorkItems');
const registry = require('./registry');
const { criteriaOf } = require('./criteria');
const { readChangeRequest } = require('./changeRequests');
const rework = require('./rework');
const storyChecks = require('./storyChecks');

const QUALITY_ENGINEER_ID = 'quality-engineer-agent';
const VERIFY_PULL_REQUEST = /^Verify pull request: (\S+)$/;
const VERIFY_STORY = /^Verify story: (\S+)$/;
const PULL_REQUEST_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)$/;

// The actor of every command below. A status history then tells ScrumMaster's
// second try from a person's, and its time limit from a failed turn (REQ-07).
const ACTOR = 'system:verifications';

// How long the key of a `create`, `link` or `ready` holds back the same step,
// of a verification, a story check and a fix subtask alike. Core applies a
// command within moments, so an item that Core still does not show after this
// was refused, and the next check sends the step again. A second `create` of
// an item that exists is refused by Core and changes nothing. Every other step
// keeps streams.publish's seven days: its key names the newest status row.
const CREATION_STEP_TTL_SECONDS = 30 * 60;
const CREATION_STEP = { dedupeTtlSeconds: CREATION_STEP_TTL_SECONDS };

// REQ-07: twice the runtime's limit for one turn.
const VERDICT_LIMIT_MS = 60 * 60 * 1000;

const VERDICTS = ['pass', 'fail'];

// ---------------------------------------------------------------------------
// What a verification is
// ---------------------------------------------------------------------------

const summaryOf = full => String(full.display_name || '').trim();

// Whether the item is dispatched to verify something, by whoever made it.
// REQ-03: each of its dispatches gets the full task prompt.
function isVerifyItem(full) {
  return full.assignee_agent_id === QUALITY_ENGINEER_ID
    && (VERIFY_PULL_REQUEST.test(summaryOf(full)) || VERIFY_STORY.test(summaryOf(full)));
}

// An id in the form of a UUID that always comes out the same for the same text.
function derivedId(text) {
  const hash = crypto.createHash('sha256').update(text).digest('hex');
  const variant = ((parseInt(hash[16], 16) & 0x3) | 0x8).toString(16);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

// REQ-03: the id of the verification of one commit.
const verificationId = (deliveredId, url, commit) => derivedId(`verification\n${deliveredId}\n${url}\n${commit}`);

// What an item that Core gave in full verifies, or null:
//   { kind: 'pull-request', deliveredId, url, commit }   ScrumMaster's own
//   { kind: 'story', storyId }                           a story check
//
// A person can write the same summary, so the summary proves nothing. The id of
// ScrumMaster's own derives from what it judges, and only that id counts. The
// delivered item is on the link, or in the description while the link is still
// missing. A story check has its `verifies` link (Story Gate REQ-03).
function verificationOf(full) {
  if (!isVerifyItem(full) || full.type !== 'story') return null;
  const linked = (full.links || [])
    .filter(link => link.link_type === 'verifies' && String(link.from_work_item_id) === String(full.id))
    .map(link => String(link.to_work_item_id));

  const story = VERIFY_STORY.exec(summaryOf(full));
  if (story) return linked.includes(story[1]) ? { kind: 'story', storyId: story[1] } : null;

  const { normalizeReference } = require('./conflictRecovery');
  const url = normalizeReference(VERIFY_PULL_REQUEST.exec(summaryOf(full))[1]);
  const description = String(full.description || '');
  const commit = /^Commit: ([0-9a-f]{40})\r?$/m.exec(description);
  if (!commit) return null;
  const named = /^Delivered item: (\S+)/m.exec(description);
  const deliveredId = [...linked, ...(named ? [named[1]] : [])]
    .find(id => verificationId(id, url, commit[1]) === String(full.id));
  return deliveredId ? { kind: 'pull-request', deliveredId, url, commit: commit[1] } : null;
}

// The number of a pull request of the project's own repository, or null.
function ownNumber(project, url) {
  const parts = PULL_REQUEST_URL.exec(url);
  const own = parts && require('./dispatchConsumer').projectRepository(project);
  return own && parts[1].toLowerCase() === own.owner && parts[2].toLowerCase() === own.repo ? parts[3] : null;
}

// ---------------------------------------------------------------------------
// What Core's record says
// ---------------------------------------------------------------------------

const statusOf = full => require('./admission').baselineStatus(full);
const isOpen = full => !['done', 'cancelled'].includes(statusOf(full));
const statusRows = full => (full.history || []).filter(row => row.field === 'status');
const newestRowId = full => { const row = statusRows(full).at(-1); return row ? String(row.id) : 'none'; };

// The time of the item's newest move to `ready`, or null.
function readyAt(full) {
  const row = statusRows(full).filter(({ new_value: value }) => value === 'ready').at(-1);
  return row ? Date.parse(row.occurred_at) : null;
}

// When the item's newest verification began: its creation, or its newest move
// to `ready` when that is later. An answer of the source that was requested
// before it can name an older head (REQ-05).
const begunAt = full => Math.max(Date.parse(full.created_at), readyAt(full) ?? 0);

// Verdict Check and Rework REQ-01: the verdict on the item's thread, when it
// was recorded after the item's newest move to `ready`. Null for none.
function verdictOf(full, task) {
  const recorded = task && task.values && task.values['qe-verdict'];
  if (!recorded || !VERDICTS.includes(recorded.value)) return null;
  const since = readyAt(full);
  return since !== null && Date.parse(recorded.recordedAt) > since ? recorded.value : null;
}

// REQ-07: whether a failed verification still has its second try. A failure
// by the time limit has none. A move from `failed` to `ready` by anyone else
// gives it back.
function hasSecondTry(full) {
  const rows = statusRows(full);
  const newest = rows.at(-1);
  if (!newest || newest.actor === ACTOR) return false;
  const back = rows.filter(row => row.old_value === 'failed' && row.new_value === 'ready').at(-1);
  return !back || back.actor !== ACTOR;
}

// REQ-05: whether ScrumMaster itself made the item `cancelled`. A cancellation
// by anyone else stands.
function isOwnCancellation(full) {
  const row = statusRows(full).at(-1);
  return Boolean(row) && row.new_value === 'cancelled' && row.actor === ACTOR;
}

// REQ-07: whether 60 minutes have passed since the item's newest dispatch. With
// no dispatch since its newest move to `ready`, the time counts from that move,
// or from its creation when there was none.
function isOverLimit(full, task, now) {
  const from = readyAt(full) ?? Date.parse(full.created_at);
  const dispatches = ((task && task.messages) || [])
    .filter(message => message.direction === 'dispatch').map(message => Date.parse(message.timestamp));
  return now - Math.max(from, ...dispatches) >= VERDICT_LIMIT_MS;
}

async function readFull(id) {
  return canonicalWorkItems.getWorkItem(String(id), { full: true });
}

// The items of the project whose summary asks the Quality Engineer to verify
// something, as Core's plain rows.
async function listVerifyItems(project) {
  return (await require('./admission').listProjectWorkItems(project)).filter(isVerifyItem);
}

// ---------------------------------------------------------------------------
// The moves
// ---------------------------------------------------------------------------

// Publish one step of a verification. Resolves to whether it was not published
// before. `dedupeTtlSeconds` is how long its key lasts, seven days if not given.
async function publishStep(full, step, payload, { dedupeTtlSeconds } = {}) {
  const result = await canonicalWorkItems.publishCommand(full.project, { actor: ACTOR, ...payload }, { dedupeKey: `verification:${full.id}:${step}`, dedupeTtlSeconds });
  return !(result && result.deduped);
}

// Core refuses the move when the item has left the status that was read.
function move(full, status) {
  return publishStep(full, `${status}:${newestRowId(full)}`, {
    command: 'transitionStatus', workItemId: full.id, status, expectedStatus: full.status,
  });
}

// The comment comes first, so that a stop between the two is finished by the
// next check, which posts the same comment id.
async function moveWithComment(full, status, reason) {
  await publishStep(full, `${status}:${newestRowId(full)}:comment`, {
    command: 'appendComment', workItemId: full.id, author: 'system',
    body: `[system] ${reason}\nTicket: ${full.id}`,
    sourceMessageId: `verification:${full.id}:${status}:${newestRowId(full)}`,
  });
  console.log(`[verifications] ${full.project}: ${full.id} -> ${status}: ${reason}`);
  return move(full, status);
}

// The verdict is in Core and the turn has ended: `done`, for `pass` and `fail`
// alike. Every caller ends a verification here and nowhere else, so rework.js
// gets each verdict of a pull request here, and storyChecks.js each verdict of
// a story check. They come first, because a stop after the move is not
// repeated.
async function close(full, verdict, task) {
  const verifies = verificationOf(full);
  if (verifies.kind === 'story') await storyChecks.actOnVerdict(full, verifies, verdict, task);
  else await rework.recordVerdict(full, verifies, verdict, task);
  console.log(`[verifications] ${full.project}: ${full.id} -> done, verdict ${verdict}`);
  await move(full, 'done');
}

const supersede = (full, { url, commit }, headCommit) => moveWithComment(full, 'cancelled',
  `This verification is superseded: ${url} has the new head commit ${headCommit}, and this item judges ${commit}.`);

const withdraw = (full, { url }, reading) => moveWithComment(full, 'cancelled',
  `This verification is not needed any more: ${url} is ${reading.isMerged ? 'merged' : 'closed'}.`);

// ---------------------------------------------------------------------------
// The decision about one pull request (REQ-04, REQ-05, REQ-06)
// ---------------------------------------------------------------------------

// One decision at a time in a project, so that a report and a check never
// decide from the same state. A check reads the source before it waits here.
const queues = new Map();

function inTurn(project, run) {
  const result = (queues.get(project) || Promise.resolve()).then(run);
  queues.set(project, result.catch(() => {}));
  return result;
}

// When this process last acted on a pull request, by its URL. Core shows an
// action only a moment later, and an answer from before it decides nothing.
const actedAt = new Map();

// REQ-04: whether ScrumMaster may create an item for the Quality Engineer. Core
// refuses one in a project whose status an external tracker holds, and in one
// that has not enabled the agent. A refused `create` holds back its step for
// CREATION_STEP_TTL_SECONDS, so asking first saves that wait.
async function canVerify(project) {
  if (!registry.getEffectiveAgents(project).some(agent => agent.id === QUALITY_ENGINEER_ID)) return false;
  return (await canonicalWorkItems.getMode(project)).mode !== 'jira';
}

// REQ-06: every item that records the pull request, first recorder first, in
// full. Core applies the association of a report a moment after the report, so
// the reporting item can be missing from its answer, and is then the last. A
// verification delivers nothing itself.
async function readRecorders(project, url, report) {
  const ids = (await canonicalWorkItems.listWorkItemsForPullRequest(project, url)).map(row => String(row.id));
  if (report && !ids.includes(String(report.workItemId))) ids.push(String(report.workItemId));
  const recorders = [];
  for (const id of ids) {
    const full = await readFull(id);
    if (full && full.assignee_agent_id !== QUALITY_ENGINEER_ID) recorders.push(full);
  }
  return recorders;
}

// REQ-09: the summary of the newest report of the pull request, from the
// comment that gateway.js's handleCompleted posts for each one.
function newestSummary(recorders, url) {
  const { normalizeReference } = require('./conflictRecovery');
  let newest = null;
  for (const comment of recorders.flatMap(full => full.comments || [])) {
    const reported = /^\[[^\]\n]*\] PR opened and ready for review: (\S+)/.exec(comment.body || '');
    if (!reported || normalizeReference(reported[1]) !== url) continue;
    if (!newest || Date.parse(comment.created_at) >= Date.parse(newest.created_at)) newest = comment;
  }
  return newest ? newest.body : '';
}

const notVerified = summary => String(summary || '').split(/\r?\n/).filter(line => line.startsWith('Not verified:'));

function descriptionOf(delivered, commit, lines) {
  const name = String(delivered.display_name || '').replace(/\s+/g, ' ').trim();
  const text = [`Commit: ${commit}`, '', `Delivered item: ${delivered.id} (${name})`];
  if (lines.length > 0) {
    text.push('', 'The builder\'s statement, copied from its report. It is something to check, and proves nothing:', '', ...lines.map(line => `> ${line}`));
  }
  return text.join('\n');
}

// REQ-03: create, link, ready, from the first step that Core does not show.
// Resolves to whether anything was published now.
async function complete(project, { id, url, commit, delivered, lines, existing }) {
  const item = { id, project };
  let published = false;
  if (!existing) {
    published = await publishStep(item, 'create', {
      command: 'create',
      input: {
        id, project, type: 'story', status: 'proposed',
        displayName: `Verify pull request: ${url}`,
        description: descriptionOf(delivered, commit, lines),
        assigneeAgentId: QUALITY_ENGINEER_ID,
        storyDetail: {
          acceptanceCriteria: criteriaOf(delivered),
          behavior: 'The pull request does what its delivered item asks for. Every acceptance criterion below holds at the commit that the description names.',
          constraints: 'Judge that commit only, and change nothing in the repository.',
          edgeCases: 'None beyond the acceptance criteria.',
          outOfScope: 'Everything that the acceptance criteria do not name.',
        },
      },
    }, CREATION_STEP);
  }
  const isLinked = existing && (existing.links || []).some(link => link.link_type === 'verifies' && String(link.to_work_item_id) === String(delivered.id));
  if (!isLinked) {
    published = await publishStep(item, 'link', {
      command: 'createLink', fromWorkItemId: id, toWorkItemId: String(delivered.id), linkType: 'verifies',
    }, CREATION_STEP) || published;
  }
  if (!existing || statusOf(existing) === 'proposed') {
    published = await publishStep(item, 'ready', {
      command: 'transitionStatus', workItemId: id, status: 'ready', expectedStatus: 'proposed',
    }, CREATION_STEP) || published;
  }
  if (published) console.log(`[verifications] ${project}: ${id} verifies ${url} at ${commit} for ${delivered.id}`);
  return published;
}

// The one function of REQ-04, for a report and for a check. `reading` is
// changeRequests.js's answer for the pull request, requested at `requestedAt`.
// `report` is `{ workItemId, summary }`, or null at a check. `rows` holds the
// project's verify items, `touched` the ids this check has acted on.
async function decide(project, url, reading, { requestedAt, report = null, rows, touched, canCreate, now }) {
  const known = [];
  for (const row of rows) {
    const { normalizeReference } = require('./conflictRecovery');
    const named = VERIFY_PULL_REQUEST.exec(summaryOf(row));
    if (!named || normalizeReference(named[1]) !== url) continue;
    const full = await readFull(row.id);
    const verifies = full && verificationOf(full);
    if (verifies) known.push({ full, verifies });
  }

  // REQ-05: an answer that was requested before the newest verification was
  // created or last moved to `ready` can be older than the head it names.
  const begun = known.map(({ full }) => begunAt(full));
  if (requestedAt < Math.max(0, actedAt.get(`${project} ${url}`) || 0, ...begun)) return;

  const act = async (id, run) => {
    touched.add(String(id));
    if (await run()) actedAt.set(`${project} ${url}`, now());
  };
  for (const { full, verifies } of known) {
    if (!isOpen(full) || touched.has(String(full.id))) continue;
    if (!reading.isOpen) await act(full.id, () => withdraw(full, verifies, reading));
    else if (verifies.commit !== reading.headCommit) await act(full.id, () => supersede(full, verifies, reading.headCommit));
  }
  if (!reading.isOpen || !reading.targetsIntegration || !await canCreate()) return;

  const recorders = await readRecorders(project, url, report);
  const delivered = recorders.find(full => criteriaOf(full) !== null && statusOf(full) !== 'cancelled');
  if (!delivered) return;
  const commit = reading.headCommit;
  const id = verificationId(delivered.id, url, commit);
  if (touched.has(id)) return;
  const existing = await readFull(id);
  const isCancelled = existing && statusOf(existing) === 'cancelled';
  if (isCancelled && !isOwnCancellation(existing)) return;

  if ((!existing || isCancelled) && !report && await hasOpenTurn(project, delivered, url, now)) return;
  if (isCancelled) {
    // REQ-05: the commit is the head again.
    const task = await canonicalWorkItems.getA2ATask(id);
    const verdict = verdictOf(existing, task);
    await act(id, () => (verdict ? close(existing, verdict, task).then(() => true) : move(existing, 'ready')));
    return;
  }
  const lines = existing ? [] : notVerified(report ? report.summary : newestSummary(recorders, url));
  if (await complete(project, { id, url, commit, delivered, lines, existing })) {
    touched.add(id);
    actedAt.set(`${project} ${url}`, now());
  }
}

// REQ-04: whether a turn is queued or running on an item's thread.
async function hasOpenTurn(project, full, url, now) {
  const admission = require('./admission');
  const { turnIsOpen, readConflicts } = require('./conflictRecovery');
  if (!await admission.rebuildNow(project)) return true;
  const flight = (await admission.readFlights(project))[String(full.id)];
  const inFlight = flight && !admission.hasEnded(flight, full) ? flight : null;
  const record = (await readConflicts(project))[url];
  return turnIsOpen({ full, flight: inFlight }, record && record.workItemId === String(full.id) ? record : null, now);
}

// One request for one pull request by its address, and when it was made.
async function readByAddress(project, url, now) {
  const requestedAt = now();
  const { projectRepository } = require('./dispatchConsumer');
  const reading = await readChangeRequest(project, { repository: projectRepository(project), number: ownNumber(project, url), now });
  return { requestedAt, reading };
}

// ---------------------------------------------------------------------------
// The callers' three entries
// ---------------------------------------------------------------------------

// REQ-04, on a report: an agent's `completed` submission carried `reference`.
// An error is logged and never fails the report, because the next check makes
// the same decision.
async function verifyReported(project, { workItemId, reference, summary }) {
  try {
    const { normalizeReference } = require('./conflictRecovery');
    const url = normalizeReference(reference);
    if (!ownNumber(project, url) || !await canVerify(project)) return;
    const { requestedAt, reading } = await readByAddress(project, url, Date.now);
    // The reading has logged why.
    if (!reading.ok) return;
    await inTurn(project, async () => decide(project, url, reading, {
      requestedAt, report: { workItemId, summary }, rows: await listVerifyItems(project), touched: new Set(), canCreate: async () => true, now: Date.now,
    }));
  } catch (err) {
    console.error(`[verifications] ${project}: ${reference} was not decided at its report (${err.message}) — the next check tries again`);
  }
}

// Verdict Check and Rework REQ-01, at the end of a session on the item. True
// when nothing is left for the end of the turn to do: the verification has its
// verdict, or had ended before. False for every other item, and for a
// verification with no verdict, which fails or is asked again as any item is.
async function closeAtTurnEnd(taskId) {
  try {
    const full = await readFull(taskId);
    if (!full || !verificationOf(full)) return false;
    if (!isOpen(full)) return true;
    const task = await canonicalWorkItems.getA2ATask(String(taskId));
    const verdict = verdictOf(full, task);
    if (!verdict) return false;
    await close(full, verdict, task);
    await startRework(full);
    return true;
  } catch (err) {
    console.error(`[verifications] ${taskId}: its verdict could not be read at the end of its turn (${err.message}) — the next check tries again`);
    return false;
  }
}

// The rest of a verdict, without waiting for the next check, which does the same
// after an error.
async function startRework(full) {
  const { kind, deliveredId } = verificationOf(full);
  if (kind !== 'pull-request') return;
  try {
    await inTurn(full.project, () => rework.advance(full.project, { now: Date.now, only: deliveredId }));
  } catch (err) {
    console.error(`[verifications] ${full.project}: the verdict of ${full.id} was not acted on (${err.message}) — the next check tries again`);
  }
}

// One check of one project. `open` maps the URL of each open pull request to
// its reading, or is false when the source gave no whole answer to the request
// made at `requestedAt`. What needs only Core runs in either case. It never
// throws: an error in one item or pull request is logged and stops no other.
async function checkVerifications(project, { open, requestedAt, now }) {
  const attempt = async (what, run) => {
    try {
      await run();
    } catch (err) {
      console.error(`[verifications] ${project}: ${what} could not be checked (${err.message}) — the next check tries again`);
    }
  };
  await attempt('the verifications', () => inTurn(project, async () => {
    // Read before the items, for the reason stallChecks.js's checkVerifications
    // gives.
    const holds = await require('./admission').readHolds(project);
    const rows = await listVerifyItems(project);
    const touched = new Set();
    const waiting = [];
    for (const row of rows.filter(isOpen)) {
      await attempt(row.id, async () => {
        const read = await settle(project, row, touched, now);
        if (read) waiting.push(read);
      });
    }

    // Asked once in a check, and only when a pull request needs it.
    let answer = null;
    const canCreate = () => { answer = answer || canVerify(project); return answer; };
    const context = { rows, touched, canCreate, now };
    const urls = new Set(waiting.filter(({ verifies }) => verifies.kind === 'pull-request').map(({ verifies }) => verifies.url));
    for (const [url, { headCommit }] of open || []) {
      urls.delete(url);
      if (!ownNumber(project, url)) continue;
      await attempt(url, () => decide(project, url, { isOpen: true, targetsIntegration: true, headCommit }, { ...context, requestedAt }));
    }
    // REQ-05: a pull request that left the list is read by its own address
    // before anything is done.
    for (const url of open ? urls : []) {
      await attempt(url, async () => {
        const { requestedAt: at, reading } = await readByAddress(project, url, now);
        if (reading.ok) await decide(project, url, reading, { ...context, requestedAt: at });
      });
    }

    for (const read of waiting) {
      if (touched.has(String(read.full.id))) continue;
      await attempt(read.full.id, () => endWithoutVerdict(read, holds, now));
    }
    if (rows.length > 0) await attempt('the verdicts', () => rework.advance(project, { open, requestedAt, now }));
  }));
}

// What a check does for one open verification before it looks at any pull
// request. Resolves to what it read, or to null when nothing is left to do.
async function settle(project, row, touched, now) {
  const full = await readFull(row.id);
  const verifies = full && verificationOf(full);
  if (!verifies || !isOpen(full)) return null;
  const task = await canonicalWorkItems.getA2ATask(String(full.id));
  const verdict = verdictOf(full, task);
  if (verdict) {
    const admission = require('./admission');
    const flight = (await admission.readFlights(project))[String(full.id)] || null;
    if (!await require('./conflictRecovery').turnIsOpen({ full, flight }, null, now)) {
      touched.add(String(full.id));
      await close(full, verdict, task);
      return null;
    }
  }
  if (verifies.kind === 'pull-request') {
    const delivered = await readFull(verifies.deliveredId);
    if (delivered && statusOf(delivered) === 'cancelled') {
      touched.add(String(full.id));
      await moveWithComment(full, 'cancelled', `This verification is not needed any more: its delivered item ${delivered.id} is \`cancelled\`.`);
      return null;
    }
  }
  return { full, verifies, task, verdict };
}

// REQ-07: the second try of a failed verification of a pull request, and the
// time limit of every verification. A story check has no second try (Story Gate
// REQ-09).
async function endWithoutVerdict({ full, verifies, task, verdict }, holds, now) {
  if (verdict) return;
  if (statusOf(full) === 'failed') {
    if (verifies.kind === 'story') {
      await storyChecks.reportWithoutVerdict(full, verifies, { isOverTime: statusRows(full).at(-1).actor === ACTOR });
      return;
    }
    if (!hasSecondTry(full)) {
      await rework.parkWithoutVerdict(full, verifies);
      return;
    }
    console.log(`[verifications] ${full.project}: ${full.id} failed with no verdict -> ready, its second try`);
    await move(full, 'ready');
    return;
  }
  if (holds[String(full.id)] || !isOverLimit(full, task, now())) return;
  await moveWithComment(full, 'failed',
    'This verification has had neither a verdict nor a failure for 60 minutes since its newest dispatch, or since its move to `ready` when it was not dispatched. '
    + 'ScrumMaster makes no second try, because the first dispatch may still be waiting to start. A person must see why no verdict came, and can move this item to `ready` to try again.');
  if (verifies.kind === 'story') await storyChecks.reportWithoutVerdict(full, verifies, { isOverTime: true });
  else await rework.parkWithoutVerdict(full, verifies);
}

module.exports = {
  QUALITY_ENGINEER_ID,
  VERIFY_PULL_REQUEST,
  VERIFY_STORY,
  PULL_REQUEST_URL,
  isVerifyItem,
  verificationOf,
  verdictOf,
  statusOf,
  statusRows,
  begunAt,
  listVerifyItems,
  hasOpenTurn,
  readByAddress,
  verifyReported,
  closeAtTurnEnd,
  checkVerifications,
  // What storyChecks.js shares with this module.
  ACTOR,
  derivedId,
  inTurn,
  publishStep,
  CREATION_STEP,
  moveWithComment,
};
