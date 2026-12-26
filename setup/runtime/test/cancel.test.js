// A turn's processes, all of them: a cancelled turn's (Agent Runtime REQ-13,
// coordinator decision C9), and those of a session that runs beside another,
// loses its runtime, its output file or its memory, or cannot start (Concurrent
// Sessions REQ-04 to REQ-08): setup/runtime/main.ts runs as its own process
// against the test Redis and a fake of Core, and each turn runs, under the
// init program in its subreaper mode, a harness stand-in in the harness's
// observed process shape: it starts its shell in a new session with `setsid`,
// and the shell starts the live child.
//
// This host has no `tini`, so support.js puts a stand-in for it first on PATH
// for every file that imports it (INIT_BIN there). The images' real `tini` is
// exercised by the tests here that run in a container (containers.js).
//
// Two sessions that overlap here are two sessions of one runtime. A second
// runtime, with the same HOME and TMPDIR, stands for the one that starts
// beside the first or after it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { startFakeCore } from './fake-core.js';
import {
  addEntry, alive, cleanupRedis, dispatchPrompt, harnessHome, HARNESS_COMMAND, newProject, redisClient,
  removeScratch, SETUP_DIR, sleep, startRuntime, statuses, taskEnvelope, tempDir, waitFor,
} from './support.js';
import { CONTAINERS, removeContainers, startContainer } from './containers.js';
import { killTree } from '../cancel.ts';

// ---------------------------------------------------------------------------
// Shared with checkout.test.js
// ---------------------------------------------------------------------------

