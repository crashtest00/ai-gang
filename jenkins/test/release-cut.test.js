'use strict';

// Release in Vertair and Verification Report, the candidate job's half: the
// release-candidate job pins the commit that Beta runs, sends Core the facts of
// the cut, and pushes a branch only after Core has answered "cut". The real
// scripts/release-cut.sh runs against a real local origin, a stub `gh` that
// keeps the code host's pull requests in files, and a small HTTP server that
// stands in for Core. The jenkins.yaml half is in jenkins-yaml-render.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'release-cut.sh');
const RELEASE = '8c1d4a7e-3b52-4f09-9a6d-2e7f1b508c43';
const OTHER_RELEASE = '11111111-1111-1111-1111-111111111111';
const DEPLOYED_REF = 'refs/vertair/beta-deployed';
const DEFINITION_OF_DONE = 'docs/release-definition-of-done.md';

const GH = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$GH_STATE/calls"
arg() { local want=$1; shift; while [[ $# -gt 0 ]]; do if [[ $1 == "$want" ]]; then echo "$2"; return; fi; shift; done; }
case "$1 $2" in
  api\\ *)
    [[ $2 =~ ^repos/\\{owner\\}/\\{repo\\}/commits/([0-9a-f]{40})/pulls$ ]] || { echo "unexpected: $2" >&2; exit 1; }
    sha=\${BASH_REMATCH[1]}
    if [[ -e $GH_STATE/unreadable-$sha ]]; then echo "gh: Server Error (HTTP 502)" >&2; exit 1; fi
    if [[ -e $GH_STATE/pulls-$sha ]]; then cat "$GH_STATE/pulls-$sha"; else echo '[]'; fi
    ;;
  "pr list")
    if [[ -e $GH_STATE/list-fails ]]; then echo "gh: Server Error (HTTP 502)" >&2; exit 1; fi
    jq --arg head "$(arg --head "$@")" 'map(select(.headRefName == $head and .state == "OPEN"))' "$GH_STATE/prs.json"
    ;;
  "pr create")
    if [[ -e $GH_STATE/create-refused ]]; then echo "gh: Validation Failed (HTTP 422)" >&2; exit 1; fi
    head=$(arg --head "$@")
    jq --arg head "$head" --arg title "$(arg --title "$@")" --arg base "$(arg --base "$@")" \\
      --arg oid "$(git --git-dir "$ORIGIN" rev-parse "refs/heads/$head")" \\
      '. + [{number: (length + 1), state: "OPEN", title: $title, headRefName: $head, baseRefName: $base,
        headRefOid: $oid, isCrossRepository: false}]' "$GH_STATE/prs.json" > "$GH_STATE/prs.new"
    mv "$GH_STATE/prs.new" "$GH_STATE/prs.json"
    ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;

