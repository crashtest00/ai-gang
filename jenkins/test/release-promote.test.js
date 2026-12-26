'use strict';

// Release in Vertair, the production job's half: the production-promote job
// checks an approved release before anything changes (REQ-09), and then merges,
// deploys and tags it, reporting each step to Core after it is done (REQ-10).
// The real scripts/release-promote.sh and scripts/tag-release.sh run against a
// real local origin, a stub `gh` that keeps the code host's pull requests in a
// file and makes real merge commits in the origin, and a small HTTP server that
// stands in for Core and keeps the recorded steps. The jenkins.yaml half is in
// jenkins-yaml-render.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const RELEASE = '8c1d4a7e-3b52-4f09-9a6d-2e7f1b508c43';
const OTHER_RELEASE = '11111111-1111-1111-1111-111111111111';
const NOWHERE = 'f'.repeat(40);
const STEPS = ['merge', 'report merge', 'deploy', 'report deployment', 'tag', 'report tag'];

// `pr merge` makes the merge commit in the origin, as the code host does, and
// refuses when the head of the branch is not the commit it was given.
const GH = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$GH_STATE/calls"
prs=$GH_STATE/prs.json
arg() { local want=$1; shift; while [[ $# -gt 0 ]]; do if [[ $1 == "$want" ]]; then echo "$2"; return; fi; shift; done; }
og() { git --git-dir "$ORIGIN" "$@"; }
case "$1 $2" in
  "pr list")
    if [[ -e $GH_STATE/list-fails ]]; then echo "gh: Server Error (HTTP 502)" >&2; exit 1; fi
    jq --arg head "$(arg --head "$@")" --arg base "$(arg --base "$@")" \\
      'map(select(.headRefName == $head and .baseRefName == $base))' "$prs"
    ;;
  "pr view")
    jq -r --arg head "$3" 'map(select(.headRefName == $head)) | max_by(.number).state' "$prs"
    ;;
  "pr merge")
    if [[ -e $GH_STATE/push-before-merge ]]; then
      og update-ref "refs/heads/release/$(arg --match-head-commit "$@")" "$(cat "$GH_STATE/push-before-merge")"
    fi
    if [[ -e $GH_STATE/merge-refused ]]; then echo "gh: Pull request is not mergeable" >&2; exit 1; fi
    head=$(jq -r --arg pr "$3" 'map(select(.headRefName == $pr or (.number | tostring) == $pr)) | max_by(.number).headRefName' "$prs")
    tip=$(og rev-parse "refs/heads/$head")
    want=$(arg --match-head-commit "$@")
    if [[ -n $want && $want != "$tip" ]]; then echo "gh: Head branch was modified. Review and try the merge again." >&2; exit 1; fi
    prod=$(og rev-parse refs/heads/prod)
    tree=$(og merge-tree --write-tree "$prod" "$tip")
    og update-ref refs/heads/prod "$(og commit-tree "$tree" -p "$prod" -p "$tip" -m "Merge $head")"
    jq --arg head "$head" 'map(if .headRefName == $head then .state = "MERGED" else . end)' "$prs" > "$prs.new"
    mv "$prs.new" "$prs"
    if [[ -e $GH_STATE/answer-lost ]]; then echo "gh: Gateway Timeout (HTTP 504)" >&2; exit 1; fi
    ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;