// The harness stand-in these tests run, written over support.js's in the
// test's bin/. It records, as JSON lines in TEST_RECORD, its start (its pid,
// its parent's command line, its working directory, its prompt, whether the
// repository credential reached it) and what each directive did. Directives, one per
// line, run in order:
//   DO write <name>    write <name> in the working directory
//   DO sh <command>    run <command> with sh, and record its status and output
//   DO serve           start a web server on PORT that answers with the thread
//   DO setsid-shell    start a shell in a new session whose child sleeps
//   DO setsid-orphan   the same, but the shell starts its child in the
//                      background and exits at once
//   DO late            on SIGTERM, write a late result and keep running
//   DO verify          record the working directory's HEAD, its remotes and
//                      whether a push from it works, then write a file there
//   DO sleep <ms>      wait
//   DO hang            never end on its own
//   DO say <text>      write 600 characters, then <text>, to standard output
//   DO exit <code>     exit at once, whatever it started still running
//   DO wait <name>     wait until <name> exists beside the record
//   DO skills          record the skills the harness would find: those of the
//                      directory its arguments add, and those of its HOME
//   DO oom             record the out-of-memory score adjustment of the
//                      harness, its parent and a child of a shell it starts
//   DO allocate        allocate memory until the kernel ends the process
//   DO kill <which>    SIGKILL a `child` it starts, its `root` or `itself`
const HARNESS = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const prompt = fs.readFileSync(0, 'utf8');
const record = entry => fs.appendFileSync(process.env.TEST_RECORD, JSON.stringify({ at: Date.now(), pid: process.pid, ...entry }) + '\\n');
const scratch = path.dirname(process.env.TEST_RECORD);
const stat = pid => { const t = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); const f = t.slice(t.lastIndexOf(')') + 2).split(' '); return { ppid: +f[1], pgid: +f[2], sid: +f[3] }; };
const waitFile = async file => { while (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').trim()) await new Promise(r => setTimeout(r, 20)); return Number(fs.readFileSync(file, 'utf8').trim()); };
const git = args => spawnSync('git', args, { encoding: 'utf8' });
(async () => {
  record({
    kind: 'start', ppid: process.ppid, ...stat(process.pid),
    parent: fs.readFileSync('/proc/' + process.ppid + '/cmdline', 'utf8').split('\\0').filter(Boolean),
    argv: process.argv.slice(2), cwd: process.cwd(), threadId: process.env.VERTAIR_THREAD_ID,
    credential: ['GH_TOKEN', 'GITHUB_TOKEN'].filter(name => name in process.env),
    prompt, treeId: process.env.VERTAIR_TREE_ID, port: process.env.PORT,
  });
  process.stdout.write('turn output for ' + process.env.A2A_TASK_ID + '\\n');
  let hang = false;
  for (const line of prompt.split('\\n')) {
    const [, verb, arg] = /^DO (\\S+) ?(.*)$/.exec(line) || [];
    if (!verb) continue;
    if (verb === 'write') { fs.writeFileSync(arg, 'partial edit\\n'); record({ kind: 'wrote', file: path.resolve(arg) }); }
    if (verb === 'sh') {
      const ran = spawnSync('sh', ['-c', arg], { encoding: 'utf8' });
      record({ kind: 'sh', command: arg, threadId: process.env.VERTAIR_THREAD_ID, status: ran.status, out: ran.stdout.trim(), err: ran.stderr.trim() });
    }
    if (verb === 'serve') {
      const server = require('http').createServer((req, res) => res.end(process.env.VERTAIR_THREAD_ID));
      await new Promise((resolve, reject) => server.on('error', reject).listen(process.env.PORT, resolve));
      record({ kind: 'serving', threadId: process.env.VERTAIR_THREAD_ID, port: server.address().port });
    }
    if (verb === 'setsid-shell') {
      const id = Math.random().toString(36).slice(2);
      const shellFile = path.join(scratch, id + '.shell'), childFile = path.join(scratch, id + '.child');
      spawn('setsid', ['sh', '-c', 'echo $$ > "$1"; sleep 600 & echo $! > "$2"; wait', 'sh', shellFile, childFile], { stdio: 'ignore' });
      const shellPid = await waitFile(shellFile), childPid = await waitFile(childFile);
      record({ kind: 'shell', shellPid, childPid, shell: stat(shellPid), child: stat(childPid) });
    }
    if (verb === 'setsid-orphan') {
      const childFile = path.join(scratch, Math.random().toString(36).slice(2) + '.orphan');
      const shell = spawn('setsid', ['sh', '-c', 'sleep 600 </dev/null >/dev/null 2>&1 & echo $! > "$1"', 'sh', childFile], { stdio: 'ignore' });
      await new Promise(r => shell.on('exit', r));
      const orphanPid = await waitFile(childFile);
      let orphan = stat(orphanPid);
      for (let i = 0; i < 100 && orphan.ppid === shell.pid; i += 1) { await new Promise(r => setTimeout(r, 20)); orphan = stat(orphanPid); }
      record({ kind: 'orphan', shellPid: shell.pid, shellGone: !fs.existsSync('/proc/' + shell.pid), orphanPid, orphan });
    }
    if (verb === 'late') {
      process.on('SIGTERM', () => {
        process.stdout.write('LATE RESULT\\n');
        process.stderr.write('LATE RESULT\\n');
        record({ kind: 'late' });
      });
    }
    if (verb === 'verify') {
      const push = git(['push']);
      record({
        kind: 'verify', cwd: process.cwd(), head: git(['rev-parse', 'HEAD']).stdout.trim(),
        remotes: git(['remote']).stdout.trim(), pushStatus: push.status, pushError: push.stderr.trim(),
      });
      fs.writeFileSync('verifier-wrote.txt', 'from the verifier\\n');
    }
    if (verb === 'wait') while (!fs.existsSync(path.join(scratch, arg))) await new Promise(r => setTimeout(r, 20));
    if (verb === 'skills') {
      const added = process.argv.filter(a => a.startsWith('--add-dir=')).map(a => a.slice('--add-dir='.length));
      const held = [...added, process.env.HOME].flatMap(dir => {
        try { return fs.readdirSync(path.join(dir, '.claude', 'skills')); } catch { return []; }
      });
      record({ kind: 'skills', threadId: process.env.VERTAIR_THREAD_ID, skills: held.sort(), added, home: process.env.HOME });
    }
    if (verb === 'oom') {
      const read = pid => Number(fs.readFileSync('/proc/' + pid + '/oom_score_adj', 'utf8'));
      const child = Number(spawnSync('sh', ['-c', 'sh -c "cat /proc/self/oom_score_adj"; exit 0'], { encoding: 'utf8' }).stdout);
      record({ kind: 'oom', runtimePid: stat(process.ppid).ppid, values: { root: read(process.ppid), harness: read(process.pid), child } });
    }
    if (verb === 'allocate') { const held = []; for (;;) { held.push(Buffer.alloc(16 << 20, 1)); await new Promise(r => setTimeout(r, 5)); } }
    if (verb === 'kill') {
      if (arg === 'child') record({ kind: 'killed', signal: spawnSync('sh', ['-c', 'kill -9 $$']).signal });
      else { process.kill(arg === 'root' ? process.ppid : process.pid, 'SIGKILL'); await new Promise(r => setTimeout(r, 60000)); }
    }
    if (verb === 'sleep') await new Promise(r => setTimeout(r, Number(arg)));
    if (verb === 'hang') hang = true;
    if (verb === 'say') await new Promise(r => process.stdout.write('-'.repeat(600) + arg, r));
    if (verb === 'exit') process.exit(Number(arg));
  }
  if (hang) { setInterval(() => {}, 1000); return; }
  record({ kind: 'end' });
})();
`;

// A harness home whose stand-in is this file's.
export function cancelHome() {
  const home = harnessHome();
  fs.writeFileSync(path.join(home.bin, HARNESS_COMMAND), HARNESS, { mode: 0o755 });
  home.harness = path.join(home.bin, HARNESS_COMMAND);
  home.of = kind => home.calls().filter(c => c.kind === kind);
  // Stands in for sudo and a verifier's user: runs the command after `--` as
  // the test's own user, whose group is then the verifier's.
  fs.writeFileSync(path.join(home.bin, 'sudo'), '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  return home;
}

// A project checkout: a clone of a bare origin with one commit, its HEAD,
// which is the origin's `main` and `dev`, beside an empty trees directory.
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
export function gitIn(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { env: GIT_ENV, encoding: 'utf8' }).trim();
}
export function makeCheckout() {
  const root = tempDir('runtime-checkout-');
  const origin = path.join(root, 'origin.git');
  const checkout = path.join(root, 'checkout');
  const trees = path.join(root, 'trees');
  fs.mkdirSync(trees);
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin]);
  execFileSync('git', ['clone', '--quiet', origin, checkout], { stdio: 'ignore' });
  fs.writeFileSync(path.join(checkout, 'README'), 'base\n');
  gitIn(checkout, 'add', 'README');
  gitIn(checkout, 'commit', '--quiet', '-m', 'base');
  gitIn(checkout, 'push', '--quiet', 'origin', 'HEAD:main', 'HEAD:dev');
  return { root, origin, checkout, trees, head: gitIn(checkout, 'rev-parse', 'HEAD') };
}

// Kills a process a failed test left behind, only if it is still one of this
// file's: a pid may have been reused by the time the suite ends.
export function killStray(pid) {
  let cmdline;
  try { cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { return; }
  if (!/sleep\x00600|runtime-|tini/.test(cmdline)) return;
  try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
}

const parentOf = pid => {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(text.slice(text.lastIndexOf(')') + 2).split(' ')[1]);
  } catch { return null; }
};

// ---------------------------------------------------------------------------

let core;
let redis;
const projects = [];
const runtimes = [];
const strays = [];

before(async () => {
  core = await startFakeCore();
  redis = await redisClient();
});

after(async () => {
  removeContainers();
  for (const runtime of runtimes) await runtime.kill();
  for (const pid of strays) killStray(pid);
  for (const project of projects) {
    for (const suffix of ['backend', 'frontend', 'pm-drafting']) await cleanupRedis(redis, project, suffix);
  }
  await redis.quit();
  await core.close();
  removeScratch();
});

function setup(prefix) {
  const project = newProject(prefix);
  projects.push(project);
  const token = core.addProject(project);
  const taskId = crypto.randomUUID();
  core.addThread(taskId, project);
  return { project, token, taskId, home: cancelHome() };
}

async function runtimeFor(ctx, options = {}) {
  const runtime = await startRuntime({ home: ctx.home, project: ctx.project, token: ctx.token, core, ...options });
  runtimes.push(runtime);
  return runtime;
}

const WRITER = ['read-file', 'edit-file', 'write-file', 'run-shell'];

test('REQ-13: a writer cancelled while its shell, started in a new session, runs a live child: every process ends within 10 s, the late result is not kept, the edit stays in the working tree, and the step ends only once the processes are gone', async () => {
  const ctx = setup('t4cancel');
  const repo = makeCheckout();
  const runtime = await runtimeFor(ctx, { timings: { cancelGraceMs: 1500 }, env: { VERTAIR_CHECKOUT_DIR: repo.checkout, VERTAIR_TREES_DIR: repo.trees } });
  const envelope = taskEnvelope(ctx.project, ctx.taskId,
    dispatchPrompt('DO write edit.txt\nDO setsid-shell\nDO late\nDO hang', { tools: WRITER }));
  await addEntry(redis, ctx.project, envelope);
  const [shell] = await waitFor(() => (ctx.home.of('shell').length ? ctx.home.of('shell') : null), 30000, 'the shell', runtime.log);
  const [start] = ctx.home.of('start');
  strays.push(start.ppid, start.pid, shell.shellPid, shell.childPid);

  // The turn runs under the init program in its subreaper mode, in its
  // working tree, and its shell is in a session of its own, as the harness's is.
  assert.match(start.parent.join(' '), /tini -s -- /, 'the harness\'s parent is `tini -s`');
  assert.equal(start.sid, start.ppid, 'the init program leads the turn\'s own session');
  const tree = path.join(repo.trees, ctx.taskId);
  assert.equal(start.cwd, tree, 'a writer runs in its working tree');
  assert.equal(shell.shell.sid, shell.shellPid, 'the shell started a new session');
  assert.notEqual(shell.shell.sid, start.sid);
  assert.equal(shell.child.sid, shell.shellPid, 'the live child is in the shell\'s session');

  core.setStatus(ctx.taskId, 'cancelled');
  const [late] = await waitFor(() => (ctx.home.of('late').length ? ctx.home.of('late') : null), 30000, 'the SIGTERM', runtime.log);
  // Between the SIGTERM and the end of the last process, the step goes on.
  assert.ok(alive(start.pid), 'the harness outlives SIGTERM');
  assert.equal(core.thread(ctx.taskId).steps[0].endedAt, null, 'the step has not ended while a process of the turn runs');

  const pids = [start.ppid, start.pid, shell.shellPid, shell.childPid];
  await waitFor(() => pids.every(pid => !alive(pid)), 10000, 'every process of the turn to end', runtime.log);
  const gone = Date.now();
  assert.ok(gone - late.at < 10000, `gone ${gone - late.at} ms after the cancel's first signal`);

  await waitFor(() => core.thread(ctx.taskId).steps[0].endedAt, 10000, 'the step to end', runtime.log);
  const [step] = core.thread(ctx.taskId).steps;
  assert.equal(step.outcome, 'cancelled');
  assert.equal(step.detail.reason, 'cancelled');
  assert.match(step.messages[0].text, /turn output for/);
  assert.doesNotMatch(JSON.stringify(step), /LATE RESULT/, 'the late result is not on the step\'s record');
  const logFile = path.join(ctx.home.dir, 'tmp', 'vertair-threads', ctx.taskId, 'steps', `${step.id}.log`);
  const log = fs.readFileSync(logFile, 'utf8');
  assert.doesNotMatch(log, /LATE RESULT/, 'nor in the step\'s output file');
  assert.match(log, /output after this point is not kept/);
  assert.equal(fs.readFileSync(path.join(tree, 'edit.txt'), 'utf8'), 'partial edit\n', 'the edit stays in the working tree');
  assert.equal(gitIn(repo.checkout, 'status', '--porcelain'), '', 'and not in the checkout');

  assert.ok(Date.parse(step.endedAt) >= late.at + 1500 - 50, 'ended after the grace period, once the processes were gone');
  assert.match(runtime.log(), /The cancelled turn on .* ended: \d+ processes gone/);
  await sleep(500);
  assert.deepEqual(await statuses(redis, ctx.project, ctx.taskId), [], 'a cancelled work item gets no task status');
});

