'use strict';

// A session that ended without reporting (Delivery Monitoring REQ-04, REQ-05):
// what a session submitted, whether its report ends a silent one, and what then
// happens to the item. The first silent session is dispatched again, once. The
// second one asks a person.
//
// The mark, the verdicts and the latest dispatch are fields of the item's
// flight record, which admission.js describes. Each write here is one section
// of the project's admission queue. gateway.js calls this module, and never
// from inside a section, because the queue is not re-entrant.

const redis = require('./redis');
const canonicalWorkItems = require('./canonicalWorkItems');
const admission = require('./admission');

// How many judged reports a flight record keeps. The gateway stream delivers a
// report again within a few attempts, long before 20 later sessions have ended.
const REPORTS_KEPT = 20;

const rePromptId = reportId => `re-prompt:${reportId}`;

// ---------------------------------------------------------------------------
// The mark and the verdict
// ---------------------------------------------------------------------------

// An agent's message for the item is being handled. Called before the message
// is accepted or refused, because a refused submission is still a submission.
function markSubmitted(project, workItemId) {
  const id = String(workItemId);
  return admission.inProjectQueue(project, async () => {
    const flights = await admission.readFlights(project);
    if (!flights[id] || flights[id].submitted) return;
    flights[id].submitted = true;
    await admission.writeFlights(project, flights);
  });
}

// Whether a report is for this dispatch: the dispatch's publish record holds
// the id of the envelope that the report answers.
async function isReportFor(dispatchId, envelope) {
  if (!envelope.correlationId) return false;
  return await redis.getClient().get(admission.publishClaim(dispatchId)) === envelope.correlationId;
}

// Judge a report of any outcome, once, and clear the mark. Returns the verdict
// `silent`, and `repeated` when the report was judged before: it then keeps its
// first verdict, and the mark is a later session's and stays.
function judgeReport(project, envelope) {
  const id = String(envelope.taskId);
  return admission.inProjectQueue(project, async () => {
    const flights = await admission.readFlights(project);
    const flight = flights[id];
    if (!flight) return { silent: false, repeated: false };
    const reports = flight.reports || [];
    const known = reports.find(report => report.id === envelope.messageId);
    if (known) return { silent: known.silent, repeated: true };

    const silent = envelope.payload?.status === 'completed'
      && !flight.submitted
      && Boolean(flight.latestDispatch)
      && await isReportFor(flight.latestDispatch.dispatchId, envelope);
    delete flight.submitted;
    flight.reports = [...reports, { id: envelope.messageId, silent }].slice(-REPORTS_KEPT);
    await admission.writeFlights(project, flights);
    return { silent, repeated: false };
  });
}

// ---------------------------------------------------------------------------
// The conditions
// ---------------------------------------------------------------------------

const NOT_WAITING_FOR_AN_AGENT = ['done', 'cancelled', 'failed', 'needs-clarification'];

// Whether the item was moved, since its latest dispatch, in a way that
// dispatches it. The gate's own move of an item from `in-review` is the row
// right after the one the flight began at. Every row is read, because a
// person's move can be followed by another row.
function hasDispatchingMove(full, flight) {
  const rows = (full.history || []).filter(row => row.field === 'status');
  return rows.some((row, i) => {
    if (!(Date.parse(row.occurred_at) > Date.parse(flight.latestDispatch.at))) return false;
    if (row.new_value === 'ready') return true;
    if (row.old_value !== 'in-review' || row.new_value !== 'in-progress') return false;
    return !(flight.fromReview && i > 0 && String(rows[i - 1].id) === flight.statusRowId);
  });
}

