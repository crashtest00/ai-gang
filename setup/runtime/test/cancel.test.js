// A cancelled turn's processes, all of them (Agent Runtime REQ-13, coordinator
// decision C9): setup/runtime/main.ts runs as its own process against the test
// Redis and a fake of Core, and each turn runs, under the init program in its
// subreaper mode, a harness stand-in in the harness's observed process shape:
// it starts its shell in a new session with `setsid`, and the shell starts the
// live child.
//
// This host has no `tini`, so a stand-in for it is put first on PATH for the
// whole suite: it takes `-s` (and refuses to run without it), makes itself a
// child subreaper with prctl(PR_SET_CHILD_SUBREAPER), runs the command, passes
// signals on to it, reaps every child and exits with the command's status, as
// `tini -s` does. The images' real `tini` is exercised on a test install.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { startFakeCore } from './fake-core.js';
import {
  addEntry, alive, cleanupRedis, dispatchPrompt, harnessHome, HARNESS_COMMAND, newProject, redisClient,
  removeScratch, sleep, startRuntime, statuses, taskEnvelope, tempDir, waitFor,
} from './support.js';
import { killTree } from '../cancel.ts';

// ---------------------------------------------------------------------------
// Shared with checkout.test.js
// ---------------------------------------------------------------------------

const INIT_STAND_IN = `#!/usr/bin/env python3
import ctypes, os, signal, sys
args = sys.argv[1:]
subreaper = False
while args and args[0] != '--' and args[0].startswith('-'):
    if args[0] == '-s':
        subreaper = True
    args = args[1:]
if args and args[0] == '--':
    args = args[1:]
if not subreaper or not args:
    sys.stderr.write('init stand-in: -s and a command are required\\n')
    sys.exit(64)
if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:
    sys.exit(70)
child = os.fork()
if child == 0:
    os.execvp(args[0], args)
def forward(signum, _frame):
    try:
        os.kill(child, signum)
    except ProcessLookupError:
        pass
for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP, signal.SIGQUIT, signal.SIGUSR1, signal.SIGUSR2):
    signal.signal(signum, forward)
while True:
    try:
        pid, status = os.waitpid(-1, 0)
    except ChildProcessError:
        sys.exit(0)
    if pid == child:
        code = os.waitstatus_to_exitcode(status)
        sys.exit(code if code >= 0 else 128 - code)
`;

export const INIT_BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-init-'));
fs.writeFileSync(path.join(INIT_BIN, 'tini'), INIT_STAND_IN, { mode: 0o755 });
if (!(process.env.PATH || '').startsWith(`${INIT_BIN}:`)) process.env.PATH = `${INIT_BIN}:${process.env.PATH}`;
process.on('exit', () => fs.rmSync(INIT_BIN, { recursive: true, force: true }));