test('REQ-13 (C9): the child a shell started in the background, in a new session, before exiting is re-parented to the turn\'s root and ended by the cancel', async () => {
  const ctx = setup('t4orphan');
  const runtime = await runtimeFor(ctx);
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('DO setsid-orphan\nDO hang'));
  await addEntry(redis, ctx.project, envelope);
  const [orphan] = await waitFor(() => (ctx.home.of('orphan').length ? ctx.home.of('orphan') : null), 30000, 'the orphan', runtime.log);
  const [start] = ctx.home.of('start');
  strays.push(start.ppid, start.pid, orphan.orphanPid);
  assert.ok(orphan.shellGone, 'the shell exited before the cancel');
  assert.equal(parentOf(orphan.orphanPid), start.ppid, 'the orphan\'s parent is now the turn\'s root');
  assert.notEqual(orphan.orphan.sid, start.sid, 'the orphan is outside the turn\'s session');

  const cancelledAt = Date.now();
  core.setStatus(ctx.taskId, 'abandoned', 'cancelled');
  await waitFor(() => [start.ppid, start.pid, orphan.orphanPid].every(pid => !alive(pid)), 12000, 'the orphan to end', runtime.log);
  assert.ok(Date.now() - cancelledAt < 11000, 'within one renewal and 10 seconds');
  await waitFor(() => core.thread(ctx.taskId).steps[0].endedAt, 10000, 'the step to end', runtime.log);
  assert.equal(core.thread(ctx.taskId).steps[0].outcome, 'cancelled');
});

