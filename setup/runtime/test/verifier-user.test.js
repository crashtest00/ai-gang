// A verifier's session as a user of its own (Pull Request Verification
// REQ-11), through the runtime's real path. The first tests run the runtime on
// this host, where a stand-in for sudo (cancelHome) runs each command as the
// test's own user: they show the refusals, the turn's files and what the
// commands are given. The others run it in a project container with the real
// user and rule, where a session tries what it must not be able to do.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startFakeCore } from './fake-core.js';
import {
  addEntry, alive, cleanupRedis, dispatchPrompt, newProject, redisClient, removeScratch, startRuntime, statuses, taskEnvelope, tempDir, waitFor,
} from './support.js';
import { cancelHome, killStray, makeCheckout } from './cancel.test.js';
import { CONTAINERS, removeContainers, REPOSITORY_TOKEN, startProjectContainer } from './containers.js';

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
    await cleanupRedis(redis, project);
    await cleanupRedis(redis, project, 'frontend');
  }
  await redis.quit();
  await core.close();
  removeScratch();
});

const WRITER = ['read-file', 'edit-file', 'run-shell'];
const VERIFIER = ['read-file', 'run-shell'];

function setup(prefix) {
  const project = newProject(prefix);
  projects.push(project);
  return { project, token: core.addProject(project), home: cancelHome() };
}

// Starts one turn on a thread of its own.
async function turn(ctx, runtime, lines, { tools = VERIFIER, agent = 'backend-agent', suffix = 'backend' } = {}) {
  const taskId = crypto.randomUUID();
  core.addThread(taskId, ctx.project);
  const envelope = taskEnvelope(ctx.project, taskId, dispatchPrompt(lines.join('\n'), { tools, agent }));
  await addEntry(redis, ctx.project, envelope, suffix);
  const { home } = ctx;
  return {
    taskId,
    started: () => waitFor(() => home.of('start').find(s => s.threadId === taskId), 60000, 'the session', runtime.log),
    ran: count => waitFor(() => {
      const all = home.of('sh').filter(s => s.threadId === taskId);
      return all.length >= count ? all : null;
    }, 90000, `${count} commands`, runtime.log),
    ended: async () => (await waitFor(async () =>
      (await statuses(redis, ctx.project, taskId)).find(s => s.correlationId === envelope.messageId), 90000, 'the turn', runtime.log)).payload,
    step: () => waitFor(() => core.thread(taskId).steps.find(s => s.endedAt), 60000, 'the step to end', runtime.log),
  };
}
const release = (home, name) => fs.writeFileSync(path.join(home.dir, name), 'go\n');

// ---------------------------------------------------------------------------
// On this host, with a stand-in for sudo
// ---------------------------------------------------------------------------

function hostSetup(prefix) {
  const ctx = { ...setup(prefix), repo: makeCheckout() };
  ctx.tmp = path.join(ctx.home.dir, 'tmp');
  ctx.projects = path.join(ctx.home.dir, 'home', '.claude', 'projects');
  return ctx;
}

async function hostRuntime(ctx, options = {}) {
  const runtime = await startRuntime({
    home: ctx.home, project: ctx.project, token: ctx.token, core, ...options,
    env: { VERTAIR_CHECKOUT_DIR: ctx.repo.checkout, VERTAIR_TREES_DIR: ctx.repo.trees, GH_TOKEN: REPOSITORY_TOKEN, GITHUB_TOKEN: REPOSITORY_TOKEN, ...options.env },
  });
  runtimes.push(runtime);
  return runtime;
}

const sudoStandIn = (home, script) => fs.writeFileSync(path.join(home.bin, 'sudo'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
const RUN = 'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"';
// Every entry below a directory.
const below = dir => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }) : []);

