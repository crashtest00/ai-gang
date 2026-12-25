'use strict';

/**
 * Repository Hygiene REQ-04: a commit pushed to the branch of a merged pull
 * request is reported, by the integration build that finds the branch moved and
 * by a build of the branch itself.
 *
 * The real scripts/merged-branches.sh runs with real `git` against a local bare
 * repository. The build's half is taken verbatim from setup/Jenkinsfile.template
 * (Groovy un-escapes `\\`) and executed under `sh -xe`, as Jenkins runs it. `gh`
 * is a stub that answers from a table of pull requests, two to a page. `node` is
 * a stub that takes the message the script publishes, passes it through the real
 * a2a-validate.js, and records it.
 *
 * What cannot be proved without Jenkins and GitHub: that Jenkins evaluates the
 * `when` expression as written, and that GitHub filters its list by `head`. Core
 * makes one comment of the messages that several builds send for one commit
 * (services/core/tests/test_late_push.py).
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPTS_DIR = path.join(ROOT, 'jenkins', 'scripts');
const VALIDATE = path.join(ROOT, 'setup', 'commons', 'tools', 'a2a-validate.js');
const TEMPLATE = fs.readFileSync(path.join(ROOT, 'setup', 'Jenkinsfile.template'), 'utf8');
const STAGE = 'Report a late push';
const REPO = 'example/app';
const PROJECT = 'app';
const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

// ---- The template's own text ------------------------------------------------

function stageText(name) {
  const at = TEMPLATE.indexOf(`stage('${name}')`);
  assert.notEqual(at, -1, `stage ${name} exists`);
  return TEMPLATE.slice(at, TEMPLATE.indexOf("\n    stage('", at)).replace(/^\s*\/\/.*$/gm, '');
}

function scriptContaining(marker) {
  const at = TEMPLATE.indexOf(marker);
  assert.notEqual(at, -1, `the template must still contain ${marker}`);
  return TEMPLATE.slice(TEMPLATE.lastIndexOf("'''", at) + 3, TEMPLATE.indexOf("'''", at)).replace(/\\\\/g, '\\');
}

const LOOKUP = scriptContaining('for sha in $(git rev-list');
const DELETE_STEP = scriptContaining('merged-branches.sh delete');
const REPORT_STAGE = stageText(STAGE);
const REPORT_STEP = scriptContaining('merged-branches.sh report');

// The kind Resolve gives a build, by the template's own conditions, and then
// the stage's. Groovy's `==~` matches the whole string.
function stageRuns(env) {
  const kinds = [...stageText('Resolve').matchAll(
    /(?:if \((env\.[^\n]*)\) \{|\} else \{)\s*env\.PIPELINE_KIND = '(\w+)'/g)];
  assert.deepEqual(kinds.map(m => m[2]), ['pr', 'dev', 'other'], 'Resolve gives a build one of three kinds');
  const [, , kind] = kinds.find(m => !m[1] || new Function('env', `return (${m[1]})`)(env));
  const when = REPORT_STAGE.match(/when \{ expression \{ (.*) && env\.BRANCH_NAME ==~ \/(.*)\/ \} \}\n/);
  assert.ok(when, 'the stage tests the kind and the branch name');
  return new Function('env', `return (${when[1]})`)({ ...env, PIPELINE_KIND: kind }) &&
    new RegExp(`^(?:${when[2]})$`).test(env.BRANCH_NAME);
}

// ---- A repository, its pull requests, and a build ---------------------------

const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

class Fixture {
  constructor() {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'late-push-'));
    dirs.push(this.dir);
    this.origin = path.join(this.dir, 'origin.git');
    this.seed = path.join(this.dir, 'seed');
    this.work = path.join(this.dir, 'work');
    this.bin = path.join(this.dir, 'bin');
    this.prs = [];
    this.count = 0;
    fs.mkdirSync(this.bin);
    this.savePrs();
    this.git(this.dir, 'init', '-q', '--bare', '-b', 'dev', this.origin);
    this.git(this.dir, 'init', '-q', '-b', 'dev', this.seed);
    this.git(this.seed, 'remote', 'add', 'origin', this.origin);
    this.base = this.commit('base');
    this.git(this.seed, 'push', '-q', 'origin', 'dev');
    this.git(this.dir, 'clone', '-q', '--single-branch', '--branch', 'dev', this.origin, this.work);
    this.stub('gh', `echo "$2" >> "${this.dir}/requests"
[[ -e "${this.dir}/gh-fails" ]] && exit 1
case $2 in
  */commits/*)
    sha=\${2#*/commits/}; [[ $3 == --jq ]] || exit 1
    exec jq -r --arg sha "\${sha%/pulls}" "[.[] | select(.merge_commit_sha == \\$sha)] | $4" "${this.dir}/prs.json" ;;
  *) # A list, two to a page, as gh prints several pages.
    [[ $3 == --paginate ]] || exit 1
    jq -c '_nwise(2)' "${this.dir}/prs.json"
    [[ ! -e "${this.dir}/gh-fails-later" ]] ;;
