'use strict';

// scripts/startup/derive-env.sh, driven for real against a temporary
// checkout: the step that turns the single platform .env an operator
// edits into each service's own environment file.
//
// The value that matters most here is VERTAIR_HOME. ScrumMaster's compose
// file resolves /projects and /agent-docs from
// ${VERTAIR_HOME:-$HOME/vertair}, and the daemon evaluates that on the
// host; left unset, the daemon creates two empty directories and
// ScrumMaster comes up healthy and blind.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const DERIVE_ENV = path.join(REPO_ROOT, 'scripts', 'startup', 'derive-env.sh');
const ENV_TEMPLATE = path.join(REPO_ROOT, '.env.template');
const REAL_SM_ENV_EXAMPLE = path.join(REPO_ROOT, 'services', 'scrummaster', '.env.example');

const PLATFORM_ENV = [
  'ANTHROPIC_API_KEY=sk-ant-test-not-a-real-key',
  'GH_TOKEN=github_pat_test_not_a_real_token',
  'VERTAIR_ADMIN_USER=operator',
  'VERTAIR_ADMIN_EMAIL=operator@example.invalid',
  'VERTAIR_ADMIN_PASSWORD=a-test-only-password',
  'PGPASSWORD=a-test-only-pg-password',
  'DJANGO_SECRET_KEY=a-test-only-django-key',
  'MEMORY_PGPASSWORD=a-test-only-memory-pg-password',
  'MEMORY_DJANGO_SECRET_KEY=a-test-only-memory-django-key',
  'ASSERTION_RELAY_SECRET=a-test-only-assertion-relay-secret',
].join('\n') + '\n';

// The platform configuration derive-env.sh reads the authentication method
// from, through load_decisions and validate-config.sh, to name the PM Agents'
// harness credential. That script runs the validator out of $VERTAIR_ROOT/setup,
// so the fixture root links the real one (startup-env.test.js's pattern).
function writeConfig(root, authMethod) {
  fs.writeFileSync(path.join(root, 'vertair.config.json'), JSON.stringify({
    schemaVersion: 2,
    authMethod,
    project: { name: 'acceptance-project', type: 'web', stack: 'node-express' },
    repository: { url: 'https://github.com/an-org/a-repo.git' },
  }));
  fs.symlinkSync(path.join(REPO_ROOT, 'setup'), path.join(root, 'setup'));
}

function makeRoot({ platformEnv = PLATFORM_ENV, scrummasterEnv = null, authMethod = 'api-key' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-derive-env-'));
  writeConfig(root, authMethod);
  fs.mkdirSync(path.join(root, 'services', 'core'), { recursive: true });
  fs.mkdirSync(path.join(root, 'services', 'scrummaster'), { recursive: true });
  fs.mkdirSync(path.join(root, 'services', 'memory'), { recursive: true });
  fs.writeFileSync(path.join(root, '.env'), platformEnv);
  fs.copyFileSync(ENV_TEMPLATE, path.join(root, '.env.template'));
  fs.copyFileSync(REAL_SM_ENV_EXAMPLE, path.join(root, 'services', 'scrummaster', '.env.example'));
  if (scrummasterEnv !== null) {
    fs.writeFileSync(path.join(root, 'services', 'scrummaster', '.env'), scrummasterEnv);
  }
  return root;
}

function run(root) {
  return spawnSync('bash', [DERIVE_ENV], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, VERTAIR_ROOT: root, VERTAIR_STATE_DIR: path.join(root, '.vertair') },
  });
}

function parseEnvFile(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line || line.trimStart().startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i === -1) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1);
  }
  return out;
}

test("the core service's environment file carries its database, Redis and Django settings", () => {
  const root = makeRoot();
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);

  const derived = parseEnvFile(path.join(root, 'services', 'core', '.env'));
  assert.equal(derived.PGPASSWORD, 'a-test-only-pg-password');
  assert.equal(derived.DJANGO_SECRET_KEY, 'a-test-only-django-key');
  // Not set in the platform .env, so these come from the contract's defaults.
  assert.equal(derived.PGUSER, 'workitem');
  assert.equal(derived.PGDATABASE, 'workitem');
  assert.equal(derived.PGHOST, 'core-postgres');
  assert.equal(derived.PGPORT, '5432');
  assert.equal(derived.REDIS_HOST, 'vertair-redis');
  assert.equal(derived.PORT, '9100');
});

