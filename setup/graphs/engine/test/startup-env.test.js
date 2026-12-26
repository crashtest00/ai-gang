'use strict';

// The platform .env contract, driven through the real scripts:
// scripts/startup/env-contract.sh (the list), scripts/startup/validate-env.sh
// (what the Vertair container's entrypoint runs before any service
// container can exist), and .env.template (what an operator copies).
//
// The three are checked against each other here, not against a restated
// copy of the list, so a variable cannot be added to one and forgotten in
// the others.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const CONTRACT = path.join(REPO_ROOT, 'scripts', 'startup', 'env-contract.sh');
const VALIDATE_ENV = path.join(REPO_ROOT, 'scripts', 'startup', 'validate-env.sh');
const ENV_TEMPLATE = path.join(REPO_ROOT, '.env.template');
const DERIVE_ENV = path.join(REPO_ROOT, 'scripts', 'startup', 'derive-env.sh');

function readContract() {
  const result = spawnSync('bash', [CONTRACT], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout
    .trim()
    .split('\n')
    .map((line) => {
      // REQUIRED <NAME>, OPTIONAL <NAME> <default>, and
      // REQUIRED_IN_METHOD <method> <NAME>, whose variable is the third field.
      const [kind, second, ...rest] = line.split(' ');
      if (kind === 'REQUIRED_IN_METHOD') {
        return { kind, method: second, name: rest[0], default: rest.slice(1).join(' ') };
      }
      return { kind, name: second, default: rest.join(' ') };
    });
}

// The template's assignment for a variable, or undefined if it has none.
function templateValue(name) {
  const text = fs.readFileSync(ENV_TEMPLATE, 'utf8');
  const line = text.split('\n').filter((l) => new RegExp(`^\\s*${name}=`).test(l)).pop();
  return line === undefined ? undefined : line.slice(line.indexOf('=') + 1);
}

// A .env holding a valid value for every contract variable.
const FILLED = {
  ANTHROPIC_API_KEY: 'sk-ant-test-not-a-real-key',
  CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-test-not-a-real-token',
  GH_TOKEN: 'github_pat_test_not_a_real_token',
  VERTAIR_ADMIN_USER: 'operator',
  VERTAIR_ADMIN_EMAIL: 'operator@example.invalid',
  VERTAIR_ADMIN_PASSWORD: 'a-test-only-password',
  PGPASSWORD: 'a-test-only-pg-password',
  DJANGO_SECRET_KEY: 'a-test-only-django-key',
  MEMORY_PGPASSWORD: 'a-test-only-memory-pg-password',
  MEMORY_DJANGO_SECRET_KEY: 'a-test-only-memory-django-key',
  ASSERTION_RELAY_SECRET: 'a-test-only-assertion-relay-secret',
};

// The platform configuration validate-env.sh reads the method from, through
// load_decisions and validate-config.sh. That script runs the validator out of
// $VERTAIR_ROOT/setup, so the fixture root links the real one.
function writeConfig(root, authMethod) {
  fs.writeFileSync(path.join(root, 'vertair.config.json'), JSON.stringify({
    schemaVersion: 2,
    authMethod,
    project: { name: 'acceptance-project', type: 'web', stack: 'node-express' },
    repository: { url: 'https://github.com/an-org/a-repo.git' },
  }));
  fs.symlinkSync(path.join(REPO_ROOT, 'setup'), path.join(root, 'setup'));
}

function makeRoot(envOverrides = {}, { omit = [], authMethod = 'api-key' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-startup-env-'));
  writeConfig(root, authMethod);
  const values = { ...FILLED, ...envOverrides };
  const lines = Object.entries(values)
    .filter(([name]) => !omit.includes(name))
    .map(([name, value]) => `${name}=${value}`);
  fs.writeFileSync(path.join(root, '.env'), lines.join('\n') + '\n');
  fs.copyFileSync(ENV_TEMPLATE, path.join(root, '.env.template'));
  return root;
}

function runValidateEnv(root) {
  return spawnSync('bash', [VALIDATE_ENV], {
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      VERTAIR_ROOT: root,
      VERTAIR_STATE_DIR: path.join(root, 'nonexistent-state'),
    },
  });
}

// ---- the contract, .env.template, and each other ----

test('the contract is well formed: REQUIRED, REQUIRED_IN_METHOD or OPTIONAL, one variable each', () => {
  const entries = readContract();
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    assert.ok(['REQUIRED', 'REQUIRED_IN_METHOD', 'OPTIONAL'].includes(entry.kind), `bad kind: ${entry.kind}`);
    assert.match(entry.name, /^[A-Z][A-Z0-9_]*$/);
    if (entry.kind === 'OPTIONAL') assert.notEqual(entry.default, '');
    if (entry.kind === 'REQUIRED_IN_METHOD') {
      assert.ok(['api-key', 'oauth-token'].includes(entry.method), `bad method: ${entry.method}`);
      assert.equal(entry.default, '', 'a REQUIRED_IN_METHOD line is exactly three fields');
    }
  }
  const names = entries.map((e) => e.name);
  assert.equal(new Set(names).size, names.length, 'a variable is listed twice');
});