esac`);
    this.stub('node', `[[ $1 == /agent-docs/commons/tools/gateway-publish.js && $3 == - ]] || exit 2
[[ -e "${this.dir}/publish-fails" ]] && exit 1
message=$(cat)
"${process.execPath}" -e 'require(process.argv[1]).validateGatewayPayload(JSON.parse(process.argv[2]))' "${VALIDATE}" "$message" || exit 1
jq -nc --arg project "$2" --argjson payload "$message" '{$project,$payload}' >> "${this.dir}/published"`);
  }

  stub(name, body) {
    fs.writeFileSync(path.join(this.bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }

  flag(name, on = true) {
    if (on) fs.writeFileSync(path.join(this.dir, name), '');
    else fs.rmSync(path.join(this.dir, name));
  }

  git(cwd, ...args) {
    return execFileSync(REAL_GIT, args, {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...GIT_ENV, HOME: this.dir },
    }).trim();
  }

  commit(message) {
    this.git(this.seed, 'commit', '-q', '--allow-empty', '-m', `${message} ${++this.count}`);
    return this.git(this.seed, 'rev-parse', 'HEAD');
  }

  // Pushes one new commit to `branch`, creating the branch if need be.
  push(branch, from = this.base) {
    this.git(this.seed, 'checkout', '-q', '--detach', from);
    const sha = this.commit(`work on ${branch}`);
    this.git(this.seed, 'push', '-q', '--force', 'origin', `${sha}:refs/heads/${branch}`);
    return sha;
  }

  savePrs() {
    fs.writeFileSync(path.join(this.dir, 'prs.json'), JSON.stringify(this.prs));
  }

  // A pull request of `branch` as the source lists it, newest first.
  pr(branch, head, { state = 'closed', merged_at = null, base = 'dev', repo = REPO, sha = null } = {}) {
    const number = this.prs.length + 1;
    const url = `https://github.com/${REPO}/pull/${number}`;
    this.prs.unshift({
      html_url: url, number, state, merged_at, merge_commit_sha: sha,
      head: { ref: branch, sha: head, repo: repo && { full_name: repo } },
      base: { ref: base, repo: { full_name: REPO } },
    });
    this.savePrs();
    return url;
  }

  // A pull request that merged into `dev` (or another base), with its commit.
  merge(branch, head, options = {}) {
    this.git(this.seed, 'checkout', '-q', 'dev');
    const sha = this.commit(`merge ${branch}`);
    this.git(this.seed, 'push', '-q', 'origin', 'dev');
    this.git(this.work, 'pull', '-q');
    const merged_at = new Date(Date.UTC(2026, 11, 25, 0, this.count)).toISOString();
    return this.pr(branch, head, { merged_at, sha, ...options });
  }

  head(branch) {
    const run = spawnSync(REAL_GIT, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], { cwd: this.origin, encoding: 'utf8' });
    return run.status === 0 ? run.stdout.trim() : null;
  }

  sh(script, env = {}, scripts = SCRIPTS_DIR) {
    const file = path.join(this.dir, 'step.sh');
    fs.writeFileSync(file, script.split('/opt/vertair/jenkins/scripts').join(scripts));
    const run = spawnSync('sh', ['-xe', file], {
      cwd: this.work, encoding: 'utf8',
      env: { PATH: `${this.bin}:${process.env.PATH}`, HOME: this.dir, ...GIT_ENV, PROJECT_NAME: PROJECT, ...env },
    });
    const output = `${run.stdout}\n${run.stderr.split('\n').filter(line => !line.startsWith('+')).join('\n')}`;
    assert.equal(run.status, 0, `the build goes on: ${output}`);
    return { output, warnings: output.match(/^WARN: .*$/gm) || [] };
  }

  integrationBuild() {
    this.sh(LOOKUP, { DEPLOYED_BASE: this.base, PROMOTE_SHA: this.git(this.work, 'rev-parse', 'HEAD') });
    return this.sh(DELETE_STEP);
  }

  branchBuild(branch, step = REPORT_STEP, scripts = SCRIPTS_DIR) {
    assert.ok(stageRuns({ BRANCH_NAME: branch }), `a build of ${branch} runs the stage`);
    return this.sh(step, { BRANCH_NAME: branch }, scripts);
  }

  lines(name) {
    const file = path.join(this.dir, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
  }

  published() { return this.lines('published').map(line => JSON.parse(line)); }
}

