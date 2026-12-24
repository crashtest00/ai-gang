// The runtime's launch (Agent Runtime REQ-06, REQ-08): a copy of the
// subscriber's dispatch parser and session launch, with the block's two new
// fields. The subscriber is unchanged, and every block it accepts launches
// the same session here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { extractPrompt, readToolTable, sessionCommand, sessionLaunch } from '../launch.ts';
import { GLOBAL_MODULES, SETUP_DIR } from './support.js';

const TABLE = readToolTable();
const TOOLS = Object.keys(TABLE);

function block(extra = [], { tools = TOOLS, skills = ['a2a-submit'] } = {}) {
  return ['## DISPATCH', 'Agent id: backend-agent', 'Model: model-one', `Tools: ${tools.join(', ')}`,
    `Skills: ${skills.join(', ')}`, ...extra, '', 'the prompt'].join('\n');
}

// The subscriber's own sessionLaunch, which reads PROJECT_NAME and Redis's
// client at load, run in a child process.
function subscriberLaunch(prompt) {
  const script = `
    const { sessionLaunch } = require(${JSON.stringify(path.join(SETUP_DIR, 'subscriber.js'))});
    let result;
    try { result = { ok: sessionLaunch(process.argv[1]) }; } catch (err) { result = { error: err.message }; }
    process.stdout.write(JSON.stringify(result));
  `;
  const run = spawnSync(process.execPath, ['-e', script, prompt], {
    env: { ...process.env, PROJECT_NAME: 'runtime-launch', NODE_PATH: GLOBAL_MODULES }, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

function runtimeLaunch(prompt) {
  try { return { ok: sessionLaunch(prompt, TABLE) }; } catch (err) { return { error: err.message }; }
}

test('REQ-06: every block the subscriber reads launches the same session here, and every block it refuses is refused with the same message', () => {
  const prompts = [
    block(),
    block([], { tools: TOOLS.slice(0, 1) }),
    block(['Max steps: 12']),
    block([], { skills: [] }),
    'no block at all',
    block(['Model: model-two']),
    block(['Max steps: 0']),
    block(['Unknown: x']),
    ['## DISPATCH', 'Agent id: backend-agent', 'Model: model-one', 'Tools: ', 'Skills: '].join('\n'),
  ];
  for (const prompt of prompts) {
    const ours = runtimeLaunch(prompt);
    const theirs = subscriberLaunch(prompt);
    if (theirs.error) {
      assert.deepEqual(ours, theirs, prompt);
      continue;
    }
    const { maxSessionTurns, pin, ...shared } = ours.ok;
    assert.deepEqual(shared, theirs.ok, prompt);
    assert.equal(maxSessionTurns, null);
    assert.equal(pin, null);
  }
});

test('REQ-08: Max session turns and Pin are read from the block and become no harness argument', () => {
  const plain = sessionLaunch(block(), TABLE);
  const launch = sessionLaunch(block(['Max session turns: 3', 'Pin: 0123abcd']), TABLE);
  assert.equal(launch.maxSessionTurns, 3);
  assert.equal(launch.pin, '0123abcd');
  assert.deepEqual(launch.args, plain.args);
  assert.equal(launch.prompt, 'the prompt');
});

test('REQ-08: a block that carries Max session turns twice, or Pin twice, is refused', () => {
  assert.throws(() => sessionLaunch(block(['Max session turns: 1', 'Max session turns: 2']), TABLE),
    /malformed ## DISPATCH line: "Max session turns: 2"/);
  assert.throws(() => sessionLaunch(block(['Pin: abc', 'Pin: def']), TABLE), /malformed ## DISPATCH line: "Pin: def"/);
});

test('REQ-08: Max session turns is a positive count', () => {
  for (const value of ['0', '-1', 'two', '1.5', '']) {
    assert.throws(() => sessionLaunch(block([`Max session turns: ${value}`]), TABLE), /malformed ## DISPATCH/, value);
  }
});

test('REQ-06: the session command runs the harness directly, or through the PM Agents launcher as the agent\'s user', () => {
  const launch = sessionLaunch(block(), TABLE);
  const direct = sessionCommand(launch, '');
  assert.deepEqual(direct.args, launch.args);
  const viaLauncher = sessionCommand(launch, '/usr/local/bin/session');
  assert.equal(viaLauncher.file, 'sudo');
  assert.deepEqual(viaLauncher.args, ['-n', '-u', 'backend-agent', '--', '/usr/local/bin/session', direct.file, ...launch.args]);
});

test('extractPrompt joins a message\'s text parts, and answers null without one', () => {
  assert.equal(extractPrompt({ parts: [{ kind: 'text', text: 'a' }, { kind: 'data', data: {} }, { kind: 'text', text: 'b' }] }), 'a\n\nb');
  assert.equal(extractPrompt({ parts: [{ kind: 'data', data: {} }] }), null);
});
