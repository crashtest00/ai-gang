// The writers' working trees (Writer Working Trees REQ-01 to REQ-07, REQ-09):
// setup/runtime/trees.ts against real git repositories and real processes,
// with a stand-in for Core's leases. The turn's use of the trees, through
// setup/runtime/main.ts, is in checkout.test.js.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { removeScratch, SETUP_DIR, tempDir, waitFor } from './support.js';
import { cancelHome, gitIn, makeCheckout } from './cancel.test.js';
import { fetchCheckout, makeSnapshot } from '../checkout.ts';
import { checkLeftTrees, createPorts, openTree, removeEndedTrees, TreeHeld, treeName, turnStarted } from '../trees.ts';

const strays = [];
after(() => {
  for (const child of strays) child.kill('SIGKILL');
  removeScratch();
});

const newThread = () => crypto.randomUUID();
const write = (dir, name, text = `${name}\n`) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
};
const commit = (dir, name, text) => {
  write(dir, name, text);
  gitIn(dir, 'add', name);
  gitIn(dir, 'commit', '--quiet', '-m', `add ${name}`);
  return gitIn(dir, 'rev-parse', 'HEAD');
};

function setup() {
  const repo = makeCheckout();
  const root = repo.trees;
  // Another clone, whose pushes stand for other people's work.
  const other = path.join(repo.root, 'other');
  gitIn(repo.root, 'clone', '--quiet', '--branch', 'dev', repo.origin, other);
  return { ...repo, root, other, open: thread => openTree(repo.checkout, thread, root) };
}
function advance(ctx, branch, name) {
  gitIn(ctx.other, 'fetch', '--quiet', 'origin');
  gitIn(ctx.other, 'checkout', '--quiet', '-B', branch, `origin/${branch}`);
  const sha = commit(ctx.other, name);
  gitIn(ctx.other, 'push', '--quiet', 'origin', `HEAD:${branch}`);
  return sha;
}
const stateOf = dir => ({
  branch: gitIn(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), head: gitIn(dir, 'rev-parse', 'HEAD'),
  status: gitIn(dir, 'status', '--porcelain'), branches: gitIn(dir, 'for-each-ref', 'refs/heads', 'refs/tags'),
});
const recordOf = (ctx, thread) => {
  try { return JSON.parse(fs.readFileSync(path.join(ctx.root, `${treeName(thread)}.json`), 'utf8')); } catch { return null; }
};

