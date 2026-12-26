'use strict';

// The reload that makes the configured project reachable, and the health
// check that proves it happened.
//
// Both the core service and ScrumMaster read
// services/scrummaster/config/projects.json once, when they start, and
// both are started before the step that registers the configured project
// in it. ScrumMaster has always been restarted at the end of the step
// that starts the project container; the core service was not, and
// on a live run that was the whole of the failure: a story was
// dispatched, the commands it produced landed on
// vertair:workitems:<project> with no consumer group reading them, no
// subtask was ever created, no agent ran — and no log anywhere carried an
// error.
//
// Both steps are driven for real, with a stand-in `docker` in place of
// the daemon: it records every command line, and reports the project's
// consumer group only once the consumers have actually been restarted,
// which is exactly what the daemon would do.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const STARTUP_DIR = path.join(REPO_ROOT, 'scripts', 'startup');
const PROJECT = 'acceptance-project';
const MEMORY_CONTAINERS = ['memory-copier', 'memory-api', 'memory-extraction', 'memory-extractor', 'memory-indexer', 'memory-proposer', 'memory-semantics'];
const COMMAND_STREAM = `vertair:workitems:${PROJECT}`;

const CONFIG = {
  schemaVersion: 2,
  authMethod: 'api-key',
  project: { name: PROJECT, type: 'web', stack: 'node-express' },
  repository: { url: 'https://github.com/an-org/a-repo.git' },
};

