'use strict';

// Memory's indexer, proposal model and semantic layer start at step 9, not
// step 6. The indexer's first pass embeds the platform corpus and the
// semantic layer's catch-up runs inference, both CPU-heavy, and on a small
// host they starved the project container's build; the proposal model loads
// gigabytes into memory. Step 6 therefore pulls or builds memory-proposer's image,
// starts every other Memory service and waits for those; step 9 starts
// memory-indexer, then memory-proposer, then memory-semantics (which calls
// the proposer) once the project container is up; step 10 requires all
// seven long-running containers (lib.sh's memory_running).
//
// docker is a stand-in that records every call and answers the questions
// these steps ask; nothing here touches a real daemon.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const STARTUP_DIR = path.join(REPO_ROOT, 'scripts', 'startup');
const PROJECT = 'indexer-project';
const NOT_INDEXER = ['memory-copier', 'memory-api', 'memory-extraction', 'memory-extractor'];
const COMPOSE_SERVICES = [
  'memory-postgres', 'migrate', 'memory-copier', 'memory-api',
  'memory-extraction', 'memory-extractor', 'memory-indexer', 'memory-proposer', 'memory-semantics',
];
const HELD = ['memory-indexer', 'memory-proposer', 'memory-semantics'];

const CONFIG = {
  schemaVersion: 2,
  authMethod: 'api-key',
  project: { name: PROJECT, type: 'web', stack: 'node-express' },
  repository: { url: 'https://github.com/an-org/a-repo.git' },
};

// `stopped` names containers that report not running. Everything else is
// running. The core consumer group exists from the start so step 9's
// existing wait passes.
function stubDocker(dir, stopped, failing, arch) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const stub = path.join(bin, 'docker');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env bash',
    'printf "%s|%s\\n" "${PWD#$VERTAIR_TEST_ROOT/}" "$*" >> "$VERTAIR_TEST_ARGV"',
    ...(failing ? [`if [[ "$*" == "${failing}"* ]]; then exit 1; fi`] : []),
    ...(arch ? [`if [[ "$1" == "version" ]]; then printf "${arch}\\n"; exit 0; fi`] : []),
    'if [[ "$1" == "inspect" ]]; then',
    ...stopped.map((name) => `  if [[ "$*" == *" ${name}"* ]]; then printf "false\\n"; exit 0; fi`),
    '  printf "true\\n"; exit 0',
    'fi',
    'if [[ "$1" == "exec" && "$*" == *"XINFO GROUPS"* ]]; then printf "name\\ncore\\n"; fi',
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(stub, 0o755);
  return bin;
}

