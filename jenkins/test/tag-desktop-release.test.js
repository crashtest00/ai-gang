'use strict';

// BF-014 (v7.0.1): production-promote is re-runnable, so its tag step must not
// add a second version tag to a candidate it already tagged. The real
// scripts/tag-desktop-release.sh is run against a local bare repository
// standing in for GitHub; only `origin` differs from a Jenkins run.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'tag-desktop-release.sh');
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
};

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function fixture(desktop) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tag-desktop-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  git(root, 'init', '-q', '--bare', origin);
  git(root, 'init', '-q', work);
  if (desktop) {
    fs.mkdirSync(path.join(work, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(work, '.github', 'workflows', 'build-desktop.yml'), 'name: build\n');
  } else {
    fs.writeFileSync(path.join(work, 'README.md'), 'web\n');
  }
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'one');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/prod');
  return { root, origin, work };
}

function tag(work, sha) {
  const r = spawnSync('bash', [SCRIPT], { cwd: work, env: { ...GIT_ENV, CANDIDATE_SHA: sha }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split('\n').pop();
}

test('a desktop candidate is tagged once, and a re-run reports the same tag', (t) => {
  const { root, origin, work } = fixture(true);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = git(work, 'rev-parse', 'HEAD');
  assert.equal(tag(work, first), 'TAG=v0.1.0');
  assert.equal(tag(work, first), 'TAG=v0.1.0');
  assert.equal(git(origin, 'tag', '--list'), 'v0.1.0');

  git(work, 'commit', '-q', '--allow-empty', '-m', 'two');
  const second = git(work, 'rev-parse', 'HEAD');
  assert.equal(tag(work, second), 'TAG=v0.1.1');
  assert.equal(tag(work, second), 'TAG=v0.1.1');
  assert.deepEqual(git(origin, 'tag', '--list').split('\n'), ['v0.1.0', 'v0.1.1']);
});

test('a non-desktop project is not tagged', (t) => {
  const { root, origin, work } = fixture(false);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(tag(work, git(work, 'rev-parse', 'HEAD')), 'TAG=');
  assert.equal(git(origin, 'tag', '--list'), '');
});
