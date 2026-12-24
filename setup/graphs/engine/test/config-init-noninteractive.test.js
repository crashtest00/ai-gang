'use strict';

// The three prompts scripts/init-project.sh --config still made, driven
// through the real script with no terminal at all — the way platform
// startup runs it: the repository URL, the fine-grained PAT, and the
// final "Continue? [y/N]" confirmation.
//
// The confirmation is the one that used to be silently fatal. With stdin
// closed, `read` returns EOF, the answer reads as "N", and the run aborts
// having done nothing — reported as a refusal nobody made.
//
// Isolation: every run gets its own temp projects directory, its own
// projects.json fixture, and its own HQ_ENV, through the overrides
// scripts/init-project.sh already carries. No run reaches a network: the
// only remote any test configures is a local bare repository.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'init-project.sh');

const BASE_CONFIG = {
  schemaVersion: 2,
  project: { name: 'acceptance-project', type: 'web', stack: 'node-express' },
};

// init-project.sh takes the authentication method from the PLATFORM
// configuration in every mode, never from the project's --config file, and
// refuses to start without a valid one. VERTAIR_CONFIG_FILE is the override
// platform startup itself uses to name it.
function writePlatformConfig(root, authMethod = 'api-key') {
  const file = path.join(root, 'platform.config.json');
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 2,
    authMethod,
    project: { name: 'platform-project', type: 'web', stack: 'node-express' },
    repository: { url: 'https://github.com/an-org/a-repo.git' },
  }));
  return file;
}

// scripts/init-project.sh checks for Memory's shared harness volume ahead of
// every prompt, and creates the project's subdirectory of it, both through
// `docker` (Durable Agent Session Record REQ-01). This stand-in answers both
// without a daemon or the volume: `docker volume inspect` succeeds unless
// VERTAIR_TEST_NO_HARNESS_VOLUME is set, `docker run` succeeds, and every
// call is logged to VERTAIR_TEST_DOCKER_ARGV.
function stubDockerForHarness(root) {
  const bin = path.join(root, 'docker-bin');
  fs.mkdirSync(bin, { recursive: true });
  const stub = path.join(bin, 'docker');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$VERTAIR_TEST_DOCKER_ARGV"',
    'if [[ "$1" == "volume" && "$2" == "inspect" ]]; then',
    '  [[ -n "${VERTAIR_TEST_NO_HARNESS_VOLUME:-}" ]] && exit 1',
    '  exit 0',
    'fi',
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(stub, 0o755);
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}`, VERTAIR_TEST_DOCKER_ARGV: path.join(root, 'docker-argv.log') };
}

function makeIsolatedEnv({ hqEnvLines = null, authMethod = 'api-key' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-noninteractive-'));
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  const projectsConfigPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsConfigPath, JSON.stringify({ projects: [] }, null, 2));

  const hqEnvPath = path.join(root, 'platform.env');
  if (hqEnvLines !== null) fs.writeFileSync(hqEnvPath, hqEnvLines);

  const env = {
    ...process.env,
    ...stubDockerForHarness(root),
    VERTAIR_PROJECTS_DIR: projectsDir,
    VERTAIR_PROJECTS_CONFIG: projectsConfigPath,
    HQ_ENV: hqEnvLines === null ? path.join(root, 'nonexistent.env') : hqEnvPath,
    VERTAIR_CONFIG_FILE: writePlatformConfig(root, authMethod),
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  delete env.GH_TOKEN;
  return { root, projectsDir, projectsConfigPath, env };
}

function writeConfig(root, config) {
  const file = path.join(root, 'vertair.config.json');
  fs.writeFileSync(file, JSON.stringify(config));
  return file;
}

// stdin closed: no terminal, and nothing to read even if something tried.
function runWithNoTerminal(args, env) {
  return spawnSync('bash', [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    input: '',
    stdio: ['pipe', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 60000,
  });
}

function makeBareRepo(root) {
  const bare = path.join(root, 'remote');
  execFileSync('git', ['init', '--bare', '-q', bare]);
  return `file://${bare}`;
}

