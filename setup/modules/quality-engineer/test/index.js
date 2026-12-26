// Tests for the quality-engineer module (Quality Engineer REQ-01, REQ-03 to
// REQ-07). No test calls a model or starts a harness: `qe_turn` is run with a
// stubbed `state.execution`, as the core module's test runs `harness_turn`,
// and `qe-report` runs as a process from a real dispatch snapshot, against an
// HTTP stand-in for Core's work item read in front of the runtime's fake of
// Core's thread store, and the test lane's Redis.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startFakeCore } from '../../../runtime/test/fake-core.js';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const moduleDir = path.join(here, '..');
const modulesDir = path.join(moduleDir, '..');
const setupDir = path.join(modulesDir, '..');
const repoRoot = path.join(setupDir, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(moduleDir, 'package.json'), 'utf8'));
const defs = await import('../definitions.ts');
const toolsModule = await import('../tools.ts');

const ID = 'quality-engineer-agent';
const SIX_TOOLS = ['read-file', 'search-files', 'run-shell', 'fetch-web', 'memory-query', 'qe-report'];
const entry = manifest.vertair.agents[ID];
const prompt = defs.prompts[entry.prompt];

const scratch = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}
after(() => { for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true }); });

// ---- REQ-01, REQ-03, REQ-06, REQ-07: the definition

test('definition loads with v10.0\'s validation, maxSessionTurns 3, tools, skill, handler side; manifest entry\'s prompt field is quality-engineer and its display name Quality Engineer Agent (REQ-01, REQ-03, REQ-07)', () => {
  // v10.0's validation is the registry's: discovery of every module under
  // setup/modules, each manifest checked and each definition file loaded.
  const projects = path.join(tempDir('qe-projects-'), 'projects.json');
  fs.writeFileSync(projects, JSON.stringify({ projects: [{ name: 'qe-test', agents: ['refinement-agent', ID] }] }));
  const script = `
    process.env.VERTAIR_MODULES_PATH = ${JSON.stringify(modulesDir)};
    process.env.PROJECTS_CONFIG_PATH = ${JSON.stringify(projects)};
    console.log = () => {};
    const registry = require(${JSON.stringify(path.join(repoRoot, 'services', 'scrummaster', 'src', 'registry.js'))});
    const agent = registry.getAgent(${JSON.stringify(ID)});
    process.stdout.write(JSON.stringify({
      found: Boolean(agent),
      displayName: agent && agent.displayName,
      workingPrompt: agent && agent.workingPrompt,
      handlers: agent && Object.keys(agent.handlers || {}),
      offered: registry.getRefinementAssignableAgents('qe-test').map(a => a.id),
      suffix: agent && agent.routing && agent.routing.channelSuffix,
    }));
  `;
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }));
  assert.equal(out.found, true, 'discovery reports quality-engineer-agent');
  assert.equal(out.displayName, 'Quality Engineer Agent');
  assert.equal(out.workingPrompt, 'quality-engineer');
  assert.deepEqual(out.handlers, ['qe_turn']);
  assert.ok(!out.offered.includes(ID), 'the Refinement Agent is not offered the Quality Engineer');
  assert.equal(out.suffix, 'quality', 'its stream is the quality channel');

  assert.deepEqual(manifest.standardagent.entryAgents, [ID]);
  assert.equal(manifest.vertair.specVersion, '0.2.0');
  assert.equal(entry.displayName, 'Quality Engineer Agent');
  assert.equal(entry.routing.channelSuffix, 'quality');
  assert.equal(entry.assignableByRefinement, false);
  assert.equal(entry.exception, undefined, 'it is in the standard\'s form');
  assert.equal(entry.prompt, 'quality-engineer');

  const agent = defs.agents[ID];
  assert.equal(agent.maxSessionTurns, 3);
  assert.deepEqual(agent.sideA, { handler: 'qe_turn' });
  assert.equal('stopOnResponse' in agent.sideA, false);
  assert.equal('maxSteps' in agent.sideA, false);
  assert.equal(prompt.model, 'standard');
  assert.deepEqual(prompt.tools, SIX_TOOLS);
  assert.deepEqual(prompt.skills, ['quality-engineer', 'memory-query']);
});