// REQ-04's four conditions, on an item, a flight and a hold that were read in
// the caller's queue section. `dispatchIds` are the ended dispatch and, for a
// re-prompt, the re-prompt itself: the latest dispatch must be one of them, and
// a hold of any other dispatch is that dispatch's to finish.
function isWanted(full, flight, held, dispatchIds) {
  return Boolean(full && flight && flight.latestDispatch)
    && dispatchIds.includes(flight.latestDispatch.dispatchId)
    && Boolean(full.assignee_agent_id)
    && !NOT_WAITING_FOR_AN_AGENT.includes(full.status)
    && !NOT_WAITING_FOR_AN_AGENT.includes(admission.baselineStatus(full))
    && !hasDispatchingMove(full, flight)
    && !(held && !dispatchIds.includes(held.dispatchId));
}

// ---------------------------------------------------------------------------
// After a silent session
// ---------------------------------------------------------------------------

// What a report with the verdict `silent` leads to. A repeat of the report
// comes here again and does what is still missing. The latest dispatch says
// which case it is:
//
//  - this report's own re-prompt, which was admitted before: run it again;
//  - the session's own dispatch: dispatch the item again, or ask a person when
//    that dispatch was a re-prompt already;
//  - any other: a later dispatch has the item, and nothing is left to do.
async function answerSilentSession(project, envelope) {
  const id = String(envelope.taskId);
  const dispatchId = rePromptId(envelope.messageId);
  const flight = (await admission.readFlights(project))[id];
  const latest = flight && flight.latestDispatch;
  if (!latest) return;

  let { evidence } = latest;
  if (latest.dispatchId !== dispatchId) {
    if (!(await isReportFor(latest.dispatchId, envelope))) return;
    if (latest.path === admission.PATHS.RE_PROMPT) {
      // As the gate does before a re-prompt: a hold that its item has left
      // sends nothing, so it is no reason not to ask.
      const item = await canonicalWorkItems.getWorkItem(id, { full: true });
      if (item) await admission.settleOldHold(item, latest);
      await askPerson(project, envelope, latest.dispatchId);
      return;
    }
    evidence = { kind: 're_prompt', endedDispatchId: latest.dispatchId, path: latest.path, evidence: latest.evidence };
  }

  // Sent already, or held, and then its offers finish it.
  if (await admission.wasSent(dispatchId)) return;
  const held = (await admission.readHolds(project))[id];
  if (held && held.dispatchId === dispatchId) return;

  const full = await canonicalWorkItems.getWorkItem(id, { full: true });
  if (!full) return;
  console.log(`[reprompt] ${id}: the session of ${evidence.endedDispatchId} ended without reporting anything`);
  // Required here, because dispatchConsumer.js reaches this module again
  // through gateway.js.
  await require('./dispatchConsumer').dispatchRePrompt(full, dispatchId, evidence);
}

// REQ-05: the re-prompted session was silent too. The comment comes first, and
// both writes are keyed to the report, so a stop between them leaves an item
// that the report's next delivery moves.
function askPerson(project, envelope, endedDispatchId) {
  const id = String(envelope.taskId);
  const key = `silent-twice:${envelope.messageId}`;
  return admission.inProjectQueue(project, async () => {
    const full = await canonicalWorkItems.getWorkItem(id, { full: true });
    const flight = (await admission.readFlights(project))[id];
    const held = (await admission.readHolds(project))[id];
    if (!isWanted(full, flight, held, [endedDispatchId])) return;
    console.log(`[reprompt] ${id}: a second session ended without reporting anything — asking a person`);
    await canonicalWorkItems.publishCommand(project, {
      command: 'appendComment',
      actor: 'system',
      workItemId: id,
      author: 'system',
      body: '[system] A person must decide: two sessions in a row ended without reporting anything.\n'
        + 'Read what the sessions did, and then move this item to `ready` to dispatch it again.\n'
        + `Ticket: ${id}`,
      sourceMessageId: key,
    });
    await canonicalWorkItems.publishCommand(project, {
      command: 'transitionStatus', actor: 'system', workItemId: id, status: 'needs-clarification',
    }, { dedupeKey: key });
  });
}

module.exports = {
  markSubmitted,
  judgeReport,
  isWanted,
  answerSilentSession,
};
