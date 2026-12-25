'use strict';

// Agent Memory Query REQ-04: a new project's compose file mounts the agents'
// memory credentials read-only at /run/secrets/memory. Setup never adds the
// mount to a compose file that exists: an operator adds it by hand, from the
// upgrade notes. This drives the real --config entrypoint with `docker`
// stubbed, as init-project-trees.test.js does.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const yaml = require('js-yaml');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'init-project.sh');

const VALID_CONFIG = {
  schemaVersion: 2,
  project: { name: 'memory-project', type: 'web', stack: 'node-express' },
  repository: { url: 'https://github.com/an-org/a-repo.git' },
};

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-init-memory-'));
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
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
  fs.writeFileSync(config, JSON.stringify(VALID_CONFIG));
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    VERTAIR_PROJECTS_DIR: projectsDir,
    VERTAIR_PROJECTS_CONFIG: path.join(root, 'projects.json'),
    HQ_ENV: path.join(root, 'nonexistent.env'),
    VERTAIR_CONFIG_FILE: platform,
    VERTAIR_CORE_TOKENS_DIR: path.join(root, 'core-tokens'),
    // Setup commits the new project's files, and this host may have no git
    // identity of its own.
    GIT_AUTHOR_NAME: 'Vertair Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Vertair Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const projectDir = path.join(projectsDir, 'memory-project');
  return { root, env, config, projectDir, compose: path.join(projectDir, 'docker-compose.yml') };
}

function runSetup({ env, config }) {
  const result = spawnSync('bash', [SCRIPT_PATH, '--config', config], {
    cwd: REPO_ROOT, env, input: '\ny\n', encoding: 'utf8', timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result;
}

const MOUNT_LINE = '      - ../../services/memory/credentials:/run/secrets/memory:ro';

test('a new project mounts the memory credentials read-only at /run/secrets/memory, in the dev service', () => {
  const t = makeEnv();
  runSetup(t);
  const compose = yaml.load(fs.readFileSync(t.compose, 'utf8'));
  const mounts = compose.services.dev.volumes.filter((v) => String(v).includes('memory'));
  assert.deepEqual(mounts, ['../../services/memory/credentials:/run/secrets/memory:ro']);
  // The path is relative to projects/<name>/, as the setup mount's is. The
  // directory is in the checkout, so Docker does not create it as root.
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'services', 'memory', 'credentials', '.gitignore')));
});

test('setup run again on a compose file without the memory mount does not add it', () => {
  const t = makeEnv();
  runSetup(t);
  const lines = fs.readFileSync(t.compose, 'utf8').split('\n');
  assert.equal(lines.filter((line) => line === MOUNT_LINE).length, 1);
  const existing = lines.filter((line) => !/memory/.test(line)).join('\n');
  fs.writeFileSync(t.compose, existing);
  runSetup(t);
  assert.equal(fs.readFileSync(t.compose, 'utf8'), existing);
});