test('a project registered after the module is added enables quality-engineer-agent (Pull Request Verification REQ-10)', () => {
  // The registration script's own filter, read from it and run over the real manifests.
  const script = fs.readFileSync(path.join(repoRoot, 'scripts', 'init-project.sh'), 'utf8');
  const filter = /PROJECT_AGENTS=\$\(jq -cn '([\s\S]*?)' "\$\{MANIFESTS\[@\]\}"\)/.exec(script);
  assert.ok(filter, 'init-project.sh holds its agents filter');
  const manifests = fs.readdirSync(modulesDir).map(d => path.join(modulesDir, d, 'package.json')).filter(f => fs.existsSync(f));
  const enabled = JSON.parse(execFileSync('jq', ['-cn', filter[1], ...manifests], { encoding: 'utf8' }));
  assert.ok(enabled.includes('backend-agent'), 'the filter enables the implementation roles');
  assert.ok(enabled.includes(ID));
});

test('grant holds neither edit-file nor write-file (REQ-03)', () => {
  assert.ok(!prompt.tools.includes('edit-file'));
  assert.ok(!prompt.tools.includes('write-file'));
});

test('qe_turn resolves within the module\'s own handlers record, and no tools record is exported (REQ-07)', () => {
  assert.deepEqual(Object.keys(defs.handlers), ['qe_turn']);
  assert.equal(defs.handlers[defs.agents[ID].sideA.handler], defs.handlers.qe_turn);
  assert.equal(typeof defs.handlers.qe_turn.execute, 'function');
  assert.equal(defs.tools, undefined, 'a tools export would be read as function tools');
});

test('qe-report is a script tool in the module\'s tools/, executable, declared in the definition (REQ-05)', () => {
  const [tool] = toolsModule.scriptTools;
  assert.equal(tool.name, 'qe-report');
  assert.equal(tool.script, 'setup/modules/quality-engineer/tools/qe-report');
  const file = path.join(repoRoot, tool.script);
  assert.ok(fs.statSync(file).mode & 0o111, 'qe-report is executable');
  assert.ok(fs.readFileSync(file, 'utf8').startsWith('#!/usr/bin/env node\n'));
  assert.ok(prompt.tools.includes('qe-report'));
});

test('the quality-engineer skill is in the module\'s skills/ and names itself (REQ-06)', () => {
  const text = fs.readFileSync(path.join(moduleDir, 'skills', 'quality-engineer', 'SKILL.md'), 'utf8');
  const front = /^---\n([\s\S]*?)\n---/.exec(text);
  assert.ok(front, 'SKILL.md has front matter');
  assert.match(front[1], /^name: quality-engineer$/m);
  assert.match(front[1], /^description: \S/m);
  assert.doesNotMatch(front[1], /^requests-tools:/m, 'the skill widens no grant');
  for (const verdict of ['pass', 'fail', 'ambiguous', 'unverifiable']) assert.ok(text.includes(`\`${verdict}\``), verdict);
  assert.ok(text.includes('qe-report'));
  const instructions = prompt.instructions.join('\n');
  assert.ok(instructions.length > 0, 'the prompt names an instruction file');
});

