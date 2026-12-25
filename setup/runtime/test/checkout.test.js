// The project's checkout through the runtime's real path (Agent Runtime
// REQ-12, REQ-13), and the writers' working trees beside it (Writer Working
// Trees): setup/runtime/main.ts runs as its own process against the test Redis
// and a fake of Core, with a git checkout of a bare origin as its project
// checkout. A step granted edit-file or write-file is a writer and works in
// its thread's own tree; any other step is a verifier in a snapshot with no
// remote and no repository credential. The trees on their own are in
// trees.test.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startFakeCore } from './fake-core.js';
import {
  addEntry, alive, cleanupRedis, dispatchPrompt, newProject, redisClient, removeScratch, SETUP_DIR,
  startRuntime, statuses, taskEnvelope, tempDir, waitFor,
} from './support.js';
import { cancelHome, gitIn, killStray, makeCheckout } from './cancel.test.js';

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
  for (const runtime of runtimes) await runtime.kill();
  for (const pid of strays) killStray(pid);
  for (const project of projects) {
    await cleanupRedis(redis, project);
    await cleanupRedis(redis, project, 'frontend');
  }
  await redis.quit();
  await core.close();
  removeScratch();
});

function setup(prefix) {
  const project = newProject(prefix);
  projects.push(project);
  const repo = makeCheckout();
  gitIn(repo.checkout, 'config', 'user.name', 'Project Agent');
  gitIn(repo.checkout, 'config', 'user.email', 'agent@example.invalid');
  return { project, token: core.addProject(project), repo, tree: taskId => path.join(repo.trees, taskId) };
}

function thread(ctx) {
  const taskId = crypto.randomUUID();
  core.addThread(taskId, ctx.project);
  return taskId;
}

async function runtimeFor(ctx, home, options = {}) {
  const runtime = await startRuntime({
    home, project: ctx.project, token: ctx.token, core, ...options,
    env: { VERTAIR_CHECKOUT_DIR: ctx.repo.checkout, VERTAIR_TREES_DIR: ctx.repo.trees, GH_TOKEN: 'test-repository-token', GITHUB_TOKEN: 'test-repository-token', ...options.env },
  });
  runtimes.push(runtime);
  return runtime;
}

const statusFor = (ctx, taskId, envelope) => async () =>
  (await statuses(redis, ctx.project, taskId)).find(s => s.correlationId === envelope.messageId);

const WRITER = ['read-file', 'edit-file', 'run-shell'];
const VERIFIER = ['read-file', 'run-shell'];

// Starts one turn on a thread, a new one unless `taskId` is given; `ended` is
// its status report.
async function turn(ctx, home, runtime, lines, { taskId = thread(ctx), tools = WRITER, extra } = {}) {
  const envelope = taskEnvelope(ctx.project, taskId, dispatchPrompt(lines.join('\n'), { tools, extra }));
  const before = home.of('start').length;
  await addEntry(redis, ctx.project, envelope);
  return {
    taskId,
    async started() {
      const start = await waitFor(() => home.of('start').slice(before).find(s => s.threadId === taskId), 30000, 'the session', runtime.log);
      strays.push(start.pid, start.ppid);
      return start;
    },
    ended: async () => (await waitFor(statusFor(ctx, taskId, envelope), 30000, 'the turn', runtime.log)).payload,
  };
}
// The outcome of the last command that a thread's session ran.
const lastSh = (home, taskId) => home.of('sh').filter(entry => entry.threadId === taskId).at(-1);

// Pushes one commit of `files` to the origin's `dev`, from a clone that stands
// for other people's work.
function advanceDev(ctx, files) {
  const other = path.join(tempDir('runtime-other-'), 'other');
  gitIn(path.dirname(other), 'clone', '--quiet', '--branch', 'dev', ctx.repo.origin, other);
  for (const [name, { text, mode = 0o644 }] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(other, name)), { recursive: true });
    fs.writeFileSync(path.join(other, name), text, { mode });
  }
  gitIn(other, 'add', '-A');
  gitIn(other, 'commit', '--quiet', '-m', 'advance dev');
  gitIn(other, 'push', '--quiet', 'origin', 'HEAD:dev');
  return gitIn(other, 'rev-parse', 'HEAD');
}
const checkoutState = ctx => ({
  head: gitIn(ctx.repo.checkout, 'rev-parse', 'HEAD'), branch: gitIn(ctx.repo.checkout, 'rev-parse', '--abbrev-ref', 'HEAD'),
  status: gitIn(ctx.repo.checkout, 'status', '--porcelain'), branches: gitIn(ctx.repo.checkout, 'for-each-ref', 'refs/heads'),
});