test('an operator override in the platform .env wins over the contract default', () => {
  const root = makeRoot({ platformEnv: PLATFORM_ENV + 'PGUSER=chosen-role\nPGDATABASE=chosen-db\n' });
  assert.equal(run(root).status, 0);
  const derived = parseEnvFile(path.join(root, 'services', 'core', '.env'));
  assert.equal(derived.PGUSER, 'chosen-role');
  assert.equal(derived.PGDATABASE, 'chosen-db');
});

// BUGFIXES.md BF-01 Pass 1 audit row 1: workitems/jira_interpret.py and
// workitems/webhook_consumer.py read these JIRA_*_FIELD_ID variables via
// os.environ, but the documented startup flow never carried them from the
// platform .env into the core service's own .env — they always saw
// unconfigured ids. This is the full list jira_interpret.py and
// webhook_consumer.py read (Story fields, the five BF-01 Release fields,
// and the Agent/Blocked fields).
const ALL_JIRA_FIELD_ID_VARS = [
  'JIRA_AGENT_FIELD_ID', 'JIRA_BLOCKED_FIELD_ID',
  'JIRA_VALUE_HYPOTHESIS_FIELD_ID', 'JIRA_TEST_MEASUREMENT_FIELD_ID', 'JIRA_BEHAVIOR_FIELD_ID',
  'JIRA_AC_FIELD_ID', 'JIRA_CONSTRAINTS_FIELD_ID', 'JIRA_EDGE_CASES_FIELD_ID', 'JIRA_OUT_OF_SCOPE_FIELD_ID',
  'JIRA_TARGET_PROJECT_FIELD_ID', 'JIRA_RELEASE_NOTES_FIELD_ID', 'JIRA_CANDIDATE_SHA_FIELD_ID',
  'JIRA_BUILD_IDENTIFIER_FIELD_ID', 'JIRA_PREVIEW_URL_FIELD_ID',
];

test('a JIRA_*_FIELD_ID set in the platform .env is carried into the core service .env, and an unset one is left out entirely', () => {
  const root = makeRoot({
    platformEnv: PLATFORM_ENV + 'JIRA_BEHAVIOR_FIELD_ID=customfield_10050\nJIRA_TARGET_PROJECT_FIELD_ID=customfield_10060\n',
  });
  assert.equal(run(root).status, 0);
  const derived = parseEnvFile(path.join(root, 'services', 'core', '.env'));
  assert.equal(derived.JIRA_BEHAVIOR_FIELD_ID, 'customfield_10050');
  assert.equal(derived.JIRA_TARGET_PROJECT_FIELD_ID, 'customfield_10060');
  // Not set in the platform .env — a local-mode-only deployment must see
  // no trace of them, not even an empty assignment.
  for (const name of ALL_JIRA_FIELD_ID_VARS) {
    if (name === 'JIRA_BEHAVIOR_FIELD_ID' || name === 'JIRA_TARGET_PROJECT_FIELD_ID') continue;
    assert.equal(name in derived, false, `${name} should not appear when unset in the platform .env`);
  }
});

test('every JIRA_*_FIELD_ID the core service reads is wired through when the platform .env sets it', () => {
  const extra = ALL_JIRA_FIELD_ID_VARS.map((name, i) => `${name}=customfield_${10000 + i}`).join('\n') + '\n';
  const root = makeRoot({ platformEnv: PLATFORM_ENV + extra });
  assert.equal(run(root).status, 0);
  const derived = parseEnvFile(path.join(root, 'services', 'core', '.env'));
  ALL_JIRA_FIELD_ID_VARS.forEach((name, i) => {
    assert.equal(derived[name], `customfield_${10000 + i}`, `${name} was not carried into the core service .env`);
  });
});

