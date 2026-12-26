'use strict';

/**
 * Repository Hygiene REQ-01 to REQ-03: the integration build deletes the
 * branches of merged pull requests, and never a commit pushed after the merge.
 * The report of such a commit (REQ-04) is tested in late-push.test.js.
 *
 * The real scripts/merged-branches.sh runs with real `git` against a local bare
 * repository that stands in for origin. The build's half is taken verbatim from
 * setup/Jenkinsfile.template (Groovy un-escapes `\\`) and executed under
 * `sh -xe`, as Jenkins runs it, with /opt/vertair/jenkins/scripts repointed at
 * this checkout. `gh` is a stub that applies the filter the build asks for to
 * the pull requests of a table, in the shape the source's API gives them. `git`
 * is a wrapper that logs each call and passes it on.
 *
 * S1 to S14 are the safety checks of the build brief's §4.
 *
 * What cannot be proved without Jenkins and GitHub: that Jenkins evaluates the
 * `when` expression and the `sh` steps as written, and that GitHub honours the
 * lease of a delete as `git receive-pack` does.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPTS_DIR = path.join(ROOT, 'jenkins', 'scripts');
const SCRIPT = path.join(SCRIPTS_DIR, 'merged-branches.sh');
const TEMPLATE = fs.readFileSync(path.join(ROOT, 'setup', 'Jenkinsfile.template'), 'utf8');
const STAGE = 'Delete merged branches';
const RELEASE = `release/${'a'.repeat(40)}`;
const REPO = 'example/app';
const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

// ---- The template's own text ------------------------------------------------

function scriptContaining(marker, source = TEMPLATE) {
  const at = source.indexOf(marker);
  assert.notEqual(at, -1, `the template must still contain ${marker}`);
  const open = source.lastIndexOf("'''", at);
  const end = source.indexOf("'''", at);
  assert.ok(open !== -1 && end !== -1 && open < at && at < end, `${marker} must sit inside a ''' script`);
  return source.slice(open + 3, end).replace(/\\\\/g, '\\');
}

// The text of one stage, up to the next one, without its comments.
function stageText(name) {
  const at = TEMPLATE.indexOf(`stage('${name}')`);
  assert.notEqual(at, -1, `stage ${name} exists`);
  const next = TEMPLATE.indexOf("\n    stage('", at);
  return TEMPLATE.slice(at, next === -1 ? undefined : next).replace(/^\s*\/\/.*$/gm, '');
}

const LOOKUP = scriptContaining('for sha in $(git rev-list');
const DELETE_STAGE = stageText(STAGE);
const DELETE_STEP = scriptContaining('merged-branches.sh delete', DELETE_STAGE);

// The kind Resolve gives a build, by the template's own conditions. They, and
// the stage's condition, read the same in Groovy and in JavaScript.
function pipelineKind(env) {
  const resolve = stageText('Resolve');
  const kinds = [...resolve.matchAll(
    /(?:if \((env\.[^\n]*)\) \{|\} else \{)\s*env\.PIPELINE_KIND = '(\w+)'/g)];
  assert.deepEqual(kinds.map(m => m[2]), ['pr', 'dev', 'other'], 'Resolve gives a build one of three kinds');
  const hit = kinds.find(m => !m[1] || new Function('env', `return (${m[1]})`)(env));
  return hit[2];
}

function stageRuns(env) {
  const when = DELETE_STAGE.match(/when \{ expression \{ ([^\n]*) \} \}\n/);
  assert.ok(when, 'the stage has a one-line condition');
  return Boolean(new Function('env', `return (${when[1]})`)({ ...env, PIPELINE_KIND: pipelineKind(env) }));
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
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merged-branches-'));
    dirs.push(this.dir);
    this.origin = path.join(this.dir, 'origin.git');
    this.seed = path.join(this.dir, 'seed');
    this.work = path.join(this.dir, 'work');
    this.bin = path.join(this.dir, 'bin');
    this.calls = path.join(this.dir, 'git-calls');
    this.prs = {};
    this.count = 0;
    fs.mkdirSync(this.bin);
    fs.writeFileSync(this.calls, '');
    this.git(this.dir, 'init', '-q', '--bare', '-b', 'dev', this.origin);
    this.git(this.dir, 'init', '-q', '-b', 'dev', this.seed);
    this.git(this.seed, 'remote', 'add', 'origin', this.origin);
    this.base = this.commit('base');
    this.git(this.seed, 'push', '-q', 'origin', 'dev');
    // Multibranch checks out its own branch only, as here, so the build's
    // clone never holds the merged heads.
    this.git(this.dir, 'clone', '-q', '--single-branch', '--branch', 'dev', this.origin, this.work);
    this.wrapGit('');
    fs.writeFileSync(path.join(this.bin, 'gh'), `#!/usr/bin/env bash
[[ -e "${this.dir}/gh-fails" ]] && exit 1
# The late-push report asks for all pull requests of a branch (late-push.test.js).
[[ $2 == */pulls\?* && $3 == --paginate ]] && exec jq -s 'add // []' "${this.dir}"/prs/*.json
sha=\${2#*/commits/}; sha=\${sha%/pulls}
file="${this.dir}/prs/$sha.json"
[[ -e "$file" ]] || { echo '[]' > "${this.dir}/none.json"; file="${this.dir}/none.json"; }
[[ "$3" == --jq ]] || exit 1
jq -r "$4" < "$file"
`, { mode: 0o755 });
    fs.mkdirSync(path.join(this.dir, 'prs'));
    fs.writeFileSync(path.join(this.dir, 'prs', 'none.json'), '[]');
    // Stands in for the publish of a report, which reaches no stream here.
    fs.writeFileSync(path.join(this.bin, 'node'), '#!/bin/sh\nexec cat > /dev/null\n', { mode: 0o755 });
  }

  git(cwd, ...args) {
    return execFileSync(REAL_GIT, args, {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...GIT_ENV, HOME: this.dir },
    }).trim();
  }

  // `git` as the build sees it: logged, then `before` (shell), then the real one.
  wrapGit(before) {
    fs.writeFileSync(path.join(this.bin, 'git'),
      `#!/usr/bin/env bash\necho "git $*" >> "${this.calls}"\n${before}\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  }

  commit(message) {
    this.git(this.seed, 'commit', '-q', '--allow-empty', '-m', `${message} ${++this.count}`);
    return this.git(this.seed, 'rev-parse', 'HEAD');
  }

  // Puts `branch` on origin with `commits` new commits, and returns them.
  branch(branch, commits = 1, from = this.base) {
    this.git(this.seed, 'checkout', '-q', '--detach', from);
    const made = [];
    for (let i = 0; i < commits; i++) made.push(this.commit(`work on ${branch}`));
    if (made.length) this.move(branch, made[made.length - 1]);
    return made;
  }

  move(branch, sha) {
    this.git(this.seed, 'push', '-q', '--force', 'origin', `${sha}:refs/heads/${branch}`);
  }

  // One squash commit on dev for a pull request of `branch`, and the answer the
  // source gives when it is asked for that commit's pull requests.
  merge(branch, head, { base = 'dev', merged = true, repo = REPO, number = 100 + this.count } = {}) {
    this.git(this.seed, 'checkout', '-q', 'dev');
    const sha = this.commit(`merge ${branch}`);
    this.git(this.seed, 'push', '-q', 'origin', 'dev');
    this.git(this.work, 'pull', '-q');
    const url = `https://github.com/${REPO}/pull/${number}`;
    fs.writeFileSync(path.join(this.dir, 'prs', `${sha}.json`), JSON.stringify([{
      html_url: url, number, state: 'closed', merged_at: merged ? '2026-12-25T00:00:00Z' : null,
      head: { ref: branch, sha: head, repo: repo && { full_name: repo } },
      base: { ref: base, repo: { full_name: REPO } },
    }]));
    return { sha, url };
  }

  head(branch) {
    const run = spawnSync(REAL_GIT, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], { cwd: this.origin, encoding: 'utf8' });
    return run.status === 0 ? run.stdout.trim() : null;
  }

  sh(script, env = {}, scripts = SCRIPTS_DIR) {
    const file = path.join(this.dir, 'step.sh');
    fs.writeFileSync(file, script.split('/opt/vertair/jenkins/scripts').join(scripts));
    return this.spawn('sh', ['-xe', file], env);
  }

  spawn(command, args, env = {}) {
    const run = spawnSync(command, args, {
      cwd: this.work, encoding: 'utf8',
      env: { PATH: `${this.bin}:${process.env.PATH}`, HOME: this.dir, ...GIT_ENV, ...env },
    });
    const stderr = run.stderr.split('\n').filter(line => !line.startsWith('+')).join('\n');
    const output = `${run.stdout}\n${stderr}`;
    return { status: run.status, stdout: run.stdout.trim(), output, warnings: output.match(/^WARN: .*$/gm) || [] };
  }

  resolve() {
    const run = this.sh(LOOKUP, { DEPLOYED_BASE: this.base, PROMOTE_SHA: this.git(this.work, 'rev-parse', 'HEAD') });
    assert.equal(run.status, 0, run.output);
    return run;
  }

  // An integration build up to the project's own stages. The range starts at
  // the last deploy, which no build here moves.
  integrationBuild() {
    assert.ok(stageRuns({ BRANCH_NAME: 'dev' }));
    this.resolve();
    const run = this.sh(DELETE_STEP);
    assert.equal(run.status, 0, run.output);
    return run;
  }

  // The script alone, given these records.
  script(...records) {
    const file = path.join(this.dir, 'records');
    fs.writeFileSync(file, records.map(r => `${r.join('\t')}\n`).join(''));
    const run = this.spawn(SCRIPT, ['delete', file]);
    assert.equal(run.status, 0, run.output);
    return run;
  }

  pushes() {
    return fs.readFileSync(this.calls, 'utf8').split('\n').filter(line => /^git push\b/.test(line));
  }

  hook(name, body) {
    fs.writeFileSync(path.join(this.origin, 'hooks', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
}

const URL_1 = `https://github.com/${REPO}/pull/1`;
const record = (branch, head, { url = URL_1, merged = 'true', base = 'dev', same = 'true' } = {}) =>
  [url, merged, base, same, head, branch];

// ---- REQ-01: when, and by which build ---------------------------------------

test('REQ-01: an integration build with two merged pull requests in its range deletes both branches', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  const [b] = fx.branch('bugfix/b');
  const one = fx.merge('feature/a', a);
  fx.merge('bugfix/b', b);
  const run = fx.integrationBuild();
  assert.equal(fx.head('feature/a'), null);
  assert.equal(fx.head('bugfix/b'), null);
  assert.ok(run.stdout.includes(`Deleted feature/a at ${a}, merged by ${one.url}`), 'the log names what a restore needs');
  assert.deepEqual(run.warnings, []);
  assert.ok(!fs.existsSync(path.join(fx.work, '.merged-branches')), 'the project\'s own stages find a clean checkout');
});

test('REQ-01: the stage stands directly after Resolve and before Install, so a failing Test comes after the delete', () => {
  const stages = [...TEMPLATE.matchAll(/^ {4}stage\('([^']+)'\)/gm)].map(m => m[1]);
  assert.deepEqual(stages.slice(0, 5), ['Resolve', STAGE, 'Report a late push', 'Install', 'Test']);
  assert.doesNotMatch(DELETE_STAGE, /PROMOTE_SHA|DEPLOYED_BASE|BETA_DEPLOYED/, 'it does not depend on a promotion');
});

test('REQ-01: the stage leaves CURRENT_STAGE and the build\'s result alone', () => {
  assert.doesNotMatch(DELETE_STAGE, /CURRENT_STAGE|currentBuild|error\(|unstable\(|catchError|timeout\(/);
  assert.match(DELETE_STAGE, /withCredentials\(\[gitUsernamePassword\(credentialsId: 'github-token', gitToolName: 'Default'\)\]\)/);
});

test('S1: a pull-request build and builds of beta, prod and any other branch run no delete', () => {
  const others = [
    { CHANGE_ID: '7', CHANGE_BRANCH: 'feature/a', CHANGE_TARGET: 'dev', BRANCH_NAME: 'PR-7' },
    { CHANGE_ID: '7', BRANCH_NAME: 'dev' },
    { BRANCH_NAME: 'beta' }, { BRANCH_NAME: 'prod' }, { BRANCH_NAME: 'feature/a' }, { BRANCH_NAME: RELEASE },
  ];
  for (const env of others) assert.equal(stageRuns(env), false, JSON.stringify(env));
  assert.equal(stageRuns({ BRANCH_NAME: 'dev' }), true, 'control: an integration build runs it');
  assert.equal(TEMPLATE.split('merged-branches.sh delete').length - 1, 1, 'and no other place calls the delete');
});

test('REQ-01: the lookup makes one request for each commit, and keeps the pairs that Core reads', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  const merged = fx.merge('feature/a', a);
  fs.writeFileSync(path.join(fx.work, '.merged-branches'), 'left by an earlier build\n');
  const gh = path.join(fx.bin, 'gh');
  fs.writeFileSync(gh, fs.readFileSync(gh, 'utf8').replace('\n', `\necho call >> "${fx.dir}/gh-calls"\n`));
  const run = fx.resolve();
  assert.equal(run.stdout, `${merged.sha}=${merged.url}`);
  assert.equal(fs.readFileSync(path.join(fx.dir, 'gh-calls'), 'utf8'), 'call\n');
  assert.equal(fs.readFileSync(path.join(fx.work, '.merged-branches'), 'utf8'),
    [merged.url, 'true', 'dev', 'true', a, 'feature/a'].join('\t') + '\n');
});

test('REQ-01: when a build did not deploy, the next integration build deletes the branch', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  fx.merge('feature/a', a);
  fx.hook('pre-receive', 'exit 1');
  const first = fx.integrationBuild();
  assert.equal(fx.head('feature/a'), a);
  assert.equal(first.warnings.length, 1, first.output);
  fs.rmSync(path.join(fx.origin, 'hooks', 'pre-receive'));
  fx.integrationBuild();
  assert.equal(fx.head('feature/a'), null);
});

test('S11: a refusal never changes the build\'s result: exit 0, one warning, the branch stays', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  const [b] = fx.branch('feature/b');
  fx.hook('update', '[ "$1" != refs/heads/feature/a ]');
  fx.merge('feature/a', a);
  fx.merge('feature/b', b);
  const run = fx.integrationBuild();
  assert.equal(fx.head('feature/a'), a);
  assert.equal(run.warnings.length, 1, run.output);
  assert.match(run.warnings[0], /feature\/a .*the remote refused/);
  assert.equal(fx.head('feature/b'), null, 'and the next branch still goes');
});

test('REQ-03: a remote that does not answer gives one warning and exit 0', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  fx.git(fx.work, 'remote', 'set-url', 'origin', path.join(fx.dir, 'missing.git'));
  const run = fx.script(record('feature/a', a));
  assert.equal(run.warnings.length, 1, run.output);
  assert.match(run.warnings[0], /did not answer/);
  assert.equal(fx.head('feature/a'), a);
});

test('REQ-01: a missing script, a missing list and a remote that hangs are warnings, not failures', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  fx.merge('feature/a', a);
  fx.resolve();
  const missing = fx.sh(DELETE_STEP, {}, path.join(fx.dir, 'nowhere'));
  assert.equal(missing.status, 0, missing.output);
  assert.equal(missing.warnings.length, 1, missing.output);

  const noList = fx.sh(DELETE_STEP);
  assert.equal(noList.status, 0, noList.output);
  assert.equal(noList.warnings.length, 1, noList.output);

  fx.resolve();
  fx.wrapGit('[[ $1 == push ]] && exec sleep 60');
  const short = DELETE_STEP.replace('timeout -k 10 300 ', 'timeout -k 1 2 ');
  assert.notEqual(short, DELETE_STEP, 'the step limits its own time');
  const started = Date.now();
  const hung = fx.sh(short);
  assert.equal(hung.status, 0, hung.output);
  assert.equal(hung.warnings.length, 1, hung.output);
  assert.ok(Date.now() - started < 50_000, 'the hanging push was stopped');
  assert.equal(fx.head('feature/a'), a);
});