// A process of a turn that no signal of the runtime ends, as one the runtime
// may not signal would be: `survives` names it, from then on.
function unkillable(home) {
  const file = path.join(home.dir, 'unkillable');
  fs.appendFileSync(path.join(home.dir, 'preload.cjs'), `
const kill = process.kill;
process.kill = (pid, signal) => {
  let named = [];
  try { named = require('fs').readFileSync(${JSON.stringify(file)}, 'utf8').split('\\n'); } catch { /* none yet */ }
  return signal && named.includes(String(Math.abs(pid))) ? true : kill.call(process, pid, signal);
};
`);
  return { survives: pid => fs.appendFileSync(file, `${pid}\n`) };
}
const ORPHAN = 'DO sh setsid sleep 600 </dev/null >/dev/null 2>&1 & echo $!';
// The same with nothing in its environment: only its directory ties it to the turn.
const BARE_ORPHAN = 'DO sh setsid env -i sleep 600 </dev/null >/dev/null 2>&1 & echo $!';
// Files that git ignores, an untracked file and a commit.
const IGNORED = 'DO sh echo out/ >> .git/info/exclude && mkdir -p out/deep && echo x > out/deep/file';
const UNTRACKED = 'DO sh echo untracked > note.txt';
const COMMIT = 'DO sh git checkout --quiet -b agent/work && echo work > work.txt && git add work.txt && git commit --quiet -m work';
const working = dir => ({
  ignored: fs.existsSync(path.join(dir, 'out')), untracked: fs.existsSync(path.join(dir, 'note.txt')), subject: gitIn(dir, 'log', '-1', '--format=%s'),
});

test('REQ-12: a step granted run-shell and neither edit-file nor write-file is a verifier in a snapshot at the block\'s Pin, with no remote, no repository token and no push', async () => {
  const ctx = setup('t4pin');
  // The pinned commit is on the remote only: a branch the checkout has not
  // fetched.
  const other = path.join(tempDir('runtime-pin-'), 'other');
  gitIn(path.dirname(other), 'clone', '--quiet', ctx.repo.origin, other);
  fs.writeFileSync(path.join(other, 'PINNED'), 'pinned\n');
  gitIn(other, 'add', 'PINNED');
  gitIn(other, 'commit', '--quiet', '-m', 'pinned');
  gitIn(other, 'push', '--quiet', 'origin', 'HEAD:refs/heads/pinned');
  const pinned = gitIn(other, 'rev-parse', 'HEAD');
  assert.throws(() => gitIn(ctx.repo.checkout, 'cat-file', '-e', `${pinned}^{commit}`), 'the checkout lacks the pinned commit');
  // A pull request's head is a full ref name outside refs/heads and refs/tags
  // (Quality Engineer REQ-02 writes `Pin: refs/pull/<n>/head`), on a commit no
  // branch holds.
  fs.writeFileSync(path.join(other, 'PULL'), 'pull\n');
  gitIn(other, 'add', 'PULL');
  gitIn(other, 'commit', '--quiet', '-m', 'pull request head');
  gitIn(other, 'push', '--quiet', 'origin', 'HEAD:refs/pull/7/head');
  const pullHead = gitIn(other, 'rev-parse', 'HEAD');
  const refsBefore = gitIn(ctx.repo.checkout, 'for-each-ref');

  const home = cancelHome();
  const runtime = await runtimeFor(ctx, home);
  for (const [pin, expected] of [[pinned, pinned], ['pinned', pinned], ['refs/pull/7/head', pullHead]]) {
    const taskId = thread(ctx);
    const envelope = taskEnvelope(ctx.project, taskId, dispatchPrompt('DO verify', { tools: VERIFIER, extra: [`Pin: ${pin}`] }));
    await addEntry(redis, ctx.project, envelope);
    const status = await waitFor(statusFor(ctx, taskId, envelope), 30000, `the verifier at ${pin}`, runtime.log);
    assert.equal(status.payload.status, 'completed', runtime.log());
    const verify = home.of('verify').at(-1);
    const start = home.of('start').at(-1);
    assert.equal(verify.head, expected, `the snapshot is at the Pin (${pin})`);
    assert.equal(verify.remotes, '', '`git remote` is empty');
    assert.notEqual(verify.pushStatus, 0, `a push fails: ${verify.pushError}`);
    assert.deepEqual(start.credential, [], 'the environment holds no repository token');
    const snapshots = path.join(home.dir, 'tmp', 'vertair-threads', taskId, 'snapshots');
    assert.ok(verify.cwd.startsWith(`${snapshots}${path.sep}`), `the working directory ${verify.cwd} is a snapshot in the thread's directory`);
    assert.ok(!fs.existsSync(path.join(ctx.repo.checkout, 'verifier-wrote.txt')), 'what the verifier wrote stays out of the checkout');
    assert.ok(!fs.existsSync(verify.cwd), 'the snapshot is removed after the turn');
  }
  assert.equal(gitIn(ctx.repo.checkout, 'rev-parse', 'HEAD'), ctx.repo.head, 'the checkout\'s HEAD is unchanged');
  assert.equal(gitIn(ctx.repo.checkout, 'for-each-ref'), refsBefore, 'the fetch wrote no ref in the checkout');
  assert.ok(!fs.existsSync(path.join(ctx.repo.checkout, '.git', 'FETCH_HEAD')), 'nor FETCH_HEAD');
});