test('WEBHOOK_SECRET set in the platform .env is carried into the core service .env, and an unset one is left out entirely', () => {
  const withSecret = makeRoot({ platformEnv: PLATFORM_ENV + 'WEBHOOK_SECRET=a-test-only-webhook-secret\n' });
  assert.equal(run(withSecret).status, 0);
  const derivedWithSecret = parseEnvFile(path.join(withSecret, 'services', 'core', '.env'));
  assert.equal(derivedWithSecret.WEBHOOK_SECRET, 'a-test-only-webhook-secret');

  const withoutSecret = makeRoot();
  assert.equal(run(withoutSecret).status, 0);
  const derivedWithoutSecret = parseEnvFile(path.join(withoutSecret, 'services', 'core', '.env'));
  assert.equal('WEBHOOK_SECRET' in derivedWithoutSecret, false, 'WEBHOOK_SECRET should not appear when unset in the platform .env');
});

// V5.1 REQ-06: services/core/workitems/jira_client.py authenticates from the
// platform .env's own JIRA_URL/JIRA_EMAIL/JIRA_TOKEN (its REQUIRED_ENV), so
// derivation has to carry them the same way it carries the field ids.
// startup-env.test.js reads the JIRA_CREDENTIAL_VARS array literal out of the
// script, which proves the set is declared; this runs the script and proves the
// set is delivered.
const ALL_JIRA_CREDENTIAL_VARS = ['JIRA_URL', 'JIRA_EMAIL', 'JIRA_TOKEN'];

test('a Jira credential set in the platform .env is carried into the core service .env, and an unset one is left out entirely', () => {
  const values = {
    JIRA_URL: 'https://jira.example.invalid',
    JIRA_EMAIL: 'operator@example.invalid',
    JIRA_TOKEN: 'a-test-only-jira-token',
  };
  const withCredentials = makeRoot({
    platformEnv: PLATFORM_ENV + ALL_JIRA_CREDENTIAL_VARS.map((name) => `${name}=${values[name]}`).join('\n') + '\n',
  });
  const result = run(withCredentials);
  assert.equal(result.status, 0, result.stderr);
  const derivedWith = parseEnvFile(path.join(withCredentials, 'services', 'core', '.env'));
  for (const name of ALL_JIRA_CREDENTIAL_VARS) {
    assert.equal(derivedWith[name], values[name], `${name} was not carried into the core service .env`);
  }

  // Not set in the platform .env — a local-mode-only deployment must see no
  // trace of them, not even an empty assignment, because jira_client.py's
  // REQUIRED_ENV check treats an empty value and an absent one alike and the
  // derived file is what distinguishes a configured deployment from a bare one.
  const withoutCredentials = makeRoot();
  assert.equal(run(withoutCredentials).status, 0);
  const derivedWithout = parseEnvFile(path.join(withoutCredentials, 'services', 'core', '.env'));
  for (const name of ALL_JIRA_CREDENTIAL_VARS) {
    assert.equal(name in derivedWithout, false, `${name} should not appear when unset in the platform .env`);
  }
});

