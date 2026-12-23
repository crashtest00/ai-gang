'use strict';

// The operator documentation against the code it describes.
//
// docs/ClaudeInstructions.md's platform-startup section enumerates the
// initialization steps, and docs/UserGuide.md tells an operator which
// file to fill in and which address to open. Every one of those is free
// text, and every one of them has a definition elsewhere in the
// repository. This checks the docs against those definitions, not against
// each other.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const STARTUP_DIR = path.join(REPO_ROOT, 'scripts', 'startup');
const CLAUDE_DOC = path.join(REPO_ROOT, 'docs', 'ClaudeInstructions.md');
const USER_GUIDE = path.join(REPO_ROOT, 'docs', 'UserGuide.md');

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function run(script, ...args) {
  const result = spawnSync('bash', [path.join(STARTUP_DIR, script), ...args], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function stepRows() {
  return run('steps.sh', 'list').trim().split('\n').map((line) => {
    const [number, id, script, description] = line.split('|');
    return { number, id, script, description };
  });
}

// ---- the ordered steps ----

test('the platform-startup section lists every step, by script and description', () => {
  const doc = read(CLAUDE_DOC);
  for (const step of stepRows()) {
    assert.ok(doc.includes(`\`${step.script}\``), `${step.script} is not named in ClaudeInstructions.md`);
    assert.ok(
      doc.includes(step.description),
      `the description of step ${step.number} (${step.id}) is not in ClaudeInstructions.md`
    );
  }
});

test('the section lists no step that does not exist', () => {
  const doc = read(CLAUDE_DOC);
  const known = new Set(stepRows().map((s) => s.script));
  // Every scripts/startup/<name>.sh the doc mentions is either one of the
  // ordered steps or one of the entrypoint's own pre-flight scripts.
  const preflight = new Set([
    'scripts/startup/entrypoint.sh',
    'scripts/startup/validate-config.sh',
    'scripts/startup/validate-env.sh',
    'scripts/startup/config-identity.sh',
    'scripts/startup/derive-env.sh',
    'scripts/startup/steps.sh',
    'scripts/startup/status.sh',
  ]);
  const mentioned = doc.match(/scripts\/startup\/[a-z-]+\.sh/g) || [];
  for (const name of new Set(mentioned)) {
    assert.ok(known.has(name) || preflight.has(name), `${name} is documented but is not a startup script`);
    assert.ok(fs.existsSync(path.join(REPO_ROOT, name)), `${name} is documented but does not exist`);
  }
});

test('every pre-flight script the section names exists and is executable', () => {
  for (const name of ['entrypoint.sh', 'validate-config.sh', 'validate-env.sh', 'config-identity.sh', 'derive-env.sh']) {
    const full = path.join(STARTUP_DIR, name);
    assert.ok(fs.existsSync(full), `${name} is missing`);
    assert.ok(fs.statSync(full).mode & 0o111, `${name} is not executable`);
  }
});

// ---- the records and the address ----

test('both documents give the Django admin address the status record actually writes', () => {
  const adminUrl = run('status.sh', 'admin-url').trim();
  assert.ok(read(CLAUDE_DOC).includes(adminUrl), `ClaudeInstructions.md does not name ${adminUrl}`);
  assert.ok(read(USER_GUIDE).includes(adminUrl), `UserGuide.md does not name ${adminUrl}`);
});

test('the admin address matches where the service is actually published and mounted', () => {
  const adminUrl = run('status.sh', 'admin-url').trim();
  const compose = read(path.join(REPO_ROOT, 'services', 'core', 'docker-compose.yml'));
  const urls = read(path.join(REPO_ROOT, 'services', 'core', 'core', 'urls.py'));
  // Host port 9100 on loopback maps to the published container port, 9101,
  // which serves person routes only (Login and Remote Access REQ-07).
  assert.match(compose, /"127\.0\.0\.1:9100:9101"/);
  assert.match(urls, /path\('django-admin\/', admin\.site\.urls\)/);
  assert.equal(adminUrl, 'http://127.0.0.1:9100/django-admin/');
});

test('the record filenames the documents name are the ones the scripts write', () => {
  const doc = read(CLAUDE_DOC);
  for (const name of ['.vertair/status.json', '.vertair/config-identity.json', '.vertair/startup.log',
    '.vertair/agent.log', '.vertair/previous/']) {
    assert.ok(doc.includes(name), `${name} is not documented`);
  }
  assert.match(read(path.join(STARTUP_DIR, 'status.sh')), /STATUS_FILE="\$VERTAIR_STATE_DIR\/status\.json"/);
  assert.match(read(path.join(STARTUP_DIR, 'lib.sh')), /VERTAIR_IDENTITY_FILE="\$VERTAIR_STATE_DIR\/config-identity\.json"/);
  assert.match(read(path.join(STARTUP_DIR, 'lib.sh')), /VERTAIR_LOG_FILE="\$VERTAIR_STATE_DIR\/startup\.log"/);
  assert.match(read(path.join(STARTUP_DIR, 'lib.sh')), /VERTAIR_AGENT_LOG_FILE="\$VERTAIR_STATE_DIR\/agent\.log"/);
  assert.match(read(path.join(STARTUP_DIR, 'lib.sh')), /VERTAIR_PREVIOUS_DIR="\$VERTAIR_STATE_DIR\/previous"/);
});

test('both documents say startup.log is not a full copy of what the container printed', () => {
  // entrypoint.sh logs two banner lines, then truncates the log file
  // before the tail that feeds it ever starts — those two lines never
  // reach the file — and the Initialization Agent's own `claude --print`
  // output goes straight to the container's stdout, never through
  // log()/log_line(). A document that calls startup.log "the same
  // output" the container printed would send an operator hunting a
  // container that is already gone for lines the file never held.
  const entrypoint = read(path.join(STARTUP_DIR, 'entrypoint.sh'));
  const truncateIndex = entrypoint.indexOf(': > "$VERTAIR_LOG_FILE"');
  const tailIndex = entrypoint.indexOf('tail -n +1 -F');
  assert.ok(truncateIndex > 0, 'expected entrypoint.sh to truncate the log file before tailing it');
  assert.ok(tailIndex > truncateIndex, 'expected the tail to start after the log file is truncated');
  const bannerLines = entrypoint.slice(0, truncateIndex).match(/^log "/gm) || [];
  assert.ok(
    bannerLines.length >= 2,
    'expected at least two log lines before the truncation, which both documents must account for'
  );
  assert.match(entrypoint, /^claude --print --dangerously-skip-permissions/m,
    "expected the agent's own invocation not to be wrapped in log()/log_line()");

  for (const [label, file] of [['ClaudeInstructions.md', CLAUDE_DOC], ['UserGuide.md', USER_GUIDE]]) {
    const text = read(file).replace(/\s+/g, ' ');
    assert.ok(
      text.includes('is not the whole of') || text.includes('not a full copy'),
      `${label} does not say startup.log is a subset of what the container printed`
    );
  }
});

test("both documents say where the Initialization Agent's own output is kept", () => {
  // The step log holds what the steps printed; the agent's own output is
  // the rest of the run, and is the only thing that explains an agent
  // that stopped partway. A document that names only the step log sends
  // a reader to the file that cannot answer that question.
  for (const [label, file] of [['ClaudeInstructions.md', CLAUDE_DOC], ['UserGuide.md', USER_GUIDE]]) {
    assert.ok(read(file).includes('.vertair/agent.log'),
      `${label} does not say where the agent's own output is kept`);
  }
});

test("both documents tell the operator where a finished run's records are", () => {
  // The records outlive the container, and a re-run keeps the run before
  // it. An operator who is told neither has nothing to read after a
  // failed run.
  for (const [label, file] of [['ClaudeInstructions.md', CLAUDE_DOC], ['UserGuide.md', USER_GUIDE]]) {
    const text = read(file).replace(/\s+/g, ' ');
    assert.ok(text.includes('.vertair/previous/'), `${label} does not say where the previous run is kept`);
  }
});

// ---- the configuration and environment files an operator fills in ----

test('the UserGuide names the two files an operator copies, and both are shipped', () => {
  const guide = read(USER_GUIDE);
  assert.ok(guide.includes('vertair.config.template.json'));
  assert.ok(guide.includes('.env.template'));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'vertair.config.template.json')));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, '.env.template')));
});

