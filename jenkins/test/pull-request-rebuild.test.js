'use strict';

// Delivery Monitoring REQ-07: the CI job `pull-request-rebuild` starts a pull
// request's build again, or publishes one marked message when it cannot. This
// file runs the job's script for real: the payload goes through the commons
// validator, and the publish tool is a stand-in for the Redis write only.
// jenkins-yaml-render.test.js checks the job itself: its trigger, its `build`
// step and the two places that run this script.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'publish-rebuild-failure.js');
const { validateGatewayPayload } = require('../../setup/commons/tools/a2a-validate.js');

const HEAD = 'a'.repeat(40);
const TRIGGER = {
  PROJECT_NAME: 'hello-world',
  CHANGE_ID: '227',
  CHANGE_URL: 'https://github.com/the-suitest-thing/hello-world/pull/227',
  HEAD_COMMIT: HEAD,
  FAILED_BUILD_URL: 'http://localhost:8080/job/hello-world-pipeline/job/PR-227/2/',
  FAILED_STAGE: 'Resolve',
};

// Runs the script and returns what it printed and every message it published.
function run(args, over = {}, tool = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rebuild-'));
  try {
    const published = path.join(root, 'published.jsonl');
    const stub = path.join(root, 'gateway-publish.js');
    fs.writeFileSync(stub, tool || [
      "const fs = require('fs');",
      `fs.appendFileSync(${JSON.stringify(published)}, JSON.stringify({ argv: process.argv.slice(2), payload: JSON.parse(fs.readFileSync(0, 'utf8')) }) + '\\n');`,
      '',
    ].join('\n'));
    const r = spawnSync('node', [SCRIPT, ...args], {
      encoding: 'utf8',
      cwd: root,
      env: { ...process.env, ...TRIGGER, GATEWAY_PUBLISH_TOOL: stub, ...over },
    });
    const messages = fs.existsSync(published)
      ? fs.readFileSync(published, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, messages, files: fs.readdirSync(root).sort() };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("REQ-07 the job path is the named pull request's build, read from the failed build's address", () => {
  for (const [address, expected] of [
    ['http://localhost:8080/job/hello-world-pipeline/job/PR-227/2/', '/hello-world-pipeline/PR-227'],
    ['https://ci.example.com/jenkins/job/hello-world-pipeline/job/PR-227/2', '/hello-world-pipeline/PR-227'],
    ['http://localhost:8080/job/Team%20A/job/hello-world-pipeline/job/PR-227/14/', '/Team A/hello-world-pipeline/PR-227'],
  ]) {
    const r = run(['--job-path'], { FAILED_BUILD_URL: address });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${expected}\n`);
    assert.deepEqual(r.messages, [], 'naming the job publishes nothing');
  }
});

test('REQ-07 an address that is not a build of the named pull request names no job', () => {
  for (const [over, reason] of [
    [{ FAILED_BUILD_URL: 'http://localhost:8080/job/hello-world-pipeline/job/PR-22/2/' }, /is of PR-22, not of PR-227/],
    [{ FAILED_BUILD_URL: 'http://localhost:8080/job/hello-world-pipeline/job/dev/2/' }, /is of dev, not of PR-227/],
    [{ FAILED_BUILD_URL: 'http://localhost:8080/job/production-promote/2/' }, /not the address/],
    [{ FAILED_BUILD_URL: '' }, /not the address/],
    [{ FAILED_BUILD_URL: 'http://localhost:8080/job/a%2F..%2Fb/job/PR-227/2/' }, /does not name a job/],
    [{ FAILED_BUILD_URL: 'http://localhost:8080/job/a%0Ab/job/PR-227/2/' }, /does not name a job/],
    [{ CHANGE_ID: '' }, /not of PR-/],
    [{ CHANGE_ID: 'x', FAILED_BUILD_URL: 'http://localhost:8080/job/p/job/PR-x/2/' }, /not of PR-x/],
  ]) {
    const r = run(['--job-path'], over);
    assert.equal(r.status, 1, JSON.stringify(over));
    assert.equal(r.stdout, '');
    assert.match(r.stderr, reason);
  }
});

test('REQ-07 a job that cannot start the build publishes one marked message with the same pull request and head commit', () => {
  const r = run([]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.messages.length, 1);
  const [{ argv, payload }] = r.messages;
  assert.deepEqual(argv, ['hello-world', '-']);
  assert.deepEqual(payload, {
    type: 'pipeline_retry',
    pull_requests: [TRIGGER.CHANGE_URL],
    infrastructure: true,
    failure_text: 'The infrastructure failed the PR build (PR #227), and the build could not be started again.',
    head_commit: HEAD,
    build_url: TRIGGER.FAILED_BUILD_URL,
    failed_stage: 'Resolve',
  });
  assert.deepEqual(validateGatewayPayload(payload), payload, 'the real validator accepts it');
});

test('REQ-07 the message leaves out what the trigger did not know', () => {
  const r = run([], { HEAD_COMMIT: '', FAILED_BUILD_URL: '', FAILED_STAGE: '' });
  assert.equal(r.status, 0, r.stderr);
  const [{ payload }] = r.messages;
  assert.deepEqual(Object.keys(payload).sort(), ['failure_text', 'infrastructure', 'pull_requests', 'type']);
  assert.deepEqual(validateGatewayPayload(payload), payload);
});

test('REQ-07 a value of the trigger is never run as a command', () => {
  const evil = '"; touch planted; $(touch planted) `touch planted`';
  const r = run([], { FAILED_STAGE: evil, PROJECT_NAME: evil });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.messages[0].payload.failed_stage, evil);
  assert.deepEqual(r.messages[0].argv, [evil, '-']);
  assert.ok(!r.files.includes('planted'), r.files.join(', '));
});

test("REQ-07 a refused publish fails the step and names the tool's error", () => {
  const r = run([], {}, "console.error('Refused: bad payload'); process.exit(1);\n");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Refused: bad payload/);
});
