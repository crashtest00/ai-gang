'use strict';

// Story Gate REQ-03 and REQ-06 to REQ-09: the check of a finished story on
// Beta, and what becomes of a check that does not pass.
//
// Core decides that a check is due and writes `work_item.story_check_due`. It
// also moves the story when its check passes. This module creates the check,
// and turns a `fail` into one fix subtask, or parks the story.
//
// NO RECORD IS KEPT, as in verifications.js, which ends each check and calls
// this module there. The check's id is the event's, the fix subtask's id
// derives from the check's, and Core's items say which steps are done.
//
// verifications.js and admission.js are required where they are used, because
// each of them reaches this module.

const canonicalWorkItems = require('./canonicalWorkItems');
const registry = require('./registry');
const { criteriaOf } = require('./criteria');
const { pathsOverlap } = require('./writeSets');
const { oneLine } = require('./prompt');
const { keyOf, reportOf, entryLines, quoted, isExternal } = require('./rework');

// REQ-08: a story gets this many fix subtasks, whatever became of them.
const MAX_FIXES = 2;

const readFull = id => canonicalWorkItems.getWorkItem(String(id), { full: true });
const named = item => `${item.id} (${oneLine(item.display_name)})`;

// ---------------------------------------------------------------------------
// The checks of a story
// ---------------------------------------------------------------------------

// REQ-02: a story that still waits for its check.
function isOpenStory(full) {
  const { QUALITY_ENGINEER_ID, statusOf } = require('./verifications');
  return full.type === 'story' && full.assignee_agent_id !== QUALITY_ENGINEER_ID
    && !['in-review', 'done', 'cancelled', 'failed'].includes(statusOf(full));
}

// Whether this module created the item. A person can write the same summary,
// and that item checks no delivery.
function isOwn(full) {
  const { ACTOR, statusRows } = require('./verifications');
  const [created] = statusRows(full);
  return Boolean(created) && !created.old_value && created.actor === ACTOR;
}

// The time of the event that made the check due. It orders a story's checks,
// because the time of their creation is that of the event's handling.
function dueAt(check) {
  const line = /^Delivered: (\S+)$/m.exec(String(check.description || ''));
  return Date.parse(line ? line[1] : check.created_at);
}

// Every check that this module created for the story, in full, at any status.
async function readChecks(project, storyId) {
  const { VERIFY_STORY, listVerifyItems } = require('./verifications');
  const checks = [];
  for (const row of await listVerifyItems(project)) {
    const summary = VERIFY_STORY.exec(String(row.display_name).trim());
    if (!summary || summary[1] !== String(storyId)) continue;
    const full = await readFull(row.id);
    if (full && isOwn(full)) checks.push(full);
  }
  return checks;
}

async function readChildren(storyId) {
  const children = [];
  for (const row of await canonicalWorkItems.listChildren(storyId)) {
    const full = await readFull(row.id);
    if (full) children.push(full);
  }
  return children;
}

// The time of an item's newest move to `done`, or null while it is not done.
function doneAt(full) {
  const { statusOf, statusRows } = require('./verifications');
  const rows = statusRows(full);
  const row = rows.filter(({ new_value: value }) => value === 'done').at(-1) || (statusOf(full) === 'done' ? rows.at(-1) : null);
  return row ? Date.parse(row.occurred_at) : null;
}

// ---------------------------------------------------------------------------
// REQ-03: a check is due
// ---------------------------------------------------------------------------

// An error raises, so that the event is delivered again and the check is
// completed from the first step that Core does not show.
function startCheck(project, { workItemId, checkId }, eventAt) {
  const { inTurn } = require('./verifications');
  return inTurn(project, async () => {
    const story = await readFull(workItemId);
    if (!story || !isOpenStory(story) || await isExternal(story.project)) return;

    const { statusOf, moveWithComment } = require('./verifications');
    const others = (await readChecks(story.project, story.id)).filter(check => String(check.id) !== String(checkId));
    // The event of an older delivery, handled late.
    if (others.some(check => dueAt(check) > Date.parse(eventAt))) return;
    const existing = await readFull(checkId);
    if (existing && statusOf(existing) !== 'proposed') return;
    for (const check of others.filter(other => !['done', 'cancelled'].includes(statusOf(other)))) {
      await moveWithComment(check, 'cancelled', `This check is superseded: its story ${story.id} has a newer delivery, which the check ${checkId} judges.`);
    }
    await completeCheck(story, checkId, existing, eventAt);
  });
}