test('every contract variable is declared in .env.template', () => {
  for (const entry of readContract()) {
    assert.notEqual(
      templateValue(entry.name),
      undefined,
      `${entry.name} is in the contract but not declared in .env.template`
    );
  }
});

test('every REQUIRED and REQUIRED_IN_METHOD variable ships empty in .env.template, so an unfilled copy fails', () => {
  for (const entry of readContract().filter((e) => e.kind === 'REQUIRED' || e.kind === 'REQUIRED_IN_METHOD')) {
    assert.equal(
      templateValue(entry.name),
      '',
      `${entry.name} is ${entry.kind} and must ship empty in .env.template`
    );
  }
});

test('the contract carries exactly the two method-conditional credentials, and neither is unconditionally REQUIRED', () => {
  const entries = readContract();
  const lines = spawnSync('bash', [CONTRACT], { encoding: 'utf8', timeout: 15000 }).stdout.split('\n');
  assert.deepEqual(lines.filter((l) => l.startsWith('REQUIRED_IN_METHOD ')), [
    'REQUIRED_IN_METHOD api-key ANTHROPIC_API_KEY',
    'REQUIRED_IN_METHOD oauth-token CLAUDE_CODE_OAUTH_TOKEN',
  ]);
  for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    assert.equal(entries.some((e) => e.kind === 'REQUIRED' && e.name === name), false, `${name} must not be REQUIRED`);
  }
});

test("every OPTIONAL variable's default matches what .env.template ships", () => {
  for (const entry of readContract().filter((e) => e.kind === 'OPTIONAL')) {
    assert.equal(
      templateValue(entry.name),
      entry.default,
      `${entry.name}'s .env.template value and its contract default disagree`
    );
  }
});

// ---- the variables the contract deliberately does not list ----

// Every variable derive-env.sh copies out of the platform .env by name, rather
// than through the contract's env_value: the `env_file_get "$VERTAIR_ENV_FILE"
// <NAME>` calls, plus the loops over JIRA_FIELD_ID_VARS and, since V5.1's Jira
// client, JIRA_CREDENTIAL_VARS, and MEMORY_INDEXER_VARS (the memory-indexer's
// CPU limit and embedding threads). Read out of the script so this is the real set,
// not a restated copy of it.
function copiedThroughVariables() {
  const text = fs.readFileSync(DERIVE_ENV, 'utf8');
  const names = new Set();
  for (const m of text.matchAll(/env_file_get "\$VERTAIR_ENV_FILE" ([A-Z][A-Z0-9_]*)/g)) {
    names.add(m[1]);
  }
  for (const arrayName of ['JIRA_FIELD_ID_VARS', 'JIRA_CREDENTIAL_VARS', 'MEMORY_INDEXER_VARS']) {
    const list = text.match(new RegExp(`${arrayName}=\\(([^)]*)\\)`));
    assert.ok(list, `${arrayName} is no longer an array literal in derive-env.sh`);
    for (const name of list[1].match(/[A-Z][A-Z0-9_]*/g) || []) names.add(name);
  }
  assert.ok(names.size > 1, 'found no copied-through variables, so this check would be vacuous');
  return [...names].sort();
}

test('the copied-through variables are out of the contract on purpose and declared blank in .env.template', () => {
  // env-contract.sh's header scopes "the single list" to the variables startup
  // requires or defaults, and says these are defined at the place that copies
  // them instead. That is what this pins: startup neither requires nor
  // defaults them, so they have no contract entry — and .env.template still
  // declares each one, blank, so an operator can see it exists (V5.0 audit row
  // 87).
  const contractNames = new Set(readContract().map((e) => e.name));
  for (const name of copiedThroughVariables()) {
    assert.ok(
      !contractNames.has(name),
      `${name} is copied through by derive-env.sh and is now also in the contract — ` +
      'either give it a REQUIRED/OPTIONAL entry and stop copying it by name, or keep it out of both'
    );
    assert.equal(
      templateValue(name),
      '',
      `${name} is copied through by derive-env.sh and must ship declared-but-empty in .env.template`
    );
  }
});

test('a copied-through variable is omitted from the derived .env when the platform .env leaves it blank', () => {
  // The property that makes a contract entry wrong for these: unset is a
  // meaningful state, not a missing value to default.
  const text = fs.readFileSync(DERIVE_ENV, 'utf8');
  assert.match(text, /if webhook_secret="\$\(env_file_get "\$VERTAIR_ENV_FILE" WEBHOOK_SECRET\)" && \[\[ -n "\$webhook_secret" \]\]; then/);
  assert.match(text, /if jira_value="\$\(env_file_get "\$VERTAIR_ENV_FILE" "\$jira_var"\)" && \[\[ -n "\$jira_value" \]\]; then/);
  assert.match(text, /if memory_indexer_value="\$\(env_file_get "\$VERTAIR_ENV_FILE" "\$memory_indexer_var"\)" && \[\[ -n "\$memory_indexer_value" \]\]; then/);
});