test("the UserGuide's example configuration is one the validator accepts", () => {
  const guide = read(USER_GUIDE);
  const block = guide.match(/```json\n([\s\S]*?)```/);
  assert.ok(block, 'the UserGuide should show an example configuration');
  // Through the entry point the flow itself uses, on a file where the
  // operator's own vertair.config.json would be.
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-guide-config-')), 'vertair.config.json');
  fs.writeFileSync(file, block[1]);
  const { validatePlatformConfigFile } = require('../lib/config/validate');
  const result = validatePlatformConfigFile(file);
  assert.equal(result.valid, true, `the documented example is not valid: ${result.errors.join(' | ')}`);
});

test('the services the documents say startup brings up are the ones it checks', () => {
  // confirm-health.sh is the definition of "Vertair is up".
  const health = read(path.join(STARTUP_DIR, 'confirm-health.sh'));
  for (const service of ['redis', 'core-api', 'scrummaster', 'memory']) {
    assert.ok(health.includes(`check ${service} `), `confirm-health.sh does not check ${service}`);
  }
  assert.match(health, /check "\$PROJECT_NAME" project_ok/);

  // Markdown wraps, so the guide is compared with its line breaks
  // flattened rather than as written.
  const guide = read(USER_GUIDE).replace(/\s+/g, ' ');
  assert.ok(guide.includes('core service'));
  assert.ok(guide.includes('ScrumMaster'));
  assert.ok(guide.includes('Redis'));
  assert.ok(guide.includes('**Memory**'), 'the opening service list must name Memory');
  const whatHappens = guide.slice(guide.indexOf('### What happens then'));
  assert.match(whatHappens, /Redis, the core service, ScrumMaster, Memory,? and your project/,
    "'What happens then' must list Memory among the services startup brings up");
  // Jenkins is not part of this flow and must not be claimed as part of it.
  assert.match(guide, /\*\*Jenkins\*\*[^.]*is a later addition/);
});

