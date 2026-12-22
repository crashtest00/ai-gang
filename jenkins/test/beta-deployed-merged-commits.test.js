'use strict';

/**
 * Record Graph REQ-05, the pipeline half — the `beta_deployed` event carries a
 * `merged_commits` list beside `pull_requests`: each promoted first-parent
 * commit's full hash and the web URL of its merged pull request (null where
 * none was found).
 *
 * Everything is taken from setup/Jenkinsfile.template as it is: the two shell
 * scripts that build the pairs and the one that builds and publishes the event
 * are extracted verbatim, as Jenkins would run them (Groovy un-escapes `\\`),
 * and *executed* under `sh -xe` with real input. Only the outside world is
 * stood in for: `git rev-list` and `gh api` are stubs on PATH answering from a
 * table, and `/agent-docs` becomes a temporary directory holding the real
 * commons tools. The publish step runs the real `gateway-publish.js`, so the
 * real `a2a-validate.js` judges the event (V7.1 I-32); the Redis connection
 * that follows validation is refused (nothing listens), which is what separates
 * "validation passed" from "validation refused" in the tool's output.
 *
 * What cannot be proved without a Jenkins instance and a GitHub repository: that
 * Jenkins runs the `sh` steps as written and that `gh` answers as the stub does.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEMPLATE = fs.readFileSync(path.join(__dirname, '..', '..', 'setup', 'Jenkinsfile.template'), 'utf8');
const TOOLS_DIR = path.join(__dirname, '..', '..', 'setup', 'commons', 'tools');

const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
const SHA_3 = '3'.repeat(40);
const PR_A = 'https://github.com/crashtest00/vertair/pull/231';
const PR_B = 'https://github.com/crashtest00/vertair/pull/232';

// The `'''` shell script of the Groovy step whose text contains `marker`, as
// the shell receives it.
function scriptContaining(marker) {
  const at = TEMPLATE.indexOf(marker);
  assert.notEqual(at, -1, `the template must still contain ${marker}`);
  const open = TEMPLATE.lastIndexOf("'''", at);
  const end = TEMPLATE.indexOf("'''", at);
  assert.ok(open !== -1 && end !== -1 && open < at && at < end, `${marker} must sit inside a ''' script`);
  return TEMPLATE.slice(open + 3, end).replace(/\\\\/g, '\\');
}

const MERGED_SCRIPT = scriptContaining('for sha in $(git rev-list');
const PRS_SCRIPT = scriptContaining('for pair in $PROMOTE_MERGED; do');
const PUBLISH_SCRIPT = scriptContaining('type:"beta_deployed"');

function redisModulePath() {
  const candidates = [path.join(__dirname, '..', '..', 'services', 'scrummaster', 'node_modules')];
  try {
    candidates.push(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim());
  } catch { /* only needed to find `redis` */ }
  const found = candidates.find(dir => dir && fs.existsSync(path.join(dir, 'redis')));
  assert.ok(found, 'the `redis` package must be resolvable to run the real publish tool');
  return found;
}

const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merged-commits-'));
  dirs.push(dir);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const agentDocs = path.join(dir, 'agent-docs');
  fs.mkdirSync(path.join(agentDocs, 'commons'), { recursive: true });
  fs.cpSync(TOOLS_DIR, path.join(agentDocs, 'commons', 'tools'), {
    recursive: true, filter: src => !src.endsWith('.test.js'),
  });
  return { dir, bin, agentDocs };
}