// A project whose release was cut: prod at the base, the candidate two commits
// on, its branch, its pull request, and Core's record of an approved release.
function project(t, { desktop = false, version = 'v1.2.0' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-promote-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [origin, seed, clone, ghState, bin, tmp] = ['origin.git', 'seed', 'clone', 'gh', 'bin', 'tmp']
    .map((name) => path.join(root, name));
  for (const dir of [ghState, bin, tmp]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(bin, 'gh'), GH, { mode: 0o755 });
  fs.writeFileSync(path.join(ghState, 'calls'), '');

  // The scripts get no git identity, as in the pipeline.
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: root, TMPDIR: tmp,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GH_STATE: ghState, ORIGIN: origin,
  };
  const identity = {
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  // The code host has its own identity for a merge commit.
  const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, env: { ...env, ...identity }, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(root, 'init', '--quiet', '--bare', origin);
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(origin, 'config', 'user.name', 'Code Host');
  git(origin, 'config', 'user.email', 'host@example.com');
  git(root, 'init', '--quiet', '-b', 'dev', seed);
  git(seed, 'remote', 'add', 'origin', origin);

  const p = {
    root, origin, clone, tmp, env,
    git: (...args) => git(seed, ...args),
    originGit: (...args) => git(origin, ...args),
    commit(message, files = {}) {
      for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(seed, name)), { recursive: true });
        fs.writeFileSync(path.join(seed, name), text);
      }
      p.git('add', '-A');
      p.git('commit', '--quiet', '--allow-empty', '-m', message);
      return p.git('rev-parse', 'HEAD');
    },
    branch: (name, sha) => p.git('push', '--quiet', '--force', 'origin', `${sha}:refs/heads/${name}`),
    prod: () => p.originGit('rev-parse', 'refs/heads/prod'),
    // One commit on prod with the given files, made beside the release.
    onProd(message, files) {
      p.git('checkout', '--quiet', '--detach', p.prod());
      const sha = p.commit(message, files);
      p.branch('prod', sha);
      p.git('checkout', '--quiet', 'dev');
      return sha;
    },
    tag: (name, sha) => p.originGit('update-ref', `refs/tags/${name}`, sha),
    tags: () => p.originGit('tag', '--list').split('\n').filter(Boolean),
    merges: () => p.originGit('rev-list', '--merges', 'refs/heads/prod').split('\n').filter(Boolean),
    prs: () => JSON.parse(fs.readFileSync(path.join(ghState, 'prs.json'), 'utf8')),
    setPrs: (prs) => fs.writeFileSync(path.join(ghState, 'prs.json'), JSON.stringify(prs)),
    pr: (fields = {}) => ({
      number: 7, state: 'OPEN', title: `Release ${RELEASE}: ${p.candidate}`, headRefName: `release/${p.candidate}`,
      baseRefName: 'prod', headRefOid: p.candidate, isCrossRepository: false, ...fields,
    }),
    ghCalls: (command) => fs.readFileSync(path.join(ghState, 'calls'), 'utf8').split('\n').filter((l) => l.startsWith(command)),
    flag: (name, text = '') => fs.writeFileSync(path.join(ghState, name), text),
    unflag: (name) => fs.rmSync(path.join(ghState, name)),
    refs: () => p.originGit('for-each-ref'),
  };
  p.base = p.commit('base', { 'README.md': 'base\n' });
  p.branch('prod', p.base);
  p.commit('one', desktop ? { '.github/workflows/build-desktop.yml': 'name: build\n' } : { 'one.txt': '1\n' });
  p.candidate = p.commit('two', { 'README.md': 'two\n' });
  p.branch('dev', p.candidate);
  p.branch(`release/${p.candidate}`, p.candidate);
  p.setPrs([p.pr()]);
  p.item = {
    id: RELEASE, type: 'release', status: 'done', project: 'acme',
    releaseDetail: {
      candidate_sha: p.candidate, recorded: true, baseSha: p.base, version,
      mergeSha: null, deployedAt: null, tag: null, approvedRevision: p.candidate,
    },
  };
  return p;
}