// ---- REQ-02: which branches ---------------------------------------------------

const DELETED = ['feature/a', 'bugfix/a', 'chore/a'];
const KEPT = [RELEASE, 'dev', 'beta', 'prod', 'hotfix/a', 'my-feature/a', 'feature', 'Feature/a'];

test('S2: only feature/, bugfix/ and chore/ branches go, also when the caller passes the others directly', () => {
  const fx = new Fixture();
  const heads = {};
  for (const name of [...DELETED, ...KEPT.filter(n => n !== 'feature' && n !== 'dev')]) [heads[name]] = fx.branch(name);
  heads.dev = fx.head('dev');
  const run = fx.script(...[...DELETED, ...KEPT].map(name => record(name, heads[name] || fx.base)));
  for (const name of DELETED) assert.equal(fx.head(name), null, `${name} is deleted`);
  for (const name of KEPT) assert.equal(fx.head(name), heads[name] || null, `${name} survives`);
  assert.equal(fx.pushes().length, DELETED.length, 'no push is even tried for the rest');
  assert.deepEqual(run.warnings, [], 'a branch that must stay is not a warning');
});

test('S2: the same names through a whole integration build', () => {
  const fx = new Fixture();
  const heads = {};
  const names = [...DELETED, RELEASE, 'beta', 'prod', 'hotfix/a', 'my-feature/a'];
  for (const name of names) [heads[name]] = fx.branch(name);
  for (const name of names) fx.merge(name, heads[name]);
  fx.integrationBuild();
  for (const name of names) assert.equal(fx.head(name), DELETED.includes(name) ? null : heads[name], name);
  assert.notEqual(fx.head('dev'), null);
});