// A project's repository with the branches prod, dev and beta on one commit.
function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-cut-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'clone');
  const ghState = path.join(root, 'gh');
  const bin = path.join(root, 'bin');
  const tmp = path.join(root, 'tmp');
  for (const dir of [ghState, bin, tmp]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(bin, 'gh'), GH, { mode: 0o755 });
  fs.writeFileSync(path.join(ghState, 'prs.json'), '[]');
  fs.writeFileSync(path.join(ghState, 'calls'), '');

  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    TMPDIR: tmp,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
    GH_STATE: ghState, ORIGIN: origin,
  };
  const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(root, 'init', '--quiet', '--bare', origin);
  // The code host serves any commit that it holds by its id.
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(root, 'init', '--quiet', '-b', 'dev', seed);
  git(seed, 'remote', 'add', 'origin', origin);

  const p = {
    root, origin, seed, clone, ghState, env, tmp,
    git: (...args) => git(seed, ...args),
    originGit: (...args) => git(origin, ...args),
    // One commit on dev, with the given files.
    commit(message, files = {}) {
      for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(seed, name)), { recursive: true });
        fs.writeFileSync(path.join(seed, name), text);
      }
      p.git('add', '-A');
      p.git('commit', '--quiet', '--allow-empty', '-m', message);
      return p.git('rev-parse', 'HEAD');
    },
    // One commit on dev that a merged pull request put there.
    merged(number, branch, { body = '', files } = {}) {
      const sha = p.commit(`#${number}`, files);
      p.pulls(sha, [{ number, branch, body }]);
      return sha;
    },
    pulls(sha, prs) {
      fs.writeFileSync(path.join(ghState, `pulls-${sha}`), JSON.stringify(prs.map((pr) => ({
        html_url: url(pr.number),
        merged_at: pr.merged_at === undefined ? '2026-12-01T10:00:00Z' : pr.merged_at,
        base: { ref: pr.base || 'dev' },
        head: { ref: pr.branch },
        body: pr.body === undefined ? '' : pr.body,
      }))));
    },
    branch: (name, sha) => p.git('push', '--quiet', '--force', 'origin', `${sha}:refs/heads/${name}`),
    beta: (sha) => { p.branch('dev', sha); p.branch('beta', sha); },
    deployed: (sha) => p.git('push', '--quiet', '--force', 'origin', `${sha}:${DEPLOYED_REF}`),
    checkout() {
      fs.rmSync(clone, { recursive: true, force: true });
      git(root, 'init', '--quiet', clone);
      git(clone, 'remote', 'add', 'origin', origin);
      git(clone, 'fetch', '--quiet', '--tags', 'origin', '+refs/heads/*:refs/remotes/origin/*');
      git(clone, 'checkout', '--quiet', '--detach', 'origin/beta');
    },
    head: () => git(clone, 'rev-parse', 'HEAD'),
    releaseBranches: () => p.originGit('for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/release')
      .split('\n').filter(Boolean),
    prs: () => JSON.parse(fs.readFileSync(path.join(ghState, 'prs.json'), 'utf8')),
    setPrs: (prs) => fs.writeFileSync(path.join(ghState, 'prs.json'), JSON.stringify(prs)),
    ghCalls: () => fs.readFileSync(path.join(ghState, 'calls'), 'utf8').split('\n').filter(Boolean),
    flag: (name) => fs.writeFileSync(path.join(ghState, name), ''),
    unflag: (name) => fs.rmSync(path.join(ghState, name)),
  };
  p.base = p.commit('base', { 'README.md': 'base\n' });
  p.branch('prod', p.base);
  p.beta(p.base);
  return p;
}

const url = (number) => `https://github.com/acme/app/pull/${number}`;
const cutTo = (sha) => ({ decision: 'cut', candidateSha: sha });

