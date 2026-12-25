'use strict';

/**
 * REQ-03's Jenkins half — a `pipeline_retry` construction failure reaches the
 * build's status without aborting the pipeline-failure handler's per-ticket
 * loop (V5.0 Deterministic Gateway Message Tooling REQ-03).
 *
 * The mechanism is split in two, because a shell loop cannot set a Groovy build
 * result: the loop records each ticket whose construction failed in a marker
 * file and carries on, and the enclosing `script` block marks the build
 * UNSTABLE when the marker exists. This file proves both halves as far as they
 * can be proved without a Jenkins instance:
 *
 *  - the `script` block's half is asserted against the template's own text,
 *    which is all a Groovy build result can be checked against here;
 *  - the shell's half is *executed*. The `sh` script is extracted from
 *    setup/Jenkinsfile.template verbatim and run under `sh -xe`, the way
 *    Jenkins runs it, with one substitution: the `/agent-docs` bind mount
 *    becomes a temporary directory.
 *
 * Run A uses the real publish tool, whose refusal path never opens a Redis
 * connection, so the real field-naming message and the real non-zero exit are
 * what the shell sees. Runs B and C stub the tool, because a *successful*
 * publish needs a Redis this suite has none of; the tool's own accept/refuse
 * behaviour against real Redis is covered by
 * setup/commons/tools/a2a-validate.test.js.
 *
 * **From v5.2 the handler publishes one message, not one per ticket**
 * (Canonical Delivery State REQ-01). The message carries the promoted pull
 * requests in place of the tracker key the deleted tracker-key regex used to
 * find; `core` resolves each reference to a work item, appends the failure
 * comment there, and publishes a retry per work item with the canonical id.
 * So there is no per-ticket loop left to prove visits every ticket, and no
 * tracker `curl` left to stub — what remains is the construction, the marker,
 * and the UNSTABLE result.
 *
 * The `timeout` step that bounds the whole handler (V5.0 audit row 9) is
 * asserted the same way the `script` block's half is — against the template's
 * own text, plus a brace match proving the `sh` block and the marker check are
 * both inside it. Only a Jenkins instance can prove the step actually fires.
 *
 * What remains unproved without a Jenkins instance: that Jenkins' own
 * `fileExists`/`readFile`/`currentBuild.result`/`timeout` steps behave as
 * written, and that a build ends UNSTABLE rather than green or red.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEMPLATE_PATH = path.join(__dirname, '..', '..', 'setup', 'Jenkinsfile.template');
const TOOLS_DIR = path.join(__dirname, '..', '..', 'setup', 'commons', 'tools');
const TEMPLATE = fs.readFileSync(TEMPLATE_PATH, 'utf8');
// Source's own pipeline, the repository-root Jenkinsfile. It is the template
// with documented differences that keep clear of the failure handler's
// checkout path, so the BF-057 tests below run against both (BF-083).
const ROOT_JENKINSFILE_PATH = path.join(__dirname, '..', '..', 'Jenkinsfile');
const ROOT_JENKINSFILE = fs.readFileSync(ROOT_JENKINSFILE_PATH, 'utf8');

// The `post { failure { ... } }` handler's shell script is the last `sh '''`
// block in the template. Groovy has already un-escaped `\\` by the time the
// shell sees it, so this does the same.
function postFailureShellScript(source = TEMPLATE) {
  const open = source.lastIndexOf("sh '''");
  assert.notEqual(open, -1, 'the pipeline must still have an sh block in its failure handler');
  const bodyStart = open + "sh '''".length;
  const end = source.indexOf("'''", bodyStart);
  assert.notEqual(end, -1);
  return source.slice(bodyStart, end).replace(/\\\\/g, '\\');
}

// Everything the template says about the marker, and what the script block
// does with it.
const postBlock = source => source.slice(source.indexOf('post {'));
const POST_BLOCK = postBlock(TEMPLATE);

// The body of the `{ ... }` block opened at or after `from`, by brace match.
// Groovy has to balance its braces to parse at all, and the brace-bearing
// string literals inside this handler (`jq` filters, the shell's `|| { ...; }`)
// each balance too, so a plain count is enough to say what a step encloses.
function blockBodyAt(text, from) {
  const open = text.indexOf('{', from);
  assert.notEqual(open, -1, 'the step must open a block');
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(open + 1, i);
  }
  throw new Error('unbalanced braces in the post block');
}

// The same block with its comment lines dropped, so an assertion about what the
// handler *does* is not answered by a comment saying it does not.
const withoutComments = text => text.split('\n').filter(line => !line.trim().startsWith('//')).join('\n');
const POST_BLOCK_CODE = withoutComments(POST_BLOCK);

function redisModulePath() {
  const candidates = [
    path.join(__dirname, '..', '..', 'services', 'scrummaster', 'node_modules'),
  ];
  try {
    candidates.push(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim());
  } catch { /* npm is not required for the rest of this file */ }
  const found = candidates.find(dir => dir && fs.existsSync(path.join(dir, 'redis')));
  assert.ok(found, 'the `redis` package must be resolvable to run the real publish tool');
  return found;
}