const message = (pull_request, branch, head_commit) =>
  ({ project: PROJECT, payload: { type: 'late_branch_push', pull_request, branch, head_commit } });

// ---- The two moments --------------------------------------------------------

test('a push before the deletion is reported by the integration build, and the branch stays', () => {
  const fx = new Fixture();
  const merged = fx.push('feature/a');
  const url = fx.merge('feature/a', merged);
  const late = fx.push('feature/a', merged);
  const run = fx.integrationBuild();
  assert.deepEqual(fx.published(), [message(url, 'feature/a', late)], run.output);
  assert.equal(fx.head('feature/a'), late);
});

test('a push that creates a deleted branch again is reported by the build of that branch, and the branch stays', () => {
  const fx = new Fixture();
  const merged = fx.push('feature/a');
  const url = fx.merge('feature/a', merged);
  fx.integrationBuild();
  assert.equal(fx.head('feature/a'), null, 'the branch was deleted');
  assert.deepEqual(fx.published(), [], 'and there was nothing to report');

  const late = fx.push('feature/a', merged);
  const run = fx.branchBuild('feature/a');
  assert.deepEqual(fx.published(), [message(url, 'feature/a', late)], run.output);
  assert.deepEqual(run.warnings, []);
  assert.equal(fx.head('feature/a'), late);
});

test('both moments and repeated builds send the same message for one commit, and another for a second commit', () => {
  const fx = new Fixture();
  const merged = fx.push('feature/a');
  const url = fx.merge('feature/a', merged);
  const late = fx.push('feature/a', merged);
  for (let i = 0; i < 3; i++) fx.integrationBuild();
  for (let i = 0; i < 2; i++) fx.branchBuild('feature/a');
  assert.deepEqual(fx.published(), Array(5).fill(message(url, 'feature/a', late)));
  const second = fx.push('feature/a', late);
  fx.branchBuild('feature/a');
  assert.deepEqual(fx.published()[5], message(url, 'feature/a', second));
});

// ---- When there is no report ------------------------------------------------

// Each case through both moments. `more` adds pull requests, given the merged
// head and the branch's present head.
function silent(name, more, { base, repo, reason }) {
  test(name, () => {
    const fx = new Fixture();
    const merged = fx.push('feature/a');
    fx.merge('feature/a', merged, { base, repo });
    const late = fx.push('feature/a', merged);
    more(fx, merged, late);
    for (const run of [fx.integrationBuild(), fx.branchBuild('feature/a')]) {
      assert.deepEqual(fx.published(), [], run.output);
      if (run.output.includes('is not reported')) assert.match(run.output, reason);
    }
    assert.match(fx.branchBuild('feature/a').output, reason);
    assert.equal(fx.head('feature/a'), late);
  });
}

silent('an open pull request into dev that uses the branch carries the work',
  (fx, merged, late) => fx.pr('feature/a', late, { state: 'open' }), { reason: /an open pull request uses it/ });
silent('so does an open pull request into another base',
  (fx, merged, late) => fx.pr('feature/a', late, { state: 'open', base: 'feature/parent' }), { reason: /an open pull request uses it/ });
silent('a head that another pull request from the branch merged at is merged work',
  (fx, merged, late) => { fx.pr('feature/a', late, { merged_at: '2026-12-24T00:00:00Z' }); }, { reason: /that commit is merged/ });
