'use strict';

// BF-014 (v7.0.1): production-promote is re-runnable, so its tag step must not
// add a second version tag to a release it already tagged. The real
// scripts/tag-release.sh is run against a local bare repository standing in for
// GitHub; only `origin` differs from a Jenkins run.
//
// Without a recorded approval (an external tracker's project), a desktop
// candidate gets the next patch number. With one, the approved version becomes
// an annotated tag on the merge commit (Release in Vertair REQ-10).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'tag-release.sh');
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
};

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function fixture(desktop) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tag-release-'));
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
  const r = spawnSync('bash', [SCRIPT], { cwd: work, env: { ...GIT_ENV, RELEASE_RECORDED: 'false', CANDIDATE_SHA: sha }, encoding: 'utf8' });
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

// The approved version on `sha`, with no git identity, as in the pipeline.
function approved(work, version, sha, recorded = 'true') {
  const env = {
    PATH: process.env.PATH, HOME: path.dirname(work), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    RELEASE_RECORDED: recorded, RELEASE_VERSION: version, MERGE_SHA: sha, CANDIDATE_SHA: sha,
  };
  return spawnSync('bash', [SCRIPT], { cwd: work, env, encoding: 'utf8' });
}

for (const desktop of [true, false]) {
  test(`the approved version is an annotated tag on the merge commit of a ${desktop ? 'desktop' : 'web'} project, placed once (REQ-10)`, (t) => {
    const { root, origin, work } = fixture(desktop);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const merge = git(work, 'rev-parse', 'HEAD');
    for (let i = 0; i < 2; i++) {
      const r = approved(work, 'v2.0.0', merge);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, 'TAG=v2.0.0\n');
      // The next build has a fresh clone.
      if (i === 0) git(work, 'tag', '-d', 'v2.0.0');
    }
    assert.equal(git(origin, 'cat-file', '-t', 'v2.0.0'), 'tag');
    assert.equal(git(origin, 'tag', '--list'), 'v2.0.0');
    assert.equal(git(origin, 'rev-parse', 'v2.0.0^{commit}'), merge);
    assert.equal(spawnSync('git', ['config', '--local', 'user.name'], { cwd: work }).status, 1, 'the identity is not kept');
  });
}

test('the approved version on another commit is not moved, and stops the job (REQ-10)', (t) => {
  const { root, origin, work } = fixture(false);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const other = git(work, 'rev-parse', 'HEAD');
  git(work, 'tag', '-a', 'v2.0.0', '-m', 'x');
  git(work, 'push', '-q', 'origin', 'v2.0.0');
  git(work, 'tag', '-d', 'v2.0.0');
  git(work, 'commit', '-q', '--allow-empty', '-m', 'merge');
  const merge = git(work, 'rev-parse', 'HEAD');
  const r = approved(work, 'v2.0.0', merge);
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, '');
  const reason = fs.readFileSync(path.join(work, '.git', 'vertair-failure'), 'utf8');
  for (const value of ['v2.0.0', other, merge]) assert.ok(reason.includes(value), reason);
  assert.equal(git(origin, 'rev-parse', 'v2.0.0^{commit}'), other);
});

test('a recorded release without a version, or an unknown kind of project, gets no tag (REQ-10)', (t) => {
  const { root, origin, work } = fixture(true);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sha = git(work, 'rev-parse', 'HEAD');
  assert.notEqual(approved(work, '', sha).status, 0);
  assert.notEqual(approved(work, 'v2.0.0', sha, '').status, 0);
  assert.notEqual(approved(work, 'v2.0.0', sha, 'null').status, 0);
  assert.equal(git(origin, 'tag', '--list'), '');
});
