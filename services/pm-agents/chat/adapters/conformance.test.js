'use strict';

// Chat Panel REQ-04: the adapter conformance test. Every adapter in
// adapters/ passes the same contract run (start, send, stream, interrupt,
// stop) through the code that runs in production: the adapter, the shared
// turn machinery (turn-session.js), the runner (runner.js) and the chat
// launcher (launch), with a `sudo` stand-in that checks it is asked for
// library-chat and the launcher, then runs the rest as this user (a test is
// not root).
//
// - The stub adapter runs as it does when configured: its stand-in tool
//   replays stub-transcript.json.
// - The real adapter runs as far as it can without the real tool: a
//   stand-in named for the tool's command, first on PATH, records the
//   arguments it was started with and replays a recorded stream-json turn
//   (fixtures/), so the adapter's arguments, its parsing and its process
//   handling are the production code's. Nothing runs the real tool.
//
//   node --test services/pm-agents/chat/adapters/

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const adapters = require('.');
const { createRunner } = require('../runner');

const CHAT = path.join(__dirname, '..');
const LAUNCH = path.join(CHAT, 'launch');
const STUB_TOOL = path.join(__dirname, 'stub-tool.js');
const FIXTURES = path.join(__dirname, 'fixtures');
const SESSION_ID = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
const TOKEN = 'test-chat-token';

const SUDO_STAND_IN = `#!/bin/sh
# Checks what it is asked, then runs the command as this user.
[ "$1" = -n ] && [ "$2" = -u ] && [ "$3" = library-chat ] && [ "$4" = -- ] && [ "$5" = "${LAUNCH}" ] \\
  || { echo "unexpected sudo arguments: $*" >&2; exit 1; }
shift 4
exec "$@"
`;

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-conformance-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const harness = path.join(root, 'harness');
  const chatRoot = path.join(root, 'chat-sessions');
  const worktree = path.join(root, 'library-work', 'library');
  for (const dir of [bin, harness, chatRoot, worktree]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(bin, 'sudo'), SUDO_STAND_IN, { mode: 0o755 });
  fs.writeFileSync(path.join(harness, 'HARNESS_CREDENTIAL'), 'harness-value\n');
  const argvLog = path.join(root, 'tool-argv.log');
  // The real adapter's stand-in tool: the stub's replayer, given a recorded
  // stream-json turn.
  fs.writeFileSync(path.join(bin, 'claude'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${argvLog}"\n` +
    `exec "${process.execPath}" "${STUB_TOOL}" "${FIXTURES}/\${STAND_IN_FIXTURE:-stream-json-turn.json}"\n`,
    { mode: 0o755 });
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    PM_AGENTS_CHAT_ROOT: chatRoot,
    PM_AGENTS_HARNESS_DIR: harness,
    VERTAIR_CHAT_SESSION_ID: SESSION_ID,
    VERTAIR_LIBRARY_TOKEN: TOKEN,
  };
  const probe = path.join(chatRoot, SESSION_ID, 'tmp', 'stub-tool.json');
  return { root, env, worktree, chatRoot, argvLog, probe };
}