// A `git` that records its own command line the way the host's process
// table would show it — literally /proc/$$/cmdline, the same technique
// startup-admin-account.test.js uses for the admin password — then
// delegates to the real git so the push actually happens. Every
// invocation is appended to VERTAIR_TEST_GIT_ARGV, one argument per line
// with a "---" separator between calls.
function stubGit(dir) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const stub = path.join(bin, 'git');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env bash',
    'tr "\\0" "\\n" < /proc/$$/cmdline >> "$VERTAIR_TEST_GIT_ARGV"',
    'echo "---" >> "$VERTAIR_TEST_GIT_ARGV"',
    `exec "${realGit}" "$@"`,
    '',
  ].join('\n'));
  fs.chmodSync(stub, 0o755);
  return bin;
}

test('with no terminal, a --config run completes instead of aborting at the confirmation', () => {
  const { root, projectsDir, projectsConfigPath, env } = makeIsolatedEnv();
  const configFile = writeConfig(root, BASE_CONFIG);

  const result = runWithNoTerminal(['--config', configFile], env);

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.stdout.includes('Aborted.'), false, 'an EOF must not read as a refusal');
  assert.match(result.stdout, /no terminal — proceeding from/);
  assert.ok(fs.existsSync(path.join(projectsDir, 'acceptance-project', 'src')));
  const registered = JSON.parse(fs.readFileSync(projectsConfigPath, 'utf8'));
  assert.deepEqual(registered.projects.map((p) => p.name), ['acceptance-project']);
});

test('the repository URL comes from the configuration, with no prompt', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const remote = makeBareRepo(root);
  const configFile = writeConfig(root, { ...BASE_CONFIG, repository: { url: remote } });

  const result = runWithNoTerminal(['--config', configFile], env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, new RegExp(`GitHub repository \\(from .*\\): ${remote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(result.stdout.includes('paste the HTTPS URL below'), false, 'the URL prompt must not appear');

  const configured = execFileSync('git', ['-C', path.join(projectsDir, 'acceptance-project', 'src'), 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
  assert.equal(configured.trim(), remote);
});

test('the PAT comes from the environment file, with no prompt, and is never echoed', () => {
  const secret = 'github_pat_test_not_a_real_token';
  const { root, env } = makeIsolatedEnv({ hqEnvLines: `GH_TOKEN=${secret}\n` });
  const remote = makeBareRepo(root);
  const configFile = writeConfig(root, { ...BASE_CONFIG, repository: { url: remote } });

  const result = runWithNoTerminal(['--config', configFile], env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /GitHub PAT: read from/);
  assert.equal(result.stdout.includes('Generate one at'), false, 'the PAT prompt must not appear');
  assert.equal(`${result.stdout}${result.stderr}`.includes(secret), false, 'the PAT must never be echoed');

  // With a PAT and a remote, the first commit is pushed.
  const branches = execFileSync('git', ['-C', root, 'ls-remote', '--heads', remote], { encoding: 'utf8' });
  assert.match(branches, /refs\/heads\/(main|master)/);
});

test('the PAT never appears on a git command line — checked from the process table\'s own view', () => {
  // The prompt's own output is not the only place a secret can leak.
  // `git -c credential.helper=...password=<token>...` puts the token in
  // an argument, which sits in the host's process table, readable by any
  // local user, for as long as that git call runs — the same exposure
  // create-admin.sh's `--env-file` fix closed for the admin password. This
  // drives the real script with a stand-in `git` that records exactly
  // what a `ps` on the host would have shown for every git call it makes,
  // then actually performs the push so the flow's behaviour is unchanged.
  const secret = 'github_pat_test_not_a_real_token';
  const { root, env } = makeIsolatedEnv({ hqEnvLines: `GH_TOKEN=${secret}\n` });
  const remote = makeBareRepo(root);
  const configFile = writeConfig(root, { ...BASE_CONFIG, repository: { url: remote } });

  const argvLog = path.join(root, 'git-argv.log');
  fs.writeFileSync(argvLog, '');
  const stubBin = stubGit(root);
  const testEnv = { ...env, PATH: `${stubBin}:${env.PATH}`, VERTAIR_TEST_GIT_ARGV: argvLog };

  const result = runWithNoTerminal(['--config', configFile], testEnv);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  // The push still happened — the fix must not change what the flow does.
  const branches = execFileSync('git', ['-C', root, 'ls-remote', '--heads', remote], { encoding: 'utf8' });
  assert.match(branches, /refs\/heads\/(main|master)/);

  const argvText = fs.readFileSync(argvLog, 'utf8');
  assert.ok(argvText.includes('push'), `expected at least one push invocation to be recorded:\n${argvText}`);
  assert.equal(argvText.includes(secret), false, `the PAT appeared on a git command line:\n${argvText}`);
});

// A repository with history, no main and no master, cloned into src/ before
// the script runs — how an existing repository is onboarded.
function cloneIntoSrc(root, projectsDir, remote) {
  const seed = path.join(root, 'seed');
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args,
  ], { encoding: 'utf8' });
  git('init', '-q', seed);
  git('-C', seed, 'checkout', '-q', '-b', 'dev');
  fs.writeFileSync(path.join(seed, 'CLAUDE.md'), '# Existing project\n');
  fs.writeFileSync(path.join(seed, '.gitignore'), 'node_modules/\n');
  git('-C', seed, 'add', '.');
  git('-C', seed, 'commit', '-q', '-m', 'existing history');
  git('-C', seed, 'push', '-q', remote, 'dev:dev', 'dev:beta', 'dev:prod');
  const src = path.join(projectsDir, 'acceptance-project', 'src');
  fs.mkdirSync(path.dirname(src), { recursive: true });
  git('clone', '-q', '--branch', 'dev', remote, src);
  return src;
}

function remoteRefs(remote) {
  return Object.fromEntries(execFileSync('git', ['ls-remote', '--heads', remote], { encoding: 'utf8' })
    .trim().split('\n').filter(Boolean).map((line) => line.split('\t').reverse()));
}

function headOf(src) {
  return execFileSync('git', ['-C', src, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

// The dev/beta/prod step runs only for a github.com URL. Git rewrites this one
// to the local bare repository, and a stand-in `gh` answers the protection
// calls, so nothing reaches GitHub. With failLookup, every `git ls-remote`
// fails the way a rejected credential does.
const GITHUB_URL = 'https://github.com/an-org/a-repo.git';
function githubStandIn(root, remote, env, { failLookup = false } = {}) {
  const bin = stubGit(root);
  const argvLog = path.join(root, 'git-argv.log');
  fs.writeFileSync(argvLog, '');
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  if (failLookup) {
    const stub = path.join(bin, 'git');
    fs.writeFileSync(stub, fs.readFileSync(stub, 'utf8').replace(
      /^exec /m, 'for arg in "$@"; do [[ "$arg" == "ls-remote" ]] && exit 128; done\nexec ',
    ));
  }
  return {
    argvLog,
    env: {
      ...env,
      PATH: `${bin}${path.delimiter}${env.PATH}`,
      VERTAIR_TEST_GIT_ARGV: argvLog,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`,
      GIT_CONFIG_VALUE_0: GITHUB_URL,
    },
  };
}