function makeEnv({ stopped = [], failing = null, arch = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-indexer-deferral-'));
  fs.writeFileSync(path.join(root, 'vertair.config.json'), JSON.stringify(CONFIG));
  fs.mkdirSync(path.join(root, 'projects', PROJECT), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', PROJECT, 'Dockerfile'), 'FROM node:22-alpine\n');
  for (const service of ['scrummaster', 'core', 'memory']) {
    fs.mkdirSync(path.join(root, 'services', service), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'services', 'memory', '.env'), 'X=1\n');
  fs.mkdirSync(path.join(root, 'setup', 'graphs', 'engine', 'lib'), { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, 'setup', 'graphs', 'engine', 'lib', 'config'),
    path.join(root, 'setup', 'graphs', 'engine', 'lib', 'config')
  );
  const stateDir = path.join(root, '.vertair');
  fs.mkdirSync(stateDir, { recursive: true });
  const env = {
    ...process.env,
    PATH: `${stubDocker(root, stopped, failing, arch)}:${process.env.PATH}`,
    VERTAIR_ROOT: root,
    VERTAIR_STATE_DIR: stateDir,
    VERTAIR_TEST_ROOT: root,
    VERTAIR_TEST_ARGV: path.join(root, 'argv'),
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
  if (!fs.existsSync(env.VERTAIR_TEST_ARGV)) return [];
  return fs.readFileSync(env.VERTAIR_TEST_ARGV, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => {
      const [cwd, ...rest] = line.split('|');
      return { cwd, command: rest.join('|') };
    });
}

function memoryUps(env) {
  return calls(env).filter((c) => c.cwd === 'services/memory' && c.command.startsWith('compose up'));
}

// ---- step 6 ----

test('step 6 names every Memory service except the indexer, the proposal model and the semantic layer, and logs that they are held', () => {
  const env = makeEnv();
  const result = runStep('start-memory.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const ups = memoryUps(env);
  assert.equal(ups.length, 1, 'step 6 brings Memory up with one compose call');
  const named = ups[0].command.split(/\s+/).filter((word) => COMPOSE_SERVICES.includes(word));
  assert.deepEqual(
    named.sort(),
    COMPOSE_SERVICES.filter((s) => !HELD.includes(s)).sort(),
    'every service but the held three, named, so nothing starts them as a dependency'
  );
  for (const held of HELD) {
    assert.ok(!ups[0].command.includes(held), `step 6 must not start ${held}`);
  }
  assert.match(result.stdout, /memory-indexer, memory-proposer and memory-semantics are held until step 9/);
});

test("step 6 builds memory-proposer's image before Memory comes up, and only builds it", () => {
  const env = makeEnv();
  const result = runStep('start-memory.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const memory = calls(env).filter((c) => c.cwd === 'services/memory');
  const build = memory.findIndex((c) => c.command === 'compose build memory-proposer');
  const up = memory.findIndex((c) => c.command.startsWith('compose up'));
  assert.ok(build >= 0 && up >= 0, JSON.stringify(memory));
  assert.ok(build < up, "the proposer's image is built before the rest of Memory comes up");
  assert.ok(!memory.some((c) => c.command.startsWith('compose up') && c.command.includes('memory-proposer')),
    'step 6 must not start memory-proposer');
});

test("step 6 fails, by name, when memory-proposer's image does not build", () => {
  const env = makeEnv({ failing: 'compose build memory-proposer' });
  const result = runStep('start-memory.sh', env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /memory-proposer's image did not build/);
});

// Every Memory service with `build: .` names `image: vertair-memory`, so one
// build through `migrate` makes that image; memory-extractor's is its own.
// An `up --build` would build the shared image once per service.
test("step 6 builds Memory's shared image through migrate, then memory-extractor's, then comes up without --build", () => {
  const env = makeEnv();
  const result = runStep('start-memory.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const memory = calls(env).filter((c) => c.cwd === 'services/memory').map((c) => c.command);
  const builds = memory.filter((c) => c.startsWith('compose build') && c !== 'compose build memory-proposer');
  assert.deepEqual(builds, ['compose build migrate', 'compose build memory-extractor'], JSON.stringify(memory));
  const up = memory.findIndex((c) => c.startsWith('compose up'));
  assert.ok(memory.indexOf('compose build migrate') < memory.indexOf('compose build memory-extractor'));
  assert.ok(memory.indexOf('compose build memory-extractor') < up, 'both images are built before Memory comes up');
  assert.ok(!memoryUps(env).some((c) => c.command.includes('--build')), 'no `up` in step 6 builds');
});

for (const failing of ['compose build migrate', 'compose build memory-extractor']) {
  test(`step 6 stops, with the message it prints today, when \`${failing}\` fails`, () => {
    const env = makeEnv({ failing });
    const result = runStep('start-memory.sh', env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Memory did not start/);
    assert.equal(memoryUps(env).length, 0, 'no `up` after a failed build');
  });
}

// On an upgrade the old version's memory-indexer is still running when step 6
// begins. The `up` runs Memory's migrations, and after `index` 0005 the old
// indexer's inserts fail and its failure handler deletes index units, so it
// is stopped before that `up` (BF-084).
test('step 6 stops the running memory-indexer before the `up` that runs the migrations', () => {
  const env = makeEnv();
  const result = runStep('start-memory.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const memory = calls(env).filter((c) => c.cwd === 'services/memory');
  const stop = memory.findIndex((c) => c.command === 'compose stop memory-indexer');
  const up = memory.findIndex((c) => c.command.startsWith('compose up'));
  assert.ok(stop >= 0, `step 6 must stop memory-indexer: ${JSON.stringify(memory)}`);
  assert.ok(up >= 0, JSON.stringify(memory));
  assert.ok(stop < up, 'memory-indexer is stopped before the `up` that runs the migrations, not after it');
  assert.ok(memory.findIndex((c, i) => i > stop && c.command.includes('memory-indexer')) < 0,
    'step 6 does not start memory-indexer again; step 9 does');
});

test('step 6 succeeds on a first install, where there is no memory-indexer to stop', () => {
  // The stand-in answers `compose stop` with 0 whether or not a container
  // exists, as Compose does for a service with no container.
  const env = makeEnv({ stopped: HELD });
  const result = runStep('start-memory.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(calls(env).some((c) => c.cwd === 'services/memory' && c.command === 'compose stop memory-indexer'));
});

test('step 6 fails, by name, before any migration runs, when memory-indexer cannot be stopped', () => {
  const env = makeEnv({ failing: 'compose stop memory-indexer' });
  const result = runStep('start-memory.sh', env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /could not stop the running memory-indexer/);
  assert.equal(memoryUps(env).length, 0, 'no `up`, so no migration, after a failed stop');
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.VERTAIR_STATE_DIR, 'status.json'), 'utf8')).state, 'failed');
});

// The published image: pulled only when it is the image of the checkout's own
// services/memory/proposer, else built.
const PUBLISHED = 'ghcr.io/crashtest00/ai-gang/memory-proposer';

function commitProposer(env) {
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: env.VERTAIR_ROOT, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const dir = path.join(env.VERTAIR_ROOT, 'services', 'memory', 'proposer');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Dockerfile'), 'FROM scratch\n');
  git('init', '-q');
  git('add', 'services/memory/proposer');
  git('commit', '-q', '-m', 'proposer');
  return { dir, image: `${PUBLISHED}:${git('rev-parse', 'HEAD:services/memory/proposer')}` };
}

function proposerCalls(env) {
  return calls(env).map((c) => c.command)
    .filter((c) => /^(pull|tag|rmi) /.test(c) || c === 'compose build memory-proposer');
}

test("step 6 pulls the image published for the checkout's proposer folder and does not build it", () => {
  const env = makeEnv({ arch: 'amd64' });
  const { image } = commitProposer(env);
  const result = runStep('start-memory.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(proposerCalls(env), [`pull -q ${image}`, `tag ${image} vertair-memory-proposer`, `rmi ${image}`]);
});

test('step 6 builds the image when the pull fails', () => {
  const env = makeEnv({ arch: 'amd64', failing: 'pull' });
  const { image } = commitProposer(env);
  const result = runStep('start-memory.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(proposerCalls(env), [`pull -q ${image}`, 'compose build memory-proposer']);
  assert.match(result.stdout, /building it here/);
});

test('step 6 builds the image, without asking the registry, when the folder has changes or the daemon is not amd64', () => {
  const edited = makeEnv({ arch: 'amd64' });
  fs.writeFileSync(path.join(commitProposer(edited).dir, 'untracked'), 'x');
  const arm = makeEnv({ arch: 'arm64' });
  commitProposer(arm);
  for (const env of [edited, arm]) {
    const result = runStep('start-memory.sh', env);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.deepEqual(proposerCalls(env), ['compose build memory-proposer']);
  }
});

test('the workflow publishes the image step 6 asks for', () => {
  const workflow = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'memory-proposer-image.yml'), 'utf8');
  assert.ok(workflow.includes(`IMAGE: ${PUBLISHED}\n`));
  assert.ok(workflow.includes('git rev-parse HEAD:services/memory/proposer'));
});

test('step 6 does not wait for the indexer, the proposal model or the semantic layer', () => {
  const env = makeEnv({ stopped: HELD });
  const result = runStep('start-memory.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(
    !calls(env).some((c) => c.command.startsWith('inspect') && c.command.includes('memory-indexer')),
    'step 6 must not ask about the indexer'
  );
  assert.ok(
    !calls(env).some((c) => c.command.startsWith('inspect') && c.command.includes('memory-semantics')),
    'step 6 must not ask about the semantic layer'
  );
  assert.ok(
    !calls(env).some((c) => c.command.startsWith('inspect') && c.command.includes('memory-proposer')),
    'step 6 must not ask about the proposal model'
  );
});

// ---- the check in lib.sh ----

function memoryRunning(env, ...args) {
  return spawnSync('bash', ['-c', `source "${path.join(STARTUP_DIR, 'lib.sh')}"; memory_running ${args.join(' ')}`], {
    env, encoding: 'utf8', timeout: 15000,
  }).status;
}

for (const held of HELD) {
  test(`memory_running --without-indexer ignores ${held}; plain memory_running requires it`, () => {
    const env = makeEnv({ stopped: [held] });
    assert.equal(memoryRunning(env, '--without-indexer'), 0);
    assert.notEqual(memoryRunning(env), 0);
  });
}

for (const stopped of NOT_INDEXER) {
  test(`memory_running --without-indexer still fails when ${stopped} is stopped`, () => {
    const env = makeEnv({ stopped: [stopped] });
    assert.notEqual(memoryRunning(env, '--without-indexer'), 0);
  });
}

// ---- step 9 ----

test('step 9 starts the indexer, then the proposal model, then the semantic layer, after the project container and the reloads', () => {
  const env = makeEnv();
  const result = runStep('start-project.sh', env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const all = calls(env);
  const projectUp = all.findIndex((c) => c.cwd === `projects/${PROJECT}` && c.command.startsWith('compose up'));
  const coreRestart = all.findIndex((c) => c.cwd === 'services/core' && c.command.startsWith('compose restart'));
  const indexerUp = all.findIndex((c) => c.cwd === 'services/memory' && c.command === 'compose up -d memory-indexer');
  const proposerUp = all.findIndex((c) => c.cwd === 'services/memory' && c.command === 'compose up -d memory-proposer');
  const semanticsUp = all.findIndex((c) => c.cwd === 'services/memory' && c.command === 'compose up -d memory-semantics');
  assert.ok(projectUp >= 0 && coreRestart >= 0 && indexerUp >= 0 && proposerUp >= 0 && semanticsUp >= 0,
    JSON.stringify(all));
  assert.ok(projectUp < coreRestart && coreRestart < indexerUp && indexerUp < proposerUp && proposerUp < semanticsUp,
    'the indexer, the proposal model and then the semantic layer start last: after the project container is up and the reloads are done');
  const proposerChecked = all.findIndex((c) => c.command.startsWith('inspect') && c.command.includes('memory-proposer'));
  assert.ok(proposerUp < proposerChecked && proposerChecked < semanticsUp,
    'step 9 waits for memory-proposer to be running before it starts the semantic layer');
  assert.ok(!all.some((c) => c.command.startsWith('compose up') && c.command.includes('--build')
      && c.command.includes('memory-proposer')),
    "step 9 does not rebuild the proposer's image: step 6 built it");
  assert.match(result.stdout, /memory-indexer is running/);
  assert.match(result.stdout, /memory-proposer is running/);
  assert.match(result.stdout, /memory-semantics is running/);
});

test('step 9 fails, by name, when the proposal model does not come up, and does not start the semantic layer', () => {
  const env = makeEnv({ stopped: ['memory-proposer'] });
  const result = runStep('start-project.sh', env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /memory-proposer is not running/);
  assert.ok(!calls(env).some((c) => c.command === 'compose up -d memory-semantics'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.VERTAIR_STATE_DIR, 'status.json'), 'utf8')).state, 'failed');
});

test('step 9 fails, by name, when the indexer does not come up', () => {
  const env = makeEnv({ stopped: ['memory-indexer'] });
  const result = runStep('start-project.sh', env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /memory-indexer is not running/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.VERTAIR_STATE_DIR, 'status.json'), 'utf8')).state, 'failed');
});

test('step 9 fails, by name, when the semantic layer does not come up', () => {
  const env = makeEnv({ stopped: ['memory-semantics'] });
  const result = runStep('start-project.sh', env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /memory-semantics is not running/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.VERTAIR_STATE_DIR, 'status.json'), 'utf8')).state, 'failed');
});

// ---- the contract ----

test('steps.sh says where the indexer starts, in step 6 and step 9', () => {
  const list = spawnSync('bash', [path.join(STARTUP_DIR, 'steps.sh'), 'list'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(list.status, 0, list.stderr);
  const byId = Object.fromEntries(list.stdout.trim().split('\n').map((l) => {
    const [, id, , description] = l.split('|');
    return [id, description];
  }));
  assert.match(byId['start-memory'], /without its indexer or semantic layer/);
  assert.match(byId['start-project'], /then start Memory's indexer and semantic layer/);
});