test('the instructions name the release check, its preview address and its proof per criterion, and let fetch-web read the prompt\'s address (Release in Vertair REQ-06, Release Candidate Verdict REQ-03)', () => {
  const text = prompt.instructions.map(p => fs.readFileSync(path.join(moduleDir, p), 'utf8')).join('\n').replace(/\s+/g, ' ');
  // The two existing forms stay.
  assert.ok(text.includes('`Verify pull request: <url>` means the change is that pull request\'s head.'));
  assert.ok(text.includes('`Verify story: <id>` means the change is the revision that Beta runs'));
  // The third form.
  assert.ok(text.includes('`Verify release: <id>` means the change is the release\'s candidate commit.'));
  assert.match(text, /Your prompt names that commit, the build and the preview address\. Judge the running software at the preview address\./);
  assert.match(text, /When the prompt gives no preview address, you can start the software yourself/);
  assert.match(text, /A release check is about the stories working together in one build\. Each criterion still needs its own proof\./);
  // fetch-web reads the prompt's address, besides a page a criterion names.
  assert.match(text, /Use `fetch-web` only for the address your prompt gives \(the Beta address or the preview address\) and to read a page a criterion names\./);
});

// ---- REQ-07: qe_turn with a stub session

// `calls` holds the turn and the reads; `log` holds those and the writes too,
// in order. `before` seeds the thread's values, as an earlier turn left them.
function stubState({ outcome = 'completed', verdictAfterTurn, before = {} } = {}) {
  const values = new Map(Object.entries(before));
  const calls = [];
  const log = [];
  return {
    calls,
    log,
    values,
    execution: {
      async runHarnessTurn() {
        calls.push('turn');
        log.push('turn');
        if (verdictAfterTurn !== undefined) values.set('qe-verdict', verdictAfterTurn);
        return { outcome, output: '' };
      },
    },
    async getValue(key) { calls.push(`get ${key}`); log.push(`get ${key}`); return values.has(key) ? values.get(key) : null; },
    async setValue(key, value) {
      log.push(`set ${key} ${JSON.stringify(value ?? null)}`);
      if (value === null || value === undefined) values.delete(key);
      else values.set(key, value);
    },
  };
}

test('qe_turn with a stub session: no qe-report fails the step naming the missing verdict (REQ-07)', async () => {
  const state = stubState();
  await assert.rejects(defs.handlers.qe_turn.execute(state, { text: 'dispatch' }), /^Error: no verdict was given$/);
  assert.deepEqual(state.calls, ['turn', 'get qe-verdict']);
});

test('qe_turn with a stub session: an accepted report completes the step with qe-verdict set (REQ-07)', async () => {
  const state = stubState({ verdictAfterTurn: 'fail' });
  await defs.handlers.qe_turn.execute(state, { text: 'dispatch' });
  assert.deepEqual(state.calls, ['turn', 'get qe-verdict']);
  assert.equal(state.values.get('qe-verdict'), 'fail');
});

test('qe_turn leaves a turn that did not complete to the runtime\'s own outcome (REQ-07)', async () => {
  const state = stubState({ outcome: 'failed' });
  await defs.handlers.qe_turn.execute(state, { text: 'dispatch' });
  assert.deepEqual(state.calls, ['turn'], 'a failed or cancelled turn keeps its own reason');
});

test('qe_turn deletes the thread\'s old qe-verdict, then its old qe-report, before the turn starts (Verdict Check and Rework REQ-01)', async () => {
  const state = stubState({ verdictAfterTurn: 'pass', before: { 'qe-verdict': 'fail', 'qe-report': [{ criterion: 'x', verdict: 'fail', proof: 'y' }] } });
  await defs.handlers.qe_turn.execute(state, { text: 'dispatch' });
  assert.deepEqual(state.log, ['set qe-verdict null', 'set qe-report null', 'turn', 'get qe-verdict']);
  assert.equal(state.values.get('qe-verdict'), 'pass', 'the verdict of this turn');
});

test('qe_turn: a turn that ends with no report, on a thread that holds an older verdict, fails with no verdict was given (Verdict Check and Rework REQ-01)', async () => {
  const state = stubState({ before: { 'qe-verdict': 'pass', 'qe-report': [{ criterion: 'x', verdict: 'pass', proof: 'y' }] } });
  await assert.rejects(defs.handlers.qe_turn.execute(state, { text: 'dispatch' }), /^Error: no verdict was given$/);
  assert.equal(state.values.has('qe-verdict'), false, 'the older verdict is gone');
  assert.equal(state.values.has('qe-report'), false, 'the older report is gone');
});