// Core's stand-in. Each step is written once: the same value again is accepted,
// and another one answers 409. Each report records what the code host held.
async function core(p, { failReport, answer } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (d) => { text += d; });
    req.on('end', () => {
      const send = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      };
      if (req.method === 'GET') {
        requests.push({ get: req.url });
        if (answer) return send(answer.status, answer.body);
        return send(200, p.item);
      }
      const body = JSON.parse(text);
      const d = p.item.releaseDetail;
      requests.push({ post: req.url, type: req.headers['content-type'], body, prod: p.prod(), tags: p.tags(), deployed: p.deployed || 0 });
      if (failReport === body.step) return send(500, { error: { message: 'the database is away' } });
      const [key, value] = { merge: ['mergeSha', body.commit], deployment: ['deployedAt', d.deployedAt || '2026-12-26T10:00:00Z'], tag: ['tag', body.tag] }[body.step];
      if (body.step === 'tag' && value !== d.version) return send(400, { error: { message: 'not the approved version' } });
      if (d[key] !== null && d[key] !== value) return send(409, { error: { code: 'RELEASE_STEP_CONFLICT' } });
      d[key] = value;
      return send(200, { mergeSha: d.mergeSha, deployedAt: d.deployedAt, tag: d.tag });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function run(p, script, args, extraEnv) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [path.join(SCRIPTS, script), ...args], { cwd: p.clone, env: { ...p.env, ...extraEnv } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({
      status, stdout, stderr,
      values: Object.fromEntries(stdout.trim().split('\n').filter((l) => l.includes('=')).map((l) => l.split('='))),
    }));
  });
}

// One build of the job, in the order of its stages: a fresh clone of prod, the
// checks, and the six steps. `stopAfter` ends the build after that step, as a
// lost agent does. `deployFails` is the exit of the ssh command.
async function build(p, { trigger = p.candidate, stopAfter, deployFails = false, serviceUrl, beforeMerge, ...stub } = {}) {
  fs.rmSync(p.clone, { recursive: true, force: true });
  spawnSync('git', ['clone', '--quiet', p.origin, p.clone], { env: p.env });
  spawnSync('git', ['checkout', '--quiet', '--detach', 'origin/prod'], { cwd: p.clone, env: p.env });
  const c = await core(p, stub);
  const env = { WORKITEM_SERVICE_URL: serviceUrl || c.url };
  const result = { done: [], requests: c.requests, ok: false, failedAt: null, reason: '' };
  const step = async (name, script, args) => {
    const r = await run(p, script, args, env);
    result.last = r;
    if (r.status === 0) { result.done.push(name); return true; }
    result.failedAt = name;
    const file = path.join(p.clone, '.git', 'vertair-failure');
    result.reason = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
    return false;
  };
  const steps = {
    merge: async () => {
      if (beforeMerge) beforeMerge();
      const ok = await step('merge', 'release-promote.sh', ['merge', RELEASE]);
      env.MERGE_SHA = result.last.values.MERGE_SHA;
      return ok;
    },
    deploy: async () => {
      if (!deployFails) p.deployed = (p.deployed || 0) + 1;
      result.done.push(deployFails ? 'failed deploy' : 'deploy');
      return true;
    },
    'report deployment': async () => deployFails || step('report deployment', 'release-promote.sh', ['report', RELEASE, 'deployment']),
    tag: async () => {
      const ok = await step('tag', 'tag-release.sh', []);
      env.RELEASE_TAG = result.last.values.TAG;
      return ok;
    },
  };
  try {
    if (!await step('check', 'release-promote.sh', ['check', RELEASE, 'acme', trigger])) return result;
    result.checked = result.last.values;
    Object.assign(env, result.checked);
    if (stopAfter === 'check') return result;
    for (const name of STEPS) {
      const act = steps[name] || (() => step(name, 'release-promote.sh', ['report', RELEASE, name.split(' ')[1]]));
      if (!await act()) return result;
      if (stopAfter === name) return result;
    }
    result.ok = !deployFails;
    return result;
  } finally {
    assert.deepEqual(fs.readdirSync(p.tmp), [], 'the temporary folder is removed');
    await c.close();
  }
}

// The build stopped in the checks: nothing on the code host changed, nothing was
// reported, and the reason names the check and each of the given values.
async function assertStops(p, check, values, options) {
  const before = p.refs();
  const r = await build(p, options);
  assert.equal(r.failedAt, 'check', `the build passed its checks: ${JSON.stringify(r.done)}`);
  assert.equal(r.last.stdout, '');
  assert.equal(p.refs(), before, 'nothing changed on the code host');
  assert.deepEqual(p.ghCalls('pr merge'), []);
  assert.ok(r.requests.every((q) => q.get), 'nothing was reported');
  assert.match(r.reason, new RegExp(`^Check ${check}, `));
  for (const value of values) assert.ok(r.reason.includes(value), `${value} is not in: ${r.reason}`);
  assert.doesNotMatch(r.reason, /by hand|manual/i);
  return r;
}

