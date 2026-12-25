'use strict';

// A Claude credential changed after a project was created must reach that
// project's .env when the install runs again. Before this, scripts/
// init-project.sh wrote the credential only while creating .env, so a
// rerun left the old one in place: the project's agents failed with a 401
// while the install reported every service healthy.
//
// Each test creates a project through the real script, then rewrites its
// .env to a known set of lines and runs the script again against it.
// Isolation: every run gets its own temp projects directory, projects.json,
// HQ_ENV, Core token directory and a `docker` stand-in, so nothing reaches a
// daemon, a network or the real checkout.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'init-project.sh');
const PROJECT = 'credential-project';
const CREDENTIAL_VAR = 'ANTHROPIC_API_KEY'; // the api-key method's credential

const OLD_VALUE = 'sk-ant-old-value-1234';
// Every character the brief names: $ & / |, plus a backslash and a quote,
// none of which may be read as a pattern or as shell text.
const NEW_VALUE = 'sk-ant-new$HOME&x/y|z\\1"q$(id)';

function stubDocker(root) {
  const bin = path.join(root, 'docker-bin');
  fs.mkdirSync(bin, { recursive: true });
  const stub = path.join(bin, 'docker');
  fs.writeFileSync(stub, '#!/usr/bin/env bash\nexit 0\n');
  fs.chmodSync(stub, 0o755);
  return bin;
}

function makeIsolatedEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-credential-'));
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  const projectsConfig = path.join(root, 'projects.json');
  fs.writeFileSync(projectsConfig, JSON.stringify({ projects: [] }, null, 2));
  const platformConfig = path.join(root, 'platform.config.json');
  fs.writeFileSync(platformConfig, JSON.stringify({
    schemaVersion: 2,
    authMethod: 'api-key',
    project: { name: 'platform-project', type: 'web', stack: 'node-express' },
    repository: { url: 'https://github.com/an-org/a-repo.git' },
  }));
  const configFile = path.join(root, 'vertair.config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    schemaVersion: 2,
    project: { name: PROJECT, type: 'web', stack: 'node-express' },
  }));
  const hqEnv = path.join(root, 'platform.env');
  const env = {
    ...process.env,
    PATH: `${stubDocker(root)}${path.delimiter}${process.env.PATH}`,
    VERTAIR_PROJECTS_DIR: projectsDir,
    VERTAIR_PROJECTS_CONFIG: projectsConfig,
    VERTAIR_CONFIG_FILE: platformConfig,
    VERTAIR_CORE_TOKENS_DIR: path.join(root, 'core-tokens'),
    HQ_ENV: hqEnv,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  for (const name of ['GH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) delete env[name];
  return { root, configFile, hqEnv, env, projectEnv: path.join(projectsDir, PROJECT, '.env') };
}

function run(ctx, hqEnvContent) {
  fs.writeFileSync(ctx.hqEnv, hqEnvContent);
  return spawnSync('bash', [SCRIPT_PATH, '--config', ctx.configFile], {
    cwd: REPO_ROOT, env: ctx.env, input: '', encoding: 'utf8', timeout: 60000,
  });
}

// The project's own GitHub token, a CRLF line, a comment and a line with no
// trailing newline: every one of them must keep its bytes and its order.
function existingEnv(credentialLine) {
  return [
    `PROJECT_NAME=${PROJECT}`,
    'REDIS_HOST=vertair-redis',
    '# a comment the operator wrote',
    ...(credentialLine === null ? [] : [credentialLine]),
    'GITHUB_URL=',
    'GH_TOKEN=github_pat_project_own_token',
    'WINDOWS_LINE=kept\r',
    'VERTAIR_CORE_TOKEN=core-token-kept',
  ].join('\n');
}

function createProject() {
  const ctx = makeIsolatedEnv();
  const first = run(ctx, `${CREDENTIAL_VAR}=${OLD_VALUE}\n`);
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  assert.ok(fs.existsSync(ctx.projectEnv), 'the first run creates the project .env');
  return ctx;
}

function assertNoValueIn(result) {
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(output.includes(OLD_VALUE), false, 'the old value must never be printed');
  assert.equal(output.includes(NEW_VALUE), false, 'the new value must never be printed');
  assert.equal(output.includes('sk-ant-new'), false, 'no part of the new value may be printed');
}

test('a changed credential replaces only its own line, as data, and the file stays 0600', () => {
  const ctx = createProject();
  const before = existingEnv(`${CREDENTIAL_VAR}=${OLD_VALUE}`);
  fs.writeFileSync(ctx.projectEnv, before, { mode: 0o644 });
  fs.chmodSync(ctx.projectEnv, 0o644);

  const result = run(ctx, `${CREDENTIAL_VAR}=${NEW_VALUE}\n`);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const after = fs.readFileSync(ctx.projectEnv, 'utf8');
  assert.equal(after, before.replace(`${CREDENTIAL_VAR}=${OLD_VALUE}`, `${CREDENTIAL_VAR}=${NEW_VALUE}`),
    'only the credential line changes; every other byte and line order is kept');
  assert.equal(fs.statSync(ctx.projectEnv).mode & 0o777, 0o600);
  assert.match(result.stdout, new RegExp(`Updated ${CREDENTIAL_VAR} in .*${PROJECT}/\\.env`));
  assertNoValueIn(result);
  const leftovers = fs.readdirSync(path.dirname(ctx.projectEnv)).filter((n) => n.startsWith('.env.'));
  assert.deepEqual(leftovers, [], 'no temporary file is left beside .env');
});

test('a missing credential line is appended and nothing else changes', () => {
  const ctx = createProject();
  const before = existingEnv(null);
  fs.writeFileSync(ctx.projectEnv, before);

  const result = run(ctx, `${CREDENTIAL_VAR}=${NEW_VALUE}\n`);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(fs.readFileSync(ctx.projectEnv, 'utf8'), `${before}\n${CREDENTIAL_VAR}=${NEW_VALUE}\n`);
  assert.equal(fs.statSync(ctx.projectEnv).mode & 0o777, 0o600);
  assert.match(result.stdout, new RegExp(`Updated ${CREDENTIAL_VAR} in `));
  assertNoValueIn(result);
});

test('with the same value the file is not written', () => {
  const ctx = createProject();
  const before = existingEnv(`${CREDENTIAL_VAR}=${NEW_VALUE}`);
  fs.writeFileSync(ctx.projectEnv, before);
  const past = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(ctx.projectEnv, past, past);
  const statBefore = fs.statSync(ctx.projectEnv);

  const result = run(ctx, `${CREDENTIAL_VAR}=${NEW_VALUE}\n`);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const statAfter = fs.statSync(ctx.projectEnv);
  assert.equal(fs.readFileSync(ctx.projectEnv, 'utf8'), before);
  assert.equal(statAfter.ino, statBefore.ino, 'the file is not replaced');
  assert.equal(statAfter.mtimeMs, statBefore.mtimeMs, 'the file is not written');
  assert.equal(result.stdout.includes(`Updated ${CREDENTIAL_VAR}`), false);
  assertNoValueIn(result);
});

test('with an empty value the stored credential stays', () => {
  const ctx = createProject();
  const before = existingEnv(`${CREDENTIAL_VAR}=${OLD_VALUE}`);
  fs.writeFileSync(ctx.projectEnv, before);
  const inode = fs.statSync(ctx.projectEnv).ino;

  for (const hqEnv of [`${CREDENTIAL_VAR}=\n`, 'GH_TOKEN=\n']) {
    const result = run(ctx, hqEnv);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(fs.readFileSync(ctx.projectEnv, 'utf8'), before, 'an empty value never replaces a stored one');
    assert.equal(fs.statSync(ctx.projectEnv).ino, inode);
    assert.equal(result.stdout.includes(`Updated ${CREDENTIAL_VAR}`), false);
    assertNoValueIn(result);
  }
});