test('S2: a name that is not a valid branch name reaches no push', () => {
  const fx = new Fixture();
  const dev = fx.head('dev');
  fx.script(record('feature/a:refs/heads/dev', dev), record('feature/../dev', dev), record('feature/*', dev),
    record('feature/', dev), record('feature/a b', dev));
  assert.deepEqual(fx.pushes(), []);
  assert.equal(fx.head('dev'), dev);
});

// Each case both ways: through the build's lookup, and passed to the script.
function survives(name, viaBuild, viaScript) {
  test(name, () => {
    const fx = new Fixture();
    const [a] = fx.branch('feature/a');
    fx.merge('feature/a', a, viaBuild);
    fx.integrationBuild();
    assert.equal(fx.head('feature/a'), a);
    fx.script(record('feature/a', a, viaScript));
    assert.equal(fx.head('feature/a'), a);
    assert.deepEqual(fx.pushes(), []);
  });
}

survives('S3: a pull request that was closed without merging keeps its branch', { merged: false }, { merged: 'false' });
survives('S4: a pull request into prod keeps its branch', { base: 'prod' }, { base: 'prod' });
survives('S5: a fork\'s branch leaves the branch of the same name here', { repo: 'someone/app' }, { same: 'false' });
survives('S5: so does a fork that was deleted, whose repository is null', { repo: null }, { same: '' });