// ---- the reverse direction: .env.template -> the contract ----

// Every name .env.template assigns, in source order — the set the two
// checks above build out of the contract and derive-env.sh only ever walk
// forward from, never back over. Read out of the file itself, same as
// templateValue reads a single one, so this is the real set too.
function templateAssignedVariables() {
  const text = fs.readFileSync(ENV_TEMPLATE, 'utf8');
  const names = new Set();
  for (const m of text.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)) names.add(m[1]);
  return [...names].sort();
}

// Declared in .env.template but read by neither env-contract.sh nor
// derive-env.sh — confirmed by searching scripts/startup/ for a read of each
// name from the platform .env and finding none (platformEnvReads() below).
// A name may still appear there in a comment, or as a key startup writes into
// another service's own file (derive-env.sh fills ScrumMaster's JENKINS_URL
// with Jenkins' container address): neither reads the platform's value.
// Each belongs to a phase .env.template's own "PLATFORM STARTUP" section says
// an operator adds later — Jira, Cloudflare, Jenkins, the Beta VM — and reads
// instead through that phase's own script, named below. A name does not belong on this list because it is inconvenient;
// it belongs here only once its one real reader is confirmed, the same way
// copiedThroughVariables() above is read out of derive-env.sh rather than
// asserted.
// JIRA_URL, JIRA_EMAIL and JIRA_TOKEN left this map in V5.1: derive-env.sh now
// copies all three into services/core/.env for workitems/jira_client.py, so
// copiedThroughVariables() accounts for them and a later-phase entry would be
// the wrong answer as well as a duplicate one.
const DECLARED_FOR_A_LATER_PHASE = new Map([
  ['GITHUB_TOKEN', 'scripts/init-jenkins.sh'],
  ['JENKINS_GITHUB_USER', 'scripts/init-project.sh'],
  ['CF_API_KEY', 'scripts/spike-cloudflare-tunnel-api.sh'],
  ['CF_ZONE_ID', 'scripts/setup-cloudflare-tunnel.sh'],
  ['CF_ACCOUNT_ID', 'scripts/spike-cloudflare-tunnel-api.sh'],
  ['HQ_SUBDOMAIN', 'scripts/setup-cloudflare-tunnel.sh'],
  ['JENKINS_SUBDOMAIN', 'scripts/setup-cloudflare-tunnel.sh'],
  ['PREVIEW_SUBDOMAIN', 'scripts/setup-cloudflare-tunnel.sh'],
  ['BETA_DOMAIN', 'scripts/setup-beta-vm.sh'],
  ['BETA_VM_HOST', 'scripts/setup-beta-vm.sh'],
  ['BETA_VM_ADMIN_USER', 'scripts/setup-beta-vm.sh'],
  ['BETA_VM_TRAEFIK_PORT', 'scripts/setup-beta-vm.sh'],
  ['HQ_URL', 'scripts/init-project.sh'],
  ['JENKINS_URL', 'scripts/init-jenkins.sh'],
  ['JENKINS_ADMIN_PASSWORD', 'scripts/init-jenkins.sh'],
  ['PREVIEW_DOMAIN', 'scripts/setup-beta-vm.sh'],
]);

// The shell text of a startup script with its comments removed: whole-line
// comments, and a trailing comment opened by an unquoted # at a word start
// (shell's own rule, so ${#arr[@]} and a # inside quotes are kept).
function withoutShellComments(text) {
  return text.split('\n').map((line) => {
    let single = false;
    let double = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '\\' && !single) { i++; continue; }
      if (c === "'" && !double) single = !single;
      else if (c === '"' && !single) double = !double;
      else if (c === '#' && !single && !double && (i === 0 || /\s/.test(line[i - 1]))) {
        return line.slice(0, i);
      }
    }
    return line;
  }).join('\n');
}

// Every way scripts/startup/ reads a name from the platform .env: env_value
// NAME, env_file_get on the platform file ($VERTAIR_ENV_FILE, or
// $VERTAIR_ROOT/.env spelled out), or a shell expansion of it ($NAME, ${NAME…}),
// which is how a value the environment or a sourced .env provides is read.
// A write of the key into another service's file (set_env_var "$SM_ENV" NAME
// …), a grep for it there, or env_file_get on that file is none of these.
function platformEnvReads(shellText, name) {
  const q = `["']?`;
  const platformFile = String.raw`"?(?:\$\{?VERTAIR_ENV_FILE\}?|\$\{?VERTAIR_ROOT\}?/\.env)"?`;
  const patterns = [
    new RegExp(String.raw`\benv_value\s+${q}${name}\b`),
    new RegExp(String.raw`\benv_file_get\s+${platformFile}\s+${q}${name}\b`),
    new RegExp(String.raw`\$\{?${name}\b`),
  ];
  return patterns.filter((re) => re.test(shellText)).map(String);
}