// Exactly one merge commit and one tag, both of the release, and every step recorded.
function assertShipped(p, version = 'v1.2.0') {
  const merges = p.merges();
  assert.equal(merges.length, 1, 'one merge commit');
  assert.equal(p.prod(), merges[0]);
  assert.equal(p.originGit('rev-list', '--parents', '-n', '1', 'refs/heads/prod'), `${merges[0]} ${p.base} ${p.candidate}`);
  assert.equal(p.originGit('rev-parse', 'refs/heads/prod^{tree}'), p.originGit('rev-parse', `${p.candidate}^{tree}`));
  assert.deepEqual(p.tags(), [version]);
  assert.equal(p.originGit('cat-file', '-t', `refs/tags/${version}`), 'tag', 'an annotated tag');
  assert.equal(p.originGit('rev-parse', `refs/tags/${version}^{commit}`), merges[0]);
  const d = p.item.releaseDetail;
  assert.equal(d.mergeSha, merges[0]);
  assert.ok(d.deployedAt);
  assert.equal(d.tag, version);
}

// ---- REQ-09, check 1: the approval

test('REQ-09 check 1: a release without an approval stops before the merge', async (t) => {
  const p = project(t);
  p.item.releaseDetail.approvedRevision = null;
  await assertStops(p, 1, ['none', p.candidate]);
});

test('REQ-09 check 1: an approval of another commit stops before the merge', async (t) => {
  const p = project(t);
  p.item.releaseDetail.approvedRevision = p.base;
  await assertStops(p, 1, [p.base, p.candidate]);
});

test('REQ-09 check 1: a release that is not at done stops before the merge', async (t) => {
  const p = project(t);
  p.item.status = 'in-review';
  await assertStops(p, 1, ['in-review', 'done']);
});

test('REQ-09 check 1: a release of another project stops before the merge', async (t) => {
  const p = project(t);
  p.item.project = 'other';
  await assertStops(p, 1, ['other', 'acme']);
});

test('REQ-09 check 1: a cancelled release without a recorded merge stops, and one with it goes on', async (t) => {
  const p = project(t);
  p.item.status = 'cancelled';
  await assertStops(p, 1, ['cancelled']);
  p.item.status = 'done';
  assert.equal((await build(p, { stopAfter: 'report merge' })).failedAt, null);
  p.item.status = 'cancelled';
  assert.equal((await build(p)).ok, true);
  assertShipped(p);
});

test('REQ-09: a release whose facts Core does not hold or cannot give stops before the merge', async (t) => {
  const p = project(t);
  for (const answer of [
    { status: 200, body: { ...p.item, releaseDetail: null } },
    { status: 200, body: { ...p.item, releaseDetail: { ...p.item.releaseDetail, recorded: undefined } } },
    { status: 200, body: { ...p.item, releaseDetail: { ...p.item.releaseDetail, candidate_sha: null, approvedRevision: null } } },
    { status: 200, body: '' },
    { status: 200, body: 'no JSON' },
    { status: 404, body: { error: { message: 'no such work item' } } },
    { status: 500, body: { error: { message: 'the database is away' } } },
  ]) await assertStops(p, 1, [], { answer });
  await assertStops(p, 1, [], { serviceUrl: 'http://127.0.0.1:1' });
});

// ---- REQ-09, check 2: the branch and the pull request

test('REQ-09 check 2: a commit pushed to the release branch after the approval stops before the merge', async (t) => {
  const p = project(t);
  const pushed = p.commit('pushed later', { 'late.txt': 'x\n' });
  p.branch(`release/${p.candidate}`, pushed);
  p.setPrs([p.pr({ headRefOid: pushed })]);
  await assertStops(p, 2, [pushed, p.candidate]);
});

test('REQ-09 check 2: a missing release branch stops before the merge', async (t) => {
  const p = project(t);
  p.originGit('update-ref', '-d', `refs/heads/release/${p.candidate}`);
  await assertStops(p, 2, ['missing', p.candidate]);
});