test('qe_turn: a failed or cancelled turn on a thread with an older verdict keeps its own outcome (Verdict Check and Rework REQ-01)', async () => {
  for (const outcome of ['failed', 'cancelled']) {
    const state = stubState({ outcome, before: { 'qe-verdict': 'pass' } });
    await defs.handlers.qe_turn.execute(state, { text: 'dispatch' });
    assert.deepEqual(state.log, ['set qe-verdict null', 'set qe-report null', 'turn'], outcome);
  }
});

// ---- REQ-04, REQ-05: qe-report

// Core's work item read, which the runtime's fake of Core does not serve, in
// front of that fake, which serves the thread values thread-state writes.
async function startCore() {
  const fake = await startFakeCore();
  const items = new Map();
  const writes = [];          // `<thread id> <key>` of every value write, in order
  const refuseKeys = new Set(); // value keys whose write answers 500
  const target = new URL(fake.url);
  const server = http.createServer((req, res) => {
    const v = /^\/a2a\/tasks\/([^/]+)\/values\/([^/?]+)$/.exec(req.url);
    if (v && req.method === 'PUT') {
      const key = decodeURIComponent(v[2]);
      writes.push(`${decodeURIComponent(v[1])} ${key}`);
      if (refuseKeys.has(key)) {
        req.resume();
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unavailable', message: 'the store is unavailable' }));
        return;
      }
    }
    const m = /^\/work-items\/([^/?]+)(\?.*)?$/.exec(req.url);
    if (m && req.method === 'GET') {
      const item = items.get(decodeURIComponent(m[1]));
      res.writeHead(item ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(item || { detail: 'Not found.' }));
      return;
    }
    const upstream = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, answer => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    });
    req.pipe(upstream);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    project: name => fake.addProject(name),
    workItem(project, criteria) {
      const id = crypto.randomUUID();
      items.set(id, { id, project, type: 'story', storyDetail: { acceptance_criteria: criteria } });
      fake.addThread(id, project);
      return id;
    },
    value: (id, key) => (fake.thread(id).values.has(key) ? fake.thread(id).values.get(key) : null),
    setValue(id, key, value) {
      if (value === null || value === undefined) fake.thread(id).values.delete(key);
      else fake.thread(id).values.set(key, value);
    },
    writes,
    refuseKeys,
    async close() { server.close(); await fake.close?.(); },
  };
}


// The tool as a child process, run asynchronously: the stand-in for Core it
// calls is served by this process, which a synchronous spawn would block.
function runTool(file, args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (input !== undefined) child.stdin.end(input);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.on('error', reject);
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

const globalModules = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
const { createClient } = require(require.resolve('redis', { paths: [globalModules] }));
const { createSnapshot, sessionEnv } = require(path.join(setupDir, 'dispatch-snapshot.js'));
// The harness session-id variable a2a-submit reads, from its own source, so
// no harness name is written here.
const SESSION_ID_VARIABLE = /const SESSION_ID_VARIABLE = '([^']+)'/.exec(fs.readFileSync(path.join(setupDir, 'commons', 'tools', 'a2a-submit.js'), 'utf8'))[1];
const REDIS_HOST = process.env.REDIS_TEST_HOST;
const REDIS_PORT = process.env.REDIS_TEST_PORT;

const core = await startCore();
const redis = createClient({ url: `redis://${REDIS_HOST}:${REDIS_PORT}` });
await redis.connect();
const snapshot = createSnapshot({ source: setupDir, root: tempDir('qe-snapshot-') });
after(async () => { await redis.quit(); await core.close(); });