test('REQ-13: the wall-clock cap\'s cancel ends the child of a shell started in a new session', async () => {
  const ctx = setup('t4wall');
  const runtime = await runtimeFor(ctx, { timings: { turnWallMs: 1500 } });
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('DO setsid-shell\nDO hang'));
  await addEntry(redis, ctx.project, envelope);
  const status = await waitFor(async () => (await statuses(redis, ctx.project, ctx.taskId))[0], 30000, 'the timeout', runtime.log);
  assert.equal(status.payload.reason, 'timeout');
  const [shell] = ctx.home.of('shell');
  const [start] = ctx.home.of('start');
  strays.push(start.ppid, start.pid, shell.shellPid, shell.childPid);
  assert.ok([start.ppid, start.pid, shell.shellPid, shell.childPid].every(pid => !alive(pid)), 'every process ended before the step did');
});

// The process walk on its own, for what an unprivileged test cannot make
// happen through the runtime: a process this user may not signal, as a PM
// Agent's session is to the runtime's user. Each test starts a root whose
// shell starts a child in a new session; the test's signal function refuses
// the child, as the kernel refuses with EPERM.
function startTree() {
  const dir = tempDir('runtime-walk-');
  const file = path.join(dir, 'child');
  const root = spawn('sh', ['-c', 'setsid sh -c \'sleep 600 & echo $! > "$1"; wait\' sh "$1"; wait', 'sh', file], { detached: true, stdio: 'ignore' });
  strays.push(root.pid);
  return {
    root: root.pid,
    // The child, and the group it is in, which the test refuses as well.
    async child() {
      const pid = await waitFor(() => fs.existsSync(file) && Number(fs.readFileSync(file, 'utf8').trim()), 5000, 'the child');
      const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return { pid, pgid: Number(text.slice(text.lastIndexOf(')') + 2).split(' ')[2]) };
    },
  };
}
const refusing = refused => (pid, signal) => {
  if (refused.includes(pid)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
  process.kill(pid, signal);
};

test('REQ-13: a process the walk may not signal is handed to the session user\'s signaller, and once it is gone the end is confirmed', async () => {
  const tree = startTree();
  const { pid: child, pgid } = await tree.child();
  strays.push(child);
  const handed = [];
  const result = await killTree(tree.root, {
    graceMs: 300,
    signal: refusing([child, -pgid]),
    signalAs: async (pids, signal) => { handed.push([pids, signal]); for (const pid of pids) process.kill(pid, signal); },
  });
  assert.equal(result.confirmed, true);
  assert.deepEqual(handed, [[[child], 'SIGTERM']], 'the refused process is handed on once');
  // alive() counts a zombie as alive; the root is this process's child and is
  // reaped once its exit is handled.
  await waitFor(() => !alive(child) && !alive(tree.root), 2000, 'the root and the child to be reaped');
  assert.ok(result.found >= 3, `the root, the shell and the child were found (${result.found})`);
});

test('REQ-13: a process still running when the bar passes is reported unconfirmed, with its pid', async () => {
  const tree = startTree();
  const { pid: child, pgid } = await tree.child();
  strays.push(child);
  const result = await killTree(tree.root, { graceMs: 200, confirmMs: 1500, signal: refusing([child, -pgid]) });
  assert.equal(result.confirmed, false);
  assert.deepEqual(result.survivors, [child]);
  assert.ok(result.elapsedMs >= 1500);
  assert.ok(alive(child), 'the refused process still runs');
  process.kill(child, 'SIGKILL');
});

// ---------------------------------------------------------------------------
// Concurrent Sessions: two sessions at once, and a session that loses
// something. A test signs off a waiting session by creating the file its
// `DO wait` names.
// ---------------------------------------------------------------------------

const release = (home, name) => fs.writeFileSync(path.join(home.dir, name), '');
const once = (home, kind, count, runtime) =>
  waitFor(() => (home.of(kind).length >= count ? home.of(kind) : null), 60000, `${count} "${kind}" record(s)`, runtime.log);
const dispatchDirs = home => {
  try { return fs.readdirSync(path.join(home.dir, 'tmp', 'vertair-dispatch')); } catch { return []; }
};
// A dispatch whose block names these skills.
const withSkills = (prompt, skills) => prompt.replace('Skills: ', `Skills: ${skills.join(', ')}`);

// Sends a prompt to a thread of its own; answers the thread's id.
async function dispatch(ctx, body, { agent = 'backend-agent', suffix = 'backend', skills = [] } = {}) {
  const taskId = crypto.randomUUID();
  core.addThread(taskId, ctx.project);
  await addEntry(redis, ctx.project, taskEnvelope(ctx.project, taskId, withSkills(dispatchPrompt(body, { agent }), skills)), suffix);
  return taskId;
}
const ended = (ctx, taskId, runtime) =>
  waitFor(() => { const [step] = core.thread(taskId).steps; return step && step.endedAt ? step : null; }, 60000, `${taskId}'s step to end`, runtime.log);
const reported = async (ctx, taskId, runtime) => {
  await waitFor(async () => (await statuses(redis, ctx.project, taskId)).length, 30000, `${taskId}'s report`, runtime.log);
  await sleep(500);
  return (await statuses(redis, ctx.project, taskId)).map(s => s.payload);
};
const startOf = (home, threadId) => home.of('start').find(s => s.threadId === threadId);

// A runtime on the host that serves two agent streams, or one in a container
// on one agent's stream, and how to dispatch two sessions to it. `another`
// starts a second runtime in the same place, with the same HOME and TMPDIR.
async function runtimeIn(ctx, kind) {
  if (kind === 'host') {
    const one = await runtimeFor(ctx, { hostname: 'one', env: { AGENT_CHANNEL_SUFFIX: '', AGENT_CHANNEL_SUFFIXES: 'backend,frontend' } });
    return { one, another: () => runtimeFor(ctx, { hostname: 'two', suffix: 'frontend' }), first: {}, second: { agent: 'frontend-agent', suffix: 'frontend' } };
  }
  ctx.container = await startContainer(kind, { home: ctx.home });
  const { agent, suffix } = CONTAINERS[kind];
  const start = hostname => ctx.container.runtime({ ...ctx, core, hostname });
  return { one: await start('one'), another: () => start('two'), first: { agent, suffix }, second: { agent, suffix } };
}

const PLACES = [['host', 'host processes'], ...Object.entries(CONTAINERS).map(([kind, { what }]) => [kind, what])];

for (const [kind, what] of PLACES) {
  test(`Concurrent Sessions REQ-04, REQ-05 (${what}): two overlapping sessions of one runtime each find exactly their own skills, while both run and after the other ends, and a second runtime's start leaves the first's session alone`, async () => {
    const ctx = setup('p1skills');
    // A skill an earlier version left in the shared home.
    const leftover = path.join(ctx.home.dir, 'home', '.claude', 'skills', 'left-over');
    fs.mkdirSync(leftover, { recursive: true });
    fs.writeFileSync(path.join(leftover, 'SKILL.md'), '---\nname: left-over\n---\n');
    fs.writeFileSync(path.join(ctx.home.dir, 'home', '.claude', 'settings.json'), '{}');
    const { one, another, first, second } = await runtimeIn(ctx, kind);

    const a = await dispatch(ctx, 'DO skills\nDO wait a-again\nDO skills\nDO wait a-end', { ...first, skills: ['a2a-submit'] });
    await once(ctx.home, 'skills', 1, one);
    // Another runtime's sweep runs while a's session does. It is gone before b
    // is dispatched, so both sessions are the first's.
    await (await another()).kill();
    const b = await dispatch(ctx, 'DO skills\nDO wait b-end\nDO skills', { ...second, skills: ['comment-threads', 'requirements-first'] });
    await once(ctx.home, 'skills', 2, one);
    release(ctx.home, 'a-again');
    await once(ctx.home, 'skills', 3, one);
    release(ctx.home, 'a-end');
    const stepA = await ended(ctx, a, one);
    release(ctx.home, 'b-end');
    const stepB = await ended(ctx, b, one);
    assert.deepEqual([stepA.outcome, stepB.outcome], ['completed', 'completed'], one.log());

    const seen = ctx.home.of('skills');
    const own = id => seen.filter(s => s.threadId === id).map(s => s.skills);
    assert.deepEqual(own(a), [['a2a-submit'], ['a2a-submit']]);
    assert.deepEqual(own(b), [['comment-threads', 'requirements-first'], ['comment-threads', 'requirements-first']]);
    assert.ok(seen.every(s => s.added.length === 1 && s.added[0].startsWith(path.join(ctx.home.dir, 'tmp', 'vertair-dispatch', 'dispatch-'))),
      'the skills are inside the session\'s dispatch directory');
    assert.equal(new Set(seen.map(s => s.added[0])).size, 2);
    assert.deepEqual(dispatchDirs(ctx.home), [], 'and are gone with it');
    // The runtime took the skills out of its home and nothing else, and the
    // sessions' home is where it was.
    assert.ok(!fs.existsSync(path.dirname(leftover)));
    assert.ok(fs.existsSync(path.join(ctx.home.dir, 'home', '.claude', 'settings.json')));
    const home = kind === 'pm' ? `/var/lib/pm-agents/sessions/pm-drafting-agent/${ctx.project}/home` : path.join(ctx.home.dir, 'home');
    assert.ok(seen.every(s => s.home === home), 'the harness keeps its transcripts, credential and settings in the same home');
    if (ctx.container) removeContainers();
  });

  test(`Concurrent Sessions, cancellation of one of two (${what}): cancelling one session of a runtime ends all its processes and none of the other's`, async () => {
    const ctx = setup('p1two');
    const { one, first, second } = await runtimeIn(ctx, kind);
    const a = await dispatch(ctx, 'DO setsid-orphan\nDO setsid-shell\nDO late\nDO hang', first);
    await once(ctx.home, 'shell', 1, one);
    const b = await dispatch(ctx, 'DO setsid-orphan\nDO setsid-shell\nDO wait b-end\nDO exit 0', second);
    await once(ctx.home, 'shell', 2, one);
    const pidsOf = id => {
      const start = startOf(ctx.home, id);
      const of = name => ctx.home.of(name).find(r => r.pid === start.pid);
      return [start.ppid, start.pid, of('orphan').orphanPid, of('shell').shellPid, of('shell').childPid];
    };
    const [mine, others] = [pidsOf(a), pidsOf(b)];
    if (!ctx.container) strays.push(...mine, ...others);
    const running = ctx.container ? ctx.container.running : async pids => pids.filter(alive);
    assert.deepEqual(await running([...mine, ...others]), [...mine, ...others]);

    core.setStatus(a, 'cancelled');
    const step = await ended(ctx, a, one);
    assert.equal(step.outcome, 'cancelled');
    assert.deepEqual(await running(mine), [], 'every process of the cancelled session is gone');
    assert.deepEqual(await running(others), others, 'every process of the other still runs');
    release(ctx.home, 'b-end');
    assert.equal((await ended(ctx, b, one)).outcome, 'completed');
    if (ctx.container) removeContainers();
  });

  test(`Concurrent Sessions REQ-05 (${what}): after a SIGKILL of the runtime, the next start-up ends the turn that outlived it, found by its record or, once its root is dead, by its environment, and removes its directory`, async () => {
    for (const rootDies of [false, true]) {
      const ctx = setup('p1lost');
      const { one, another, first } = await runtimeIn(ctx, kind);
      const a = await dispatch(ctx, 'DO setsid-shell\nDO late\nDO hang', first);
      const [shell] = await once(ctx.home, 'shell', 1, one);
      const start = startOf(ctx.home, a);
      const pids = [start.ppid, start.pid, shell.shellPid, shell.childPid];
      if (!ctx.container) strays.push(...pids);
      const running = ctx.container ? ctx.container.running : async list => list.filter(alive);
      await one.kill();
      if (rootDies) {
        // The host's own init reaps what the root leaves behind.
        if (ctx.container) await ctx.container.signal(start.ppid, 'KILL'); else process.kill(start.ppid, 'SIGKILL');
        await waitFor(async () => !(await running([start.ppid])).length, 5000, 'the root to end');
      }
      const left = rootDies ? pids.slice(1) : pids;
      assert.deepEqual(await running(left), left, 'the turn ignores the loss of its runtime');
      assert.equal(dispatchDirs(ctx.home).length, 1);

      const other = await another();
      await waitFor(async () => !(await running(pids)).length, 15000, 'the turn left behind to end', other.log);
      assert.match(other.log(), new RegExp(`Thread ${a} had a turn left running by an earlier runtime`));
      assert.match(other.log(), /Removed 1 commons snapshot/);
      assert.deepEqual(dispatchDirs(ctx.home), []);
      if (ctx.container) removeContainers(); else await other.kill();
    }
  });

  test(`Concurrent Sessions REQ-08 (${what}): every process of a turn has the highest out-of-memory score adjustment, and the runtime keeps its own`, async () => {
    const ctx = setup('p1oom');
    let runtime;
    let own;
    let how = {};
    if (kind === 'host') {
      runtime = await runtimeFor(ctx);
      own = () => Number(fs.readFileSync(`/proc/${runtime.child.pid}/oom_score_adj`, 'utf8'));
    } else {
      ({ one: runtime, first: how } = await runtimeIn(ctx, kind));
      own = () => ctx.container.oomScoreAdj(runtime.pid);
    }
    const before = await own();
    const a = await dispatch(ctx, 'DO oom\nDO wait a-end', how);
    const [seen] = await once(ctx.home, 'oom', 1, runtime);
    assert.deepEqual(seen.values, { root: 1000, harness: 1000, child: 1000 });
    assert.equal(await own(), before);
    assert.notEqual(before, 1000);
    release(ctx.home, 'a-end');
    assert.equal((await ended(ctx, a, runtime)).outcome, 'completed');
    if (ctx.container) removeContainers();
  });
}

test('Concurrent Sessions REQ-08: in a container with a memory limit, the session that allocates beyond it fails with one report and the diagnostic, the other completes, and the container and its runtime go on', async () => {
  const ctx = setup('p1limit');
  ctx.container = await startContainer('project', { home: ctx.home, args: ['--memory', '700m', '--memory-swap', '700m'] });
  const one = await ctx.container.runtime({ ...ctx, core, hostname: 'one' });
  const sleeper = await dispatch(ctx, 'DO wait b-end');
  await once(ctx.home, 'start', 1, one);
  const state = await ctx.container.state();
  const greedy = await dispatch(ctx, 'DO setsid-shell\nDO allocate');
  const step = await ended(ctx, greedy, one);
  assert.equal(step.outcome, 'failed');
  assert.equal(step.detail.reason, 'exit_code_137');
  const reports = await reported(ctx, greedy, one);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'failed');
  assert.match(reports[0].diagnostic, /the session was killed .*exhausted memory is the usual cause/);
  const { oom_kill: kills } = Object.fromEntries((await ctx.container.exec(['cat', '/sys/fs/cgroup/memory.events']))
    .trim().split('\n').map(line => line.split(' ')));
  assert.ok(Number(kills) >= 1, 'the kernel ended a process for memory');
  const [shell] = ctx.home.of('shell');
  assert.deepEqual(await ctx.container.running([shell.shellPid, shell.childPid]), [], 'what the session left is ended');

  release(ctx.home, 'b-end');
  assert.equal((await ended(ctx, sleeper, one)).outcome, 'completed');
  assert.equal(await ctx.container.state(), state, 'the container is the same');
  assert.deepEqual(await ctx.container.running([one.pid]), [one.pid], 'and so is the runtime');
  assert.equal(ctx.home.of('start').length, 2, 'no turn was started again');
  removeContainers();
});

