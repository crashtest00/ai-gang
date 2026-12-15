'use strict';

// The harness's command line, the one entry point the live driver calls:
// exit codes, what is written, and what is refused.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { main } = require('../evaluation/cli');
const { RUN_FORMAT } = require('../evaluation/run');
const { SET_DIR, startServer, json, fakeMap } = require('./semantic-evaluation-support.test.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evalcli-'));
const servers = [];
after(async () => {
  for (const s of servers) await s.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function io(env = {}) {
  const out = [];
  const err = [];
  return { out: s => out.push(s), err: s => err.push(s), env, lines: { out, err } };
}

function runFile(name, label, measures, over = {}) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, JSON.stringify({
    format: RUN_FORMAT, label, deployment: 'd', commit: 'c', set: { digest: 'S', files: 19 }, mapDigest: 'M', measures,
    knowledgeRetrieval: { hitAt3: 1, mrr: 1, abstention: 1, classHit: 1 }, claimViolations: [], failures: [], ...over,
  }));
  return file;
}

test('compare exits 0 when the four conditions hold and 1 when one fails, and writes the report', async () => {
  const off = runFile('off.json', 'off', { retrievalRecallAt10: 0.5, promptRecall: 0.4, abstention: 1 });
  const on = runFile('on.json', 'on', { retrievalRecallAt10: 0.7, promptRecall: 0.6, abstention: 1 });
  const worse = runFile('worse.json', 'on', { retrievalRecallAt10: 0.7, promptRecall: 0.4, abstention: 1 });
  const report = path.join(tmp, 'report.json');
  const pass = io();
  assert.equal(await main(['compare', '--on', on, '--off', off, '--out', report], pass), 0);
  assert.match(pass.lines.out[0], /condition 1: PASS/);
  assert.equal(JSON.parse(fs.readFileSync(report, 'utf8')).comparisonPasses, true);
  const fail = io();
  assert.equal(await main(['compare', '--on', worse, '--off', off], fail), 1);
  assert.match(fail.lines.out[0], /condition 1: FAIL/);
});

test('compare of a degraded run exits 0 only when condition 1 fails', async () => {
  const off = runFile('off2.json', 'off', { retrievalRecallAt10: 0.5, promptRecall: 0.4, abstention: 1 });
  const bad = runFile('degraded-bad.json', 'degraded', { retrievalRecallAt10: 0.2, promptRecall: 0.1, abstention: 1 });
  const lucky = runFile('degraded-lucky.json', 'degraded', { retrievalRecallAt10: 0.9, promptRecall: 0.9, abstention: 1 });
  assert.equal(await main(['compare', '--on', bad, '--off', off], io()), 0);
  const harness = io();
  assert.equal(await main(['compare', '--on', lucky, '--off', off], harness), 1);
  assert.match(harness.lines.out[0], /the comparison cannot fail/);
});

test('refusals and mistakes exit 2 and say why', async () => {
  const off = runFile('off3.json', 'off', { retrievalRecallAt10: 0.5, promptRecall: 0.4, abstention: 1 });
  const other = runFile('other.json', 'on', { retrievalRecallAt10: 0.7, promptRecall: 0.6, abstention: 1 }, { set: { digest: 'T', files: 19 } });
  const mismatch = io();
  assert.equal(await main(['compare', '--on', other, '--off', off], mismatch), 2);
  assert.match(mismatch.lines.err[0], /ComparisonRefusal: .*different sets/);
  const usage = io();
  assert.equal(await main(['sideways'], usage), 2);
  assert.match(usage.lines.err[0], /usage: cli\.js verify\|load\|run\|compare/);
  const missing = io();
  assert.equal(await main(['run', '--set', SET_DIR], missing), 2);
  assert.match(missing.lines.err[0], /missing --map, --label, --memory, --core, --out/);
  const unknown = io();
  assert.equal(await main(['verify', '--nope'], unknown), 2);
});

test('verify accepts the real set', async () => {
  const harness = io();
  assert.equal(await main(['verify', '--set', SET_DIR], harness), 0);
  assert.match(harness.lines.out[0], /matches REQ-12's recorded digests \(19 files\)/);
});

test('load needs the password in the environment and refuses to load twice into one map file', async () => {
  const args = ['load', '--set', SET_DIR, '--core', 'http://127.0.0.1:9', '--semantics', 'http://127.0.0.1:9', '--project', 'p', '--user', 'u'];
  const noPassword = io({});
  assert.equal(await main([...args, '--out', path.join(tmp, 'new-map.json')], noPassword), 2);
  assert.match(noPassword.lines.err[0], /CORE_PASSWORD is not set/);
  const existing = path.join(tmp, 'existing-map.json');
  fs.writeFileSync(existing, '{}');
  const twice = io({ CORE_PASSWORD: 'x' });
  assert.equal(await main([...args, '--out', existing], twice), 2);
  assert.match(twice.lines.err[0], /exists: the set is loaded once per deployment/);
});

test('run writes the run file the driver hands to compare', async () => {
  const { map } = fakeMap();
  const mapFile = path.join(tmp, 'map.json');
  fs.writeFileSync(mapFile, JSON.stringify(map));
  const memory = await startServer((req, body, res) => json(res, 200, { passages: [], withheld: [], incomplete: false, incompleteReasons: [], queryId: 1 }));
  const core = await startServer((req, body, res) => json(res, 200, {
    id: req.url.split('/')[2].split('?')[0], project: 'evalset', type: 'story', display_name: 'A work item', description: 'd',
    status: 'proposed', storyDetail: { acceptance_criteria: 'a' }, comments: [], artifacts: [], specification_link: null, artifact_links: [],
  }));
  servers.push(memory, core);
  const out = path.join(tmp, 'off-run.json');
  const harness = io();
  const code = await main(['run', '--set', SET_DIR, '--map', mapFile, '--label', 'off', '--memory', memory.url, '--core', core.url,
    '--out', out, '--deployment', 'unit', '--commit', 'abc123'], harness);
  assert.equal(code, 0, harness.lines.err.join('\n'));
  const run = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(run.format, RUN_FORMAT);
  assert.equal(run.label, 'off');
  assert.equal(run.deployment, 'unit');
  assert.equal(run.commit, 'abc123');
  assert.equal(run.measures.retrievalRecallAt10, 0);
  assert.equal(run.measures.abstention, 1, 'every question got no passage');
  assert.match(harness.lines.out[0], /^off: retrieval recall@10 0\.0000, prompt recall 0\.0000, abstention 1\.0000; written to /);
});
