'use strict';

// `run` end to end against stub memory-api and Core servers: questions through
// the retrieval route, work items through ScrumMaster's own dispatch code
// (issueLikeFromCanonical, retrieveForDispatch and the three prompt builders),
// scored on the real, frozen set with passages of known coverage.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runSet } = require('../evaluation/run');
const { compareRuns, ComparisonRefusal } = require('../evaluation/report');
const { SET_DIR, startServer, json, fakeMap, passageCovering, noise } = require('./semantic-evaluation-support.test.js');

const { set, map } = fakeMap();
let tmp;
let mapFile;
let core;
const servers = [];

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evalrun-'));
  mapFile = path.join(tmp, 'map.json');
  fs.writeFileSync(mapFile, JSON.stringify(map));
  const byId = new Map(set.items.filter(i => i.kind === 'work_item').map(i => [map.records[i.work_item], set.recordsByKey.get(i.work_item)]));
  core = await startServer((req, body, res) => {
    const id = req.url.split('/')[2].split('?')[0];
    const record = byId.get(id);
    if (!record) return json(res, 404, { error: 'not found' });
    return json(res, 200, {
      id, project: 'evalset', type: 'story', display_name: record.display_name, description: record.description,
      status: 'proposed', assignee_agent_id: null, parent_id: null, external_key: null,
      storyDetail: { acceptance_criteria: record.acceptance_criteria }, comments: [], artifacts: [], history: [],
      specification_link: { artifact_id: map.documents[record.specification.document], requirement_id: record.specification.requirement },
      artifact_links: [],
    });
  });
});

