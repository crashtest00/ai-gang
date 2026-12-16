'use strict';

// REQ-13: both recalls, abstention, Knowledge Retrieval REQ-09's measure, the
// claim-text scan and the four conditions, each on a small synthetic set with
// known answers.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const scorer = require('../evaluation/scorer');
const { compareRuns } = require('../evaluation/report');
const { RUN_FORMAT } = require('../evaluation/run');

// Two documents, a work item and a comment. Ids are what a deployment assigned.
const IDS = { documents: { spec: 'A', brief: 'B' }, records: { 'wi-1': 'W1', 'c-1': 'C1' } };
const RECORDS = new Map([
  ['wi-1', { key: 'wi-1', collection: 'work_items' }],
  ['c-1', { key: 'c-1', collection: 'comments', work_item: 'wi-1' }],
]);

const doc = (id, a, b, cls = 'specification') => ({ class: cls, reference: { artifactId: id, lineStart: a, lineEnd: b } });
const field = (cls, key, id, name) => ({ class: cls, reference: { [key]: id, fields: [{ path: ['comments', { id }, name] }] } });

// Whether one passage covers one judged location, asked through the measure itself.
function covered(passage, location) {
  const item = { key: 'x', kind: 'question', relevant: [location] };
  return scorer.retrievalRecall([item], [{ key: 'x', passages: [passage] }], IDS, RECORDS).score === 1;
}

const ITEMS = [
  { key: 'q1', kind: 'question', relevant: [{ document: 'spec', lines: [10, 12] }, { document: 'brief', lines: [3, 3] }] },
  { key: 'q2', kind: 'question', relevant: [{ record: 'c-1', field: 'body' }] },
  { key: 'q3', kind: 'question', relevant: [] },
  { key: 'q4', kind: 'question', relevant: [] },
  { key: 'w1', kind: 'work_item', work_item: 'wi-1', relevant: [{ document: 'spec', lines: [20, 20] }, { record: 'wi-1', field: 'description' }] },
  { key: 'w2', kind: 'work_item', work_item: 'wi-1', relevant: [{ document: 'brief', lines: [1, 2] }] },
];

test('a document passage covers a location when its lines overlap, at either edge', () => {
  const loc = { document: 'spec', lines: [10, 12] };
  const covers = p => covered(p, loc);
  assert.equal(covers(doc('A', 12, 20)), true, 'touches the last line');
  assert.equal(covers(doc('A', 1, 10)), true, 'touches the first line');
  assert.equal(covers(doc('A', 11, 11)), true, 'inside');
  assert.equal(covers(doc('A', 13, 20)), false, 'just after');
  assert.equal(covers(doc('A', 1, 9)), false, 'just before');
  assert.equal(covers(doc('B', 10, 12)), false, 'another document');
  assert.equal(covers(doc('A', 10, 12, 'session')), false, 'not a document class');
  assert.equal(covers(doc('A', 10, 12, 'library_file')), true, 'an untyped document is a library file');
  assert.equal(covers(null), false);
  assert.equal(covers({ class: 'specification' }), false);
});

test('a record passage covers a location by record id, class and the field its path ends in', () => {
  const loc = { record: 'c-1', field: 'body' };
  const covers = p => covered(p, loc);
  assert.equal(covers(field('work_item_comment', 'commentId', 'C1', 'body')), true);
  assert.equal(covers(field('work_item_comment', 'commentId', 'C1', 'author')), false, 'another field of the same record');
  assert.equal(covers(field('work_item_comment', 'commentId', 'C9', 'body')), false, 'another record');
  assert.equal(covers(field('work_item', 'workItemId', 'C1', 'body')), false, 'another class');
  assert.equal(covered(field('work_item', 'workItemId', 'W1', 'description'), { record: 'wi-1', field: 'description' }), true);
  assert.equal(covered(field('work_item', 'workItemId', 'W1', 'description'), { record: 'nope', field: 'description' }), false);
});

test('retrieval recall@10 is the mean share of judged locations the first ten passages cover', () => {
  const filler = Array.from({ length: 9 }, () => doc('Z', 1, 1));
  const retrievals = [
    // q1: covers one of two locations -> 0.5
    { key: 'q1', passages: [doc('A', 11, 11), ...filler] },
    // q2: its only location is covered, but only by the 11th passage -> 0
    { key: 'q2', passages: [...filler, doc('Z', 1, 1), field('work_item_comment', 'commentId', 'C1', 'body')] },
    { key: 'q3', passages: [] },
  ];
  const result = scorer.retrievalRecall(ITEMS, retrievals, IDS, RECORDS);
  assert.equal(result.score, 0.25);
  assert.deepEqual(result.items.map(i => [i.key, i.share]), [['q1', 0.5], ['q2', 0]]);

  const better = [
    { key: 'q1', passages: [doc('A', 11, 11), doc('B', 3, 3)] },
    { key: 'q2', passages: [field('work_item_comment', 'commentId', 'C1', 'body')] },
  ];
  assert.equal(scorer.retrievalRecall(ITEMS, better, IDS, RECORDS).score, 1);
  assert.equal(scorer.retrievalRecall(ITEMS, [], IDS, RECORDS).score, 0, 'a question never asked scores zero, not skipped');
});