test('an existing repository with no main or master is pushed from its checked-out branch', () => {
  const { root, projectsDir, projectsConfigPath, env } = makeIsolatedEnv({ hqEnvLines: 'GH_TOKEN=github_pat_test_not_a_real_token\n' });
  const remote = makeBareRepo(root);
  const src = cloneIntoSrc(root, projectsDir, remote);
  const before = remoteRefs(remote);
  fs.writeFileSync(path.join(src, 'new.txt'), 'a change to push\n');
  const configFile = writeConfig(root, { ...BASE_CONFIG, repository: { url: remote } });

  const result = runWithNoTerminal(['--config', configFile], env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Git repository already exists — skipping init\./);
  assert.match(result.stdout, /Pushing 'dev' to GitHub/);

  assert.notEqual(headOf(src), before['refs/heads/dev'], 'the run must have committed the new file');
  assert.deepEqual(remoteRefs(remote), { ...before, 'refs/heads/dev': headOf(src) });
  const { projects } = JSON.parse(fs.readFileSync(projectsConfigPath, 'utf8'));
  assert.ok(projects.some((p) => p.name === 'acceptance-project'), 'the project must be registered');
});

test('a refused push stops the run and shows what git said', () => {
  const secret = 'github_pat_test_not_a_real_token';
  const { root, projectsDir, projectsConfigPath, env } = makeIsolatedEnv({ hqEnvLines: `GH_TOKEN=${secret}\n` });
  const remote = makeBareRepo(root);
  const src = cloneIntoSrc(root, projectsDir, remote);
  fs.writeFileSync(path.join(src, 'new.txt'), 'a change to push\n');
  const hook = path.join(remote.replace('file://', ''), 'hooks', 'pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\necho "refused by the test remote" >&2\nexit 1\n');
  fs.chmodSync(hook, 0o755);
  const configFile = writeConfig(root, { ...BASE_CONFIG, repository: { url: remote } });

  const result = runWithNoTerminal(['--config', configFile], env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /could not push 'dev'/);
  assert.match(result.stderr, /refused by the test remote/);
  assert.equal(`${result.stdout}${result.stderr}`.includes(secret), false, 'the PAT must never be echoed');
  assert.deepEqual(JSON.parse(fs.readFileSync(projectsConfigPath, 'utf8')).projects, []);
});

