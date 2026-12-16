#!/usr/bin/env node
'use strict';

// The evaluation harness's entry point, the one module the live driver runs
// (Semantic Retrieval REQ-12, REQ-13; the live campaign's `corpus` and `ac09`
// phases). Memory's selection setting is a deployment setting
// (MEMORY_SEMANTIC_SELECTION = on | off | degraded) that this program cannot
// flip: the driver restarts memory-api with each value and runs `run` between.
//
//   node evaluation/cli.js verify  --set DIR
//   node evaluation/cli.js load    --set DIR --core URL --semantics URL --project NAME
//                                  --user NAME --out MAPFILE
//                                  [--freshness-seconds N] [--settle-seconds N]
//   node evaluation/cli.js run     --set DIR --map MAPFILE --label on|off|degraded
//                                  --memory URL --core URL --out RUNFILE
//                                  [--kr-set FILE] [--deployment TEXT] [--commit SHA]
//                                  [--timeout-ms N]
//   node evaluation/cli.js compare --on RUNFILE --off RUNFILE [--out REPORTFILE]
//
//   verify   checks each file of the set against REQ-12's recorded SHA-256 and
//            refuses, naming the file and both digests, on any difference. `load`,
//            `run` and (through the run files) `compare` do the same first.
//   load     writes the corpus through Core (documents, work items, comments,
//            delivery artifacts) and the assertions through Core's relay, logged in
//            as --user with the password in the environment variable CORE_PASSWORD
//            (never an argument, never printed), then waits the freshness bound.
//            Writes the id map (--out). Run once per deployment.
//   run      scores one pass: every question through POST /retrieve, every work item
//            through ScrumMaster's own dispatch code (issueLikeFromCanonical,
//            retrieveForDispatch, the three prompt builders), the claim-text scan of
//            every prompt, and, with --kr-set, Knowledge Retrieval REQ-09's set.
//            Refuses when the answers disagree with --label, and, for on and
//            degraded, when any answer's incompleteReasons carries a semantic-layer
//            reason (the selection failed) or, for degraded, any question's
//            semantic.used is not true (the random selection did not run).
//   compare  REQ-13's four conditions. Exit 0 when all hold; for an --on file
//            labelled degraded, exit 0 only when condition 1 FAILS. Exit 1
//            otherwise, 2 on a refusal (changed set, mismatched runs, a run whose
//            answers recorded a failed or unrun semantic selection) or error.
//
// --kr-set is a JSON file the driver produces from Memory's Knowledge Retrieval
// REQ-09 set, with the set seeded in the deployment:
//   {"questions": [{"text", "relevant": [id]}], "passages": [{"id", "class", "text"}]}

const fs = require('fs');
const { parseArgs } = require('util');
const { verifySet } = require('./digests');
const { loadSet } = require('./loader');
const { runSet } = require('./run');
const { compareRuns } = require('./report');

const SPEC = {
  set: { type: 'string' }, core: { type: 'string' }, semantics: { type: 'string' }, project: { type: 'string' },
  user: { type: 'string' }, out: { type: 'string' }, map: { type: 'string' }, label: { type: 'string' },
  memory: { type: 'string' }, 'kr-set': { type: 'string' }, deployment: { type: 'string' }, commit: { type: 'string' },
  'timeout-ms': { type: 'string' }, 'freshness-seconds': { type: 'string' }, 'settle-seconds': { type: 'string' },
  on: { type: 'string' }, off: { type: 'string' },
};

function need(values, ...names) {
  const missing = names.filter(n => !values[n]);
  if (missing.length) throw new Error(`missing ${missing.map(n => `--${n}`).join(', ')}`);
}

function number(value) {
  return value === undefined ? undefined : Number(value);
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function main(argv, io = { out: s => console.log(s), err: s => console.error(s), env: process.env }) {
  try {
    const { positionals, values } = parseArgs({ args: argv, options: SPEC, allowPositionals: true });
    const [command] = positionals;
    if (command === 'verify') {
      need(values, 'set');
      const digests = verifySet(values.set);
      io.out(`the set matches REQ-12's recorded digests (${Object.keys(digests).length} files)`);
      return 0;
    }
    if (command === 'load') {
      need(values, 'set', 'core', 'semantics', 'project', 'user', 'out');
      if (fs.existsSync(values.out)) throw new Error(`${values.out} exists: the set is loaded once per deployment`);
      if (!io.env.CORE_PASSWORD) throw new Error('CORE_PASSWORD is not set');
      const map = await loadSet({
        setDir: values.set, coreUrl: values.core, semanticsUrl: values.semantics, project: values.project,
        user: values.user, password: io.env.CORE_PASSWORD, freshnessSeconds: number(values['freshness-seconds']),
        settleSeconds: number(values['settle-seconds']), log: io.err,
      });
      writeJson(values.out, map);
      io.out(`loaded; id map written to ${values.out}`);
      return 0;
    }
    if (command === 'run') {
      need(values, 'set', 'map', 'label', 'memory', 'core', 'out');
      const run = await runSet({
        setDir: values.set, mapFile: values.map, label: values.label, memoryUrl: values.memory, coreUrl: values.core,
        krSetFile: values['kr-set'], deployment: values.deployment, commit: values.commit,
        timeoutMs: number(values['timeout-ms']),
      });
      writeJson(values.out, run);
      const m = run.measures;
      io.out(`${run.label}: retrieval recall@10 ${m.retrievalRecallAt10.toFixed(4)}, prompt recall ${m.promptRecall.toFixed(4)}, abstention ${m.abstention.toFixed(4)}; written to ${values.out}`);
      return 0;
    }
    if (command === 'compare') {
      need(values, 'on', 'off');
      const result = compareRuns(JSON.parse(fs.readFileSync(values.on, 'utf8')), JSON.parse(fs.readFileSync(values.off, 'utf8')));
      io.out(result.text);
      if (values.out) writeJson(values.out, result);
      return result.ok ? 0 : 1;
    }
    throw new Error('usage: cli.js verify|load|run|compare (see the comment at the top of this file)');
  } catch (err) {
    io.err(`${err.name}: ${err.message}`);
    return 2;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}

module.exports = { main };