function run(p, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [SCRIPT, ...args], { cwd: p.clone, env: { ...p.env, ...extraEnv } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

// Core's stand-in. `answer` gets the facts and returns the answer's body, or
// { status, body }. Each request records what the code host held when it came.
async function core(p, answer = (facts) => cutTo(facts.candidateSha)) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (d) => { text += d; });
    req.on('end', () => {
      const facts = JSON.parse(text);
      requests.push({
        method: req.method, path: req.url, type: req.headers['content-type'], facts,
        releaseBranches: p.releaseBranches(), prs: p.prs().length,
      });
      const a = answer(facts);
      res.writeHead(a.status || 200, { 'Content-Type': 'application/json' });
      res.end(a.status ? a.body : JSON.stringify(a));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// One run of the job up to its preview stage: a fresh clone, the cut, and the
// pull request when the decision is "cut".
async function job(p, { answer, release = RELEASE, serviceUrl, stopAfterCut = false } = {}) {
  p.checkout();
  const c = await core(p, answer);
  try {
    const cut = await run(p, ['cut', release], { WORKITEM_SERVICE_URL: serviceUrl || c.url });
    const values = Object.fromEntries(cut.stdout.trim().split('\n').filter(Boolean).map((l) => l.split('=')));
    const checkedOut = p.head();
    let open = null;
    if (cut.status === 0 && values.DECISION === 'cut' && !stopAfterCut) {
      open = await run(p, ['open-pr', release, values.CANDIDATE_SHA]);
    }
    assert.deepEqual(fs.readdirSync(p.tmp), [], 'the temporary folder is removed');
    return { cut, values, open, checkedOut, requests: c.requests, facts: c.requests[0] && c.requests[0].facts };
  } finally {
    await c.close();
  }
}

function assertCutsNothing(p, r) {
  assert.notEqual(r.cut.status, 0);
  assert.equal(r.cut.stdout, '');
  assert.equal(r.open, null);
  assert.deepEqual(p.releaseBranches(), []);
  assert.deepEqual(p.prs(), []);
}

function assertNoCallAndNoCut(p, r) {
  assertCutsNothing(p, r);
  assert.equal(r.requests.length, 0, 'Core was called');
}

// --- Release in Vertair REQ-02: the candidate is the commit that Beta runs ---

test('REQ-02: the commit that Beta runs is pinned, not a newer tip of beta', async (t) => {
  const p = project(t);
  const deployed = p.merged(1, 'feature/one');
  const ahead = p.merged(2, 'feature/two');
  p.beta(ahead);
  p.deployed(deployed);
  const r = await job(p);
  assert.equal(r.cut.status, 0, r.cut.stderr);
  assert.equal(r.facts.candidateSha, deployed);
  assert.deepEqual(r.facts.pullRequests.map((x) => x.url), [url(1)]);
  assert.equal(r.checkedOut, deployed);
  assert.deepEqual(p.releaseBranches(), [`release/${deployed} ${deployed}`]);
});

test('REQ-02: with no record of what Beta runs, the tip of beta is pinned', async (t) => {
  const p = project(t);
  const tip = p.merged(1, 'feature/one');
  p.beta(tip);
  const r = await job(p);
  assert.equal(r.cut.status, 0, r.cut.stderr);
  assert.equal(r.facts.candidateSha, tip);
  assert.match(r.cut.stderr, /does not exist yet, so the tip of beta is the candidate/);
});

for (const [failing, what] of [['ls-remote', 'read'], ['fetch', 'fetched']]) {
  test(`REQ-02: a record of what Beta runs that cannot be ${what} fails the job, and nothing is cut`, async (t) => {
    const p = project(t);
    const tip = p.merged(1, 'feature/one');
    p.beta(tip);
    p.deployed(tip);
    // The real git, except that one command loses the code host.
    const git = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    p.checkout();
    fs.writeFileSync(path.join(p.root, 'bin', 'git'), `#!/usr/bin/env bash
if [[ $1 == ${failing} && "$*" == *${DEPLOYED_REF}* ]]; then echo "fatal: unable to access" >&2; exit 128; fi
exec ${git} "$@"
`, { mode: 0o755 });
    const r = await job(p);
    assertNoCallAndNoCut(p, r);
    assert.match(r.cut.stderr, /release-cut\.sh: could not (read|fetch) refs\/vertair\/beta-deployed/);
  });
}

// --- Release in Vertair REQ-03: Core decides, and the job does what it says ---

test('REQ-03: on "cut" the branch and one pull request are made, and only after Core answered', async (t) => {
  const p = project(t);
  const pin = p.merged(1, 'feature/one');
  p.beta(pin);
  const r = await job(p);
  assert.equal(r.cut.status, 0, r.cut.stderr);
  assert.equal(r.cut.stdout, `DECISION=cut\nCANDIDATE_SHA=${pin}\n`);
  assert.equal(r.open.status, 0, r.open.stderr);
  assert.equal(r.requests.length, 1);
  const [request] = r.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.path, `/admin/work-items/${RELEASE}/release-cut`);
  assert.equal(request.type, 'application/json');
  assert.deepEqual(request.releaseBranches, [], 'a branch was pushed before the answer');
  assert.equal(request.prs, 0, 'a pull request was opened before the answer');
  assert.deepEqual(p.releaseBranches(), [`release/${pin} ${pin}`]);
  assert.deepEqual(p.prs(), [{
    number: 1, state: 'OPEN', title: `Release ${RELEASE}: release/${pin}`, headRefName: `release/${pin}`,
    baseRefName: 'prod', headRefOid: pin, isCrossRepository: false,
  }]);
});

for (const decision of ['refused', 'not-requested']) {
  test(`REQ-03: on "${decision}" the script succeeds and pushes nothing`, async (t) => {
    const p = project(t);
    p.beta(p.merged(1, 'feature/one'));
    const r = await job(p, { answer: () => ({ decision }) });
    assert.equal(r.cut.status, 0, r.cut.stderr);
    assert.equal(r.cut.stdout, `DECISION=${decision}\n`);
    assert.deepEqual(p.releaseBranches(), []);
    assert.deepEqual(p.prs(), []);
  });
}

test('REQ-03: Core not reachable fails the job, and nothing is cut', async (t) => {
  const p = project(t);
  p.beta(p.merged(1, 'feature/one'));
  const r = await job(p, { serviceUrl: 'http://127.0.0.1:1' });
  assertNoCallAndNoCut(p, r);
  assert.match(r.cut.stderr, /Core did not decide the cut/);
});

for (const [name, answer, message] of [
  ['an error', { status: 500, body: '{"error":"database is away"}' }, /database is away[\s\S]*Core did not decide the cut/],
  ['text that is not JSON', { status: 200, body: '<html>' }, /answer is not JSON/],
  ['nothing', { status: 200, body: '' }, /unknown decision ''/],
  ['an unknown decision', { decision: 'maybe' }, /unknown decision 'maybe'/],
  ['"cut" with no candidate', { decision: 'cut' }, /no candidate commit/],
  ['"cut" with a candidate that is not a commit id', { decision: 'cut', candidateSha: '--force' }, /no candidate commit/],
  ['"cut" with a commit that the repository does not have', cutTo('0123456789'.repeat(4)), /./],
]) {
  test(`REQ-03: Core answering ${name} fails the job, and nothing is cut`, async (t) => {
    const p = project(t);
    p.beta(p.merged(1, 'feature/one'));
    const r = await job(p, { answer: () => answer });
    assertCutsNothing(p, r);
    assert.match(r.cut.stderr, message);
  });
}

test("REQ-03: Core's recorded candidate is used and checked out when Beta has moved on", async (t) => {
  const p = project(t);
  const recorded = p.merged(1, 'feature/one');
  const newer = p.merged(2, 'feature/two');
  p.beta(newer);
  p.deployed(newer);
  const r = await job(p, { answer: () => cutTo(recorded) });
  assert.equal(r.facts.candidateSha, newer);
  assert.equal(r.values.CANDIDATE_SHA, recorded);
  assert.equal(r.checkedOut, recorded);
  assert.equal(r.open.status, 0, r.open.stderr);
  assert.deepEqual(p.releaseBranches(), [`release/${recorded} ${recorded}`]);
});

test("REQ-03: Core's recorded candidate is fetched when no branch holds it any more", async (t) => {
  const p = project(t);
  const recorded = p.merged(1, 'feature/one');
  p.beta(recorded);
  p.git('reset', '--quiet', '--hard', p.base);
  p.beta(p.merged(2, 'feature/two'));
  const r = await job(p, { answer: () => cutTo(recorded) });
  assert.equal(r.cut.status, 0, r.cut.stderr);
  assert.equal(r.checkedOut, recorded);
  assert.equal(r.open.status, 0, r.open.stderr);
  assert.deepEqual(p.releaseBranches(), [`release/${recorded} ${recorded}`]);
});

test('REQ-03: a second run of the job gives one branch and one pull request', async (t) => {
  const p = project(t);
  p.beta(p.merged(1, 'feature/one'));
  await job(p);
  const [branches, prs] = [p.releaseBranches(), p.prs()];
  const again = await job(p);
  assert.equal(again.open.status, 0, again.open.stderr);
  assert.equal(prs.length, 1);
  assert.deepEqual(p.releaseBranches(), branches);
  assert.deepEqual(p.prs(), prs);
});

test("REQ-03: a job stopped after Core's record finishes on the next run with the same candidate", async (t) => {
  const p = project(t);
  let recorded = null;
  const answer = (facts) => { recorded = recorded || facts.candidateSha; return cutTo(recorded); };
  const first = p.merged(1, 'feature/one');
  p.beta(first);
  await job(p, { answer, stopAfterCut: true });
  assert.deepEqual(p.releaseBranches(), []);
  p.beta(p.merged(2, 'feature/two'));
  const r = await job(p, { answer });
  assert.equal(r.open.status, 0, r.open.stderr);
  assert.deepEqual(p.releaseBranches(), [`release/${first} ${first}`]);
  assert.equal(p.prs().length, 1);
});

// --- Release in Vertair REQ-05: what the candidate contains ---

// Two released stories, three new ones of which one came as two subtasks, one
// pull request with no work item, and one story merged after the candidate.
// `prod` is a merge commit with the earlier candidate as its second parent.
function releasedProject(t) {
  const p = project(t);
  p.merged(1, 'feature/released-one');
  const earlier = p.merged(2, 'feature/released-two');
  const prod = p.git('commit-tree', `${earlier}^{tree}`, '-p', p.base, '-p', earlier, '-m', 'Release');
  p.branch('prod', prod);
  const shas = [
    p.merged(3, 'feature/new-one'), p.merged(4, 'feature/new-two'),
    p.merged(5, 'feature/new-three-subtask-a'), p.merged(6, 'feature/new-three-subtask-b'),
    p.merged(7, 'chore/no-work-item'),
  ];
  const pin = shas[4];
  p.beta(p.merged(8, 'feature/after-the-candidate'));
  p.deployed(pin);
  return { p, prod, pin, shas };
}

test('REQ-05: the range is what the candidate has and prod does not, oldest first', async (t) => {
  const { p, prod, pin, shas } = releasedProject(t);
  const r = await job(p);
  assert.equal(r.cut.status, 0, r.cut.stderr);
  assert.equal(r.facts.candidateSha, pin);
  assert.equal(r.facts.baseSha, prod);
  assert.deepEqual(r.facts.pullRequests, [
    { url: url(3), commit: shas[0], branch: 'feature/new-one', breaking: false },
    { url: url(4), commit: shas[1], branch: 'feature/new-two', breaking: false },
    { url: url(5), commit: shas[2], branch: 'feature/new-three-subtask-a', breaking: false },
    { url: url(6), commit: shas[3], branch: 'feature/new-three-subtask-b', breaking: false },
    { url: url(7), commit: shas[4], branch: 'chore/no-work-item', breaking: false },
  ]);
  assert.deepEqual(r.facts.commits, []);
});

test('REQ-05: a commit that no merged pull request into dev put there is listed by its id', async (t) => {
  const p = project(t);
  const direct = p.commit('pushed directly');
  const openOnly = p.commit('in an open pull request');
  p.pulls(openOnly, [{ number: 9, branch: 'feature/open', merged_at: null }]);
  const elsewhere = p.commit('merged into another branch');
  p.pulls(elsewhere, [{ number: 10, branch: 'dev', base: 'prod' }]);
  const both = p.commit('merged into prod and into dev');
  p.pulls(both, [{ number: 11, branch: 'dev', base: 'prod' }, { number: 12, branch: 'feature/twelve' }]);
  p.beta(both);
  const r = await job(p);
  assert.deepEqual(r.facts.commits, [direct, openOnly, elsewhere]);
  assert.deepEqual(r.facts.pullRequests, [{ url: url(12), commit: both, branch: 'feature/twelve', breaking: false }]);
});

test('REQ-05: a pull request that put several commits on dev is listed once, with the last', async (t) => {
  const p = project(t);
  p.merged(1, 'feature/one');
  const two = p.merged(2, 'feature/two');
  const last = p.merged(1, 'feature/one');
  p.beta(last);
  const r = await job(p);
  assert.deepEqual(r.facts.pullRequests.map((x) => [x.url, x.commit]), [[url(2), two], [url(1), last]]);
});

test('REQ-05: an empty range sends empty lists', async (t) => {
  const p = project(t);
  const r = await job(p, { answer: () => ({ decision: 'refused' }) });
  assert.equal(r.cut.status, 0, r.cut.stderr);
  assert.deepEqual(r.facts, {
    candidateSha: p.base, baseSha: p.base, pullRequests: [], commits: [],
    versionTags: [], declaredVersion: null, definitionOfDone: null,
  });
});

test('REQ-05: one lookup that fails fails the job, with no call to Core and no cut', async (t) => {
  const { p, shas } = releasedProject(t);
  p.flag(`unreadable-${shas[2]}`);
  const r = await job(p);
  assertNoCallAndNoCut(p, r);
  assert.match(r.cut.stderr, new RegExp(`could not look up the pull request of commit ${shas[2]}`));
});

for (const [name, text] of [['empty', ''], ['cut short', '[{"html_url":'], ['an object', '{}'], ['an error message', '{"message":"Not Found"}']]) {
  test(`REQ-05: a lookup answer that is ${name} fails the job, with no call to Core and no cut`, async (t) => {
    const { p, shas } = releasedProject(t);
    fs.writeFileSync(path.join(p.ghState, `pulls-${shas[2]}`), text);
    const r = await job(p);
    assertNoCallAndNoCut(p, r);
    assert.match(r.cut.stderr, new RegExp(`answer for commit ${shas[2]} is not a list`));
  });
}

test('REQ-05: a repository with no prod branch fails the job, with no call to Core', async (t) => {
  const p = project(t);
  p.originGit('update-ref', '-d', 'refs/heads/prod');
  assertNoCallAndNoCut(p, await job(p));
});

// --- Release in Vertair REQ-06: the facts of the version ---

test('REQ-06: a pull request is breaking when a line of its body starts with BREAKING CHANGE:', async (t) => {
  const p = project(t);
  const bodies = [
    ['BREAKING CHANGE: the API is gone', true],
    ['Summary\n\nBREAKING CHANGE: the API is gone\nMore', true],
    ['Summary\r\n\r\nBREAKING CHANGE: the API is gone\r\n', true],
    ['This is not a BREAKING CHANGE: at all', false],
    ['BREAKING CHANGE without its colon', false],
    ['', false],
    [null, false],
  ];
  let sha;
  bodies.forEach(([body], i) => {
    sha = p.commit(`#${i + 1}`);
    p.pulls(sha, [{ number: i + 1, branch: `feature/${i + 1}`, body }]);
  });
  p.beta(sha);
  const r = await job(p);
  assert.deepEqual(r.facts.pullRequests.map((x) => x.breaking), bodies.map((b) => b[1]));
});

test('REQ-06: every tag name of the repository is sent as it is', async (t) => {
  const p = project(t);
  for (const tag of ['v1.2.3', 'v1.10.0', 'nightly', 'desktop/v9']) p.git('tag', tag);
  p.git('tag', '-a', 'v2.0.0', '-m', 'annotated');
  p.git('push', '--quiet', '--tags', 'origin');
  p.beta(p.merged(1, 'feature/one'));
  const r = await job(p);
  assert.deepEqual([...r.facts.versionTags].sort(), ['desktop/v9', 'nightly', 'v1.10.0', 'v1.2.3', 'v2.0.0']);
});

for (const [name, files, declared] of [
  ['a desktop project sends the version of its package.json', { workflow: true, pkg: '{"version":"4.5.6"}' }, '4.5.6'],
  ['a declared version that is no version number is sent as it is', { workflow: true, pkg: '{"version":"next"}' }, 'next'],
  ['a web project declares no version', { workflow: false, pkg: '{"version":"4.5.6"}' }, null],
  ['a desktop project with no package.json declares no version', { workflow: true }, null],
  ['a desktop project whose package.json has no version declares none', { workflow: true, pkg: '{}' }, null],
  ['a desktop project whose package.json is not JSON declares no version', { workflow: true, pkg: '{' }, null],
]) {
  test(`REQ-06: ${name}`, async (t) => {
    const p = project(t);
    p.beta(p.merged(1, 'feature/one', {
      files: {
        ...(files.workflow && { '.github/workflows/build-desktop.yml': 'on: workflow_dispatch\n' }),
        ...(files.pkg && { 'package.json': files.pkg }),
      },
    }));
    const r = await job(p);
    assert.equal(r.cut.status, 0, r.cut.stderr);
    assert.equal(r.facts.declaredVersion, declared);
  });
}

test('REQ-06: the declared version is the one of the pinned commit', async (t) => {
  const p = project(t);
  const files = (version) => ({ '.github/workflows/build-desktop.yml': 'on: push\n', 'package.json': JSON.stringify({ version }) });
  const pin = p.merged(1, 'feature/one', { files: files('1.0.0') });
  p.beta(p.merged(2, 'feature/two', { files: files('2.0.0') }));
  p.deployed(pin);
  assert.equal((await job(p)).facts.declaredVersion, '1.0.0');
});

// --- Verification Report REQ-01: the definition of done ---

test('Verification Report REQ-01: the text of the definition of done at the candidate is sent whole', async (t) => {
  const p = project(t);
  const text = '# Done\n\n- "Quotes", \'single\', `ticks`, $(touch /tmp/no) and ${HOME}\n- a \\ backslash, é and an end with two line breaks\n\n';
  const pin = p.merged(1, 'feature/one', { files: { [DEFINITION_OF_DONE]: text } });
  p.beta(p.merged(2, 'feature/two', { files: { [DEFINITION_OF_DONE]: 'newer' } }));
  p.deployed(pin);
  const r = await job(p);
  assert.equal(r.cut.status, 0, r.cut.stderr);
  assert.equal(r.facts.definitionOfDone, text);
});

test('Verification Report REQ-01: a project with no definition of done sends null, and one with an empty file sends empty text', async (t) => {
  const p = project(t);
  p.beta(p.merged(1, 'feature/one'));
  assert.equal((await job(p, { answer: () => ({ decision: 'refused' }) })).facts.definitionOfDone, null);
  p.beta(p.merged(2, 'feature/two', { files: { [DEFINITION_OF_DONE]: '' } }));
  assert.equal((await job(p, { answer: () => ({ decision: 'refused' }) })).facts.definitionOfDone, '');
});

test('Verification Report REQ-01: a definition of done that cannot be read fails the job before the cut', async (t) => {
  const p = project(t);
  p.beta(p.merged(1, 'feature/one', { files: { [DEFINITION_OF_DONE]: 'All tests pass.\n' } }));
  p.checkout();
  // The commit names the file, and the clone has lost its content.
  const blob = p.git('rev-parse', `HEAD:${DEFINITION_OF_DONE}`);
  const c = await core(p);
  try {
    for (const pack of fs.readdirSync(path.join(p.clone, '.git/objects/pack'))) {
      if (!pack.endsWith('.pack')) continue;
      const moved = path.join(p.root, pack);
      fs.renameSync(path.join(p.clone, '.git/objects/pack', pack), moved);
      spawnSync('git', ['unpack-objects', '-q'], { cwd: p.clone, env: p.env, input: fs.readFileSync(moved) });
    }
    const object = path.join(p.clone, '.git/objects', blob.slice(0, 2), blob.slice(2));
    assert.ok(fs.existsSync(object), 'the fixture did not find the content to remove');
    fs.rmSync(object);
    const cut = await run(p, ['cut', RELEASE], { WORKITEM_SERVICE_URL: c.url });
    assertNoCallAndNoCut(p, { cut, open: null, requests: c.requests });
    assert.match(cut.stderr, /could not read docs\/release-definition-of-done\.md/);
  } finally {
    await c.close();
  }
});

for (const [name, make] of [
  ['a folder', (file) => { fs.mkdirSync(file, { recursive: true }); fs.writeFileSync(path.join(file, 'x'), 'x'); }],
  ['a symbolic link', (file) => { fs.mkdirSync(path.dirname(file)); fs.symlinkSync('../README.md', file); }],
]) {
  test(`Verification Report REQ-01: a definition of done that is ${name} fails the job before the cut`, async (t) => {
    const p = project(t);
    make(path.join(p.seed, DEFINITION_OF_DONE));
    p.beta(p.merged(1, 'feature/one'));
    const r = await job(p);
    assertNoCallAndNoCut(p, r);
    assert.match(r.cut.stderr, /is not a regular file/);
  });
}

test('REQ-05: a branch name with quotes and shell characters stays text', async (t) => {
  const p = project(t);
  const marker = path.join(p.root, 'ran');
  const branch = `feature/"it's"-$(touch\${IFS}${marker})-\`id\`-;&|`;
  p.beta(p.merged(1, branch));
  const r = await job(p);
  assert.equal(r.cut.status, 0, r.cut.stderr);
  assert.equal(r.facts.pullRequests[0].branch, branch);
  assert.equal(fs.existsSync(marker), false);
});

// --- Release in Vertair REQ-11: one release holds one candidate's branch ---

test('REQ-11: a pull request that the code host refuses to create fails the job', async (t) => {
  const p = project(t);
  p.beta(p.merged(1, 'feature/one'));
  p.flag('create-refused');
  const r = await job(p);
  assert.notEqual(r.open.status, 0);
  assert.match(r.open.stderr, /there is no open pull request from it into prod/);
  // The next run, with the code host well again, finishes the cut.
  p.unflag('create-refused');
  const again = await job(p);
  assert.equal(again.open.status, 0, again.open.stderr);
  assert.equal(p.prs().length, 1);
});

test('REQ-11: open pull requests that cannot be listed fail the job, and none is created', async (t) => {
  const p = project(t);
  p.beta(p.merged(1, 'feature/one'));
  p.flag('list-fails');
  const r = await job(p);
  assert.notEqual(r.open.status, 0);
  assert.match(r.open.stderr, /could not list the open pull requests/);
  assert.deepEqual(p.prs(), []);
});

test("REQ-11: this release's open pull request is used, and none is created", async (t) => {
  const p = project(t);
  p.beta(p.merged(1, 'feature/one'));
  await job(p);
  const before = p.ghCalls().length;
  const r = await job(p);
  assert.equal(r.open.status, 0, r.open.stderr);
  assert.ok(!p.ghCalls().slice(before).some((c) => c.startsWith('pr create')));
});

test("REQ-11: a candidate that another release holds fails the job, and changes nothing of that release", async (t) => {
  const p = project(t);
  p.beta(p.merged(1, 'feature/one'));
  await job(p, { release: OTHER_RELEASE });
  const [branches, prs] = [p.releaseBranches(), p.prs()];
  const r = await job(p);
  assert.notEqual(r.open.status, 0);
  assert.match(r.open.stderr, new RegExp(`#1 belongs to another release: Release ${OTHER_RELEASE}: `));
  assert.deepEqual(p.releaseBranches(), branches);
  assert.deepEqual(p.prs(), prs);
});

test('REQ-11: a second release can cut the same candidate once the first is cancelled and torn down', async (t) => {
  const p = project(t);
  const pin = p.merged(1, 'feature/one');
  p.beta(pin);
  await job(p, { release: OTHER_RELEASE });
  // What close-release-pr.sh leaves behind.
  p.setPrs(p.prs().map((pr) => ({ ...pr, state: 'CLOSED' })));
  p.originGit('update-ref', '-d', `refs/heads/release/${pin}`);
  const r = await job(p);
  assert.equal(r.open.status, 0, r.open.stderr);
  assert.deepEqual(p.releaseBranches(), [`release/${pin} ${pin}`]);
  assert.deepEqual(p.prs().filter((pr) => pr.state === 'OPEN').map((pr) => pr.title), [`Release ${RELEASE}: release/${pin}`]);
});

test('REQ-11: a pull request whose head is not the candidate fails the job', async (t) => {
  const p = project(t);
  p.beta(p.merged(1, 'feature/one'));
  await job(p);
  p.setPrs(p.prs().map((pr) => ({ ...pr, headRefOid: p.base })));
  const r = await job(p);
  assert.notEqual(r.open.status, 0);
  assert.match(r.open.stderr, new RegExp(`the head of its pull request #1 is ${p.base}`));
});

test('REQ-11: a release branch that someone pushed to is not overwritten, and the job fails', async (t) => {
  const p = project(t);
  const pin = p.merged(1, 'feature/one');
  p.beta(pin);
  const pushed = p.commit('pushed to the release branch');
  p.branch(`release/${pin}`, pushed);
  const r = await job(p);
  assert.notEqual(r.open.status, 0);
  assert.deepEqual(p.releaseBranches(), [`release/${pin} ${pushed}`]);
  assert.deepEqual(p.prs(), []);
});

test("REQ-11: a fork's pull request from a branch of the same name is not this release's", async (t) => {
  const p = project(t);
  const pin = p.merged(1, 'feature/one');
  p.beta(pin);
  p.setPrs([{
    number: 1, state: 'OPEN', title: 'Release of a fork', headRefName: `release/${pin}`,
    baseRefName: 'prod', headRefOid: p.base, isCrossRepository: true,
  }]);
  const r = await job(p);
  assert.equal(r.open.status, 0, r.open.stderr);
  assert.equal(p.prs().filter((pr) => !pr.isCrossRepository).length, 1);
});
