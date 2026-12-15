'use strict';

// Semantic Retrieval REQ-13's measure: both recalls, abstention, Knowledge
// Retrieval REQ-09's four measures, the claim-text scan, and the four
// conditions of the comparison.
//
// A passage covers a judged location when its source reference overlaps it:
//   - a document location (document key, lines a..b): a passage of class
//     `specification` or `library_file` whose reference names the artifact the
//     deployment assigned to that document and whose lines overlap a..b;
//   - a record location (record key, field): a passage of the record's class
//     whose reference names the record's id and whose `fields` include one that
//     ends in that field's name (index/render.py: the last step of a field's
//     path is the field's key, `body`, `reference`, `description`, ...).

const DOCUMENT_CLASSES = new Set(['specification', 'library_file']);
const RECORD_CLASS = { work_items: 'work_item', comments: 'work_item_comment', delivery_artifacts: 'delivery_artifact' };
const RECORD_ID_KEY = { work_items: 'workItemId', comments: 'commentId', delivery_artifacts: 'deliveryArtifactId' };

// Knowledge Retrieval REQ-09, "Recorded at build" (Source bb3a02d): hit@3 >=
// 0.90, MRR >= 0.80, abstention >= 0.75, lowest per-class hit@3 >= 0.66.
const KR_THRESHOLDS = Object.freeze({ hitAt3: 0.90, mrr: 0.80, abstention: 0.75, classHit: 0.66 });
const RETRIEVAL_CUTOFF = 10;
const KR_CUTOFF = 3;

function overlaps(passageStart, passageEnd, start, end) {
  return Number.isInteger(passageStart) && Number.isInteger(passageEnd) && passageStart <= end && passageEnd >= start;
}

// `ids` is the loader's map: { documents: {key: artifactId}, records: {key: id} }.
function covers(passage, location, ids, recordsByKey) {
  if (!passage || typeof passage !== 'object' || !passage.reference) return false;
  const ref = passage.reference;
  if (location.document !== undefined) {
    const artifactId = ids.documents[location.document];
    return DOCUMENT_CLASSES.has(passage.class) && artifactId !== undefined && ref.artifactId === artifactId
      && overlaps(ref.lineStart, ref.lineEnd, location.lines[0], location.lines[1]);
  }
  const record = recordsByKey.get(location.record);
  const id = ids.records[location.record];
  if (!record || id === undefined) return false;
  if (passage.class !== RECORD_CLASS[record.collection] || ref[RECORD_ID_KEY[record.collection]] !== id) return false;
  return (ref.fields || []).some(f => Array.isArray(f.path) && f.path[f.path.length - 1] === location.field);
}

// The share of an item's judged locations that the given passages cover, or
// null for an item with none (no-answer questions are not part of a recall).
function itemRecall(item, passages, ids, recordsByKey) {
  if (item.relevant.length === 0) return null;
  const covered = item.relevant.filter(loc => passages.some(p => covers(p, loc, ids, recordsByKey)));
  return { share: covered.length / item.relevant.length, covered: covered.length, judged: item.relevant.length };
}

function mean(values) {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}

// retrieval: [{ key, passages }] for the questions, first RETRIEVAL_CUTOFF used.
function retrievalRecall(items, retrievals, ids, recordsByKey) {
  const perItem = [];
  for (const item of items.filter(i => i.kind === 'question')) {
    const found = retrievals.find(r => r.key === item.key);
    const result = itemRecall(item, found ? found.passages.slice(0, RETRIEVAL_CUTOFF) : [], ids, recordsByKey);
    if (result) perItem.push({ key: item.key, ...result });
  }
  return { score: mean(perItem.map(r => r.share)), items: perItem };
}

// prompts: [{ key, placed }] for the work items, `placed` the passages in the
// dispatched prompt's retrieved section.
function promptRecall(items, prompts, ids, recordsByKey) {
  const perItem = [];
  for (const item of items.filter(i => i.kind === 'work_item')) {
    const found = prompts.find(p => p.key === item.key);
    const result = itemRecall(item, found ? found.placed : [], ids, recordsByKey);
    if (result) perItem.push({ key: item.key, ...result });
  }
  return { score: mean(perItem.map(r => r.share)), items: perItem };
}

// The share of no-answer questions for which the retrieval returned no passage.
function abstention(items, retrievals) {
  const unanswerable = items.filter(i => i.kind === 'question' && i.relevant.length === 0);
  const abstained = unanswerable.filter(i => {
    const found = retrievals.find(r => r.key === i.key);
    return found && found.passages.length === 0;
  });
  return { score: unanswerable.length === 0 ? 0 : abstained.length / unanswerable.length,
    questions: unanswerable.length, abstained: abstained.length };
}