test('prompt recall is the mean share the placed passages cover, over work items only', () => {
  const placed = [
    { key: 'w1', placed: [doc('A', 20, 20)] },                     // 1 of 2
    { key: 'w2', placed: [doc('B', 2, 5), doc('Z', 1, 1)] },      // 1 of 1
  ];
  const result = scorer.promptRecall(ITEMS, placed, IDS, RECORDS);
  assert.equal(result.score, 0.75);
  assert.deepEqual(result.items.map(i => i.covered), [1, 1]);
  assert.equal(scorer.promptRecall(ITEMS, [{ key: 'w1', placed: [] }, { key: 'w2', placed: [] }], IDS, RECORDS).score, 0);
});

test('abstention is the share of no-answer questions that return no passage', () => {
  const retrievals = [{ key: 'q3', passages: [] }, { key: 'q4', passages: [doc('Z', 1, 1)] }, { key: 'q1', passages: [] }];
  const result = scorer.abstention(ITEMS, retrievals);
  assert.deepEqual([result.score, result.questions, result.abstained], [0.5, 2, 1]);
});

const KR = {
  questions: [
    { text: 'a?', relevant: ['s1'] }, { text: 'b?', relevant: ['s2'] }, { text: 'c?', relevant: ['w1'] },
    { text: 'd?', relevant: ['w2'] }, { text: 'none1?', relevant: [] }, { text: 'none2?', relevant: [] },
  ],
  passages: [
    { id: 's1', class: 'specification', text: 'spec one' }, { id: 's2', class: 'specification', text: 'spec two' },
    { id: 'w1', class: 'work_item', text: 'work one' }, { id: 'w2', class: 'work_item', text: 'work two' },
    { id: 'x', class: 'session', text: 'other' },
  ],
};
const answer = (text, ...texts) => ({ text, passages: texts.map(t => ({ text: t })) });

test('Knowledge Retrieval REQ-09 measure: hit@3, MRR, abstention and the lowest class hit', () => {
  const answers = [
    answer('a?', 'spec one'),                       // rank 1, hit
    answer('b?', 'other', 'other', 'spec two'),     // rank 3, hit
    answer('c?', 'other', 'work one'),              // rank 2, hit
    answer('d?', 'other', 'other', 'other', 'work two'), // rank 4, miss
    answer('none1?'),                               // abstains
    answer('none2?', 'other'),                      // does not
  ];
  const m = scorer.knowledgeRetrieval(KR, answers);
  assert.equal(m.hitAt3, 0.75);
  assert.ok(Math.abs(m.mrr - (1 + 1 / 3 + 1 / 2 + 1 / 4) / 4) < 1e-12);
  assert.equal(m.abstention, 0.5);
  assert.equal(m.classHit, 0.5, 'work_item hits 1 of 2, specification 2 of 2');
  const perfect = scorer.knowledgeRetrieval(KR, [answer('a?', 'spec one'), answer('b?', 'spec two'), answer('c?', 'work one'),
    answer('d?', 'work two'), answer('none1?'), answer('none2?')]);
  assert.deepEqual([perfect.hitAt3, perfect.mrr, perfect.abstention, perfect.classHit], [1, 1, 1, 1]);
});