async function process_(options) {
  const child = spawn('sleep', ['600'], { stdio: 'ignore', ...options });
  strays.push(child);
  await waitFor(() => fs.readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').startsWith('sleep'), 5000, 'the process');
  return child;
}
const end = child => new Promise(resolve => { child.on('exit', resolve); child.kill('SIGKILL'); });

// The part of Core that a pass uses: threads with a status, a baseline and a
// parent, and one lease each.
function fakeLeases(threads) {
  const held = new Map();
  const asked = [];
  return {
    held, asked,
    async takeLease(id, holder) {
      asked.push(id);
      const thread = threads[id];
      if (!thread) throw Object.assign(new Error('no such thread'), { status: 404, code: 'unknown-thread' });
      if (held.has(id)) return { held: false, holder: held.get(id) };
      held.set(id, holder);
      return { held: true, leaseId: `lease-${id}`, status: thread.status ?? thread.baseline ?? null, baseline: thread.baseline ?? null };
    },
    async releaseLease(id, leaseId) {
      assert.equal(leaseId, `lease-${id}`);
      held.delete(id);
    },
    async readChild(id) { return { id, parentId: threads[id].parentId ?? null }; },
  };
}
const pass = (ctx, core) => removeEndedTrees({ core, holder: 'pass', leaseTtlMs: 2000, root: ctx.root });
async function finished(ctx, thread) {
  const tree = await ctx.open(thread);
  await tree.release();
  return tree.dir;
}

test('REQ-01: a tree is /trees/<encoded thread id>, a repository of its own with the checkout\'s origin, user and objects, and no encoded id can leave the trees directory', async () => {
  const ctx = setup();
  gitIn(ctx.checkout, 'config', 'user.name', 'Project Agent');
  gitIn(ctx.checkout, 'config', 'user.email', 'agent@example.invalid');
  const before = stateOf(ctx.checkout);
  const thread = '../a.b/c';
  const tree = await ctx.open(thread);
  assert.equal(tree.name, '%2E%2E%2Fa%2Eb%2Fc');
  assert.equal(tree.dir, path.join(ctx.root, tree.name));
  assert.equal(gitIn(tree.dir, 'rev-parse', '--absolute-git-dir'), path.join(tree.dir, '.git'), 'its repository is its own, not a linked worktree');
  assert.equal(gitIn(tree.dir, 'config', 'remote.origin.url'), ctx.origin);
  assert.equal(gitIn(tree.dir, 'config', '--local', 'user.name'), 'Project Agent');
  assert.equal(gitIn(tree.dir, 'config', '--local', 'user.email'), 'agent@example.invalid');
  assert.equal(fs.readFileSync(path.join(tree.dir, '.git/objects/info/alternates'), 'utf8'), `${path.join(ctx.checkout, '.git/objects')}\n`);
  assert.deepEqual(stateOf(ctx.checkout), before, 'the shared checkout is unchanged');
  await tree.release();
});

test('REQ-01: with no trees directory, or no dev branch to start from, no tree is made and nothing is left', async () => {
  const ctx = setup();
  await assert.rejects(openTree(ctx.checkout, newThread(), path.join(ctx.root, 'absent')), /no trees directory/);
  gitIn(ctx.origin, 'update-ref', '-d', 'refs/heads/dev');
  await assert.rejects(ctx.open(newThread()), /origin\/dev/);
  assert.deepEqual(fs.readdirSync(ctx.root), [], 'a failed creation removes what it made');
});

test('REQ-02: a new tree is at the remote\'s newest dev commit, detached, with every pushed branch, and the agent\'s own branch can be made from origin/dev', async () => {
  const ctx = setup();
  gitIn(ctx.other, 'push', '--quiet', 'origin', 'HEAD:feature/open');
  const newest = advance(ctx, 'dev', 'new-on-dev.txt');
  const before = stateOf(ctx.checkout);
  const tree = await ctx.open(newThread());
  assert.equal(gitIn(tree.dir, 'rev-parse', 'HEAD'), newest);
  assert.equal(gitIn(tree.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'detached');
  assert.equal(gitIn(tree.dir, 'for-each-ref', 'refs/heads'), '', 'the runtime creates no branch');
  assert.match(gitIn(tree.dir, 'branch', '-r'), /origin\/feature\/open/);
  gitIn(tree.dir, 'checkout', '--quiet', '-b', 'feature/x', 'origin/dev');
  assert.deepEqual(stateOf(ctx.checkout), before, 'the fetch changed no local branch, index or file of the checkout');
  assert.equal(gitIn(ctx.checkout, 'rev-parse', 'origin/dev'), newest, 'the checkout\'s own store is current');
  await tree.release();
});

test('REQ-02: a runtime killed between the fetch and the check-out leaves nothing that is used as a tree; the next turn makes a complete one, and the next pass removes the rest', async () => {
  const ctx = setup();
  const thread = newThread();
  const bin = tempDir('runtime-git-');
  const reached = path.join(bin, 'reached');
  const real = process.env.PATH.split(':').map(dir => path.join(dir, 'git')).find(file => fs.existsSync(file));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nfor a; do [ "$a" = checkout ] && { echo $$ > ${reached}; exec sleep 600; }; done\nexec ${real} "$@"\n`, { mode: 0o755 });
  const script = `import(${JSON.stringify(path.join(SETUP_DIR, 'runtime/trees.ts'))}).then(t => t.openTree(${JSON.stringify(ctx.checkout)}, ${JSON.stringify(thread)}, ${JSON.stringify(ctx.root)}))`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: 'ignore' });
  strays.push(child);
  const git = Number(await waitFor(() => fs.existsSync(reached) && fs.readFileSync(reached, 'utf8').trim(), 30000, 'the check-out'));
  await end(child);
  try { process.kill(git, 'SIGKILL'); } catch { /* gone */ }
  assert.match(fs.readdirSync(ctx.root).join(' '), /^\.making-\S+$/, 'only an unfinished directory is there');

  const tree = await ctx.open(thread);
  assert.equal(fs.readFileSync(path.join(tree.dir, 'README'), 'utf8'), 'base\n');
  assert.equal(stateOf(tree.dir).status, '');
  await tree.release();
  await pass(ctx, fakeLeases({ [thread]: { baseline: 'in-progress' } }));
  assert.deepEqual(fs.readdirSync(ctx.root), [tree.name]);
});

test('REQ-02: trees made at once all succeed, over one fetch of the checkout at a time', async () => {
  const ctx = setup();
  const trees = await Promise.all([newThread(), newThread(), newThread()].map(ctx.open));
  for (const tree of trees) {
    assert.equal(gitIn(tree.dir, 'rev-parse', 'HEAD'), ctx.head);
    await tree.release();
  }
});

test('REQ-02: a fetch asked for while another runs starts after it was asked, so it sees what the remote gained meanwhile', async () => {
  const ctx = setup();
  const first = fetchCheckout(ctx.checkout);
  const newest = advance(ctx, 'dev', 'meanwhile.txt');
  await Promise.all([first, fetchCheckout(ctx.checkout), fetchCheckout(ctx.checkout)]);
  assert.equal(gitIn(ctx.checkout, 'rev-parse', 'origin/dev'), newest);
});

test('REQ-02, REQ-03: a later turn finds its tree as it was left, with the remote\'s branches brought up to date and a deleted one gone', async () => {
  const ctx = setup();
  const thread = newThread();
  gitIn(ctx.other, 'push', '--quiet', 'origin', 'HEAD:feature/gone');
  const { dir } = await ctx.open(thread).then(async tree => {
    gitIn(tree.dir, 'checkout', '--quiet', '-b', 'feature/x', 'origin/dev');
    commit(tree.dir, 'work.txt');
    write(tree.dir, 'README', 'changed\n');
    write(tree.dir, 'uncommitted.txt');
    await tree.release();
    return tree;
  });
  const left = stateOf(dir);
  const newest = advance(ctx, 'dev', 'later.txt');
  gitIn(ctx.origin, 'update-ref', '-d', 'refs/heads/feature/gone');
  const tree = await ctx.open(thread);
  assert.equal(tree.dir, dir);
  assert.deepEqual(stateOf(dir), left);
  assert.equal(left.branch, 'feature/x');
  assert.match(left.status, /M README/);
  assert.match(left.status, /\?\? uncommitted.txt/);
  assert.equal(gitIn(dir, 'rev-parse', 'origin/dev'), newest);
  assert.doesNotMatch(gitIn(dir, 'branch', '-r'), /feature\/gone/);
  await tree.release();
});

test('REQ-02: a later turn whose fetch fails still gets its tree', async () => {
  const ctx = setup();
  const thread = newThread();
  const dir = await finished(ctx, thread);
  fs.renameSync(ctx.origin, `${ctx.origin}.away`);
  const tree = await ctx.open(thread);
  assert.equal(tree.dir, dir);
  await tree.release();
});

test('REQ-03: a merge in progress is left in progress', async () => {
  const ctx = setup();
  const thread = newThread();
  const first = await ctx.open(thread);
  gitIn(first.dir, 'checkout', '--quiet', '-b', 'feature/x', 'origin/dev');
  commit(first.dir, 'README', 'ours\n');
  gitIn(ctx.other, 'checkout', '--quiet', 'dev');
  commit(ctx.other, 'README', 'theirs\n');
  gitIn(ctx.other, 'push', '--quiet', 'origin', 'HEAD:dev');
  gitIn(first.dir, 'fetch', '--quiet');
  assert.throws(() => gitIn(first.dir, 'merge', 'origin/dev'));
  await first.release();
  const tree = await ctx.open(thread);
  assert.ok(fs.existsSync(path.join(tree.dir, '.git/MERGE_HEAD')));
  assert.match(gitIn(tree.dir, 'status', '--porcelain'), /^UU README/);
  await tree.release();
});

test('REQ-03: after its tree is lost, a new one reaches the open pull request\'s branch by name: check-out, merge of origin/dev and a plain push that moves it', async () => {
  const ctx = setup();
  const thread = newThread();
  const first = await ctx.open(thread);
  gitIn(first.dir, 'checkout', '--quiet', '-b', 'feature/pr', 'origin/dev');
  commit(first.dir, 'work.txt');
  gitIn(first.dir, 'push', '--quiet', '-u', 'origin', 'feature/pr');
  await first.release();
  fs.rmSync(first.dir, { recursive: true });
  const onDev = advance(ctx, 'dev', 'dev-gain.txt');
  const onBranch = advance(ctx, 'feature/pr', 'branch-gain.txt');

  const { dir, release } = await ctx.open(thread);
  assert.equal(gitIn(dir, 'rev-parse', 'origin/dev'), onDev);
  assert.equal(gitIn(dir, 'rev-parse', 'origin/feature/pr'), onBranch);
  gitIn(dir, 'checkout', '--quiet', 'feature/pr');
  gitIn(dir, 'merge', '--quiet', '--no-edit', 'origin/dev');
  gitIn(dir, 'push', '--quiet');
  assert.equal(gitIn(ctx.origin, 'rev-parse', 'feature/pr'), gitIn(dir, 'rev-parse', 'HEAD'));
  for (const gained of [onDev, onBranch]) gitIn(ctx.origin, 'merge-base', '--is-ancestor', gained, 'feature/pr');
  await release();
});

test('REQ-03: git lock files that a dead process left do not stop the next turn\'s git commands', async () => {
  const ctx = setup();
  const thread = newThread();
  const first = await ctx.open(thread);
  gitIn(first.dir, 'checkout', '--quiet', '-b', 'feature/x', 'origin/dev');
  // As a runtime that died leaves them: the record is still there.
  for (const lock of ['index.lock', 'HEAD.lock', 'refs/heads/feature/x.lock', 'refs/remotes/origin/dev.lock']) write(path.join(first.dir, '.git'), lock);
  assert.throws(() => commit(first.dir, 'blocked.txt'));
  const tree = await ctx.open(thread);
  commit(tree.dir, 'free.txt');
  await tree.release();
  // And in a tree with no record.
  write(path.join(tree.dir, '.git'), 'index.lock');
  const again = await ctx.open(thread);
  commit(again.dir, 'free-again.txt');
  await again.release();
});

test('REQ-04: a pass removes the trees of items whose baseline is done or cancelled, custom statuses included, and keeps every other', async () => {
  const ctx = setup();
  const threads = {};
  const gone = [];
  const kept = [];
  for (const [status, baseline] of [['done', 'done'], ['cancelled', 'cancelled'], ['released', 'done'], ['dropped', 'cancelled']]) {
    const id = newThread(); threads[id] = { status, baseline }; gone.push(await finished(ctx, id));
  }
  for (const baseline of ['proposed', 'ready', 'in-progress', 'in-review', 'blocked', 'failed']) {
    const id = newThread(); threads[id] = { status: baseline, baseline }; kept.push(await finished(ctx, id));
  }
  const core = fakeLeases(threads);
  await pass(ctx, core);
  for (const dir of gone) assert.ok(!fs.existsSync(dir), dir);
  assert.deepEqual(fs.readdirSync(ctx.root).sort(), kept.map(dir => path.basename(dir)).sort());
  assert.equal(core.held.size, 0, 'every lease is released');
});

test('REQ-04: a done item whose lease is held keeps its tree until a pass after the release; the lease is asked for once', async () => {
  const ctx = setup();
  const thread = newThread();
  const dir = await finished(ctx, thread);
  const core = fakeLeases({ [thread]: { baseline: 'done' } });
  core.held.set(thread, 'a turn');
  await pass(ctx, core);
  assert.ok(fs.existsSync(dir));
  assert.deepEqual(core.asked, [thread]);
  assert.equal(core.held.get(thread), 'a turn', 'the other flow\'s lease is untouched');
  core.held.clear();
  await pass(ctx, core);
  assert.ok(!fs.existsSync(dir));
});

test('REQ-04: a child thread\'s tree follows the item at the top of its parent links, under both leases', async () => {
  const ctx = setup();
  const [top, middle, child] = [newThread(), newThread(), newThread()];
  const dir = await finished(ctx, child);
  const threads = { [top]: { baseline: 'in-review' }, [middle]: { parentId: top }, [child]: { parentId: middle } };
  const core = fakeLeases(threads);
  for (const baseline of ['in-review', 'failed']) {
    threads[top].baseline = baseline;
    await pass(ctx, core);
    assert.ok(fs.existsSync(dir), baseline);
  }
  threads[top].baseline = 'done';
  for (const busy of [top, child]) {
    core.held.set(busy, 'a turn');
    await pass(ctx, core);
    assert.ok(fs.existsSync(dir), 'one of the two leases is held');
    assert.equal(core.held.size, 1, 'the other is released');
    core.held.clear();
  }
  await pass(ctx, core);
  assert.ok(!fs.existsSync(dir));
  assert.equal(core.held.size, 0);
});

test('REQ-04: a thread Core does not hold, and a Core that cannot be reached, keep every tree', async () => {
  const ctx = setup();
  const [unknown, done] = [newThread(), newThread()];
  const kept = [await finished(ctx, unknown), await finished(ctx, done)];
  const down = { ...fakeLeases({}), async takeLease() { throw Object.assign(new Error('Core cannot be reached'), { status: 0, code: 'unreachable' }); } };
  await pass(ctx, down);
  for (const dir of kept) assert.ok(fs.existsSync(dir));
  const core = fakeLeases({ [done]: { baseline: 'done' } });
  await pass(ctx, core);
  assert.ok(fs.existsSync(kept[0]), 'the unknown thread\'s tree stays');
  assert.ok(!fs.existsSync(kept[1]), 'and does not stop the pass');
  // A lease that is taken and a parent that cannot be read: the lease goes back.
  const lost = fakeLeases({ [unknown]: {} });
  lost.readChild = async () => { throw new Error('no answer'); };
  await pass(ctx, lost);
  assert.ok(fs.existsSync(kept[0]));
  assert.equal(lost.held.size, 0);
});

test('REQ-04: a removal cut short leaves nothing that a turn takes for a tree, and the next pass removes the rest, read-only directories included', async () => {
  const ctx = setup();
  const thread = newThread();
  const dir = await finished(ctx, thread);
  // As a removal leaves it that was killed after the rename and part of the deletion.
  const rest = path.join(ctx.root, `.removing-${path.basename(dir)}-1`);
  fs.renameSync(dir, rest);
  fs.rmSync(path.join(rest, '.git'), { recursive: true });
  write(rest, 'cache/module/file');
  fs.chmodSync(path.join(rest, 'cache/module'), 0o555);
  const tree = await ctx.open(thread);
  assert.equal(stateOf(tree.dir).status, '');
  await tree.release();
  await pass(ctx, fakeLeases({ [thread]: { baseline: 'ready' } }));
  assert.deepEqual(fs.readdirSync(ctx.root), [path.basename(dir)]);
});

test('REQ-05: while a turn uses a tree, its record lies beside the tree and names the root process by id and start time; the release removes it', async () => {
  const ctx = setup();
  const thread = newThread();
  const tree = await ctx.open(thread);
  assert.deepEqual([recordOf(ctx, thread).threadId, recordOf(ctx, thread).root], [thread, null], 'recorded before the session starts');
  const root = await process_({});
  tree.started(root.pid);
  const stat = fs.readFileSync(`/proc/${root.pid}/stat`, 'utf8');
  assert.deepEqual(recordOf(ctx, thread).root, { pid: root.pid, start: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] });
  assert.equal(stateOf(tree.dir).status, '', 'nothing of it is in the tree');
  await end(root);
  await tree.release();
  assert.equal(recordOf(ctx, thread), null);
});

test('REQ-05: a held tree refuses a new turn while a process of it lives, is never removed, and is free again once none does; other trees are not affected', async () => {
  const ctx = setup();
  const thread = newThread();
  const survivor = await process_({});
  const tree = await ctx.open(thread);
  tree.hold([survivor.pid], `processes ${survivor.pid} could not be confirmed ended`);
  const core = fakeLeases({ [thread]: { baseline: 'cancelled' } });
  await pass(ctx, core);
  assert.ok(fs.existsSync(tree.dir), 'a pass keeps it, though its item is cancelled');
  assert.deepEqual(core.asked, []);
  await assert.rejects(ctx.open(thread), err => err instanceof TreeHeld && err.message.includes(String(survivor.pid)));
  await finished(ctx, newThread());

  await end(survivor);
  const again = await ctx.open(thread);
  assert.equal(again.dir, tree.dir);
  assert.equal(recordOf(ctx, thread).held, undefined);
  await again.release();
});

test('REQ-05: a process belongs to a tree by the record, by its environment\'s thread or by its working directory; a reused id, another live turn\'s and a stranger do not', async () => {
  const ctx = setup();
  const thread = newThread();
  const tree = await ctx.open(thread);
  const byEnv = await process_({ env: { ...process.env, VERTAIR_THREAD_ID: thread } });
  fs.mkdirSync(path.join(tree.dir, 'src'));
  const byCwd = await process_({ cwd: path.join(tree.dir, 'src') });
  await process_({ env: { ...process.env, VERTAIR_THREAD_ID: newThread() } });
  await process_({ env: { ...process.env, VERTAIR_THREAD_ID: thread, VERTAIR_COMMONS_DIR: '/the/decision/commons' } });
  const ended = turnStarted('/the/decision/commons');
  assert.deepEqual(tree.processes().sort(), [byEnv.pid, byCwd.pid].sort());
  const named = await process_({});
  tree.started(named.pid);
  assert.deepEqual(tree.processes().sort(), [byEnv.pid, byCwd.pid, named.pid].sort());

  // The record now names a process id that another process has since taken.
  const record = recordOf(ctx, thread);
  await Promise.all([end(byEnv), end(byCwd)]);
  fs.writeFileSync(path.join(ctx.root, `${tree.name}.json`), JSON.stringify({ ...record, root: { pid: named.pid, start: '1' } }));
  await (await ctx.open(thread)).release();
  ended();
});

test('REQ-05: at start-up a recorded tree with no live process is free, one with a live process is held, and one of another runtime that still runs is left alone', async () => {
  const ctx = setup();
  const [gone, left, other] = [newThread(), newThread(), newThread()];
  const survivor = await process_({ env: { ...process.env, VERTAIR_THREAD_ID: left } });
  for (const thread of [gone, left, other]) await ctx.open(thread);
  const runtime = await process_({});
  const stat = fs.readFileSync(`/proc/${runtime.pid}/stat`, 'utf8');
  const file = path.join(ctx.root, `${treeName(other)}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...recordOf(ctx, other), runtime: { pid: runtime.pid, start: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] } }));
  write(path.join(ctx.root, treeName(gone)), '.gitignore', 'deps/\n');
  write(path.join(ctx.root, treeName(gone)), 'deps/installed');
  fs.writeFileSync(path.join(ctx.root, `${treeName(newThread())}.json`), 'not json');

  await checkLeftTrees(ctx.root);
  assert.equal(recordOf(ctx, gone), null);
  assert.ok(!fs.existsSync(path.join(ctx.root, treeName(gone), 'deps')), 'its ignored files went with the confirmed end');
  assert.deepEqual(recordOf(ctx, left).held.processes.map(p => p.pid), [survivor.pid]);
  assert.equal(recordOf(ctx, other).held, undefined);
  await assert.rejects(ctx.open(left), TreeHeld);
  await finished(ctx, newThread());
  await end(survivor);
  await finished(ctx, left);
});