// Stubs for the two outside lookups. `git rev-list` lists `commits`; `gh api
// .../commits/<sha>/pulls` answers `prs[sha]`: a URL, '' (no merged PR), or
// 'FAIL' (the lookup itself fails).
function stubLookups(ws, commits, prs) {
  fs.writeFileSync(path.join(ws.bin, 'git'), `#!/bin/sh\nprintf '%s\\n' ${commits.join(' ')}\n`, { mode: 0o755 });
  const table = Object.entries(prs).map(([sha, url]) => `${sha}) answer='${url}' ;;`).join('\n');
  fs.writeFileSync(path.join(ws.bin, 'gh'), [
    '#!/bin/sh',
    'sha=$(printf "%s" "$2" | sed "s|.*/commits/||; s|/pulls||")',
    'case "$sha" in',
    table,
    '*) answer="" ;;',
    'esac',
    '[ "$answer" = FAIL ] && exit 1',
    '[ -n "$answer" ] && echo "$answer"',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });
}

function sh(ws, script, env) {
  const file = path.join(ws.dir, `step-${dirs.length}-${Math.random().toString(36).slice(2)}.sh`);
  fs.writeFileSync(file, script.split('/agent-docs').join(ws.agentDocs));
  const result = spawnSync('sh', ['-xe', file], {
    cwd: ws.dir,
    encoding: 'utf8',
    env: { PATH: `${ws.bin}:${process.env.PATH}`, NODE_PATH: redisModulePath(), ...env },
  });
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr, output: `${result.stdout}\n${result.stderr}` };
}

// The two list-building steps, in the template's order.
function buildPairs(ws, commits, prs) {
  stubLookups(ws, commits, prs);
  const merged = sh(ws, MERGED_SCRIPT, { PROMOTE_SHA: commits[commits.length - 1] });
  assert.equal(merged.status, 0, merged.output);
  const promoteMerged = merged.stdout;
  const promotePrs = sh(ws, PRS_SCRIPT, { PROMOTE_MERGED: promoteMerged });
  assert.equal(promotePrs.status, 0, promotePrs.output);
  return { promoteMerged, promotePrs: promotePrs.stdout };
}

function publish(ws, env) {
  return sh(ws, PUBLISH_SCRIPT, {
    PROJECT_NAME: 'hello-world',
    PUBLISH_FAILURE_MARKER: path.join(ws.dir, 'publish-failures'),
    DEPLOYED_SHA: SHA_3,
    BUILD_IDENTIFIER: 'hello-world-3333333-7',
    BUILD_URL: 'https://ci.test/job/dev/7/',
    BETA_URL: 'https://hello-world.beta.example.com',
    REDIS_HOST: '127.0.0.1', REDIS_PORT: '1',
    ...env,
  });
}

// The event as the template's `jq` builds it: the publish script run with
// `node .../gateway-publish.js` replaced by `cat`, so its stdout is the event.
function builtEvent(ws, env) {
  const script = PUBLISH_SCRIPT.replace(/node \/agent-docs\/commons\/tools\/gateway-publish\.js "\$PROJECT_NAME" -/, 'cat');
  assert.notEqual(script, PUBLISH_SCRIPT, 'the publish pipeline must still end in gateway-publish.js');
  const result = sh(ws, script, {
    PROJECT_NAME: 'hello-world', PUBLISH_FAILURE_MARKER: path.join(ws.dir, 'm'),
    DEPLOYED_SHA: SHA_3, BUILD_IDENTIFIER: 'b-7', BUILD_URL: 'https://ci.test/job/dev/7/',
    BETA_URL: 'https://hello-world.beta.example.com', ...env,
  });
  assert.equal(result.status, 0, result.output);
  return JSON.parse(result.stdout);
}

const COMMITS = [SHA_1, SHA_2, SHA_3];
const LOOKUPS = { [SHA_1]: PR_A, [SHA_2]: '', [SHA_3]: PR_B };

test('the template renders merged_commits into the beta_deployed publish, beside pull_requests', () => {
  assert.match(PUBLISH_SCRIPT, /--argjson merged "\$MERGED_JSON"/);
  assert.match(PUBLISH_SCRIPT,
    /'\{type:"beta_deployed",pull_requests:\$prs,merged_commits:\$merged,deployed_sha:\$sha,/,
    'merged_commits is a field of the event the jq builds');
  assert.match(PUBLISH_SCRIPT, /gateway-publish\.js "\$PROJECT_NAME" -/, 'and that event is the one published');
});

