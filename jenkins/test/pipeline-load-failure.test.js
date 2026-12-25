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
// real compile failure) is checked only on a running Jenkins.
//
// Delivery Monitoring REQ-06: the same script publishes the marked message for a
// build that a Jenkins restart ended before its failure steps began. The console
// texts below come from that case on the real CI server image.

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
  compileError: true,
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
  assert.match(groovy, /!\(run\.result in \[Result\.FAILURE, Result\.ABORTED\]\)/,
    'a restart ends a build as FAILURE or as ABORTED');
  assert.match(groovy, /compileError = run\.result == Result\.FAILURE &&/, 'a compile error always fails the build');
  assert.match(groovy, /instanceof ChangeRequestSCMHead/, 'only pull-request builds');
  assert.match(groovy, /\^WorkflowScript: \\d\+: /, 'only a compile error, which no runtime frame resembles');
  const script = /SCRIPT = '([^']+)'/.exec(groovy)[1];
  assert.equal(script, '/opt/vertair/jenkins/scripts/publish-pipeline-load-failure.js');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'scripts', path.basename(script))));
  assert.match(compose, /\.\/scripts:\/opt\/vertair\/jenkins\/scripts/, 'the script is mounted where the listener runs it');
  assert.match(compose, /\.\.\/projects:\/vertair\/projects/, 'and the project checkouts it matches against');
  assert.match(dockerfile, /COPY init\.groovy\.d\/ \/usr\/share\/jenkins\/ref\/init\.groovy\.d\//);
  assert.match(dockerfile, /ref\/init\.groovy\.d\/\*\.groovy; do mv "\$script" "\$script\.override"; done/,
    'copied over the volume\'s old copy at every start');
});

// ---------------------------------------------------------------------------
// Delivery Monitoring REQ-06: a restart that ends a build before its failure steps
// ---------------------------------------------------------------------------

const HEAD = '6a7de6ade67a84e9a5a52ca77cf6734f88baa7ba';
const BASE = '9092adaa81bca0290a67d71b77495311d19258fa';
const OBTAINED = `Obtained Jenkinsfile from ${HEAD}+${BASE} (ff4e73d547f7c9a4fad49146875a8fb4d3530a96)`;

// Consoles of builds on the real image (jenkins 2.580.3), shortened only where
// a comment says so.
const CONSOLES = {
  // The server stopped before the build's record was complete: ABORTED.
  neverStarted: [
    'Build never fully started; cancelling', '',
    'GitHub has been notified of this commit\u2019s build result', '',
    'Finished: ABORTED',
  ],
  // The server stopped before the build's program was saved: FAILURE. The rest
  // of the stack trace is left out.
  programMissing: [
    'Started', OBTAINED,
    'java.io.FileNotFoundException: /var/jenkins_home/jobs/d0/branches/PR-1/builds/59/program.dat (No such file or directory)',
    '\tat java.base/java.io.FileInputStream.open0(Native Method)',
    'Creating placeholder flownodes because failed loading originals.',
    'ERROR: Failed to load program',
    'Finished: FAILURE',
  ],
  // The build resumed after the restart and reached its own failure steps. The
  // stages before them are left out.
  failureStepsRan: [
    'Started', OBTAINED, 'Resuming build at Fri Dec 25 12:00:00 UTC 2026 after Jenkins restart',
    '[Pipeline] { (Declarative: Post Actions)', '[Pipeline] sh', '+ rm -f .pipeline-retry-failures',
    'Finished: FAILURE',
  ],
  // A person's abort.
  aborted: ['Started', OBTAINED, '[Pipeline] sh', 'Aborted by admin', 'Sending interrupt signal to process', 'Finished: ABORTED'],
};

function restartInput(fx, consoleLines, over = {}) {
  const logFile = path.join(fx.root, 'log');
  fs.writeFileSync(logFile, `${consoleLines.join('\n')}\n`);
  return {
    ...INPUT, compileError: false, startedAt: 1000, serverStartedAt: 2000, abortedByPerson: false,
    headCommit: HEAD, logFile, log: consoleLines.slice(-200), ...over,
  };
}

function published(fx, input) {
  const r = run(fx, input);
  return { r, payload: fs.existsSync(fx.published) ? JSON.parse(fs.readFileSync(fx.published, 'utf8')).payload : null };
}

function withFixture(fn) {
  const fx = fixture();
  try { fn(fx); } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
}

