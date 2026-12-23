'use strict';

// BF-051: a PR build whose Jenkinsfile fails to compile publishes
// `pipeline_retry` for the PR's work item, with the load error as its failure
// text. The pipeline's own failure handler cannot do it (it is part of the
// pipeline that did not compile), so a listener inside Jenkins
// (init.groovy.d/pipeline-load-failure.groovy) starts
// scripts/publish-pipeline-load-failure.js, which this file runs for real: the
// project is found from a checkout under a projects root, the payload goes
// through the real commons validator, and the publish tool is a stand-in for
// the Redis write only. What needs a Jenkins instance (the listener firing on a
// real compile failure) is the live check named in the squash list.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'publish-pipeline-load-failure.js');
const { validateGatewayPayload } = require('../../setup/commons/tools/a2a-validate.js');

function fixture({ origin = 'https://github.com/The-Suitest-Thing/hello-world.git' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'load-failure-'));
  const projects = path.join(root, 'projects');
  for (const [name, url] of [['other', 'git@github.com:Org/other.git'], ['hello-world', origin]]) {
    fs.mkdirSync(path.join(projects, name, 'src', '.git'), { recursive: true });
    fs.writeFileSync(path.join(projects, name, 'src', '.git', 'config'),
      `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  }
  const tool = path.join(root, 'gateway-publish.js');
  fs.writeFileSync(tool, [
    "const fs = require('fs');",
    `fs.writeFileSync(${JSON.stringify(path.join(root, 'published.json'))}, JSON.stringify({ argv: process.argv.slice(2), payload: JSON.parse(fs.readFileSync(0, 'utf8')) }));`,
    '',
  ].join('\n'));
  return { root, projects, tool, published: path.join(root, 'published.json') };
}

const INPUT = {
  repository: 'The-Suitest-Thing/hello-world',
  changeId: '227',
  buildUrl: 'http://localhost:8080/job/hello-world-pipeline/job/PR-227/2/',
  buildNumber: 2,
  log: [
    'Started by user admin',
    '\u001b[8mha:AAAAbase64+/==\u001b[0morg.codehaus.groovy.control.MultipleCompilationErrorsException: startup failed:',
    "WorkflowScript: 289: unexpected char: '\\' @ line 289, column 31.",
    '1 error',
    'Finished: FAILURE',
  ],
};

function run(fx, input = INPUT) {
  return spawnSync('node', [SCRIPT], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, PROJECTS_ROOT: fx.projects, GATEWAY_PUBLISH_TOOL: fx.tool },
  });
}

test('a load failure publishes a valid pipeline_retry to the project whose origin is the PR repository', () => {
  const fx = fixture();
  try {
    const r = run(fx);
    assert.equal(r.status, 0, r.stderr);
    const { argv, payload } = JSON.parse(fs.readFileSync(fx.published, 'utf8'));
    assert.deepEqual(argv, ['hello-world', '-'], 'published to the matched project, payload on stdin');
    assert.deepEqual(payload.pull_requests, ['https://github.com/The-Suitest-Thing/hello-world/pull/227']);
    assert.equal(payload.type, 'pipeline_retry');
    assert.equal(payload.failed_stage, 'Jenkinsfile load');
    assert.equal(payload.build_number, '2');
    assert.match(payload.failure_log, /WorkflowScript: 289: unexpected char: '\\' @ line 289, column 31\./);
    assert.doesNotMatch(payload.failure_log, /\u001b/, 'console markup is removed');
    assert.deepEqual(validateGatewayPayload(payload), payload, 'the real validator accepts it');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a log longer than 40 lines or 4000 bytes is cut to its end', () => {
  const fx = fixture();
  try {
    const log = Array.from({ length: 100 }, (_, i) => `${i}: ` + 'y'.repeat(300));
    log.push("WorkflowScript: 5: unexpected char: '\\'");
    const r = run(fx, { ...INPUT, log });
    assert.equal(r.status, 0, r.stderr);
    const { payload } = JSON.parse(fs.readFileSync(fx.published, 'utf8'));
    assert.ok(Buffer.byteLength(payload.failure_log) <= 4000);
    assert.ok(payload.failure_log.endsWith("WorkflowScript: 5: unexpected char: '\\'"));
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a repository no project checkout has as its origin publishes nothing and fails with the reason', () => {
  const fx = fixture();
  try {
    const r = run(fx, { ...INPUT, repository: 'Someone/else' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /no project .* has Someone\/else as its origin/);
    assert.equal(fs.existsSync(fx.published), false);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a refused publish fails the script and names the tool\'s error', () => {
  const fx = fixture();
  try {
    fs.writeFileSync(fx.tool, "console.error('Refused: bad payload'); process.exit(1);\n");
    const r = run(fx);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Refused: bad payload/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('the listener registers on start, targets PR builds and starts the script the image carries', () => {
  const groovy = fs.readFileSync(path.join(__dirname, '..', 'init.groovy.d', 'pipeline-load-failure.groovy'), 'utf8');
  const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');
  const compose = fs.readFileSync(path.join(__dirname, '..', 'docker-compose.yml'), 'utf8');
  assert.match(groovy, /ExtensionList\.lookup\(RunListener\)\.add\(new PipelineLoadFailureListener\(\)\)/);
  assert.match(groovy, /run\.result != Result\.FAILURE/);
  assert.match(groovy, /instanceof ChangeRequestSCMHead/, 'only pull-request builds');
  assert.match(groovy, /\^WorkflowScript: \\d\+: /, 'only a compile error, which no runtime frame resembles');
  const script = /SCRIPT = '([^']+)'/.exec(groovy)[1];
  assert.equal(script, '/opt/vertair/jenkins/scripts/publish-pipeline-load-failure.js');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'scripts', path.basename(script))));
  assert.match(compose, /\.\/scripts:\/opt\/vertair\/jenkins\/scripts/, 'the script is mounted where the listener runs it');
  assert.match(compose, /\.\.\/projects:\/vertair\/projects/, 'and the project checkouts it matches against');
  assert.match(dockerfile, /COPY init\.groovy\.d\/ \/usr\/share\/jenkins\/ref\/init\.groovy\.d\//);
});