// One session: its own project, work item and thread, and the tool run from
// the snapshot with the turn's environment.
async function session(criteria) {
  const project = `qe-test-${crypto.randomUUID().slice(0, 8)}`;
  const token = core.project(project);
  const id = core.workItem(project, criteria);
  const env = {
    ...process.env,
    ...sessionEnv(snapshot),
    NODE_PATH: globalModules,
    PROJECT_NAME: project,
    REDIS_HOST,
    REDIS_PORT,
    A2A_TASK_ID: id,
    A2A_CONTEXT_ID: crypto.randomUUID(),
    A2A_LAST_MESSAGE_ID: crypto.randomUUID(),
    VERTAIR_THREAD_ID: id,
    VERTAIR_CORE_TOKEN: token,
    VERTAIR_CORE_URL: core.url,
    [SESSION_ID_VARIABLE]: crypto.randomUUID(),
  };
  const stream = `vertair:gateway:${project}`;
  const tool = path.join(snapshot.dispatchDir, 'modules', 'quality-engineer', 'tools', 'qe-report');
  return {
    id,
    stream,
    stdin: report => runTool(tool, [], env, JSON.stringify(report)),
    run: report => runTool(tool, [typeof report === 'string' ? report : JSON.stringify(report)], env),
    async entries() { return redis.xRange(stream, '-', '+'); },
    verdict: () => core.value(id, 'qe-verdict'),
    report: () => core.value(id, 'qe-report'),
    writes: () => core.writes.filter(w => w.startsWith(`${id} `)).map(w => w.slice(id.length + 1)),
    async cleanup() { await redis.del(stream); },
  };
}

const NUMBERED = '1. The endpoint returns 404 for an unknown id\n2. The list is sorted by date\n\n3. The page shows the total';
const [C1, C2, C3] = ['The endpoint returns 404 for an unknown id', 'The list is sorted by date', 'The page shows the total'];

function textOf(entry) {
  const envelope = JSON.parse(entry.message.data);
  return envelope.payload.message.parts.filter(p => p.kind === 'text').map(p => p.text).join('\n');
}

test('qe-report takes three criteria from a numbered field; all ambiguous or unverifiable gives pass; the four malformed reports are refused and nothing reaches the gateway stream (REQ-05)', async () => {
  const s = await session(NUMBERED);
  try {
    // Three criteria: a report judging only two is short by the third, named.
    const short = await s.run([{ criterion: C1, verdict: 'pass', proof: 'a.js:1' }, { criterion: C2, verdict: 'pass', proof: 'a.js:2' }]);
    assert.equal(short.status, 1);
    assert.match(short.stderr, new RegExp(`The criterion "${C3}" has no entry`));
    assert.equal((await s.entries()).length, 0);

    const malformed = [
      [[{ criterion: C1, verdict: 'impossible', proof: 'x' }, { criterion: C2, verdict: 'pass', proof: 'y' }, { criterion: C3, verdict: 'pass', proof: 'z' }], /verdict "impossible" is not one of pass, fail, ambiguous, unverifiable/],
      [[{ criterion: C1, verdict: 'pass' }, { criterion: C2, verdict: 'ambiguous', readings: ['one'] }, { criterion: C3, verdict: 'unverifiable' }], /Entry 1 is pass but has no proof[\s\S]*Entry 2 is ambiguous but does not give its readings[\s\S]*Entry 3 is unverifiable but has no proof/],
      [[{ criterion: C1, verdict: 'pass', proof: 'x' }, { criterion: C2, verdict: 'pass', proof: 'y' }, { criterion: C3, verdict: 'pass', proof: 'z' }, { criterion: 'The page is blue', verdict: 'pass', proof: 'w' }], /criterion "The page is blue" is not in the work item's acceptance criteria/],
      [[{ criterion: C1, verdict: 'pass', proof: 'x' }, { criterion: C3, verdict: 'pass', proof: 'z' }], new RegExp(`The criterion "${C2}" has no entry: give it a verdict`)],
    ];
    for (const [report, fix] of malformed) {
      const result = await s.run(report);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, fix);
      assert.match(result.stderr, /Nothing was published\.$/m);
    }
    assert.equal((await s.entries()).length, 0, 'nothing reached the gateway stream');
    assert.equal(s.verdict(), null, 'no verdict was recorded');

    const result = await s.run([
      { criterion: C1, verdict: 'ambiguous', readings: ['Any unknown id', 'Only a malformed id'] },
      { criterion: C2, verdict: 'unverifiable', proof: 'Needs a running image' },
      { criterion: `3. ${C3}`, verdict: 'unverifiable', proof: 'Needs a browser' },
    ]);
    assert.equal(result.status, 0, result.stderr);
    const entries = await s.entries();
    assert.equal(entries.length, 1, 'one comment');
    const text = textOf(entries[0]);
    const lines = text.split('\n');
    assert.equal(lines[0], 'pass');
    assert.ok(lines.includes(`- ambiguous: ${C1}`));
    assert.ok(lines.includes(`- unverifiable: ${C2}`));
    assert.ok(lines.includes(`- unverifiable: ${C3}`));
    assert.equal(s.verdict(), 'pass');
  } finally {
    await s.cleanup();
  }
});