test('Writer Working Trees REQ-12: with the shared checkout on an old commit and the remote\'s dev moved, a verifier with no Pin runs in a snapshot at the new commit, while a writer runs, and one with a Pin at its pin', async () => {
  const ctx = setup('t4head');
  const home = cancelHome();
  const runtime = await runtimeFor(ctx, home);
  const writer = await turn(ctx, home, runtime, ['DO wait stop']);
  await writer.started();
  const before = checkoutState(ctx);

  for (const extra of [undefined, [`Pin: ${ctx.repo.head}`], undefined]) {
    const dev = advanceDev(ctx, { [`dev-${home.of('verify').length}.txt`]: { text: 'moved\n' } });
    const verifier = await turn(ctx, home, runtime, ['DO verify'], { tools: VERIFIER, extra });
    assert.equal((await verifier.ended()).status, 'completed', runtime.log());
    const verify = home.of('verify').at(-1);
    assert.equal(verify.head, extra ? ctx.repo.head : dev);
    assert.equal(verify.remotes, '');
  }
  assert.deepEqual(checkoutState(ctx), before, 'the shared checkout stays where it was');
  assert.equal(before.head, ctx.repo.head);
  assert.equal(home.of('end').filter(e => e.threadId === writer.taskId).length, 0, 'the writer still runs');
  fs.writeFileSync(path.join(home.dir, 'stop'), 'stop\n');
  assert.equal((await writer.ended()).status, 'completed');
});

test('Writer Working Trees REQ-12: a verifier with no Pin fails with checkout_snapshot_failed and no session when the fetch fails', async () => {
  const ctx = setup('t4nofetch');
  const home = cancelHome();
  const runtime = await runtimeFor(ctx, home);
  fs.renameSync(ctx.repo.origin, `${ctx.repo.origin}.gone`);
  const refused = await (await turn(ctx, home, runtime, ['DO verify'], { tools: VERIFIER })).ended();
  assert.equal(refused.status, 'failed');
  assert.equal(refused.reason, 'checkout_snapshot_failed');
  assert.equal(home.of('start').length, 0);
});

test('REQ-12: a PM Agent step, whose session runs through the launcher, gets neither a tree nor a snapshot, and its cancel ends the session', async () => {
  const ctx = setup('t4pm');
  const home = cancelHome();
  // Stands in for sudo: records its arguments and runs the command after `--`.
  const sudoLog = path.join(home.dir, 'sudo.log');
  fs.writeFileSync(path.join(home.bin, 'sudo'), `#!/bin/sh\necho "$*" >> ${JSON.stringify(sudoLog)}\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  const launcher = path.join(home.bin, 'session-launcher');
  fs.writeFileSync(launcher, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  const runtime = await runtimeFor(ctx, home, { env: { VERTAIR_SESSION_LAUNCHER: launcher } });
  const taskId = thread(ctx);
  const envelope = taskEnvelope(ctx.project, taskId, dispatchPrompt('DO setsid-shell\nDO hang', { agent: 'pm-agent', tools: WRITER }));
  await addEntry(redis, ctx.project, envelope);
  const [shell] = await waitFor(() => (home.of('shell').length ? home.of('shell') : null), 30000, 'the session', runtime.log);
  const [start] = home.of('start');
  strays.push(start.pid, start.ppid, shell.shellPid, shell.childPid);
  assert.match(fs.readFileSync(sudoLog, 'utf8'), new RegExp(`^-n -u pm-agent -- ${launcher} `), 'the session runs as its agent through sudo');
  assert.notEqual(start.cwd, ctx.repo.checkout, 'not in the checkout');
  assert.ok(!start.cwd.includes(`${path.sep}snapshots${path.sep}`), 'not in a snapshot');
  assert.deepEqual(fs.readdirSync(ctx.repo.trees), [], 'nor in a tree');

  core.setStatus(taskId, 'cancelled');
  await waitFor(() => [start.pid, shell.shellPid, shell.childPid].every(pid => !alive(pid)), 12000, 'the session to end', runtime.log);
  await waitFor(() => core.thread(taskId).steps[0].endedAt, 10000, 'the step to end', runtime.log);
  assert.equal(core.thread(taskId).steps[0].outcome, 'cancelled');
});

// ---------------------------------------------------------------------------
// The writers' working trees (Writer Working Trees)
// ---------------------------------------------------------------------------

test('Writer Working Trees REQ-01, REQ-08, REQ-10: a writer works in its thread\'s own tree: its files, branch and commits are there and on the remote, its prompt and environment name the tree, and the shared checkout is as it was', async () => {
  const ctx = setup('w1tree');
  const home = cancelHome();
  const runtime = await runtimeFor(ctx, home, { env: { VERTAIR_TREE_ID: 'inherited' } });
  const before = checkoutState(ctx);
  const dev = advanceDev(ctx, { 'NEWER': { text: 'newer\n' } });
  const writer = await turn(ctx, home, runtime, [
    'Work in /workspace/src, not in /workspaces.', COMMIT, 'DO sh git push --quiet origin agent/work', UNTRACKED,
  ]);
  assert.equal((await writer.ended()).status, 'completed', runtime.log());
  assert.deepEqual(home.of('sh').map(ran => [ran.status, ran.err]), [[0, ''], [0, ''], [0, '']]);

  const tree = ctx.tree(writer.taskId);
  const [start] = home.of('start');
  assert.equal(start.cwd, tree);
  assert.equal(start.treeId, writer.taskId, 'VERTAIR_TREE_ID is the tree\'s directory name');
  assert.ok(start.prompt.includes(`Work in ${tree}/src, not in /workspaces.`), start.prompt);
  assert.match(start.prompt, new RegExp(`\n\nYour working directory is ${tree},.* Use no other checkout of the project\\. .*\\b${start.port}\\b.*\n$`), 'the last line names the directory and the port');
  assert.equal(gitIn(tree, 'status', '--porcelain'), '?? note.txt', 'only this writer\'s files are changed');
  assert.equal(gitIn(tree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'agent/work');
  assert.equal(gitIn(ctx.repo.origin, 'rev-parse', 'agent/work~1'), dev, 'the pushed branch holds its own commit beyond the newest dev, and no other');
  assert.equal(gitIn(ctx.repo.origin, 'log', '-1', '--format=%an', 'agent/work'), 'Project Agent');
  assert.deepEqual(checkoutState(ctx), before, 'the shared checkout is unchanged');

  const verifier = await turn(ctx, home, runtime, ['Look in /workspace/src.'], { tools: VERIFIER });
  assert.equal((await verifier.ended()).status, 'completed');
  const second = home.of('start').at(-1);
  assert.equal(second.treeId, undefined, 'a verifier has no VERTAIR_TREE_ID, and an inherited one is not passed on');
  assert.ok(second.prompt.includes('Look in /workspace/src.'));
  assert.doesNotMatch(second.prompt, /Your working directory/);
  assert.ok(!fs.existsSync(ctx.tree(verifier.taskId)), 'nor a tree');
});

test('Writer Working Trees REQ-01: with no trees directory a writer fails with working_tree_failed and no session, nothing is written in the shared checkout, and the start says so', async () => {
  const ctx = setup('w1none');
  const home = cancelHome();
  const missing = path.join(ctx.repo.root, 'no-trees');
  const runtime = await runtimeFor(ctx, home, { env: { VERTAIR_TREES_DIR: missing } });
  assert.ok(runtime.log().includes(`There is no trees directory at ${missing}`));
  const before = checkoutState(ctx);
  const writer = await turn(ctx, home, runtime, ['DO write edit.txt']);
  const status = await writer.ended();
  assert.equal(status.status, 'failed');
  assert.equal(status.reason, 'working_tree_failed');
  assert.ok(status.diagnostic.includes(`no trees directory at ${missing}`), status.diagnostic);
  assert.equal(home.of('start').length, 0);
  assert.deepEqual(checkoutState(ctx), before);
  assert.ok(!fs.existsSync(missing));
});

test('Writer Working Trees REQ-08: a writer\'s instruction copy names its tree, a verifier\'s names the checkout, both carry one version stamp, and setup/modules/ is unchanged', async () => {
  const ctx = setup('w1copy');
  const home = cancelHome();
  const runtime = await runtimeFor(ctx, home);
  const FILE = 'modules/core/instructions/backend-agent.md';
  const source = fs.readFileSync(path.join(SETUP_DIR, FILE), 'utf8');
  assert.match(source, /`\/workspace`/, 'the instruction file names the checkout');
  const seen = [];
  for (const tools of [WRITER, WRITER, VERIFIER]) {
    const ran = await turn(ctx, home, runtime, ['DO sh echo "$VERTAIR_COMMONS_VERSION"; cat "$VERTAIR_COMMONS_DIR/../' + FILE + '"'], { tools });
    assert.equal((await ran.ended()).status, 'completed');
    const { out } = lastSh(home, ran.taskId);
    seen.push({ version: out.split('\n')[0], text: out, tree: ctx.tree(ran.taskId) });
  }
  const [one, two, verifier] = seen;
  assert.match(one.version, /^sha256:|^[0-9a-f]{64}$/);
  assert.deepEqual([two.version, verifier.version], [one.version, one.version]);
  for (const { text, tree } of [one, two]) assert.ok(text.includes(`\`${tree}\``) && !text.includes('`/workspace`'));
  assert.ok(verifier.text.includes('`/workspace`'));
  assert.equal(fs.readFileSync(path.join(SETUP_DIR, FILE), 'utf8'), source);
});