const runDirs = [];
after(() => {
  for (const dir of runDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * Lay out one run: a stand-in for the `/agent-docs` bind mount, a stub `curl`
 * on PATH, and the extracted script with `/agent-docs` repointed.
 */
function prepareRun({ realTool, stubExitsFor = [], source = TEMPLATE }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-retry-'));
  runDirs.push(dir);
  const agentDocs = path.join(dir, 'agent-docs');
  const toolsDir = path.join(agentDocs, 'commons', 'tools');
  fs.mkdirSync(toolsDir, { recursive: true });

  if (realTool) {
    fs.cpSync(TOOLS_DIR, toolsDir, { recursive: true, filter: src => !src.endsWith('.test.js') });
  } else {
    // A stand-in for the durable write only: it refuses a payload naming any
    // of the pull requests in `stubExitsFor` the way the real tool refuses a
    // malformed payload — a field-naming message on stderr and a non-zero
    // exit — and records the rest as published.
    fs.writeFileSync(path.join(toolsDir, 'gateway-publish.js'), [
      '#!/usr/bin/env node',
      "const fs = require('fs');",
      "const payload = JSON.parse(fs.readFileSync(0, 'utf8'));",
      `const refuse = ${JSON.stringify(stubExitsFor)};`,
      'if ((payload.pull_requests || []).some(r => refuse.includes(r))) {',
      "  console.error('[gateway-publish] Refused: this pipeline_retry payload is not valid, so nothing was published:');",
      "  console.error('  - pull_requests must be an array of pull-request URLs for a \"pipeline_retry\" message');",
      '  process.exit(1);',
      '}',
      "fs.appendFileSync(process.env.PUBLISH_LOG, JSON.stringify(payload.pull_requests) + '\\n');",
      "fs.appendFileSync(process.env.PUBLISH_LOG + '.payloads', JSON.stringify(payload) + '\\n');",
      "console.log('Accepted: ' + (payload.pull_requests || []).join(' '));",
      '',
    ].join('\n'));
  }

  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);

  const script = path.join(dir, 'post-failure.sh');
  fs.writeFileSync(script, postFailureShellScript(source).split('/agent-docs').join(agentDocs));

  return { dir, script, bin, publishLog: path.join(dir, 'published.txt'), marker: path.join(dir, 'marker') };
}

function runLoop(run, {
  pullRequests, buildUrl = 'https://ci.test/job/dev/42/', failedStage, jenkinsHome, jobName,
  failureText = 'Pipeline failed on the post-merge dev build.', checkoutFailed, cwd = run.dir,
}) {
  fs.writeFileSync(run.publishLog, '');
  fs.rmSync(`${run.publishLog}.payloads`, { force: true });
  const result = spawnSync('sh', ['-xe', run.script], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: `${run.bin}:${process.env.PATH}`,
      NODE_PATH: redisModulePath(),
      FAILED_PRS: pullRequests.join(' '),
      FAILURE_TEXT: failureText,
      RETRY_FAILURE_MARKER: run.marker,
      PUBLISH_LOG: run.publishLog,
      PROJECT_NAME: 'hello-world',
      BUILD_URL: buildUrl,
      BUILD_NUMBER: '42',
      ...(failedStage === undefined ? {} : { FAILED_STAGE: failedStage }),
      ...(checkoutFailed ? { CHECKOUT_FAILED: '1' } : {}),
      ...(jenkinsHome ? { JENKINS_HOME: jenkinsHome } : {}),
      ...(jobName ? { JOB_NAME: jobName } : {}),
    },
  });
  const payloadFile = `${run.publishLog}.payloads`;
  return {
    payloads: fs.existsSync(payloadFile)
      ? fs.readFileSync(payloadFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
      : [],
    status: result.status,
    output: `${result.stdout}\n${result.stderr}`,
    marker: fs.existsSync(run.marker) ? fs.readFileSync(run.marker, 'utf8').split('\n').filter(Boolean) : null,
    published: fs.readFileSync(run.publishLog, 'utf8').split('\n').filter(Boolean),
  };
}

// ---------------------------------------------------------------------------
// The script block's half — asserted against the template's own text
// ---------------------------------------------------------------------------

test('REQ-03: the failure handler marks the build UNSTABLE when, and only when, the marker exists', () => {
  assert.match(POST_BLOCK, /"RETRY_FAILURE_MARKER=\.pipeline-retry-failures"/,
    'the marker path is passed into the shell through withEnv');
  assert.match(POST_BLOCK, /if \(fileExists\(env\.RETRY_FAILURE_MARKER\)\) \{/,
    'the UNSTABLE result is conditional on the marker existing');
  assert.match(POST_BLOCK, /readFile\(env\.RETRY_FAILURE_MARKER\)/,
    'the tickets that failed are read back out of the marker');
  assert.match(POST_BLOCK, /currentBuild\.result = 'UNSTABLE'/,
    'the build result is set to UNSTABLE, not left green');
  assert.ok(
    POST_BLOCK.indexOf("currentBuild.result = 'UNSTABLE'") > POST_BLOCK.indexOf('if (fileExists(env.RETRY_FAILURE_MARKER))'),
    'UNSTABLE is inside the marker-exists branch'
  );
});

test('row 9: the failure handler runs under a timeout step, so an unreachable Redis cannot hang the build for ever', () => {
  // Redis unreachable used to mean gateway-publish.js retried for ever inside
  // this `sh`, with no bound anywhere: not on the step, not in `options`, and
  // `disableConcurrentBuilds()` then queues every later dev build behind it.
  assert.doesNotMatch(TEMPLATE.slice(TEMPLATE.indexOf('options {'), TEMPLATE.indexOf('environment {')), /timeout\(/,
    'the pipeline options set no global timeout, so the handler needs its own');

  const at = POST_BLOCK_CODE.search(/timeout\(time: \d+, unit: '(SECONDS|MINUTES|HOURS)'\)/);
  assert.notEqual(at, -1, "the failure handler must be wrapped in a Jenkins `timeout` step");

  const bounded = blockBodyAt(POST_BLOCK_CODE, at);
  assert.match(bounded, /withEnv\(\[/, 'the timeout encloses the withEnv block, not just part of it');
  assert.ok(bounded.includes("sh '''"), 'the per-ticket shell loop runs inside the timeout');
  assert.ok(bounded.includes('fileExists(env.RETRY_FAILURE_MARKER)'),
    'the marker check runs inside the timeout too');
  assert.ok(bounded.includes("currentBuild.result = 'UNSTABLE'"),
    'so does the UNSTABLE result it sets');

  // Minutes, not hours: the point is that a queued dev build waits minutes at
  // worst. The publish tool itself gives up in seconds (its own
  // reconnectStrategy), so this only ever catches something else hanging.
  const [, value, unit] = POST_BLOCK_CODE.match(/timeout\(time: (\d+), unit: '(SECONDS|MINUTES|HOURS)'\)/);
  assert.equal(unit, 'MINUTES');
  assert.ok(Number(value) <= 15, `the handler's bound must stay small, got ${value} ${unit}`);
});

test('row 9: both commons publish entry points bound their own Redis connection', () => {
  for (const tool of ['gateway-publish.js', 'a2a-submit.js']) {
    const source = fs.readFileSync(path.join(TOOLS_DIR, tool), 'utf8');
    assert.match(source, /connectTimeout/, `${tool} must bound the TCP connect`);
    assert.match(source, /reconnectStrategy/, `${tool} must bound the retry loop`);
    assert.match(source, /socket: boundedSocket\(redisUrl\)/,
      `${tool} must pass those options to createClient, not merely define them`);
  }
});

test('REQ-03: the failure handler never aborts — no error() and no exit in the shell', () => {
  assert.doesNotMatch(POST_BLOCK_CODE, /\berror\(/,
    "error() would swallow the retry signal (Jenkinsfile.template's own best-effort guarantee)");
  const script = postFailureShellScript();
  assert.doesNotMatch(script, /\bexit\b/, 'the shell must not exit early');
  assert.match(script, /\|\| \{ echo "WARN: could not publish pipeline_retry for \$FAILED_PRS" >&2; echo "\$FAILED_PRS" >> "\$RETRY_FAILURE_MARKER"; \}/,
    'a failed construction warns and records the references, then the handler finishes');
  assert.match(script, /^\s*rm -f "\$RETRY_FAILURE_MARKER"/m,
    'the marker is cleared first, so it only ever describes this run');
});

test('V5.2 REQ-01: the failure handler names pull requests and no tracker key', () => {
  const script = postFailureShellScript();
  assert.match(script, /pull_requests:\$prs/, 'the message carries the promoted pull requests');
  // Positive shape, not an absence check: the payload `jq` builds is these
  // five fields (type, pull_requests, failure_text, build_url, build_number)
  // plus, from BF-027, the failing stage and the log tail when there are
  // any, plus, from Delivery Monitoring REQ-06 and REQ-08, the branches, the
  // infrastructure mark and the head commit, and nothing else — proving the PR-based shape without naming any
  // retired tracker literal, which a grep for one would otherwise find
  // inside this very assertion.
  assert.match(script,
    /'\{type:"pipeline_retry",pull_requests:\$prs,failure_text:\$t,build_url:\$u,build_number:\$n\}\s*\+ \(if \$stage != "" then \{failed_stage:\$stage\} else \{\} end\)\s*\+ \(if \$log != "" then \{failure_log:\$log\} else \{\} end\)\s*\+ \(if \$branches != \{\} then \{branches:\$branches\} else \{\} end\)\s*\+ \(if \$infrastructure != "" then \{infrastructure:true\} else \{\} end\)\s*\+ \(if \$head != "" then \{head_commit:\$head\} else \{\} end\)'/,
    'the payload is built from these five fields, the two optional BF-027 fields and the three optional Delivery Monitoring fields, with no further field appended');
  assert.doesNotMatch(script, /\bcurl\b/,
    'Jenkins writes to no tracker here — core appends the failure comment through its own comment path');
  assert.match(TEMPLATE, /FAILED_PRS=\$\{promotedPrs\.join\(' '\)\}/,
    "the handler's one input is the promoted pull-request list built above, not a second, tracker-shaped variable");
  assert.doesNotMatch(TEMPLATE, /\[A-Z\]\[A-Z0-9\]\+-\[0-9\]\+/,
    'both tracker-key regex sites are removed, not relocated');
});

test('V5.2 REQ-01: the dev build publishes one beta_deployed event, and a failed publish marks it UNSTABLE', () => {
  const stage = TEMPLATE.slice(TEMPLATE.indexOf("stage('Publish the beta deployment')"), TEMPLATE.indexOf('post {'));
  assert.ok(stage.length > 0, 'the dev build must have a beta-deployment publish stage');

  // REQ-01's payload: the promoted pull requests, the deployed SHA, the
  // build identifier, the build url, and the beta url Jenkins builds from
  // the project name and core cannot derive.
  assert.match(stage, /type:"beta_deployed"/);
  for (const field of ['pull_requests:\\$prs', 'deployed_sha:\\$sha', 'build_identifier:\\$build',
                        'build_url:\\$url', 'beta_url:\\$beta']) {
    assert.match(stage, new RegExp(field), `the event must carry ${field}`);
  }
  assert.match(stage, /node \/agent-docs\/commons\/tools\/gateway-publish\.js "\$PROJECT_NAME" -/,
    'published through the commons raw entry point, which validates it before the write');

  // The failed publish is caught in the shell and the stage then sets
  // UNSTABLE, so it never triggers the failure handler's pipeline_retry.
  assert.match(stage, /\|\| \{ echo "WARN: could not publish beta_deployed/);
  assert.match(stage, /if \(fileExists\(env\.PUBLISH_FAILURE_MARKER\)\) \{/);
  assert.match(stage, /currentBuild\.result = 'UNSTABLE'/);
  assert.doesNotMatch(stage, /\berror\(/, 'a failed publish must not fail the build');
  assert.doesNotMatch(stage, /\bcurl\b/, 'no tracker write survives in the dev build');
});

test('REQ-06: the loop still publishes through the commons raw entry point', () => {
  assert.match(postFailureShellScript(), /node \/agent-docs\/commons\/tools\/gateway-publish\.js "\$PROJECT_NAME" -/,
    'the payload is piped to the raw file/stdin entry point at its commons path');
});

// ---------------------------------------------------------------------------
// The loop's half — executed
// ---------------------------------------------------------------------------

const PR_1 = 'https://github.com/org/repo/pull/1';
const PR_2 = 'https://github.com/org/repo/pull/2';

test('REQ-03: the real publish tool refuses a malformed payload, the handler finishes, and the marker records it', () => {
  const run = prepareRun({ realTool: true });
  // An empty BUILD_URL is what a broken interpolation produces; the real tool
  // refuses the resulting payload before it opens any connection.
  const result = runLoop(run, { pullRequests: [PR_1, PR_2], buildUrl: '' });

  assert.equal(result.status, 0, `the handler must finish: ${result.output}`);
  assert.match(result.output, /build_url must be a non-empty string when present on a "pipeline_retry" message/,
    "the tool's own field-naming message is in the build output");
  assert.match(result.output, /WARN: could not publish pipeline_retry/);
  assert.deepEqual(result.marker, [`${PR_1} ${PR_2}`],
    'the references that went unpublished are recorded, so the script block can name them');
});

test('V5.2 REQ-01: the published message carries every promoted pull request in one payload', () => {
  const run = prepareRun({ realTool: false });
  const result = runLoop(run, { pullRequests: [PR_1, PR_2] });

  assert.equal(result.status, 0, result.output);
  assert.equal(result.marker, null, 'no marker means the script block leaves the build result alone');
  assert.deepEqual(result.published, [JSON.stringify([PR_1, PR_2])],
    'one message, naming both — core resolves each reference and publishes a retry per work item');
});

test("V5.2 REQ-01: a reference the tool refuses costs the whole message, and the marker says so", () => {
  const run = prepareRun({ realTool: false, stubExitsFor: [PR_2] });
  const result = runLoop(run, { pullRequests: [PR_1, PR_2] });

  assert.equal(result.status, 0, `the handler must finish: ${result.output}`);
  assert.deepEqual(result.marker, [`${PR_1} ${PR_2}`]);
  assert.deepEqual(result.published, [], 'nothing was published');
  assert.match(result.output, /pull_requests must be an array of pull-request URLs/);
});

test('REQ-03: a marker left behind by an earlier build does not make this one UNSTABLE', () => {
  const run = prepareRun({ realTool: false });
  fs.writeFileSync(run.marker, 'https://github.com/org/repo/pull/99\n');
  const result = runLoop(run, { pullRequests: [PR_1] });

  assert.equal(result.status, 0, result.output);
  assert.equal(result.marker, null, "the handler's `rm -f` cleared the stale marker");
  assert.deepEqual(result.published, [JSON.stringify([PR_1])]);
});

// ---------------------------------------------------------------------------
// BF-027 — the failing stage and the log tail travel in the message
// ---------------------------------------------------------------------------

const { validateGatewayPayload } = require(path.join(TOOLS_DIR, 'a2a-validate.js'));

// A build log as Jenkins writes it: console-note markup (ESC[8mha:...ESC[0m)
// ahead of some lines, colour codes on others.
function writeBuildLog(jenkinsHome, jobName, buildNumber, lines) {
  const [parent, leaf] = [jobName.slice(0, jobName.lastIndexOf('/')), jobName.slice(jobName.lastIndexOf('/') + 1)];
  const dir = path.join(jenkinsHome, 'jobs', parent.split('/').join('/jobs/'), 'branches', leaf, 'builds', String(buildNumber));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'log'), lines.join('\n') + '\n');
}

test('BF-027: the template records each stage it enters, and the handler passes the last one to the shell', () => {
  for (const stage of ['Resolve', 'Install', 'Test', 'Build', 'Queue merge to dev',
                        'Promote to beta and deploy', 'Publish the beta deployment']) {
    const at = TEMPLATE.indexOf(`stage('${stage}')`);
    assert.notEqual(at, -1, `stage ${stage} exists`);
    const steps = TEMPLATE.slice(TEMPLATE.indexOf('steps {', at), TEMPLATE.indexOf('steps {', at) + 120);
    assert.match(steps, new RegExp(`script \\{ env\\.CURRENT_STAGE = '${stage}' \\}`), `${stage} records itself first`);
  }
  // The stage the shell is given is the last one recorded, or -- from BF-057 --
  // Jenkins' own checkout stage for a PR build that recorded none.
  assert.match(POST_BLOCK_CODE, /def failedStage = env\.CURRENT_STAGE \?: \(checkoutFailed \? 'Declarative: Checkout SCM' : ''\)/);
  assert.match(POST_BLOCK, /"FAILED_STAGE=\$\{failedStage\}"/);
});

test('BF-027: a failed build publishes the failing stage and the cleaned tail of its log', () => {
  const run = prepareRun({ realTool: false });
  const jenkinsHome = path.join(run.dir, 'jenkins_home');
  const jobName = 'hello-world-pipeline/PR-12';
  const lines = [];
  for (let i = 1; i <= 60; i++) lines.push(`line ${i}`);
  lines.push('\x1b[8mha:AAAAbase64+/==\x1b[0m\x1b[31mnpm ERR! test failed\x1b[0m');
  lines.push('ERROR: script returned exit code 1');
  writeBuildLog(jenkinsHome, jobName, 42, lines);

  const result = runLoop(run, { pullRequests: [PR_1], failedStage: 'Test', jenkinsHome, jobName });

  assert.equal(result.status, 0, result.output);
  assert.equal(result.payloads.length, 1);
  const payload = result.payloads[0];
  assert.equal(payload.failed_stage, 'Test');
  const tail = payload.failure_log.split('\n').filter(Boolean);
  assert.equal(tail.length, 40, 'the last 40 lines, no more');
  assert.equal(tail[tail.length - 1], 'ERROR: script returned exit code 1');
  assert.equal(tail[tail.length - 2], 'npm ERR! test failed', 'console markup and colour codes are removed');
  assert.ok(!payload.failure_log.includes('line 1\n'), 'older lines are cut off');
});

test('BF-027: the log tail is bounded in bytes', () => {
  const run = prepareRun({ realTool: false });
  const jenkinsHome = path.join(run.dir, 'jenkins_home');
  const jobName = 'p/PR-3';
  writeBuildLog(jenkinsHome, jobName, 42, Array.from({ length: 40 }, (_, i) => `${i}:` + 'x'.repeat(500)));
  const result = runLoop(run, { pullRequests: [PR_1], failedStage: 'Build', jenkinsHome, jobName });
  assert.ok(Buffer.byteLength(result.payloads[0].failure_log) <= 4000);
});

test('BF-027: with no readable log and no recorded stage the message is what it was before', () => {
  const run = prepareRun({ realTool: false });
  const result = runLoop(run, { pullRequests: [PR_1], jenkinsHome: path.join(run.dir, 'nowhere'), jobName: 'p/PR-3' });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(Object.keys(result.payloads[0]).sort(),
    ['build_number', 'build_url', 'failure_text', 'pull_requests', 'type']);
});

test('BF-027: the real validator accepts the payload with the two new fields', () => {
  const run = prepareRun({ realTool: false });
  const jenkinsHome = path.join(run.dir, 'jenkins_home');
  writeBuildLog(jenkinsHome, 'p/PR-3', 42, ['boom']);
  const result = runLoop(run, { pullRequests: [PR_1], failedStage: 'Test', jenkinsHome, jobName: 'p/PR-3' });
  assert.deepEqual(validateGatewayPayload(result.payloads[0]), result.payloads[0]);
});

// ---------------------------------------------------------------------------
// BF-057 — a PR build that fails at checkout still publishes its retry
// ---------------------------------------------------------------------------
//
// The declarative checkout runs before any stage, so when it fails Resolve
// never runs and PROMOTE_PRS is never set. The Groovy half (the CHANGE_URL
// fallback, the checkout-failed flag and the stage name) is asserted against
// the template's text, as the script block's other decisions are above; the
// shell half, which reads the checkout's own error out of the log, is executed.
//
// BF-083: Source's own root Jenkinsfile kept the old shape after BF-057 fixed
// the template, so every test in this section runs against both files. Each
// reads its own file's text, and each executed run extracts its own file's
// shell.

const PR_7 = 'https://github.com/org/repo/pull/7';

// What the git plugin writes when a PR build's clone fails, followed by more
// than 40 lines of stack trace and the checkout giving up.
function checkoutFailureLog() {
  const lines = [
    'Started by GitHub push',
    ' > git init /var/jenkins_home/workspace/p_PR-7 # timeout=10',
    "ERROR: Error cloning remote repo 'origin'",
    'hudson.plugins.git.GitException: Command "git fetch --tags --force --progress -- https://github.com/org/repo.git +refs/pull/7/head:refs/remotes/origin/PR-7" returned status code 128:',
  ];
  for (let i = 0; i < 50; i++) lines.push(`\tat org.jenkinsci.plugins.gitclient.Frame${i}(Frame.java:${i})`);
  lines.push('ERROR: Maximum checkout retry attempts reached, aborting');
  lines.push('[Pipeline] // stage');
  return lines;
}

// The review of PR #279: when the declarative checkout fails, Jenkins runs
// `post` outside the agent (pipeline-model-definition's ModelInterpreter runs
// it from its `finally`, after inDeclarativeAgent has released the node), so a
// workspace step there has no node, and the `environment` directive -- applied
// inside the agent -- has not set PROJECT_NAME either.

// The body of the `if (checkoutFailed) {` branch and of its `else`.
function checkoutBranches(code) {
  const at = code.search(/if \(checkoutFailed\) \{\s*node \{/);
  assert.notEqual(at, -1, 'the handler branches on checkoutFailed to choose where the publish runs');
  const failed = blockBodyAt(code, at);
  const afterFailed = code.indexOf(failed, at) + failed.length + 1;
  const rest = code.slice(afterFailed);
  assert.match(rest, /^\s*else \{/, 'the branch has an else');
  return { failed, ordinary: blockBodyAt(code, afterFailed) };
}

const PIPELINES = [
  { label: 'setup/Jenkinsfile.template', source: TEMPLATE, projectName: 'TODO_PROJECT_NAME' },
  { label: 'root Jenkinsfile', source: ROOT_JENKINSFILE, projectName: 'vertair-source' },
];

for (const { label, source, projectName } of PIPELINES) {
  const block = postBlock(source);
  const code = withoutComments(block);

  test(`BF-057 (${label}): a PR build that entered no stage falls back to CHANGE_URL before the publish guard`, () => {
    const fallback = code.search(
      /if \(!promotedPrs && env\.CHANGE_ID && env\.CHANGE_URL\) \{\s*promotedPrs = \[env\.CHANGE_URL\]\s*\}/);
    assert.notEqual(fallback, -1, 'an empty PROMOTE_PRS on a PR build is replaced by the PR the job itself carries');
    const guard = code.indexOf('if (promotedPrs) {');
    assert.ok(fallback > code.indexOf('def promotedPrs = (env.PROMOTE_PRS'), 'after PROMOTE_PRS is read');
    assert.ok(fallback < guard, 'before the guard that used to skip the publish');

    assert.match(code, /def checkoutFailed = env\.CHANGE_ID && !env\.CURRENT_STAGE/,
      'a PR build that recorded no stage failed before its first one, which is the checkout');
    assert.match(code,
      /if \(checkoutFailed\) \{\s*what = "Pipeline failed at checkout, before its first stage, on the PR build \(PR #\$\{env\.CHANGE_ID\}, \$\{env\.CHANGE_BRANCH\}\)\."/,
      'the failure text says the checkout failed, ahead of the generic PR text');
    assert.match(block, /"CHECKOUT_FAILED=\$\{checkoutFailed \? '1' : ''\}"/,
      'the shell is told, so it can add the checkout error');
    // The fallback must not reach a dev build: it has no CHANGE_ID, and its pull
    // requests come only from Resolve.
    assert.doesNotMatch(code, /promotedPrs = \[env\.CHANGE_URL\]\s*\}\s*else/);
  });


  test(`BF-057 (${label}): a checkout failure publishes pipeline_retry for the PR, with the checkout error as its failure text`, () => {
    const run = prepareRun({ realTool: false, source });
    const jenkinsHome = path.join(run.dir, 'jenkins_home');
    const jobName = 'p/PR-7';
    writeBuildLog(jenkinsHome, jobName, 42, checkoutFailureLog());
    const result = runLoop(run, {
      pullRequests: [PR_7], jenkinsHome, jobName, checkoutFailed: true,
      failedStage: 'Declarative: Checkout SCM',
      failureText: 'Pipeline failed at checkout, before its first stage, on the PR build (PR #7, feature/x).',
    });

    assert.equal(result.status, 0, result.output);
    assert.equal(result.marker, null, result.output);
    assert.equal(result.payloads.length, 1);
    const payload = result.payloads[0];
    assert.equal(payload.type, 'pipeline_retry');
    assert.deepEqual(payload.pull_requests, [PR_7]);
    assert.equal(payload.failed_stage, 'Declarative: Checkout SCM');
    assert.equal(payload.failure_text,
      "Pipeline failed at checkout, before its first stage, on the PR build (PR #7, feature/x). " +
      "Checkout error: Error cloning remote repo 'origin'",
      'the first ERROR line is the cause, even when the stack trace has pushed it out of the log tail');
    assert.ok(!payload.failure_log.includes('Error cloning'), 'the cause really is outside the 40-line tail');
    assert.deepEqual(validateGatewayPayload(payload), payload, 'the real validator accepts it');
  });

  test(`BF-057 (${label}): with no readable log a checkout failure still publishes, with the Groovy text alone`, () => {
    const run = prepareRun({ realTool: false, source });
    const text = 'Pipeline failed at checkout, before its first stage, on the PR build (PR #7, feature/x).';
    const result = runLoop(run, {
      pullRequests: [PR_7], jenkinsHome: path.join(run.dir, 'nowhere'), jobName: 'p/PR-7',
      checkoutFailed: true, failedStage: 'Declarative: Checkout SCM', failureText: text,
    });
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(result.payloads.map(p => [p.pull_requests, p.failure_text]), [[[PR_7], text]]);
  });

  test(`BF-057 (${label}): a build that got past checkout does not have ERROR lines appended to its failure text`, () => {
    const run = prepareRun({ realTool: false, source });
    const jenkinsHome = path.join(run.dir, 'jenkins_home');
    writeBuildLog(jenkinsHome, 'p/PR-7', 42, ['ERROR: script returned exit code 1']);
    const text = 'Pipeline failed on the PR build (PR #7, feature/x).';
    const result = runLoop(run, {
      pullRequests: [PR_7], failedStage: 'Test', jenkinsHome, jobName: 'p/PR-7', failureText: text,
    });
    assert.equal(result.status, 0, result.output);
    assert.equal(result.payloads[0].failure_text, text);
  });

  test(`BF-057 (${label}): a checkout failure runs the publish inside node, and every other build runs it directly`, () => {
    const at = code.indexOf('def publishRetry = {');
    assert.notEqual(at, -1, 'the publish is held in one closure');
    const publish = blockBodyAt(code, at);
    assert.ok(publish.includes("sh '''"), 'the closure holds the shell');
    assert.ok(publish.includes('fileExists(env.RETRY_FAILURE_MARKER)'), 'and the marker check');
    assert.ok(publish.includes("currentBuild.result = 'UNSTABLE'"), 'and the UNSTABLE result');

    // Written once: one shell and one marker check in the whole handler.
    assert.equal(code.split("sh '''").length - 1, 1, 'the publish shell is not duplicated');
    assert.equal(code.split('fileExists(env.RETRY_FAILURE_MARKER)').length - 1, 1);

    const { failed, ordinary } = checkoutBranches(code);
    const nodeAt = failed.search(/\bnode \{/);
    assert.notEqual(nodeAt, -1, 'the checkout-failure path allocates a node');
    assert.equal(blockBodyAt(failed, nodeAt).trim(), 'publishRetry()', 'and runs the publish inside it');
    assert.equal(ordinary.trim(), 'publishRetry()', 'a build that reached a stage runs it directly');
    assert.doesNotMatch(ordinary, /\bnode\b/, 'with no second node');
    assert.equal(code.match(/\bnode \{/g).length, 1, 'node is allocated on the checkout-failure path only');

    // The closure is defined and called inside the timeout, so waiting for an
    // executor is bounded too.
    const bounded = blockBodyAt(code, code.search(/timeout\(time: \d+, unit: 'MINUTES'\)/));
    assert.ok(bounded.includes('def publishRetry = {') && bounded.includes('node {'),
      'the closure and the node allocation are both inside the timeout');
  });

  test(`BF-057 (${label}): the project name reaches a publish that runs outside the agent`, () => {
    const pipelineAt = source.indexOf('\npipeline {');
    assert.notEqual(pipelineAt, -1);
    const head = source.slice(0, pipelineAt).split('\n').filter(line => !line.trim().startsWith('//')).join('\n');
    assert.match(head, new RegExp(`^def projectName = '${projectName}'$`, 'm'),
      'the name is set once, above the pipeline, where `post` can read it without the agent');
    const environment = source.slice(source.indexOf('environment {'), source.indexOf('stages {'));
    assert.match(environment, /PROJECT_NAME = "\$\{projectName\}"/, 'the stages read the same value');
    assert.ok(!source.includes(`PROJECT_NAME = '${projectName}'`), 'no second copy of the name');
    const publish = blockBodyAt(code, code.indexOf('def publishRetry = {'));
    assert.match(publish, /withEnv\(\[\s*"PROJECT_NAME=\$\{projectName\}"/,
      'the publish passes the name itself, since env.PROJECT_NAME is unset after a failed checkout');
  });

  test(`BF-057 (${label}): the publish needs no file from the repository, so an empty workspace is enough`, () => {
    // Every file the shell names is absolute or comes from the environment:
    // the publish tool under /agent-docs, the log under JENKINS_HOME, and the
    // marker it creates itself.
    const script = postFailureShellScript(source);
    for (const [, file] of script.matchAll(/node (\S+)/g)) {
      assert.ok(file.startsWith('/agent-docs/'), `the shell runs ${file}, which is not from the repository`);
    }
    // Executed in a directory that holds nothing, as a failed checkout leaves it.
    const run = prepareRun({ realTool: false, source });
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-retry-empty-'));
    runDirs.push(empty);
    const jenkinsHome = path.join(run.dir, 'jenkins_home');
    writeBuildLog(jenkinsHome, 'p/PR-7', 42, checkoutFailureLog());
    const result = runLoop(run, {
      pullRequests: [PR_7], jenkinsHome, jobName: 'p/PR-7', checkoutFailed: true,
      failedStage: 'Declarative: Checkout SCM', cwd: empty,
      failureText: 'Pipeline failed at checkout, before its first stage, on the PR build (PR #7, feature/x).',
    });
    assert.equal(result.status, 0, result.output);
    assert.equal(result.marker, null, result.output);
    assert.deepEqual(result.payloads.map(p => p.pull_requests), [[PR_7]]);
    assert.deepEqual(fs.readdirSync(empty), [], 'and leaves nothing behind there on success');
  });
}
