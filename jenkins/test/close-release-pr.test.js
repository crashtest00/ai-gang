'use strict';

// BF-032: abandoning a Release closes its frozen release/<sha> -> prod PR and
// deletes its release/<sha> branch. The real scripts/close-release-pr.sh runs
// with a stub `gh` (a list of PRs) and a stub `git` that records its calls; the
// jenkins.yaml half is read from the rendered job text below.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'close-release-pr.sh');
const WORK_ITEM = '8c1d4a7e-3b52-4f09-9a6d-2e7f1b508c43';

function fixture(prs, { remoteBranches = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'close-release-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const calls = path.join(root, 'calls');
  // gh pr list prints what --jq would: one "<number> <state> <branch>" line per PR
  // that the filter keeps, so the stub applies the same filter the script asks for.
  fs.writeFileSync(path.join(root, 'prs.json'), JSON.stringify(prs));
  fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env bash
echo "gh $*" >> "${calls}"
if [[ "$1 $2" == "pr list" ]]; then
  jq_filter=""
  while [[ $# -gt 0 ]]; do if [[ "$1" == "--jq" ]]; then jq_filter="$2"; fi; shift; done
  jq -r "$jq_filter" < "${path.join(root, 'prs.json')}" | sed 's/^$//' | grep . || true
fi
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'git'), `#!/usr/bin/env bash
echo "git $*" >> "${calls}"
if [[ "$1" == "ls-remote" ]]; then
  branch="\${@: -1}"
  case " ${remoteBranches.join(' ')} " in *" $branch "*) exit 0 ;; *) exit 2 ;; esac
fi
exit 0
`, { mode: 0o755 });
  return { root, bin, calls };
}

function run(fx, id = WORK_ITEM) {
  const r = spawnSync('bash', [SCRIPT, id], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fx.bin}:${process.env.PATH}` },
  });
  const calls = fs.existsSync(fx.calls) ? fs.readFileSync(fx.calls, 'utf8').trim().split('\n') : [];
  return { ...r, calls };
}

const pr = (number, state, sha, id = WORK_ITEM) => ({
  number, state, title: `Release ${id}: release/${sha}`, headRefName: `release/${sha}`,
});

test('an open release PR is closed and its release branch deleted', () => {
  const fx = fixture([pr(12, 'OPEN', 'abc123')], { remoteBranches: ['release/abc123'] });
  try {
    const r = run(fx);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.calls.some(c => /^gh pr close 12 --comment /.test(c)), r.calls.join('\n'));
    assert.ok(r.calls.includes('git push origin --delete release/abc123'), r.calls.join('\n'));
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('another Release\'s PR, a merged PR and a non-release branch are left alone', () => {
  const fx = fixture([
    pr(20, 'OPEN', 'def456', '11111111-1111-1111-1111-111111111111'),
    pr(21, 'MERGED', 'aaa111'),
    { number: 22, state: 'OPEN', title: `Release ${WORK_ITEM}: oops`, headRefName: 'feature/x' },
  ], { remoteBranches: ['release/def456', 'release/aaa111'] });
  try {
    const r = run(fx);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /nothing to close/);
    assert.equal(r.calls.filter(c => /^gh pr close|^git push/.test(c)).length, 0);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('an already-closed PR whose branch remains has the branch deleted, and a gone branch is not an error', () => {
  const fx = fixture([pr(30, 'CLOSED', 'bbb222'), pr(31, 'OPEN', 'ccc333')], { remoteBranches: ['release/bbb222'] });
  try {
    const r = run(fx);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.calls.some(c => /^gh pr close 30/.test(c)), 'a closed PR is not closed again');
    assert.ok(r.calls.includes('git push origin --delete release/bbb222'));
    assert.ok(r.calls.some(c => /^gh pr close 31 /.test(c)));
    assert.ok(!r.calls.includes('git push origin --delete release/ccc333'), 'a branch already gone is not pushed');
    assert.match(r.stdout, /release\/ccc333 is already gone/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a Release abandoned before any candidate was cut has nothing to close', () => {
  const fx = fixture([]);
  try {
    const r = run(fx);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /nothing to close/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('release-preview-teardown runs the script from a fresh clone, after tearing the preview down over the deploy key', () => {
  const yaml = fs.readFileSync(path.join(__dirname, '..', 'jenkins.yaml'), 'utf8');
  const job = yaml.slice(yaml.indexOf("pipelineJob('release-preview-teardown')"), yaml.indexOf('# ---- Jenkins workspace'));
  assert.match(job, /withCredentials\(\[sshUserPrivateKey\(credentialsId: 'deploy-ssh-key', keyFileVariable: 'DEPLOY_KEY'\)\]\)/);
  assert.match(job, /ssh -i "\$DEPLOY_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=\/run\/vertair\/deploy\/known_hosts beta-deploy@"\$BETA_VM_HOST" preview-teardown-by-work-item/);
  assert.ok(job.indexOf('preview-teardown-by-work-item') < job.indexOf('close-release-pr.sh'), 'preview first, then the PR');
  assert.match(job, /checkout-project\.sh "\$PROJECT_NAME" origin\/prod "\$PROJECT_DIR"/);
  assert.match(job, /close-release-pr\.sh "\$WORK_ITEM_ID"/);
  assert.match(job, /GIT_CREDS = credentials\('github-token'\)/);
});