test("REQ-09 check 2: a pull request with another head, or no pull request of this release, stops before the merge", async (t) => {
  const p = project(t);
  p.setPrs([p.pr({ headRefOid: p.base })]);
  await assertStops(p, 2, ['pull request', p.base, p.candidate]);
  p.setPrs([p.pr({ title: `Release ${OTHER_RELEASE}: x` }), p.pr({ number: 8, isCrossRepository: true })]);
  await assertStops(p, 2, ['pull request', 'missing', p.candidate]);
  p.flag('list-fails');
  await assertStops(p, 2, ['pull requests']);
});

test('REQ-09: a commit pushed between the checks and the merge is not merged', async (t) => {
  const p = project(t);
  const pushed = p.commit('pushed late', { 'late.txt': 'x\n' });
  p.branch('late', pushed);
  p.flag('push-before-merge', pushed);
  const r = await build(p);
  assert.equal(r.failedAt, 'merge');
  assert.deepEqual(p.ghCalls('pr merge'), [`pr merge 7 --merge --delete-branch=false --match-head-commit ${p.candidate}`]);
  assert.equal(p.prod(), p.base);
  assert.match(r.reason, /Head branch was modified/);
  assert.ok(r.requests.every((q) => q.get));
  assert.deepEqual(p.tags(), []);
});

// ---- REQ-09, check 3: the tip of prod

test('REQ-09 check 3: a commit on prod after the cut stops before the merge', async (t) => {
  const p = project(t);
  const extra = p.onProd('hotfix', { 'README.md': 'two\n' });
  await assertStops(p, 3, [extra, p.base]);
});

test('REQ-09 check 3: of two releases with one base, only the first is merged', async (t) => {
  const p = project(t);
  assert.equal((await build(p)).ok, true);
  const first = p.prod();
  p.candidate = p.commit('three', { 'three.txt': '3\n' });
  p.branch(`release/${p.candidate}`, p.candidate);
  p.setPrs([...p.prs(), p.pr({ number: 8 })]);
  p.item.releaseDetail = {
    ...p.item.releaseDetail, candidate_sha: p.candidate, approvedRevision: p.candidate, version: 'v1.3.0',
    mergeSha: null, deployedAt: null, tag: null,
  };
  const r = await build(p);
  assert.equal(r.failedAt, 'check');
  assert.match(r.reason, /^Check 3, /);
  assert.ok(r.reason.includes(first) && r.reason.includes(p.base));
  assert.equal(p.prod(), first);
});

// ---- REQ-09, check 4: the trial merge

test("REQ-09 check 4: a trial merge that does not give the candidate's files stops before the merge", async (t) => {
  // prod's own commit is the base, and dev never got it.
  const p = project(t);
  const extra = p.onProd('only on prod', { 'only-prod.txt': 'x\n' });
  p.item.releaseDetail.baseSha = extra;
  await assertStops(p, 4, [extra, p.originGit('rev-parse', `${p.candidate}^{tree}`)]);
});

test('REQ-09 check 4: a trial merge with a conflict stops before the merge', async (t) => {
  const p = project(t);
  p.item.releaseDetail.baseSha = p.onProd('conflict', { 'README.md': 'prod\n' });
  await assertStops(p, 4, [p.item.releaseDetail.baseSha]);
});

// ---- REQ-09, check 5: the version

test('REQ-09 check 5: a version tag at or above the approved version stops before the merge', async (t) => {
  const p = project(t, { version: 'v1.10.0' });
  p.tag('v1.9.0', p.base);
  p.tag('v2.0.0-rc1', p.base);
  p.tag('nightly', p.base);
  assert.equal((await build(p, { stopAfter: 'check' })).failedAt, null, 'v1.9.0 is below v1.10.0, and the rest are no versions');
  p.tag('v1.10.0', p.base);
  await assertStops(p, 5, ['v1.10.0']);
  p.tag('v1.11.0', p.base);
  await assertStops(p, 5, ['v1.11.0', 'v1.10.0']);
});