test('every .env.template variable is accounted for: contract, copied-through, or a named later-phase reader', () => {
  // The two tests above start from the contract and from derive-env.sh and
  // check outward to .env.template; nothing starts from .env.template and
  // checks back. A variable added there — a REQUIRED/OPTIONAL-shaped one
  // that never reached env-contract.sh, or a new JIRA_*_FIELD_ID that never
  // reached JIRA_FIELD_ID_VARS — would ship invisible to every check above,
  // read by nothing, silently inert. This closes that direction: every
  // assignment must land in the contract, in derive-env.sh's copied-through
  // set, or on the later-phase list, whose own reader is confirmed absent
  // from scripts/startup/ below. There is nowhere left for one to hide.
  const contractNames = new Set(readContract().map((e) => e.name));
  const copiedThrough = new Set(copiedThroughVariables());
  const startupDir = path.join(REPO_ROOT, 'scripts', 'startup');
  const startupText = fs.readdirSync(startupDir)
    .filter((f) => f.endsWith('.sh'))
    .map((f) => withoutShellComments(fs.readFileSync(path.join(startupDir, f), 'utf8')))
    .join('\n');
  for (const name of templateAssignedVariables()) {
    if (contractNames.has(name) || copiedThrough.has(name)) continue;
    assert.ok(
      DECLARED_FOR_A_LATER_PHASE.has(name),
      `${name} is in .env.template but in none of: the contract, derive-env.sh's copied-through ` +
      'set, or the later-phase list — give it a REQUIRED/OPTIONAL contract entry, wire it into ' +
      'derive-env.sh, or add it to DECLARED_FOR_A_LATER_PHASE with the script that reads it'
    );
    const reader = DECLARED_FOR_A_LATER_PHASE.get(name);
    assert.ok(
      new RegExp(`\\b${name}\\b`).test(fs.readFileSync(path.join(REPO_ROOT, reader), 'utf8')),
      `${name} is declared read by ${reader}, but that file no longer mentions it`
    );
    assert.deepEqual(
      platformEnvReads(startupText, name),
      [],
      `${name} is declared as a later-phase variable but scripts/startup/ reads it too — ` +
      'give it a contract entry or wire it into derive-env.sh instead'
    );
  }
});

// ---- validate-env.sh ----

test('a complete .env passes', () => {
  const result = runValidateEnv(makeRoot());
  assert.equal(result.status, 0, result.stderr);
});

test('each required variable, removed in turn, fails and is named', () => {
  for (const entry of readContract().filter((e) => e.kind === 'REQUIRED')) {
    const result = runValidateEnv(makeRoot({}, { omit: [entry.name] }));
    assert.notEqual(result.status, 0, `removing ${entry.name} should have failed`);
    assert.ok(
      result.stderr.includes(entry.name),
      `expected ${entry.name} to be named, got: ${result.stderr}`
    );
  }
});

test('each required variable, left empty, fails and is named', () => {
  for (const entry of readContract().filter((e) => e.kind === 'REQUIRED')) {
    const result = runValidateEnv(makeRoot({ [entry.name]: '' }));
    assert.notEqual(result.status, 0, `an empty ${entry.name} should have failed`);
    assert.ok(result.stderr.includes(entry.name));
  }
});

test('a required variable still holding the template value is refused as a placeholder', () => {
  // .env.template ships every required variable empty, so the placeholder
  // rule is exercised against a template that does not — proving the rule
  // is the comparison, not a coincidence of emptiness.
  const root = makeRoot({ VERTAIR_ADMIN_EMAIL: 'you@example.com' });
  fs.writeFileSync(
    path.join(root, '.env.template'),
    fs.readFileSync(ENV_TEMPLATE, 'utf8').replace(/^VERTAIR_ADMIN_EMAIL=$/m, 'VERTAIR_ADMIN_EMAIL=you@example.com')
  );
  const result = runValidateEnv(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /VERTAIR_ADMIN_EMAIL is still at its \.env\.template placeholder/);
});

// ---- the method-conditional credential ----

const METHODS = [
  { authMethod: 'api-key', credential: 'ANTHROPIC_API_KEY', other: 'CLAUDE_CODE_OAUTH_TOKEN' },
  { authMethod: 'oauth-token', credential: 'CLAUDE_CODE_OAUTH_TOKEN', other: 'ANTHROPIC_API_KEY' },
];