test('a detached HEAD is refused before anything is pushed', () => {
  const { root, projectsDir, projectsConfigPath, env } = makeIsolatedEnv({ hqEnvLines: 'GH_TOKEN=github_pat_test_not_a_real_token\n' });
  const remote = makeBareRepo(root);
  const src = cloneIntoSrc(root, projectsDir, remote);
  execFileSync('git', ['-C', src, 'checkout', '-q', '--detach']);
  fs.writeFileSync(path.join(src, 'new.txt'), 'must not be stranded in a commit\n');
  const refsBefore = remoteRefs(remote);
  const headBefore = headOf(src);
  const configFile = writeConfig(root, { ...BASE_CONFIG, repository: { url: remote } });

  const result = runWithNoTerminal(['--config', configFile], env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no branch checked out/);
  assert.deepEqual(remoteRefs(remote), refsBefore);
  assert.equal(headOf(src), headBefore, 'nothing may be committed onto a detached HEAD');
  assert.deepEqual(JSON.parse(fs.readFileSync(projectsConfigPath, 'utf8')).projects, []);
});

test('existing beta and prod stay where they are, and the lookup authenticates', () => {
  const secret = 'github_pat_test_not_a_real_token';
  const { root, projectsDir, env } = makeIsolatedEnv({ hqEnvLines: `GH_TOKEN=${secret}\n` });
  const remote = makeBareRepo(root);
  const src = cloneIntoSrc(root, projectsDir, remote);
  const before = remoteRefs(remote);
  fs.writeFileSync(path.join(src, 'new.txt'), 'a change to push\n');
  const standIn = githubStandIn(root, remote, env);
  const configFile = writeConfig(root, { ...BASE_CONFIG, repository: { url: GITHUB_URL } });

  const result = runWithNoTerminal(['--config', configFile], standIn.env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(remoteRefs(remote), { ...before, 'refs/heads/dev': headOf(src) });

  const argvText = fs.readFileSync(standIn.argvLog, 'utf8');
  const lookups = argvText.split('---\n').filter((call) => call.split('\n').includes('ls-remote'));
  assert.equal(lookups.length, 3);
  for (const call of lookups) assert.match(call, /credential\.helper=/);
  assert.equal(argvText.includes(secret), false, 'the PAT must never be a git argument');
});

test('a missing branch is created even when another branch ends in its name', () => {
  const { root, projectsDir, env } = makeIsolatedEnv({ hqEnvLines: 'GH_TOKEN=github_pat_test_not_a_real_token\n' });
  const remote = makeBareRepo(root);
  const src = cloneIntoSrc(root, projectsDir, remote);
  execFileSync('git', ['-C', src, 'push', '-q', 'origin', 'dev:feat/beta', ':beta']);
  const standIn = githubStandIn(root, remote, env);
  const configFile = writeConfig(root, { ...BASE_CONFIG, repository: { url: GITHUB_URL } });

  const result = runWithNoTerminal(['--config', configFile], standIn.env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Created branch 'beta'\./);
  assert.equal(remoteRefs(remote)['refs/heads/beta'], headOf(src));
});

test('a failed branch lookup is not read as a missing branch', () => {
  const { root, projectsDir, env } = makeIsolatedEnv({ hqEnvLines: 'GH_TOKEN=github_pat_test_not_a_real_token\n' });
  const remote = makeBareRepo(root);
  const src = cloneIntoSrc(root, projectsDir, remote);
  const before = remoteRefs(remote);
  fs.writeFileSync(path.join(src, 'new.txt'), 'a change to push\n');
  const standIn = githubStandIn(root, remote, env, { failLookup: true });
  const configFile = writeConfig(root, { ...BASE_CONFIG, repository: { url: GITHUB_URL } });

  const result = runWithNoTerminal(['--config', configFile], standIn.env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /could not check whether branch 'beta' exists/);
  assert.deepEqual(remoteRefs(remote), { ...before, 'refs/heads/dev': headOf(src) });
});

test('without a token, the manual push instruction names the checked-out branch', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const remote = makeBareRepo(root);
  const src = cloneIntoSrc(root, projectsDir, remote);
  const configFile = writeConfig(root, { ...BASE_CONFIG, repository: { url: remote } });

  const result = runWithNoTerminal(['--config', configFile], env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(result.stdout.includes(`git -C ${src} push -u origin dev`), result.stdout);
});

test('without a repository URL, the closing instruction names the checked-out branch, and a detached HEAD does not stop the run', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const src = cloneIntoSrc(root, projectsDir, makeBareRepo(root));
  const configFile = writeConfig(root, BASE_CONFIG);

  const onBranch = runWithNoTerminal(['--config', configFile], env);
  assert.equal(onBranch.status, 0, `${onBranch.stdout}\n${onBranch.stderr}`);
  assert.ok(onBranch.stdout.includes(`git -C ${src} push -u origin dev`), onBranch.stdout);

  execFileSync('git', ['-C', src, 'checkout', '-q', '--detach']);
  const detached = runWithNoTerminal(['--config', configFile], env);
  assert.equal(detached.status, 0, `${detached.stdout}\n${detached.stderr}`);
  assert.ok(detached.stdout.includes(`git -C ${src} push -u origin <branch>`), detached.stdout);
});

