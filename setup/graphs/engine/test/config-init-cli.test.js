'use strict';

// Drives the real scripts/init-project.sh --config entrypoint end to end
// (rather than only unit-testing the validation function it calls
// internally — see config-validate.test.js for that faster, more
// exhaustive coverage) so that invalid input is proven to produce no
// project registration and no provisioning side effect through the actual
// dispatch path, not just through the function that decides validity.
//
// Isolation: every run gets its own temp "projects" directory and its own
// temp services/scrummaster/config/projects.json fixture via the
// VERTAIR_PROJECTS_DIR / VERTAIR_PROJECTS_CONFIG overrides added to
// scripts/init-project.sh for exactly this purpose, plus a HQ_ENV pointed
// at a nonexistent path so the real ~/vertair/.env (if any exists on this
// host) is never sourced. No network call is made: GITHUB_URL is always
// left blank, and --connect-jira is never passed, so no Jira/GitHub
// service is ever contacted.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { validateConfigFile } = require('../lib/config/validate');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'init-project.sh');
const EXAMPLE_CONFIG_PATH = path.join(REPO_ROOT, 'scripts', 'init-project.example.json');

const VALID_CONFIG = {
  schemaVersion: 2,
  project: { name: 'acceptance-project', type: 'web', stack: 'node-express' },
};

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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