test('Writer Working Trees REQ-08: a tracked git hook set by a relative path runs in the tree, and a tracked file that names /workspace is warned of when the tree is made and left as it is', async () => {
  const ctx = setup('w1hook');
  const home = cancelHome();
  const script = { text: 'cd /workspace/app\n' };
  advanceDev(ctx, { '.hooks/pre-commit': { text: '#!/bin/sh\npwd > hook-ran.txt\n', mode: 0o755 }, 'bin/start.sh': script, 'bin/fine.sh': { text: 'cd /workspaces\n' } });
  const runtime = await runtimeFor(ctx, home);
  const writer = await turn(ctx, home, runtime, ['DO sh git status --porcelain', 'DO sh git config core.hooksPath .hooks', COMMIT]);
  assert.equal((await writer.ended()).status, 'completed');
  const tree = ctx.tree(writer.taskId);
  assert.equal(home.of('sh')[0].out, '', 'the new tree is unmodified');
  assert.equal(fs.readFileSync(path.join(tree, 'hook-ran.txt'), 'utf8').trim(), tree, 'the hook ran in the tree');
  assert.equal(fs.readFileSync(path.join(tree, 'bin/start.sh'), 'utf8'), script.text);
  const warnings = runtime.log().split('\n').filter(line => /name a path in \/workspace/.test(line));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /: bin\/start\.sh$/, 'the warning names that file and no other');

  await (await turn(ctx, home, runtime, [], { taskId: writer.taskId })).ended();
  assert.equal(runtime.log().split('name a path in /workspace').length - 1, 1, 'a later turn does not warn again');
});