// The memory-indexer's CPU limit and embedding threads: services/memory/
// docker-compose.yml interpolates both from services/memory/.env, defaulting
// each to 2. Set in the platform .env, they are carried through; unset, the
// derived file carries neither, so it is the same file as before they existed.
test('the memory-indexer caps set in the platform .env reach the memory .env, and unset ones are left out entirely', () => {
  const withCaps = makeRoot({ platformEnv: PLATFORM_ENV + 'MEMORY_INDEXER_CPUS=4\nMEMORY_INDEXER_EMBED_THREADS=4\n' });
  assert.equal(run(withCaps).status, 0);
  const derived = parseEnvFile(path.join(withCaps, 'services', 'memory', '.env'));
  assert.equal(derived.MEMORY_INDEXER_CPUS, '4');
  assert.equal(derived.MEMORY_INDEXER_EMBED_THREADS, '4');
  // Never under MEMORY_EMBED_THREADS: every Memory service reads this file
  // as its env_file, and memory-api's query embedding stays uncapped.
  assert.equal('MEMORY_EMBED_THREADS' in derived, false);
  assert.equal('MEMORY_INDEXER_CPUS' in parseEnvFile(path.join(withCaps, 'services', 'core', '.env')), false);

  const withoutCaps = makeRoot({ platformEnv: PLATFORM_ENV + 'MEMORY_INDEXER_CPUS=\n' });
  assert.equal(run(withoutCaps).status, 0);
  const derivedWithout = parseEnvFile(path.join(withoutCaps, 'services', 'memory', '.env'));
  assert.equal('MEMORY_INDEXER_CPUS' in derivedWithout, false, 'a blank MEMORY_INDEXER_CPUS should not appear');
  assert.equal('MEMORY_INDEXER_EMBED_THREADS' in derivedWithout, false, 'an unset MEMORY_INDEXER_EMBED_THREADS should not appear');
});

test("ScrumMaster's environment file gets VERTAIR_HOME set to the checkout's own path", () => {
  const root = makeRoot();
  assert.equal(run(root).status, 0);
  const derived = parseEnvFile(path.join(root, 'services', 'scrummaster', '.env'));
  assert.equal(derived.VERTAIR_HOME, root);
  assert.equal(derived.REDIS_HOST, 'vertair-redis');
  assert.equal(derived.PORT, '9000');
});

test("an absent ScrumMaster .env is seeded from the service's own .env.example", () => {
  const root = makeRoot();
  assert.equal(run(root).status, 0);
  const text = fs.readFileSync(path.join(root, 'services', 'scrummaster', '.env'), 'utf8');
  // v5.1 REQ-06 removed ScrumMaster's tracker variables from this template, so
  // the seeded file is checked against keys it still declares.
  assert.match(text, /PROJECTS_BASE_PATH=/, 'the example file\'s own keys should still be there');
  assert.match(text, /STREAM_RETENTION_DAYS=/);
});

test('an existing ScrumMaster .env keeps every value this flow does not own', () => {
  // scripts/create-jira-fields.sh and scripts/init-project.sh both write
  // into this file — v5.1 REQ-06 removed the tracker variables from the
  // template, not from those scripts. Derivation must never be the thing that
  // loses a value another writer put there.
  const existing = [
    'JIRA_AGENT_FIELD_ID=customfield_10099',
    'WEBHOOK_SECRET=an-existing-secret',
    'VERTAIR_HOME=/somewhere/stale',
    'REDIS_HOST=stale-host',
  ].join('\n') + '\n';
  const root = makeRoot({ scrummasterEnv: existing });
  assert.equal(run(root).status, 0);
  const derived = parseEnvFile(path.join(root, 'services', 'scrummaster', '.env'));
  assert.equal(derived.JIRA_AGENT_FIELD_ID, 'customfield_10099');
  assert.equal(derived.WEBHOOK_SECRET, 'an-existing-secret');
  assert.equal(derived.VERTAIR_HOME, root, 'a stale VERTAIR_HOME must be corrected');
  assert.equal(derived.REDIS_HOST, 'vertair-redis');
});

// --- ScrumMaster's CI address (Delivery Monitoring D1, part 2) ---
// ScrumMaster refuses to start without JENKINS_URL (REQ-09), and a fresh
// install's file starts as a copy of .env.example, where it is empty. Startup
// fills in Jenkins' container name on the vertair network, never the platform
// .env's public address, and keeps any value already there.
const SM_JENKINS_URL = 'http://vertair-jenkins:8080';
const PUBLIC_JENKINS_URL = 'https://jenkins.example.invalid';

function scrummasterEnvText(root) {
  return fs.readFileSync(path.join(root, 'services', 'scrummaster', '.env'), 'utf8');
}

function jenkinsUrlLines(text) {
  return text.split('\n').filter((l) => /^\s*JENKINS_URL=/.test(l));
}