test('REQ-06: the end of a turn deletes every git-ignored file and directory, by git\'s own rules, and keeps untracked files and commits', async () => {
  const ctx = setup();
  const tree = await ctx.open(newThread());
  const { dir } = tree;
  gitIn(dir, 'checkout', '--quiet', '-b', 'feature/x', 'origin/dev');
  write(dir, 'pkg/.gitignore', 'build/\n*.o\n!keep.o\n');
  gitIn(dir, 'add', '.');
  const head = commit(dir, '.gitignore', 'deps/\n*.log\n');
  for (const name of ['deps/a/b.js', 'deps/big', 'pkg/build/out', 'pkg/x.o', 'pkg/keep.o', 'notes/debug.log', 'notes/plan.txt', 'untracked.txt']) write(dir, name);
  // A repository installed as a dependency, and a directory that refuses writes.
  gitIn(dir, 'init', '--quiet', 'deps/nested');
  commit(path.join(dir, 'deps/nested'), 'file');
  fs.chmodSync(path.join(dir, 'deps/a'), 0o555);
  await tree.release();
  for (const name of ['deps', 'pkg/build', 'pkg/x.o', 'notes/debug.log']) assert.ok(!fs.existsSync(path.join(dir, name)), name);
  for (const name of ['pkg/keep.o', 'notes/plan.txt', 'untracked.txt']) assert.ok(fs.existsSync(path.join(dir, name)), name);
  assert.equal(gitIn(dir, 'rev-parse', 'feature/x'), head);
});