test('Writer Working Trees REQ-03, REQ-04, REQ-06: the runtime\'s passes keep a failed item\'s commit and uncommitted file for its next dispatch, and remove its tree once the item is done', async () => {
  const ctx = setup('w1pass');
  const home = cancelHome();
  const runtime = await runtimeFor(ctx, home, { timings: { treePassMs: 300 } });
  const failed = await turn(ctx, home, runtime, [COMMIT, UNTRACKED, IGNORED, 'DO exit 3']);
  assert.equal((await failed.ended()).reason, 'exit_code_3');
  core.setStatus(failed.taskId, 'failed');
  // A done item's tree goes in the same passes: they ran.
  const done = await turn(ctx, home, runtime, ['DO write edit.txt']);
  await done.ended();
  assert.ok(fs.existsSync(ctx.tree(done.taskId)), 'an item in flight keeps its tree');
  core.setStatus(done.taskId, 'done');
  await waitFor(() => !fs.existsSync(ctx.tree(done.taskId)), 10000, 'the done item\'s tree to go', runtime.log);
  const tree = ctx.tree(failed.taskId);
  assert.deepEqual(working(tree), { ignored: false, untracked: true, subject: 'work' });

  core.setStatus(failed.taskId, 'in_progress');
  const again = await turn(ctx, home, runtime, ['DO sh git rev-parse --abbrev-ref HEAD; git log -1 --format=%s; cat note.txt'], { taskId: failed.taskId });
  assert.equal((await again.ended()).status, 'completed');
  assert.equal(lastSh(home, failed.taskId).out, 'agent/work\nwork\nuntracked');
  core.setStatus(failed.taskId, 'shipped', 'done');
  await waitFor(() => !fs.existsSync(tree), 10000, 'the tree to go under a custom status whose baseline is done', runtime.log);
});

test('Writer Working Trees REQ-04: the tree a stopped runtime left goes at the next start, before the first consumer, when its item left flight meanwhile', async () => {
  const ctx = setup('w1start');
  const home = cancelHome();
  const first = await runtimeFor(ctx, home);
  const [done, kept] = [await turn(ctx, home, first, ['DO write a.txt']), await turn(ctx, home, first, ['DO write b.txt'])];
  await done.ended();
  await kept.ended();
  await first.stop();
  core.setStatus(done.taskId, 'cancelled');
  const second = await runtimeFor(ctx, home);
  const log = second.log();
  assert.ok(!fs.existsSync(ctx.tree(done.taskId)));
  assert.ok(fs.existsSync(path.join(ctx.tree(kept.taskId), 'b.txt')));
  const removed = log.indexOf(done.taskId);
  assert.ok(removed !== -1 && removed < log.indexOf('Consuming'), log);
});

test('Writer Working Trees REQ-06: a completed, a failed and a cancelled turn all lose their ignored files, keep their commits and untracked files, and leave no process, one that only stands in the tree included', async () => {
  const ctx = setup('w1clean');
  const home = cancelHome();
  const runtime = await runtimeFor(ctx, home);
  const work = [COMMIT, UNTRACKED, IGNORED, BARE_ORPHAN];
  for (const [end, outcome] of [[[], 'completed'], [['DO exit 3'], 'failed'], [['DO hang'], 'cancelled']]) {
    const writer = await turn(ctx, home, runtime, [...work, ...end]);
    const orphan = Number(await waitFor(() => {
      const ran = lastSh(home, writer.taskId);
      return ran && ran.command.includes('env -i') && ran.out;
    }, 30000, 'the orphan', runtime.log));
    strays.push(orphan);
    if (outcome === 'cancelled') core.setStatus(writer.taskId, 'cancelled');
    await waitFor(() => core.thread(writer.taskId).steps[0]?.endedAt, 30000, 'the step to end', runtime.log);
    assert.equal(core.thread(writer.taskId).steps[0].outcome, outcome);
    assert.ok(!alive(orphan), `${outcome}: what the session left running is ended`);
    assert.deepEqual(working(ctx.tree(writer.taskId)), { ignored: false, untracked: true, subject: 'work' }, outcome);
    assert.ok(!fs.existsSync(`${ctx.tree(writer.taskId)}.json`), `${outcome}: the tree is free`);
  }
});