// ---- REQ-03: a later push is never deleted ------------------------------------

test('S6: an empty, shortened, over-long or non-hexadecimal merged head makes no push', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  const run = fx.script(...['', a.slice(0, 7), a.slice(0, 39), `${a}0`, 'g'.repeat(40), 'refs/heads/feature/a', a.toUpperCase().replace(/^./, 'A')]
    .map(head => record('feature/a', head)));
  assert.deepEqual(fx.pushes(), []);
  assert.equal(fx.head('feature/a'), a);
  assert.deepEqual(run.warnings, []);
});

test('S6: a merged head that the source leaves out makes no push', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  fx.merge('feature/a', null);
  fx.integrationBuild();
  assert.deepEqual(fx.pushes(), []);
  assert.equal(fx.head('feature/a'), a);
});

test('S7: a branch at the merged head is deleted with the one conditional push', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  fx.script(record('feature/a', a));
  assert.equal(fx.head('feature/a'), null);
  assert.deepEqual(fx.pushes(), [`git push --force-with-lease=refs/heads/feature/a:${a} origin :refs/heads/feature/a`]);
});

test('S7: a branch with one more commit is kept at that commit, and the log says so', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  const [late] = fx.branch('feature/a', 1, a);
  fx.merge('feature/a', a);
  const run = fx.integrationBuild();
  assert.equal(fx.head('feature/a'), late);
  assert.equal(run.warnings.length, 1, run.output);
  assert.ok(run.warnings[0].includes(late) && run.warnings[0].includes(a), run.warnings[0]);
});