silent('a pull request that merged only into prod does not count',
  () => {}, { base: 'prod', reason: /no pull request from it has merged into dev/ });
silent('a fork\'s branch of the same name does not count',
  () => {}, { repo: 'someone/app', reason: /no pull request from it has merged into dev/ });
silent('nor does one of a fork that was deleted',
  () => {}, { repo: null, reason: /no pull request from it has merged into dev/ });

test('a merged branch whose head is the merged head reports nothing from its own build', () => {
  const fx = new Fixture();
  fx.merge('feature/a', fx.push('feature/a'));
  const run = fx.branchBuild('feature/a');
  assert.deepEqual(fx.published(), []);
  assert.deepEqual(run.warnings, []);
  assert.match(run.output, /that commit is merged/);
});

test('a branch that never had a pull request, or only one closed without merging, reports nothing', () => {
  const fx = new Fixture();
  const head = fx.push('feature/a');
  fx.branchBuild('feature/a');
  fx.pr('feature/a', head);
  fx.push('feature/a', head);
  fx.branchBuild('feature/a');
  assert.deepEqual(fx.published(), []);
});

test('an open or a merged pull request of another branch changes nothing', () => {
  const fx = new Fixture();
  const merged = fx.push('feature/a');
  const url = fx.merge('feature/a', merged);
  const late = fx.push('feature/a', merged);
  fx.pr('feature/a2', late, { state: 'open' });
  fx.pr('feature/a', late, { state: 'open', repo: 'someone/app' });
  fx.merge('feature/a2', late);
  fx.branchBuild('feature/a');
  assert.deepEqual(fx.published(), [message(url, 'feature/a', late)]);
});

test('only a build of a feature/, bugfix/ or chore/ branch runs the stage', () => {
  for (const BRANCH_NAME of ['feature/a', 'bugfix/a', 'chore/a/b']) assert.equal(stageRuns({ BRANCH_NAME }), true, BRANCH_NAME);
  for (const BRANCH_NAME of [`release/${'a'.repeat(40)}`, 'dev', 'beta', 'prod', 'hotfix/a', 'my-feature/a']) {
    assert.equal(stageRuns({ BRANCH_NAME }), false, BRANCH_NAME);
  }
  assert.equal(stageRuns({ CHANGE_ID: '7', CHANGE_BRANCH: 'feature/a', CHANGE_TARGET: 'dev', BRANCH_NAME: 'PR-7' }), false);
  assert.equal(TEMPLATE.split('merged-branches.sh report').length - 1, 1, 'and no other place calls the report');
});

test('the script makes the name test itself, before any request', () => {
  const fx = new Fixture();
  const release = `release/${'a'.repeat(40)}`;
  for (const branch of [release, 'my-feature/a', '', 'feature/a:refs/heads/dev']) {
    if (branch === release || branch === 'my-feature/a') {
      fx.merge(branch, fx.push(branch));
      fx.push(branch);
    }
    fx.sh(REPORT_STEP, { BRANCH_NAME: branch });
  }
  assert.deepEqual(fx.lines('requests'), []);
  assert.deepEqual(fx.published(), []);
});

test('a branch that is gone by the time its build runs reports nothing', () => {
  const fx = new Fixture();
  fx.merge('feature/a', fx.base);
  assert.deepEqual(fx.branchBuild('feature/a').warnings, []);
  assert.deepEqual(fx.published(), []);
});

// ---- Several pull requests from one branch ------------------------------------

test('two pull requests in one range delete the branch at the second head and report nothing, and a later push names the second', () => {
  const fx = new Fixture();
  const first = fx.push('feature/a');
  fx.merge('feature/a', first);
  const second = fx.push('feature/a', first);
  const url = fx.merge('feature/a', second);
  fx.integrationBuild();
  assert.equal(fx.head('feature/a'), null);
  assert.deepEqual(fx.published(), []);

  const late = fx.push('feature/a', second);
  fx.branchBuild('feature/a');
  assert.deepEqual(fx.published(), [message(url, 'feature/a', late)]);
});

test('a push after two merges and before the deletion gives one message, which names the one that merged last', () => {
  const fx = new Fixture();
  const first = fx.push('feature/a');
  const second = fx.push('feature/a', first);
  // The higher number merged first, so the order of the list does not decide.
  const url = fx.merge('feature/a', second, { merged_at: '2026-12-26T00:00:00Z' });
  fx.merge('feature/a', first);
  const late = fx.push('feature/a', second);
  fx.integrationBuild();
  assert.deepEqual(fx.published(), [message(url, 'feature/a', late)]);
});