test('the phases the section claims to cover, and those it excludes, both exist in the document', () => {
  const doc = read(CLAUDE_DOC);
  for (const heading of ['### 2.1 Redis', '### 2.2 ScrumMaster', '### 2.6 Memory', '### 3.0 Create Project Repo',
    '### 3.1 Project Initialisation', '### 3.2 Container Setup', '### 3.5 Start the Redis Subscriber',
    '### 2.0 Cloudflare Tunnel', '### 2.3 Jenkins', '### 3.6 Jenkins Pipeline', '### 3.7 Release Promotion']) {
    assert.ok(doc.includes(heading), `the section refers to a phase with no heading: ${heading}`);
  }
});

test("the Django-admin end-to-end leg is its own section, not an edit to Phase 4's Jira one", () => {
  const doc = read(CLAUDE_DOC);
  assert.ok(doc.includes('## Phase 4: End-to-End Test'), 'Phase 4 must still be there, unchanged in kind');
  assert.ok(doc.includes('## End-to-End Test: Platform Startup'));
  const phase4 = doc.slice(doc.indexOf('## Phase 4: End-to-End Test'), doc.indexOf('## End-to-End Test: Platform Startup'));
  assert.match(phase4, /In Jira, create a story/, "Phase 4's Jira scenario must be left as it was");
});

test('the end-to-end leg uses the work-item type and status the service actually enforces', () => {
  const doc = read(CLAUDE_DOC);
  const leg = doc.slice(doc.indexOf('## End-to-End Test: Platform Startup'));
  // dispatchConsumer.js dispatches on status 'ready' with an assignee.
  const dispatch = read(path.join(REPO_ROOT, 'services', 'scrummaster', 'src', 'dispatchConsumer.js'));
  assert.match(dispatch, /full\.status !== 'ready'/);
  assert.match(dispatch, /if \(!full\.assignee_agent_id\) return;/);
  assert.ok(leg.includes('`ready`'));
  assert.ok(leg.includes('`refinement-agent`'));
  assert.ok(leg.includes('`story`'));
  // store.py requires story detail before a story may leave 'proposed'.
  const store = read(path.join(REPO_ROOT, 'services', 'core', 'workitems', 'store.py'));
  assert.match(store, /if item\.type == 'story' and validity\['baseline'\] != 'proposed'/);
  assert.match(leg.replace(/\s+/g, ' '), /story fields .{0,40}(before|and moving)/i,
    'the leg should say the story fields have to be saved before the status moves');

  // The admin's story-detail inline is hidden on the add form, which is
  // why the sequence takes three saves rather than one.
  const admin = read(path.join(REPO_ROOT, 'services', 'core', 'workitems', 'admin.py'));
  assert.match(admin, /def get_inlines\(self, request, obj\)/);
  assert.match(admin, /WorkItemStoryDetailInline/);
  assert.match(leg.replace(/\s+/g, ' '), /three saves/);

  // An External key names an issue in an external tracker. From v5.1 the
  // dispatch never resolves one (v5.1 REQ-05): it copies the value onto the
  // issue-like object for the prompt's display line and branches on no
  // property of it, so the value has no effect on a project that is not in
  // Jira mode. The leg still says to leave it empty, because a key that names
  // nothing is misleading to whoever reads the work item next.
  const dispatchSource = read(path.join(REPO_ROOT, 'services', 'scrummaster', 'src', 'dispatchConsumer.js'));
  assert.match(dispatchSource, /externalKey: jiraMode \? \(full\.external_key \|\| null\) : null/,
    'the external key is copied for display, unread');
  assert.doesNotMatch(dispatchSource, /if \(full\.external_key\)/,
    'and nothing branches on whether a work item has one');
  assert.match(leg.replace(/\s+/g, ' '), /External key.{0,40}leave it empty/i);
});