// Create, link, ready. The link comes before `ready`, because it exempts the
// check from the hold of a repair in flight.
async function completeCheck(story, id, existing, eventAt) {
  const { QUALITY_ENGINEER_ID, publishStep, CREATION_STEP } = require('./verifications');
  const item = { id, project: story.project };
  if (!existing) {
    await publishStep(item, 'create', {
      command: 'create',
      input: {
        id, project: story.project, type: 'story', status: 'proposed',
        displayName: `Verify story: ${story.id}`,
        description: [`Story: ${named(story)}`, '', `Delivered: ${new Date(eventAt).toISOString()}`].join('\n'),
        assigneeAgentId: QUALITY_ENGINEER_ID,
        storyDetail: {
          acceptanceCriteria: criteriaOf(story),
          behavior: 'The application that runs on Beta does what its story asks for. Every acceptance criterion below holds there.',
          constraints: 'Judge what Beta runs, and change nothing in the repository.',
          edgeCases: 'None beyond the acceptance criteria.',
          outOfScope: 'Everything that the acceptance criteria do not name.',
        },
      },
    }, CREATION_STEP);
  }
  await publishLinkAndReady(item, existing, { to: story.id, linkType: 'verifies' });
  console.log(`[storyChecks] ${story.project}: ${id} checks story ${story.id}`);
}

// The last steps of an item that this module creates at `proposed`. `between`
// is what must stand before the item is dispatched.
async function publishLinkAndReady(item, existing, { to, linkType, between = async () => {} }) {
  const { publishStep, CREATION_STEP } = require('./verifications');
  const isLinked = existing && (existing.links || []).some(link => link.link_type === linkType && String(link.to_work_item_id) === String(to));
  if (!isLinked) {
    await publishStep(item, 'link', { command: 'createLink', fromWorkItemId: item.id, toWorkItemId: String(to), linkType }, CREATION_STEP);
  }
  await between();
  await publishStep(item, 'ready', { command: 'transitionStatus', workItemId: item.id, status: 'ready', expectedStatus: 'proposed' }, CREATION_STEP);
}

// ---------------------------------------------------------------------------
// REQ-06 to REQ-08: the verdict `fail`
// ---------------------------------------------------------------------------

// Called before the check is `done`, so a stop here has it called again.
async function actOnVerdict(check, { storyId }, verdict, task) {
  if (verdict !== 'fail' || !isOwn(check)) return;
  const story = await readFull(storyId);
  if (!story || !isOpenStory(story) || await isExternal(story.project)) return;

  const { derivedId, statusOf } = require('./verifications');
  const checks = await readChecks(story.project, story.id);
  const children = await readChildren(story.id);
  // Only the check of the newest delivery counts.
  if (checks.some(other => dueAt(other) > dueAt(check)) || children.some(child => doneAt(child) > dueAt(check))) return;

  const fixId = derivedId(`story-fix\n${check.id}`);
  const existing = await readFull(fixId);
  if (existing && statusOf(existing) !== 'proposed') return;
  const report = reportOf(task);
  if (existing) {
    await completeFix(story, check, report, { id: fixId, existing });
    return;
  }

  const checkIds = new Set(checks.map(({ id }) => String(id)));
  const fixes = children.filter(child => (child.links || []).some(link => link.link_type === 'fixes'
    && String(link.from_work_item_id) === String(child.id) && checkIds.has(String(link.to_work_item_id))));
  const failures = report.filter(entry => entry.verdict === 'fail');
  const criteria = failedCriteria(check, failures);
  const agentId = agentFor(story, children, failures);
  let reason = null;
  if (fixes.length >= MAX_FIXES) reason = `The story check ${check.id} failed, and the story has had ${fixes.length} fix subtasks already.`;
  else if (criteria.length === 0) reason = `The story check ${check.id} failed, but its report names no failed criterion of the story, so ScrumMaster cannot say what to fix.`;
  else if (!agentId) reason = `The story check ${check.id} failed, and no agent can be given the fix: ${children.length > 0
    ? 'no finished subtask has both a pull request and an agent that the project may assign'
    : 'the story has no agent that the project may assign'}.`;
  if (reason) await park(story, check, reason, { checks, fixes });
  else await completeFix(story, check, report, { id: fixId, existing: null, agentId, criteria });
}