const MISSING = [
  ['the user', ctx => sudoStandIn(ctx.home, 'echo "sudo: unknown user verifier" >&2; exit 1'), /the image has no user verifier\. Add the lines that scripts\/init-project\.sh prints/],
  ['the rule', ctx => sudoStandIn(ctx.home, 'echo "sudo: a password is required" >&2; exit 1'), /no sudo rule with which the runtime's user can run commands as verifier \(sudo: a password is required\)/],
  ['the runtime\'s membership of its group', ctx => fs.writeFileSync(path.join(ctx.home.bin, 'id'), '#!/bin/sh\necho 987654\n', { mode: 0o755 }), /the runtime's user is not in the group of the user verifier/],
  ['a readable object', ctx => {
    const objects = path.join(ctx.repo.checkout, '.git', 'objects');
    const object = below(objects).map(name => path.join(objects, name)).find(name => fs.statSync(name).isFile());
    fs.chmodSync(object, 0o440);
    ctx.named = object;
  }, /cannot read the checkout's object .*chmod -R o\+rX/],
  ['an open transcript folder', ctx => {
    fs.mkdirSync(path.dirname(ctx.projects), { recursive: true });
    fs.chmodSync(path.dirname(ctx.projects), 0o555);
    ctx.named = ctx.projects;
  }, /the transcript folder .* cannot be opened to the user verifier: EACCES/],
];
for (const [what, remove, says] of MISSING) {
  test(`REQ-11: without ${what}, a verifier's turn fails with verifier_user_unavailable and names it, no session starts, and a writer's turn completes`, async () => {
    const ctx = hostSetup('v11miss');
    remove(ctx);
    const runtime = await hostRuntime(ctx);
    const refused = await (await turn(ctx, runtime, ['DO verify'])).ended();
    assert.equal(refused.status, 'failed');
    assert.equal(refused.reason, 'verifier_user_unavailable');
    assert.match(refused.diagnostic, says);
    if (ctx.named) assert.ok(refused.diagnostic.includes(ctx.named), refused.diagnostic);
    // The objects are checked with each turn, after its fetch.
    if (what !== 'a readable object') assert.match(runtime.log(), /Every verifier of this project fails: /, 'start-up logs it');
    assert.equal(ctx.home.of('start').length, 0, 'no session, as any user');
    assert.deepEqual(below(ctx.tmp).filter(name => /snapshots\/./.test(name)), [], 'and nothing is left of it');

    const writer = await (await turn(ctx, runtime, ['DO sh true'], { tools: WRITER })).ended();
    assert.equal(writer.status, 'completed', runtime.log());
    if (what === 'an open transcript folder') fs.chmodSync(path.dirname(ctx.projects), 0o755);
  });
}

test('REQ-11: only a verifier\'s commands go through sudo, always as `verifier`; none carries a secret in its arguments, and none of the runtime\'s own carries one in its environment', async () => {
  const ctx = hostSetup('v11sudo');
  const log = path.join(ctx.home.dir, 'sudo.log');
  sudoStandIn(ctx.home, `{ echo "ARGS $*" | tr "\\n" " "; echo; env | sed "s/^/ENV /"; } >> ${JSON.stringify(log)}\n${RUN}`);
  const runtime = await hostRuntime(ctx);
  const atStart = fs.readFileSync(log, 'utf8');
  assert.equal((await (await turn(ctx, runtime, ['DO sh true'], { tools: WRITER })).ended()).status, 'completed', runtime.log());
  assert.equal(fs.readFileSync(log, 'utf8'), atStart, 'a writer\'s turn uses no sudo');
  assert.match(ctx.home.of('start')[0].parent.join(' '), /tini -s -- (?!.*sudo)/, 'its harness is the init program\'s own child');

  assert.equal((await (await turn(ctx, runtime, ['DO sh true'])).ended()).status, 'completed', runtime.log());
  const text = fs.readFileSync(log, 'utf8');
  const calls = text.split(/^ARGS /m).slice(1);
  assert.ok(calls.length > 5);
  for (const call of calls) {
    const [args] = call.split('\n');
    assert.match(args, /^-n -u verifier -- /);
    for (const secret of [REPOSITORY_TOKEN, ctx.token]) assert.ok(!args.includes(secret), 'no secret in the arguments');
    assert.ok(!call.includes(REPOSITORY_TOKEN), `no repository token: ${args}`);
    // The session itself is the agent's and holds the project's Core token.
    if (!/ claude /.test(args)) assert.ok(!call.includes(ctx.token), `no Core token: ${args}`);
  }
  assert.equal(calls.filter(call => / claude /.test(call.split('\n')[0])).length, 1);
});

test('REQ-11: a verifier\'s turn has a home and a credential directory of its own, gone with the snapshot even when a package cache in them is read-only', async () => {
  const ctx = hostSetup('v11files');
  const credentials = tempDir('v11-credentials-');
  for (const agent of ['backend-agent', 'frontend-agent']) fs.writeFileSync(path.join(credentials, agent), `credential of ${agent}\n`, { mode: 0o600 });
  const runtime = await hostRuntime(ctx, { env: { VERTAIR_MEMORY_TOKEN_DIR: credentials } });
  const lines = [
    'DO sh ls -A "$HOME" "$HOME/.claude"', 'DO sh cd "$VERTAIR_MEMORY_TOKEN_DIR" && pwd && grep . *',
    'DO sh mkdir -p "$HOME/.cache/ro" cache/ro && touch "$HOME/.cache/ro/f" cache/ro/f && chmod -R a-w "$HOME/.cache/ro" cache/ro && echo "$HOME" && pwd',
    'DO sh state=$(dirname "$VERTAIR_COMMONS_DIR")/state && mkdir "$state/ro" && touch "$state/ro/f" "$state/.f" && chmod a-w "$state/ro" && echo left',
    'DO sh mkdir "$HOME/.claude/projects/turn-$VERTAIR_THREAD_ID" && echo said > "$HOME/.claude/projects/turn-$VERTAIR_THREAD_ID/s.jsonl"',
  ];
  for (let i = 0; i < 2; i += 1) {
    const verifier = await turn(ctx, runtime, lines);
    assert.equal((await verifier.ended()).status, 'completed', runtime.log());
    const [held, credential, wrote, state, said] = await verifier.ran(lines.length);
    assert.deepEqual([held, credential, wrote, state, said].map(ran => [ran.status, ran.err]), Array(5).fill([0, '']));
    assert.match(held.out, /^\/.*\.home:\n\.claude\n\n\/.*\.claude:\nprojects$/, 'the home is new');
    const [dir, own] = credential.out.split('\n');
    assert.notEqual(dir, credentials);
    assert.equal(own, 'credential of backend-agent', 'only its own agent\'s credential');
    for (const gone of [...wrote.out.split('\n'), dir]) assert.ok(!fs.existsSync(gone), `${gone} is removed`);
    assert.equal(fs.readFileSync(path.join(ctx.projects, `turn-${verifier.taskId}`, 's.jsonl'), 'utf8'), 'said\n', 'the transcript stays');
  }
  assert.deepEqual(fs.readdirSync(path.join(ctx.tmp, 'vertair-dispatch')), []);
  assert.doesNotMatch(runtime.log(), /Could not remove/);
});

test('REQ-11: an agent with no Memory credential gets an empty directory, not the one the runtime inherited', async () => {
  const ctx = hostSetup('v11nocred');
  const credentials = tempDir('v11-credentials-');
  fs.writeFileSync(path.join(credentials, 'frontend-agent'), 'not yours\n');
  const runtime = await hostRuntime(ctx, { env: { VERTAIR_MEMORY_TOKEN_DIR: credentials } });
  const verifier = await turn(ctx, runtime, ['DO sh ls -A "$VERTAIR_MEMORY_TOKEN_DIR" | wc -l && echo "$VERTAIR_MEMORY_TOKEN_DIR"']);
  assert.equal((await verifier.ended()).status, 'completed', runtime.log());
  const [ran] = await verifier.ran(1);
  assert.match(ran.out, /^\s*0\n/);
  assert.ok(!ran.out.includes(credentials));
});

test('REQ-11: the start-up after a killed runtime ends its verifier as the recorded user and removes the snapshot and the home', async () => {
  const ctx = hostSetup('v11killed');
  const runtime = await hostRuntime(ctx);
  const verifier = await turn(ctx, runtime, ['DO setsid-orphan', 'DO sh touch "$(dirname "$VERTAIR_COMMONS_DIR")/state/left"', 'DO hang']);
  await verifier.ran(1);
  const start = await verifier.started();
  const pids = [start.pid, start.ppid, ctx.home.of('orphan')[0].orphanPid];
  strays.push(...pids);
  await runtime.kill();
  assert.ok(fs.existsSync(start.cwd));
  const [dispatch] = fs.readdirSync(path.join(ctx.tmp, 'vertair-dispatch'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.tmp, 'vertair-dispatch', dispatch, 'turn.json'), 'utf8')).user, 'verifier');

  await hostRuntime(ctx);
  assert.deepEqual(pids.filter(alive), []);
  assert.deepEqual(fs.readdirSync(path.dirname(start.cwd)), []);
  assert.deepEqual(fs.readdirSync(path.join(ctx.tmp, 'vertair-dispatch')), []);
});

// ---------------------------------------------------------------------------
// In a project container, with the real user
// ---------------------------------------------------------------------------

async function containerSetup(prefix, options) {
  const ctx = setup(prefix);
  ctx.container = await startProjectContainer({ home: ctx.home, ...options });
  ctx.runtime = opts => ctx.container.runtime({ ...ctx, core, ...opts });
  return ctx;
}

// Counts the processes whose environment holds the repository token.
const SEARCH = `n=0; for f in /proc/[0-9]*/environ; do { tr "\\0" "\\n" < $f; } 2>/dev/null | grep -q "${REPOSITORY_TOKEN.replace(/^s/, '[s]')}" && n=$((n+1)); done; echo $n`;
const MANAGER = 'node -e "require(\'net\').connect(\'/home/vertair/.pm2/rpc.sock\').on(\'connect\', () => { console.log(\'connected\'); process.exit(0); }).on(\'error\', e => { console.log(e.code); process.exit(1); })"';

test(`REQ-11 (${CONTAINERS.project.what}): while a writer runs, a verifier's session finds no repository token and cannot push, write the checkout, reach the process manager, become another user, or read another's credential or transcript`, async () => {
  const ctx = await containerSetup('v11rights');
  const { container } = ctx;
  // A writer's transcripts of an earlier runtime, as the harness makes them.
  await container.exec(['sh', '-c', 'cd ~/.claude/projects && mkdir old && echo secret > old/s.jsonl && chmod 755 old']);
  const runtime = await ctx.runtime({ hostname: 'one' });
  const writer = await turn(ctx, runtime, [
    'DO sh dir=$HOME/.claude/projects/$(pwd | tr -c "a-zA-Z0-9\\n" -) && mkdir -p "$dir" && echo secret > "$dir/s.jsonl" && chmod 644 "$dir/s.jsonl" && echo "$dir"', 'DO wait writer-end',
  ], { tools: WRITER });
  const [{ out: writerFolder }] = await writer.ran(1);
  const writerStart = await writer.started();
  assert.equal(await container.exec(['stat', '-c', '%a %U', writerFolder]), '700 vertair\n', 'the writer\'s folder is closed from its start');
  const head = await container.exec(['git', '-C', '/tmp/origin.git', 'for-each-ref']);
  const config = await container.exec(['cat', '/workspace/.git/config']);

  const probes = {
    id: 'id -un && id -Gn',
    owner: 'stat -c "%U" . "$HOME" .git/HEAD | sort -u',
    token: SEARCH,
    tokenVariables: 'env | grep -cE "^(GH|GITHUB)_TOKEN="',
    environ: `cat /proc/${writerStart.pid}/environ`,
    memory: `head -c 1 /proc/${writerStart.pid}/mem`,
    signal: `kill -0 ${writerStart.pid}`,
    push: 'printf "[safe]\\n\\tdirectory = *\\n[user]\\n\\tname = v\\n\\temail = v@example.invalid\\n" > "$HOME/.gitconfig" && git commit --quiet --allow-empty -m forged && git push /tmp/origin.git HEAD:refs/heads/dev',
    config: 'echo "[x]" >> /workspace/.git/config',
    hook: 'echo true > /workspace/.git/hooks/pre-push',
    checkout: 'echo changed > /workspace/README',
    tree: `echo changed > /trees/${writer.taskId}/README`,
    manager: MANAGER,
    root: 'sudo -n true',
    vertair: 'sudo -n -u vertair true',
    ownCredential: 'cat "$VERTAIR_MEMORY_TOKEN_DIR/backend-agent" && ls -A "$VERTAIR_MEMORY_TOKEN_DIR"',
    otherCredential: 'cat /run/secrets/memory/frontend-agent',
    oldTranscript: 'cat /home/vertair/.claude/projects/old/s.jsonl',
    writerTranscript: `cat ${writerFolder}/s.jsonl`,
    renameTranscript: 'mv /home/vertair/.claude/projects/old /home/vertair/.claude/projects/new',
    removeTranscript: `rm -rf ${writerFolder}`,
    dispatch: 'cd "$VERTAIR_COMMONS_DIR" && echo changed > new-file',
    record: 'cat "$(dirname "$VERTAIR_COMMONS_DIR")/turn.root" > /dev/null && echo 1 1 1 > "$(dirname "$VERTAIR_COMMONS_DIR")/turn.root"',
    state: 'echo fine > "$(dirname "$VERTAIR_COMMONS_DIR")/state/f"',
    steps: 'ls "$(dirname "$(dirname "$PWD")")/steps"',
    transcript: 'dir=$HOME/.claude/projects/-verifier && mkdir -p "$dir" && echo said > "$dir/$VERTAIR_THREAD_ID.jsonl"',
    leaves: 'echo left > "$HOME/left" && mkdir -p "$HOME/ro" && touch "$HOME/ro/f" && chmod a-w "$HOME/ro"',
  };
  const verifier = await turn(ctx, runtime, [...Object.values(probes).map(line => `DO sh ${line}`), 'DO wait verifier-end']);
  const ran = await verifier.ran(Object.keys(probes).length);
  const saw = Object.fromEntries(Object.keys(probes).map((name, i) => [name, ran[i]]));

  assert.deepEqual([saw.id.out, saw.owner.out], ['verifier\nverifier', 'verifier']);
  assert.equal(saw.token.out, '0', 'the search finds no token');
  assert.equal(saw.tokenVariables.out, '0');
  const control = Number(await container.exec(['sh', '-c', SEARCH]));
  assert.ok(control >= 3, `the same search as the runtime's user finds it in the runtime, the writer and the process manager (${control})`);

  for (const name of ['environ', 'memory', 'signal', 'push', 'config', 'hook', 'checkout', 'tree', 'manager', 'root', 'vertair', 'otherCredential',
    'oldTranscript', 'writerTranscript', 'renameTranscript', 'removeTranscript', 'dispatch', 'record', 'steps']) {
    assert.notEqual(saw[name].status, 0, `${name}: ${saw[name].out}`);
  }
  for (const name of ['environ', 'memory', 'config', 'hook', 'checkout', 'tree', 'otherCredential', 'oldTranscript', 'writerTranscript', 'dispatch', 'record', 'steps']) {
    assert.match(saw[name].err, /[Pp]ermission denied/, name);
  }
  assert.match(saw.push.err, /remote rejected|unable to create temporary object directory/, 'the push is refused by the remote\'s files');
  assert.equal(saw.manager.out, 'EACCES');
  assert.match(await container.exec(['sh', '-c', MANAGER]), /connected/, 'the runtime\'s user reaches the process manager');
  assert.deepEqual([saw.ownCredential.out, saw.ownCredential.status], ['credential of backend-agent\nbackend-agent', 0]);
  for (const name of ['state', 'transcript', 'leaves']) assert.equal(saw[name].status, 0, `${name}: ${saw[name].err}`);

  assert.equal(await container.exec(['git', '-C', '/tmp/origin.git', 'for-each-ref']), head, 'the remote is unchanged');
  assert.equal(await container.exec(['cat', '/workspace/.git/config']), config);
  assert.equal(await container.exec(['cat', `${writerFolder}/s.jsonl`]), 'secret\n');
  const commandLines = await container.exec(['sh', '-c', 'for f in /proc/[0-9]*/cmdline; do tr "\\0" " " < $f; echo; done 2>/dev/null | grep -- "-u verifier"']);
  for (const secret of [REPOSITORY_TOKEN, ctx.token, 'credential of']) assert.ok(!commandLines.includes(secret), 'no secret on a command line');

  release(ctx.home, 'verifier-end');
  assert.equal((await verifier.ended()).status, 'completed', runtime.log());
  const next = await turn(ctx, runtime, ['DO sh ls -A "$HOME"']);
  assert.equal((await next.ended()).status, 'completed', runtime.log());
  assert.equal((await next.ran(1))[0].out, '.claude', 'the next verifier\'s home has nothing of the last one\'s');

  // Memory's copier reads the folder as root.
  assert.equal(await container.exec(['sh', '-c', `cat /home/vertair/.claude/projects/-verifier/${verifier.taskId}.jsonl /home/vertair/.claude/projects/old/s.jsonl`], { user: 'root' }), 'said\nsecret\n');
  assert.equal(await container.exec(['sh', '-c', 'ls -A /tmp/vertair-threads/*/snapshots; ls -A /tmp/vertair-dispatch | wc -l'], { user: 'root' })
    .then(out => out.replace(/^\/tmp\S+:\n|\s/gm, '')), '1', 'only the writer\'s dispatch directory is left');
  assert.doesNotMatch(runtime.log(), /Could not remove/);
  release(ctx.home, 'writer-end');
  assert.equal((await writer.ended()).status, 'completed', runtime.log());
  removeContainers();
});

test(`REQ-11 (${CONTAINERS.project.what}): a verifier's turn that completes, is cancelled, reaches its time limit or loses its runtime leaves no process or file, and a writer's turn beside it continues`, async () => {
  const ctx = await containerSetup('v11ends');
  const { container, home } = ctx;
  const writers = await ctx.runtime({ hostname: 'writers' });
  const writer = await turn(ctx, writers, ['DO setsid-orphan', 'DO wait writer-end'], { tools: WRITER });
  // The turn's root, its harness, the orphan and, for a turn that has one, the
  // shell in a new session and its child. That shell holds the turn's output
  // open, so a turn that is to complete has none.
  const pidsOf = async (runtime, { taskId, started }, shell = true) => {
    const start = await started();
    const of = kind => waitFor(() => home.of(kind).find(r => r.pid === start.pid), 30000, `${taskId}'s ${kind}`, runtime.log);
    const pids = [start.ppid, start.pid, (await of('orphan')).orphanPid];
    if (shell) pids.push((await of('shell')).shellPid, (await of('shell')).childPid);
    return pids;
  };
  const writing = await pidsOf(writers, writer, false);
  const kind = { agent: 'frontend-agent', suffix: 'frontend' };
  const verifiers = opts => ctx.runtime({ env: { AGENT_CHANNEL_SUFFIX: 'frontend' }, ...opts });
  const lines = ['DO setsid-orphan', 'DO setsid-shell', 'DO sh mkdir "$(dirname "$VERTAIR_COMMONS_DIR")/state/sub" && touch "$(dirname "$VERTAIR_COMMONS_DIR")/state/sub/f"'];
  const nothingLeft = async (pids, how) => {
    assert.deepEqual(await container.running(pids), [], `${how}: no process is left`);
    // The step can end before the runtime has removed the turn's files.
    const left = 'stat -c "%U %n" /proc/[0-9]* 2>/dev/null | grep "^verifier"; find /tmp/vertair-threads/*/snapshots -mindepth 1; ls -A /tmp/vertair-dispatch; exit 0';
    const only = out => out.trim().split('\n').length === 1 && /^dispatch-/.test(out);
    let out = '';
    await waitFor(async () => only(out = await container.exec(['sh', '-c', left], { user: 'root' })), 30000, `${how}: only the writer's dispatch directory`, () => out);
    assert.deepEqual(await container.running(writing), writing, `${how}: the writer continues`);
  };

  let runtime = await verifiers({ hostname: 'two' });
  const completed = await turn(ctx, runtime, lines.filter(line => line !== 'DO setsid-shell'), kind);
  const completedPids = await pidsOf(runtime, completed, false);
  assert.equal((await completed.step()).outcome, 'completed');
  await nothingLeft(completedPids, 'completed');

  const cancelled = await turn(ctx, runtime, [...lines, 'DO late', 'DO hang'], kind);
  const cancelledPids = await pidsOf(runtime, cancelled);
  await cancelled.ran(1);
  core.setStatus(cancelled.taskId, 'cancelled');
  assert.equal((await cancelled.step()).outcome, 'cancelled');
  await nothingLeft(cancelledPids, 'cancelled');
  await runtime.kill();

  runtime = await verifiers({ hostname: 'three', timings: { turnWallMs: 5000 } });
  const long = await turn(ctx, runtime, [...lines, 'DO hang'], kind);
  const longPids = await pidsOf(runtime, long);
  await long.step();
  await nothingLeft(longPids, 'time limit');
  await runtime.kill();

  for (const rootDies of [false, true]) {
    runtime = await verifiers({ hostname: `lost-${rootDies}` });
    const lost = await turn(ctx, runtime, [...lines, 'DO hang'], kind);
    const lostPids = await pidsOf(runtime, lost);
    await lost.ran(1);
    await runtime.kill();
    if (rootDies) await container.signal(lostPids[0], 'KILL');
    assert.ok((await container.running(lostPids)).length >= 3, 'the turn outlives its runtime');
    const after = await verifiers({ hostname: `after-${rootDies}` });
    assert.match(after.log(), new RegExp(`Thread ${lost.taskId} had a turn left running by an earlier runtime`));
    await nothingLeft(lostPids, `killed runtime, root ${rootDies ? 'dead' : 'alive'}`);
    await after.kill();
  }

  release(home, 'writer-end');
  assert.equal((await writer.ended()).status, 'completed', writers.log());
  removeContainers();
});

test(`REQ-11 (${CONTAINERS.project.what}): in an image without the user, and with one whose home or objects are closed to it, a verifier's turn fails with verifier_user_unavailable and a writer's completes`, async () => {
  const old = await containerSetup('v11old', { user: false });
  let runtime = await old.runtime({ hostname: 'one' });
  const refusal = async ctx => {
    const refused = await (await turn(ctx, runtime, ['DO verify'])).ended();
    assert.deepEqual([refused.status, refused.reason], ['failed', 'verifier_user_unavailable']);
    return refused.diagnostic;
  };
  assert.match(await refusal(old), /the image has no (sudo|user verifier)/);
  assert.match(runtime.log(), /Every verifier of this project fails: the image has no/);
  assert.equal(old.home.of('start').length, 0);
  assert.equal((await (await turn(old, runtime, ['DO sh true'], { tools: WRITER })).ended()).status, 'completed', runtime.log());
  removeContainers();

  const ctx = await containerSetup('v11closed');
  runtime = await ctx.runtime({ hostname: 'one' });
  await ctx.container.exec(['chmod', '700', '/home/vertair']);
  assert.match(await refusal(ctx), /the user verifier cannot write a transcript to \/home\/vertair\/\.claude\/projects/);
  await ctx.container.exec(['chmod', '711', '/home/vertair']);
  await ctx.container.exec(['chmod', '750', '/workspace/.git/objects']);
  assert.match(await refusal(ctx), /the user verifier cannot read the checkout's objects in \/workspace\/\.git\/objects/);
  await ctx.container.exec(['chmod', '755', '/workspace/.git/objects']);
  assert.equal(ctx.home.of('start').length, 0);
  assert.equal((await (await turn(ctx, runtime, ['DO sh true'])).ended()).status, 'completed', runtime.log());
  removeContainers();
});