for (const name of ['neverStarted', 'programMissing']) {
  test(`REQ-06: a restart that ends a build before its failure steps publishes one marked message (${name})`, () => withFixture(fx => {
    const { r, payload } = published(fx, restartInput(fx, CONSOLES[name]));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(payload.type, 'pipeline_retry');
    assert.equal(payload.infrastructure, true);
    assert.equal(payload.head_commit, HEAD);
    assert.equal(payload.failed_stage, 'Jenkins restart');
    assert.deepEqual(payload.pull_requests, ['https://github.com/The-Suitest-Thing/hello-world/pull/227']);
    assert.match(payload.failure_text, /Jenkins restarted during the PR build \(PR #227\)/);
    assert.deepEqual(validateGatewayPayload(payload), payload, 'the real validator accepts it');
  }));
}

test('REQ-06: an unknown head commit is left out, and the message is still marked', () => withFixture(fx => {
  for (const headCommit of [null, 'abc123']) {
    const { payload } = published(fx, restartInput(fx, CONSOLES.neverStarted, { headCommit }));
    assert.equal(payload.infrastructure, true);
    assert.equal('head_commit' in payload, false);
  }
}));

test('REQ-06: a build that reached its own failure steps publishes nothing from here, however long its log', () => withFixture(fx => {
  const { r, payload } = published(fx, restartInput(fx, CONSOLES.failureStepsRan));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /published nothing: the build ran its own failure steps/);
  assert.equal(payload, null, 'one failed build sends one message');

  const long = [...CONSOLES.failureStepsRan.slice(0, -1), ...Array.from({ length: 5000 }, (_, i) => `line ${i}`), 'Finished: FAILURE'];
  assert.equal(published(fx, restartInput(fx, long)).payload, null, 'the whole log is searched, not its last lines');
}));

test('REQ-06: a log that cannot be read publishes nothing, because the build may have reported itself', () => withFixture(fx => {
  const { r, payload } = published(fx, restartInput(fx, CONSOLES.neverStarted, { logFile: path.join(fx.root, 'absent') }));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ENOENT/);
  assert.equal(payload, null);
}));

test('REQ-06: a person\'s abort publishes nothing, with or without a restart', () => withFixture(fx => {
  for (const startedAt of [1000, 3000]) {
    const { r, payload } = published(fx, restartInput(fx, CONSOLES.aborted, { startedAt, abortedByPerson: true }));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(payload, null);
  }
}));

test('REQ-06: a build that started after Jenkins did publishes nothing from here', () => withFixture(fx => {
  const { r, payload } = published(fx, restartInput(fx, CONSOLES.programMissing, { startedAt: 3000 }));
  assert.match(r.stdout, /published nothing: Jenkins did not restart during the build/);
  assert.equal(payload, null);
}));

test('REQ-06: a compile error stays unmarked, also in a build that started before a restart', () => withFixture(fx => {
  const { payload } = published(fx, restartInput(fx, INPUT.log, { compileError: true }));
  assert.equal(payload.failed_stage, 'Jenkinsfile load');
  assert.equal('infrastructure' in payload, false);
  assert.equal('head_commit' in payload, false);
}));

test('REQ-06: the line the listener searches for is the first command of the build file\'s failure steps', () => {
  const template = fs.readFileSync(path.join(__dirname, '..', '..', 'setup', 'Jenkinsfile.template'), 'utf8');
  const steps = template.slice(template.lastIndexOf("sh '''") + 6).trimStart();
  assert.ok(steps.startsWith('rm -f "$RETRY_FAILURE_MARKER"\n'));
  const marker = /"RETRY_FAILURE_MARKER=([^"]+)"/.exec(template)[1];
  const line = /FAILURE_STEPS_BEGAN = '([^']+)'/.exec(fs.readFileSync(SCRIPT, 'utf8'))[1];
  assert.equal(line, `+ rm -f ${marker}`);
});

test('REQ-06: the listener passes what the script decides on, and the start-time script writes the file the build file reads', () => {
  const dir = path.join(__dirname, '..', 'init.groovy.d');
  const groovy = fs.readFileSync(path.join(dir, 'pipeline-load-failure.groovy'), 'utf8');
  assert.match(groovy, /startedAt\s*: run\.startTimeInMillis/);
  assert.match(groovy, /serverStartedAt\s*: ManagementFactory\.runtimeMXBean\.startTime/);
  assert.match(groovy, /instanceof CauseOfInterruption\.UserInterruption/);
  assert.match(groovy, /headCommit\s*: revision\?\.pullHash/, "the build's own revision, not the workspace");
  const recorder = fs.readFileSync(path.join(dir, '00-record-start-time.groovy'), 'utf8');
  assert.match(recorder, /ManagementFactory\.runtimeMXBean\.startTime/);
  assert.match(recorder, /resolve\('vertair-started-at'\)/);
  const template = fs.readFileSync(path.join(__dirname, '..', '..', 'setup', 'Jenkinsfile.template'), 'utf8');
  assert.match(template, /cat "\$\{JENKINS_HOME:-\/var\/jenkins_home\}\/vertair-started-at"/);
});