test('REQ-09 check 5: a recorded version that is none stops before the merge', async (t) => {
  const p = project(t);
  p.item.releaseDetail.version = null;
  await assertStops(p, 5, ['none']);
});

test('REQ-09 check 5: after a completed merge, only the own tag on the merge commit is accepted', async (t) => {
  const p = project(t);
  assert.equal((await build(p, { stopAfter: 'report merge' })).failedAt, null);
  p.tag('v1.3.0', p.prod());
  const r = await build(p);
  assert.equal(r.failedAt, 'check');
  assert.match(r.reason, /^Check 5, .*v1\.3\.0.*v1\.2\.0/);
});

// ---- REQ-09: only the id and the project are taken from the trigger

test("REQ-09: another candidate in the trigger has no effect in a recorded project", async (t) => {
  for (const trigger of [NOWHERE, '']) {
    const p = project(t);
    const r = await build(p, { trigger });
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(r.checked, { RELEASE_RECORDED: 'true', CANDIDATE_SHA: p.candidate, BASE_SHA: p.base, RELEASE_VERSION: 'v1.2.0' });
    assertShipped(p);
  }
});

// ---- REQ-10: the steps, their order and their reports

for (const desktop of [false, true]) {
  test(`REQ-10: a ${desktop ? 'desktop' : 'web'} release is merged, deployed and tagged, and each step is reported after it is done`, async (t) => {
    const p = project(t, { desktop });
    p.tag('v1.1.9', p.base);
    const r = await build(p);
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(r.done, ['check', ...STEPS]);
    p.originGit('update-ref', '-d', 'refs/tags/v1.1.9');
    assertShipped(p);
    const url = `/admin/work-items/${RELEASE}/release-steps`;
    const [read, ...reports] = r.requests;
    assert.deepEqual(read, { get: `/work-items/${RELEASE}?full=true` });
    const common = { post: url, type: 'application/json', prod: p.prod() };
    assert.deepEqual(reports, [
      { ...common, body: { step: 'merge', commit: p.prod() }, tags: ['v1.1.9'], deployed: 0 },
      { ...common, body: { step: 'deployment' }, tags: ['v1.1.9'], deployed: 1 },
      { ...common, body: { step: 'tag', tag: 'v1.2.0' }, tags: ['v1.1.9', 'v1.2.0'], deployed: 1 },
    ]);
  });
}

for (const stopAfter of STEPS) {
  test(`REQ-10: a build that stopped after "${stopAfter}" is completed by one re-run, with no second merge and no second tag`, async (t) => {
    const p = project(t);
    const first = await build(p, { stopAfter });
    assert.equal(first.failedAt, null, first.reason);
    assert.equal(first.done.at(-1), stopAfter);
    const merge = p.prod();
    const second = await build(p);
    assert.equal(second.ok, true, second.reason);
    assert.equal(p.prod(), merge);
    assert.equal(p.ghCalls('pr merge').length, 1);
    assertShipped(p);
  });
}

test('REQ-10: a re-run completes after the release branch was deleted', async (t) => {
  const p = project(t);
  await build(p, { stopAfter: 'merge' });
  p.originGit('update-ref', '-d', `refs/heads/release/${p.candidate}`);
  p.setPrs([]);
  const r = await build(p);
  assert.equal(r.ok, true, r.reason);
  assertShipped(p);
});

test("REQ-10: the tip of prod decides that the merge is done, when the code host's answer was lost", async (t) => {
  const p = project(t);
  p.flag('answer-lost');
  assert.equal((await build(p)).ok, true);
  assertShipped(p);
});

test('REQ-10: a pull request that is marked as merged, with no merge commit on prod, is no completed merge', async (t) => {
  const p = project(t);
  p.setPrs([p.pr({ state: 'MERGED' })]);
  p.flag('merge-refused');
  const r = await build(p);
  assert.equal(r.failedAt, 'merge');
  assert.ok(r.reason.includes(p.base) && r.reason.includes(p.candidate));
  assert.ok(r.requests.every((q) => q.get));
  assert.deepEqual(p.tags(), []);
});