after(async () => {
  for (const server of servers) await server.close();
  await core.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const questions = set.items.filter(i => i.kind === 'question');
const workItems = set.items.filter(i => i.kind === 'work_item');
const itemFor = text => questions.find(q => q.text === text)
  || workItems.find(w => text.startsWith(set.recordsByKey.get(w.work_item).display_name));

// A memory-api whose passages cover `cover(item)` of each item's judged
// locations, with the layer's `semantic` object present or absent.
async function memory({ layer, cover, decorate = list => list, status = 200 }) {
  const server = await startServer((req, body, res) => {
    const request = JSON.parse(body.toString());
    if (status !== 200) return json(res, status, { error: 'down' });
    const item = itemFor(request.question);
    const covered = item ? item.relevant.slice(0, cover(item)) : [];
    const passages = decorate(covered.map((loc, i) => passageCovering(set, map, loc, i + 1)), item, request);
    const answer = { question: request.question, passages, withheld: [], incomplete: false, incompleteReasons: [], notice: 'n', queryId: 7 };
    if (layer) answer.semantic = { used: true, seeds: [], unresolvedSeeds: [], queryRecords: [] };
    return json(res, 200, answer);
  });
  servers.push(server);
  return server;
}

const all = item => item.relevant.length;
const firstOnly = item => Math.min(1, item.relevant.length);

function options(mem, label, extra = {}) {
  return { setDir: SET_DIR, mapFile, label, memoryUrl: mem.url, coreUrl: core.url, deployment: 'test', commit: 'abc', ...extra };
}

test('a layer-on run covers every judged location; its measures are the known answers', async () => {
  const mem = await memory({ layer: true, cover: all });
  const result = await runSet(options(mem, 'on'));
  assert.equal(result.measures.retrievalRecallAt10, 1);
  assert.equal(result.measures.promptRecall, 1);
  assert.equal(result.measures.abstention, 1, 'no-answer questions get no passage');
  assert.equal(result.questions.length, questions.length);
  assert.equal(result.workItems.length, workItems.length);
  assert.equal(result.claimViolations.length, 0);
  assert.equal(result.failures.length, 0);
  assert.equal(result.format, 'semantic-evaluation-run/1');
  assert.match(result.set.digest, /^[0-9a-f]{64}$/);
  assert.ok(result.questions.every(q => q.semantic && q.semantic.used === true));
});

test('the work items go through ScrumMaster\'s own retrieval and all three prompt builders', async () => {
  const mem = await memory({ layer: true, cover: all });
  const result = await runSet(options(mem, 'on'));
  const asked = mem.seen.filter(r => r.method === 'POST').map(r => JSON.parse(r.body));
  const first = set.recordsByKey.get(workItems[0].work_item);
  const dispatchQuestion = asked.find(r => r.question.startsWith(first.display_name));
  assert.ok(dispatchQuestion, 'retrieveForDispatch sent the question buildQuery derives from the work item');
  assert.equal(dispatchQuestion.limit, 20, 'dispatch\'s own request limit, not the question measure\'s 10');
  assert.ok(dispatchQuestion.question.includes(`specification ${map.documents[first.specification.document]} ${first.specification.requirement}`));
  const w = result.workItems[0];
  assert.equal(w.status, 'placed');
  assert.deepEqual(Object.keys(w.promptChars).sort(), ['retry', 'task', 'unblock']);
  assert.ok(Object.values(w.promptChars).every(n => n > 0));
  assert.equal(w.placed.length, workItems[0].relevant.length);
});

test('a passage the 6,000-character bound leaves out is not in the prompt, so it does not count toward prompt recall', async () => {
  const target = workItems[0];
  assert.ok(target.relevant.length >= 2);
  const mem = await memory({
    layer: true, cover: all,
    decorate: (list, item) => {
      if (!item || item.key !== target.key) return list;
      list[0].text = 'x'.repeat(7000); // alone it exceeds the section bound
      return list;
    },
  });
  const result = await runSet(options(mem, 'on'));
  const w = result.workItems.find(x => x.key === target.key);
  assert.equal(w.placed.length, target.relevant.length - 1);
  assert.equal(w.omittedCount, 1);
  const detail = result.detail.prompt.find(x => x.key === target.key);
  assert.equal(detail.covered, target.relevant.length - 1);
  assert.ok(result.measures.promptRecall < 1);
  assert.equal(result.measures.retrievalRecallAt10, 1, 'the retrieval measure counts the first ten passages, not the prompt');
});

test('layer on beats layer off on both measures; a degraded run does not, and fails condition 1', async () => {
  const kr = JSON.parse(JSON.stringify({
    questions: [{ text: 'kr question?', relevant: ['p1'] }, { text: 'kr none?', relevant: [] }],
    passages: [{ id: 'p1', class: 'specification', text: 'the kr passage' }],
  }));
  const krFile = path.join(tmp, 'kr.json');
  fs.writeFileSync(krFile, JSON.stringify(kr));
  const krPassage = () => ({ ...noise(1, 'the kr passage') });
  const krAnswer = (l, item, request) => (item ? l : (request.question === 'kr none?' ? [] : [krPassage()]));

  const onMem = await memory({ layer: true, cover: all, decorate: krAnswer });
  const offMem = await memory({ layer: false, cover: firstOnly, decorate: krAnswer });
  const degradedMem = await memory({ layer: true, cover: () => 0, decorate: (l, item, request) => (item ? [noise(1), noise(2)] : krAnswer(l, item, request)) });
  const onRun = await runSet(options(onMem, 'on', { krSetFile: krFile }));
  const offRun = await runSet(options(offMem, 'off', { krSetFile: krFile }));
  const degradedRun = await runSet(options(degradedMem, 'degraded', { krSetFile: krFile }));

  // Off covers the first judged location of each item: 1 / (number judged), averaged.
  const expected = items => items.filter(i => i.relevant.length).reduce((s, i) => s + 1 / i.relevant.length, 0)
    / items.filter(i => i.relevant.length).length;
  assert.ok(Math.abs(offRun.measures.retrievalRecallAt10 - expected(questions)) < 1e-12);
  assert.ok(Math.abs(offRun.measures.promptRecall - expected(workItems)) < 1e-12);
  assert.ok(offRun.measures.retrievalRecallAt10 < 1 && offRun.measures.promptRecall < 1);
  assert.equal(onRun.knowledgeRetrieval.hitAt3, 1);
  assert.equal(offRun.knowledgeRetrieval.abstention, 1, 'the kr measure is taken on the off run too, for the record');

  const comparison = compareRuns(onRun, offRun);
  assert.deepEqual(comparison.conditions.map(c => c.passed), [true, true, true, true], JSON.stringify(comparison.conditions));
  assert.equal(comparison.ok, true);

  assert.equal(degradedRun.measures.retrievalRecallAt10, 0);
  assert.equal(degradedRun.measures.promptRecall, 0);
  const degraded = compareRuns(degradedRun, offRun);
  assert.equal(degraded.conditions[0].passed, false, 'the degraded run must fail condition 1');
  assert.equal(degraded.ok, true);
});

test('a prompt that holds the claim text of a rejected or open assertion is found, through the real builders', async () => {
  const rejected = set.assertions.find(a => a.state === 'rejected');
  const open = set.assertions.find(a => a.state === 'open');
  const target = workItems[1];
  const mem = await memory({
    layer: true, cover: all,
    decorate: (list, item) => {
      if (item && item.key === target.key) list.push({ ...noise(9, `leaked: ${rejected.claim} and also ${open.distinctive_tokens[0]}`) });
      return list;
    },
  });
  const result = await runSet(options(mem, 'on'));
  const found = result.claimViolations;
  assert.ok(found.length > 0);
  assert.ok(found.every(v => v.workItem === target.key));
  assert.deepEqual([...new Set(found.map(v => v.prompt))].sort(), ['retry', 'task', 'unblock'], 'every prompt of the work item holds it');
  assert.ok(found.some(v => v.assertion === rejected.key && v.kind === 'claim'));
  assert.ok(found.some(v => v.assertion === open.key && v.kind === 'token'));
  const offMem = await memory({ layer: false, cover: firstOnly });
  const offRun = await runSet(options(offMem, 'off'));
  assert.equal(compareRuns(result, offRun).conditions[3].passed, false);
});

test('a failed dispatch retrieval is recorded, and the comparison refuses to score it as no recall', async () => {
  const failing = await startServer((req, body, res) => {
    const request = JSON.parse(body.toString());
    if (questions.some(q => q.text === request.question)) {
      return json(res, 200, { passages: [], withheld: [], incomplete: false, incompleteReasons: [], queryId: 1, semantic: { used: true } });
    }
    return json(res, 500, { error: 'down' });
  });
  servers.push(failing);
  const run = await runSet(options(failing, 'on'));
  assert.equal(run.failures.length, workItems.length);
  assert.equal(run.failures[0].status, 'error');
  const offRun = await runSet(options(await memory({ layer: false, cover: firstOnly }), 'off'));
  assert.throws(() => compareRuns(run, offRun), err => err instanceof ComparisonRefusal && /failed dispatch retrieval/.test(err.message));
});

test('a run whose answers disagree with its label is refused', async () => {
  const withLayer = await memory({ layer: true, cover: all });
  await assert.rejects(runSet(options(withLayer, 'off')), /labelled off, but \d+ of \d+ responses carry a semantic object/);
  const without = await memory({ layer: false, cover: all });
  await assert.rejects(runSet(options(without, 'on')), /labelled on, but \d+ of \d+ responses carry no semantic object/);
  await assert.rejects(runSet(options(without, 'degraded')), /labelled degraded/);
  await assert.rejects(runSet(options(without, 'sideways')), /--label is one of/);
});

test('the runs of one load compare; runs of two loads do not', async () => {
  const mem = await memory({ layer: true, cover: all });
  const offMem = await memory({ layer: false, cover: firstOnly });
  const a = await runSet(options(mem, 'on'));
  const other = path.join(tmp, 'other-map.json');
  fs.writeFileSync(other, JSON.stringify({ ...map, assertions: { extra: 1 } }));
  const b = await runSet({ ...options(offMem, 'off'), mapFile: other });
  assert.throws(() => compareRuns(a, b), /different corpus loads/);
});