test('S7: a branch moved back to an older commit is kept at that commit', () => {
  const fx = new Fixture();
  const [old, a] = fx.branch('feature/a', 2);
  fx.move('feature/a', old);
  fx.script(record('feature/a', a));
  assert.equal(fx.head('feature/a'), old);
});

test('S8: a commit pushed after the script started and just before its delete is kept', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  const [late] = fx.branch('feature/late', 1, a);
  fx.wrapGit(`[[ $1 == push ]] && "${REAL_GIT}" -C "${fx.seed}" push -q origin "${late}:refs/heads/feature/a"`);
  fx.script(record('feature/a', a));
  assert.equal(fx.pushes().length, 1, 'the delete was tried');
  assert.equal(fx.head('feature/a'), late);
});

test('S8: a commit that lands while the remote handles the delete is kept', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  const [late] = fx.branch('feature/late', 1, a);
  // The remote has already told this push that the branch is at the merged head.
  fx.hook('pre-receive', `env -u GIT_QUARANTINE_PATH "${REAL_GIT}" update-ref refs/heads/feature/a ${late}`);
  const run = fx.script(record('feature/a', a));
  assert.equal(fx.head('feature/a'), late, run.output);
  assert.match(run.output, /remote rejected/, 'the lease held at the start, and the remote itself refused');
});

