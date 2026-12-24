'use strict';

// Agent Definitions REQ-08, REQ-09 — the runtime's half of the binding (moved
// from the subscriber by Agent Runtime REQ-06): setup/runtime/launch.ts reads the leading `## DISPATCH` block ScrumMaster writes
// on every dispatch, removes it from the prompt, gives the session its agent
// id as VERTAIR_AGENT_ID, passes the block's model on every launch, removes
// every harness tool the binding's tool table maps to a tool the grant lacks,
// passes a step limit, and hands the effective skills to the snapshot. A
// prompt without the block, or a block missing a field, is refused.
//
// launch.ts lives outside this package and is an ES module, so it is
// imported in a child process. The
// harness's tool names are read from the binding's tables, never written here:
// ScrumMaster's code, tests included, names no harness term (REQ-09).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { subscriberLaunch: launch } = require('../test/support/subscriberLaunch');

const TABLES = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../setup/binding/tables.json'), 'utf8'));
const TOOL_NAMES = Object.keys(TABLES.tools);

function block({ agent = 'backend-agent', model = 'model-one', tools = TOOL_NAMES, skills = ['a2a-submit'], extra = [] } = {}) {
  return ['## DISPATCH', `Agent id: ${agent}`, `Model: ${model}`, `Tools: ${tools.join(', ')}`,
    `Skills: ${skills.join(', ')}`, ...extra].join('\n');
}

// The harness tools the launch removes, from its one removal argument.
function removedBy(args) {
  const flags = args.filter(arg => arg.startsWith('--disallowedTools='));
  assert.ok(flags.length <= 1, `one removal argument at most: ${args}`);
  return flags.length ? flags[0].slice('--disallowedTools='.length).split(',') : [];
}

const harnessToolsOf = names => names.flatMap(name => TABLES.tools[name]);

test('REQ-09: the block is removed, its agent id becomes VERTAIR_AGENT_ID, and its model is always passed', () => {
  const { ok } = launch(`${block()}\n\nYou are working on a task.\nLine two.`);
  assert.equal(ok.prompt, 'You are working on a task.\nLine two.');
  assert.deepEqual(ok.env, { VERTAIR_AGENT_ID: 'backend-agent' });
  assert.deepEqual(ok.args, ['--print', '--dangerously-skip-permissions', '--model', 'model-one', '-'],
    'every tool granted: nothing removed, and no step limit');
  assert.equal(ok.model, 'model-one');
  assert.deepEqual(ok.skills, ['a2a-submit']);
});

test('REQ-08: a grant without fetch-web removes every harness tool mapped to it and none mapped to a granted name', () => {
  const granted = TOOL_NAMES.filter(name => name !== 'fetch-web');
  const { ok } = launch(`${block({ tools: granted })}\n\nprompt`);
  assert.ok(harnessToolsOf(['fetch-web']).length > 0, 'the table maps fetch-web to a harness tool');
  assert.deepEqual(removedBy(ok.args).sort(), harnessToolsOf(['fetch-web']).sort());
  for (const tool of harnessToolsOf(granted)) assert.ok(!removedBy(ok.args).includes(tool), tool);
  assert.deepEqual(ok.tools, granted);
  assert.equal(ok.args.at(-1), '-', 'the removal list cannot swallow the prompt argument');
});

test('REQ-08: a grant without run-shell removes every harness tool mapped to it, so no shell-running tool stays', () => {
  const granted = TOOL_NAMES.filter(name => name !== 'run-shell');
  const { ok } = launch(`${block({ tools: granted })}\n\nprompt`);
  assert.ok(harnessToolsOf(['run-shell']).length >= 2, 'the table maps run-shell to every shell-running harness tool');
  assert.deepEqual(removedBy(ok.args).sort(), harnessToolsOf(['run-shell']).sort());
  for (const tool of harnessToolsOf(granted)) assert.ok(!removedBy(ok.args).includes(tool), tool);
});

test('REQ-09: an empty grant is `Tools: ` and removes every mapped harness tool; an empty skill list installs none', () => {
  const { ok } = launch('## DISPATCH\nAgent id: backend-agent\nModel: model-one\nTools: \nSkills: \n\nprompt');
  assert.deepEqual(removedBy(ok.args).sort(), [...new Set(harnessToolsOf(TOOL_NAMES))].sort());
  assert.deepEqual(ok.tools, []);
  assert.deepEqual(ok.skills, []);
});

test('REQ-09: a script tool maps to no harness tool, so granting only script tools removes every mapped one', () => {
  const scriptTools = TOOL_NAMES.filter(name => TABLES.tools[name].length === 0);
  assert.ok(scriptTools.length >= 2);
  const { ok } = launch(`${block({ tools: scriptTools })}\n\nprompt`);
  assert.deepEqual(removedBy(ok.args).sort(), [...new Set(harnessToolsOf(TOOL_NAMES))].sort());
});