// scripts/init-project.sh creates the shared harness volume when it is
// absent, then the project's subdirectory of it, both through `docker`
// (Durable Agent Session Record REQ-01). This stand-in answers both without a
// daemon or the volume: `docker volume create` succeeds unless
// VERTAIR_TEST_HARNESS_VOLUME_CREATE_FAILS is set, `docker run` succeeds, and
// every call is logged to VERTAIR_TEST_DOCKER_ARGV.
function stubDockerForHarness(root) {
  const bin = path.join(root, 'docker-bin');
  fs.mkdirSync(bin, { recursive: true });
  const stub = path.join(bin, 'docker');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$VERTAIR_TEST_DOCKER_ARGV"',
    'if [[ "$1" == "volume" && "$2" == "create" ]]; then',
    '  [[ -n "${VERTAIR_TEST_HARNESS_VOLUME_CREATE_FAILS:-}" ]] && exit 1',
    '  exit 0',
    'fi',
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(stub, 0o755);
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}`, VERTAIR_TEST_DOCKER_ARGV: path.join(root, 'docker-argv.log') };
}

function makeIsolatedEnv(extra = {}) {
  const root = makeTempDir('vertair-config-init-');
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  const projectsConfigPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsConfigPath, JSON.stringify({ projects: [] }, null, 2));
  const env = {
    ...process.env,
    ...stubDockerForHarness(root),
    VERTAIR_PROJECTS_DIR: projectsDir,
    VERTAIR_PROJECTS_CONFIG: projectsConfigPath,
    HQ_ENV: path.join(root, 'nonexistent.env'),
    VERTAIR_CONFIG_FILE: writePlatformConfig(root),
    ...extra,
  };
  return { root, projectsDir, projectsConfigPath, env };
}

function writeConfigFile(root, name, content) {
  const filePath = path.join(root, name);
  if (typeof content === 'string') {
    fs.writeFileSync(filePath, content);
  } else if (Buffer.isBuffer(content)) {
    fs.writeFileSync(filePath, content);
  } else {
    fs.writeFileSync(filePath, JSON.stringify(content));
  }
  return filePath;
}

// stdin for a successful run: blank line answers the GitHub URL prompt,
// "y" answers the final "Continue? [y/N]" confirmation. Neither is one of
// the three config-driven decisions (name/type/stack), so both still
// prompt regardless of --config — only the prompts for those three
// decisions themselves are required to disappear.
const CONFIRM_STDIN = '\ny\n';

function runScript(args, { env, input = CONFIRM_STDIN } = {}) {
  const result = spawnSync('bash', [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    input,
    encoding: 'utf8',
    timeout: 15000,
  });
  return result;
}

function readProjectsConfig(projectsConfigPath) {
  return JSON.parse(fs.readFileSync(projectsConfigPath, 'utf8'));
}

// ---- explicit, versioned config input ----

test('a valid config initializes the project through the real entrypoint', () => {
  const { root, projectsDir, projectsConfigPath, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const result = runScript(['--config', configPath], { env });

  assert.equal(result.status, 0, result.stderr + result.stdout);
  const projectDir = path.join(projectsDir, 'acceptance-project');
  assert.ok(fs.existsSync(projectDir), 'project directory should be created');
  assert.ok(fs.existsSync(path.join(projectDir, 'src', 'package.json')), 'web boilerplate should be scaffolded');

  const registry = readProjectsConfig(projectsConfigPath);
  assert.ok(registry.projects.some((p) => p.name === 'acceptance-project'));
});

test('the shipped example config passes validation and drives the real entrypoint to success', () => {
  const validation = validateConfigFile(EXAMPLE_CONFIG_PATH);
  assert.equal(validation.valid, true, (validation.errors || []).join('; '));

  const { projectsDir, projectsConfigPath, env } = makeIsolatedEnv();

  const result = runScript(['--config', EXAMPLE_CONFIG_PATH], { env });

  assert.equal(result.status, 0, result.stderr + result.stdout);
  const projectName = validation.decisions.name;
  assert.ok(fs.existsSync(path.join(projectsDir, projectName)), 'project directory should be created');
  const registry = readProjectsConfig(projectsConfigPath);
  assert.ok(registry.projects.some((p) => p.name === projectName));
});

test('a missing config file is rejected before any project creation', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = path.join(root, 'does-not-exist.json');

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not found/);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

test('malformed JSON is rejected before any project creation', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', '{ this is not json');

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

test('a duplicate key is rejected before any project creation, even though JSON.parse alone would accept it', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const text = '{"schemaVersion":2,"project":{"name":"acceptance-project","type":"web","stack":"node-express","stack":"node-express"}}';
  const configPath = writeConfigFile(root, 'config.json', text);

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /duplicate key/);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

test('an unknown top-level field is rejected before any project creation', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', { ...VALID_CONFIG, unexpected: true });

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown field "unexpected"/);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

test('an unsupported schema version is rejected before any project creation', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', { ...VALID_CONFIG, schemaVersion: 99 });

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unsupported schemaVersion/);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

test('a wrong-typed field is rejected before any project creation', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', {
    schemaVersion: 2,
    project: { name: 12345, type: 'web', stack: 'node-express' },
  });

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /"project.name" must be a nonempty string/);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

test('a missing required field is rejected before any project creation', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', {
    schemaVersion: 2,
    project: { name: 'acceptance-project', type: 'web' },
  });

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing required field "project.stack"/);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

test('non-UTF-8 config content is rejected before any project creation', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const invalidUtf8 = Buffer.concat([
    Buffer.from('{"schemaVersion":2,"project":{"name":"'),
    Buffer.from([0xff, 0xfe]),
    Buffer.from('","type":"web","stack":"node-express"}}'),
  ]);
  const configPath = writeConfigFile(root, 'config.json', invalidUtf8);

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

test('shell syntax inside a config value is rejected as data, and never executes', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const sentinel = path.join(root, 'sentinel-should-not-exist');
  const configPath = writeConfigFile(root, 'config.json', {
    schemaVersion: 2,
    project: { name: 'acceptance-project', type: `web; touch ${sentinel}`, stack: 'node-express' },
  });

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not a supported deployment target/);
  assert.equal(fs.existsSync(sentinel), false, 'shell syntax embedded in config data must never execute');
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

// ---- deterministic project decisions ----

test('an unknown type is rejected and the diagnostic lists supported choices', () => {
  const { root, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', {
    schemaVersion: 2,
    project: { name: 'acceptance-project', type: 'spaceship', stack: 'node-express' },
  });

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not a supported deployment target/);
  assert.match(result.stderr, /web/);
});

test('an unknown stack is rejected and the diagnostic lists supported choices', () => {
  const { root, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', {
    schemaVersion: 2,
    project: { name: 'acceptance-project', type: 'web', stack: 'rust-actix' },
  });

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not a supported stack profile/);
  assert.match(result.stderr, /node-express/);
});

test('an incompatible target/stack pair is rejected', () => {
  const { root, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', {
    schemaVersion: 2,
    project: { name: 'acceptance-project', type: 'web', stack: 'python-flask' },
  });

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not a supported stack profile for target "web"/);
});

test('an unsafe name is rejected before any project creation', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', {
    schemaVersion: 2,
    project: { name: 'Not_Safe', type: 'web', stack: 'node-express' },
  });

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not a safe project name/);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

test('no prompt is issued for name, type, or stack when a valid config is supplied', () => {
  const { root, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const result = runScript(['--config', configPath], { env });

  assert.equal(result.status, 0, result.stderr + result.stdout);
  const combined = result.stdout + result.stderr;
  assert.doesNotMatch(combined, /Deployment target \(web\/mobile/);
  assert.doesNotMatch(combined, /Project name \(lowercase/);
});

test('a valid config run twice in separate clean environments produces matching project metadata', () => {
  const configRoot = makeTempDir('vertair-config-init-shared-config-');
  const configPath = writeConfigFile(configRoot, 'config.json', VALID_CONFIG);

  const envA = makeIsolatedEnv();
  const envB = makeIsolatedEnv();

  const resultA = runScript(['--config', configPath], { env: envA.env });
  const resultB = runScript(['--config', configPath], { env: envB.env });

  assert.equal(resultA.status, 0, resultA.stderr);
  assert.equal(resultB.status, 0, resultB.stderr);

  const identityA = JSON.parse(
    fs.readFileSync(path.join(envA.projectsDir, 'acceptance-project', '.vertair-config-identity.json'), 'utf8')
  );
  const identityB = JSON.parse(
    fs.readFileSync(path.join(envB.projectsDir, 'acceptance-project', '.vertair-config-identity.json'), 'utf8')
  );
  const expectedIdentity = { schemaVersion: 1, ...VALID_CONFIG.project };
  assert.deepEqual(identityA, expectedIdentity);
  assert.deepEqual(identityB, expectedIdentity);
});

// ---- unambiguous precedence and preserved defaults ----

test('a matching --deployment value is accepted alongside --config', () => {
  const { root, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const result = runScript(['--config', configPath, '--deployment', 'web'], { env });

  assert.equal(result.status, 0, result.stderr + result.stdout);
});

test('a conflicting --deployment value is rejected before any mutation', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const result = runScript(['--config', configPath, '--deployment', 'mobile'], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /conflicts with project\.type/);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

test('a conflicting --desktop-framework value is rejected before any mutation', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const result = runScript(['--config', configPath, '--desktop-framework', 'tauri'], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /conflicts with project\.type/);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

test('an environment variable cannot override a configured decision', () => {
  const { root, projectsDir, env } = makeIsolatedEnv({ DEPLOYMENT: 'mobile' });
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const result = runScript(['--config', configPath], { env });

  assert.equal(result.status, 0, result.stderr + result.stdout);
  const projectDir = path.join(projectsDir, 'acceptance-project');
  const identity = JSON.parse(fs.readFileSync(path.join(projectDir, '.vertair-config-identity.json'), 'utf8'));
  assert.equal(identity.type, 'web', 'the DEPLOYMENT environment variable must not override project.type');
});

test('without --config, the interactive flow still prompts and still works', () => {
  // An interactive run is asked for its GitHub URL only after the git
  // identity check (BF-088), so it is checked even though this run leaves
  // the URL blank and never commits. The identity is given here, since this
  // host may have none of its own.
  const { root, projectsDir, env } = makeIsolatedEnv({
    GIT_AUTHOR_NAME: 'Vertair Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Vertair Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  });
  void root;

  const result = runScript(['--deployment', 'web'], {
    env,
    input: 'interactive-project\n\ny\n', // project name, blank GitHub URL, confirm
  });

  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.ok(fs.existsSync(path.join(projectsDir, 'interactive-project')));
});

test('config alone (no --connect-jira) creates no Jira project or connection', () => {
  const { root, projectsConfigPath, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const result = runScript(['--config', configPath], { env });

  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.doesNotMatch(result.stdout, /Checking Jira/);
  const registry = readProjectsConfig(projectsConfigPath);
  const entry = registry.projects.find((p) => p.name === 'acceptance-project');
  assert.equal(entry.jiraProjectKey, null);
});

// ---- stable input across retries ----

test('retrying with the same config is idempotent — no duplicate registration, no repeated prompts', () => {
  const { root, projectsDir, projectsConfigPath, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const first = runScript(['--config', configPath], { env });
  assert.equal(first.status, 0, first.stderr + first.stdout);

  const second = runScript(['--config', configPath], { env });
  assert.equal(second.status, 0, second.stderr + second.stdout);
  assert.match(second.stdout, /resuming idempotently/);

  const registry = readProjectsConfig(projectsConfigPath);
  const matches = registry.projects.filter((p) => p.name === 'acceptance-project');
  assert.equal(matches.length, 1, 'retrying must not register a duplicate project');
  void projectsDir;
});

test('resuming an initialized project with different decisions is refused before further mutation', () => {
  // The shipped catalog has exactly one (type, stack) pair today, so two
  // independently-valid --config files can never disagree on type/stack
  // for the same name. This pre-seeds the identity marker a prior run
  // would have written under a different decision (e.g. before a catalog
  // change, or hand-edited) to exercise the real refusal code path in
  // scripts/init-project.sh against a genuine mismatch.
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const projectDir = path.join(projectsDir, 'acceptance-project');
  fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, '.vertair-config-identity.json'),
    JSON.stringify({ schemaVersion: 1, name: 'acceptance-project', type: 'web', stack: 'some-other-stack' })
  );
  const canary = path.join(projectDir, 'src', 'canary.txt');
  fs.writeFileSync(canary, 'pre-existing, must not be touched by a refused run');

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /different configuration/);
  assert.equal(fs.readFileSync(canary, 'utf8'), 'pre-existing, must not be touched by a refused run');
});

// ---- judgment for unanticipated problems ----

// Builds a curated PATH directory containing a symlink to every command
// found on the real PATH except `excludeName`, so a test can remove
// exactly one dependency (leaving bash/node/coreutils otherwise intact)
// rather than filtering out whole directories, which on a system where
// unrelated tools share a directory with the excluded command (e.g.
// jq and bash both under /usr/bin) would remove far more than intended.
function pathWithoutCommand(originalPath, excludeName) {
  const curatedDir = fs.mkdtempSync(path.join(os.tmpdir(), `vertair-path-no-${excludeName}-`));
  const seen = new Set();
  for (const dir of (originalPath || '').split(path.delimiter)) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry === excludeName || seen.has(entry)) continue;
      const src = path.join(dir, entry);
      try {
        fs.symlinkSync(src, path.join(curatedDir, entry));
        seen.add(entry);
      } catch {
        // duplicate/broken symlink target — skip, first match wins like PATH
      }
    }
  }
  return curatedDir;
}

test('a missing dependency this path needs is reported with a clear diagnostic before any mutation', () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  // Strip jq from PATH — the config-identity step depends on it —
  // so the failure exercised below is a genuine "command not found," not a
  // fabricated stub standing in for the real dependency check.
  const curatedPath = pathWithoutCommand(env.PATH, 'jq');

  const result = runScript(['--config', configPath], { env: { ...env, PATH: curatedPath } });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr || '', /requires 'jq'/);
  assert.deepEqual(fs.readdirSync(projectsDir), []);
});

// ---- stable input across retries: a genuine interruption ----

// The two "stable input across retries" tests above exercise the retry
// logic itself, but only against a synthetic starting state (a completed
// run, or a hand-written identity file) — neither ever actually interrupts
// a live scripts/init-project.sh process. This section drives a real
// --config run, kills it partway through, and then retries against
// whatever it genuinely left behind.

// Resolves `commandName` against `originalPath` the same way a shell would,
// for use as the delegate target of pathWithDelayedCommand below.
function findRealCommand(commandName, originalPath) {
  const result = spawnSync('sh', ['-c', `command -v ${commandName}`], {
    env: { PATH: originalPath },
    encoding: 'utf8',
  });
  const resolved = (result.stdout || '').trim();
  assert.ok(resolved, `could not resolve a real "${commandName}" on PATH for test setup`);
  return resolved;
}

// Like pathWithoutCommand, but instead of removing `commandName` outright,
// replaces it with a wrapper that sleeps for `delayMs` before delegating to
// the real binary. scripts/init-project.sh calls `git init` well after the
// config-identity write this section interrupts after, so slowing that one
// later step down gives a reliable multi-second window in which to detect
// the identity file and kill the process, instead of racing a run that
// would otherwise complete in well under a second.
function pathWithDelayedCommand(originalPath, commandName, delayMs) {
  const curatedDir = pathWithoutCommand(originalPath, commandName);
  const realCommand = findRealCommand(commandName, originalPath);
  const wrapperPath = path.join(curatedDir, commandName);
  fs.writeFileSync(
    wrapperPath,
    `#!/usr/bin/env bash\nsleep ${(delayMs / 1000).toFixed(3)}\nexec "${realCommand}" "$@"\n`
  );
  fs.chmodSync(wrapperPath, 0o755);
  return curatedDir;
}