test('the pair-building step records each promoted commit with its merged pull request, or the bare hash', () => {
  const ws = workspace();
  const { promoteMerged, promotePrs } = buildPairs(ws, COMMITS, LOOKUPS);
  assert.equal(promoteMerged, `${SHA_1}=${PR_A} ${SHA_2} ${SHA_3}=${PR_B}`);
  assert.equal(promotePrs, `${PR_A} ${SHA_2} ${PR_B}`, 'pull_requests keeps its pre-pairing form: the PR URL, or the bare SHA');
});

test('a lookup that fails carries the bare hash and does not stop the step', () => {
  const ws = workspace();
  const { promoteMerged, promotePrs } = buildPairs(ws, [SHA_1, SHA_2], { [SHA_1]: 'FAIL', [SHA_2]: PR_B });
  assert.equal(promoteMerged, `${SHA_1} ${SHA_2}=${PR_B}`);
  assert.equal(promotePrs, `${SHA_1} ${PR_B}`);
});

test('two promoted commits of one pull request keep both pairs and list the pull request once', () => {
  const ws = workspace();
  const { promoteMerged, promotePrs } = buildPairs(ws, [SHA_1, SHA_2], { [SHA_1]: PR_A, [SHA_2]: PR_A });
  assert.equal(promoteMerged, `${SHA_1}=${PR_A} ${SHA_2}=${PR_A}`);
  assert.equal(promotePrs, PR_A);
});

test('the jq builds merged_commits as {sha, pull_request} objects, null where no pull request was found', () => {
  const ws = workspace();
  const { promoteMerged, promotePrs } = buildPairs(ws, COMMITS, LOOKUPS);
  const event = builtEvent(ws, { PROMOTE_MERGED: promoteMerged, PROMOTE_PRS: promotePrs });

  assert.deepEqual(event.merged_commits, [
    { sha: SHA_1, pull_request: PR_A },
    { sha: SHA_2, pull_request: null },
    { sha: SHA_3, pull_request: PR_B },
  ]);
  assert.deepEqual(event.pull_requests, [PR_A, SHA_2, PR_B]);
  assert.equal(event.type, 'beta_deployed');
  assert.equal(event.deployed_sha, SHA_3);
});

test('nothing promoted gives an empty merged_commits list, not an invalid event', () => {
  const ws = workspace();
  const event = builtEvent(ws, { PROMOTE_MERGED: '', PROMOTE_PRS: '' });
  assert.deepEqual(event.merged_commits, []);
  assert.deepEqual(event.pull_requests, []);
});

test('I-32: the real gateway-publish.js and a2a-validate.js accept the event with merged_commits', () => {
  const ws = workspace();
  const { promoteMerged, promotePrs } = buildPairs(ws, COMMITS, LOOKUPS);
  const run = publish(ws, { PROMOTE_MERGED: promoteMerged, PROMOTE_PRS: promotePrs });

  // Validation runs before the connection is opened. Not "Refused" and a
  // failure at the connection means the validator passed the event.
  assert.doesNotMatch(run.output, /Refused/, run.output);
  assert.match(run.output, /unreachable|Failed to durably enqueue/, 'the publish got as far as the (absent) Redis');
});

test('I-32 control: the same publish path refuses an event whose required field is missing, so the pass above is not vacuous', () => {
  const ws = workspace();
  const { promoteMerged, promotePrs } = buildPairs(ws, COMMITS, LOOKUPS);
  const run = publish(ws, { PROMOTE_MERGED: promoteMerged, PROMOTE_PRS: promotePrs, BUILD_IDENTIFIER: '' });
  assert.match(run.output, /Refused/);
  assert.match(run.output, /build_identifier/);
});