test("a fresh install's ScrumMaster .env gets Jenkins' address on the vertair network, not the platform's public one", () => {
  const root = makeRoot({ platformEnv: PLATFORM_ENV + `JENKINS_URL=${PUBLIC_JENKINS_URL}\n` });
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  const text = scrummasterEnvText(root);
  assert.deepEqual(jenkinsUrlLines(text), [`JENKINS_URL=${SM_JENKINS_URL}`]);
  assert.equal(text.includes(PUBLIC_JENKINS_URL), false, "the platform .env's public address reached ScrumMaster's file");
  assert.match(result.stdout, new RegExp(`set JENKINS_URL=${SM_JENKINS_URL} in `));
});

for (const [label, value] of [
  ['empty', ''],
  ['only blanks', '   \t'],
  // Two quotation marks are no value (Delivery Monitoring audit F6): dotenv
  // reads each as empty or blank, so ScrumMaster would refuse to start.
  ['two double quotation marks', '""'],
  ['two single quotation marks', "''"],
  ['two double quotation marks with blanks around them', '  ""  '],
  ['two single quotation marks with blanks around them', "  ''  "],
  ['two double quotation marks with blanks inside', '"  \t "'],
  ['two single quotation marks with blanks inside', "' \t  '"],
  ['two double quotation marks with blanks around and inside', ' " " \t'],
  ['two single quotation marks with blanks around and inside', "\t' ' "],
]) {
  test(`a ScrumMaster .env whose JENKINS_URL is ${label} gets the address, on exactly one line`, () => {
    const root = makeRoot({ scrummasterEnv: `PORT=9000\nJENKINS_URL=${value}\nSTREAM_RETENTION_DAYS=7\n` });
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);
    const text = scrummasterEnvText(root);
    assert.deepEqual(jenkinsUrlLines(text), [`JENKINS_URL=${SM_JENKINS_URL}`]);
    assert.equal(parseEnvFile(path.join(root, 'services', 'scrummaster', '.env')).STREAM_RETENTION_DAYS, '7');
  });
}

test('a ScrumMaster .env with no JENKINS_URL line gets the address', () => {
  const root = makeRoot({ scrummasterEnv: 'PORT=9000\nSTREAM_RETENTION_DAYS=7\n' });
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(jenkinsUrlLines(scrummasterEnvText(root)), [`JENKINS_URL=${SM_JENKINS_URL}`]);
});

test('a JENKINS_URL already in the ScrumMaster .env is kept byte for byte and never printed', () => {
  // A value that may carry a credential, as a hand-set address can.
  const existing = 'JENKINS_URL=https://ci-user:a-test-only-jenkins-token@ci.example.invalid:8443';
  const root = makeRoot({ scrummasterEnv: `PORT=9000\n${existing}\n` });
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(jenkinsUrlLines(scrummasterEnvText(root)), [existing]);
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(output.includes('a-test-only-jenkins-token'), false, 'the existing value reached the step output');
  assert.equal(output.includes('ci.example.invalid'), false, 'the existing value reached the step output');
  assert.equal(output.includes('JENKINS_URL'), false, 'a line was logged although no value was set');
});

for (const [label, quoted] of [
  ['double', '"https://ci-user:a-test-only-jenkins-token@ci.example.invalid:8443"'],
  ['single', "'https://ci-user:a-test-only-jenkins-token@ci.example.invalid:8443'"],
  ['double, with blanks inside', '" https://ci-user:a-test-only-jenkins-token@ci.example.invalid:8443 "'],
]) {
  test(`a JENKINS_URL in ${label} quotation marks is a value: kept byte for byte and never printed`, () => {
    const existing = `JENKINS_URL=${quoted}`;
    const root = makeRoot({ scrummasterEnv: `PORT=9000\n${existing}\n` });
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(jenkinsUrlLines(scrummasterEnvText(root)), [existing]);
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(output.includes('a-test-only-jenkins-token'), false, 'the existing value reached the step output');
    assert.equal(output.includes('ci.example.invalid'), false, 'the existing value reached the step output');
    assert.equal(output.includes('JENKINS_URL'), false, 'a line was logged although no value was set');
  });
}