// The harness stand-in these tests run, written over support.js's in the
// test's bin/. It records, as JSON lines in TEST_RECORD, its start (its pid,
// its parent's command line, its working directory, whether the repository
// credential reached it) and what each directive did. Directives, one per
// line, run in order:
//   DO write <name>    write <name> in the working directory
//   DO setsid-shell    start a shell in a new session whose child sleeps
//   DO setsid-orphan   the same, but the shell starts its child in the
//                      background and exits at once
//   DO late            on SIGTERM, write a late result and keep running
//   DO verify          record the working directory's HEAD, its remotes and
//                      whether a push from it works, then write a file there
//   DO sleep <ms>      wait
//   DO hang            never end on its own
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
  });
  process.stdout.write('turn output for ' + process.env.A2A_TASK_ID + '\\n');
  let hang = false;
  for (const line of prompt.split('\\n')) {
    const [, verb, arg] = /^DO (\\S+) ?(.*)$/.exec(line) || [];
    if (!verb) continue;
    if (verb === 'write') { fs.writeFileSync(arg, 'partial edit\\n'); record({ kind: 'wrote', file: path.resolve(arg) }); }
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
    if (verb === 'sleep') await new Promise(r => setTimeout(r, Number(arg)));
    if (verb === 'hang') hang = true;
  }
  if (hang) { setInterval(() => {}, 1000); return; }
  record({ kind: 'end' });
})();
`;

// A harness home whose stand-in is this file's.
export function cancelHome() {
  const home = harnessHome();
  fs.writeFileSync(path.join(home.bin, HARNESS_COMMAND), HARNESS, { mode: 0o755 });
  home.of = kind => home.calls().filter(c => c.kind === kind);
  return home;
}

// A project checkout: a clone of a bare origin with one commit, its HEAD.
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
export function gitIn(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { env: GIT_ENV, encoding: 'utf8' }).trim();
}
export function makeCheckout() {
  const root = tempDir('runtime-checkout-');
  const origin = path.join(root, 'origin.git');
  const checkout = path.join(root, 'checkout');
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin]);
  execFileSync('git', ['clone', '--quiet', origin, checkout], { stdio: 'ignore' });
  fs.writeFileSync(path.join(checkout, 'README'), 'base\n');
  gitIn(checkout, 'add', 'README');
  gitIn(checkout, 'commit', '--quiet', '-m', 'base');
  gitIn(checkout, 'push', '--quiet', 'origin', 'HEAD:main');
  return { root, origin, checkout, head: gitIn(checkout, 'rev-parse', 'HEAD') };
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
const lockAnswers = [];

before(async () => {
  core = await startFakeCore();
  redis = await redisClient();
  core.hooks.afterWrite = ({ method, path: route, status, answer }) => {
    if (route === '/projects/checkout-lock') lockAnswers.push({ at: Date.now(), method, status, answer });
  };
});

after(async () => {
  for (const runtime of runtimes) await runtime.kill();
  for (const pid of strays) killStray(pid);
  for (const project of projects) await cleanupRedis(redis, project);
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

test('REQ-13: a writer cancelled while its shell, started in a new session, runs a live child: every process ends within 10 s, the late result is not kept, the edit stays in the checkout, and the lock is held until the processes are gone', async () => {
  const ctx = setup('t4cancel');
  const repo = makeCheckout();
  const runtime = await runtimeFor(ctx, { timings: { cancelGraceMs: 1500 }, env: { VERTAIR_CHECKOUT_DIR: repo.checkout } });
  const envelope = taskEnvelope(ctx.project, ctx.taskId,
    dispatchPrompt('DO write edit.txt\nDO setsid-shell\nDO late\nDO hang', { tools: WRITER }));
  await addEntry(redis, ctx.project, envelope);
  const [shell] = await waitFor(() => (ctx.home.of('shell').length ? ctx.home.of('shell') : null), 30000, 'the shell', runtime.log);
  const [start] = ctx.home.of('start');
  strays.push(start.ppid, start.pid, shell.shellPid, shell.childPid);

  // The turn runs under the init program in its subreaper mode, in the
  // checkout, and its shell is in a session of its own, as the harness's is.
  assert.match(start.parent.join(' '), /tini -s -- /, 'the harness\'s parent is `tini -s`');
  assert.equal(start.sid, start.ppid, 'the init program leads the turn\'s own session');
  assert.equal(start.cwd, repo.checkout, 'a writer runs in the checkout');
  assert.equal(shell.shell.sid, shell.shellPid, 'the shell started a new session');
  assert.notEqual(shell.shell.sid, start.sid);
  assert.equal(shell.child.sid, shell.shellPid, 'the live child is in the shell\'s session');
  const ours = () => lockAnswers.filter(l => l.answer && l.answer.project === ctx.project);
  const taken = ours().filter(l => l.method === 'POST' && l.answer.threadId === ctx.taskId && l.answer.held);
  assert.equal(taken.length, 1, 'the writer holds the checkout lock');

  core.setStatus(ctx.taskId, 'cancelled');
  const [late] = await waitFor(() => (ctx.home.of('late').length ? ctx.home.of('late') : null), 30000, 'the SIGTERM', runtime.log);
  // Between the SIGTERM and the end of the last process, the lock stays held.
  assert.ok(alive(start.pid), 'the harness outlives SIGTERM');
  assert.equal(ours().filter(l => l.method === 'DELETE').length, 0, 'the lock is held while a process of the turn runs');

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
  assert.equal(fs.readFileSync(path.join(repo.checkout, 'edit.txt'), 'utf8'), 'partial edit\n', 'the edit stays in the checkout');

  const released = await waitFor(() => ours().find(l => l.method === 'DELETE' && l.status === 200), 10000, 'the lock\'s release', runtime.log);
  assert.equal(released.answer.released, true);
  assert.ok(released.at >= late.at + 1500 - 50, 'released after the grace period, once the processes were gone');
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