// ---- the core service's own environment example ----

test('every variable the .env.example declares is one settings.py reads, or a documented os.environ reader names directly', () => {
  const example = read(path.join(REPO_ROOT, 'services', 'core', '.env.example'));
  const settings = read(path.join(REPO_ROOT, 'services', 'core', 'core', 'settings.py'));
  // The Jira custom-field ids (JIRA_*_FIELD_ID), WEBHOOK_SECRET and, since
  // V5.1's Jira client, the three Jira credentials are the documented
  // exceptions to "settings.py reads it": jira_interpret.py,
  // webhook_consumer.py, views.py and jira_client.py read them directly via
  // os.environ, never through settings.py (see .env.example's own header and
  // scripts/startup/derive-env.sh's comment on the same variables). An
  // explicit list of reader files, not a wildcard over the package, so a
  // var declared in .env.example still has to name a real reader, not
  // merely live somewhere under workitems/.
  const directReaders = [
    path.join(REPO_ROOT, 'services', 'core', 'workitems', 'jira_interpret.py'),
    path.join(REPO_ROOT, 'services', 'core', 'workitems', 'webhook_consumer.py'),
    path.join(REPO_ROOT, 'services', 'core', 'workitems', 'views.py'),
    path.join(REPO_ROOT, 'services', 'core', 'workitems', 'jira_client.py'),
  ].map(read);
  const compose = read(path.join(REPO_ROOT, 'services', 'core', 'docker-compose.yml'));
  const declared = [...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);
  assert.ok(declared.length > 0);
  for (const name of new Set(declared)) {
    // Compose's own interpolation is the third documented reader (the
    // .env.example header: "Docker Compose reads this same file twice"):
    // VERTAIR_PROJECTS_UID/GID exist only for the librarian's `user:` (BF-002).
    const readsIt = settings.includes(`'${name}'`) || directReaders.some((source) => source.includes(`'${name}'`))
      || compose.includes('${' + name + ':') || compose.includes('${' + name + '}');
    assert.ok(
      readsIt,
      `${name} is in services/core/.env.example but neither settings.py nor jira_interpret.py/webhook_consumer.py/views.py/jira_client.py reads it`
    );
  }
});

// derive-env.sh writes two generated files, each in its own block: the core
// service's and Memory's. Each block's variables are checked against that
// service's own .env.example, so a variable one service needs cannot pass
// because the other declares it.
function deriveEnvBlock(derive, heading) {
  const start = derive.indexOf(`# --- ${heading} `);
  assert.ok(start >= 0, `derive-env.sh has no "${heading}" block`);
  const next = derive.indexOf('\n# --- ', start + 1);
  return derive.slice(start, next === -1 ? undefined : next);
}

for (const [heading, service] of [['core service', 'core'], ['Memory', 'memory']]) {
  test(`the variables derive-env.sh writes for ${service} are all declared in that service's .env.example`, () => {
    const example = read(path.join(REPO_ROOT, 'services', service, '.env.example'));
    const block = deriveEnvBlock(read(path.join(STARTUP_DIR, 'derive-env.sh')), heading);
    const written = [...block.matchAll(/echo "([A-Z][A-Z0-9_]*)=/g)].map((m) => m[1]);
    assert.ok(written.length > 0);
    for (const name of new Set(written)) {
      assert.match(
        example,
        new RegExp(`^#?\\s*${name}=`, 'm'),
        `derive-env.sh writes ${name} for ${service} but services/${service}/.env.example does not declare it`
      );
    }
  });
}

test("every variable Memory's .env.example declares is one Memory's settings read", () => {
  const example = read(path.join(REPO_ROOT, 'services', 'memory', '.env.example'));
  const settings = read(path.join(REPO_ROOT, 'services', 'memory', 'memory', 'settings.py'));
  const declared = [...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);
  assert.ok(declared.length > 0);
  // POSTGRES_* are read by the postgres image (memory-postgres), not by settings.py.
  for (const name of new Set(declared.filter((n) => !n.startsWith('POSTGRES_')))) {
    assert.ok(settings.includes(`'${name}'`), `${name} is in services/memory/.env.example but memory/settings.py does not read it`);
  }
});