for (const [victim, reason] of [['itself', 'exit_code_137'], ['root', 'exit_code_SIGKILL']]) {
  test(`Concurrent Sessions REQ-08: a turn whose ${victim === 'root' ? 'root' : 'harness'} is killed fails with ${reason}, its remaining processes ended before the report`, async () => {
    const ctx = setup('p1killed');
    const runtime = await runtimeFor(ctx);
    const a = await dispatch(ctx, `DO setsid-shell\nDO kill ${victim}`);
    const [shell] = await once(ctx.home, 'shell', 1, runtime);
    const start = startOf(ctx.home, a);
    const pids = [start.ppid, start.pid, shell.shellPid, shell.childPid];
    strays.push(...pids);
    const step = await ended(ctx, a, runtime);
    assert.deepEqual(pids.filter(alive), [], 'nothing of the turn runs once its step has ended');
    assert.equal(step.outcome, 'failed');
    const reports = await reported(ctx, a, runtime);
    assert.deepEqual(reports.map(r => [r.status, r.reason]), [['failed', reason]]);
    assert.match(reports[0].diagnostic, /the session was killed .*exhausted memory is the usual cause/);
    assert.equal(ctx.home.of('start').length, 1, 'the turn is not started again');
  });
}

test('Concurrent Sessions REQ-08: a turn goes on when a process its harness started is killed', async () => {
  const ctx = setup('p1child');
  const runtime = await runtimeFor(ctx);
  const a = await dispatch(ctx, 'DO kill child');
  assert.equal((await ended(ctx, a, runtime)).outcome, 'completed');
  assert.equal(ctx.home.of('killed')[0].signal, 'SIGKILL');
});

