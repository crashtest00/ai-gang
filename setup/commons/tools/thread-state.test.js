'use strict';

/**
 * The thread-state tool (Agent Runtime REQ-11, the handler-turn half): a turn
 * reaches its own thread's durable store through `thread-state get|set`.
 *
 * Each case runs thread-state.js as a real child process, with the three
 * variables the runtime puts in a turn's environment, against the runtime's
 * in-process fake of Core's routes (setup/runtime/test/fake-core.js; Core's own
 * suite proves the real routes). It uses no Redis and calls no model.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('node:path');

const TOOL = path.join(__dirname, 'thread-state.js');
let core;
let token;

before(async () => {
  const { startFakeCore } = await import('../../runtime/test/fake-core.js');
  core = await startFakeCore();
  token = core.addProject('proj-a');
  core.addThread('T-1', 'proj-a');
  core.addThread('T-2', 'proj-a');
  core.addThread('T-X', 'proj-b');
});

after(async () => { await core.close(); });

function run(args, { thread = 'T-1', tok = token, url = core.url } = {}) {
  const env = { PATH: process.env.PATH, VERTAIR_CORE_URL: url };
  if (thread) env.VERTAIR_THREAD_ID = thread;
  if (tok) env.VERTAIR_CORE_TOKEN = tok;
  return new Promise((resolve) => {
    execFile(process.execPath, [TOOL, ...args], { env }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

test('set then get in a later turn of the same thread prints the value', async () => {
  const set = await run(['set', 'k', '"v"']);
  assert.equal(set.code, 0);
  assert.equal(set.stdout, '');
  const get = await run(['get', 'k']);
  assert.equal(get.code, 0);
  assert.equal(get.stdout, 'v\n');
});

// Agent Runtime REQ-11's Acceptance: `thread-state set k v`, then `thread-state get k` prints `v`.
test('a bare word is stored as a string and read back as it is', async () => {
  const set = await run(['set', 'colour', 'green']);
  assert.equal(set.code, 0, set.stderr);
  assert.equal(core.thread('T-1').values.get('colour'), 'green');
  assert.equal((await run(['get', 'colour'])).stdout, 'green\n');
  assert.equal((await run(['get', 'colour'], { thread: 'T-2' })).stdout.trim(), 'null');
});

test('get from another thread of the project prints null', async () => {
  const get = await run(['get', 'k'], { thread: 'T-2' });
  assert.equal(get.code, 0);
  assert.equal(get.stdout.trim(), 'null');
});

test('an object with nested arrays round-trips', async () => {
  const value = { a: [1, { b: [true, null, 'x'] }], c: { d: 2.5 } };
  assert.equal((await run(['set', 'obj', JSON.stringify(value)])).code, 0);
  assert.deepEqual(JSON.parse((await run(['get', 'obj'])).stdout), value);
});

test('an unset key reads as null, and setting null deletes the key', async () => {
  assert.equal((await run(['get', 'never-set'])).stdout.trim(), 'null');
  await run(['set', 'gone', '1']);
  assert.equal((await run(['get', 'gone'])).stdout.trim(), '1');
  assert.equal((await run(['set', 'gone', 'null'])).code, 0);
  assert.equal((await run(['get', 'gone'])).stdout.trim(), 'null');
  assert.equal(core.thread('T-1').values.has('gone'), false);
});

test('the tool reaches only its own thread: Core refuses a thread of another project', async () => {
  const res = await run(['set', 'k', '1'], { thread: 'T-X' });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /403/);
  assert.equal(core.thread('T-X').values.size, 0);
});

test('a missing token or thread id is refused before any request', async () => {
  const before = core.events.length;
  assert.equal((await run(['get', 'k'], { tok: null })).code, 1);
  assert.equal((await run(['get', 'k'], { thread: null })).code, 1);
  assert.equal(core.events.length, before);
});

test('a usage error exits 64', async () => {
  assert.equal((await run([])).code, 64);
  assert.equal((await run(['get'])).code, 64);
  assert.equal((await run(['set', 'k'])).code, 64);
  assert.equal((await run(['get', 'k', 'extra'])).code, 64);
});

test('an unreachable Core exits 1 with the reason', async () => {
  const res = await run(['get', 'k'], { url: 'http://127.0.0.1:1' });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /unreachable/);
});