function open(name, ws) {
  const session = adapters.load(name).create(createRunner({ launcher: LAUNCH }));
  const events = [];
  const waiters = [];
  session.on('event', (event) => {
    events.push(event);
    for (const waiter of [...waiters]) {
      if (waiter.match(event)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(event);
      }
    }
  });
  const next = (match, ms = 15000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no matching event; saw ${JSON.stringify(events)}`)), ms);
    waiters.push({ match, resolve: (event) => { clearTimeout(timer); resolve(event); } });
  });
  return { session, events, next, ws };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function gone(pids, ms = 10000) {
  const deadline = Date.now() + ms;
  while (pids.some(alive) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  return !pids.some(alive);
}

// Every process a turn's probe started (stub-tool.js): the tool, its child
// in its group, its detached child and its `setsid` child.
const started = (probe) => [probe.pid, probe.child, probe.detached, probe.setsid];

// The processes, other than zombies, whose environment carries the session id.
function carrying(id) {
  const found = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z')) continue;
      if (fs.readFileSync(`/proc/${name}/environ`, 'latin1').split('\0').includes(`VERTAIR_CHAT_SESSION_ID=${id}`)) {
        found.push(Number(name));
      }
    } catch {
      // It exited, or is not this user's.
    }
  }
  return found;
}

// The probe the current turn's stand-in wrote (stub-tool.js). Each send
// below first removes the last turn's, so this waits for this turn's.
async function readProbe(ws, ms = 10000) {
  const deadline = Date.now() + ms;
  while (!fs.existsSync(ws.probe)) {
    if (Date.now() > deadline) throw new Error('the turn wrote no probe');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return JSON.parse(fs.readFileSync(ws.probe, 'utf8'));
}

function send(chat, text) {
  fs.rmSync(chat.ws.probe, { force: true });
  chat.session.send(text);
}

for (const name of ['stub', 'claude-code']) {
  test(`${name}: start, send, stream, interrupt, stop`, async (t) => {
    const ws = workspace(t);
    const chat = open(name, ws);
    chat.session.start(ws.worktree, ws.env);

    // Send: the reply's first text arrives while the turn is still running.
    const sent = chat.events.length;
    send(chat, 'hello');
    const first = await chat.next((event) => event.type === 'text');
    assert.equal(first.text, 'You wrote: hello. ');
    assert.ok(!chat.events.slice(sent).some((event) => event.type === 'turn_end'));
    await chat.next((event) => event.type === 'turn_end');
    const turn = chat.events.slice(sent);
    assert.deepEqual(turn.map((event) => event.type), ['text', 'tool_use', 'text', 'turn_end']);
    assert.equal(typeof turn[1].name, 'string');
    assert.equal(typeof turn[1].input, 'object');
    assert.equal(turn[2].text, 'That is the whole reply.');
    assert.equal(turn[3].reason, undefined);

    // Where and how the turn ran: the launcher's home and temporary
    // directory for the session, the working tree, umask 002, the
    // harness's credential and the session's token.
    const ran = await readProbe(ws);
    assert.equal(ran.cwd, fs.realpathSync(ws.worktree));
    assert.equal(ran.env.HOME, path.join(ws.chatRoot, SESSION_ID, 'home'));
    assert.equal(ran.env.TMPDIR, path.join(ws.chatRoot, SESSION_ID, 'tmp'));
    assert.equal(ran.umask, '2');
    assert.equal(ran.env.HARNESS_CREDENTIAL, 'harness-value');
    assert.equal(ran.env.VERTAIR_LIBRARY_TOKEN, TOKEN);
    // What the tool left behind when it exited is ended with it, in its
    // group or not.
    assert.ok(await gone(started(ran)), 'the finished turn left a process behind');
    assert.deepEqual(carrying(SESSION_ID), []);

    // Interrupt ends the current turn, and its subprocess and every child,
    // in the tool's group or out of it.
    send(chat, 'second');
    await chat.next((event) => event.type === 'text');
    const interrupted = await readProbe(ws);
    assert.ok(started(interrupted).every(alive), 'a child the probe started is not running');
    chat.session.interrupt();
    const end = await chat.next((event) => event.type === 'turn_end');
    assert.equal(end.reason, 'interrupted');
    assert.ok(await gone(started(interrupted)), 'the interrupted turn left a process behind');
    assert.deepEqual(carrying(SESSION_ID), []);

    // The session still takes a prompt, and stop ends it mid-turn.
    send(chat, 'third');
    const third = await chat.next((event) => event.type === 'text');
    assert.equal(third.text, 'You wrote: third. ');
    const stopped = await readProbe(ws);
    assert.ok(started(stopped).every(alive), 'a child the probe started is not running');
    const before = chat.events.length;
    await chat.session.stop();
    assert.ok(await gone(started(stopped)), 'the stopped session left a process behind');
    assert.deepEqual(carrying(SESSION_ID), []);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(chat.events.length, before, 'an event followed the stop');
    assert.throws(() => chat.session.send('after the stop'), /not running/);
  });

  test(`${name}: a crash mid-turn is a fatal error`, async (t) => {
    const ws = workspace(t);
    const chat = open(name, ws);
    chat.session.start(ws.worktree, ws.env);
    send(chat, '/crash');
    const error = await chat.next((event) => event.type === 'error');
    assert.equal(error.fatal, true);
    assert.match(error.message, /exited unexpectedly \(status 70\)/);
    assert.ok(!chat.events.some((event) => event.type === 'turn_end'));
    // The crashed tool's children, in its group or out of it, are ended.
    assert.ok(await gone(started(await readProbe(ws))), 'the crashed turn left a process behind');
    assert.deepEqual(carrying(SESSION_ID), []);
    await chat.session.stop();
  });
}

test('claude-code: the first turn names the session and each later turn resumes it', async (t) => {
  const ws = workspace(t);
  const chat = open('claude-code', ws);
  chat.session.start(ws.worktree, ws.env);
  for (const text of ['one', 'two']) {
    chat.session.send(text);
    await chat.next((event) => event.type === 'turn_end');
  }
  await chat.session.stop();
  const [first, second] = fs.readFileSync(ws.argvLog, 'utf8').trim().split('\n');
  const base = '--print --output-format stream-json --verbose --include-partial-messages --dangerously-skip-permissions';
  const named = first.match(new RegExp(`^${base} --session-id ([0-9a-f-]{36})$`));
  assert.ok(named, first);
  assert.equal(second, `${base} --resume ${named[1]}`);
});

test('claude-code: start with resume continues that session from the first turn', async (t) => {
  const ws = workspace(t);
  const chat = open('claude-code', ws);
  chat.session.start(ws.worktree, ws.env, 'an-earlier-session');
  chat.session.send('one');
  await chat.next((event) => event.type === 'turn_end');
  await chat.session.stop();
  assert.match(fs.readFileSync(ws.argvLog, 'utf8'), /--resume an-earlier-session\n$/);
});

test('claude-code: a turn the tool reports as failed is an error, then the end of the turn', async (t) => {
  const ws = workspace(t);
  const chat = open('claude-code', ws);
  chat.session.start(ws.worktree, { ...ws.env, STAND_IN_FIXTURE: 'stream-json-error.json' });
  chat.session.send('one');
  await chat.next((event) => event.type === 'turn_end');
  await chat.session.stop();
  // No partial message streamed, so the assistant message's text is the text.
  assert.deepEqual(chat.events, [
    { type: 'text', text: 'Starting.' },
    { type: 'error', message: 'the turn ended with an error: the model refused the request' },
    { type: 'turn_end' },
  ]);
});

// REQ-06: the launcher's trap is set before the tool starts, so a signal sudo
// relays as the tool starts still ends it. Each run is signalled at a
// different moment after it is started, the earliest before the launcher
// runs and the latest after the tool has started.
test('a signal that reaches the launcher as the tool starts still ends the tool', async (t) => {
  const launcher = fs.readFileSync(LAUNCH, 'utf8');
  assert.ok(launcher.indexOf("trap 'end_session; exit 143' TERM INT HUP") < launcher.indexOf('setsid "$@"'),
    'the launcher starts the tool before it sets its trap');
  const ws = workspace(t);
  const runner = createRunner({ launcher: LAUNCH });
  const ids = [];
  // A failed run leaves its tool behind; it is ended here.
  t.after(() => {
    for (const id of ids) for (const pid of carrying(id)) process.kill(pid, 'SIGKILL');
  });
  for (let delay = 0; delay < 40; delay += 1) {
    const id = `0f1e2d3c-4b5a-4968-8776-${String(delay).padStart(12, '0')}`;
    ids.push(id);
    const child = runner.run('sleep', ['600'], { cwd: ws.worktree, env: { ...ws.env, VERTAIR_CHAT_SESSION_ID: id } });
    // The run's output closes once its last process has gone: an orphaned
    // tool holds it open.
    const closed = new Promise((resolve) => child.once('close', () => resolve(true)));
    await new Promise((resolve) => setTimeout(resolve, delay));
    child.kill('SIGTERM');
    const ended = await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve(false), 5000))]);
    assert.ok(ended, `signalled ${delay} ms after it was started, the run's output is still open`);
    const deadline = Date.now() + 2000;
    while (carrying(id).length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(carrying(id), [], `signalled ${delay} ms after it was started, a process of the session is still running`);
  }
});

