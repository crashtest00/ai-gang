'use strict';

/**
 * BF-056 — a dev build that fails after pushing `beta` can be re-run to deploy
 * and publish. The gate and the range of promoted commits key on
 * `refs/vertair/beta-deployed`, the record of the last successful Beta deploy,
 * not on `beta`'s position.
 *
 * The shell steps are taken verbatim from setup/Jenkinsfile.template (Groovy
 * un-escapes `\\`) and executed under `sh -xe`, as Jenkins runs them, with real
 * `git` against a local bare repository standing in for origin. Only `gh` is a
 * stub, answering the commit -> pull request lookup from a table.
 *
 * What cannot be proved without Jenkins and GitHub: that Jenkins evaluates the
 * `when` expression as written (it is asserted from the template text), and
 * that GitHub accepts a push to a `refs/vertair/*` ref with the project's token.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEMPLATE = fs.readFileSync(path.join(__dirname, '..', '..', 'setup', 'Jenkinsfile.template'), 'utf8');
const RECORD_REF = 'refs/vertair/beta-deployed';

// The `'''` shell script of the Groovy step whose text contains `marker`.
function scriptContaining(marker) {
  const at = TEMPLATE.indexOf(marker);
  assert.notEqual(at, -1, `the template must still contain ${marker}`);
  const open = TEMPLATE.lastIndexOf("'''", at);
  const end = TEMPLATE.indexOf("'''", at);
  assert.ok(open !== -1 && end !== -1 && open < at && at < end, `${marker} must sit inside a ''' script`);
  return TEMPLATE.slice(open + 3, end).replace(/\\\\/g, '\\');
}

// The one-line `sh '...'` step whose command matches `pattern`.
function oneLineStep(pattern) {
  const steps = [...TEMPLATE.matchAll(/^\s*sh '([^'\n]+)'\s*$/gm)].map(m => m[1]).filter(cmd => pattern.test(cmd));
  assert.equal(steps.length, 1, `exactly one sh '...' step must match ${pattern}`);
  return steps[0];
}

const FETCH_BETA = oneLineStep(/^git fetch origin \+refs\/heads\/beta:/);
const RESOLVE_BASE = scriptContaining('git ls-remote --exit-code origin refs/vertair/beta-deployed');
const MERGED_SCRIPT = scriptContaining('for sha in $(git rev-list');
const PROMOTE_BETA = oneLineStep(/^git push origin "\$PROMOTE_SHA:refs\/heads\/beta"$/);
const RECORD_DEPLOY = oneLineStep(/refs\/vertair\/beta-deployed/);

const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV, HOME: cwd } }).trim();
}

// origin (bare) with dev = c1 -> c2 -> c3 and beta = c1, and a Jenkins-like
// checkout of dev in `work`. `gh` answers each commit's merged pull request.
function repository() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beta-deployed-record-'));
  dirs.push(dir);
  const origin = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  const work = path.join(dir, 'work');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  git(dir, 'init', '-q', '--bare', origin);
  git(dir, 'init', '-q', '-b', 'dev', seed);
  const commits = [];
  for (const n of [1, 2, 3]) {
    fs.writeFileSync(path.join(seed, 'file'), `${n}\n`);
    git(seed, 'add', 'file');
    git(seed, 'commit', '-q', '-m', `change ${n}`);
    commits.push(git(seed, 'rev-parse', 'HEAD'));
  }
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', 'origin', 'dev', `${commits[0]}:refs/heads/beta`);
  // Multibranch checks out its own branch only, as here.
  git(dir, 'clone', '-q', '--single-branch', '--branch', 'dev', origin, work);

  const prs = Object.fromEntries(commits.map((sha, i) => [sha, `https://github.com/example/app/pull/${100 + i}`]));
  const table = Object.entries(prs).map(([sha, url]) => `${sha}) echo '${url}' ;;`).join('\n');
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    'sha=$(printf "%s" "$2" | sed "s|.*/commits/||; s|/pulls||")',
    'case "$sha" in', table, 'esac', 'exit 0', '',
  ].join('\n'), { mode: 0o755 });
  return { dir, origin, seed, work, bin, commits, prs };
}

function sh(repo, script, env = {}) {
  const file = path.join(repo.dir, `step-${Math.random().toString(36).slice(2)}.sh`);
  fs.writeFileSync(file, script);
  const result = spawnSync('sh', ['-xe', file], {
    cwd: repo.work,
    encoding: 'utf8',
    env: { PATH: `${repo.bin}:${process.env.PATH}`, HOME: repo.dir, ...GIT_ENV, ...env },
  });
  return { status: result.status, stdout: result.stdout.trim(), output: `${result.stdout}\n${result.stderr}` };
}

function ok(run) {
  assert.equal(run.status, 0, run.output);
  return run.stdout;
}

// Resolve, as the dev build runs it: fetch beta, read the base, list the range.
function resolve(repo, promoteSha) {
  ok(sh(repo, FETCH_BETA));
  const base = ok(sh(repo, RESOLVE_BASE));
  const merged = ok(sh(repo, MERGED_SCRIPT, { DEPLOYED_BASE: base, PROMOTE_SHA: promoteSha }));
  return { base, merged: merged.split(' ').filter(Boolean) };
}

const originRef = (repo, ref) => {
  const out = spawnSync('git', ['rev-parse', '--verify', '-q', ref], { cwd: repo.origin, encoding: 'utf8' });
  return out.status === 0 ? out.stdout.trim() : null;
};