test('REQ-06: a held tree is not cleaned', async () => {
  const ctx = setup();
  const tree = await ctx.open(newThread());
  write(tree.dir, '.gitignore', 'deps/\n');
  write(tree.dir, 'deps/a');
  tree.hold([], 'the process walk failed');
  await pass(ctx, fakeLeases({}));
  assert.ok(fs.existsSync(path.join(tree.dir, 'deps/a')));
});

test('REQ-06: a new tree\'s own object store holds no object that the shared store has', async () => {
  const ctx = setup();
  advance(ctx, 'dev', 'more.txt');
  const { dir } = await ctx.open(newThread());
  assert.match(gitIn(dir, 'count-objects', '-v'), /^count: 0$[^]*^in-pack: 0$/m);
});

test('REQ-07: ten rounds of fetch, branch, commit and push at once in two trees, beside pinned snapshots, meet no lock, and both trees pass git fsck; automatic clean-up is off in the checkout', async () => {
  const ctx = setup();
  const [a, b] = await Promise.all([newThread(), newThread()].map(ctx.open));
  assert.equal(gitIn(ctx.checkout, 'config', '--local', 'gc.auto'), '0');
  assert.equal(gitIn(ctx.checkout, 'config', '--local', 'maintenance.auto'), 'false');
  const run = (dir, ...args) => new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => (code === 0 ? resolve() : reject(new Error(`git ${args.join(' ')}: ${err}`))));
  });
  const rounds = async (dir, who) => {
    for (let i = 0; i < 10; i += 1) {
      await run(dir, 'fetch', '--quiet', 'origin');
      await run(dir, 'checkout', '--quiet', '-b', `feature/${who}-${i}`, 'origin/dev');
      write(dir, `${who}-${i}.txt`);
      await run(dir, 'add', '.');
      await run(dir, 'commit', '--quiet', '-m', `${who} ${i}`);
      await run(dir, 'push', '--quiet', '-u', 'origin', 'HEAD');
    }
  };
  let done = false;
  const pinned = async () => {
    for (let i = 0; !done || i < 3; i += 1) {
      await (await makeSnapshot(ctx.checkout, newThread(), i % 2 ? 'dev' : ctx.head, process.getgid())).remove();
    }
  };
  // A snapshot is made as the verifier's user, through a stand-in for sudo.
  const searchPath = process.env.PATH;
  process.env.PATH = `${cancelHome().bin}:${searchPath}`;
  try {
    await Promise.all([Promise.all([rounds(a.dir, 'a'), rounds(b.dir, 'b')]).finally(() => { done = true; }), pinned(), fetchCheckout(ctx.checkout)]);
  } finally {
    process.env.PATH = searchPath;
  }
  for (const tree of [a, b]) {
    gitIn(tree.dir, 'fsck', '--full', '--strict');
    await tree.release();
  }
  assert.equal(gitIn(ctx.origin, 'for-each-ref', 'refs/heads/feature').split('\n').length, 20);
});

test('REQ-09: a port is from 20000 to 20999, is not one another process has bound, and is given to no second session until it is given back', async () => {
  const port = await createPorts().take();
  assert.ok(port >= 20000 && port <= 20999, String(port));
  const servers = [];
  const bind = (at, host) => new Promise((resolve, reject) => {
    const server = net.createServer().on('error', reject).listen(at, host, () => resolve(server));
    servers.push(server);
  });
  const [everywhere, loopback, free, second] = [port + 1, port + 2, port + 3, port + 4];
  try {
    await bind(everywhere);
    await bind(loopback, '127.0.0.1');
    const ports = createPorts(everywhere, second);
    assert.equal(await ports.take(), free);
    assert.equal(await ports.take(), second);
    assert.equal(await ports.take(), null, 'none is free');
    ports.giveBack(free);
    assert.equal(await ports.take(), free, 'and the one that was not given back is still not given');
    assert.equal(await ports.take(), null);
  } finally {
    for (const server of servers) server.close();
  }
  const [x, y] = await (async p => Promise.all([p.take(), p.take()]))(createPorts());
  assert.notEqual(x, y);
});