for (const { authMethod, credential, other } of METHODS) {
  test(`${authMethod}: a .env missing ${credential} is refused by name`, () => {
    const result = runValidateEnv(makeRoot({}, { omit: [credential], authMethod }));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`required variable ${credential} is missing or empty`));
  });

  test(`${authMethod}: a .env with ${credential} left empty is refused by name`, () => {
    const result = runValidateEnv(makeRoot({ [credential]: '' }, { authMethod }));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`required variable ${credential} is missing or empty`));
  });

  test(`${authMethod}: a .env carrying only the other method's credential is refused the same way`, () => {
    const result = runValidateEnv(makeRoot({}, { omit: [credential], authMethod }));
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(credential), result.stderr);
    assert.equal(result.stderr.includes(`variable ${other}`), false, 'the other credential is not demanded');
  });

  test(`${authMethod}: ${credential} alone is enough`, () => {
    const result = runValidateEnv(makeRoot({}, { omit: [other], authMethod }));
    assert.equal(result.status, 0, result.stderr);
  });

  test(`${authMethod}: a .env carrying both credentials is accepted, with no warning`, () => {
    const result = runValidateEnv(makeRoot({}, { authMethod }));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(/warn|WARN/.test(`${result.stdout}${result.stderr}`), false, `${result.stdout}${result.stderr}`);
  });

  test(`${authMethod}: ${credential} still at its .env.template value is refused as a placeholder`, () => {
    const root = makeRoot({ [credential]: 'paste-it-here' }, { authMethod });
    fs.writeFileSync(
      path.join(root, '.env.template'),
      fs.readFileSync(ENV_TEMPLATE, 'utf8').replace(new RegExp(`^${credential}=$`, 'm'), `${credential}=paste-it-here`)
    );
    const result = runValidateEnv(root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`${credential} is still at its \\.env\\.template placeholder`));
  });
}

test('validate-env.sh cannot read a method from a configuration that is not valid, and stops', () => {
  const root = makeRoot();
  fs.writeFileSync(path.join(root, 'vertair.config.json'), '{}');
  const result = runValidateEnv(root);
  assert.notEqual(result.status, 0);
});

test('optional variables may be absent entirely', () => {
  const root = makeRoot();
  const result = runValidateEnv(root);
  assert.equal(result.status, 0, result.stderr);
  const written = fs.readFileSync(path.join(root, '.env'), 'utf8');
  assert.equal(written.includes('PGUSER='), false, 'the fixture deliberately omits the optional variables');
});

test('a missing .env is reported, naming the file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-startup-env-empty-'));
  const result = runValidateEnv(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no environment file at/);
});

test('no secret value is echoed by a passing or failing run', () => {
  const secrets = [FILLED.ANTHROPIC_API_KEY, FILLED.CLAUDE_CODE_OAUTH_TOKEN, FILLED.GH_TOKEN, FILLED.VERTAIR_ADMIN_PASSWORD,
    FILLED.PGPASSWORD, FILLED.DJANGO_SECRET_KEY, FILLED.MEMORY_PGPASSWORD, FILLED.MEMORY_DJANGO_SECRET_KEY, FILLED.ASSERTION_RELAY_SECRET];
  for (const root of [makeRoot(), makeRoot({}, { omit: ['GH_TOKEN'] })]) {
    const result = runValidateEnv(root);
    const output = `${result.stdout}${result.stderr}`;
    for (const secret of secrets) {
      assert.equal(output.includes(secret), false, `a secret value reached the output: ${output}`);
    }
  }
});

// ---- the three settings that place Core behind a reverse proxy ----
//
// Login and Remote Access REQ-05: CORE_PUBLIC_ORIGINS, CORE_TRUSTED_PROXIES and
// CORE_PUBLISH_ADDRESS. validate-env.sh stops startup on each of the four
// faults, naming the setting, before any container exists; derive-env.sh
// copies each one that is set into services/core/.env; start-core.sh publishes
// Core's port on CORE_PUBLISH_ADDRESS as well as on loopback.

const START_CORE = path.join(REPO_ROOT, 'scripts', 'startup', 'start-core.sh');
const STATUS = path.join(REPO_ROOT, 'scripts', 'startup', 'status.sh');
const CORE_COMPOSE = path.join(REPO_ROOT, 'services', 'core', 'docker-compose.yml');

const PROXY_SETTINGS = {
  CORE_PUBLIC_ORIGINS: 'https://vertair.example.com',
  CORE_TRUSTED_PROXIES: '192.0.2.10',
  CORE_PUBLISH_ADDRESS: '192.0.2.20',
};