test('S9: after a refused push there is no second attempt without the condition', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  fx.branch('feature/a', 1, a);
  const [b] = fx.branch('feature/b');
  fx.hook('update', 'exit 1');
  fx.script(record('feature/a', a), record('feature/b', b));
  assert.deepEqual(fx.pushes(), [['a', a], ['b', b]].map(([n, head]) =>
    `git push --force-with-lease=refs/heads/feature/${n}:${head} origin :refs/heads/feature/${n}`));
  // Nor does the script hold another one that these cases did not reach.
  const code = fs.readFileSync(SCRIPT, 'utf8').replace(/^\s*#.*$/gm, '');
  assert.equal(code.match(/git push/g).length, 1);
  assert.doesNotMatch(code, /--delete|--force(?!-with-lease=)|push -|git update-ref/);
  // Its one request to the source reads: `gh api` sends GET unless it is given
  // a method, a field or a body.
  assert.deepEqual(code.match(/\bgh\b.*/g),
    ['gh api "repos/{owner}/{repo}/pulls?state=all&per_page=100&head={owner}:$query" --paginate) ||']);
});

test('S10: a failed or empty lookup makes no push', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  const { sha } = fx.merge('feature/a', a);
  fs.writeFileSync(path.join(fx.dir, 'gh-fails'), '');
  assert.equal(fx.resolve().stdout, sha, 'the commit is carried as its own hash, as before');
  fx.integrationBuild();
  fs.rmSync(path.join(fx.dir, 'gh-fails'));
  fs.rmSync(path.join(fx.dir, 'prs', `${sha}.json`));
  fx.integrationBuild();
  assert.deepEqual(fx.pushes(), []);
  assert.equal(fx.head('feature/a'), a);
});

