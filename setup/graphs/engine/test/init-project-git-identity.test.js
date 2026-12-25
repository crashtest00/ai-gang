'use strict';

// BF-088: project setup commits the new project's files, and on a host where
// git has no identity that commit used to fail with git's own message, after
// every prompt had been answered and the files written. The script now checks
// for an author and a committer ahead of every prompt and every write, and
// stops with a message that gives the two `git config --global` commands.
//
// Every run here has an empty home directory, no GIT_* identity variables, no
// global or system git configuration, and user.useConfigOnly=true, so git can
// neither read nor guess an identity and the result does not depend on the
// host. `docker` is stubbed, as in init-project-trees.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'init-project.sh');
const PROJECT = 'identity-project';
const IDENTITY_VARS = [
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
  'EMAIL', 'GIT_DIR', 'GIT_WORK_TREE',
  // Without a token setup configures the remote and pushes nothing, so no
  // run here reaches GitHub.
  'GH_TOKEN', 'GITHUB_TOKEN',
];

function makeEnv({ repository = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-init-identity-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(projectsDir);
  const bin = path.join(root, 'docker-bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), '#!/usr/bin/env bash\nexit 0\n');
  fs.chmodSync(path.join(bin, 'docker'), 0o755);
  const platform = path.join(root, 'platform.config.json');
  fs.writeFileSync(platform, JSON.stringify({
    schemaVersion: 2,
    authMethod: 'api-key',
    project: { name: 'platform-project', type: 'web', stack: 'node-express' },
    repository: { url: 'https://github.com/an-org/a-repo.git' },
  }));
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify({ projects: [] }));
  const config = path.join(root, 'config.json');
  const projectConfig = {
    schemaVersion: 2,
    project: { name: PROJECT, type: 'web', stack: 'node-express' },
  };
  if (repository) projectConfig.repository = { url: 'https://github.com/an-org/a-repo.git' };
  fs.writeFileSync(config, JSON.stringify(projectConfig));

  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (IDENTITY_VARS.includes(name) || name.startsWith('GIT_CONFIG')) delete env[name];
  }
  Object.assign(env, {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'user.useConfigOnly',
    GIT_CONFIG_VALUE_0: 'true',
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    VERTAIR_PROJECTS_DIR: projectsDir,
    VERTAIR_PROJECTS_CONFIG: path.join(root, 'projects.json'),
    HQ_ENV: path.join(root, 'nonexistent.env'),
    VERTAIR_CONFIG_FILE: platform,
    VERTAIR_CORE_TOKENS_DIR: path.join(root, 'core-tokens'),
  });
  return { env, config, projectsDir, projectDir: path.join(projectsDir, PROJECT) };
}

function run(args, env, input) {
  return spawnSync('bash', [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT, env, input, encoding: 'utf8', timeout: 30000,
  });
}

function assertStoppedEarly(result, t) {
  assert.notEqual(result.status, 0, 'setup exits with a failure');
  assert.match(result.stderr, /git has no author or committer identity/);
  assert.match(result.stderr, /git refuses a commit without a name and an email/);
  assert.match(result.stderr, /git config --global user\.name /);
  assert.match(result.stderr, /git config --global user\.email /);
  assert.ok(!fs.existsSync(t.projectDir), 'no project directory is created');
  assert.deepEqual(fs.readdirSync(t.projectsDir), [], 'nothing is written under projects/');
  assert.ok(!/Project name|Deployment target|Continue\?/.test(result.stdout), 'no question is asked');
}

test('with a repository to commit to and no git identity, --config setup stops before any write and says how to set one', () => {
  const t = makeEnv();
  // The host really has no identity under these settings.
  assert.notEqual(spawnSync('git', ['-C', '/', 'var', 'GIT_AUTHOR_IDENT'], { env: t.env }).status, 0);
  assertStoppedEarly(run(['--config', t.config], t.env, '\ny\n'), t);
});

test('an interactive run with no git identity stops ahead of the first prompt', () => {
  const t = makeEnv();
  assertStoppedEarly(run([], t.env, `web\n${PROJECT}\n\n\ny\n`), t);
});

test('a --config run with no repository and no terminal never commits, so it does not need an identity', () => {
  const t = makeEnv({ repository: false });
  const result = run(['--config', t.config], t.env, '');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.ok(fs.existsSync(path.join(t.projectDir, 'src')));
  const log = spawnSync('git', ['-C', path.join(t.projectDir, 'src'), 'rev-parse', '--verify', 'HEAD'], { env: t.env });
  assert.notEqual(log.status, 0, 'no commit was made');
});

test('an identity given only through GIT_* variables is accepted, and the setup commit uses it', () => {
  const t = makeEnv();
  const env = {
    ...t.env,
    GIT_AUTHOR_NAME: 'Env Author', GIT_AUTHOR_EMAIL: 'author@example.com',
    GIT_COMMITTER_NAME: 'Env Committer', GIT_COMMITTER_EMAIL: 'committer@example.com',
  };
  const result = run(['--config', t.config], env, '\ny\n');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const log = spawnSync('git', ['-C', path.join(t.projectDir, 'src'), 'log', '-1', '--format=%an <%ae>|%cn <%ce>'], {
    env, encoding: 'utf8',
  });
  assert.equal(log.status, 0, log.stderr);
  assert.equal(log.stdout.trim(), 'Env Author <author@example.com>|Env Committer <committer@example.com>');
});
