'use strict';

// The container subscriber: which streams it consumes, from the module
// manifests (Agent Migration REQ-07, REQ-09), and the binding's launch through
// the real dispatch path (Agent Definitions REQ-06, REQ-08, REQ-09; Agent
// Migration REQ-12): setup/subscriber.js runs as its own process against the
// real test Redis, consumes a dispatch, snapshots the checkout's setup/ and
// starts a stand-in for the harness, which records what it was started with.
//
// Run through setup/commons/tools/test.sh, which holds the suite lock and sets
// NODE_PATH; the dispatch tests need the test Redis at redis://localhost:16399
// (services/core/docker-compose.test.yml).

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { resolveSuffixes, suffixesOrExit } = require('./channel-suffixes');

const MODULES = path.join(__dirname, 'modules');
const TABLES = JSON.parse(fs.readFileSync(path.join(__dirname, 'binding', 'tables.json'), 'utf8'));

const scratch = [];
after(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// Suffix resolution, from the manifests
// ---------------------------------------------------------------------------

test('no suffix set lists the four project agents\' suffixes: no PM Agent suffix and no desktop suffix', () => {
  assert.deepStrictEqual(resolveSuffixes({}, MODULES).sort(), ['backend', 'devops', 'frontend', 'refinement']);
  assert.deepStrictEqual(resolveSuffixes({}).sort(), ['backend', 'devops', 'frontend', 'refinement'],
    'the default modules directory is the one beside the subscriber');
});

test('the retired desktop suffix is unknown, so a container naming it exits at start', () => {
  assert.throws(() => resolveSuffixes({ AGENT_CHANNEL_SUFFIX: 'desktop' }, MODULES), /"desktop"/);
  const codes = [];
  suffixesOrExit({ AGENT_CHANNEL_SUFFIXES: 'backend,desktop' }, { exit: code => codes.push(code), log: () => {} });
  assert.deepStrictEqual(codes, [1]);
});

test('an unknown AGENT_CHANNEL_SUFFIX throws naming the suffix', () => {
  assert.throws(() => resolveSuffixes({ AGENT_CHANNEL_SUFFIX: 'mobile' }, MODULES), /mobile/);
});

test('an unknown entry in AGENT_CHANNEL_SUFFIXES throws naming the suffix', () => {
  assert.throws(() => resolveSuffixes({ AGENT_CHANNEL_SUFFIXES: 'backend, web' }, MODULES), /web/);
});

test('the PM Agents container suffixes are accepted', () => {
  assert.deepStrictEqual(
    resolveSuffixes({ AGENT_CHANNEL_SUFFIXES: 'pm-drafting,pm-adjudicating' }, MODULES),
    ['pm-drafting', 'pm-adjudicating'],
  );
});

test('a single known AGENT_CHANNEL_SUFFIX is returned alone', () => {
  assert.deepStrictEqual(resolveSuffixes({ AGENT_CHANNEL_SUFFIX: 'devops' }, MODULES), ['devops']);
});

test('VERTAIR_MODULES_PATH selects the modules; every module\'s manifest counts, and a directory without one does not', () => {
  const dir = tempDir('modules-');
  const write = (rel, body) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), JSON.stringify(body));
  };
  write('beta/package.json', { vertair: { agents: { y: { routing: { channelSuffix: 'second' } } } } });
  write('alpha/package.json', {
    vertair: {
      agents: {
        x: { routing: { channelSuffix: 'only' } },
        pm: { routing: { channelSuffix: 'pm' }, assignableByRefinement: false },
      },
    },
  });
  write('not-a-module/notes.json', {});
  assert.deepStrictEqual(resolveSuffixes({ VERTAIR_MODULES_PATH: dir }), ['only', 'second']);
  assert.deepStrictEqual(resolveSuffixes({ VERTAIR_MODULES_PATH: dir, AGENT_CHANNEL_SUFFIX: 'pm' }), ['pm']);
});

test('a modules directory with no agent fails start-up rather than consuming nothing', () => {
  const dir = tempDir('modules-empty-');
  const logged = [];
  const codes = [];
  suffixesOrExit({ VERTAIR_MODULES_PATH: dir }, { exit: code => codes.push(code), log: line => logged.push(line) });
  assert.deepStrictEqual(codes, [1]);
  assert.match(logged.join('\n'), /no module under .* names an agent/);
});

