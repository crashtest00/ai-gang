'use strict';

/**
 * Delivery Monitoring REQ-06, the build file's half — a pull-request build that
 * failed outside the project's own stages publishes one `pipeline_retry` with
 * `infrastructure: true` and the pull request's head commit. Every other failed
 * build publishes one unmarked message.
 *
 * The failure handler is two parts, and both are taken from
 * setup/Jenkinsfile.template as it is:
 *
 *  - its Groovy decisions (the lines that start `def checkoutFailed`,
 *    `def failedStage` and `def platformFailure`, and the build's start time) are
 *    evaluated here. The suite has no Groovy, so the two operators JavaScript
 *    writes differently, `?:` and `in`, are rewritten first;
 *  - its shell script is executed under `sh -xe`, in a real git repository, with
 *    a Jenkins home that holds the start-time file and the build's log. The
 *    `/agent-docs` mount becomes a directory with a stand-in for the publish.
 *
 * The restart and checkout cases also run on the real CI server image, by hand.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEMPLATE = fs.readFileSync(path.join(__dirname, '..', '..', 'setup', 'Jenkinsfile.template'), 'utf8');
const { validateGatewayPayload } = require('../../setup/commons/tools/a2a-validate.js');

const PR_7 = 'https://github.com/org/repo/pull/7';
const SERVER_STARTED = 1_800_000_000_000;
const AFTER = SERVER_STARTED + 60_000;
const BEFORE = SERVER_STARTED - 60_000;

const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

function handlerScript() {
  const start = TEMPLATE.lastIndexOf("sh '''") + "sh '''".length;
  return TEMPLATE.slice(start, TEMPLATE.indexOf("'''", start)).replace(/\\\\/g, '\\');
}

// The values the handler's Groovy hands to its shell, for one build.
function decide(env, startTimeInMillis) {
  const line = pattern => {
    const found = pattern.exec(TEMPLATE);
    assert.ok(found, `the template must still contain ${pattern}`);
    return found[1].replace(/\?:/g, '||').replace(/(env\.\w+) in (\[[^\]]*\])/g, '$2.includes($1)');
  };
  const body = [
    `const checkoutFailed = ${line(/def checkoutFailed = (.*)\n/)};`,
    `const failedStage = ${line(/def failedStage = (.*)\n/)};`,
    `const platformFailure = ${line(/def platformFailure = ([\s\S]*?\)\))\n/)};`,
    'return {',
    "  CHECKOUT_FAILED: checkoutFailed ? '1' : '', FAILED_STAGE: failedStage,",
    `  PLATFORM_FAILURE: ${line(/"PLATFORM_FAILURE=\$\{(.*)\}"/)},`,
    `  BUILD_STARTED_AT: String(${line(/"BUILD_STARTED_AT=\$\{(.*)\}"/)}),`,
    '};',
  ].join('\n');
  return new Function('env', 'currentBuild', body)(env, { startTimeInMillis });
}

// Runs the handler for one failed build and returns the messages it published.
function fail(env, { startedAt = AFTER, startedFile = `${SERVER_STARTED}\n`, repository = true, log } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'infrastructure-'));
  dirs.push(dir);
  const tools = path.join(dir, 'agent-docs', 'commons', 'tools');
  const workspace = path.join(dir, 'workspace');
  const home = path.join(dir, 'home');
  const builds = path.join(home, 'jobs', 'p', 'branches', 'PR-7', 'builds', '42');
  for (const d of [tools, workspace, builds]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(tools, 'gateway-publish.js'),
    "require('fs').appendFileSync(process.env.PUBLISH_LOG, require('fs').readFileSync(0, 'utf8').trim() + '\\n');\n");
  if (startedFile !== null) fs.writeFileSync(path.join(home, 'vertair-started-at'), startedFile);
  if (log) fs.writeFileSync(path.join(builds, 'log'), `${log.join('\n')}\n`);

  let head = null;
  if (repository) {
    const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'head');
    head = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/PR-7', head);
    // Jenkins builds the merge of the pull request into its target, so the
    // workspace's own HEAD is not the pull request's head.
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'merge');
  }

  const script = path.join(dir, 'handler.sh');
  fs.writeFileSync(script, handlerScript().split('/agent-docs').join(path.join(dir, 'agent-docs')));
  const publishLog = path.join(dir, 'published');
  fs.writeFileSync(publishLog, '');
  const result = spawnSync('sh', ['-xe', script], {
    cwd: workspace,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH, PUBLISH_LOG: publishLog, JENKINS_HOME: home, JOB_NAME: 'p/PR-7',
      PROJECT_NAME: 'p', BUILD_URL: 'https://ci.test/job/p/job/PR-7/42/', BUILD_NUMBER: '42',
      RETRY_FAILURE_MARKER: '.pipeline-retry-failures', FAILURE_TEXT: 'failed', FAILED_PRS: PR_7,
      ...(env.CHANGE_ID ? { CHANGE_ID: env.CHANGE_ID } : {}),
      ...decide(env, startedAt),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const messages = fs.readFileSync(publishLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.equal(messages.length, 1, `one failed build publishes one message:\n${result.stderr}`);
  assert.deepEqual(messages[0].pull_requests, [PR_7]);
  assert.deepEqual(validateGatewayPayload(messages[0]), messages[0], 'the real validator accepts it');
  return { message: messages[0], head };
}

const PR = { CHANGE_ID: '7', CHANGE_URL: PR_7 };

function assertUnmarked(message) {
  assert.equal('infrastructure' in message, false);
  assert.equal('head_commit' in message, false);
}

for (const [stage, done] of [['Resolve', undefined], ['Queue merge to dev', 'Resolve']]) {
  test(`REQ-06: a pull-request build that fails in ${stage} publishes one marked message`, () => {
    const { message, head } = fail({ ...PR, CURRENT_STAGE: stage, PLATFORM_STAGE_DONE: done });
    assert.equal(message.infrastructure, true);
    assert.equal(message.failed_stage, stage);
    assert.equal(message.head_commit, head);
  });
}

test('REQ-06: a failed checkout publishes one marked message, with the head commit from the log and not from the workspace', () => {
  const head = 'a'.repeat(40);
  const { message, head: earlier } = fail(PR, {
    log: ['Started', `Obtained Jenkinsfile from ${head}+${'b'.repeat(40)} (${'c'.repeat(40)})`, 'ERROR: Error fetching remote repo \'origin\''],
  });
  assert.equal(message.infrastructure, true);
  assert.equal(message.failed_stage, 'Declarative: Checkout SCM');
  assert.equal(message.head_commit, head);
  assert.notEqual(message.head_commit, earlier, "the workspace can still hold an earlier build's commit");
});

test('REQ-06: a failed checkout whose log names no commit is marked and names none', () => {
  for (const log of [undefined, ['Started', 'ERROR: no']]) {
    const { message } = fail(PR, { log, repository: false });
    assert.equal(message.infrastructure, true);
    assert.equal('head_commit' in message, false);
  }
});

for (const stage of ['Install', 'Test', 'Build', 'Lint (added by the project)']) {
  test(`REQ-06: a failure in ${stage} is marked after a server restart, and not without one`, () => {
    const env = { ...PR, CURRENT_STAGE: stage, PLATFORM_STAGE_DONE: 'Resolve' };
    const cut = fail(env, { startedAt: BEFORE });
    assert.equal(cut.message.infrastructure, true);
    assert.equal(cut.message.failed_stage, stage);
    assert.equal(cut.message.head_commit, cut.head);
    assertUnmarked(fail(env).message);
  });
}

test('REQ-06: a restart marks a build with no readable head commit, and names none', () => {
  const { message } = fail({ ...PR, CURRENT_STAGE: 'Test' }, { startedAt: BEFORE, repository: false });
  assert.equal(message.infrastructure, true);
  assert.equal('head_commit' in message, false);
});

test('REQ-06: a project stage that does not name itself is not taken for the platform stage before it', () => {
  for (const stage of ['Resolve', 'Queue merge to dev']) {
    assertUnmarked(fail({ ...PR, CURRENT_STAGE: stage, PLATFORM_STAGE_DONE: stage }).message);
  }
  for (const stage of ['Resolve', 'Queue merge to dev']) {
    const from = TEMPLATE.indexOf(`stage('${stage}')`);
    const next = TEMPLATE.indexOf("\n    stage('", from + 1);
    assert.match(TEMPLATE.slice(from, next), new RegExp(`script \\{ env\\.PLATFORM_STAGE_DONE = '${stage}' \\}\\n(        \\}\\n)?      \\}\\n    \\}`),
      `${stage} records its end as its last step`);
  }
});

test('REQ-06: a missing or broken start-time file marks nothing, and the message is still published', () => {
  for (const startedFile of [null, '', 'soon\n']) {
    assertUnmarked(fail({ ...PR, CURRENT_STAGE: 'Test' }, { startedAt: BEFORE, startedFile }).message);
  }
});

test('REQ-06: a failed integration build is never marked, whatever its stage and with a restart', () => {
  for (const stage of ['Resolve', 'Test', 'Promote to beta and deploy']) {
    for (const startedAt of [BEFORE, AFTER]) {
      assertUnmarked(fail({ CURRENT_STAGE: stage }, { startedAt }).message);
    }
  }
});