test('no configured URL and no terminal skips the remote rather than blocking', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configFile = writeConfig(root, BASE_CONFIG);

  const result = runWithNoTerminal(['--config', configFile], env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /no terminal to ask — skipping the remote/);

  const remotes = execFileSync('git', ['-C', path.join(projectsDir, 'acceptance-project', 'src'), 'remote'], { encoding: 'utf8' });
  assert.equal(remotes.trim(), '');
});

test('a second no-terminal run with the same configuration resumes and registers nothing twice', () => {
  const { root, projectsConfigPath, env } = makeIsolatedEnv();
  const configFile = writeConfig(root, BASE_CONFIG);

  assert.equal(runWithNoTerminal(['--config', configFile], env).status, 0);
  const second = runWithNoTerminal(['--config', configFile], env);
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
  assert.match(second.stdout, /resuming idempotently/);

  const registered = JSON.parse(fs.readFileSync(projectsConfigPath, 'utf8'));
  assert.equal(registered.projects.length, 1);
});

test('a changed project name initializes a second project rather than being refused', () => {
  // Not a defect in this script: its configuration-identity record is
  // keyed by the project directory, so a renamed project addresses a
  // different directory and is a new project by construction. This is
  // exactly the gap the platform's own checkout-level record closes —
  // see scripts/startup/config-identity.sh and its test.
  const { root, projectsDir, projectsConfigPath, env } = makeIsolatedEnv();
  const configFile = writeConfig(root, BASE_CONFIG);
  assert.equal(runWithNoTerminal(['--config', configFile], env).status, 0);

  fs.writeFileSync(configFile, JSON.stringify({
    ...BASE_CONFIG,
    project: { ...BASE_CONFIG.project, name: 'a-renamed-project' },
  }));
  const renamed = runWithNoTerminal(['--config', configFile], env);
  assert.equal(renamed.status, 0, `${renamed.stdout}\n${renamed.stderr}`);

  assert.deepEqual(fs.readdirSync(projectsDir).sort(), ['a-renamed-project', 'acceptance-project']);
  const registered = JSON.parse(fs.readFileSync(projectsConfigPath, 'utf8'));
  assert.equal(registered.projects.length, 2);
});