test('qe-report refuses a fifth verdict and a pass with no proof (REQ-04)', async () => {
  const s = await session('- Only criterion');
  try {
    const fifth = await s.run([{ criterion: 'Only criterion', verdict: 'impossible', proof: 'x' }]);
    assert.equal(fifth.status, 1);
    assert.match(fifth.stderr, /not one of pass, fail, ambiguous, unverifiable/);
    const bare = await s.run([{ criterion: 'Only criterion', verdict: 'pass', proof: '  ' }]);
    assert.equal(bare.status, 1);
    assert.match(bare.stderr, /is pass but has no proof: give a file:line, a test name or command output/);
    assert.equal((await s.entries()).length, 0);
  } finally {
    await s.cleanup();
  }
});

test('qe-report derives the overall verdict: one fail makes the whole fail, whatever else the report holds (REQ-04, REQ-05)', async () => {
  const s = await session(NUMBERED);
  try {
    const result = await s.run([
      { criterion: C1, verdict: 'pass', proof: 'api/views.py:42; test_unknown_id passed' },
      { criterion: C2, verdict: 'fail', proof: 'api/views.py:58 orders by id' },
      { criterion: C3, verdict: 'ambiguous', readings: ['The count', 'The sum'] },
    ]);
    assert.equal(result.status, 0, result.stderr);
    const [entry] = await s.entries();
    const lines = textOf(entry).split('\n');
    assert.equal(lines[0], 'fail');
    assert.ok(lines.includes(`2. fail: ${C2}`));
    assert.ok(lines.includes('   Proof: api/views.py:58 orders by id'));
    assert.equal(s.verdict(), 'fail');
  } finally {
    await s.cleanup();
  }
});

