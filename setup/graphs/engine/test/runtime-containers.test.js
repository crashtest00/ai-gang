'use strict';

// Agent Runtime REQ-03 (C13), REQ-13, REQ-14 and REQ-16, in the files that
// build and start the containers: the image templates, the project's token
// that scripts/init-project.sh writes, and the pieces of startup the runtime
// changes. Each piece runs through the code that runs in production:
// init-project.sh runs as a script against a stand-in `docker` that answers
// the Core API container's token command, and the templates are read as the
// builds read them. No test calls a model.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'init-project.sh');
const TEMPLATES = path.join(REPO_ROOT, 'Docker Templates');
const PROJECT = 'acceptance-project';
const ISSUED = 'issued-token-value';
const read = (file) => fs.readFileSync(file, 'utf8');

// ---- the image templates ----

const START_LINE = 'pm2 start tini --name subscriber --interpreter none -- -s -- node /agent-docs/runtime/main.ts';

test('REQ-13/REQ-14: the Node template installs tini and starts the runtime under it, named subscriber in pm2', () => {
  const template = read(path.join(TEMPLATES, 'Dockerfile-node.template'));
  assert.match(template, /apk add --no-cache[^\n]*\\\n(?:[^\n]*\\\n)*\s+tini\n/);
  assert.ok(template.includes(START_LINE), 'the entrypoint starts the runtime under tini -s');
  assert.equal(template.includes('subscriber.js'), false);
});

test('REQ-13/REQ-14: the desktop framework template installs Debian\'s tini and starts the runtime the same way', () => {
  const template = read(path.join(TEMPLATES, 'Dockerfile-tauri.template'));
  const install = template.slice(template.indexOf('apt-get install'), template.indexOf('rm -rf /var/lib/apt/lists'));
  assert.match(install, /^\s+tini \\$/m);
  assert.ok(template.includes(START_LINE));
  assert.equal(template.includes('subscriber.js'), false);
});

test('REQ-14: no start line, script or file names the subscriber', () => {
  const files = [
    ...fs.readdirSync(TEMPLATES).map((name) => path.join(TEMPLATES, name)),
    SCRIPT_PATH,
    ...fs.readdirSync(path.join(REPO_ROOT, 'scripts', 'startup')).map((name) => path.join(REPO_ROOT, 'scripts', 'startup', name)),
    path.join(REPO_ROOT, 'services', 'pm-agents', 'entrypoint'),
    path.join(REPO_ROOT, 'services', 'pm-agents', 'Dockerfile'),
  ].filter((file) => fs.statSync(file).isFile());
  const offenders = files.filter((file) => /subscriber\.js/.test(read(file))).map((file) => path.relative(REPO_ROOT, file));
  assert.deepEqual(offenders, []);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'setup', 'subscriber.js')), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'setup', 'subscriber.test.js')), false);
});

test('the printed start command runs the runtime under tini', () => {
  assert.ok(read(SCRIPT_PATH).includes('tini -s -- node /agent-docs/runtime/main.ts'));
});

test('the container suite no longer reads or runs the deleted files', () => {
  const script = read(path.join(REPO_ROOT, 'setup', 'commons', 'tools', 'test.sh'));
  assert.equal(/subscriber\.(test\.)?js/.test(script), false);
});

// ---- the engine, in what a verifier is told and is given (REQ-08) ----

const SKILL = path.join(REPO_ROOT, 'setup', 'modules', 'quality-engineer', 'skills', 'quality-engineer', 'SKILL.md');

test('REQ-08: the verifier\'s skill no longer says that nothing can be built, and says when the running software is unverifiable', () => {
  const skill = read(SKILL);
  assert.equal(/does not build or start the project's image/.test(skill), false);
  assert.match(skill, /When `DOCKER_HOST` is not set, .* is `unverifiable`/);
});

test('REQ-08: every docker command in the skill that makes something gives it the turn\'s label, and no command names another engine', () => {
  const commands = [...read(SKILL).matchAll(/```sh\n([\s\S]*?)```/g)].flatMap((block) => block[1].split('\n'));
  const making = commands.filter((line) => /^docker (build|run|create|network create|volume create)\b/.test(line));
  assert.ok(making.length >= 2, 'the skill builds and runs an image');
  for (const line of making) assert.ok(line.includes('--label "$VERTAIR_ENGINE_LABEL"'), line);
  assert.equal(commands.some((line) => /DOCKER_HOST=|docker\.sock|docker (-H|--host)/.test(line)), false);
});

test('REQ-08: the skill\'s browser script names the browser and the driver that both image templates install', () => {
  const skill = read(SKILL);
  for (const name of ['Dockerfile-node.template', 'Dockerfile-tauri.template']) {
    const template = read(path.join(TEMPLATES, name));
    for (const part of ['chromium-headless-shell', 'playwright-core']) {
      assert.ok(skill.includes(part), part);
      assert.ok(template.includes(part), `${name}: ${part}`);
    }
  }
});

// ---- init-project.sh's token ----

function stubDocker(dir, { answer = ISSUED } = {}) {
  const bin = path.join(dir, 'docker-bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'docker'), [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$VERTAIR_TEST_DOCKER_ARGV"',
    'if [[ "$1" == "volume" && "$2" == "inspect" ]]; then exit 0; fi',
    'if [[ "$1" == "exec" && "$*" == *"issue_project_token"* ]]; then',
    `  printf '%s\\n' '${answer}'`,
    '  exit 0',
    'fi',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });
  return bin;
}