// A docker that records each call, so a test can show startup stopped before
// Docker was ever asked for anything.
// `failing`, when given, is a string: a call whose arguments end with it
// exits 1 after it is recorded, as a failed build would.
function recordingDocker(root, { failing = null } = {}) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const argv = path.join(root, 'docker-argv');
  fs.writeFileSync(path.join(bin, 'docker'), [
    '#!/usr/bin/env bash',
    `printf '%s|%s\\n' "$PWD" "$*" >> '${argv}'`,
    // Keep a copy of every compose file other than the stack's own, since
    // start-core.sh removes its override when it exits.
    'if [[ "$1" == "compose" ]]; then',
    '  args=("$@"); n=0',
    '  for ((i = 0; i < ${#args[@]}; i++)); do',
    '    if [[ "${args[$i]}" == "-f" && "${args[$((i + 1))]}" != "docker-compose.yml" ]]; then',
    `      cp "\${args[$((i + 1))]}" '${root}/override-'"$n"'.yml'; n=$((n + 1))`,
    '    fi',
    '  done',
    'fi',
    ...(failing ? [`[[ "$*" == *${JSON.stringify(failing)} ]] && exit 1`] : []),
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(path.join(bin, 'docker'), 0o755);
  return { bin, argv };
}

function dockerCalls(argv) {
  return fs.existsSync(argv) ? fs.readFileSync(argv, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function runValidateEnvWithDocker(root) {
  const docker = recordingDocker(root);
  const result = spawnSync('bash', [VALIDATE_ENV], {
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      PATH: `${docker.bin}:${process.env.PATH}`,
      VERTAIR_ROOT: root,
      VERTAIR_STATE_DIR: path.join(root, 'nonexistent-state'),
    },
  });
  return { result, calls: dockerCalls(docker.argv) };
}

test('REQ-05: with none of the three set, or all three valid, startup goes on', () => {
  for (const overrides of [{}, PROXY_SETTINGS, { ...PROXY_SETTINGS, CORE_TRUSTED_PROXIES: 'host' },
    { CORE_PUBLIC_ORIGINS: 'https://vertair.example.com:8443, https://[2001:db8::1]', CORE_TRUSTED_PROXIES: '192.0.2.0/28,2001:db8::/64,host,::ffff:192.0.2.10,::ffff:192.0.2.0/120',
      CORE_PUBLISH_ADDRESS: '2001:db8::20' }]) {
    const result = runValidateEnv(makeRoot(overrides));
    assert.equal(result.status, 0, `${JSON.stringify(overrides)}: ${result.stderr}`);
  }
});

const PROXY_FAULTS = [
  {
    fault: 'a public origin that is not https:// followed by a host and an optional port',
    cases: ['http://vertair.example.com', 'https://vertair.example.com/', 'https://vertair.example.com/login',
      'vertair.example.com', 'https://', 'https://vertair.example.com:99999', 'https://[not-an-address]'],
    env: (value) => ({ ...PROXY_SETTINGS, CORE_PUBLIC_ORIGINS: value }),
    message: (value) => `CORE_PUBLIC_ORIGINS: '${value}' is not https:// followed by a host and an optional port`,
  },
  {
    fault: 'CORE_PUBLIC_ORIGINS set with CORE_TRUSTED_PROXIES empty',
    cases: ['', ' , '],
    env: (value) => ({ ...PROXY_SETTINGS, CORE_TRUSTED_PROXIES: value }),
    message: () => 'CORE_PUBLIC_ORIGINS is set but CORE_TRUSTED_PROXIES is empty',
  },
  {
    fault: 'a trusted proxy that is neither an address, a range nor host',
    cases: ['proxy.example.com', '192.0.2.10/33', '192.0.2.300', '192.0.2.10:443', 'fe80::1%eth0', 'HOST', '192.0.2.0/24/8',
      '::ffff:192.0.2.0/90'],
    env: (value) => ({ ...PROXY_SETTINGS, CORE_TRUSTED_PROXIES: `192.0.2.10,${value}` }),
    message: (value) => `CORE_TRUSTED_PROXIES: '${value}' is neither an address, a range nor host`,
  },
  {
    fault: 'a publish address that is loopback or all interfaces',
    cases: ['127.0.0.1', '127.1.2.3', '::1', '0.0.0.0', '::', '::ffff:127.0.0.1'],
    env: (value) => ({ ...PROXY_SETTINGS, CORE_PUBLISH_ADDRESS: value }),
    message: (value) => `CORE_PUBLISH_ADDRESS: '${value}' is a loopback or all-interfaces address`,
  },
];

for (const { fault, cases, env, message } of PROXY_FAULTS) {
  test(`REQ-05: ${fault} stops startup with a message naming the setting, before Docker`, () => {
    for (const value of cases) {
      const { result, calls } = runValidateEnvWithDocker(makeRoot(env(value)));
      assert.notEqual(result.status, 0, `${value} should have stopped startup`);
      assert.ok(result.stderr.includes(message(value)), `${value}: ${result.stderr}`);
      assert.deepEqual(calls, [], `${value}: Docker was called before startup stopped`);
    }
  });
}

test('REQ-05: a publish address that is not an address at all stops startup too', () => {
  const result = runValidateEnv(makeRoot({ CORE_PUBLISH_ADDRESS: 'vertair.example.com' }));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /CORE_PUBLISH_ADDRESS: 'vertair\.example\.com' is not one IP address of this host/);
});

test('REQ-05: the entrypoint runs validate-env.sh before any step that starts a container', () => {
  const entrypoint = read(path.join(REPO_ROOT, 'scripts', 'startup', 'entrypoint.sh'));
  const validate = entrypoint.indexOf('"$STARTUP_DIR/validate-env.sh"');
  assert.ok(validate >= 0, 'the entrypoint no longer runs validate-env.sh');
  for (const later of ['"$STARTUP_DIR/derive-env.sh"', '"$STARTUP_DIR/steps.sh" list']) {
    assert.ok(entrypoint.indexOf(later) > validate, `${later} runs before validate-env.sh`);
  }
});

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function deriveRoot(overrides) {
  const root = makeRoot(overrides);
  for (const service of ['core', 'scrummaster', 'memory']) {
    fs.mkdirSync(path.join(root, 'services', service), { recursive: true });
  }
  return root;
}

function runDeriveEnv(root) {
  return spawnSync('bash', [DERIVE_ENV], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, VERTAIR_ROOT: root, VERTAIR_STATE_DIR: path.join(root, '.vertair') },
  });
}