// A `docker` that answers the questions these two steps ask — is the
// project container running, are Memory's copier and API running, does the
// API answer /health, is the project's subscriber up, and does the
// project's command stream have a consumer group — and records every call. The consumer group appears
// when, and only when, the consumers have been restarted: without that
// restart the stand-in behaves exactly as the daemon did on the live run.
//
// The XINFO GROUPS listing is split across two writes with a real pause
// between them when `groupsReplyPauseSeconds` is given, standing in for
// redis-cli's own reply arriving in more than one read: the target group
// is in the first write, everything after it (consumers, pending, and
// more) in the second.
function stubDocker(dir, { restartCreatesGroup = true, groupsReplyPauseSeconds = 0, stoppedContainers = [], services = [], failing = [] } = {}) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const stub = path.join(bin, 'docker');
  const groupsReply = groupsReplyPauseSeconds > 0
    ? [
        '        printf "name\\ncore\\n"',
        `        sleep ${groupsReplyPauseSeconds}`,
        '        printf "consumers\\n1\\npending\\n0\\n"',
      ].join('\n')
    : '        printf "name\\ncore\\nconsumers\\n1\\npending\\n0\\n"';
  fs.writeFileSync(stub, [
    '#!/usr/bin/env bash',
    'printf "%s|%s\\n" "${PWD#$VERTAIR_TEST_ROOT/}" "$*" >> "$VERTAIR_TEST_ARGV"',
    'if [[ "$1" == "compose" ]]; then',
    // A project's `up` fails when it starts one of `failing`: one of the
    // services it names, or of all of them when it names none.
    `  if [[ "$*" == "compose config --services" ]]; then printf "%s\\n" ${services.join(' ')}; exit 0; fi`,
    '  if [[ "$PWD" == */projects/* && "$*" == "compose up -d --build"* ]]; then',
    `    named="$*"; named="\${named#compose up -d --build}"; named="\${named:-${services.join(' ')}}"`,
    ...failing.map(name => `    [[ " $named " != *" ${name} "* ]] || exit 1`),
    '  fi',
    '  if [[ "$*" == *" restart "* && "$*" == *"consumers"* ]]; then',
    `    ${restartCreatesGroup ? 'printf "restarted\\n" > "$VERTAIR_TEST_GROUP_FLAG"' : ':'}`,
    '  fi',
    '  exit 0',
    'fi',
    // Memory's seven containers (confirm-health.sh's `memory` check, through
    // lib.sh's memory_running) report running unless named as stopped;
    // any other inspect answers true, as before.
    'if [[ "$1" == "inspect" ]]; then',
    ...stoppedContainers.map((name) => `  if [[ "$*" == *" ${name}"* ]]; then printf "false\\n"; exit 0; fi`),
    '  case "$*" in',
    '    *" memory-copier"*|*" memory-api"*|*" memory-extraction"*|*" memory-extractor"*|*" memory-indexer"*|*" memory-proposer"*|*" memory-semantics"*) printf "true\\n"; exit 0 ;;',
    '  esac',
    '  printf "true\\n"; exit 0',
    'fi',
    'if [[ "$1" == "exec" ]]; then',
    '  shift',
    '  case "$*" in',
    '    *"XINFO GROUPS"*)',
    '      if [[ -f "$VERTAIR_TEST_GROUP_FLAG" ]]; then',
    groupsReply,
    '      fi',
    '      exit 0 ;;',
    '    *"redis-cli ping"*) printf "PONG\\n"; exit 0 ;;',
    '    *"pm2 jlist"*) printf \'[{"name":"subscriber","pm2_env":{"status":"online"}}]\\n\'; exit 0 ;;',
    '  esac',
    '  exit 0',
    'fi',
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(stub, 0o755);
  return bin;
}

// A temporary checkout holding only what these two steps read: the
// configuration, the project directory and its Dockerfile, and the three
// service directories `docker compose` is run from.
function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-registry-reload-'));
  fs.writeFileSync(path.join(root, 'vertair.config.json'), JSON.stringify(CONFIG));
  fs.mkdirSync(path.join(root, 'projects', PROJECT), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', PROJECT, 'Dockerfile'), 'FROM node:22-alpine\n');
  fs.mkdirSync(path.join(root, 'services', 'scrummaster'), { recursive: true });
  fs.mkdirSync(path.join(root, 'services', 'core'), { recursive: true });
  // Step 9 also starts Memory's indexer, proposal model and semantic layer from here (held back by step 6).
  fs.mkdirSync(path.join(root, 'services', 'memory'), { recursive: true });
  // The validator the steps read their decisions back through lives in
  // the real checkout, so it is linked rather than copied.
  fs.mkdirSync(path.join(root, 'setup', 'graphs', 'engine', 'lib'), { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, 'setup', 'graphs', 'engine', 'lib', 'config'),
    path.join(root, 'setup', 'graphs', 'engine', 'lib', 'config')
  );
  return root;
}

function environment(root, options = {}) {
  const stateDir = path.join(root, '.vertair');
  fs.mkdirSync(stateDir, { recursive: true });
  const env = {
    ...process.env,
    PATH: `${stubDocker(root, options)}:${process.env.PATH}`,
    VERTAIR_ROOT: root,
    VERTAIR_STATE_DIR: stateDir,
    VERTAIR_TEST_ROOT: root,
    VERTAIR_TEST_ARGV: path.join(root, 'argv'),
    VERTAIR_TEST_GROUP_FLAG: path.join(root, 'consumer-group'),
    // A wait that is never going to succeed should fail the test, not
    // sit out the real sixty seconds first.
    VERTAIR_WAIT_ATTEMPTS: '3',
    VERTAIR_WAIT_INTERVAL: '0',
  };
  const init = spawnSync('bash', [path.join(STARTUP_DIR, 'status.sh'), 'init'], {
    env, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(init.status, 0, init.stderr);
  return env;
}

function runStep(script, env) {
  return spawnSync('bash', [path.join(STARTUP_DIR, script)], { env, encoding: 'utf8', timeout: 60000 });
}

function calls(env) {
  const file = env.VERTAIR_TEST_ARGV;
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => {
      const [cwd, ...rest] = line.split('|');
      return { cwd, command: rest.join('|') };
    });
}

function record(env) {
  return JSON.parse(fs.readFileSync(path.join(env.VERTAIR_STATE_DIR, 'status.json'), 'utf8'));
}

function completeStepsBefore(id, env) {
  const list = spawnSync('bash', [path.join(STARTUP_DIR, 'steps.sh'), 'list'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(list.status, 0, list.stderr);
  for (const line of list.stdout.trim().split('\n')) {
    const stepId = line.split('|')[1];
    if (stepId === id) continue;
    for (const action of ['step-start', 'step-done']) {
      const result = spawnSync('bash', [path.join(STARTUP_DIR, 'status.sh'), action, stepId], {
        env, encoding: 'utf8', timeout: 15000,
      });
      assert.equal(result.status, 0, result.stderr);
    }
  }
}

// ---- the reload ----

test('the step that starts the project reloads the core service too, and waits for it', () => {
  const root = makeRoot();
  const env = environment(root);
  const result = runStep('start-project.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const restarts = calls(env).filter((c) => c.command.startsWith('compose restart'));
  assert.deepEqual(
    restarts.map((c) => `${c.cwd}: ${c.command}`),
    [
      'services/scrummaster: compose restart scrummaster',
      'services/core: compose restart api consumers',
    ],
    'the project registry has to be reloaded in both services that read it'
  );

  // The step does not take the restart's word for it: the project's
  // consumer group is what it waits for.
  assert.ok(
    calls(env).some((c) => c.command.includes(`XINFO GROUPS ${COMMAND_STREAM}`)),
    "the step must confirm the project's command stream has a consumer group"
  );
  assert.match(result.stdout, new RegExp(`consuming commands for '${PROJECT}'`));
});

test('the outbox relay is left running — it never reads the project list', () => {
  const root = makeRoot();
  const env = environment(root);
  assert.equal(runStep('start-project.sh', env).status, 0);
  const restarted = calls(env).filter((c) => c.command.startsWith('compose restart'));
  assert.equal(
    restarted.some((c) => c.command.includes('relay')),
    false,
    'the relay takes each row’s project from the row itself; restarting it would only drop work'
  );
});

test('a core service that comes back still not serving the project fails the step, by name', () => {
  const root = makeRoot();
  const env = environment(root, { restartCreatesGroup: false });
  const result = runStep('start-project.sh', env);
  assert.notEqual(result.status, 0, 'a reload that did not take must not pass as a started project');
  assert.match(result.stderr, new RegExp(`not consuming '${PROJECT}'`));
  assert.ok(result.stderr.includes(COMMAND_STREAM), `the diagnostic must name ${COMMAND_STREAM}`);
  assert.equal(record(env).state, 'failed');
  assert.ok(record(env).error.includes(PROJECT));
});

// ---- the health check ----

test('health confirms the core service is serving the configured project', () => {
  const root = makeRoot();
  const env = environment(root);
  fs.writeFileSync(env.VERTAIR_TEST_GROUP_FLAG, 'restarted\n');
  completeStepsBefore('confirm-health', env);

  const result = runStep('confirm-health.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(
    calls(env).some((c) => c.command.includes(`XINFO GROUPS ${COMMAND_STREAM}`)),
    'the health check must ask about the configured project, not only about the containers'
  );
  const doc = record(env);
  assert.equal(doc.services['core-consumers'], 'healthy');
  assert.equal(doc.state, 'complete');
});

// redis-cli's real XINFO GROUPS reply arrives in more than one piece for
// any group with company (consumers, pending, more groups): the target
// group can be read before the rest of the reply has. A check that reads
// only up to its own match and stops closes the pipe out from under
// redis-cli — which then dies of SIGPIPE finishing a write nothing is
// reading — and under `set -o pipefail` that failure, not the match,
// is what the health check used to see.
test('the health check still recognizes the group once found, even while more of the reply is still arriving', () => {
  const root = makeRoot();
  const env = environment(root, { groupsReplyPauseSeconds: 0.2 });
  fs.writeFileSync(env.VERTAIR_TEST_GROUP_FLAG, 'restarted\n');
  completeStepsBefore('confirm-health', env);

  const result = runStep('confirm-health.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const doc = record(env);
  assert.equal(doc.services['core-consumers'], 'healthy');
  assert.equal(doc.state, 'complete');
});

test('health fails, naming the project, when the consumers are not serving it', () => {
  // Every container is up and every other check passes: this is exactly
  // the state the live run ended in, and the run reported success.
  const root = makeRoot();
  const env = environment(root);
  completeStepsBefore('confirm-health', env);

  const result = runStep('confirm-health.sh', env);
  assert.notEqual(result.status, 0, 'a project nothing is consuming is not a healthy platform');
  assert.match(result.stderr, /core-consumers: NOT healthy/);
  assert.ok(result.stderr.includes(PROJECT), 'the diagnostic must name the project');
  assert.ok(result.stderr.includes(COMMAND_STREAM), `the diagnostic must name ${COMMAND_STREAM}`);

  const doc = record(env);
  assert.equal(doc.state, 'failed');
  assert.equal(doc.services['core-consumers'], 'unhealthy');
  assert.equal(doc.services.redis, 'healthy');
  assert.equal(doc.adminUrl, null, 'a failed health check must not publish an address to open');
  assert.ok(doc.error.includes(PROJECT));
});

// ---- Memory's check (Durable Agent Session Record REQ-01) ----

test('health checks Memory, and passes when all seven long-running containers are running', () => {
  const root = makeRoot();
  const env = environment(root);
  fs.writeFileSync(env.VERTAIR_TEST_GROUP_FLAG, 'restarted\n');
  completeStepsBefore('confirm-health', env);

  const result = runStep('confirm-health.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(record(env).services.memory, 'healthy');
  for (const name of MEMORY_CONTAINERS) {
    assert.ok(calls(env).some((c) => c.command.startsWith('inspect') && c.command.includes(name)),
      `the memory check must ask whether ${name} is running`);
  }
});

for (const stopped of MEMORY_CONTAINERS) {
  test(`health fails, naming memory, when ${stopped} is stopped`, () => {
    const root = makeRoot();
    const env = environment(root, { stoppedContainers: [stopped] });
    fs.writeFileSync(env.VERTAIR_TEST_GROUP_FLAG, 'restarted\n');
    completeStepsBefore('confirm-health', env);

    const result = runStep('confirm-health.sh', env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not healthy: .*\bmemory\b/);
    assert.equal(record(env).services.memory, 'unhealthy');
  });
}

// ---- the PM Agents container (Agent Runtime REQ-16) ----

test('REQ-16: step 9 starts the PM Agents container after the reload and the consumer check, and waits until it runs', () => {
  const root = makeRoot();
  const env = environment(root);
  const result = runStep('start-project.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const all = calls(env).map((c) => `${c.cwd}: ${c.command}`);
  const starts = all.filter((line) => line.includes('pm-agents'));
  assert.deepEqual(
    starts.filter((line) => line.includes('compose')),
    ['services/core: compose up -d --build --force-recreate --no-deps pm-agents'],
    'one start, recreated so that a later run reads the current project list'
  );
  const start = all.indexOf('services/core: compose up -d --build --force-recreate --no-deps pm-agents');
  const scrummasterRestart = all.indexOf('services/scrummaster: compose restart scrummaster');
  const coreRestart = all.indexOf('services/core: compose restart api consumers');
  const consumerCheck = all.findIndex((line) => line.includes('XINFO GROUPS'));
  assert.ok(scrummasterRestart >= 0 && coreRestart >= 0 && consumerCheck >= 0, all.join('\n'));
  assert.ok(start > scrummasterRestart && start > coreRestart && start > consumerCheck,
    `the PM Agents container starts after both restarts and after Core consumes the project:\n${all.join('\n')}`);
  assert.ok(all.some((line, i) => i > start && line.includes('inspect') && line.includes('pm-agents')),
    'the step waits until the container is running');
});

test('REQ-16: step 9 fails, and records pm-agents unhealthy, when the PM Agents container does not run', () => {
  const root = makeRoot();
  const env = environment(root, { stoppedContainers: ['pm-agents'] });
  const result = runStep('start-project.sh', env);
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /PM Agents container is not running/);
  assert.equal(record(env).services['pm-agents'], 'unhealthy');
});

test('REQ-16: step 3 starts every service of Core\'s compose file except pm-agents, and the step list names the PM Agents at step 9', () => {
  const compose = fs.readFileSync(path.join(REPO_ROOT, 'services', 'core', 'docker-compose.yml'), 'utf8');
  const services = compose.slice(compose.indexOf('\nservices:\n'), compose.indexOf('\nnetworks:\n'))
    .split('\n').map((line) => /^  ([a-z][a-z-]*):$/.exec(line)).filter(Boolean).map((m) => m[1]);
  const startCore = fs.readFileSync(path.join(STARTUP_DIR, 'start-core.sh'), 'utf8');
  const named = /up -d \\\n  ([a-z\- ]+) \\\n/.exec(startCore)[1].split(' ');
  assert.deepEqual([...named].sort(), services.filter((name) => name !== 'pm-agents').sort(),
    'step 3 names each service of the file but pm-agents');
  // Core's one image is built first, through migrate, and no `up` builds.
  const build = startCore.indexOf('build migrate \\\n');
  const up = startCore.indexOf('up -d \\\n  core-postgres');
  assert.ok(build >= 0 && up > build, 'step 3 builds migrate, then brings the stack up');
  assert.doesNotMatch(startCore, /^[^#\n]*\bup\b[^\n]*--build/m, 'no `up` in step 3 asks for --build');
  const list = spawnSync('bash', [path.join(STARTUP_DIR, 'steps.sh'), 'list'], { encoding: 'utf8', timeout: 15000 });
  assert.match(list.stdout.split('\n').find((line) => line.includes('|start-project|')), /PM Agents container/);
});

// ---------------------------------------------------------------------------
// The project's container engine (Pull Request Verification REQ-08)
// ---------------------------------------------------------------------------

function startWith(t, options) {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = environment(root, options);
  const result = runStep('start-project.sh', env);
  const ups = fs.readFileSync(env.VERTAIR_TEST_ARGV, 'utf8').split('\n').filter(line => line.startsWith(`projects/${PROJECT}|compose up`));
  return { result, output: result.stdout + result.stderr, ups: ups.map(line => line.split('|')[1]) };
}

test('REQ-08: a project whose container engine does not start is started without it, and the step says so', (t) => {
  const { result, output, ups } = startWith(t, { services: ['db', 'engine-disk', 'engine', 'dev'], failing: ['engine-disk'] });
  assert.equal(result.status, 0, output);
  assert.deepEqual(ups, ['compose up -d --build', 'compose up -d --build db dev']);
  assert.match(output, /runs without its container engine/);
});

test('REQ-08: a project whose own container does not start stops the step, with an engine or without', (t) => {
  for (const services of [['engine-disk', 'engine', 'dev'], ['dev']]) {
    const { result, output, ups } = startWith(t, { services, failing: ['dev'] });
    assert.notEqual(result.status, 0);
    assert.match(output, /the project container did not start/);
    assert.equal(ups.length, services.length > 1 ? 2 : 1);
  }
});

test('REQ-08: a project whose engine starts is started once, with no warning', (t) => {
  const { result, output, ups } = startWith(t, { services: ['engine-disk', 'engine', 'dev'] });
  assert.equal(result.status, 0, output);
  assert.deepEqual(ups, ['compose up -d --build']);
  assert.doesNotMatch(output, /container engine/);
});