test('qe-report reads the report on standard input too, and refuses more than one argument (REQ-05)', async () => {
  const s = await session('* Only criterion');
  try {
    const tool = path.join(snapshot.dispatchDir, 'modules', 'quality-engineer', 'tools', 'qe-report');
    const two = await runTool(tool, ['[]', 'extra'], process.env);
    assert.equal(two.status, 64);
    assert.equal((await s.entries()).length, 0);
    const ok = await s.stdin([{ criterion: 'Only criterion', verdict: 'pass', proof: 'x.js:1' }]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(s.verdict(), 'pass');
  } finally {
    await s.cleanup();
  }
});

test('qe-report refuses a work item that is not the session\'s, and publishes nothing (REQ-05)', async () => {
  const s = await session('- Only criterion');
  try {
    const env = { ...process.env, ...sessionEnv(snapshot), VERTAIR_THREAD_ID: crypto.randomUUID(), VERTAIR_CORE_URL: core.url };
    const tool = path.join(snapshot.dispatchDir, 'modules', 'quality-engineer', 'tools', 'qe-report');
    const result = await runTool(tool, ['[]'], env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Core answered 404/);
    assert.equal((await s.entries()).length, 0);
  } finally {
    await s.cleanup();
  }
});

test('qe_turn over a real qe-report: the verdict the tool records is the one the handler reads (REQ-05, REQ-07)', async () => {
  const s = await session(NUMBERED);
  try {
    const state = {
      execution: {
        async runHarnessTurn() {
          const result = await s.run([
            { criterion: C1, verdict: 'pass', proof: 'a:1' },
            { criterion: C2, verdict: 'fail', proof: 'b:2' },
            { criterion: C3, verdict: 'pass', proof: 'c:3' },
          ]);
          assert.equal(result.status, 0, result.stderr);
          return { outcome: 'completed', output: result.stdout };
        },
      },
      async getValue(key) { return core.value(s.id, key); },
      async setValue(key, value) { core.setValue(s.id, key, value); },
    };
    await defs.handlers.qe_turn.execute(state, { text: 'dispatch' });
    assert.equal(s.verdict(), 'fail');
  } finally {
    await s.cleanup();
  }
});

test('qe-report records the report it accepted, unchanged, as qe-report, before qe-verdict; the comment is as before (Verdict Check and Rework REQ-01)', async () => {
  const s = await session(NUMBERED);
  try {
    const report = [
      { criterion: C1, verdict: 'pass', proof: 'api/views.py:42; test_unknown_id passed' },
      { criterion: C2, verdict: 'fail', proof: 'api/views.py:58 orders by id' },
      { criterion: `3. ${C3}`, verdict: 'ambiguous', readings: ['The count', 'The sum'] },
    ];
    const result = await s.run(report);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(s.report(), report, 'the accepted report, with its proofs and readings, equal to what was submitted');
    assert.equal(s.verdict(), 'fail');
    assert.deepEqual(s.writes(), ['qe-report', 'qe-verdict'], 'the report is written before the verdict');
    const entries = await s.entries();
    assert.equal(entries.length, 1, 'one comment');
    assert.equal(textOf(entries[0]).split('\n')[0], 'fail');
  } finally {
    await s.cleanup();
  }
});

test('qe-report: when recording the report fails, the tool exits with an error and records no verdict (Verdict Check and Rework REQ-01)', async () => {
  const s = await session('- Only criterion');
  core.refuseKeys.add('qe-report');
  try {
    const result = await s.run([{ criterion: 'Only criterion', verdict: 'pass', proof: 'x.js:1' }]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /recording it on the thread failed; the verdict was not recorded/);
    assert.equal(s.verdict(), null, 'no verdict');
    assert.equal(s.report(), null);
    assert.deepEqual(s.writes(), ['qe-report'], 'qe-verdict was never written');
  } finally {
    core.refuseKeys.delete('qe-report');
    await s.cleanup();
  }
});

test('qe_turn over a real qe-report: a second turn that ends with no report, on the thread the first turn left a verdict on, fails with no verdict was given (Verdict Check and Rework REQ-01)', async () => {
  const s = await session('- Only criterion');
  try {
    let submit = true;
    const state = {
      execution: {
        async runHarnessTurn() {
          if (submit) {
            const result = await s.run([{ criterion: 'Only criterion', verdict: 'pass', proof: 'x.js:1' }]);
            assert.equal(result.status, 0, result.stderr);
          }
          return { outcome: 'completed', output: '' };
        },
      },
      async getValue(key) { return core.value(s.id, key); },
      async setValue(key, value) { core.setValue(s.id, key, value); },
    };
    await defs.handlers.qe_turn.execute(state, { text: 'dispatch' });
    assert.equal(s.verdict(), 'pass', 'the first turn\'s verdict');
    submit = false;
    await assert.rejects(defs.handlers.qe_turn.execute(state, { text: 'dispatch' }), /^Error: no verdict was given$/);
    assert.equal(s.verdict(), null);
    assert.equal(s.report(), null);
  } finally {
    await s.cleanup();
  }
});