test('Concurrent Sessions REQ-05: a directory whose recorded process id now names another process is removed, and that process is not signalled', async () => {
  const ctx = setup('p1reused');
  const file = path.join(ctx.home.dir, 'signalled');
  const bystander = spawn('sh', ['-c', 'trap \'echo TERM >> "$1"\' TERM; while :; do sleep 0.1; done', 'sh', file], { detached: true, stdio: 'ignore' });
  strays.push(bystander.pid);
  try {
    const dir = path.join(ctx.home.dir, 'tmp', 'vertair-dispatch', `dispatch-${bystander.pid}-1-abcdef`);
    fs.mkdirSync(path.join(dir, 'commons'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'turn.json'), JSON.stringify({ agentId: 'backend-agent', threadId: 'HW-1', outputFile: '/x' }));
    fs.writeFileSync(path.join(dir, 'turn.root'), `${bystander.pid} 1 ${bystander.pid}\n`);
    const runtime = await runtimeFor(ctx);
    assert.match(runtime.log(), /Removed 1 commons snapshot/);
    assert.deepEqual(dispatchDirs(ctx.home), []);
    await sleep(500);
    assert.ok(alive(bystander.pid));
    assert.ok(!fs.existsSync(file), 'it was sent no signal');
  } finally {
    process.kill(-bystander.pid, 'SIGKILL');
  }
});