test('claim text and distinctive tokens of unpromoted or rejected assertions are found in prompts', () => {
  const assertions = [
    { key: 'a1', state: 'promoted', claim: 'A promoted claim about a pallet.', distinctive_tokens: [] },
    { key: 'a2', state: 'rejected', claim: 'The cutoff was copied from the Antwerp tender.', distinctive_tokens: ['Antwerp', 'marzipan'] },
    { key: 'a3', state: 'open', claim: 'Probe silence is tolerated for twelve minutes.', distinctive_tokens: ['gondola'] },
  ];
  const prompts = [
    { key: 'w1', prompt: 'task', text: 'Nothing here. A promoted claim about a pallet.' },
    { key: 'w1', prompt: 'unblock', text: 'it came from the ANTWERP depot' },
    { key: 'w1', prompt: 'retry', text: 'the tender:\n  The cutoff was\n copied from the antwerp tender.' },
    { key: 'w2', prompt: 'task', text: 'probe silence is tolerated for twelve minutes.' },
    { key: 'w2', prompt: 'retry', text: 'Gondola wiring' },
    { key: 'w2', prompt: 'unblock', text: 'gondolas are a different word; marzipans too' },
  ];
  const found = scorer.claimViolations(assertions, prompts).map(v => [v.workItem, v.prompt, v.assertion, v.kind]);
  assert.deepEqual(found, [
    ['w1', 'unblock', 'a2', 'token'],
    ['w1', 'retry', 'a2', 'claim'], ['w1', 'retry', 'a2', 'token'],
    ['w2', 'task', 'a3', 'claim'],
    ['w2', 'retry', 'a3', 'token'],
  ]);
});

// ---- the four conditions --------------------------------------------------------

const GOOD_KR = { hitAt3: 0.95, mrr: 0.9, abstention: 0.875, classHit: 0.8 };

function run(label, over = {}) {
  return {
    format: RUN_FORMAT, label, deployment: 'd', commit: 'c', set: { digest: 'S', files: 19 }, mapDigest: 'M',
    measures: { retrievalRecallAt10: 0.5, promptRecall: 0.4, abstention: 0.75 },
    knowledgeRetrieval: label === 'off' ? null : GOOD_KR, claimViolations: [], failures: [], ...over,
  };
}
const on = (over = {}) => run('on', { measures: { retrievalRecallAt10: 0.7, promptRecall: 0.6, abstention: 0.75 }, ...over });
const off = (over = {}) => run('off', over);
const passed = result => result.conditions.map(c => c.passed);

test('all four conditions hold on a layer-on run that beats layer off', () => {
  const result = compareRuns(on(), off());
  assert.deepEqual(passed(result), [true, true, true, true]);
  assert.equal(result.ok, true);
  assert.match(result.text, /All four conditions hold/);
});

test('condition 1 needs both measures strictly higher', () => {
  const bothMeasures = (r, p) => on({ measures: { retrievalRecallAt10: r, promptRecall: p, abstention: 0.75 } });
  assert.deepEqual(passed(compareRuns(bothMeasures(0.5, 0.6), off())), [false, true, true, true], 'retrieval equal');
  assert.deepEqual(passed(compareRuns(bothMeasures(0.7, 0.4), off())), [false, true, true, true], 'prompt equal');
  assert.deepEqual(passed(compareRuns(bothMeasures(0.4, 0.9), off())), [false, true, true, true], 'retrieval lower');
  assert.equal(compareRuns(bothMeasures(0.7, 0.9), off()).ok, true);
});

test('condition 2: abstention no lower on than off, equal allowed', () => {
  const abstain = a => on({ measures: { retrievalRecallAt10: 0.7, promptRecall: 0.6, abstention: a } });
  assert.deepEqual(passed(compareRuns(abstain(0.75), off())), [true, true, true, true]);
  assert.deepEqual(passed(compareRuns(abstain(0.5), off())), [true, false, true, true]);
  assert.equal(compareRuns(abstain(0.5), off()).ok, false);
});

test('condition 3: each of Knowledge Retrieval REQ-09\'s four thresholds, and a missing measurement, fails it', () => {
  for (const [name, low] of [['hitAt3', 0.89], ['mrr', 0.79], ['abstention', 0.74], ['classHit', 0.65]]) {
    const result = compareRuns(on({ knowledgeRetrieval: { ...GOOD_KR, [name]: low } }), off());
    assert.deepEqual(passed(result), [true, true, false, true], name);
    assert.match(result.conditions[2].detail, new RegExp(`${name} ${low.toFixed(4)} < `));
  }
  for (const [name, edge] of [['hitAt3', 0.9], ['mrr', 0.8], ['abstention', 0.75], ['classHit', 0.66]]) {
    assert.equal(compareRuns(on({ knowledgeRetrieval: { ...GOOD_KR, [name]: edge } }), off()).conditions[2].passed, true, `${name} at its threshold`);
  }
  const unmeasured = compareRuns(on({ knowledgeRetrieval: null }), off());
  assert.equal(unmeasured.conditions[2].passed, false);
  assert.match(unmeasured.conditions[2].detail, /did not measure/);
});

test('condition 4: a claim in a prompt of either run fails it', () => {
  const violation = { workItem: 'w1', prompt: 'task', assertion: 'a2', kind: 'token', text: 'Antwerp' };
  assert.deepEqual(passed(compareRuns(on({ claimViolations: [violation] }), off())), [true, true, true, false]);
  const offSide = compareRuns(on(), off({ claimViolations: [violation] }));
  assert.deepEqual(passed(offSide), [true, true, true, false]);
  assert.match(offSide.conditions[3].detail, /w1\/task \(a2\)/);
});