// A criterion as `qe-report` compares it: a list marker is not part of it.
const criterionText = line => String(line ?? '').trim().replace(/^(?:[-*]|\d+\.)(?:\s+|$)/, '').trim();

// The lines of the story's criteria that the report judged `fail`, in the
// story's order. A line without a list marker gets one, because a subtask's
// criteria are a list.
function failedCriteria(check, failures) {
  const failed = new Set(failures.map(({ criterion }) => criterionText(criterion)).filter(Boolean));
  const lines = [];
  for (const line of String(criteriaOf(check) || '').split(/\r?\n/)) {
    const text = criterionText(line);
    if (!failed.delete(text)) continue;
    lines.push(text === line.trim() ? `- ${text}` : line);
  }
  return lines;
}

// The distinct file paths that a proof names, each without its line number. An
// address, an absolute path and a pattern name no file of the repository.
function pathsIn(proof) {
  return String(proof ?? '').split(/[\s"'`()[\]{}<>,;|=]+/)
    .map(token => token.replace(/^\.\//, '').replace(/[.:!?]+$/, '').replace(/(?::\d+(?:-\d+)?)+$/, ''))
    .filter(token => (token.includes('/') || /\.[A-Za-z]\w*$/.test(token)) && !/^\/|:\/\/|\*|(?:^|\/)\.\.(?:\/|$)/.test(token));
}

// REQ-07: the agent that fixes the failing criteria, or null.
function agentFor(story, children, failures) {
  const assignable = new Set(registry.getEffectiveAgents(story.project).map(agent => agent.id));
  if (children.length === 0) return assignable.has(story.assignee_agent_id) ? story.assignee_agent_id : null;

  const { statusOf } = require('./verifications');
  const paths = [...new Set(failures.flatMap(({ proof }) => pathsIn(proof)))];
  const countOf = child => {
    const declared = (child.writes_files || []).filter(entry => typeof entry === 'string' && entry.trim());
    return paths.filter(path => declared.some(entry => pathsOverlap(entry, path))).length;
  };
  const [first] = children
    .filter(child => statusOf(child) === 'done' && assignable.has(child.assignee_agent_id)
      && (child.artifacts || []).some(artifact => artifact.artifact_type === 'pull_request'))
    .map(child => ({ agentId: child.assignee_agent_id, count: countOf(child), at: doneAt(child) }))
    .sort((a, b) => b.count - a.count || b.at - a.at);
  return first ? first.agentId : null;
}

// Create, link, the report, ready. The agent's first prompt then holds the
// report.
async function completeFix(story, check, report, { id, existing, agentId, criteria }) {
  const { publishStep, CREATION_STEP } = require('./verifications');
  const item = { id, project: story.project };
  if (!existing) {
    await publishStep(item, 'create', {
      command: 'create',
      input: {
        id, project: story.project, type: 'task', status: 'proposed', parentId: String(story.id),
        displayName: `Fix story check: ${oneLine(story.display_name)}`,
        description: [
          `Story: ${named(story)}`, `Story check: ${check.id}`, '',
          'The story check judged the application that runs on Beta. It failed the criteria below. The first comment on this item holds its report.', '',
          '## Acceptance Criteria', '', ...criteria,
        ].join('\n'),
        assigneeAgentId: agentId,
      },
    }, CREATION_STEP);
    console.log(`[storyChecks] ${story.project}: ${id} fixes what ${check.id} found on story ${story.id}, by ${agentId}`);
  }
  await publishLinkAndReady(item, existing, {
    to: check.id,
    linkType: 'fixes',
    between: () => comment(item, `story-check:${check.id}:report`, [
      `The story check ${check.id} failed the story ${story.id}. Its report:`,
      ...(report.length > 0 ? report.flatMap(entryLines) : ['No report was recorded with the verdict.']),
    ]),
  });
}

function comment({ id, project }, sourceMessageId, lines) {
  const { ACTOR } = require('./verifications');
  return canonicalWorkItems.publishCommand(project, {
    command: 'appendComment', actor: ACTOR, workItemId: String(id), author: 'system',
    body: `[system] ${lines.join('\n')}\nTicket: ${id}`, sourceMessageId,
  }, { dedupeKey: `${sourceMessageId}:comment` });
}

// REQ-08. The story keeps its status. A check that a person ran again has a new
// key, and is not parked for again while its marker stands.
async function park(story, check, reason, { checks, fixes }) {
  const { ACTOR } = require('./verifications');
  const row = (await canonicalWorkItems.listParkedItems(story.project)).find(({ workItemId }) => String(workItemId) === String(story.id));
  if (row && row.parked && row.parked.cause === 'story-check' && String(row.parked.verificationId) === String(check.id)) return;

  const listed = items => (items.length > 0 ? items.map(({ id }) => id).join(', ') : 'none');
  const causeKey = `story-check:${keyOf(check)}`;
  console.log(`[storyChecks] ${story.project}: story ${story.id} is parked (${causeKey}): ${reason}`);
  await canonicalWorkItems.publishCommand(story.project, {
    command: 'park', actor: ACTOR, workItemId: String(story.id), cause: 'story-check', causeKey, reason, verificationId: String(check.id),
    comment: [
      `[system] ${reason} The story is parked, and ScrumMaster starts no fix by itself.`,
      `Story checks: ${listed(checks)}`,
      `Fix subtasks: ${listed(fixes)}`,
      'To continue, add a subtask to the story, which starts a new check when it is delivered. Or move the story by hand to `in-review`, then accept it in the acceptance view on its card. That overrides the check. Or cancel the story.',
      `Ticket: ${story.id}`,
    ].join('\n'),
  }, { dedupeKey: `park:${story.id}:${causeKey}` });
}

// ---------------------------------------------------------------------------
// REQ-09: a check that ended without a verdict
// ---------------------------------------------------------------------------

// The dispatches this process has reported. Core knows them all by their
// message ids, so this only spares each check of the project the command.
const reported = new Set();

// The reason that gateway.js gave on the check when its last turn failed, and
// the diagnostic that it gave below the reason (null when it gave none). Null
// when no turn failed.
function failureReason(check) {
  const { statusRows } = require('./verifications');
  const ready = statusRows(check).filter(({ new_value: value }) => value === 'ready').at(-1);
  const since = ready ? Date.parse(ready.occurred_at) : 0;
  for (const { body } of (check.comments || []).filter(({ created_at: at }) => Date.parse(at) > since).reverse()) {
    const failure = /^\[[^\]\n]*\] Execution failed for this task[^\n]*\n\nReason: ([\s\S]*?)(?:\n\nDiagnostic: ([\s\S]*?))?\nTicket: /.exec(body || '');
    if (failure) return { reason: failure[1], diagnostic: failure[2] === undefined || failure[2] === '' ? null : failure[2] };
  }
  return null;
}

// Called for as long as the check is `failed`. A failed dispatch says nothing
// about the story, so it is not counted and nothing else is changed.
async function reportWithoutVerdict(check, { storyId }, { isOverTime }) {
  const key = keyOf(check);
  if (reported.has(key)) return;
  const story = await readFull(storyId);
  if (!story || !isOpenStory(story) || await isExternal(story.project)) return;
  const failure = isOverTime ? null : failureReason(check);
  await comment(story, `story-check:${key}:no-verdict`, [
    `The story check ${check.id} ended without a verdict${failure === null ? `: ${isOverTime ? 'it had neither a verdict nor a failure for 60 minutes' : 'its turn failed'}.` : '. The reason of the failed turn:'}`,
    ...(failure === null ? [] : quoted(failure.reason)),
    ...(failure === null || failure.diagnostic === null ? [] : ['Its diagnostic:', ...quoted(failure.diagnostic)]),
    'The story keeps its status. To run the check again, move it to `ready`. Or move the story by hand to `in-review`, then accept it in the acceptance view on its card. That overrides the check.',
  ]);
  reported.add(key);
}

module.exports = { startCheck, actOnVerdict, reportWithoutVerdict };