test('a second run leaves the filled-in JENKINS_URL unchanged and logs nothing about it', () => {
  const root = makeRoot();
  assert.equal(run(root).status, 0);
  const first = scrummasterEnvText(root);
  const second = run(root);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(scrummasterEnvText(root), first);
  assert.deepEqual(jenkinsUrlLines(first), [`JENKINS_URL=${SM_JENKINS_URL}`]);
  assert.equal(`${second.stdout}${second.stderr}`.includes('JENKINS_URL'), false);
});

test('running twice leaves exactly the same files, with no duplicated assignments', () => {
  const root = makeRoot();
  assert.equal(run(root).status, 0);
  const first = {
    wis: fs.readFileSync(path.join(root, 'services', 'core', '.env'), 'utf8'),
    sm: fs.readFileSync(path.join(root, 'services', 'scrummaster', '.env'), 'utf8'),
  };
  assert.equal(run(root).status, 0);
  const second = {
    wis: fs.readFileSync(path.join(root, 'services', 'core', '.env'), 'utf8'),
    sm: fs.readFileSync(path.join(root, 'services', 'scrummaster', '.env'), 'utf8'),
  };
  assert.equal(second.wis, first.wis);
  assert.equal(second.sm, first.sm);
  const homeAssignments = second.sm.split('\n').filter((l) => l.startsWith('VERTAIR_HOME='));
  assert.equal(homeAssignments.length, 1);
});

test('both derived files are written owner-readable only', () => {
  const root = makeRoot();
  assert.equal(run(root).status, 0);
  for (const file of [
    path.join(root, 'services', 'core', '.env'),
    path.join(root, 'services', 'scrummaster', '.env'),
  ]) {
    assert.equal(fs.statSync(file).mode & 0o077, 0, `${file} must not be group- or world-readable`);
  }
});

test('no secret reaches the step output', () => {
  // JIRA_TOKEN is added to this root's platform .env rather than to
  // PLATFORM_ENV, which the Jira-credential test above needs to stay free of
  // them. It belongs here because derivation carries it like any other
  // credential, so it is leakable like any other, and it is the one this stage
  // introduced (V5.1 audit row 54).
  const root = makeRoot({ platformEnv: PLATFORM_ENV + 'JIRA_TOKEN=a-test-only-jira-token\n' });
  const result = run(root);
  const output = `${result.stdout}${result.stderr}`;
  for (const secret of ['a-test-only-pg-password', 'a-test-only-django-key', 'github_pat_test_not_a_real_token',
    'a-test-only-jira-token']) {
    assert.equal(output.includes(secret), false);
  }
});

test('a quoted value in the platform .env is unquoted the way Compose unquotes it', () => {
  const root = makeRoot({ platformEnv: PLATFORM_ENV.replace('PGPASSWORD=a-test-only-pg-password', 'PGPASSWORD="a quoted password"') });
  assert.equal(run(root).status, 0);
  const derived = parseEnvFile(path.join(root, 'services', 'core', '.env'));
  assert.equal(derived.PGPASSWORD, 'a quoted password');
});

test('ASSERTION_RELAY_SECRET reaches the core and memory environment files and no other derived file (I-52)', () => {
  const root = makeRoot();
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  const secret = 'a-test-only-assertion-relay-secret';
  assert.equal(parseEnvFile(path.join(root, 'services', 'core', '.env')).ASSERTION_RELAY_SECRET, secret);
  assert.equal(parseEnvFile(path.join(root, 'services', 'memory', '.env')).ASSERTION_RELAY_SECRET, secret);
  // Every file under the checkout that holds the secret: the platform .env and the two derived files.
  const holders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue; // setup/, linked to the real checkout
      if (entry.isDirectory()) walk(full);
      else if (fs.readFileSync(full, 'utf8').includes(secret)) holders.push(path.relative(root, full));
    }
  };
  walk(root);
  assert.deepEqual(holders.sort(), ['.env', 'services/core/.env', 'services/memory/.env']);
  assert.equal(`${result.stdout}${result.stderr}`.includes(secret), false, 'the secret reached the step output');
});