function waitForFile(filePath, timeoutMs) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    (function check() {
      if (fs.existsSync(filePath)) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error(`timed out waiting for ${filePath}`));
      setTimeout(check, 20);
    })();
  });
}

function waitForExit(child) {
  return new Promise((resolve) => child.on('exit', resolve));
}

test('a genuine interrupt after registration, then a retry with the same config: no duplicate registration, no repeated selection prompts; a further retry with a changed decision against that state is refused', async () => {
  const { root, projectsDir, projectsConfigPath, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);
  const projectDir = path.join(projectsDir, 'acceptance-project');
  const identityPath = path.join(projectDir, '.vertair-config-identity.json');

  // Spawn the real entrypoint (not spawnSync — this run must be killed
  // mid-flight), with `git` slowed down on PATH so the interrupt below
  // lands reliably after the config-identity write but before completion.
  const delayedPath = pathWithDelayedCommand(env.PATH, 'git', 2000);
  const child = spawn('bash', [SCRIPT_PATH, '--config', configPath], {
    cwd: REPO_ROOT,
    env: { ...env, PATH: delayedPath },
    // Own process group, so killing the group also kills any descendant
    // (the delayed-git wrapper's `sleep`, or git itself) instead of
    // orphaning it to finish writing in the background after the kill.
    detached: true,
  });
  child.stdin.write(CONFIRM_STDIN);
  child.stdin.end();

  await waitForFile(identityPath, 10000);
  process.kill(-child.pid, 'SIGKILL');
  await waitForExit(child);

  assert.ok(fs.existsSync(identityPath), 'the interrupted run must have written the config identity before being killed');

  // Retry with the same config: idempotent resume, no duplicate
  // registration, no repeated prompt for name/type/stack.
  const retry = runScript(['--config', configPath], { env });
  assert.equal(retry.status, 0, retry.stderr + retry.stdout);
  assert.match(retry.stdout, /resuming idempotently/);
  const retryOutput = retry.stdout + retry.stderr;
  assert.doesNotMatch(retryOutput, /Deployment target \(web\/mobile/);
  assert.doesNotMatch(retryOutput, /Project name \(lowercase/);

  const registryAfterRetry = readProjectsConfig(projectsConfigPath);
  const matchesAfterRetry = registryAfterRetry.projects.filter((p) => p.name === 'acceptance-project');
  assert.equal(matchesAfterRetry.length, 1, 'the retry after a genuine interrupt must not register a duplicate project');

  // Against that same (now-completed) state, a further retry with a
  // changed decision must be refused before any further mutation. The
  // shipped catalog has exactly one (type, stack) pair, so — the same way
  // the synthetic "resuming ... different decisions" test above does — the
  // conflicting prior decision is simulated by tampering the identity
  // record directly, standing in for what a run under a different catalog
  // version would have left behind.
  fs.writeFileSync(
    identityPath,
    JSON.stringify({ schemaVersion: 1, name: 'acceptance-project', type: 'web', stack: 'some-other-stack' })
  );
  const canary = path.join(projectDir, 'src', 'canary.txt');
  fs.writeFileSync(canary, 'pre-existing, must not be touched by a refused run');

  const refused = runScript(['--config', configPath], { env });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /different configuration/);
  assert.equal(fs.readFileSync(canary, 'utf8'), 'pre-existing, must not be touched by a refused run');

  const registryAfterRefusal = readProjectsConfig(projectsConfigPath);
  const matchesAfterRefusal = registryAfterRefusal.projects.filter((p) => p.name === 'acceptance-project');
  assert.equal(matchesAfterRefusal.length, 1, 'a refused retry must not mutate the registry');
});

// ---- Memory's shared harness volume (Durable Agent Session Record REQ-01) ----

function dockerCalls(env) {
  return fs.existsSync(env.VERTAIR_TEST_DOCKER_ARGV)
    ? fs.readFileSync(env.VERTAIR_TEST_DOCKER_ARGV, 'utf8').trim().split('\n').filter(Boolean)
    : [];
}

test('with no shared harness volume the script creates it, makes the subdirectory without Memory\'s image, and generates the project (BF-048)', () => {
  const { root, projectsDir, projectsConfigPath, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const result = runScript(['--config', configPath], { env });
  assert.equal(result.status, 0, result.stderr + result.stdout);

  // Nothing asks whether the volume exists: it is created, then the
  // subdirectory is made in it, in that order.
  const calls = dockerCalls(env);
  assert.ok(!calls.some((call) => call.startsWith('volume inspect')), calls.join('\n'));
  const create = calls.indexOf('volume create vertair-harness');
  const run = calls.findIndex((call) => call.startsWith('run '));
  assert.ok(create >= 0, `the volume is created: ${calls.join('\n')}`);
  assert.ok(run > create, `the subdirectory is made after the volume is created: ${calls.join('\n')}`);
  // Memory need not have run: its image is never used.
  assert.doesNotMatch(calls.join('\n'), /vertair-memory/);
  assert.match(calls[run], / redis:7-alpine /);
  assert.match(calls[run], /-v vertair-harness:\/harness/);
  assert.match(calls[run], / acceptance-project$/);

  // The project is generated.
  assert.ok(fs.existsSync(path.join(projectsDir, 'acceptance-project', 'docker-compose.yml')));
  assert.equal(readProjectsConfig(projectsConfigPath).projects.filter((p) => p.name === 'acceptance-project').length, 1);
  assert.doesNotMatch(result.stderr, /Memory/);
});

test('a failed docker volume create stops the run before the subdirectory or the compose file (BF-048)', () => {
  const { root, projectsDir, env } = makeIsolatedEnv({ VERTAIR_TEST_HARNESS_VOLUME_CREATE_FAILS: '1' });
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const result = runScript(['--config', configPath], { env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /could not create the shared harness volume 'vertair-harness'/);
  const calls = dockerCalls(env);
  assert.ok(calls.includes('volume create vertair-harness'), calls.join('\n'));
  assert.ok(!calls.some((call) => call.startsWith('run ')), 'no subdirectory is made');
  assert.equal(fs.existsSync(path.join(projectsDir, 'acceptance-project', 'docker-compose.yml')), false, 'no compose file is generated');
  assert.doesNotMatch(result.stdout, /Harness volume:/);
});

test("the generated compose file mounts the project's own subdirectory of the shared volume at the harness's projects/ directory only", () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const result = runScript(['--config', configPath], { env });
  assert.equal(result.status, 0, result.stderr + result.stdout);

  const compose = fs.readFileSync(path.join(projectsDir, 'acceptance-project', 'docker-compose.yml'), 'utf8');
  assert.match(compose, /- type: volume\n\s+source: harness\n\s+target: \/home\/vertair\/\.claude\/projects\n\s+volume:\n\s+subpath: acceptance-project\n/);
  assert.match(compose, /\nvolumes:\n  harness:\n    external: true\n    name: vertair-harness\n/);
  // Nothing else of the harness's configuration directory is mounted.
  assert.equal((compose.match(/\.claude/g) || []).length, 1);

  const run = dockerCalls(env).find((call) => call.startsWith('run '));
  assert.ok(run, 'the subdirectory is created through docker run');
  assert.match(run, /-v vertair-harness:\/harness/);
  // The subdirectory is owned by the checkout's owner, whatever uid runs this
  // suite (BF-002), never a hard-coded 1000:1000.
  const src = fs.statSync(path.join(projectsDir, 'acceptance-project', 'src'));
  assert.ok(run.includes(`chown ${src.uid}:${src.gid} `), run);
  assert.match(run, / acceptance-project$/);
});

test("a re-run creates the project's subdirectory again and leaves an existing compose file untouched", () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);
  assert.equal(runScript(['--config', configPath], { env }).status, 0);
  const composePath = path.join(projectsDir, 'acceptance-project', 'docker-compose.yml');
  const before = fs.readFileSync(composePath, 'utf8');
  fs.writeFileSync(env.VERTAIR_TEST_DOCKER_ARGV, '');

  const retry = runScript(['--config', configPath], { env });
  assert.equal(retry.status, 0, retry.stderr + retry.stdout);
  assert.ok(dockerCalls(env).some((call) => call.startsWith('run ') && call.endsWith(' acceptance-project')));
  assert.equal(fs.readFileSync(composePath, 'utf8'), before);
});