test('the same project directory with changed decisions is refused before further change', () => {
  const { root, env } = makeIsolatedEnv();
  const configFile = writeConfig(root, BASE_CONFIG);
  assert.equal(runWithNoTerminal(['--config', configFile], env).status, 0);

  // Rewrite the project's own identity record as if it had been
  // initialized for a different target, then re-run the same
  // configuration against it.
  const identity = path.join(env.VERTAIR_PROJECTS_DIR, 'acceptance-project', '.vertair-config-identity.json');
  fs.writeFileSync(identity, JSON.stringify({
    schemaVersion: 1, name: 'acceptance-project', type: 'desktop', stack: 'node-express',
  }));

  const result = runWithNoTerminal(['--config', configFile], env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /already initialised with a different configuration/);
});

test('an invalid configuration still fails before anything is created, with no terminal', () => {
  const { root, projectsDir, projectsConfigPath, env } = makeIsolatedEnv();
  const configFile = writeConfig(root, {
    ...BASE_CONFIG,
    project: { name: 'acceptance-project', type: 'web', stack: 'not-a-stack' },
  });

  const result = runWithNoTerminal(['--config', configFile], env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not a supported stack profile/);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(projectsConfigPath, 'utf8')).projects, []);
});

test('without --config the confirmation still has to be answered', () => {
  // The interactive flow is unchanged: answering anything but y aborts.
  const { root, projectsDir, env } = makeIsolatedEnv();
  const result = spawnSync('bash', [SCRIPT_PATH], {
    cwd: REPO_ROOT,
    env,
    input: 'web\ninteractive-project\n\nn\n',
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Aborted\./);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

// ---- the environment file is data, not a script ----

// Each authentication method's credential, and the one it must not write.
const METHOD_CREDENTIALS = [
  { authMethod: 'api-key', credential: 'ANTHROPIC_API_KEY', other: 'CLAUDE_CODE_OAUTH_TOKEN' },
  { authMethod: 'oauth-token', credential: 'CLAUDE_CODE_OAUTH_TOKEN', other: 'ANTHROPIC_API_KEY' },
];

for (const { authMethod, credential, other } of METHOD_CREDENTIALS) {
  test(`a value in the environment file that looks like a command is a value (${authMethod})`, () => {
    // The platform .env holds a password somebody invented. Executing the
    // file — which is what sourcing it does — would expand a $, a backtick
    // or a $(...) in any of these values, and run it.
    const { root, projectsDir, env } = makeIsolatedEnv({ hqEnvLines: '', authMethod });
    const canary = path.join(root, 'executed');
    const backtickCanary = path.join(root, 'also-executed');
    const key = `sk-$(touch ${canary})-\`touch ${backtickCanary}\`-not-a-real-key`;
    fs.writeFileSync(env.HQ_ENV, [
      'GH_TOKEN=github_pat_test_not_a_real_token',
      `${credential}=${key}`,
      `VERTAIR_ADMIN_PASSWORD=$(touch ${canary})`,
      '',
    ].join('\n'));

    const remote = makeBareRepo(root);
    const configFile = writeConfig(root, { ...BASE_CONFIG, repository: { url: remote } });
    const result = runWithNoTerminal(['--config', configFile], env);

    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(fs.existsSync(canary), false, 'a $(...) in an environment value must not run');
    assert.equal(fs.existsSync(backtickCanary), false, 'a backtick in an environment value must not run');

    // ...and the value still arrived, byte for byte.
    const projectEnv = fs.readFileSync(path.join(projectsDir, 'acceptance-project', '.env'), 'utf8');
    assert.ok(projectEnv.includes(`${credential}=${key}`), `the credential was not carried over literally:\n${projectEnv}`);
  });

  test(`the project's .env assigns the ${authMethod} credential and has no line at all for the other`, () => {
    // Both credentials sit in the platform .env, the way the harness keeps
    // them; only the configured method's is written to the project.
    const { root, projectsDir, env } = makeIsolatedEnv({
      hqEnvLines: `GH_TOKEN=github_pat_test_not_a_real_token\n${credential}=value-for-${authMethod}-0123\n${other}=value-for-the-other-0123\n`,
      authMethod,
    });
    const configFile = writeConfig(root, BASE_CONFIG);
    const result = runWithNoTerminal(['--config', configFile], env);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    const projectEnv = fs.readFileSync(path.join(projectsDir, 'acceptance-project', '.env'), 'utf8');
    assert.match(projectEnv, new RegExp(`^${credential}=value-for-${authMethod}-0123$`, 'm'));
    assert.equal(projectEnv.includes(other), false, `no line for ${other} at all:\n${projectEnv}`);
    assert.equal(projectEnv.includes('value-for-the-other'), false);
  });

  test(`a ${authMethod} run with the credential absent warns, naming that credential`, () => {
    const { root, env } = makeIsolatedEnv({ hqEnvLines: 'GH_TOKEN=github_pat_test_not_a_real_token\n', authMethod });
    const result = runWithNoTerminal(['--config', writeConfig(root, BASE_CONFIG)], env);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, new RegExp(`\\*\\* ${credential} not found in`));
    assert.equal(result.stdout.includes(other), false, result.stdout);
  });
}

// ---- the method comes from the platform configuration, in every mode ----

test('an oauth-token platform: an interactive run writes the token too', () => {
  const { root, projectsDir, env } = makeIsolatedEnv({
    hqEnvLines: 'GH_TOKEN=github_pat_test_not_a_real_token\nCLAUDE_CODE_OAUTH_TOKEN=interactive-token-0123\nANTHROPIC_API_KEY=a-stray-key-0123\n',
    authMethod: 'oauth-token',
  });
  const result = spawnSync('bash', [SCRIPT_PATH], {
    cwd: REPO_ROOT,
    env,
    input: 'web\ninteractive-project\n\ny\n',
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const projectEnv = fs.readFileSync(path.join(projectsDir, 'interactive-project', '.env'), 'utf8');
  assert.match(projectEnv, /^CLAUDE_CODE_OAUTH_TOKEN=interactive-token-0123$/m);
  assert.equal(projectEnv.includes('ANTHROPIC_API_KEY'), false, projectEnv);
});

test('a project configuration naming a different authMethod does not override the platform', () => {
  const { root, projectsDir, env } = makeIsolatedEnv({
    hqEnvLines: 'GH_TOKEN=github_pat_test_not_a_real_token\nCLAUDE_CODE_OAUTH_TOKEN=platform-token-0123\nANTHROPIC_API_KEY=a-key-0123\n',
    authMethod: 'oauth-token',
  });
  const configFile = writeConfig(root, { ...BASE_CONFIG, authMethod: 'api-key' });
  const result = runWithNoTerminal(['--config', configFile], env);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const projectEnv = fs.readFileSync(path.join(projectsDir, 'acceptance-project', '.env'), 'utf8');
  assert.match(projectEnv, /^CLAUDE_CODE_OAUTH_TOKEN=platform-token-0123$/m);
  assert.equal(projectEnv.includes('ANTHROPIC_API_KEY'), false, projectEnv);
});

test('with no platform configuration, a --config run refuses before creating anything, naming the file', () => {
  const { root, projectsDir, projectsConfigPath, env } = makeIsolatedEnv();
  const missing = path.join(root, 'no-such-platform.json');
  const result = runWithNoTerminal(['--config', writeConfig(root, BASE_CONFIG)], { ...env, VERTAIR_CONFIG_FILE: missing });
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(missing), result.stderr);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(projectsConfigPath, 'utf8')).projects, []);
});

test('with no platform configuration, an interactive run refuses before asking or creating anything', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const missing = path.join(root, 'no-such-platform.json');
  const result = spawnSync('bash', [SCRIPT_PATH], {
    cwd: REPO_ROOT,
    env: { ...env, VERTAIR_CONFIG_FILE: missing },
    input: 'web\ninteractive-project\n\ny\n',
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(missing), result.stderr);
  assert.equal(result.stdout.includes('Deployment target'), false, 'nothing is asked before the refusal');
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

test('an invalid platform configuration is refused before anything is created, with the validator\'s reason', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const bad = path.join(root, 'bad-platform.json');
  fs.writeFileSync(bad, JSON.stringify({
    schemaVersion: 2,
    project: { name: 'platform-project', type: 'web', stack: 'node-express' },
    repository: { url: 'https://github.com/an-org/a-repo.git' },
  }));
  const result = runWithNoTerminal(['--config', writeConfig(root, BASE_CONFIG)], { ...env, VERTAIR_CONFIG_FILE: bad });
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(bad), result.stderr);
  assert.match(result.stderr, /missing required field "authMethod"/);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

// ---- the project's own environment file holds two secrets ----

test("the project's .env is readable only by its owner", () => {
  const { root, projectsDir, env } = makeIsolatedEnv({ hqEnvLines: 'GH_TOKEN=github_pat_test_not_a_real_token\nANTHROPIC_API_KEY=sk-not-a-real-key\n' });
  const remote = makeBareRepo(root);
  const configFile = writeConfig(root, { ...BASE_CONFIG, repository: { url: remote } });
  assert.equal(runWithNoTerminal(['--config', configFile], env).status, 0);

  const projectEnv = path.join(projectsDir, 'acceptance-project', '.env');
  const mode = fs.statSync(projectEnv).mode & 0o777;
  assert.equal(mode.toString(8), '600', 'the file holds the PAT and the Anthropic key');
});

// ---- what the run tells its caller to do next ----

test('a --config run is not told to add the Dockerfile its caller installs', () => {
  // Under --config the caller installs the project container's
  // Dockerfile from the stack's template, straight after this returns.
  const { root, env } = makeIsolatedEnv();
  const configFile = writeConfig(root, BASE_CONFIG);
  const result = runWithNoTerminal(['--config', configFile], env);

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.stdout.includes('Add a Dockerfile'), false, result.stdout);
  assert.match(result.stdout, /Next steps:/);
  assert.match(result.stdout, /2\. docker compose build/);
});

test('the interactive path still says to add the Dockerfile, because nothing else does', () => {
  const { root, env } = makeIsolatedEnv();
  const result = spawnSync('bash', [SCRIPT_PATH], {
    cwd: REPO_ROOT,
    env,
    input: 'web\ninteractive-project\n\ny\n',
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /2\. Add a Dockerfile/);
  assert.match(result.stdout, /3\. docker compose build/);
});

// ---- the flag's own documentation against the flag ----

test('the --config usage comment describes every prompt --config replaces', () => {
  // Gate: the block that documents the flag is where an operator reads
  // what it does, and it went out of date as soon as the flag grew.
  const source = fs.readFileSync(SCRIPT_PATH, 'utf8');
  const start = source.indexOf('# --config <file>:');
  assert.ok(start > 0, 'the --config usage comment must exist');
  // Flattened, so a claim that wraps across two comment lines still reads as one.
  const comment = source.slice(start, source.indexOf('set -euo pipefail')).replace(/\n#\s*/g, ' ');

  // Each documented behaviour, and the code path that performs it.
  const claims = [
    [/"repository" object/, /GITHUB_URL="\$CONFIG_REPOSITORY_URL"/, 'the repository URL from the configuration'],
    [/GH_TOKEN in the environment file/, /GH_TOKEN="\$\{GH_TOKEN:-\}"/, 'the PAT from the environment'],
    [/\$HQ_ENV, read as data — never executed/, /read_env_value/, 'the environment file read without executing it'],
    [/"Continue\? \[y\/N\]" confirmation is suppressed/, /no terminal — proceeding from/, 'the suppressed confirmation'],
    [/leaves out the steps --config's caller performs itself/, /if \[\[ -z "\$CONFIG_FILE" \]\]; then\n\s+echo "  \$next_step\. Add a Dockerfile/, 'the conditional next-steps list'],
  ];
  for (const [documented, implemented, what] of claims) {
    assert.match(comment, documented, `the usage comment does not describe ${what}`);
    assert.match(source, implemented, `the usage comment describes ${what}, which the script does not do`);
  }
});

test('init-project.sh never sources $HQ_ENV — the whole script, not just the usage comment', () => {
  // An environment file is data: executing it would expand a $, a
  // backtick or a $(...) in any value, and one of those values is a
  // password somebody invented (read_env_value above). The usage comment
  // test only covers the block above `set -euo pipefail`; this guards the
  // property everywhere else in the script too, including a comment that
  // could describe the file as sourced without the code actually doing it.
  const source = fs.readFileSync(SCRIPT_PATH, 'utf8');
  assert.doesNotMatch(source, /\bsource\s+"?\$HQ_ENV"?/, 'an environment file must be read as data, never executed');
  assert.doesNotMatch(source, /sourced above/, 'nothing in this script sources $HQ_ENV, so nothing should claim it does');
});