test('REQ-05: derive-env.sh copies each of the three that is set into services/core/.env, as it does WEBHOOK_SECRET', () => {
  const root = deriveRoot({ ...PROXY_SETTINGS, CORE_TRUSTED_PROXIES: '192.0.2.10,host' });
  const result = runDeriveEnv(root);
  assert.equal(result.status, 0, result.stderr);
  const core = read(path.join(root, 'services', 'core', '.env'));
  assert.match(core, /^CORE_PUBLIC_ORIGINS=https:\/\/vertair\.example\.com$/m);
  assert.match(core, /^CORE_TRUSTED_PROXIES=192\.0\.2\.10,host$/m);
  assert.match(core, /^CORE_PUBLISH_ADDRESS=192\.0\.2\.20$/m);
  assert.doesNotMatch(read(path.join(root, 'services', 'memory', '.env')), /CORE_/);
});

test('REQ-05: derive-env.sh leaves the three out of services/core/.env when the platform .env leaves them blank', () => {
  for (const overrides of [{}, { CORE_PUBLIC_ORIGINS: '', CORE_TRUSTED_PROXIES: '', CORE_PUBLISH_ADDRESS: '' }]) {
    const root = deriveRoot(overrides);
    const result = runDeriveEnv(root);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(read(path.join(root, 'services', 'core', '.env')), /CORE_PUBLIC_ORIGINS|CORE_TRUSTED_PROXIES|CORE_PUBLISH_ADDRESS/);
  }
});

// Every service in Core's compose file except pm-agents, which step 9 starts
// (Agent Runtime REQ-16); the next test reads the list against the file.
const CORE_SERVICES_AT_STEP_3 = 'core-postgres migrate api relay consumers librarian library-reconcile';