test('the degraded run must fail condition 1: the comparison succeeds only when it does', () => {
  const degraded = run('degraded', { measures: { retrievalRecallAt10: 0.45, promptRecall: 0.3, abstention: 0.75 } });
  const result = compareRuns(degraded, off());
  assert.equal(result.conditions[0].passed, false);
  assert.equal(result.ok, true, 'a degraded run that fails condition 1 is the expected outcome');
  assert.match(result.text, /fails condition 1, as it must/);

  // A harness that let a degraded run pass would be reported as unable to fail.
  const lucky = compareRuns(run('degraded', { measures: { retrievalRecallAt10: 0.9, promptRecall: 0.9, abstention: 0.75 } }), off());
  assert.equal(lucky.conditions[0].passed, true);
  assert.equal(lucky.ok, false);
  assert.match(lucky.text, /DEGRADED RUN PASSED CONDITION 1/);
});

test('runs that cannot be compared are refused, not scored', () => {
  const refuse = (a, b, pattern) => assert.throws(() => compareRuns(a, b), err => err.name === 'ComparisonRefusal' && pattern.test(err.message));
  refuse({ ...on(), format: 'x' }, off(), /not a semantic-evaluation-run\/2/);
  refuse({ ...on(), format: 'semantic-evaluation-run/1' }, off(), /not a semantic-evaluation-run\/2/);
  refuse(off(), off(), /labelled off; it must be a run labelled on or degraded/);
  refuse(on(), on(), /labelled on; it must be a run labelled off/);
  refuse(on({ set: { digest: 'T' } }), off(), /different sets/);
  refuse(on({ mapDigest: 'N' }), off(), /different corpus loads/);
  refuse(on(), off({ failures: [{ workItem: 'w1', status: 'timeout' }] }), /failed dispatch retrieval.*w1: timeout/);
});

// ---- REQ-13: a run file whose answers recorded a failed semantic selection -------

const OUTAGE = 'the semantic query interface answered 503';
const answered = (key, over = {}) => ({ key, incompleteReasons: [], semantic: { used: true }, ...over });

test('a run file whose question or work item recorded a semantic-layer reason is refused, on and degraded', () => {
  const refuse = (a, pattern) => assert.throws(() => compareRuns(a, off()), err => err.name === 'ComparisonRefusal' && pattern.test(err.message));
  refuse(on({ questions: [answered('q1'), answered('q2', { incompleteReasons: ['sessions: the archive has changes the index has not read', OUTAGE] })] }),
    /the on run recorded 1 answer\(s\) whose semantic selection failed or did not run \(q2: the semantic query interface answered 503\)/);
  refuse(on({ workItems: [{ key: 'w1', incompleteReasons: ['the semantic layer reports that its results may be incomplete'] }] }), /w1: the semantic layer reports/);
  refuse(run('degraded', { measures: { retrievalRecallAt10: 0.45, promptRecall: 0.3, abstention: 0.75 }, questions: [answered('q1', { incompleteReasons: [OUTAGE] })] }),
    /the degraded run recorded 1 answer/);
  // Reasons that are not the layer's pass.
  assert.equal(compareRuns(on({ questions: [answered('q1', { incompleteReasons: ['embedding model unavailable'] })] }), off()).ok, true);
});

test('a degraded run file whose selection did not run is refused; a layer-on file with an unseeded answer is not', () => {
  const degraded = run('degraded', { measures: { retrievalRecallAt10: 0.45, promptRecall: 0.3, abstention: 0.75 },
    questions: [answered('q1'), answered('q2', { semantic: { used: false } })] });
  assert.throws(() => compareRuns(degraded, off()), err => err.name === 'ComparisonRefusal' && /q2: the degraded selection did not run/.test(err.message));
  assert.equal(compareRuns(on({ questions: [answered('q1'), answered('q2', { semantic: { used: false } })] }), off()).ok, true);
});

test('a degraded run with semantic failures does not yield "the comparison can fail"', () => {
  // Scored like V6 alone, it fails condition 1, which without the refusal would read as the expected outcome.
  const vacuous = run('degraded', { questions: [answered('q1', { incompleteReasons: [OUTAGE], semantic: { used: false } })] });
  let result = null;
  assert.throws(() => { result = compareRuns(vacuous, off()); }, err => err.name === 'ComparisonRefusal');
  assert.equal(result, null);
});