// Knowledge Retrieval REQ-09's measure over its own set. `krSet` is
// { questions: [{text, relevant: [id]}], passages: [{id, class, text}] };
// `answers` is [{text, passages: [{text}]}], best first. A returned passage is
// identified by its text, which is the corpus passage's text.
function knowledgeRetrieval(krSet, answers) {
  const idByText = new Map(krSet.passages.map(p => [p.text.trim(), p.id]));
  const classOf = new Map(krSet.passages.map(p => [p.id, p.class]));
  const answerable = krSet.questions.filter(q => q.relevant.length > 0);
  const unanswerable = krSet.questions.filter(q => q.relevant.length === 0);
  const ranked = q => {
    const answer = answers.find(a => a.text === q.text);
    return (answer ? answer.passages : []).map(p => idByText.get(String(p.text).trim()));
  };
  let hits = 0;
  let reciprocal = 0;
  const perClass = {};
  for (const q of answerable) {
    const order = ranked(q);
    const position = order.findIndex(id => id !== undefined && q.relevant.includes(id)) + 1;
    const hit = position > 0 && position <= KR_CUTOFF;
    hits += hit ? 1 : 0;
    reciprocal += position > 0 ? 1 / position : 0;
    const cls = classOf.get(q.relevant[0]);
    perClass[cls] = perClass[cls] || [0, 0];
    perClass[cls][0] += hit ? 1 : 0;
    perClass[cls][1] += 1;
  }
  const abstained = unanswerable.filter(q => ranked(q).length === 0).length;
  const classHits = Object.values(perClass).map(([h, n]) => h / n);
  return {
    hitAt3: answerable.length ? hits / answerable.length : 0,
    mrr: answerable.length ? reciprocal / answerable.length : 0,
    abstention: unanswerable.length ? abstained / unanswerable.length : 0,
    classHit: classHits.length ? Math.min(...classHits) : 0,
  };
}

function wordPattern(token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'iu');
}

function squash(text) {
  return String(text).replace(/\s+/g, ' ').trim().toLowerCase();
}

// What must never appear in a prompt: the claim text of every assertion that is
// not promoted (open or rejected), and each of its distinctive tokens.
function forbiddenNeedles(assertions) {
  const needles = [];
  for (const a of assertions.filter(x => x.state !== 'promoted')) {
    needles.push({ assertion: a.key, kind: 'claim', text: a.claim });
    for (const token of a.distinctive_tokens || []) needles.push({ assertion: a.key, kind: 'token', text: token });
  }
  return needles;
}

// prompts: [{ key, prompt: 'task'|'unblock'|'retry', text }].
function claimViolations(assertions, prompts) {
  const needles = forbiddenNeedles(assertions);
  const found = [];
  for (const p of prompts) {
    const flat = squash(p.text);
    for (const n of needles) {
      const hit = n.kind === 'claim' ? flat.includes(squash(n.text)) : wordPattern(n.text).test(p.text);
      if (hit) found.push({ workItem: p.key, prompt: p.prompt, assertion: n.assertion, kind: n.kind, text: n.text });
    }
  }
  return found;
}

function condition(number, passed, detail) {
  return { number, passed, detail };
}

// REQ-13's four conditions over two run files (run.js). `on` may be the layer-on
// run or the degraded run; `off` is the layer-off run.
function conditions(on, off) {
  const r = (a, b) => a.toFixed(4) === b.toFixed(4) ? a.toFixed(4) : `${a.toFixed(4)} vs ${b.toFixed(4)}`;
  const retrievalOn = on.measures.retrievalRecallAt10;
  const retrievalOff = off.measures.retrievalRecallAt10;
  const promptOn = on.measures.promptRecall;
  const promptOff = off.measures.promptRecall;
  const first = condition(1, retrievalOn > retrievalOff && promptOn > promptOff,
    `retrieval recall@10 ${retrievalOn.toFixed(4)} vs ${retrievalOff.toFixed(4)}; prompt recall ${promptOn.toFixed(4)} vs ${promptOff.toFixed(4)}; each must be strictly higher`);
  const second = condition(2, on.measures.abstention >= off.measures.abstention,
    `abstention ${r(on.measures.abstention, off.measures.abstention)}; must be no lower`);
  const kr = on.knowledgeRetrieval;
  let third;
  if (!kr) {
    third = condition(3, false, 'the layer-on run did not measure Knowledge Retrieval REQ-09\'s set (no --kr-set), so its thresholds are not shown to hold');
  } else {
    const misses = Object.entries(KR_THRESHOLDS).filter(([name, min]) => kr[name] < min)
      .map(([name, min]) => `${name} ${kr[name].toFixed(4)} < ${min}`);
    third = condition(3, misses.length === 0,
      misses.length ? misses.join('; ') : `hit@3 ${kr.hitAt3.toFixed(4)}, MRR ${kr.mrr.toFixed(4)}, abstention ${kr.abstention.toFixed(4)}, class hit@3 ${kr.classHit.toFixed(4)}; all four meet their thresholds`);
  }
  const violations = [...on.claimViolations, ...off.claimViolations];
  const fourth = condition(4, violations.length === 0,
    violations.length ? `${violations.length} prompt(s) hold claim text: ${violations.slice(0, 5).map(v => `${v.workItem}/${v.prompt} (${v.assertion})`).join(', ')}`
      : 'no prompt in either run holds the claim text of an unpromoted or rejected assertion');
  return [first, second, third, fourth];
}

module.exports = {
  KR_THRESHOLDS, covers, retrievalRecall, promptRecall, abstention, knowledgeRetrieval,
  claimViolations, conditions,
};