test('start-up exits non-zero with the suffix in the message when it is unknown', () => {
  const logged = [];
  const codes = [];
  suffixesOrExit(
    { AGENT_CHANNEL_SUFFIX: 'mobile', VERTAIR_MODULES_PATH: MODULES },
    { exit: code => codes.push(code), log: line => logged.push(line) },
  );
  assert.deepStrictEqual(codes, [1]);
  assert.match(logged.join('\n'), /mobile/);
});

test('the subscriber resolves its suffixes through suffixesOrExit', () => {
  const source = fs.readFileSync(path.join(__dirname, 'subscriber.js'), 'utf8');
  assert.match(source, /suffixesOrExit\(process\.env\)/);
  assert.doesNotMatch(source, /DEFAULT_SUFFIXES/);
});

// ---------------------------------------------------------------------------
// The binding's launch, through a real dispatch
// ---------------------------------------------------------------------------

// Loaded before subscriber.js: the real createSnapshot, given the checkout's
// setup/ as its source because /agent-docs does not exist on this host.
const PRELOAD = `
const snapshot = require(${JSON.stringify(path.join(__dirname, 'dispatch-snapshot.js'))});
const createSnapshot = snapshot.createSnapshot;
snapshot.createSnapshot = (options = {}) => createSnapshot({ source: ${JSON.stringify(__dirname)}, ...options });
`;

// Stands in for the harness: records, as one JSON line, its arguments, the
// prompt on its stdin, its agent id, the skills installed in its home, the
// skills in its snapshot, and each instruction file the prompt names with
// whether it exists and lies inside this dispatch's snapshot.
const HARNESS_STAND_IN = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const prompt = fs.readFileSync(0, 'utf8');
const dispatchDir = path.dirname(process.env.VERTAIR_COMMONS_DIR);
const list = dir => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : null);
const instructions = (prompt.match(/\\S+\\/instructions\\/[a-z-]+\\.md/g) || []).map(file => ({
  file, exists: fs.existsSync(file), inSnapshot: file.startsWith(dispatchDir + '/'),
}));
fs.appendFileSync(process.env.TEST_RECORD, JSON.stringify({
  argv: process.argv.slice(2),
  prompt,
  agentId: process.env.VERTAIR_AGENT_ID,
  // The session HOME is a fresh directory, so the one skills directory under
  // it is the one the subscriber installed.
  homeSkills: (() => {
    const found = fs.readdirSync(process.env.HOME).map(d => path.join(process.env.HOME, d, 'skills')).filter(d => fs.existsSync(d));
    return found.length === 1 ? list(found[0]) : found;
  })(),
  snapshotSkills: list(path.join(process.env.VERTAIR_COMMONS_DIR, 'skills')),
  instructions,
}) + '\\n');
`;

// The command the launch runs, read from the launch itself so no harness name
// is written here.
const HARNESS_COMMAND = /return \{ file: '([^']+)', args: launch\.args \}/
  .exec(fs.readFileSync(path.join(__dirname, 'subscriber.js'), 'utf8'))[1];

const REDIS_PORT = '16399';
const REDIS_URL = process.env.REDIS_TEST_URL || `redis://localhost:${REDIS_PORT}`;
const PROJECT = `t2bind-${crypto.randomUUID().slice(0, 8)}`;
const SUFFIX = 'backend';
// The project of the second subscriber, the one whose binding tables are
// missing or corrupt.
const TABLES_PROJECT = `${PROJECT}-tables`;

let redis;
let subscriber;
let record;
const output = [];