function makeEnv(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-runtime-token-'));
  const projects = path.join(root, 'projects');
  fs.mkdirSync(projects);
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify({ projects: [] }));
  fs.writeFileSync(path.join(root, 'platform.env'), 'ANTHROPIC_API_KEY=a-test-only-value\n');
  fs.writeFileSync(path.join(root, 'platform.config.json'), JSON.stringify({
    schemaVersion: 2,
    authMethod: 'api-key',
    project: { name: 'platform-project', type: 'web', stack: 'node-express' },
    repository: { url: 'https://github.com/an-org/a-repo.git' },
  }));
  fs.writeFileSync(path.join(root, 'project.config.json'), JSON.stringify({
    schemaVersion: 2, project: { name: PROJECT, type: 'web', stack: 'node-express' },
  }));
  const tokens = path.join(root, 'core-tokens');
  const env = {
    ...process.env,
    PATH: `${stubDocker(root, options)}${path.delimiter}${process.env.PATH}`,
    VERTAIR_TEST_DOCKER_ARGV: path.join(root, 'docker-argv.log'),
    VERTAIR_PROJECTS_DIR: projects,
    VERTAIR_PROJECTS_CONFIG: path.join(root, 'projects.json'),
    VERTAIR_CORE_TOKENS_DIR: tokens,
    HQ_ENV: path.join(root, 'platform.env'),
    VERTAIR_CONFIG_FILE: path.join(root, 'platform.config.json'),
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  delete env.GH_TOKEN;
  return { root, env, projects, tokens, envFile: path.join(projects, PROJECT, '.env'), tokenFile: path.join(tokens, PROJECT) };
}

function runInit(setup) {
  return spawnSync('bash', [SCRIPT_PATH, '--config', path.join(setup.root, 'project.config.json')], {
    cwd: REPO_ROOT, env: setup.env, input: '', encoding: 'utf8', timeout: 120000,
  });
}

const issueCalls = (setup) => (fs.existsSync(setup.env.VERTAIR_TEST_DOCKER_ARGV)
  ? read(setup.env.VERTAIR_TEST_DOCKER_ARGV).split('\n').filter((line) => line.includes('issue_project_token')) : []);
const tokenLines = (file) => read(file).split('\n').filter((line) => line.startsWith('VERTAIR_CORE_TOKEN='));

test('REQ-03: a new project gets a token, issued once through the Core API container, in its .env and in core-tokens/<project>, never printed', () => {
  const setup = makeEnv();
  const result = runInit(setup);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(issueCalls(setup), [`exec core-api python manage.py issue_project_token --project ${PROJECT}`]);
  assert.deepEqual(tokenLines(setup.envFile), [`VERTAIR_CORE_TOKEN=${ISSUED}`]);
  assert.equal(read(setup.tokenFile), `${ISSUED}\n`);
  assert.equal(fs.statSync(setup.tokenFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(setup.envFile).mode & 0o777, 0o600);
  assert.equal((result.stdout + result.stderr).includes(ISSUED), false, 'the token is never echoed');
});

test('REQ-03 (SR-5-04): a project whose .env exists gets the token line and the file, and a token is issued only when it has none', () => {
  const setup = makeEnv();
  assert.equal(runInit(setup).status, 0);
  // An existing project, as one initialised before the runtime: a .env with no token and no file.
  fs.writeFileSync(setup.envFile, read(setup.envFile).split('\n').filter((line) => !line.startsWith('VERTAIR_CORE_TOKEN=')).join('\n'));
  fs.rmSync(setup.tokenFile);
  fs.writeFileSync(setup.env.VERTAIR_TEST_DOCKER_ARGV, '');
  const result = runInit(setup);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(issueCalls(setup).length, 1, 'a project with no token is issued one');
  assert.deepEqual(tokenLines(setup.envFile), [`VERTAIR_CORE_TOKEN=${ISSUED}`], 'the .env that existed received the line');
  assert.equal(read(setup.tokenFile), `${ISSUED}\n`);

  // Run again: the project has a token, so none is issued and nothing is added twice.
  fs.writeFileSync(setup.env.VERTAIR_TEST_DOCKER_ARGV, '');
  assert.equal(runInit(setup).status, 0);
  assert.deepEqual(issueCalls(setup), []);
  assert.equal(tokenLines(setup.envFile).length, 1);
});

test('REQ-03: a token the .env holds is copied to the file, and one the file holds to the .env, with none issued', () => {
  const setup = makeEnv();
  assert.equal(runInit(setup).status, 0);
  fs.rmSync(setup.tokenFile);
  fs.writeFileSync(setup.env.VERTAIR_TEST_DOCKER_ARGV, '');
  assert.equal(runInit(setup).status, 0);
  assert.deepEqual(issueCalls(setup), []);
  assert.equal(read(setup.tokenFile), `${ISSUED}\n`);

  fs.writeFileSync(setup.envFile, read(setup.envFile).split('\n').filter((line) => !line.startsWith('VERTAIR_CORE_TOKEN=')).join('\n'));
  assert.equal(runInit(setup).status, 0);
  assert.deepEqual(issueCalls(setup), []);
  assert.deepEqual(tokenLines(setup.envFile), [`VERTAIR_CORE_TOKEN=${ISSUED}`]);
});

test('REQ-03: when the Core API container issues nothing, the script says so, writes no token and does not fail', () => {
  const setup = makeEnv({ answer: '' });
  const result = runInit(setup);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /No token for Core's API was issued/);
  assert.equal(fs.existsSync(setup.tokenFile), false);
  assert.deepEqual(tokenLines(setup.envFile), []);
});