test("REQ-10: a merge whose parents are not the base and the candidate is not reported", async (t) => {
  // Another commit reaches prod after the checks, and the code host merges on it.
  const p = project(t);
  let extra;
  const r = await build(p, { beforeMerge: () => { extra = p.onProd('late hotfix', { 'hotfix.txt': 'x\n' }); } });
  assert.notEqual(p.prod(), extra, 'the code host made the merge');
  assert.equal(r.failedAt, 'merge');
  assert.ok(r.reason.includes(p.prod()));
  assert.ok(r.requests.every((q) => q.get));
  assert.deepEqual(p.tags(), []);
});

test('REQ-10: after a failed deployment the tag is placed and no deployment is reported, and a re-run completes', async (t) => {
  const p = project(t);
  const r = await build(p, { deployFails: true });
  assert.equal(r.ok, false);
  assert.deepEqual(r.requests.filter((q) => q.body).map((q) => q.body.step), ['merge', 'tag']);
  assert.deepEqual(p.tags(), ['v1.2.0']);
  assert.equal(p.item.releaseDetail.deployedAt, null);
  assert.equal((await build(p)).ok, true);
  assertShipped(p);
});

for (const step of ['merge', 'deployment', 'tag']) {
  test(`REQ-10: a failed report of the ${step} fails the job, and a re-run completes`, async (t) => {
    const p = project(t);
    const r = await build(p, { failReport: step });
    assert.equal(r.ok, false);
    assert.equal(r.failedAt, `report ${step}`);
    assert.match(r.reason, new RegExp(`report of the ${step}.*the database is away`));
    assert.equal((await build(p)).ok, true);
    assertShipped(p);
  });
}

test('REQ-10: a recorded step with another value stops the job', async (t) => {
  const p = project(t);
  p.item.releaseDetail.mergeSha = NOWHERE;
  const r = await build(p);
  assert.equal(r.failedAt, 'report merge');
  assert.match(r.reason, /RELEASE_STEP_CONFLICT/);
  assert.deepEqual(p.tags(), []);
});

// ---- Section 4.4: a project whose external tracker holds the status

for (const desktop of [false, true]) {
  test(`an external tracker's ${desktop ? 'desktop' : 'web'} project keeps its merge and tag steps, without an approval or a report`, async (t) => {
    const p = project(t, { desktop });
    p.item.status = 'in-review';
    p.item.releaseDetail = {
      candidate_sha: null, recorded: false, baseSha: null, version: null, mergeSha: null, deployedAt: null, tag: null, approvedRevision: null,
    };
    // prod has a commit that a recorded release would stop at.
    p.onProd('hotfix', { 'hotfix.txt': 'x\n' });
    for (let i = 0; i < 2; i++) {
      const r = await build(p);
      assert.equal(r.ok, true, r.reason);
      assert.deepEqual(r.requests, [{ get: `/work-items/${RELEASE}?full=true` }]);
      assert.deepEqual(r.checked, { RELEASE_RECORDED: 'false', CANDIDATE_SHA: p.candidate, BASE_SHA: '', RELEASE_VERSION: '' });
    }
    const branch = `release/${p.candidate}`;
    assert.deepEqual(p.ghCalls('pr'), [
      `pr view ${branch} --json state --jq .state`,
      `pr merge ${branch} --merge --delete-branch=false`,
      `pr view ${branch} --json state --jq .state`,
    ]);
    assert.equal(p.merges().length, 1);
    assert.deepEqual(p.tags(), desktop ? ['v0.1.0'] : []);
    if (desktop) assert.equal(p.originGit('rev-parse', 'refs/tags/v0.1.0'), p.candidate, "today's tag, on the candidate");
  });
}

test("an external tracker's project does not merge a closed pull request (BF-014)", async (t) => {
  const p = project(t);
  p.item.releaseDetail.recorded = false;
  p.setPrs([p.pr({ state: 'CLOSED' })]);
  const r = await build(p);
  assert.equal(r.failedAt, 'merge');
  assert.match(r.reason, /CLOSED/);
  assert.deepEqual(p.ghCalls('pr merge'), []);
});