function waitFor(condition, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = async () => {
      try {
        const value = await condition();
        if (value) return resolve(value);
      } catch (err) {
        return reject(err);
      }
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${what}; subscriber output:\n${output.join('')}`));
      setTimeout(poll, 100);
    };
    poll();
  });
}

// Starts a subscriber process from `script` for `project`, with the harness
// stand-in first on its PATH; its output goes to `sink`. Resolves once it
// consumes, with the process and the file the stand-in records each call in.
async function startSubscriber(script, project, sink) {
  const dir = tempDir('t2-subscriber-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, HARNESS_COMMAND), HARNESS_STAND_IN, { mode: 0o755 });
  const preload = path.join(dir, 'preload.js');
  fs.writeFileSync(preload, PRELOAD);
  const calls = path.join(dir, 'harness.log');
  for (const sub of ['home', 'tmp']) fs.mkdirSync(path.join(dir, sub));

  const child = spawn(process.execPath, ['-r', preload, script], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PROJECT_NAME: project,
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT,
      AGENT_CHANNEL_SUFFIX: SUFFIX,
      AGENT_MAX_ATTEMPTS: '1',
      HOME: path.join(dir, 'home'),
      TMPDIR: path.join(dir, 'tmp'),
      TEST_RECORD: calls,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => sink.push(chunk.toString()));
  child.stderr.on('data', chunk => sink.push(chunk.toString()));
  await waitFor(() => sink.join('').includes('Consuming'), 30000, 'the subscriber to start consuming');
  return { child, record: calls };
}

async function stopSubscriber(child) {
  child.kill('SIGTERM');
  await new Promise(resolve => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 10000);
    child.on('exit', () => { clearTimeout(timer); resolve(); });
  });
}

before(async () => {
  const { createClient } = require('redis');
  redis = createClient({ url: REDIS_URL });
  await redis.connect();

  ({ child: subscriber, record } = await startSubscriber(path.join(__dirname, 'subscriber.js'), PROJECT, output));
});

after(async () => {
  if (subscriber) await stopSubscriber(subscriber);
  if (redis) {
    for (const project of [PROJECT, TABLES_PROJECT]) {
      const stream = `vertair:agent:${project}:${SUFFIX}`;
      await redis.del([`vertair:gateway:${project}`, stream, `${stream}:dead`]);
    }
    await redis.quit();
  }
});

// Publishes one dispatch and waits for the subscriber's task status for it.
async function dispatch(prompt, project = PROJECT) {
  const taskId = crypto.randomUUID();
  const envelope = {
    schemaVersion: '1', messageId: crypto.randomUUID(), kind: 'task', project,
    taskId, contextId: crypto.randomUUID(), correlationId: null, createdAt: new Date().toISOString(),
    payload: { kind: 'message', messageId: crypto.randomUUID(), taskId, role: 'user', parts: [{ kind: 'text', text: prompt }] },
  };
  await redis.xAdd(`vertair:agent:${project}:${SUFFIX}`, '*', { data: JSON.stringify(envelope) });
  return waitFor(async () => {
    for (const entry of await redis.xRange(`vertair:gateway:${project}`, '-', '+')) {
      const status = JSON.parse(entry.message.data);
      if (status.taskId === taskId && status.kind === 'task_status') return status.payload;
    }
    return null;
  }, 30000, `the task status of ${taskId}`);
}

function harnessCalls() {
  return fs.existsSync(record) ? fs.readFileSync(record, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
}

const removed = argv => {
  const flag = argv.find(arg => arg.startsWith('--disallowedTools='));
  return flag ? flag.slice('--disallowedTools='.length).split(',').sort() : [];
};

test('a dispatch launches with the block\'s model, its tool removals and turn limit, only its skills, and its instruction files from the snapshot', async () => {
  const granted = Object.keys(TABLES.tools).filter(name => name !== 'fetch-web');
  const prompt = [
    '## DISPATCH',
    'Agent id: backend-agent',
    `Model: ${TABLES.models.standard}`,
    `Tools: ${granted.join(', ')}`,
    // A module's skill, two commons skills, and one named twice.
    'Skills: a2a-submit, comment-threads, a2a-submit, requirements-first',
    'Max steps: 5',
    '',
    '## ROLE',
    'Read your full agent definition before taking any action:',
    '/agent-docs/modules/core/instructions/backend-agent.md',
  ].join('\n');
  const before = harnessCalls().length;
  const status = await dispatch(prompt);
  assert.strictEqual(status.status, 'completed', JSON.stringify(status));

  const call = harnessCalls()[before];
  assert.ok(call, 'the harness was started');
  assert.deepStrictEqual(call.argv.slice(0, 4), ['--print', '--dangerously-skip-permissions', '--model', TABLES.models.standard]);
  assert.deepStrictEqual(removed(call.argv), [...TABLES.tools['fetch-web']].sort(),
    'only the harness tools mapped to the one tool the grant lacks are removed');
  assert.strictEqual(call.argv[call.argv.indexOf('--max-turns') + 1], '5');
  assert.strictEqual(call.argv.at(-1), '-');
  assert.strictEqual(call.agentId, 'backend-agent');
  assert.deepStrictEqual(call.homeSkills, ['a2a-submit', 'comment-threads', 'requirements-first']);
  assert.deepStrictEqual(call.snapshotSkills, ['a2a-submit', 'comment-threads', 'requirements-first']);
  assert.ok(!call.prompt.includes('## DISPATCH'), 'the block is removed');
  assert.ok(!call.prompt.includes('/agent-docs/'), 'no path in the prompt names the live mount');
  assert.strictEqual(call.instructions.length, 1);
  assert.ok(call.instructions[0].exists && call.instructions[0].inSnapshot, JSON.stringify(call.instructions));
});

test('a grant without run-shell launches with every harness tool the table maps to run-shell removed', async () => {
  const granted = Object.keys(TABLES.tools).filter(name => name !== 'run-shell');
  const before = harnessCalls().length;
  const status = await dispatch(`## DISPATCH\nAgent id: backend-agent\nModel: model-one\nTools: ${granted.join(',')}\nSkills: \n\nprompt`);
  assert.strictEqual(status.status, 'completed', JSON.stringify(status));
  const call = harnessCalls()[before];
  assert.ok(TABLES.tools['run-shell'].length >= 2, 'run-shell maps to every shell-running harness tool');
  assert.deepStrictEqual(removed(call.argv), [...TABLES.tools['run-shell']].sort());
});

