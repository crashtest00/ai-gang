'use strict';

// `compare`: REQ-13's four conditions over a layer-on (or degraded) run file and
// a layer-off run file, and the report the release notes quote.
//
// The comparison MUST be able to fail (REQ-13): a degraded run, whose selection
// seeds from random entities, is compared the same way and must fail condition
// 1. For a run labelled `degraded` the command therefore succeeds only when
// condition 1 fails, and says the harness cannot fail when it does not.

const scorer = require('./scorer');
const { RUN_FORMAT, semanticFailures } = require('./run');

class ComparisonRefusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'ComparisonRefusal';
  }
}

// The two runs must be comparable before they are compared: same format, the
// right labels, the same frozen set, the same corpus load (one index snapshot),
// no dispatch retrieval that failed (a failure would score as no recall), and
// no answer whose semantic selection failed or, in a degraded run, did not run
// (it would score as V6 alone; `semanticFailures` in run.js).
function assertComparable(on, off) {
  for (const [name, run] of [['on', on], ['off', off]]) {
    if (!run || run.format !== RUN_FORMAT) throw new ComparisonRefusal(`the --${name} file is not a ${RUN_FORMAT} run file`);
  }
  if (!['on', 'degraded'].includes(on.label)) throw new ComparisonRefusal(`the --on file is labelled ${on.label}; it must be a run labelled on or degraded`);
  if (off.label !== 'off') throw new ComparisonRefusal(`the --off file is labelled ${off.label}; it must be a run labelled off`);
  if (on.set.digest !== off.set.digest) throw new ComparisonRefusal(`the runs scored different sets (${on.set.digest} vs ${off.set.digest})`);
  if (on.mapDigest !== off.mapDigest) throw new ComparisonRefusal('the runs used different corpus loads (their id maps differ), so they are not over one index snapshot');
  for (const run of [on, off]) {
    if (run.failures.length > 0) {
      throw new ComparisonRefusal(`the ${run.label} run has ${run.failures.length} failed dispatch retrieval(s) (${run.failures.map(f => `${f.workItem}: ${f.status}`).join(', ')}); a failure would score as no recall`);
    }
    const semantic = semanticFailures(run.label, [...(run.questions || []), ...(run.workItems || [])]);
    if (semantic.length > 0) {
      throw new ComparisonRefusal(`the ${run.label} run recorded ${semantic.length} answer(s) whose semantic selection failed or did not run (${semantic.join(' | ')}); they would score as V6 alone`);
    }
  }
}

const pct = n => n.toFixed(4);

function compareRuns(on, off) {
  assertComparable(on, off);
  const results = scorer.conditions(on, off);
  const degraded = on.label === 'degraded';
  const comparisonPasses = results.every(c => c.passed);
  const first = results[0];
  // A degraded run is the check that the comparison can fail.
  const ok = degraded ? !first.passed : comparisonPasses;
  const lines = [];
  lines.push(`Semantic Retrieval REQ-13: ${degraded ? 'degraded selection' : 'layer on'} against layer off`);
  lines.push(`  set ${on.set.digest}`);
  lines.push(`  commit ${on.commit || '(not recorded)'}; deployment ${on.deployment || '(not recorded)'}`);
  lines.push('');
  lines.push('  measure                      on         off');
  lines.push(`  retrieval recall@10    ${pct(on.measures.retrievalRecallAt10).padStart(10)} ${pct(off.measures.retrievalRecallAt10).padStart(10)}`);
  lines.push(`  prompt recall          ${pct(on.measures.promptRecall).padStart(10)} ${pct(off.measures.promptRecall).padStart(10)}`);
  lines.push(`  abstention             ${pct(on.measures.abstention).padStart(10)} ${pct(off.measures.abstention).padStart(10)}`);
  lines.push('');
  for (const c of results) lines.push(`  condition ${c.number}: ${c.passed ? 'PASS' : 'FAIL'} - ${c.detail}`);
  lines.push('');
  if (degraded) {
    lines.push(first.passed
      ? 'DEGRADED RUN PASSED CONDITION 1: the comparison cannot fail, so it proves nothing.'
      : 'The degraded run fails condition 1, as it must: the comparison can fail.');
  } else {
    lines.push(comparisonPasses ? 'All four conditions hold.' : 'The comparison fails.');
  }
  return {
    ok, label: on.label, conditions: results, comparisonPasses, text: lines.join('\n'),
    scores: { on: on.measures, off: off.measures, knowledgeRetrieval: on.knowledgeRetrieval },
    set: on.set, commit: on.commit, deployment: on.deployment,
  };
}

module.exports = { compareRuns };
