'use strict';

// scripts/init-project.sh's closing "Next steps" name the restart of the
// PM Agents container, with the exact command. That container reads the
// project list (projects.json) and each project's Core token only when it
// starts, so a project added by a hand run gets no PM Agent until then.
//
// The script names the restart and never performs it: a restart ends the
// work the container has in hand. The full install restarts it in its own
// step (scripts/startup/start-project.sh), and since a hand run with
// --config looks the same to the script, the step is printed in both modes
// and says the full install does it by itself.
//
// Isolation: every run gets its own temp projects directory, projects.json,
// Core token directory and HQ_ENV, through the overrides the script already
// carries, and a `docker` stand-in on PATH. Nothing reaches a daemon or a
// network.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'init-project.sh');
const RESTART_COMMAND = 'docker restart pm-agents';
const TOKEN = 'test-core-token';

// Answers the harness-volume check, and `docker exec core-api ... issue_project_token`
// with a token so the run writes one; logs every call.
function stubDocker(root) {
  const bin = path.join(root, 'docker-bin');
  fs.mkdirSync(bin, { recursive: true });
  const stub = path.join(bin, 'docker');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$VERTAIR_TEST_DOCKER_ARGV"',
    `if [[ "$1" == "exec" && "$*" == *issue_project_token* ]]; then echo "${TOKEN}"; fi`,
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(stub, 0o755);
  return bin;
}

function makeIsolatedEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-pm-agents-restart-'));
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  const projectsConfigPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsConfigPath, JSON.stringify({ projects: [] }, null, 2));
  const platformConfig = path.join(root, 'platform.config.json');
  fs.writeFileSync(platformConfig, JSON.stringify({
    schemaVersion: 2,
    authMethod: 'api-key',
    project: { name: 'platform-project', type: 'web', stack: 'node-express' },
    repository: { url: 'https://github.com/an-org/a-repo.git' },
  }));
  const tokensDir = path.join(root, 'core-tokens');
  const dockerArgv = path.join(root, 'docker-argv.log');

  const env = {
    ...process.env,
    PATH: `${stubDocker(root)}${path.delimiter}${process.env.PATH}`,
    VERTAIR_TEST_DOCKER_ARGV: dockerArgv,
    VERTAIR_PROJECTS_DIR: projectsDir,
    VERTAIR_PROJECTS_CONFIG: projectsConfigPath,
    VERTAIR_CORE_TOKENS_DIR: tokensDir,
    HQ_ENV: path.join(root, 'nonexistent.env'),
    VERTAIR_CONFIG_FILE: platformConfig,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  delete env.GH_TOKEN;
  return { root, projectsConfigPath, tokensDir, dockerArgv, env };
}

function run(args, env, input) {
  return spawnSync('bash', [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 60000,
  });
}

function assertRestartNamed(result, ctx, name) {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const nextSteps = result.stdout.slice(result.stdout.indexOf('Next steps:'));
  assert.ok(result.stdout.includes('Next steps:'), result.stdout);
  assert.ok(nextSteps.includes(RESTART_COMMAND), nextSteps);
  assert.match(nextSteps, /full install .* does this restart by itself/, nextSteps);

  // The step is true when the script ends: the project is listed and its token exists.
  const listed = JSON.parse(fs.readFileSync(ctx.projectsConfigPath, 'utf8')).projects.map(p => p.name);
  assert.ok(listed.includes(name), JSON.stringify(listed));
  assert.equal(fs.readFileSync(path.join(ctx.tokensDir, name), 'utf8').trim(), TOKEN);

  // Named, never performed.
  const calls = fs.existsSync(ctx.dockerArgv) ? fs.readFileSync(ctx.dockerArgv, 'utf8') : '';
  assert.equal(/^(restart|stop|kill|compose)\b/m.test(calls), false, calls);
  assert.equal(calls.includes('pm-agents'), false, calls);
}

test('a --config run names the pm-agents restart and does not perform it', () => {
  const ctx = makeIsolatedEnv();
  const configFile = path.join(ctx.root, 'vertair.config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    schemaVersion: 2,
    project: { name: 'restart-config-project', type: 'web', stack: 'node-express' },
  }));

  const result = run(['--config', configFile], ctx.env, '');
  assertRestartNamed(result, ctx, 'restart-config-project');
});

test('an interactive run names the pm-agents restart and does not perform it', () => {
  const ctx = makeIsolatedEnv();
  // deployment target, project name, no GitHub URL, confirm.
  const result = run([], ctx.env, 'web\nrestart-hand-project\n\ny\n');
  assertRestartNamed(result, ctx, 'restart-hand-project');
});