test('every page is read, for every state, with the branch name encoded', () => {
  const fx = new Fixture();
  const branch = 'feature/a&state=open#50%+é';
  const merged = fx.push(branch);
  const url = fx.merge(branch, merged);
  // The oldest pull request is on the last page.
  for (let i = 0; i < 4; i++) fx.pr(branch, merged);
  const late = fx.push(branch, merged);
  fx.branchBuild(branch);
  assert.deepEqual(fx.published(), [message(url, branch, late)]);
  assert.deepEqual(fx.lines('requests'),
    ['repos/{owner}/{repo}/pulls?state=all&per_page=100&head={owner}:feature%2Fa%26state%3Dopen%2350%25%2B%C3%A9']);
});

// ---- A failure is a warning, never the build's result -------------------------

function lateBranch() {
  const fx = new Fixture();
  const merged = fx.push('feature/a');
  fx.url = fx.merge('feature/a', merged);
  fx.late = fx.push('feature/a', merged);
  return fx;
}

test('a failed lookup, also on a later page, reports nothing and does not fail the build', () => {
  const fx = lateBranch();
  fx.sh(LOOKUP, { DEPLOYED_BASE: fx.base, PROMOTE_SHA: fx.git(fx.work, 'rev-parse', 'HEAD') });
  const list = fs.readFileSync(path.join(fx.work, '.merged-branches'));
  for (const failure of ['gh-fails', 'gh-fails-later']) {
    fx.flag(failure);
    fs.writeFileSync(path.join(fx.work, '.merged-branches'), list);
    const kept = fx.sh(DELETE_STEP).warnings;
    assert.equal(kept.length, 2, kept.join('\n'));
    assert.match(kept[1], /feature\/a .*lookup failed/);
    const own = fx.branchBuild('feature/a').warnings;
    assert.equal(own.length, 1, own.join('\n'));
    assert.match(own[0], /feature\/a .*lookup failed/);
    fx.flag(failure, false);
  }
  assert.deepEqual(fx.published(), []);
  fx.branchBuild('feature/a');
  assert.deepEqual(fx.published(), [message(fx.url, 'feature/a', fx.late)], 'control: the next build reports it');
});

test('a failed publish, a silent remote, a missing script and a hang are each one warning', () => {
  const fx = lateBranch();
  fx.flag('publish-fails');
  let { warnings } = fx.branchBuild('feature/a');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /was not published/);
  fx.flag('publish-fails', false);

  ({ warnings } = fx.branchBuild('feature/a', REPORT_STEP, path.join(fx.dir, 'nowhere')));
  assert.equal(warnings.length, 1);

  fx.stub('gh', 'exec sleep 60');
  const short = REPORT_STEP.replace('timeout -k 10 300 ', 'timeout -k 1 2 ');
  assert.notEqual(short, REPORT_STEP, 'the step limits its own time');
  const started = Date.now();
  ({ warnings } = fx.branchBuild('feature/a', short));
  assert.equal(warnings.length, 1);
  assert.ok(Date.now() - started < 50_000, 'the hanging lookup was stopped');

  fx.git(fx.work, 'remote', 'set-url', 'origin', path.join(fx.dir, 'missing.git'));
  ({ warnings } = fx.branchBuild('feature/a'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /did not answer/);
  assert.deepEqual(fx.published(), []);
});

test('the stage stands before Install, leaves CURRENT_STAGE and the result alone, and can read a private repository', () => {
  const stages = [...TEMPLATE.matchAll(/^ {4}stage\('([^']+)'\)/gm)].map(m => m[1]);
  assert.ok(stages.indexOf(STAGE) > stages.indexOf('Resolve') && stages.indexOf(STAGE) < stages.indexOf('Install'));
  assert.doesNotMatch(REPORT_STAGE, /CURRENT_STAGE|currentBuild|error\(|unstable\(|catchError|timeout\(/);
  assert.match(REPORT_STAGE, /withCredentials\(\[gitUsernamePassword\(credentialsId: 'github-token', gitToolName: 'Default'\)\]\)/);
});