test('the contract names ASSERTION_RELAY_SECRET as REQUIRED', () => {
  const contract = spawnSync('bash', [path.join(REPO_ROOT, 'scripts', 'startup', 'env-contract.sh')], { encoding: 'utf8' });
  assert.match(contract.stdout, /^REQUIRED ASSERTION_RELAY_SECRET$/m);
});

// --- The PM Agents' harness credential (PM Agents REQ-02; v8.1 Decision 1) ---
// The file is named for the variable env-contract.sh's REQUIRED_IN_METHOD names
// for the configured method, and holds that variable's value. Every value here
// is a fake.

const HARNESS_METHODS = [
  { method: 'api-key', variable: 'ANTHROPIC_API_KEY', other: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'sk-ant-test-not-a-real-key' },
  { method: 'oauth-token', variable: 'CLAUDE_CODE_OAUTH_TOKEN', other: 'ANTHROPIC_API_KEY', value: 'a-test-only-oauth-token' },
];
const OAUTH_ENV = PLATFORM_ENV + 'CLAUDE_CODE_OAUTH_TOKEN=a-test-only-oauth-token\n';

function harnessDir(root) {
  return path.join(root, 'services', 'pm-agents', 'harness');
}

for (const { method, variable, other, value } of HARNESS_METHODS) {
  test(`authMethod ${method}: the harness credential is ${variable}, written 0600 and owned by projects/' owner`, () => {
    const root = makeRoot({ platformEnv: OAUTH_ENV, authMethod: method });
    fs.mkdirSync(path.join(root, 'projects'));
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);

    const file = path.join(harnessDir(root), variable);
    assert.equal(fs.readFileSync(file, 'utf8'), value);
    const st = fs.statSync(file);
    assert.equal(st.mode & 0o777, 0o600);
    const owner = fs.statSync(path.join(root, 'projects'));
    assert.equal(st.uid, owner.uid);
    assert.equal(st.gid, owner.gid);
    // Only the configured method's file: the other variable, though set in .env, is not written.
    assert.deepEqual(fs.readdirSync(harnessDir(root)), [variable]);
  });

  test(`authMethod ${method}: a stale ${other} file left by the other method is removed`, () => {
    const root = makeRoot({ platformEnv: OAUTH_ENV, authMethod: method });
    fs.mkdirSync(harnessDir(root), { recursive: true });
    fs.writeFileSync(path.join(harnessDir(root), '.gitignore'), '*\n!.gitignore\n');
    fs.writeFileSync(path.join(harnessDir(root), other), 'a-stale-test-only-value', { mode: 0o600 });
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readdirSync(harnessDir(root)).sort(), ['.gitignore', variable]);
  });

  test(`authMethod ${method}: the credential's value never reaches the step output`, () => {
    const root = makeRoot({ platformEnv: OAUTH_ENV, authMethod: method });
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(output.includes(value), false, 'the credential reached the step output');
    assert.match(output, new RegExp(`wrote .*services/pm-agents/harness/${variable}`));
  });
}

test('a re-run replaces the harness credential with the current .env value', () => {
  const root = makeRoot();
  assert.equal(run(root).status, 0);
  fs.writeFileSync(path.join(root, '.env'), PLATFORM_ENV.replace('sk-ant-test-not-a-real-key', 'sk-ant-test-rotated-not-real'));
  assert.equal(run(root).status, 0);
  assert.equal(fs.readFileSync(path.join(harnessDir(root), 'ANTHROPIC_API_KEY'), 'utf8'), 'sk-ant-test-rotated-not-real');
});

test("the method's credential missing from .env stops the run and writes no harness file", () => {
  const root = makeRoot({ authMethod: 'oauth-token' });
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /CLAUDE_CODE_OAUTH_TOKEN is missing or empty/);
  assert.deepEqual(fs.existsSync(harnessDir(root)) ? fs.readdirSync(harnessDir(root)) : [], []);
});