// ---- Roster Changes REQ-06: registration lists every installed agent ----

const CORE_MODULE_MANIFEST = path.join(REPO_ROOT, 'setup', 'modules', 'core', 'package.json');
const CORE_PROJECT_AGENTS = ['refinement-agent', 'backend-agent', 'frontend-agent', 'devops-agent'];

// A modules directory holding the real core module's manifest and a test
// module that offers one more agent, for VERTAIR_MODULES_PATH to name.
function writeModulesWithTestModule(root) {
  const modules = path.join(root, 'modules');
  fs.mkdirSync(path.join(modules, 'core'), { recursive: true });
  fs.copyFileSync(CORE_MODULE_MANIFEST, path.join(modules, 'core', 'package.json'));
  fs.mkdirSync(path.join(modules, 'extra'), { recursive: true });
  fs.writeFileSync(path.join(modules, 'extra', 'package.json'), JSON.stringify({
    name: 'test-extra-agents',
    version: '1.0.0',
    keywords: ['standardagent'],
    standardagent: { entryAgents: ['extra-agent'] },
    vertair: {
      specVersion: '0.2.0',
      agents: {
        'extra-agent': {
          displayName: 'Extra Agent',
          routing: { channelSuffix: 'extra' },
          agentCard: { name: 'Extra Agent', description: 'A test agent.' },
          definition: 'definitions.ts',
        },
      },
    },
  }));
  // A directory with no manifest is not a module and offers nothing.
  fs.mkdirSync(path.join(modules, 'not-a-module'), { recursive: true });
  return modules;
}