test('S12: a branch that is already gone gives exit 0 and no warning', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  // `git ls-remote` also matches a ref that only ends in the asked name.
  fx.git(fx.seed, 'push', '-q', 'origin', `${a}:refs/vertair/refs/heads/feature/a`, ':refs/heads/feature/a');
  fx.merge('feature/a', a);
  const run = fx.integrationBuild();
  assert.deepEqual(run.warnings, [], run.output);
  assert.match(run.stdout, /feature\/a .*already gone/);
});

test('two pull requests from one branch in one range delete it at the second merged head, without a warning', () => {
  const fx = new Fixture();
  const [first] = fx.branch('feature/a');
  fx.merge('feature/a', first);
  const [second] = fx.branch('feature/a', 1, first);
  fx.merge('feature/a', second);
  const run = fx.integrationBuild();
  assert.equal(fx.head('feature/a'), null);
  assert.deepEqual(run.warnings, [], run.output);
});

test('several commits of one pull request give one delete', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  fx.script(record('feature/a', a), record('feature/a', a));
  assert.equal(fx.pushes().length, 1);
});

test('S14: a build of the branch itself pushes nothing, also when the branch is at the merged head', () => {
  const fx = new Fixture();
  const [a] = fx.branch('feature/a');
  fx.merge('feature/a', a);
  const step = scriptContaining('merged-branches.sh report');
  const run = fx.sh(step, { BRANCH_NAME: 'feature/a' });
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(run.warnings, [], run.output);
  assert.match(run.stdout, /that commit is merged/, 'the script ran and looked the branch up');
  assert.deepEqual(fx.pushes(), []);
  assert.equal(fx.head('feature/a'), a);
});

test('S13: nothing else in the pipeline deletes branches (REQ-02/branch-deleters)', () => {
  const pattern = /push origin --delete|--delete-branch| :refs\/heads\//;
  const found = [];
  const visit = file => {
    if (fs.statSync(file).isDirectory()) {
      for (const name of fs.readdirSync(file)) if (name !== 'node_modules') visit(path.join(file, name));
    } else if (!file.endsWith('.test.js') && pattern.test(fs.readFileSync(file, 'utf8'))) {
      found.push(path.relative(ROOT, file));
    }
  };
  visit(path.join(ROOT, 'jenkins'));
  visit(path.join(ROOT, 'setup', 'Jenkinsfile.template'));
  assert.deepEqual(found.sort(),
    ['jenkins/scripts/close-release-pr.sh', 'jenkins/scripts/merged-branches.sh', 'jenkins/scripts/release-promote.sh']);
  const promote = fs.readFileSync(path.join(ROOT, 'jenkins', 'scripts', 'release-promote.sh'), 'utf8');
  const merges = promote.split('\n').filter(line => line.includes('gh pr merge'));
  assert.deepEqual(merges.map(line => line.match(/--delete-branch\S*/g)), [['--delete-branch=false'], ['--delete-branch=false']],
    'both merges of the production job keep the release branch');
});