test('Writer Working Trees REQ-05, REQ-06: a cancelled writer whose process will not end holds its tree, which no pass removes or cleans and each pass logs; other writers run; its thread fails with working_tree_held until the process is gone, then runs in that tree', async () => {
  const ctx = setup('w1held');
  const home = cancelHome();
  const { survives } = unkillable(home);
  const runtime = await runtimeFor(ctx, home, { timings: { treePassMs: 300 } });
  const writer = await turn(ctx, home, runtime, [COMMIT, UNTRACKED, IGNORED, ORPHAN, 'DO hang']);
  const survivor = Number(await waitFor(() => {
    const ran = lastSh(home, writer.taskId);
    return ran && ran.command.includes('setsid') && ran.out;
  }, 30000, 'the survivor', runtime.log));
  strays.push(survivor);
  survives(survivor);
  core.setStatus(writer.taskId, 'cancelled');
  await waitFor(() => core.thread(writer.taskId).steps[0].endedAt, 30000, 'the step to end', runtime.log);
  assert.equal(core.thread(writer.taskId).steps[0].outcome, 'cancelled');
  assert.match(core.thread(writer.taskId).steps[0].detail.diagnostic, new RegExp(`\\b${survivor}\\b`));

  // Another item's writer completes, and its tree goes once it is done.
  const other = await turn(ctx, home, runtime, ['DO write other.txt']);
  assert.equal((await other.ended()).status, 'completed');
  core.setStatus(other.taskId, 'done');
  await waitFor(() => !fs.existsSync(ctx.tree(other.taskId)), 10000, 'a pass', runtime.log);
  const tree = ctx.tree(writer.taskId);
  assert.deepEqual(working(tree), { ignored: true, untracked: true, subject: 'work' }, 'the held tree is neither removed nor cleaned');
  const held = () => runtime.log().split('\n').filter(line => line.includes('held') && line.includes(writer.taskId)).length;
  const logged = held();
  await waitFor(() => held() >= logged + 2, 10000, 'each pass to log the held tree', runtime.log);

  core.setStatus(writer.taskId, 'in_progress');
  const refused = await (await turn(ctx, home, runtime, ['DO write late.txt'], { taskId: writer.taskId })).ended();
  assert.equal(refused.status, 'failed');
  assert.equal(refused.reason, 'working_tree_held');
  assert.match(refused.diagnostic, new RegExp(`\\b${survivor}\\b`));
  assert.ok(!fs.existsSync(path.join(tree, 'late.txt')));

  process.kill(survivor, 'SIGKILL');
  await waitFor(() => !alive(survivor), 5000, 'the survivor to end');
  const again = await (await turn(ctx, home, runtime, ['DO sh cat note.txt; git log -1 --format=%s'], { taskId: writer.taskId })).ended();
  assert.equal(again.status, 'completed', runtime.log());
  assert.equal(lastSh(home, writer.taskId).out, 'untracked\nwork');
  assert.deepEqual(working(tree), { ignored: false, untracked: true, subject: 'work' });
});

// Makes the next write of a tree's record that names the turn's root fail, as
// a full disk does. `root` is that process; `atRelease` says whether it still
// ran when the tree's record was removed.
function refuseRootRecord(home) {
  const file = path.join(home.dir, 'refused.json');
  fs.appendFileSync(path.join(home.dir, 'preload.cjs'), `
const disk = require('fs');
const { writeFileSync, rmSync } = disk;
let refused = null;
disk.writeFileSync = (target, data, ...rest) => {
  if (!refused && /\\.json\\.new$/.test(String(target)) && JSON.parse(data).root) {
    refused = { record: String(target).slice(0, -'.new'.length), root: JSON.parse(data).root.pid };
    writeFileSync(${JSON.stringify(file)}, JSON.stringify(refused));
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  }
  return writeFileSync(target, data, ...rest);
};
disk.rmSync = (target, ...rest) => {
  if (refused && target === refused.record && !('atRelease' in refused)) {
    refused.atRelease = disk.existsSync('/proc/' + refused.root);
    writeFileSync(${JSON.stringify(file)}, JSON.stringify(refused));
  }
  return rmSync(target, ...rest);
};
`);
  return () => JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('Writer Working Trees REQ-05: a writer whose tree record cannot be written once its process has started fails with the error; the process is ended before the tree is free, and the next turn runs in that tree', async () => {
  const ctx = setup('w1record');
  const home = cancelHome();
  const refused = refuseRootRecord(home);
  const runtime = await runtimeFor(ctx, home);
  const writer = await turn(ctx, home, runtime, ['DO write early.txt']);
  const report = await writer.ended();
  const { root, record, atRelease } = refused();
  strays.push(root);
  assert.equal(atRelease, false, 'the process had ended when the tree\'s record went');
  assert.ok(!alive(root));
  assert.deepEqual([report.status, report.reason], ['failed', 'working_tree_failed']);
  assert.match(report.diagnostic, /ENOSPC/);
  assert.ok(!fs.existsSync(record));
  assert.ok(!fs.existsSync(path.join(ctx.tree(writer.taskId), 'early.txt')), 'the session was given no prompt');
  const next = await (await turn(ctx, home, runtime, ['DO write next.txt'], { taskId: writer.taskId })).ended();
  assert.equal(next.status, 'completed', runtime.log());
  assert.ok(fs.existsSync(path.join(ctx.tree(writer.taskId), 'next.txt')));
});

test('Writer Working Trees REQ-09: an overlapping writer and verifier each start a server on PORT, both answer, and their ports differ from each other and from an inherited one', async () => {
  const ctx = setup('w1port');
  const home = cancelHome();
  const runtime = await runtimeFor(ctx, home, { env: { PORT: '8080' } });
  const sessions = [];
  for (const tools of [WRITER, VERIFIER]) sessions.push(await turn(ctx, home, runtime, ['DO serve', 'DO wait stop', 'DO exit 0'], { tools }));
  await waitFor(() => home.of('serving').length === 2, 30000, 'both servers', runtime.log);
  for (const { threadId, port } of home.of('serving')) {
    assert.ok(port >= 20000 && port <= 20999, String(port));
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), threadId);
  }
  assert.equal(new Set(home.of('serving').map(s => s.port)).size, 2);
  fs.writeFileSync(path.join(home.dir, 'stop'), 'stop\n');
  for (const session of sessions) assert.equal((await session.ended()).status, 'completed');
});