function registeredAgents(projectsConfigPath) {
  const [project] = readProjectsConfig(projectsConfigPath).projects.filter((p) => p.name === 'acceptance-project');
  return project.agents;
}

test('registration lists the installed project agents from the manifests under VERTAIR_MODULES_PATH: a test module joins the core four, and no PM Agent is listed', () => {
  const { root, projectsConfigPath, env } = makeIsolatedEnv();
  const modules = writeModulesWithTestModule(root);
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const result = runScript(['--config', configPath], { env: { ...env, VERTAIR_MODULES_PATH: modules } });

  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(registeredAgents(projectsConfigPath), [...CORE_PROJECT_AGENTS, 'extra-agent']);
  assert.ok(!registeredAgents(projectsConfigPath).some((id) => id.startsWith('pm-')));
});

test('with VERTAIR_MODULES_PATH unset, registration reads the checkout\'s setup/modules, never /agent-docs/modules', () => {
  const { root, projectsConfigPath, env } = makeIsolatedEnv();
  const { VERTAIR_MODULES_PATH: _inherited, ...withoutPath } = env;
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const result = runScript(['--config', configPath], { env: withoutPath });

  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(registeredAgents(projectsConfigPath), CORE_PROJECT_AGENTS);
  // The checkout's manifest is the source: its project agents are exactly the entries not marked false.
  const manifest = JSON.parse(fs.readFileSync(CORE_MODULE_MANIFEST, 'utf8'));
  const expected = Object.entries(manifest.vertair.agents)
    .filter(([, entry]) => entry.assignableByRefinement !== false).map(([id]) => id);
  assert.deepEqual(registeredAgents(projectsConfigPath), expected);
  // The Quality Engineer and the Archivist are installed modules, marked
  // `assignableByRefinement: false`, so a project registered after they are
  // added lists neither (Quality Engineer REQ-01; Archivist REQ-01).
  for (const id of ['quality-engineer-agent', 'archivist-agent']) {
    assert.ok(!registeredAgents(projectsConfigPath).includes(id), `${id} is not registered with a project`);
  }
});

test('registration refuses, naming the directory, when VERTAIR_MODULES_PATH holds no manifest', () => {
  const { root, projectsConfigPath, env } = makeIsolatedEnv();
  const empty = path.join(root, 'empty-modules');
  fs.mkdirSync(empty);
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  const result = runScript(['--config', configPath], { env: { ...env, VERTAIR_MODULES_PATH: empty } });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no module manifest/);
  assert.match(result.stderr, new RegExp(empty.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.deepEqual(readProjectsConfig(projectsConfigPath).projects, []);
});

test("the generated compose mounts setup at /agent-docs and no longer mounts the agent catalog", () => {
  const { root, projectsDir, env } = makeIsolatedEnv();
  const configPath = writeConfigFile(root, 'config.json', VALID_CONFIG);

  assert.equal(runScript(['--config', configPath], { env }).status, 0);

  const compose = fs.readFileSync(path.join(projectsDir, 'acceptance-project', 'docker-compose.yml'), 'utf8');
  assert.match(compose, /- \.\.\/\.\.\/setup:\/agent-docs:ro\n/);
  assert.doesNotMatch(compose, /agent-config|agents\.json/);
});