test('an empty grant and no skills launch with every mapped harness tool removed and an empty skills directory', async () => {
  const before = harnessCalls().length;
  const status = await dispatch('## DISPATCH\nAgent id: backend-agent\nModel: model-one\nTools: \nSkills: \n\nprompt');
  assert.strictEqual(status.status, 'completed', JSON.stringify(status));
  const call = harnessCalls()[before];
  assert.deepStrictEqual(removed(call.argv), [...new Set(Object.values(TABLES.tools).flat())].sort());
  assert.ok(!call.argv.includes('--max-turns'));
  assert.deepStrictEqual(call.homeSkills, []);
});

test('a prompt with no DISPATCH block, and a block with no Tools line, are refused and nothing is launched', async () => {
  const before = harnessCalls().length;
  const noBlock = await dispatch('You are working on a task.');
  assert.strictEqual(noBlock.status, 'failed');
  assert.strictEqual(noBlock.reason, 'invalid_message');
  assert.match(noBlock.diagnostic, /does not open with a ## DISPATCH block/);
  const noTools = await dispatch('## DISPATCH\nAgent id: backend-agent\nModel: model-one\nSkills: a2a-submit\n\nprompt');
  assert.strictEqual(noTools.status, 'failed');
  assert.match(noTools.diagnostic, /no "Tools" line/);
  assert.strictEqual(harnessCalls().length, before, 'the harness was never started');
});

test('a missing or corrupt binding tables file fails the dispatch as binding_tables_unreadable, naming the file, and nothing is launched', async () => {
  // A copy of the subscriber whose binding/ beside it is this test's own;
  // everything else it loads is the checkout's.
  const dir = tempDir('t2-tables-');
  fs.copyFileSync(path.join(__dirname, 'subscriber.js'), path.join(dir, 'subscriber.js'));
  for (const rel of ['commons', 'dispatch-snapshot.js', 'channel-suffixes.js']) {
    fs.symlinkSync(path.join(__dirname, rel), path.join(dir, rel));
  }
  fs.mkdirSync(path.join(dir, 'binding'));
  const tablesFile = path.join(dir, 'binding', 'tables.json');
  const sink = [];
  const { child, record: calls } = await startSubscriber(path.join(dir, 'subscriber.js'), TABLES_PROJECT, sink);
  try {
    const prompt = '## DISPATCH\nAgent id: backend-agent\nModel: model-one\nTools: \nSkills: \n\nprompt';
    for (const [what, write] of [
      ['missing', () => {}],
      ['not JSON', () => fs.writeFileSync(tablesFile, '{ "tools": ')],
      ['without a tool table', () => fs.writeFileSync(tablesFile, JSON.stringify({ models: {} }))],
    ]) {
      write();
      const status = await dispatch(prompt, TABLES_PROJECT);
      assert.strictEqual(status.status, 'failed', what);
      assert.strictEqual(status.reason, 'binding_tables_unreadable', `${what}: ${JSON.stringify(status)}`);
      assert.ok(status.diagnostic.includes(tablesFile), `${what}: the diagnostic names the tables file: ${status.diagnostic}`);
    }
    assert.ok(!fs.existsSync(calls), 'the harness was never started');
  } finally {
    await stopSubscriber(child);
  }
});

test('a skill in no skills directory fails the dispatch, naming the skill, and nothing is launched', async () => {
  const before = harnessCalls().length;
  const status = await dispatch('## DISPATCH\nAgent id: backend-agent\nModel: model-one\nTools: \nSkills: no-such-skill\n\nprompt');
  assert.strictEqual(status.status, 'failed');
  assert.strictEqual(status.reason, 'commons_snapshot_failed');
  assert.match(status.diagnostic, /"no-such-skill"/);
  assert.strictEqual(harnessCalls().length, before);
});