test('the default adapter is the real one, and an unknown name is refused', () => {
  assert.equal(adapters.load(undefined), adapters.load('claude-code'));
  assert.equal(adapters.load(''), adapters.load('claude-code'));
  assert.throws(() => adapters.load('no-such-tool'), /no chat adapter is named "no-such-tool"/);
});

// REQ-04's search. It lives here, inside adapters/, because it names the
// tool it searches for.
test('the tool\'s name appears in the chat process only inside adapters/, and nowhere in Core\'s code', () => {
  const sourceRoot = path.join(CHAT, '..', '..', '..');
  const listed = spawnSync('git', ['-C', sourceRoot, 'ls-files', '-co', '--exclude-standard', '--',
    'services/pm-agents/chat', 'services/pm-agents/entrypoint', 'services/core'], { encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  const searched = listed.stdout.split('\n').filter(Boolean).filter((file) =>
    !file.startsWith('services/pm-agents/chat/adapters/')
    // Core's tests, which name the harness the PM Agents run to test it.
    && !file.startsWith('services/core/tests/'));
  assert.ok(searched.includes('services/pm-agents/chat/chat-process.js'));
  assert.ok(searched.includes('services/core/library/chat.py'));
  // The UI's sources are Core's too, the Chat panel's among them.
  assert.ok(searched.includes('services/core/ui/src/chat/ChatPanel.tsx'));
  const hits = [];
  for (const file of searched) {
    const full = path.join(sourceRoot, file);
    if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) continue;
    fs.readFileSync(full, 'utf8').split('\n').forEach((line, index) => {
      // The PM Agents image's runtime install line is the one place an image
      // names the vendor (services/core/tests/test_library_access_compose.py).
      if (/claude|anthropic/i.test(line) && !line.startsWith('RUN npm install -g ')) hits.push(`${file}:${index + 1}`);
    });
  }
  assert.deepEqual(hits, []);
});
