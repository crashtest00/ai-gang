'use strict';

// BF-012 (v7.0.1): the release jobs clone the project into their own
// workspace and authenticate git from the github-token credential, which the
// pipeline binds as GIT_CREDS_USR / GIT_CREDS_PSW. The real
// scripts/checkout-project.sh is run against a fake projects mount whose
// checkout's origin is a local bare repository standing in for GitHub.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'checkout-project.sh');
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
};

function git(cwd, args, env = GIT_ENV, input) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', input }).trim();
}

// origin.git with dev and beta; projects/demo/src, the agents' checkout,
// whose origin is `originUrl` (default: the bare repo's path).
function fixture(t, originUrl) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-project-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const agents = path.join(root, 'projects', 'demo', 'src');
  git(root, ['init', '-q', '--bare', origin]);
  fs.mkdirSync(agents, { recursive: true });
  git(agents, ['init', '-q']);
  fs.writeFileSync(path.join(agents, 'app.txt'), 'one\n');
  git(agents, ['add', '-A']);
  git(agents, ['commit', '-q', '-m', 'one']);
  git(agents, ['remote', 'add', 'origin', originUrl || origin]);
  git(agents, ['push', '-q', origin, 'HEAD:refs/heads/dev', 'HEAD:refs/heads/beta']);
  const beta = git(agents, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(agents, 'app.txt'), 'agent work in progress\n');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  return { root, origin, agents, beta, workspace, projects: path.join(root, 'projects') };
}

function checkout(f, ref, extraEnv = {}) {
  return spawnSync('bash', [SCRIPT, 'demo', ref, 'project'], {
    cwd: f.workspace, encoding: 'utf8',
    env: { ...GIT_ENV, VERTAIR_PROJECTS_MOUNT: f.projects, ...extraEnv },
  });
}

test("clones the project's origin into the job's workspace at the ref, leaving the agents' checkout alone", (t) => {
  const f = fixture(t);
  const agentsBefore = [git(f.agents, ['status', '--porcelain']), git(f.agents, ['show-ref'])];
  const r = checkout(f, 'origin/beta');
  assert.equal(r.status, 0, r.stderr);
  const clone = path.join(f.workspace, 'project');
  assert.equal(git(clone, ['rev-parse', 'HEAD']), f.beta);
  assert.equal(fs.readFileSync(path.join(clone, 'app.txt'), 'utf8'), 'one\n');
  assert.equal(git(clone, ['rev-parse', 'origin/dev']), f.beta);
  assert.deepEqual([git(f.agents, ['status', '--porcelain']), git(f.agents, ['show-ref'])], agentsBefore);
});

test('each run starts from a clean clone', (t) => {
  const f = fixture(t);
  assert.equal(checkout(f, 'origin/beta').status, 0);
  const clone = path.join(f.workspace, 'project');
  fs.writeFileSync(path.join(clone, 'stale.txt'), 'left by an earlier run\n');
  git(clone, ['tag', 'v9.9.9']);
  const r = checkout(f, f.beta);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(clone, 'stale.txt')));
  assert.equal(git(clone, ['tag', '--list']), '');
});

test("git's credential comes from GIT_CREDS_USR / GIT_CREDS_PSW and is not stored", (t) => {
  const f = fixture(t);
  assert.equal(checkout(f, 'origin/beta').status, 0);
  const clone = path.join(f.workspace, 'project');
  const filled = git(clone, ['credential', 'fill'],
    { ...GIT_ENV, GIT_CREDS_USR: 'x-access-token', GIT_CREDS_PSW: 'tok-123', GIT_TERMINAL_PROMPT: '0' },
    'protocol=https\nhost=github.com\n\n');
  assert.match(filled, /^username=x-access-token$/m);
  assert.match(filled, /^password=tok-123$/m);
  assert.ok(!fs.readFileSync(path.join(clone, '.git', 'config'), 'utf8').includes('tok-123'));
});

test('a git@github.com origin is fetched over HTTPS, where the token authenticates', (t) => {
  const f = fixture(t, 'git@github.com:acme/demo.git');
  // Route the HTTPS URL to the local bare repository instead of GitHub.
  const r = checkout(f, 'origin/beta', {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${f.origin}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/acme/demo.git',
  });
  assert.equal(r.status, 0, r.stderr);
  const clone = path.join(f.workspace, 'project');
  assert.equal(git(clone, ['config', '--get', 'remote.origin.url']), 'https://github.com/acme/demo.git');
  assert.equal(git(clone, ['rev-parse', 'HEAD']), f.beta);
});

test('a project with no checkout under the mount fails, naming the path', (t) => {
  const f = fixture(t);
  const r = spawnSync('bash', [SCRIPT, 'missing', 'origin/beta', 'project'], {
    cwd: f.workspace, encoding: 'utf8', env: { ...GIT_ENV, VERTAIR_PROJECTS_MOUNT: f.projects },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no checkout of 'missing' at .*\/projects\/missing\/src/);
});

// BF-061: a host umask of 027 or 077 leaves the agents' .git/config
// unreadable to Jenkins' uid. That is a permission error naming the file and
// the uid, not a missing origin remote.
test('an unreadable .git/config fails as a permission error naming the file and the uid', (t) => {
  const f = fixture(t);
  const config = path.join(f.agents, '.git', 'config');
  fs.chmodSync(config, 0o000);
  // root reads a mode-000 file anyway, so the condition cannot arise there.
  if (process.getuid && process.getuid() === 0) {
    t.skip('running as root, which can read a mode-000 file');
    return;
  }
  const r = checkout(f, 'origin/beta');
  assert.notEqual(r.status, 0);
  const uid = String(process.getuid());
  assert.match(r.stderr, new RegExp(`cannot read ${config.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} as uid ${uid}: permission denied`));
  assert.doesNotMatch(r.stderr, /has no origin remote/);
  assert.ok(!fs.existsSync(path.join(f.workspace, 'project')));
});

test('a readable .git/config with no origin still reports no origin remote', (t) => {
  const f = fixture(t);
  git(f.agents, ['remote', 'remove', 'origin']);
  const r = checkout(f, 'origin/beta');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /\/projects\/demo\/src has no origin remote/);
  assert.doesNotMatch(r.stderr, /cannot read|could not read/);
});