test('Writer Working Trees REQ-09: the port of a session that could not be confirmed ended is not given to the next one, a confirmed one\'s is, and with none free a turn fails with port_unavailable', async () => {
  const ctx = setup('w1ports');
  const home = cancelHome();
  const { survives } = unkillable(home);
  // Two ports of the range can be bound.
  fs.appendFileSync(path.join(home.dir, 'preload.cjs'), `
const net = require('net');
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (port, ...rest) {
  if (port < 20000 || port > 20999 || [20990, 20991].includes(port)) return listen.call(this, port, ...rest);
  process.nextTick(() => this.emit('error', new Error('in use')));
  return this;
};
`);
  const runtime = await runtimeFor(ctx, home);
  const lost = await turn(ctx, home, runtime, [ORPHAN, 'DO hang'], { tools: VERIFIER });
  const survivor = Number(await waitFor(() => lastSh(home, lost.taskId)?.out, 30000, 'the survivor', runtime.log));
  strays.push(survivor);
  survives(survivor);
  core.setStatus(lost.taskId, 'cancelled');
  await waitFor(() => core.thread(lost.taskId).steps[0].endedAt, 30000, 'the step to end', runtime.log);

  for (let i = 0; i < 2; i += 1) assert.equal((await (await turn(ctx, home, runtime, [], { tools: VERIFIER })).ended()).status, 'completed');
  const holding = await turn(ctx, home, runtime, ['DO wait stop']);
  await holding.started();
  const refused = await (await turn(ctx, home, runtime, [], { tools: VERIFIER })).ended();
  assert.equal(refused.status, 'failed');
  assert.equal(refused.reason, 'port_unavailable');
  assert.deepEqual(home.of('start').map(s => s.port), ['20990', '20991', '20991', '20991']);
  fs.writeFileSync(path.join(home.dir, 'stop'), 'stop\n');
  assert.equal((await holding.ended()).status, 'completed');
});

// A writer's work in one item: a file committed on a branch of its own and one
// left changed, then a push once the test lets it go on.
const writes = name => [
  `DO sh git checkout --quiet -b agent/${name} && echo ${name} > ${name}.txt && git add ${name}.txt && git commit --quiet -m ${name} && echo open > ${name}.note`,
  'DO wait push', `DO sh git push --quiet origin agent/${name}`,
];
// Two writers, each with its thread, while both run and after both pushed.
async function apart(ctx, home, runtime, writers, before) {
  await waitFor(() => writers.every(w => lastSh(home, w.taskId)), 60000, 'both writers\' work', runtime.log);
  for (const { taskId } of writers) assert.equal(home.of('start').filter(s => s.threadId === taskId && alive(s.pid)).length, 1, 'both sessions run');
  for (const { taskId, name } of writers) {
    assert.equal(gitIn(ctx.tree(taskId), 'status', '--porcelain'), `?? ${name}.note`, 'the tree shows its own writer\'s file only');
    assert.equal(gitIn(ctx.tree(taskId), 'for-each-ref', '--format=%(refname:short)', 'refs/heads'), `agent/${name}`, 'and its branch only');
    assert.equal(gitIn(ctx.tree(taskId), 'rev-parse', '--abbrev-ref', 'HEAD'), `agent/${name}`);
  }
  assert.deepEqual(checkoutState(ctx), before, 'the shared checkout is unchanged');
  fs.writeFileSync(path.join(home.dir, 'push'), 'push\n');
  for (const { taskId, name } of writers) {
    const step = await waitFor(() => core.thread(taskId).steps.find(s => s.endedAt), 60000, `${name}'s end`, runtime.log);
    assert.equal(step.outcome, 'completed');
    assert.equal(lastSh(home, taskId).status, 0, lastSh(home, taskId).err);
    assert.equal(gitIn(ctx.repo.origin, 'log', '--format=%s', `dev..agent/${name}`), name, 'the pushed branch holds only its own commit');
  }
  assert.deepEqual(checkoutState(ctx), before);
}

test('Writer Working Trees REQ-01: two writers on two items of one project run at the same time, each in a tree with only its own files and branch, and each pushes only its own commit', async () => {
  const ctx = setup('w1two');
  const home = cancelHome();
  const runtime = await runtimeFor(ctx, home);
  const before = checkoutState(ctx);
  const writers = [];
  for (const name of ['one', 'two']) writers.push({ name, ...await turn(ctx, home, runtime, writes(name)) });
  await apart(ctx, home, runtime, writers, before);
});