// The step's output file is in place before the turn opens it: Core's answer
// to the step's start is held until it is.
function outputFileOf(ctx, taskId, place) {
  core.hooks.afterWrite = async write => {
    if (write.method !== 'POST' || write.path !== `/a2a/tasks/${taskId}/steps` || write.status !== 201) return;
    const steps = path.join(ctx.home.dir, 'tmp', 'vertair-threads', taskId, 'steps');
    fs.mkdirSync(steps, { recursive: true });
    place(path.join(steps, `${write.answer.id}.log`));
  };
  return () => { core.hooks.afterWrite = null; };
}

for (const [what, place, error] of [
  ['refuses writes', file => fs.symlinkSync('/dev/full', file), /ENOSPC/],
  ['cannot be opened', file => fs.mkdirSync(file), /EISDIR/],
]) {
  test(`Concurrent Sessions REQ-06: a session whose output file ${what} fails with the error, its processes gone and one report sent; the other session of the runtime completes, and the runtime goes on`, async () => {
    const ctx = setup('p1output');
    const { one, second } = await runtimeIn(ctx, 'host');
    const b = await dispatch(ctx, 'DO wait b-end', second);
    await once(ctx.home, 'start', 1, one);
    const a = crypto.randomUUID();
    core.addThread(a, ctx.project);
    const restore = outputFileOf(ctx, a, place);
    try {
      await addEntry(redis, ctx.project, taskEnvelope(ctx.project, a, dispatchPrompt('DO setsid-shell\nDO hang')));
      const step = await ended(ctx, a, one);
      const start = startOf(ctx.home, a);
      const shell = ctx.home.of('shell')[0];
      const pids = [start?.ppid, start?.pid, shell?.shellPid, shell?.childPid].filter(Boolean);
      strays.push(...pids);
      assert.equal(step.outcome, 'failed');
      assert.equal(step.detail.reason, 'output_write_failed');
      assert.deepEqual(pids.filter(alive), []);
    } finally { restore(); }
    const reports = await reported(ctx, a, one);
    assert.deepEqual(reports.map(r => [r.status, r.reason]), [['failed', 'output_write_failed']]);
    assert.match(reports[0].diagnostic, error);
    release(ctx.home, 'b-end');
    assert.equal((await ended(ctx, b, one)).outcome, 'completed');
    // The runtime that ran the failed turn is the same process, and runs the
    // next dispatch.
    assert.equal(one.child.exitCode, null);
    const next = await dispatch(ctx, 'DO sleep 1');
    assert.equal((await ended(ctx, next, one)).outcome, 'completed');
  });
}

// Makes the runtime's next start of a process fail as the kernel's refusal
// does: libuv starts nothing, opens the pipes and answers with this error's
// number, and node does the rest, which is to throw for some errors, and for others to answer an object that has no
// process and, when open files ran out, no streams.
function refuseNextStart(home, code) {
  fs.appendFileSync(path.join(home.dir, 'preload.cjs'), `
const { ChildProcess } = require('child_process');
const start = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (options) {
  ChildProcess.prototype.spawn = start;
  const handle = this._handle;
  const real = handle.spawn;
  handle.spawn = asked => {
    real.call(handle, { ...asked, file: '/nonexistent' });
    return -require('os').constants.errno.${code};
  };
  return start.call(this, options);
};
`);
}