function runStartCore(coreEnv, { failing = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-start-core-'));
  fs.mkdirSync(path.join(root, 'services', 'core'), { recursive: true });
  fs.writeFileSync(path.join(root, 'services', 'core', '.env'), coreEnv);
  const docker = recordingDocker(root, { failing });
  const env = {
    ...process.env,
    PATH: `${docker.bin}:${process.env.PATH}`,
    VERTAIR_ROOT: root,
    VERTAIR_STATE_DIR: path.join(root, '.vertair'),
  };
  fs.mkdirSync(env.VERTAIR_STATE_DIR);
  const init = spawnSync('bash', [STATUS, 'init'], { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(init.status, 0, init.stderr);
  const result = spawnSync('bash', [START_CORE], { env, encoding: 'utf8', timeout: 60000 });
  const overrides = fs.readdirSync(root).filter((name) => /^override-\d+\.yml$/.test(name))
    .map((name) => read(path.join(root, name)));
  return { root, result, calls: dockerCalls(docker.argv), overrides };
}

test('REQ-05: without CORE_PUBLISH_ADDRESS, start-core.sh brings Core up with its own compose file alone', () => {
  const { root, result, calls, overrides } = runStartCore('PGUSER=workitem\n');
  assert.equal(result.status, 0, result.stderr);
  const core = path.join(root, 'services', 'core');
  const composeCalls = calls.filter((call) => call.startsWith(`${core}|compose`));
  assert.deepEqual(composeCalls, [
    `${core}|compose -f docker-compose.yml build migrate`,
    `${core}|compose -f docker-compose.yml up -d ${CORE_SERVICES_AT_STEP_3}`,
  ], 'Core\'s one image is built once, through migrate, and then the stack comes up without --build');
  assert.deepEqual(overrides, []);
});

test('start-core.sh stops, with the message it prints today, when Core\'s image does not build', () => {
  const { result, calls } = runStartCore('PGUSER=workitem\n', { failing: 'build migrate' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /the core service stack did not start/);
  assert.equal(calls.filter((call) => call.includes('compose') && call.includes(' up ')).length, 0,
    'no `up` after a failed build');
});

test('no `up` in start-core.sh or start-memory.sh asks for --build', () => {
  for (const script of ['start-core.sh', 'start-memory.sh']) {
    const text = read(path.join(REPO_ROOT, 'scripts', 'startup', script));
    const ups = text.split('\n').filter((line) => !line.trimStart().startsWith('#') && /\bcompose_in\b.*\bup\b/.test(line));
    assert.ok(ups.length > 0, script);
    for (const line of ups) assert.doesNotMatch(line, /--build/, `${script}: ${line}`);
  }
});

// Compose's merge of the two files, read by `docker compose config` (as
// startup-compose.test.js reads Memory's), which starts nothing.
function mergedApiPorts(override) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-publish-compose-'));
  try {
    fs.copyFileSync(CORE_COMPOSE, path.join(dir, 'docker-compose.yml'));
    fs.writeFileSync(path.join(dir, 'override.yml'), override);
    fs.writeFileSync(path.join(dir, '.env'), [
      'PGUSER=workitem', 'PGPASSWORD=a-test-only-password', 'PGDATABASE=workitem', 'VERTAIR_PROJECTS_UID=1000',
      'VERTAIR_PROJECTS_GID=1000', 'REDIS_HOST=vertair-redis', 'REDIS_PORT=6379', '',
    ].join('\n'));
    const out = spawnSync('docker', ['compose', '-f', 'docker-compose.yml', '-f', 'override.yml', 'config', '--format', 'json'], {
      cwd: dir, encoding: 'utf8', timeout: 60000,
    });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout).services.api.ports
      .map((port) => `${port.host_ip}|${port.published}|${port.target}|${port.protocol}`).sort();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const address of ['192.0.2.20', '2001:db8::20']) {
  test(`REQ-05: with CORE_PUBLISH_ADDRESS=${address}, start-core.sh also publishes host port 9100 there, to the same container port as loopback`, () => {
    const { root, result, calls, overrides } = runStartCore(`PGUSER=workitem\nCORE_PUBLISH_ADDRESS=${address}\n`);
    assert.equal(result.status, 0, result.stderr);
    const up = calls.filter((call) => call.includes('compose') && call.includes(' up '));
    assert.equal(up.length, 1, calls.join('\n'));
    assert.match(up[0], new RegExp(`^${path.join(root, 'services', 'core')}\\|compose -f docker-compose\\.yml -f \\S+ up -d ${CORE_SERVICES_AT_STEP_3}$`));
    const build = calls.filter((call) => call.includes('compose') && call.includes(' build '));
    assert.equal(build.length, 1, calls.join('\n'));
    assert.match(build[0], /\|compose -f docker-compose\.yml -f \S+ build migrate$/);
    assert.ok(calls.indexOf(build[0]) < calls.indexOf(up[0]), 'the image is built before the stack comes up');
    assert.equal(overrides.length, 1);
    assert.deepEqual(mergedApiPorts(overrides[0]), [`${address}|9100|9101|tcp`, '127.0.0.1|9100|9101|tcp'].sort());
    // The override is written for this one command and removed after it.
    const overridePath = up[0].split('|')[1].split(' ')[4];
    assert.match(overridePath, /core-publish-address/);
    assert.equal(fs.existsSync(overridePath), false, `${overridePath} was left behind`);
  });
}

test('REQ-05: start-core.sh publishes on the bare address when CORE_PUBLISH_ADDRESS has surrounding spaces or a carriage return', () => {
  for (const padded of [' 192.0.2.20', '192.0.2.20 ', '\t192.0.2.20\r', '"  2001:db8::20 "']) {
    const { result, overrides } = runStartCore(`PGUSER=workitem\nCORE_PUBLISH_ADDRESS=${padded}\n`);
    assert.equal(result.status, 0, `${JSON.stringify(padded)}: ${result.stderr}`);
    assert.equal(overrides.length, 1, JSON.stringify(padded));
    const bare = padded.replace(/["\s]/g, '');
    assert.match(overrides[0], new RegExp(`^ {8}host_ip: "${bare.replace(/\./g, '\\.')}"$`, 'm'), JSON.stringify(padded));
    assert.deepEqual(mergedApiPorts(overrides[0]), [`${bare}|9100|9101|tcp`, '127.0.0.1|9100|9101|tcp'].sort());
  }
});

test('REQ-05: a CORE_PUBLISH_ADDRESS of whitespace alone writes no override', () => {
  const { result, overrides } = runStartCore('PGUSER=workitem\nCORE_PUBLISH_ADDRESS=  \r\n');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(overrides, []);
});

test('REQ-07: the internal port is never mapped to the host; the published container port is', () => {
  const compose = read(CORE_COMPOSE);
  const command = compose.match(/^\s*command: (gunicorn core\.wsgi:application .*)$/m)[1];
  assert.deepEqual([...command.matchAll(/--bind (\S+)/g)].map((m) => m[1]), ['0.0.0.0:9100', '0.0.0.0:9101']);
  const ports = mergedApiPorts('services: {}\n');
  assert.deepEqual(ports, ['127.0.0.1|9100|9101|tcp']);
  assert.match(read(path.join(REPO_ROOT, 'services', 'core', 'core', 'settings.py')), /^PUBLISHED_CONTAINER_PORT = 9101$/m);
});