test('the promote-and-deploy gate keys on the recorded deploy, not on beta', () => {
  const at = TEMPLATE.indexOf("stage('Promote to beta and deploy')");
  assert.notEqual(at, -1);
  const stage = TEMPLATE.slice(at, TEMPLATE.indexOf('steps {', at));
  assert.match(stage, /when \{ expression \{ env\.PIPELINE_KIND == 'dev' && env\.PROMOTE_SHA != env\.DEPLOYED_BASE \} \}/);
  assert.doesNotMatch(TEMPLATE, /BETA_SHA/, 'nothing reads beta\'s position as the gate any more');
  assert.match(TEMPLATE, /env\.DEPLOYED_BASE = sh\(returnStdout: true, script: '''\n\s*found=0\n\s*git ls-remote --exit-code/,
    'Resolve sets DEPLOYED_BASE from the step under test');
  assert.match(MERGED_SCRIPT, /"\$DEPLOYED_BASE\.\.\$PROMOTE_SHA"/, 'the range starts at the recorded deploy');
});

test('the record is pushed after the deploy succeeds and before anything is published', () => {
  const deploy = TEMPLATE.indexOf('beta-deploy@"$BETA_VM_HOST" deploy');
  const url = TEMPLATE.indexOf("env.BETA_URL = reported.substring");
  const record = TEMPLATE.indexOf(RECORD_DEPLOY);
  const deployed = TEMPLATE.indexOf("env.BETA_DEPLOYED = 'true'");
  const publish = TEMPLATE.indexOf("stage('Publish the beta deployment')");
  assert.ok(deploy < url && url < record && record < deployed && deployed < publish,
    'deploy -> BETA_URL read -> record -> BETA_DEPLOYED -> publish');
  assert.equal(RECORD_DEPLOY, 'git push origin "+$PROMOTE_SHA:refs/vertair/beta-deployed"',
    'forced with + on this refspec only');
  assert.doesNotMatch(PROMOTE_BETA, /\+|--force/, 'the push to beta stays unforced');
});

test('(a) no record yet: the base is origin/beta and the range starts there', () => {
  const repo = repository();
  const [c1, c2, c3] = repo.commits;
  assert.equal(originRef(repo, RECORD_REF), null);
  const run = sh(repo, FETCH_BETA + '\n' + RESOLVE_BASE);
  assert.match(run.output, /does not exist yet -- using origin\/beta/);
  const { base, merged } = resolve(repo, c3);
  assert.equal(base, c1);
  assert.deepEqual(merged, [`${c2}=${repo.prs[c2]}`, `${c3}=${repo.prs[c3]}`]);
});

test('(b) beta already at the commit, record older: the rebuild still promotes the commit and names its pull request', () => {
  const repo = repository();
  const [c1, c2, c3] = repo.commits;
  // The failed build: recorded c1 earlier, pushed beta to c3, deploy failed.
  ok(sh(repo, RECORD_DEPLOY, { PROMOTE_SHA: c1 }));
  ok(sh(repo, PROMOTE_BETA, { PROMOTE_SHA: c3 }));
  assert.equal(originRef(repo, 'refs/heads/beta'), c3);

  const { base, merged } = resolve(repo, c3);
  assert.equal(base, c1, 'the base is the record, not beta');
  assert.notEqual(base, c3, 'so the gate (PROMOTE_SHA != DEPLOYED_BASE) opens');
  assert.deepEqual(merged, [`${c2}=${repo.prs[c2]}`, `${c3}=${repo.prs[c3]}`]);

  // The stage's push to beta is unchanged and does nothing now.
  ok(sh(repo, PROMOTE_BETA, { PROMOTE_SHA: c3 }));
  assert.equal(originRef(repo, 'refs/heads/beta'), c3);
});

test('(c) the record step leaves the ref at the deployed commit, also when it moves to a non-descendant', () => {
  const repo = repository();
  const [c1, , c3] = repo.commits;
  ok(sh(repo, RECORD_DEPLOY, { PROMOTE_SHA: c3 }));
  assert.equal(originRef(repo, RECORD_REF), c3);
  assert.equal(originRef(repo, 'refs/heads/beta'), c1, 'beta is not touched by the record');

  // Once recorded and re-resolved, the gate is closed and the range empty.
  const again = resolve(repo, c3);
  assert.equal(again.base, c3);
  assert.deepEqual(again.merged, []);

  // A commit that is not a descendant of c3, made elsewhere and not yet in
  // the checkout (as a revert-then-rebuild on another line would be).
  git(repo.seed, 'checkout', '-q', '-b', 'other', c1);
  fs.writeFileSync(path.join(repo.seed, 'file'), 'other\n');
  git(repo.seed, 'commit', '-q', '-am', 'other line');
  const other = git(repo.seed, 'rev-parse', 'HEAD');
  git(repo.seed, 'push', '-q', 'origin', 'other');
  git(repo.work, 'fetch', '-q', 'origin', 'other');

  ok(sh(repo, RECORD_DEPLOY, { PROMOTE_SHA: other }));
  assert.equal(originRef(repo, RECORD_REF), other, 'the forced push moves the record backwards/sideways');

  assert.equal(ok(sh(repo, RESOLVE_BASE)), other, 'Resolve fetches the moved record');
});

test('(d) an unreachable remote fails the Resolve step and the record step', () => {
  const repo = repository();
  git(repo.work, 'remote', 'set-url', 'origin', path.join(repo.dir, 'missing.git'));
  const resolveRun = sh(repo, RESOLVE_BASE);
  assert.notEqual(resolveRun.status, 0, resolveRun.output);
  assert.equal(resolveRun.stdout, '', 'no base is printed for the build to use');
  assert.match(resolveRun.output, /could not read refs\/vertair\/beta-deployed from origin/);

  const recordRun = sh(repo, RECORD_DEPLOY, { PROMOTE_SHA: repo.commits[2] });
  assert.notEqual(recordRun.status, 0, recordRun.output);
});