for (const agent of ['backend-agent', 'prompt-agent']) {
  for (const code of ['E2BIG', 'EAGAIN', 'EMFILE']) {
    test(`Concurrent Sessions REQ-06, REQ-08: a ${agent} session whose process cannot be started (${code}) gives one failed report at once, with the start's error, and the runtime goes on`, async () => {
      const ctx = setup('p1start');
      refuseNextStart(ctx.home, code);
      const runtime = await runtimeFor(ctx);
      const a = await dispatch(ctx, 'the task', { agent });
      const reports = await reported(ctx, a, runtime);
      assert.deepEqual(reports.map(r => r.status), ['failed']);
      assert.equal(reports[0].reason, `exit_code_${code}`);
      assert.match(reports[0].diagnostic, new RegExp(code));
      const steps = core.thread(a).steps;
      assert.equal(steps.at(-1).outcome, 'failed');
      assert.ok(Date.parse(steps.at(-1).endedAt) - Date.parse(steps[0].startedAt) < 5000, 'at once');
      assert.deepEqual(dispatchDirs(ctx.home), []);
      assert.equal(ctx.home.of('start').length, 0);
      const next = await dispatch(ctx, 'DO sleep 1');
      assert.equal((await ended(ctx, next, runtime)).outcome, 'completed');
      assert.equal(runtime.child.exitCode, null);
    });
  }
}

test('Concurrent Sessions REQ-06: a prompt-backed session whose output file cannot be opened gives one failed report with the error, and the runtime goes on', async () => {
  const ctx = setup('p1prompt');
  const runtime = await runtimeFor(ctx);
  // A file where the thread's directory of output files belongs.
  const a = crypto.randomUUID();
  const dir = path.join(ctx.home.dir, 'tmp', 'vertair-threads', a);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'steps'), '');
  core.addThread(a, ctx.project);
  await addEntry(redis, ctx.project, taskEnvelope(ctx.project, a, dispatchPrompt('the task', { agent: 'prompt-agent' })));
  const reports = await reported(ctx, a, runtime);
  assert.deepEqual(reports.map(r => [r.status, r.reason]), [['failed', 'output_write_failed']]);
  assert.match(reports[0].diagnostic, /ENOTDIR/);
  const next = await dispatch(ctx, 'DO sleep 1');
  assert.equal((await ended(ctx, next, runtime)).outcome, 'completed');
});

test('Concurrent Sessions REQ-07: a session that ends at a usage limit, said on standard output only, is one failed step and one failed report that carries the message, and starts no second turn; the other sessions of the runtime go on', async () => {
  const ctx = setup('p1limits');
  const { one, second } = await runtimeIn(ctx, 'host');
  const third = await dispatch(ctx, 'DO wait c-end', second);
  await once(ctx.home, 'start', 1, one);
  const said = 'You have reached your usage limit. It resets at 3pm.';
  const limited = [
    await dispatch(ctx, `DO say ${said}\nDO exit 1`),
    await dispatch(ctx, `DO say ${said}\nDO exit 1`),
  ];
  for (const id of limited) {
    const reports = await reported(ctx, id, one);
    assert.deepEqual(reports.map(r => [r.status, r.reason]), [['failed', 'exit_code_1']]);
    assert.equal(reports[0].diagnostic, ('-'.repeat(600) + said).slice(-500), 'the last 500 characters of standard output');
    assert.deepEqual(core.thread(id).steps.map(s => s.outcome), ['failed']);
  }
  release(ctx.home, 'c-end');
  assert.equal((await ended(ctx, third, one)).outcome, 'completed');
  const later = await dispatch(ctx, 'DO sleep 1');
  assert.equal((await ended(ctx, later, one)).outcome, 'completed');
  assert.equal(ctx.home.of('start').length, 4, 'one turn for each dispatch');
});

// The method REQ-04 rests on, with the harness the images carry: the
// harness's own first request to its model lists the skills it found. A
// server here refuses that request, so no model answers; the container
// resolves the harness's own hosts to itself.
for (const [kind, { what, agent, suffix }] of Object.entries(CONTAINERS)) {
  test(`Concurrent Sessions REQ-04 (${what}): the installed harness finds the session's own skills and no other's, and keeps its transcript in the session's home`, async () => {
    const ctx = setup('p1harness');
    const bodies = [];
    const refuser = http.createServer((request, answer) => {
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        bodies.push(Buffer.concat(chunks).toString());
        answer.writeHead(403, { 'content-type': 'application/json' });
        answer.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'the test refuses every request' } }));
      });
    });
    await new Promise(resolve => refuser.listen(0, '127.0.0.1', resolve));
    try {
      const env = {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${refuser.address().port}`, ANTHROPIC_API_KEY: 'test-key',
        DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      };
      ctx.container = await startContainer(kind, {
        home: ctx.home, installed: true,
        args: [...Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
          ...['api.anthropic.com', 'statsig.anthropic.com', 'claude.ai', 'platform.claude.com'].flatMap(host => ['--add-host', `${host}:127.0.0.1`])],
      });
      const runtime = await ctx.container.runtime({ ...ctx, core, hostname: 'one' });
      const skills = ['a2a-submit', 'comment-threads'];
      const described = skill => /^description: (.{20})/m.exec(fs.readFileSync(path.join(SETUP_DIR, 'commons', 'skills', skill, 'SKILL.md'), 'utf8'))[1];
      for (const own of skills) {
        bodies.length = 0;
        const id = await dispatch(ctx, 'the task', { agent, suffix, skills: [own] });
        const step = await ended(ctx, id, runtime);
        assert.equal(step.outcome, 'failed');
        const asked = bodies.join('\n');
        for (const skill of skills) assert.equal(asked.includes(described(skill)), skill === own, `${skill} for a session given ${own}`);
      }
      const home = kind === 'pm' ? `/var/lib/pm-agents/sessions/${agent}/${ctx.project}/home` : path.join(ctx.home.dir, 'home');
      const transcripts = await ctx.container.exec(['find', path.join(home, '.claude', 'projects'), '-name', '*.jsonl'], { user: 'root' });
      assert.equal(transcripts.trim().split('\n').length, 2, 'one transcript for each session');
    } finally {
      refuser.close();
      refuser.closeAllConnections();
      removeContainers();
    }
  });
}