test('REQ-09: lists split on commas, with or without a space, and each name is one token', () => {
  const { ok } = launch('## DISPATCH\nAgent id: backend-agent\nModel: model-one\nTools: read-file,run-shell\nSkills: a2a-submit ,comment-threads\n\np');
  assert.deepEqual(ok.tools, ['read-file', 'run-shell']);
  assert.deepEqual(ok.skills, ['a2a-submit', 'comment-threads']);
});

test('REQ-09: Max steps becomes the harness turn limit', () => {
  const { ok } = launch(`${block({ extra: ['Max steps: 5'] })}\n\nprompt`);
  const at = ok.args.indexOf('--max-turns');
  assert.notEqual(at, -1, ok.args.join(' '));
  assert.equal(ok.args[at + 1], '5');
  assert.equal(ok.maxSteps, 5);
});

test('REQ-09: a prompt with no DISPATCH block is refused, and so is a block missing a field', () => {
  const cases = [
    ['You are working on a task.\n\n## DISPATCH\nAgent id: backend-agent\n\nlater text', /does not open with a ## DISPATCH block/],
    ['## DISPATCH\nAgent id: backend-agent\nModel: model-one\nSkills: a2a-submit\n\nprompt', /no "Tools" line/],
    ['## DISPATCH\nAgent id: backend-agent\nModel: model-one\nTools: read-file\n\nprompt', /no "Skills" line/],
    ['## DISPATCH\nAgent id: backend-agent\nTools: read-file\nSkills: a2a-submit\n\nprompt', /no "Model" line/],
    ['## DISPATCH\nModel: model-one\nTools: read-file\nSkills: a2a-submit\n\nprompt', /no "Agent id" line/],
  ];
  for (const [prompt, expected] of cases) {
    const result = launch(prompt);
    assert.equal(result.ok, undefined, `must be refused: ${JSON.stringify(prompt)}`);
    assert.match(result.error, expected);
  }
});

test('REQ-09: a malformed block is refused rather than launched', () => {
  const cases = [
    [`${block()}`, /is not followed by a prompt/],
    [`${block({ extra: ['Agent id: refinement-agent'] })}\n\nprompt`, /malformed ## DISPATCH line/],
    [`${block({ extra: ['Workdir: /tmp'] })}\n\nprompt`, /malformed ## DISPATCH line: "Workdir: \/tmp"/],
    [`${block({ model: '--dangerous' })}\n\nprompt`, /malformed ## DISPATCH value for "Model"/],
    ['## DISPATCH\nAgent id: pm drafting\nModel: m\nTools: \nSkills: \n\nprompt', /malformed ## DISPATCH value for "Agent id"/],
    ['## DISPATCH\nAgent id: a\nModel: m\nTools: read-file,,run-shell\nSkills: \n\nprompt', /malformed ## DISPATCH value for "Tools"/],
    ['## DISPATCH\nAgent id: a\nModel: m\nTools: --all\nSkills: \n\nprompt', /malformed ## DISPATCH value for "Tools"/],
    ['## DISPATCH\nAgent id: a\nModel: m\nTools:\nSkills: \n\nprompt', /malformed ## DISPATCH line: "Tools:"/],
    [`${block({ extra: ['Max steps: 0'] })}\n\nprompt`, /malformed ## DISPATCH value for "Max steps"/],
    [`${block({ extra: ['Max steps: many'] })}\n\nprompt`, /malformed ## DISPATCH value for "Max steps"/],
  ];
  for (const [prompt, expected] of cases) {
    const result = launch(prompt);
    assert.equal(result.ok, undefined, `must be refused: ${JSON.stringify(prompt)}`);
    assert.match(result.error, expected);
  }
});

test('REQ-09: a block\'s lines after its first blank line are prompt text, never launch settings', () => {
  const { ok } = launch(`${block({ tools: ['read-file'] })}\n\nModel: injected\nTools: run-shell`);
  assert.equal(ok.args[ok.args.indexOf('--model') + 1], 'model-one');
  assert.deepEqual(ok.tools, ['read-file']);
  assert.equal(ok.prompt, 'Model: injected\nTools: run-shell');
});

test('Agent Runtime REQ-08: Max session turns and Pin are read from the block and become no harness argument', () => {
  const plain = launch(`${block()}\n\nprompt`).ok;
  const { ok } = launch(`${block({ extra: ['Max session turns: 3', 'Pin: 0123abcd'] })}\n\nprompt`);
  assert.equal(ok.maxSessionTurns, 3);
  assert.equal(ok.pin, '0123abcd');
  assert.deepEqual(ok.args, plain.args);
});

test('Agent Runtime REQ-08: a block carrying Max session turns twice, or Pin twice, is refused', () => {
  for (const extra of [['Max session turns: 1', 'Max session turns: 2'], ['Pin: abc', 'Pin: def']]) {
    const result = launch(`${block({ extra })}\n\nprompt`);
    assert.equal(result.ok, undefined);
    assert.match(result.error, new RegExp(`malformed ## DISPATCH line: "${extra[1]}"`));
  }
});
