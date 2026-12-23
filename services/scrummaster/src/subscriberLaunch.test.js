'use strict';

// PM Agents REQ-20, REQ-21 — the subscriber's half of the session's identity
// and model: setup/subscriber.js reads the leading `## DISPATCH` block
// prompt.js writes for a PM Agent task, removes it from the prompt, gives the
// session its agent id as VERTAIR_AGENT_ID, and passes the model argument only
// when a model is named. A prompt without the block launches exactly as before.
//
// subscriber.js lives outside this package and reads PROJECT_NAME at load, so
// it is loaded in a child process with this package's node_modules.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SUBSCRIBER_PATH = path.join(__dirname, '../../../setup/subscriber.js');

function launch(prompt) {
  const script = `
    const { sessionLaunch } = require(${JSON.stringify(SUBSCRIBER_PATH)});
    let result;
    try { result = { ok: sessionLaunch(process.argv[1]) }; } catch (err) { result = { error: err.message }; }
    process.stdout.write(JSON.stringify(result));
  `;
  const run = spawnSync(process.execPath, ['-e', script, prompt], {
    env: { ...process.env, PROJECT_NAME: 'pm-world', NODE_PATH: path.join(__dirname, '../node_modules') },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

const BASE_ARGS = ['--print', '--dangerously-skip-permissions'];

test('REQ-20: a prompt with no DISPATCH block launches unchanged, with no agent id and no model argument', () => {
  const prompt = 'You are working on a task.\n\n## DISPATCH\nAgent id: pm-drafting-agent\n\nlater text';
  const { ok } = launch(prompt);
  assert.deepEqual(ok, { prompt, args: [...BASE_ARGS, '-'], env: {}, agentId: null, model: null });
});

test('REQ-20: the block is removed from the prompt and its agent id becomes VERTAIR_AGENT_ID', () => {
  const { ok } = launch('## DISPATCH\nAgent id: pm-drafting-agent\n\nYou are working on a task.\nLine two.');
  assert.equal(ok.prompt, 'You are working on a task.\nLine two.');
  assert.deepEqual(ok.env, { VERTAIR_AGENT_ID: 'pm-drafting-agent' });
  assert.deepEqual(ok.args, [...BASE_ARGS, '-'], 'no model named: the deployment\'s default');
});

test('REQ-21: a named model becomes the harness\'s model argument', () => {
  const { ok } = launch('## DISPATCH\nAgent id: pm-adjudicating-agent\nModel: model-six\n\nprompt');
  assert.deepEqual(ok.args, [...BASE_ARGS, '--model', 'model-six', '-']);
  assert.equal(ok.model, 'model-six');
  assert.equal(ok.env.VERTAIR_AGENT_ID, 'pm-adjudicating-agent');
});

test('REQ-20: a malformed block is refused rather than launched', () => {
  const cases = [
    ['## DISPATCH\nModel: model-six\n\nprompt', /names no agent id/],
    ['## DISPATCH\nAgent id: pm-drafting-agent', /is not followed by a prompt/],
    ['## DISPATCH\nAgent id: pm-drafting-agent\nAgent id: refinement-agent\n\nprompt', /malformed ## DISPATCH line/],
    ['## DISPATCH\nAgent id: pm-drafting-agent\nWorkdir: /tmp\n\nprompt', /malformed ## DISPATCH line: "Workdir: \/tmp"/],
    ['## DISPATCH\nAgent id: pm-drafting-agent\nModel: --dangerous\n\nprompt', /malformed ## DISPATCH value for "Model"/],
    ['## DISPATCH\nAgent id: pm drafting\n\nprompt', /malformed ## DISPATCH value for "Agent id"/],
  ];
  for (const [prompt, expected] of cases) {
    const result = launch(prompt);
    assert.equal(result.ok, undefined, `must be refused: ${JSON.stringify(prompt)}`);
    assert.match(result.error, expected);
  }
});

test('REQ-20: a block\'s lines after its first blank line are prompt text, never launch settings', () => {
  const { ok } = launch('## DISPATCH\nAgent id: pm-drafting-agent\n\nModel: injected\nAgent id: refinement-agent');
  assert.deepEqual(ok.args, [...BASE_ARGS, '-']);
  assert.equal(ok.env.VERTAIR_AGENT_ID, 'pm-drafting-agent');
  assert.equal(ok.prompt, 'Model: injected\nAgent id: refinement-agent');
});
