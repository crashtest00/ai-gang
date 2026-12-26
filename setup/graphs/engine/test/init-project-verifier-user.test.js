'use strict';

// Pull Request Verification REQ-11: each image template has the user of a
// verifier's session, and project setup prints the lines to add for a project
// whose build file lacks that user, and never edits the file. This drives the
// real --config entrypoint with `docker` stubbed, as
// init-project-trees.test.js does.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'init-project.sh');
const template = name => fs.readFileSync(path.join(REPO_ROOT, 'Docker Templates', `Dockerfile-${name}.template`), 'utf8');

// The template's lines for the user, as setup prints them.
const START = "# The user of a verifier's session";
function blockOf(text) {
  const start = text.indexOf(START);
  assert.notEqual(start, -1, 'the block is there');
  return text.slice(start, text.indexOf('\n\n', start) + 1);
}
const without = text => text.replace(`${blockOf(text)}\n`, '');

function makeProject(dockerfile) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-init-verifier-'));
  const projectDir = path.join(root, 'projects', 'verifier-project');
  const bin = path.join(root, 'docker-bin');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  const platform = path.join(root, 'platform.config.json');
  fs.writeFileSync(platform, JSON.stringify({
    schemaVersion: 2, authMethod: 'api-key',
    project: { name: 'platform-project', type: 'web', stack: 'node-express' },
    repository: { url: 'https://github.com/an-org/a-repo.git' },
  }));
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify({ projects: [] }));
  const config = path.join(root, 'config.json');
  fs.writeFileSync(config, JSON.stringify({
    schemaVersion: 2,
    project: { name: 'verifier-project', type: 'web', stack: 'node-express' },
    repository: { url: 'https://github.com/an-org/a-repo.git' },
  }));
  const file = path.join(projectDir, 'Dockerfile');
  if (dockerfile !== undefined) fs.writeFileSync(file, dockerfile);
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    VERTAIR_PROJECTS_DIR: path.join(root, 'projects'),
    VERTAIR_PROJECTS_CONFIG: path.join(root, 'projects.json'),
    HQ_ENV: path.join(root, 'nonexistent.env'),
    VERTAIR_CONFIG_FILE: platform,
    VERTAIR_CORE_TOKENS_DIR: path.join(root, 'core-tokens'),
    GIT_AUTHOR_NAME: 'Vertair Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Vertair Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  return {
    file,
    setup() {
      const result = spawnSync('bash', [SCRIPT_PATH, '--config', config], { cwd: REPO_ROOT, env, input: '\ny\n', encoding: 'utf8', timeout: 30000 });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      return result.stdout + result.stderr;
    },
    remove: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

for (const name of ['node', 'tauri', 'python']) {
  test(`REQ-11: the ${name} template makes the verifier's user, its group and its one sudo rule as root, before its last USER line`, () => {
    const text = template(name);
    const block = blockOf(text);
    assert.equal(text.split(START).length, 2, 'once');
    assert.match(block, /apk add --no-cache sudo/);
    assert.match(block, /apt-get install -y --no-install-recommends sudo/);
    assert.match(block, /addgroup vertair verifier;/);
    assert.match(block, /usermod -aG verifier vertair;/);
    assert.doesNotMatch(block, /addgroup verifier vertair|-aG vertair/, 'the verifier does not join the runtime user\'s group');
    assert.match(block, /chmod 0711 \/home\/vertair/);
    assert.ok(block.includes("'Defaults>verifier !env_reset' 'vertair ALL=(verifier) NOPASSWD: ALL' > /etc/sudoers.d/verifier"));
    assert.match(block, /chmod 0440 \/etc\/sudoers\.d\/verifier/);
    assert.match(block, /visudo -c/);
    assert.equal(/^ENV RUSTUP_HOME=\/home\/vertair\/\.rustup$/m.test(block), name === 'tauri');
    const users = [...text.matchAll(/^USER (\S+)$/gm)];
    const at = text.indexOf(START);
    assert.equal(users.at(-1)[1], 'vertair');
    assert.ok(at < users.at(-1).index, 'before the last USER line');
    assert.notEqual(users.filter(user => user.index < at).at(-1)?.[1] ?? 'root', 'vertair', 'the block runs as root');
  });
}

for (const name of ['node', 'tauri']) {
  test(`REQ-11: setup prints the ${name} template's lines once for a build file that lacks the user, says what fails until then, and leaves the file as it was`, () => {
    const old = without(template(name));
    assert.ok(!old.includes('verifier'), 'the build file has no such user');
    const project = makeProject(old);
    try {
      const said = project.setup();
      assert.equal(said.split(blockOf(template(name))).length, 2, said);
      assert.match(said, /Every verifier of this project fails\s+with verifier_user_unavailable until you add these lines/);
      assert.match(said, /build the image again and recreate the container/);
      assert.equal(fs.readFileSync(project.file, 'utf8'), old);
    } finally {
      project.remove();
    }
  });
}

test('REQ-11: setup prints nothing about the user when the build file has it, runs no runtime or does not exist yet', () => {
  for (const dockerfile of [template('node'), 'FROM scratch\nCMD ["/app"]\n', undefined]) {
    const project = makeProject(dockerfile);
    try {
      assert.doesNotMatch(project.setup(), /verifier_user_unavailable|sudoers/);
      if (dockerfile !== undefined) assert.equal(fs.readFileSync(project.file, 'utf8'), dockerfile);
      else assert.ok(!fs.existsSync(project.file));
    } finally {
      project.remove();
    }
  }
});

test('REQ-11: a commented-out rule does not count as the user', () => {
  const project = makeProject(template('node').replace(blockOf(template('node')), block => block.replace(/^/gm, '# ')));
  try {
    assert.match(project.setup(), /verifier_user_unavailable/);
  } finally {
    project.remove();
  }
});
