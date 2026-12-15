'use strict';

// `run`: one scored pass over the frozen set against a deployment whose
// selection setting is already fixed. The setting is a deployment setting
// (MEMORY_SEMANTIC_SELECTION = on | off | degraded) that the live driver sets by
// restarting memory-api; this module cannot flip it, so it records the label the
// driver gives and checks the answers agree with it (a layer-off response holds
// no `semantic` object, a layer-on or degraded one does).
//
// Questions go to memory-api's route as a person would send them. Work items
// are read from Core and dispatched the way ScrumMaster dispatches them, through
// its own code, without launching an agent: issueLikeFromCanonical,
// retrieveForDispatch and the three prompt builders (REQ-13).

const fs = require('fs');
const { Session, callJson, trimUrl } = require('./http');
const { verifySet, setDigest, sha256 } = require('./digests');
const { readSet } = require('./evalset');
const scorer = require('./scorer');
const { issueLikeFromCanonical } = require('../src/dispatchConsumer');
const { retrieveForDispatch } = require('../src/dispatchContext');
const { buildTaskPrompt, buildUnblockPrompt, buildRetryPrompt } = require('../src/prompt');
const canonicalWorkItems = require('../src/canonicalWorkItems');

const RUN_FORMAT = 'semantic-evaluation-run/1';
const LABELS = ['on', 'off', 'degraded'];
const RETRIEVAL_LIMIT = 10;

// ScrumMaster's builders take an agent only to print its name and definition
// path; the harness launches none.
const STUB_AGENT = { displayName: 'evaluation agent', definitionPath: 'none (evaluation run, no agent launched)' };
const STUB_TASK = { id: 'evaluation-task' };
const STUB_MESSAGE = { id: 'evaluation-message' };

function slimPassage(p) {
  const out = { unitId: p.unitId, rank: p.rank, class: p.class, scope: p.scope, reference: p.reference };
  if (p.selectedBy !== undefined) out.selectedBy = p.selectedBy;
  return out;
}

async function ask(session, memoryUrl, question, timeoutMs) {
  const body = await callJson(session, 'POST', `${memoryUrl}/retrieve`, { body: { question, limit: RETRIEVAL_LIMIT }, timeoutMs });
  if (!body || !Array.isArray(body.passages)) throw new Error(`memory-api answered "${question}" with no passages list`);
  return body;
}

function prompts(issue, retrieved) {
  return [
    ['task', buildTaskPrompt(issue, STUB_AGENT, { task: STUB_TASK, message: STUB_MESSAGE, retrieved })],
    ['unblock', buildUnblockPrompt(issue, STUB_AGENT, STUB_TASK, STUB_MESSAGE, null, retrieved)],
    ['retry', buildRetryPrompt(issue, STUB_AGENT, { kind: 'human_rework' }, STUB_TASK, STUB_MESSAGE, retrieved)],
  ];
}

// Every answer must agree with the label: the layer's own output is the only
// evidence of which setting the deployment ran under.
function checkLayer(label, answers) {
  const withSemantic = answers.filter(a => a.semantic).length;
  if (label === 'off' && withSemantic > 0) {
    throw new Error(`the run is labelled off, but ${withSemantic} of ${answers.length} responses carry a semantic object: the layer was not off`);
  }
  if (label !== 'off' && withSemantic < answers.length) {
    throw new Error(`the run is labelled ${label}, but ${answers.length - withSemantic} of ${answers.length} responses carry no semantic object: the layer was off`);
  }
}

async function runSet({ setDir, mapFile, label, memoryUrl, coreUrl, krSetFile, deployment, commit, timeoutMs = 60000 }) {
  if (!LABELS.includes(label)) throw new Error(`--label is one of ${LABELS.join(', ')}`);
  const digests = verifySet(setDir); // refuses before anything is asked
  const set = readSet(setDir);
  const mapText = fs.readFileSync(mapFile, 'utf8');
  const ids = JSON.parse(mapText);
  memoryUrl = trimUrl(memoryUrl);
  coreUrl = trimUrl(coreUrl);
  const session = new Session();

  const questionAnswers = [];
  for (const item of set.items.filter(i => i.kind === 'question')) {
    const body = await ask(session, memoryUrl, item.text, timeoutMs);
    questionAnswers.push({
      key: item.key, queryId: body.queryId, incomplete: !!body.incomplete, semantic: body.semantic || null,
      passages: body.passages.slice(0, RETRIEVAL_LIMIT).map(slimPassage),
    });
  }

  // ScrumMaster's own modules read their addresses from the environment.
  process.env.MEMORY_API_URL = memoryUrl;
  process.env.WORKITEM_SERVICE_URL = coreUrl;
  const workItems = [];
  const promptTexts = [];
  const failures = [];
  for (const item of set.items.filter(i => i.kind === 'work_item')) {
    const id = ids.records[item.work_item];
    const full = await canonicalWorkItems.getWorkItem(id, { full: true });
    if (!full) throw new Error(`Core holds no work item ${id} (${item.work_item}); load the set first`);
    const issue = issueLikeFromCanonical(full, null);
    const { retrieved, record } = await retrieveForDispatch(issue);
    if (!['placed', 'empty'].includes(record.status)) failures.push({ workItem: item.key, status: record.status, reason: record.reason });
    const rendered = prompts(issue, retrieved);
    for (const [name, text] of rendered) promptTexts.push({ key: item.key, prompt: name, text });
    workItems.push({
      key: item.key, id, status: record.status, queryId: record.queryId === undefined ? null : record.queryId,
      incomplete: !!record.incomplete, incompleteReasons: record.incompleteReasons || [],
      placed: retrieved ? retrieved.passages.map(slimPassage) : [], omittedCount: record.omittedCount || 0,
      promptChars: Object.fromEntries(rendered.map(([name, text]) => [name, text.length])),
    });
  }

  checkLayer(label, questionAnswers);

  const retrievals = questionAnswers.map(a => ({ key: a.key, passages: a.passages }));
  const promptsPlaced = workItems.map(w => ({ key: w.key, placed: w.placed }));
  const retrieval = scorer.retrievalRecall(set.items, retrievals, ids, set.recordsByKey);
  const prompt = scorer.promptRecall(set.items, promptsPlaced, ids, set.recordsByKey);
  const abstained = scorer.abstention(set.items, retrievals);

  let knowledgeRetrieval = null;
  if (krSetFile) {
    const krSet = JSON.parse(fs.readFileSync(krSetFile, 'utf8'));
    const answers = [];
    for (const q of krSet.questions) {
      const body = await ask(session, memoryUrl, q.text, timeoutMs);
      answers.push({ text: q.text, semantic: body.semantic || null, passages: body.passages });
    }
    checkLayer(label, answers);
    knowledgeRetrieval = scorer.knowledgeRetrieval(krSet, answers);
  }

  return {
    format: RUN_FORMAT, label, deployment: deployment || null, commit: commit || null,
    recordedAt: new Date().toISOString(),
    set: { digest: setDigest(digests), files: Object.keys(digests).length },
    mapDigest: sha256(mapText),
    measures: {
      retrievalRecallAt10: retrieval.score, promptRecall: prompt.score, abstention: abstained.score,
    },
    detail: { retrieval: retrieval.items, prompt: prompt.items, abstention: abstained },
    knowledgeRetrieval,
    claimViolations: scorer.claimViolations(set.assertions, promptTexts),
    failures,
    questions: questionAnswers,
    workItems,
  };
}

module.exports = { runSet, RUN_FORMAT, LABELS };
