'use strict';

// Writer Working Trees REQ-13: project setup creates the project's `trees`
// directory, owned by the owner of `src`, and mounts it at /trees. Setup run
// again on a project whose compose file already exists, and may have been
// edited, adds that one mount line when it is missing and changes nothing
// else. This drives the real --config entrypoint with `docker` stubbed, as
// config-identity-references.test.js does.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'init-project.sh');
const TEMPLATE_PATH = path.join(REPO_ROOT, 'Docker Templates', 'docker-compose.template');

const VALID_CONFIG = {
  schemaVersion: 2,
  project: { name: 'trees-project', type: 'web', stack: 'node-express' },
  repository: { url: 'https://github.com/an-org/a-repo.git' },
};

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-init-trees-'));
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
  const projectDir = path.join(projectsDir, 'trees-project');
  return { root, env, config, projectDir, compose: path.join(projectDir, 'docker-compose.yml') };
}

function runSetup({ env, config }) {
  const result = spawnSync('bash', [SCRIPT_PATH, '--config', config], {
    cwd: REPO_ROOT, env, input: '\ny\n', encoding: 'utf8', timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result;
}

const MOUNT = /^\s*-\s+\.\/trees:\/trees\s*$/gm;

test('a new project gets a trees directory owned by the owner of src, and a /trees mount in its compose file', () => {
  const t = makeEnv();
  runSetup(t);
  const trees = fs.statSync(path.join(t.projectDir, 'trees'));
  const src = fs.statSync(path.join(t.projectDir, 'src'));
  assert.ok(trees.isDirectory());
  assert.equal(trees.uid, src.uid);
  assert.equal(trees.gid, src.gid);
  fs.accessSync(path.join(t.projectDir, 'trees'), fs.constants.W_OK);
  const compose = fs.readFileSync(t.compose, 'utf8');
  assert.equal((compose.match(MOUNT) || []).length, 1);
});

test('a second run adds only the mount line to an edited compose file, and a third run changes nothing', () => {
  const t = makeEnv();
  runSetup(t);
  // An operator's file: no trees mount, an edit of its own, other indentation.
  const edited = fs.readFileSync(t.compose, 'utf8')
    .split('\n')
    .filter((line) => !/\.\/trees:\/trees/.test(line) && !/Each writer's own repository/.test(line))
    .join('\n')
    .replace('restart: unless-stopped', 'restart: always\n    mem_limit: 2g');
  assert.ok(!edited.includes('/trees'));
  fs.writeFileSync(t.compose, edited);
  fs.rmSync(path.join(t.projectDir, 'trees'), { recursive: true });

  runSetup(t);
  const second = fs.readFileSync(t.compose, 'utf8');
  assert.equal((second.match(MOUNT) || []).length, 1);
  assert.ok(fs.statSync(path.join(t.projectDir, 'trees')).isDirectory());
  const withoutLine = second.split('\n').filter((l) => !/^\s*-\s+\.\/trees:\/trees\s*$/.test(l)).join('\n');
  assert.equal(withoutLine, edited, 'only the mount line was added');
  const lines = second.split('\n');
  const at = lines.findIndex((l) => /\.\/trees:\/trees/.test(l));
  assert.match(lines[at - 1], /\.\/src:\/workspace/, 'the line follows the src mount');

  runSetup(t);
  assert.equal(fs.readFileSync(t.compose, 'utf8'), second);
});

test('a compose file that already mounts /trees under another host path is left alone', () => {
  const t = makeEnv();
  runSetup(t);
  const custom = fs.readFileSync(t.compose, 'utf8').replace('./trees:/trees', '/data/trees:/trees');
  fs.writeFileSync(t.compose, custom);
  runSetup(t);
  assert.equal(fs.readFileSync(t.compose, 'utf8'), custom);
});

test('the compose template mounts ./trees at /trees', () => {
  const text = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  assert.equal((text.match(MOUNT) || []).length, 1);
});

// BF-087: the sample projects ship with the mount, and the check for an
// existing mount reads list items only — a commented-out line is not a
// mount, and a mount followed by a comment is one.

test('every tracked projects/*/docker-compose.yml mounts ./trees at /trees, and ships its trees directory', () => {
  const listed = spawnSync('git', ['ls-files', '-z', '--', ':(glob)projects/*/docker-compose.yml'], {
    cwd: REPO_ROOT, encoding: 'utf8',
  });
  assert.equal(listed.status, 0, listed.stderr);
  const files = listed.stdout.split('\0').filter(Boolean);
  assert.ok(files.length > 0, 'git lists at least one sample project compose file');
  for (const file of files) {
    const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.equal((text.match(MOUNT) || []).length, 1, `${file} mounts ./trees at /trees once`);
    const ignore = path.join(path.dirname(file), 'trees', '.gitignore');
    const tracked = spawnSync('git', ['ls-files', '--error-unmatch', '--', ignore], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(tracked.status, 0, `${ignore} is tracked, so Docker does not create trees as root`);
  }
});

test('a compose file whose only trees line is commented out gets one mount added', () => {
  const t = makeEnv();
  runSetup(t);
  const commented = fs.readFileSync(t.compose, 'utf8').replace('- ./trees:/trees', '# - ./trees:/trees');
  assert.equal((commented.match(MOUNT) || []).length, 0);
  assert.ok(commented.includes('# - ./trees:/trees'));
  fs.writeFileSync(t.compose, commented);

  runSetup(t);
  const after = fs.readFileSync(t.compose, 'utf8');
  assert.equal((after.match(MOUNT) || []).length, 1);
  assert.ok(after.includes('# - ./trees:/trees'), 'the commented line is kept');
  const withoutLine = after.split('\n').filter((l) => !/^\s*-\s+\.\/trees:\/trees\s*$/.test(l)).join('\n');
  assert.equal(withoutLine, commented, 'only the mount line was added');
});

test('a compose file whose mount line ends with a comment is left as it is', () => {
  const t = makeEnv();
  runSetup(t);
  const annotated = fs.readFileSync(t.compose, 'utf8').replace('- ./trees:/trees', '- ./trees:/trees # mine');
  assert.ok(annotated.includes('- ./trees:/trees # mine'));
  fs.writeFileSync(t.compose, annotated);
  runSetup(t);
  assert.equal(fs.readFileSync(t.compose, 'utf8'), annotated);
});