test('Writer Working Trees REQ-01: a parent and its child that both write at the same time each have a tree of their own, with only their own files and branch', async () => {
  const ctx = setup('w1child');
  const home = cancelHome();
  const modules = tempDir('runtime-modules-');
  fs.mkdirSync(path.join(modules, 'family'));
  const entry = suffix => ({ displayName: suffix, routing: { channelSuffix: suffix }, definition: 'definitions.ts', prompt: 'turn' });
  fs.writeFileSync(path.join(modules, 'family', 'package.json'), JSON.stringify({
    name: 'family', version: '1.0.0', description: 'A parent and its child.', private: true, type: 'module', keywords: ['standardagent'],
    standardagent: { entryAgents: ['backend-agent', 'parent-agent'] },
    vertair: { specVersion: '0.2.0', agents: { 'backend-agent': entry('backend'), 'parent-agent': entry('parent') } },
  }));
  fs.writeFileSync(path.join(modules, 'family', 'definitions.ts'), `
import { defineAgent, defineHandler, definePrompt } from ${JSON.stringify(path.join(SETUP_DIR, 'modules', 'core', 'define.ts'))};
const agent = (name, handler, extra = {}) => defineAgent({
  name, title: name, description: name, sideA: { handler, ...extra }, sideB: { human: true }, hooks: [],
});
export const prompts = { turn: definePrompt({
  name: 'turn', toolDescription: 'Runs a turn.', prompt: 'You run one turn.', model: 'standard', tools: ${JSON.stringify(WRITER)}, hooks: [], instructions: [], skills: [],
}) };
export const agents = {
  'backend-agent': agent('backend-agent', 'turn_only'),
  'parent-agent': agent('parent-agent', 'starts_a_child', { subagents: [{ agent: 'backend-agent', as: 'helper', maxInstances: 1 }] }),
};
export const handlers = {
  turn_only: defineHandler({ description: 'Runs one turn.', async execute(state) { await state.execution.runHarnessTurn(); } }),
  starts_a_child: defineHandler({ description: 'Starts a child and runs a turn.', async execute(state) {
    await state.subagents.create('helper', { message: ${JSON.stringify(writes('child').join('\n'))} });
    await state.execution.runHarnessTurn();
  } }),
};
`);
  const runtime = await runtimeFor(ctx, home, { env: { VERTAIR_MODULES_PATH: modules, AGENT_CHANNEL_SUFFIX: '', AGENT_CHANNEL_SUFFIXES: 'backend,parent' } });
  const before = checkoutState(ctx);
  const parent = thread(ctx);
  await addEntry(redis, ctx.project, taskEnvelope(ctx.project, parent, dispatchPrompt(writes('parent').join('\n'), { agent: 'parent-agent', tools: WRITER })), 'parent');
  const child = await waitFor(() => core.thread(parent).children[0], 60000, 'the child', runtime.log);
  await apart(ctx, home, runtime, [{ taskId: parent, name: 'parent' }, { taskId: child.id, name: 'child' }], before);
});

test('Writer Working Trees REQ-05: after the runtime is killed during a writer\'s turn and its processes are gone, start-up leaves the tree not held, the turn is reported interrupted once, and the item\'s next turn and another item\'s run', async () => {
  const ctx = setup('w1crash');
  const home = cancelHome();
  const hostname = `${ctx.project}-host`;
  const runtime = await runtimeFor(ctx, home, { hostname });
  const crashed = await turn(ctx, home, runtime, ['DO write crash.txt', 'DO hang']);
  const start = await crashed.started();
  const record = `${ctx.tree(crashed.taskId)}.json`;
  assert.ok(fs.existsSync(record), 'the tree is recorded as in use');
  // The container dies, and its processes with it.
  await runtime.kill();
  for (const pid of [start.pid, start.ppid]) killStray(pid);
  await waitFor(() => !alive(start.pid) && !alive(start.ppid), 5000, 'the dead turn');

  const restarted = await runtimeFor(ctx, home, { hostname });
  assert.ok(!fs.existsSync(record), 'the tree is neither in use nor held');
  const failed = await crashed.ended();
  assert.deepEqual([failed.status, failed.reason], ['failed', 'interrupted']);
  const other = await turn(ctx, home, restarted, ['DO write other.txt']);
  const again = await turn(ctx, home, restarted, ['DO sh cat crash.txt'], { taskId: crashed.taskId });
  assert.equal((await other.ended()).status, 'completed');
  assert.equal((await again.ended()).status, 'completed', restarted.log());
  assert.equal(lastSh(home, crashed.taskId).status, 0, 'the turn runs in the tree the crash left');
  assert.equal(home.of('start').length, 3, 'the crashed turn did not run again');
  assert.equal((await statuses(redis, ctx.project, crashed.taskId)).length, 2, 'one report for each of the two turns');
});

test('Writer Working Trees REQ-05: a process of a killed runtime\'s turn that cannot be ended leaves the tree held at start-up; its item\'s next turn fails with working_tree_held, and a writer on another item runs', async () => {
  const ctx = setup('w1survive');
  const home = cancelHome();
  const { survives } = unkillable(home);
  const hostname = `${ctx.project}-host`;
  const runtime = await runtimeFor(ctx, home, { hostname });
  const crashed = await turn(ctx, home, runtime, [ORPHAN, 'DO hang']);
  const start = await crashed.started();
  const survivor = Number(await waitFor(() => lastSh(home, crashed.taskId)?.out, 30000, 'the survivor', runtime.log));
  strays.push(survivor);
  survives(survivor);
  await runtime.kill();
  for (const pid of [start.pid, start.ppid]) killStray(pid);
  await waitFor(() => !alive(start.pid) && !alive(start.ppid), 5000, 'the dead turn');

  const restarted = await runtimeFor(ctx, home, { hostname });
  const { held } = JSON.parse(fs.readFileSync(`${ctx.tree(crashed.taskId)}.json`, 'utf8'));
  assert.deepEqual(held.processes.map(p => p.pid), [survivor]);
  const other = await turn(ctx, home, restarted, ['DO write other.txt']);
  const again = await turn(ctx, home, restarted, ['DO write late.txt'], { taskId: crashed.taskId });
  assert.equal((await other.ended()).status, 'completed', restarted.log());
  const refused = await again.ended();
  assert.deepEqual([refused.status, refused.reason], ['failed', 'working_tree_held']);
  assert.match(refused.diagnostic, new RegExp(`\\b${survivor}\\b`));
});
