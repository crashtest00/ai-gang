'use strict';

// Agent Definitions REQ-06 to REQ-12 and Agent Discovery REQ-07, through the
// real dispatch path: dispatchConsumer.maybeDispatch (and the rework, cleared
// block and pipeline-retry paths) -> prepareDispatch -> dispatchResolver ->
// prompt.js -> the real handlers.dispatchTask -> streams.publish, which is
// where a message would reach an agent stream. Only the edges are stubbed:
// Core's reads and command stream (canonicalWorkItems), and Redis. The agents
// are a test module's, standing in for the migrated agents (each REQ's
// Acceptance: "in this feature's track a test-module agent stands in").

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { useAgentDocs, writeTables, FIXTURE_TABLES, SETUP } = require('../test/support/agentDocs');
const { subscriberLaunch } = require('../test/support/subscriberLaunch');
const { tempRoot, standardAgent, nonStandardAgent, writeModule, writeProjects, skillText } = require('../test/support/testModules');

// ---------------------------------------------------------------------------
// The test module, the agent-docs root and the projects, written before the
// registry loads.
// ---------------------------------------------------------------------------

const ALL_TOOLS = Object.keys(FIXTURE_TABLES.tools);
const MODULES = tempRoot();

// Every property the 0.2.0 types in the core module's define.ts declare, by
// the interface that declares it: the build reads them rather than copying
// them, so a re-pin that adds a property adds a case here (REQ-09).
const DEFINE_TS = fs.readFileSync(path.join(SETUP, 'modules', 'core', 'define.ts'), 'utf8');
function declaredProperties(interfaceName) {
  const match = new RegExp(`export interface ${interfaceName}(?:<[^>]*>)? \\{([\\s\\S]*?)\\n\\}`).exec(DEFINE_TS);
  assert.ok(match, `define.ts declares no interface ${interfaceName}`);
  return [...match[1].matchAll(/^\s+(\w+)\??:/gm)].map(m => m[1]);
}

// REQ-09's list of accepted properties, as the specification states it.
const SPEC_ACCEPTED = {
  AgentDefinition: ['name', 'title', 'description', 'sideA', 'sideB', 'hooks', 'maxSessionTurns'],
  PromptSide: ['prompt', 'label', 'stopOnResponse', 'maxSteps', 'subagents'],
  HandlerSide: ['handler', 'label', 'subagents'],
  HumanSide: ['human', 'label'],
  PromptDefinition: ['name', 'toolDescription', 'prompt', 'model', 'tools', 'hooks', 'instructions', 'skills'],
};
const DUMMY = { maxSessionTurns: 3, icon: 'i', primary: true, exposeAsTool: true, toolDescription: 't', env: { A: 'b' },
  parentHooks: [{ hook: 'h', reason: 'r' }], subagents: [], stopTool: 'done', stopToolResponseProperty: 'p',
  sessionStop: { name: 'stop' }, sessionFail: { name: 'fail' }, sessionStatus: { name: 'status' }, includeChat: true,
  includePastTools: true, parallelToolCalls: true, toolChoice: 'auto', requiredSchema: {}, variables: [], reasoning: {},
  recentImageThreshold: 2, handler: 'h' };
const unaccepted = {
  agent: declaredProperties('AgentDefinition').filter(p => !SPEC_ACCEPTED.AgentDefinition.includes(p)),
  side: declaredProperties('PromptSide').filter(p => !SPEC_ACCEPTED.PromptSide.includes(p)),
  handlerSide: declaredProperties('HandlerSide').filter(p => !SPEC_ACCEPTED.HumanSide.includes(p)),
  prompt: declaredProperties('PromptDefinition').filter(p => !SPEC_ACCEPTED.PromptDefinition.includes(p)),
};
const propertyAgents = [
  ...unaccepted.agent.map(p => ({ term: p, agent: standardAgent(`agent-${p.toLowerCase()}-agent`, { agent: { [p]: DUMMY[p] } }) })),
  ...unaccepted.side.map(p => ({ term: p, agent: standardAgent(`side-${p.toLowerCase()}-agent`, { side: { [p]: DUMMY[p] } }) })),
  ...unaccepted.handlerSide.map(p => {
    const a = standardAgent(`handler-${p.toLowerCase()}-agent`);
    a.definition.sideB = { human: true, [p]: DUMMY[p] };
    return { term: p, agent: a };
  }),
  ...unaccepted.prompt.map(p => ({ term: p, agent: standardAgent(`prompt-${p.toLowerCase()}-agent`, { prompt: { [p]: DUMMY[p] } }) })),
];

// Agent Runtime (v10.1) REQ-06 and REQ-08: handler working sides, subagent
// relationships, a session's turn cap, and the tools an installed module
// declares. A handler side names no prompt; its manifest entry names the
// prompt it runs (coordinator decision C11).
function handlerAgent(id, { handler = 'harness_turn', side = {}, entry = {}, ...options } = {}) {
  const a = standardAgent(id, { ...options, entry: { prompt: options.profile ? `test-engineer.${options.profile}` : id, ...entry } });
  a.definition.sideA = { handler, ...side };
  return a;
}
const relationship = (over = {}) => ({ agent: 'child-agent', maxInstances: 1, ...over });
function runtimeAgents() {
  // The prompt plain-agent's working side names, run here by a handler side.
  const migrated = handlerAgent('handler-agent', { profile: 'p1' });
  delete migrated.prompt;
  const noPrompt = handlerAgent('noprompt-agent');
  delete noPrompt.entry.prompt;
  return [
    migrated,
    handlerAgent('turns-handler-agent', { agent: { maxSessionTurns: 1 } }),
    noPrompt,
    handlerAgent('badprompt-agent', { entry: { prompt: 'not-exported' } }),
    handlerAgent('ghosthandler-agent', { handler: 'ghost_turn' }),
    handlerAgent('foreignhandler-agent', { handler: 'other_turn' }),
    handlerAgent('handlerstop-agent', { side: { stopOnResponse: true } }),
    handlerAgent('handlersteps-agent', { side: { maxSteps: 3 } }),
    handlerAgent('handlerstoptool-agent', { side: { stopTool: 'done' } }),
    handlerAgent('handlerfn-agent', { prompt: { tools: ['read-file', 'add-numbers'] } }),
    handlerAgent('handlersub-agent', { side: { subagents: [relationship()] } }),
    standardAgent('turns-agent', { agent: { maxSessionTurns: 2 } }),
    standardAgent('zeroturns-agent', { agent: { maxSessionTurns: 0 } }),
    nonStandardAgent('nsturns-agent', { maxSessionTurns: 1 }),
    standardAgent('child-agent'),
    standardAgent('handoff-target-agent', { profile: 'handoff', agent: { exposeAsTool: true } }),
    standardAgent('promptsub-agent', { side: { subagents: [relationship()] }, prompt: { tools: ['read-file', 'add-numbers'] } }),
    standardAgent('prompttool-agent', { prompt: { tools: ['read-file', 'child-agent'] } }),
    standardAgent('handofftool-agent', { prompt: { tools: ['read-file', 'handoff-target-agent'] } }),
    standardAgent('hiddensub-agent', { side: { subagents: [relationship({ hidden: true })] } }),
    standardAgent('explicitsub-agent', { side: { subagents: [relationship({ parentCommunication: 'explicit' })] } }),
    standardAgent('hookedsub-agent', { side: { subagents: [relationship({ hooks: ['on-child'] })] } }),
    standardAgent('blockingsub-agent', { side: { subagents: [relationship({ blocking: true })] } }),
    standardAgent('ghostsub-agent', { side: { subagents: [relationship({ agent: 'ghost-agent' })] } }),
  ];
}

const AGENTS = [
  standardAgent('plain-agent', { profile: 'p1', prompt: { tools: ['read-file', 'a2a-submit', 'run-shell'], skills: ['a2a-submit', 'plainskill'] } }),
  standardAgent('twice-agent', { prompt: { skills: ['a2a-submit', 'plainskill', 'a2a-submit'] } }),
  standardAgent('steps-agent', { side: { maxSteps: 5 } }),
  standardAgent('fetcher-agent', { prompt: { tools: ['read-file', 'fetch-web'] } }),
  standardAgent('fetchskill-agent', { prompt: { tools: ['read-file'], skills: ['a2a-submit', 'fetcher'] } }),
  standardAgent('ghostskill-agent', { prompt: { skills: ['a2a-submit', 'no-such-skill'] } }),
  standardAgent('dupskill-agent', { prompt: { skills: ['comment-threads'] } }),
  standardAgent('stoptool-agent', { side: { stopTool: 'done' } }),
  standardAgent('hook-agent', { agent: { hooks: ['before-run'] } }),
  standardAgent('prompthook-agent', { prompt: { hooks: ['before-run'] } }),
  standardAgent('sessionstop-agent', { side: { sessionStop: { name: 'stop' } } }),
  standardAgent('sessionfail-agent', { side: { sessionFail: { name: 'fail' } } }),
  standardAgent('extra-agent', { prompt: { extra: 1 } }),
  standardAgent('teleport-agent', { prompt: { tools: ['read-file', 'teleport'] } }),
  standardAgent('subprompt-agent', { prompt: { tools: [{ name: 'read-file', subprompt: true }] } }),
  standardAgent('stopfalse-agent', { side: { stopOnResponse: false } }),
  standardAgent('teleskill-agent', { prompt: { skills: ['a2a-submit', 'teleskill'] } }),
  standardAgent('mystery-model-agent', { prompt: { model: 'mystery' } }),
  standardAgent('script-agent', { prompt: { tools: ['a2a-submit', 'run-shell'], skills: [] } }),
  standardAgent('neither-agent', { prompt: { tools: ['read-file'], skills: [] } }),
  nonStandardAgent('ns-agent'),
  ...propertyAgents.map(p => p.agent),
  ...runtimeAgents(),
];
const AGENT_IDS = [...AGENTS.map(a => a.id), 'ghost-agent'];

writeModule(MODULES, 'testmod', {
  agents: AGENTS,
  skills: {
    plainskill: skillText('plainskill'),
    fetcher: skillText('fetcher', 'fetch-web'),
    teleskill: skillText('teleskill', 'teleport'),
    // A module skill with a commons skill's name.
    'comment-threads': skillText('comment-threads'),
  },
});
// A directory under a module's skills/ with no SKILL.md is not a skill, and a
// directory under modules/ with no package.json is not a module, so neither
// adds to the approved set: the subscriber's snapshot applies the same rules.
// The test module's handlers record and its one function tool (REQ-06,
// REQ-07). No defineTool exists in the core module, so the test module
// declares its own tool object; a handler is a defineHandler object.
fs.appendFileSync(path.join(MODULES, 'testmod', 'definitions.js'), [
  'exports.handlers = { harness_turn: { description: "One harness turn.", execute: async () => {} } };',
  'exports.tools = { "add-numbers": { description: "Adds two numbers.", execute: async (_state, args) => ({ status: "success", result: args.a + args.b }) } };',
  '',
].join('\n'));
// Another module, which alone defines the handler `other_turn`.
writeModule(MODULES, 'othermod', { agents: [standardAgent('other-agent')] });
fs.appendFileSync(path.join(MODULES, 'othermod', 'definitions.js'),
  'exports.handlers = { other_turn: { description: "Another module\'s handler.", execute: async () => {} } };\n');
fs.mkdirSync(path.join(MODULES, 'testmod', 'skills', 'bareskill'), { recursive: true });
fs.writeFileSync(path.join(MODULES, 'testmod', 'skills', 'bareskill', 'notes.md'), 'Not a skill: no SKILL.md.\n');
fs.mkdirSync(path.join(MODULES, 'loose', 'skills', 'looseskill'), { recursive: true });
fs.writeFileSync(path.join(MODULES, 'loose', 'skills', 'looseskill', 'SKILL.md'), skillText('looseskill'));
// The accepted-property list ScrumMaster reads is the core module's, found
// under this modules directory: install the real one.
fs.symlinkSync(path.join(SETUP, 'modules', 'core'), path.join(MODULES, 'core'));
const AGENT_DOCS = useAgentDocs({ modules: MODULES });
const CONFIG = tempRoot('scrummaster-projects-');
process.env.PROJECTS_CONFIG_PATH = writeProjects(CONFIG, [
  { name: 'open', agents: AGENT_IDS },
  { name: 'no-fetch', agents: AGENT_IDS, tools: ALL_TOOLS.filter(t => t !== 'fetch-web') },
  { name: 'no-shell', agents: AGENT_IDS, tools: ALL_TOOLS.filter(t => t !== 'run-shell') },
  { name: 'nothing', agents: AGENT_IDS, tools: [] },
]);
process.env.MEMORY_API_URL = '';

const redis = require('./redis');
const streams = require('./streams');
const canonicalWorkItems = require('./canonicalWorkItems');
const taskStore = require('./a2a/taskStore');
const handlers = require('./handlers');
const {
  maybeDispatch,
  maybeRedispatchForRework,
  handleBlockedClearedSideEffect,
} = require('./dispatchConsumer');
const { _handlePipelineRetry: handlePipelineRetry } = require('./gateway');

test.after(() => {
  fs.rmSync(MODULES, { recursive: true, force: true });
  fs.rmSync(AGENT_DOCS, { recursive: true, force: true });
  fs.rmSync(CONFIG, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------

function item(id, agentId, { project = 'open', description = '', status = 'ready', history, ...over } = {}) {
  return {
    id, project, type: 'task', status, external_key: null, parent_id: null,
    display_name: `Work for ${id}`, description, comments: [], links: [],
    assignee_agent_id: agentId, assignee_user: null,
    history: history || [{ id: `h-${id}`, field: 'status', old_value: 'proposed', new_value: 'ready' }],
    ...over,
  };
}

function fakeRedisClient() {
  const keys = new Map();
  return {
    async set(key, value, opts = {}) {
      if (opts.NX && keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    },
    async get(key) { return keys.has(key) ? keys.get(key) : null; },
  };
}

// Stubs Core and Redis for one test. `archive(taskId)` answers Core's A2A
// archive read; by default every dispatch message this test sent is archived,
// as Core's archive group would archive it.
function harness(t, items, { archive } = {}) {
  taskStore._reset();
  const fakeRedis = fakeRedisClient();
  const once = new Set();
  t.mock.method(redis, 'getClient', () => fakeRedis);
  t.mock.method(redis, 'acquireOnce', async key => { if (once.has(key)) return false; once.add(key); return true; });
  t.mock.method(redis, 'releaseOnce', async key => { once.delete(key); });
  const out = { dispatched: [], comments: [], commands: [], archiveReads: 0 };
  t.mock.method(canonicalWorkItems, 'getWorkItem', async id => (items[id] ? structuredClone(items[id]) : null));
  t.mock.method(canonicalWorkItems, 'getMode', async () => ({ mode: 'local', jiraProjectKey: null }));
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    out.commands.push({ project, payload });
    if (payload.command === 'appendComment') out.comments.push(payload);
  });
  t.mock.method(canonicalWorkItems, 'getA2ATask', async taskId => {
    out.archiveReads += 1;
    if (archive) return archive(taskId);
    const messages = out.dispatched.filter(d => d.taskId === taskId).map(d => ({ metadata: d.metadata }));
    return messages.length ? { taskId, messages } : null;
  });
  t.mock.method(streams, 'publish', async (_client, stream, envelope) => {
    const message = envelope.payload;
    out.dispatched.push({ stream, taskId: message.taskId, prompt: message.parts[0].text, metadata: message.metadata || {} });
    return { deduped: false };
  });
  t.mock.method(handlers, 'findBlockedMarker', async () => null);
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  return out;
}

const readyEvent = id => ({ messageId: `env-${id}`, payload: { eventType: 'work_item.created', workItemId: id } });
const block = prompt => prompt.slice(0, prompt.indexOf('\n\n'));
const fields = prompt => Object.fromEntries(block(prompt).split('\n').slice(1).map(line => {
  const at = line.indexOf(': ');
  return [line.slice(0, at), line.slice(at + 2)];
}));
const HEX64 = /^[0-9a-f]{64}$/;

async function dispatchOne(t, agentId, options = {}) {
  const { archive, ...itemOptions } = options;
  const items = { 'wi-1': item('wi-1', agentId, itemOptions) };
  const out = harness(t, items, { archive });
  await maybeDispatch('wi-1', readyEvent('wi-1'));
  return out;
}

// One refused dispatch: one not-dispatched comment naming the agent and every
// one of `named`, nothing on any stream, and a redelivery of the same event
// sends the same comment key, which Core posts once.
async function assertRefused(t, agentId, named, options = {}) {
  const items = { 'wi-1': item('wi-1', agentId, options) };
  const out = harness(t, items);
  await maybeDispatch('wi-1', readyEvent('wi-1'));
  assert.equal(out.dispatched.length, 0, `${agentId}: nothing reaches any agent stream`);
  assert.equal(out.comments.length, 1, `${agentId}: one comment`);
  const comment = out.comments[0];
  assert.match(comment.body, new RegExp(`^\\[system\\] Not dispatched to ${agentId}: `));
  for (const term of named) assert.ok(comment.body.includes(term), `${agentId}: the comment names ${term}: ${comment.body}`);
  assert.equal(comment.sourceMessageId, 'ready:wi-1:h-wi-1:pm-not-dispatched');
  assert.ok(!out.commands.some(c => c.payload.command === 'transitionStatus'), 'its status is left as it is');
  await maybeDispatch('wi-1', readyEvent('wi-1'));
  assert.equal(out.comments.length, 2);
  assert.equal(out.comments[1].sourceMessageId, comment.sourceMessageId, 'a redelivery repeats the key, so Core adds no second comment');
  assert.equal(out.dispatched.length, 0);
  return comment;
}

// ---------------------------------------------------------------------------
// REQ-06 — effective skills
// ---------------------------------------------------------------------------

test('REQ-06: a profile listing a2a-submit twice and a skill that exists dispatches each skill once, in order', async (t) => {
  const out = await dispatchOne(t, 'twice-agent');
  assert.equal(out.dispatched.length, 1);
  assert.equal(fields(out.dispatched[0].prompt).Skills, 'a2a-submit,plainskill');
  assert.deepEqual(out.dispatched[0].metadata.effectiveConfiguration.skills, ['a2a-submit', 'plainskill']);
});

test("REQ-06: the description's first Skills: line adds its skills after the definition's", async (t) => {
  const out = await dispatchOne(t, 'twice-agent', { description: 'Do the work.\nSkills: fetcher, plainskill\nSkills: comment-threads' });
  assert.equal(out.dispatched.length, 1);
  assert.equal(fields(out.dispatched[0].prompt).Skills, 'a2a-submit,plainskill,fetcher');
});

test('REQ-06: a Skills: line naming a skill that does not exist refuses the dispatch, naming the skill', async (t) => {
  await assertRefused(t, 'twice-agent', ['"no-such-skill"', 'approved set'], { description: 'Skills: no-such-skill' });
});

test('REQ-06: a skill directory with no SKILL.md is not in the approved set, so the dispatch is refused, naming it', async (t) => {
  await assertRefused(t, 'twice-agent', ['"bareskill"', 'approved set'], { description: 'Skills: bareskill' });
});

test('REQ-06: a skill under a directory with no package.json is not in the approved set, so the dispatch is refused, naming it', async (t) => {
  await assertRefused(t, 'twice-agent', ['"looseskill"', 'approved set'], { description: 'Skills: looseskill' });
});

test('REQ-06: a profile naming a skill that does not exist refuses the dispatch, naming the skill', async (t) => {
  await assertRefused(t, 'ghostskill-agent', ['"no-such-skill"']);
});

test('REQ-06: a module skill with a commons skill\'s name refuses a task that resolves it, naming both paths; others dispatch', async (t) => {
  const comment = await assertRefused(t, 'dupskill-agent', [
    '"comment-threads"',
    path.join(AGENT_DOCS, 'commons', 'skills', 'comment-threads'),
    path.join(AGENT_DOCS, 'modules', 'testmod', 'skills', 'comment-threads'),
  ]);
  assert.match(comment.body, /offered by two directories/);
  const out = await dispatchOne(t, 'plain-agent');
  assert.equal(out.dispatched.length, 1, 'a task whose effective skills omit that name is dispatched');
});

// ---------------------------------------------------------------------------
// REQ-07 — the effective configuration and its versions, recorded
// ---------------------------------------------------------------------------

test('REQ-07: the dispatch message records the effective configuration, with a 64-hex version for each part', async (t) => {
  const out = await dispatchOne(t, 'plain-agent');
  const record = out.dispatched[0].metadata.effectiveConfiguration;
  const definitionBytes = fs.readFileSync(path.join(MODULES, 'testmod', 'definitions.js'));
  assert.deepEqual(record, {
    agentId: 'plain-agent',
    definition: 'test-engineer',
    profile: 'p1',
    model: { reference: 'standard', harnessModel: 'fixture-model-1' },
    skills: ['a2a-submit', 'plainskill'],
    tools: { requested: ['read-file', 'a2a-submit', 'run-shell'], granted: ['read-file', 'a2a-submit', 'run-shell'] },
    stopRules: { stopOnResponse: true },
    versions: record.versions,
  });
  assert.deepEqual(Object.keys(record.versions), [
    'definition testmod/definitions.js',
    'instructions testmod/instructions/plain-agent.md',
    'skill a2a-submit',
    'skill plainskill',
  ]);
  for (const version of Object.values(record.versions)) assert.match(version, HEX64);
  assert.equal(record.versions['definition testmod/definitions.js'], crypto.createHash('sha256').update(definitionBytes).digest('hex'));
  assert.equal(out.archiveReads, 1, "the Task's previous record is read before sending");
  assert.equal(out.comments.length, 0, 'a first dispatch has nothing to compare and posts no comment');
});

test('REQ-07: a changed skill changes only its version, and the redispatch names it once with both versions', async (t) => {
  const skillFile = path.join(MODULES, 'testmod', 'skills', 'plainskill', 'SKILL.md');
  const original = fs.readFileSync(skillFile, 'utf8');
  t.after(() => fs.writeFileSync(skillFile, original));
  const items = {
    'wi-1': item('wi-1', 'plain-agent'),
    'wi-2': item('wi-2', 'plain-agent', { history: [{ id: 'h-wi-2', field: 'status', old_value: 'proposed', new_value: 'ready' }] }),
  };
  const out = harness(t, items);
  await maybeDispatch('wi-1', readyEvent('wi-1'));
  const first = out.dispatched[0].metadata.effectiveConfiguration.versions;

  fs.writeFileSync(skillFile, `${original}x`);
  await maybeDispatch('wi-2', readyEvent('wi-2'));
  const second = out.dispatched[1].metadata.effectiveConfiguration.versions;
  const differing = Object.keys(first).filter(part => first[part] !== second[part]);
  assert.deepEqual(differing, ['skill plainskill'], 'only that skill\'s version differs between the two records');
  assert.equal(out.comments.length, 0);

  // Redispatch the first task (a human sends it back for rework).
  items['wi-1'].status = 'in-progress';
  items['wi-1'].history.push({ id: 'h-2', field: 'status', old_value: 'in-review', new_value: 'in-progress' });
  const rework = { messageId: 'env-rework-1' };
  await maybeRedispatchForRework('wi-1', rework);
  assert.equal(out.dispatched.length, 3, 'the redispatch runs');
  assert.equal(out.dispatched[2].metadata.effectiveConfiguration.versions['skill plainskill'], second['skill plainskill'],
    'its new record carries the changed skill\'s new version');
  assert.equal(out.comments.length, 1);
  assert.equal(out.comments[0].body,
    `[system] Redispatched plain-agent on changed versions: skill plainskill ${first['skill plainskill']}→${second['skill plainskill']}\nTicket: wi-1`);
  assert.equal(out.comments[0].sourceMessageId, 'env-rework-1:version-change:skill plainskill');

  // A redelivery of the same event sends the same key; Core posts it once.
  // The archive the redelivery reads is the one before the redispatch.
  const before = out.dispatched.slice(0, 1).map(d => ({ metadata: d.metadata }));
  t.mock.method(canonicalWorkItems, 'getA2ATask', async () => ({ messages: before }));
  await maybeRedispatchForRework('wi-1', rework);
  assert.equal(out.comments.length, 2);
  assert.equal(out.comments[1].sourceMessageId, out.comments[0].sourceMessageId);

  // Redispatched again with nothing changed since the last record: no comment.
  const latest = out.dispatched.slice(-1).map(d => ({ metadata: d.metadata }));
  t.mock.method(canonicalWorkItems, 'getA2ATask', async () => ({ messages: [{ metadata: {} }, ...latest] }));
  await handleBlockedClearedSideEffect('wi-1', { messageId: 'env-unblock-1' });
  assert.equal(out.comments.length, 2, 'no comment is added');
});

test('REQ-07: an added or removed part is named with (none) for its missing version', async (t) => {
  const items = { 'wi-1': item('wi-1', 'plain-agent', { description: 'Skills: fetcher' }) };
  const previous = {
    versions: {
      'definition testmod/definitions.js': 'a'.repeat(64),
      'instructions testmod/instructions/plain-agent.md': 'b'.repeat(64),
      'skill a2a-submit': 'c'.repeat(64),
      'skill retired': 'd'.repeat(64),
    },
  };
  const out = harness(t, items, { archive: () => ({ messages: [{ metadata: { effectiveConfiguration: previous } }] }) });
  await maybeDispatch('wi-1', readyEvent('wi-1'));
  assert.equal(out.dispatched.length, 1);
  const bodies = out.comments.map(c => c.body.split('\n')[0]);
  const current = out.dispatched[0].metadata.effectiveConfiguration.versions;
  assert.deepEqual(bodies, [
    `[system] Redispatched plain-agent on changed versions: definition testmod/definitions.js ${'a'.repeat(64)}→${current['definition testmod/definitions.js']}`,
    `[system] Redispatched plain-agent on changed versions: instructions testmod/instructions/plain-agent.md ${'b'.repeat(64)}→${current['instructions testmod/instructions/plain-agent.md']}`,
    `[system] Redispatched plain-agent on changed versions: skill a2a-submit ${'c'.repeat(64)}→${current['skill a2a-submit']}`,
    `[system] Redispatched plain-agent on changed versions: skill retired ${'d'.repeat(64)}→(none)`,
    `[system] Redispatched plain-agent on changed versions: skill plainskill (none)→${current['skill plainskill']}`,
    `[system] Redispatched plain-agent on changed versions: skill fetcher (none)→${current['skill fetcher']}`,
  ]);
});

test('REQ-07: when the archive cannot be read, the dispatch still runs and one comment says the versions could not be compared', async (t) => {
  const out = await dispatchOne(t, 'plain-agent', { archive: () => { throw new Error('connect ECONNREFUSED'); } });
  assert.equal(out.dispatched.length, 1);
  assert.equal(out.comments.length, 1);
  assert.match(out.comments[0].body, /^\[system\] Redispatched plain-agent: the versions it runs could not be compared with its previous dispatch/);
  assert.equal(out.comments[0].sourceMessageId, 'ready:wi-1:h-wi-1:version-change:unreadable');
});

// ---------------------------------------------------------------------------
// REQ-08 — requested tools and the grant
// ---------------------------------------------------------------------------

test('REQ-08: in a project whose policy omits fetch-web, a profile requesting it is not granted it, and the request is recorded', async (t) => {
  const out = await dispatchOne(t, 'fetcher-agent', { project: 'no-fetch' });
  assert.equal(fields(out.dispatched[0].prompt).Tools, 'read-file');
  const { tools } = out.dispatched[0].metadata.effectiveConfiguration;
  assert.deepEqual(tools, { requested: ['read-file', 'fetch-web'], granted: ['read-file'] });
});

test("REQ-08: a skill's requests-tools: fetch-web is requested, and the same policy withholds it", async (t) => {
  const out = await dispatchOne(t, 'fetchskill-agent', { project: 'no-fetch' });
  assert.equal(fields(out.dispatched[0].prompt).Tools, 'read-file');
  assert.deepEqual(out.dispatched[0].metadata.effectiveConfiguration.tools, { requested: ['read-file', 'fetch-web'], granted: ['read-file'] });
});

test('REQ-08: in a project with no tools list, the grant equals the requested tools, and a granted script tool resolves', async (t) => {
  const out = await dispatchOne(t, 'fetchskill-agent');
  assert.deepEqual(out.dispatched[0].metadata.effectiveConfiguration.tools, { requested: ['read-file', 'fetch-web'], granted: ['read-file', 'fetch-web'] });
  const plain = await dispatchOne(t, 'plain-agent');
  assert.equal(fields(plain.dispatched[0].prompt).Tools, 'read-file,a2a-submit,run-shell');
  assert.equal(plain.comments.length, 0);
});

// ---------------------------------------------------------------------------
// REQ-09 — the ## DISPATCH block
// ---------------------------------------------------------------------------

test('REQ-09: every dispatch opens with the full block: agent id, model, tools and skills, ended by a blank line', async (t) => {
  const out = await dispatchOne(t, 'plain-agent');
  assert.equal(block(out.dispatched[0].prompt),
    '## DISPATCH\nAgent id: plain-agent\nModel: fixture-model-1\nTools: read-file,a2a-submit,run-shell\nSkills: a2a-submit,plainskill');
  assert.match(out.dispatched[0].prompt, /\n\n## ROLE\nYou are the Test plain-agent\. Read your full agent definition before taking any action:\n\/agent-docs\/modules\/testmod\/instructions\/plain-agent\.md\n/);
});

test('REQ-09: a working side with maxSteps: 5 carries Max steps: 5 and records it as a stop rule', async (t) => {
  const out = await dispatchOne(t, 'steps-agent');
  assert.equal(fields(out.dispatched[0].prompt)['Max steps'], '5');
  assert.deepEqual(out.dispatched[0].metadata.effectiveConfiguration.stopRules, { stopOnResponse: true, maxSteps: 5 });
});

test('REQ-09: an empty grant is written as "Tools: " with nothing after it', async (t) => {
  const out = await dispatchOne(t, 'neither-agent', { project: 'nothing' });
  const lines = block(out.dispatched[0].prompt).split('\n');
  assert.ok(lines.includes('Tools: '), lines.join('\n'));
  assert.ok(lines.includes('Skills: '), 'an empty skill list is written the same way');
});

// The contract between the two halves of the binding: the prompt ScrumMaster
// really sends (prompt.js's block, through the dispatch path) is read by the
// subscriber's real launch (setup/subscriber.js) into the same agent id,
// model, tools, skills and step limit, with the block removed. A change to a
// field name, a separator or the empty-list form on either side fails here.
test('REQ-09: the block ScrumMaster sends is read by the subscriber\'s launch into the terms it resolved', async (t) => {
  const cases = [
    ['plain-agent', {}],
    ['steps-agent', {}],
    ['neither-agent', { project: 'nothing' }],
    ['turns-agent', {}],
    ['handler-agent', {}],
  ];
  for (const [agentId, options] of cases) {
    const out = await dispatchOne(t, agentId, options);
    assert.equal(out.dispatched.length, 1, agentId);
    const sent = out.dispatched[0].prompt;
    const resolved = out.dispatched[0].metadata.effectiveConfiguration;
    const { ok, error } = subscriberLaunch(sent);
    assert.equal(error, undefined, `${agentId}: the subscriber reads the block: ${error}`);
    assert.equal(ok.agentId, agentId);
    assert.deepEqual(ok.env, { VERTAIR_AGENT_ID: agentId });
    assert.equal(ok.model, resolved.model.harnessModel);
    assert.deepEqual(ok.tools, resolved.tools.granted);
    assert.deepEqual(ok.skills, resolved.skills);
    assert.equal(ok.maxSteps, resolved.stopRules.maxSteps === undefined ? null : resolved.stopRules.maxSteps);
    assert.equal(ok.maxSessionTurns, resolved.stopRules.maxSessionTurns === undefined ? null : resolved.stopRules.maxSessionTurns);
    assert.equal(ok.prompt, sent.slice(sent.indexOf('\n\n') + 2), `${agentId}: the session gets the prompt without the block`);
  }
});

test("REQ-09: editing the model table's entry changes the next dispatch's Model, with no restart", async (t) => {
  t.after(() => writeTables(AGENT_DOCS, FIXTURE_TABLES));
  const items = { 'wi-1': item('wi-1', 'plain-agent'), 'wi-2': item('wi-2', 'plain-agent') };
  const out = harness(t, items);
  await maybeDispatch('wi-1', readyEvent('wi-1'));
  writeTables(AGENT_DOCS, { ...FIXTURE_TABLES, models: { standard: 'fixture-model-2' } });
  await maybeDispatch('wi-2', readyEvent('wi-2'));
  assert.deepEqual(out.dispatched.map(d => fields(d.prompt).Model), ['fixture-model-1', 'fixture-model-2']);
});

test('REQ-09: the rework, cleared-block and pipeline-retry dispatches carry the same block as the ready dispatch', async (t) => {
  const items = { 'wi-1': item('wi-1', 'fetcher-agent', { project: 'no-fetch', description: 'Skills: plainskill' }) };
  const out = harness(t, items);
  await maybeDispatch('wi-1', readyEvent('wi-1'));
  items['wi-1'].status = 'in-progress';
  items['wi-1'].history.push({ id: 'h-2', field: 'status', old_value: 'in-review', new_value: 'in-progress' });
  await maybeRedispatchForRework('wi-1', { messageId: 'env-rework' });
  await handleBlockedClearedSideEffect('wi-1', { messageId: 'env-unblock' });
  await handlePipelineRetry({ type: 'pipeline_retry', workItemId: 'wi-1', build_url: 'http://j/7', build_number: '7' },
    { messageId: 'env-retry', project: 'no-fetch' }, 'no-fetch');
  assert.equal(out.dispatched.length, 4);
  const blocks = out.dispatched.map(d => block(d.prompt));
  assert.equal(blocks[0], '## DISPATCH\nAgent id: fetcher-agent\nModel: fixture-model-1\nTools: read-file\nSkills: a2a-submit,plainskill');
  for (const b of blocks.slice(1)) assert.equal(b, blocks[0]);
  for (const d of out.dispatched) assert.deepEqual(d.metadata.effectiveConfiguration.tools.granted, ['read-file']);
});

test("REQ-09: no .js file under services/scrummaster/src, tests included, names a harness tool or model from the binding's tables as a quoted string", () => {
  const srcDir = __dirname;
  const files = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(srcDir);
  // The real tables, T2's binding data file. The suite's own fixture tables are
  // not harness terms: they are stand-in values the tests must be free to name.
  const tablesFile = path.join(SETUP, 'binding', 'tables.json');
  assert.ok(fs.existsSync(tablesFile), `the binding's tables file ${tablesFile} must exist (setup/binding/ is the binding track's)`);
  const terms = new Set();
  const tables = JSON.parse(fs.readFileSync(tablesFile, 'utf8'));
  for (const harnessTools of Object.values(tables.tools)) for (const tool of harnessTools) terms.add(tool);
  for (const model of Object.values(tables.models)) terms.add(model);
  assert.ok(terms.size > 0);
  const hits = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const term of terms) {
      for (const quote of ["'", '"', '`']) {
        if (text.includes(`${quote}${term}${quote}`)) hits.push(`${path.relative(srcDir, file)}: ${quote}${term}${quote}`);
      }
    }
  }
  assert.deepEqual(hits, []);
});

// ---------------------------------------------------------------------------
// REQ-10 — a term the binding cannot apply refuses the dispatch
// ---------------------------------------------------------------------------

const REFUSALS = [
  ['stoptool-agent', ['`stopTool`']],
  ['hook-agent', ['hooks', 'on the agent']],
  ['prompthook-agent', ['hooks', 'on its prompt']],
  ['sessionstop-agent', ['`sessionStop`']],
  ['sessionfail-agent', ['`sessionFail`']],
  ['extra-agent', ['`extra`']],
  ['teleport-agent', ['"teleport"', "no row in the binding's tool table"]],
  ['subprompt-agent', ['{"name":"read-file","subprompt":true}', "no row in the binding's tool table"]],
  ['stopfalse-agent', ['`stopOnResponse: false`']],
  ['teleskill-agent', ['"teleskill"', '"teleport"', "no row in the binding's tool table"]],
  ['mystery-model-agent', ['"mystery"', 'no harness model']],
];
for (const [agentId, named] of REFUSALS) {
  test(`REQ-10: ${agentId} is refused through the not-dispatched path, its comment naming the term`, async (t) => {
    await assertRefused(t, agentId, named);
  });
}

test('REQ-09: the list of accepted properties beside the 0.2.0 types in the core module is the specification\'s', async () => {
  const { ACCEPTED_PROPERTIES } = await import(path.join(SETUP, 'modules', 'core', 'define.ts'));
  assert.deepEqual(structuredClone(ACCEPTED_PROPERTIES), {
    agent: SPEC_ACCEPTED.AgentDefinition,
    workingSide: SPEC_ACCEPTED.PromptSide,
    handlerSide: SPEC_ACCEPTED.HandlerSide,
    humanSide: SPEC_ACCEPTED.HumanSide,
    prompt: SPEC_ACCEPTED.PromptDefinition,
  });
});

// The accepted list is read from the core module under the modules directory
// (VERTAIR_MODULES_PATH). Point that at a fresh directory whose core module
// holds `define` (null: no define.ts at all), run `body` with the file's path,
// and put the real directory back. The registry has loaded its catalog by then,
// and a fresh directory keeps `require` from answering with an earlier path.
async function withCoreDefine(define, body) {
  require('./registry').load();
  const modules = tempRoot();
  const file = path.join(modules, 'core', 'define.ts');
  fs.mkdirSync(path.dirname(file));
  if (define !== null) fs.writeFileSync(file, define);
  const before = process.env.VERTAIR_MODULES_PATH;
  process.env.VERTAIR_MODULES_PATH = modules;
  try {
    await body(file);
  } finally {
    process.env.VERTAIR_MODULES_PATH = before;
  }
}

test("REQ-09: a core module whose define.ts cannot be read refuses every standard-form dispatch, naming the file", async (t) => {
  await withCoreDefine(null, file => assertRefused(t, 'plain-agent',
    ["the binding's list of accepted properties could not be read", file]));
});

test('REQ-09: a core define.ts that exports no ACCEPTED_PROPERTIES refuses every standard-form dispatch, naming the file', async (t) => {
  await withCoreDefine('export const SOMETHING_ELSE = {};\n', file => assertRefused(t, 'plain-agent',
    ['exports no ACCEPTED_PROPERTIES list', file]));
});

// The binding's tables are read fresh at every dispatch, from the agent docs
// root. Replace tables.json with `content` (null: remove it), run `body`, and
// put the fixture tables back.
async function withTablesFile(t, content, body) {
  const file = path.join(AGENT_DOCS, 'binding', 'tables.json');
  t.after(() => writeTables(AGENT_DOCS, FIXTURE_TABLES));
  if (content === null) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, content);
  await body(file);
}

test("REQ-09: an unreadable binding/tables.json refuses every standard-form dispatch, naming the file", async (t) => {
  await withTablesFile(t, null, file => assertRefused(t, 'plain-agent',
    ["the binding's tables could not be read", file]));
});

test("REQ-09: a binding/tables.json that is not JSON refuses every standard-form dispatch, naming the file", async (t) => {
  await withTablesFile(t, '{ not json', file => assertRefused(t, 'plain-agent',
    ["the binding's tables could not be read", file]));
});

test('REQ-09: a binding/tables.json holding no tools and models tables refuses every standard-form dispatch, naming the file', async (t) => {
  for (const content of ['{}', JSON.stringify({ tools: {} }), JSON.stringify({ models: {} }), JSON.stringify({ tools: [], models: {} })]) {
    await withTablesFile(t, content, file => assertRefused(t, 'plain-agent',
      ['hold no "tools" and "models" tables', file]));
  }
});

test('REQ-10: every property the 0.2.0 types declare and REQ-09 does not accept is refused', async (t) => {
  assert.ok(propertyAgents.length >= 22, `define.ts yielded only ${propertyAgents.length} unaccepted properties`);
  for (const p of ['parentHooks', 'icon', 'primary', 'exposeAsTool', 'toolDescription', 'env',
    'handler', 'subagents', 'stopTool', 'stopToolResponseProperty', 'sessionStop', 'sessionFail', 'sessionStatus',
    'includeChat', 'includePastTools', 'parallelToolCalls', 'toolChoice', 'requiredSchema', 'variables', 'reasoning',
    'recentImageThreshold']) {
    assert.ok(propertyAgents.some(a => a.term === p), `the specification's refused property ${p} is among define.ts's unaccepted ones`);
  }
  for (const { term, agent } of propertyAgents) {
    await t.test(`${term} on ${agent.id}`, async (st) => {
      await assertRefused(st, agent.id, [`\`${term}\``, agent.id]);
    });
  }
});

test('REQ-10: a grant holding a script tool but not run-shell is refused, naming both; an agent requesting neither dispatches', async (t) => {
  await assertRefused(t, 'script-agent', ['"a2a-submit"', '"run-shell"'], { project: 'no-shell' });
  const out = await dispatchOne(t, 'neither-agent', { project: 'no-shell' });
  assert.equal(out.dispatched.length, 1);
});

// ---------------------------------------------------------------------------
// REQ-11 — every dispatch names a model
// ---------------------------------------------------------------------------

test("REQ-11: the block's Model is the definition's model reference resolved through the model table", async (t) => {
  for (const agentId of ['plain-agent', 'steps-agent', 'ns-agent']) {
    const out = await dispatchOne(t, agentId);
    assert.equal(fields(out.dispatched[0].prompt).Model, 'fixture-model-1', agentId);
    assert.deepEqual(out.dispatched[0].metadata.effectiveConfiguration.model, { reference: 'standard', harnessModel: 'fixture-model-1' });
  }
});

// ---------------------------------------------------------------------------
// REQ-12 — a non-standard agent
// ---------------------------------------------------------------------------

test('REQ-12: a non-standard agent is dispatched, recorded with none for definition and profile, its model, skill and grant', async (t) => {
  const out = await dispatchOne(t, 'ns-agent');
  assert.equal(out.dispatched.length, 1);
  assert.equal(out.dispatched[0].stream, 'vertair:agent:open:ns-agent');
  const record = out.dispatched[0].metadata.effectiveConfiguration;
  assert.equal(record.definition, 'none');
  assert.equal(record.profile, 'none');
  assert.deepEqual(record.model, { reference: 'standard', harnessModel: 'fixture-model-1' });
  assert.deepEqual(record.skills, ['a2a-submit']);
  assert.deepEqual(record.tools, { requested: ['read-file'], granted: ['read-file'] });
  assert.equal(record.stopRules, 'none');
  assert.deepEqual(Object.keys(record.versions), ['instructions testmod/instructions/ns-agent.md', 'skill a2a-submit']);
  assert.match(out.dispatched[0].prompt, /\n\/agent-docs\/modules\/testmod\/instructions\/ns-agent\.md\n/);
});

// ---------------------------------------------------------------------------
// Agent Discovery REQ-07 — an absent agent is refused at dispatch on all four
// paths, not skipped
// ---------------------------------------------------------------------------

const ABSENT = '[system] Not dispatched to ghost-agent: no installed module offers agent `ghost-agent`.\nTicket: ';

test('Discovery REQ-07: a ready item for an absent agent gets one not-dispatched comment, and a replay adds none', async (t) => {
  const out = await dispatchOne(t, 'ghost-agent');
  assert.equal(out.dispatched.length, 0);
  assert.deepEqual(out.comments.map(c => [c.body, c.sourceMessageId]), [[`${ABSENT}wi-1`, 'ready:wi-1:h-wi-1:pm-not-dispatched']]);
  assert.ok(!out.commands.some(c => c.payload.command === 'transitionStatus'), 'its status does not change');
  await maybeDispatch('wi-1', readyEvent('wi-1'));
  assert.equal(out.comments[1].sourceMessageId, out.comments[0].sourceMessageId, 'the replay repeats the key; Core keeps one comment');
  await maybeDispatch('wi-1', { messageId: 'env-other' });
  assert.equal(out.comments.length, 2, 'another event for the same arrival loses the claim and posts nothing');
});

test('Discovery REQ-07: the rework, cleared-block and pipeline-retry paths refuse an absent agent too, each keyed by its trigger', async (t) => {
  const items = {
    'wi-2': item('wi-2', 'ghost-agent', { status: 'in-progress', history: [{ id: 'h', field: 'status', old_value: 'in-review', new_value: 'in-progress' }] }),
    'wi-3': item('wi-3', 'ghost-agent', { status: 'in-progress' }),
    'wi-4': item('wi-4', 'ghost-agent', { status: 'in-progress' }),
  };
  const out = harness(t, items);
  await maybeRedispatchForRework('wi-2', { messageId: 'env-rework' });
  await handleBlockedClearedSideEffect('wi-3', { messageId: 'env-unblock' });
  const retry = { type: 'pipeline_retry', workItemId: 'wi-4', build_url: 'http://j/9', build_number: '9' };
  await handlePipelineRetry(retry, { messageId: 'env-retry', project: 'open' }, 'open');
  await handlePipelineRetry(retry, { messageId: 'env-retry-again', project: 'open' }, 'open');
  assert.equal(out.dispatched.length, 0, 'nothing reaches any agent stream');
  assert.deepEqual(out.comments.map(c => [c.body, c.sourceMessageId]), [
    [`${ABSENT}wi-2`, 'env-rework:pm-not-dispatched'],
    [`${ABSENT}wi-3`, 'env-unblock:pm-not-dispatched'],
    [`${ABSENT}wi-4`, 'pipeline-retry:wi-4:9:pm-not-dispatched'],
  ], 'delivering the same retry again adds none');
});

// ---------------------------------------------------------------------------
// Agent Runtime (v10.1) REQ-06 — handler sides and the manifest's `prompt`
// (coordinator decision C11)
// ---------------------------------------------------------------------------

test("Runtime REQ-06: a handler working side runs the prompt its manifest entry names: the block's Model, Tools and Skills equal the prompt-backed side's", async (t) => {
  const handler = await dispatchOne(t, 'handler-agent');
  const plain = await dispatchOne(t, 'plain-agent');
  assert.equal(handler.dispatched.length, 1);
  const a = fields(handler.dispatched[0].prompt);
  const b = fields(plain.dispatched[0].prompt);
  assert.equal(a['Agent id'], 'handler-agent');
  for (const field of ['Model', 'Tools', 'Skills']) assert.equal(a[field], b[field], field);
  assert.deepEqual(Object.keys(a), ['Agent id', 'Model', 'Tools', 'Skills'], 'a handler side carries no Max steps');
  // Its ## ROLE section names the instruction files the prompt names.
  assert.match(handler.dispatched[0].prompt, /\n\n## ROLE\nYou are the Test handler-agent\. Read your full agent definition before taking any action:\n\/agent-docs\/modules\/testmod\/instructions\/plain-agent\.md\n\n/);
  // Its effective configuration names the definition, profile and versions
  // the prompt-backed side's names.
  const ra = handler.dispatched[0].metadata.effectiveConfiguration;
  const rb = plain.dispatched[0].metadata.effectiveConfiguration;
  assert.equal(ra.definition, 'test-engineer');
  assert.equal(ra.profile, 'p1');
  assert.deepEqual(ra.model, rb.model);
  assert.deepEqual(ra.tools, rb.tools);
  assert.deepEqual(ra.skills, rb.skills);
  assert.deepEqual(ra.versions, rb.versions);
  assert.deepEqual(ra.stopRules, {}, 'a handler side has no stopOnResponse or maxSteps');
});

test('Runtime REQ-06: a handler side whose manifest entry names no prompt, or one its definition file does not export, is refused, naming the agent', async (t) => {
  for (const agentId of ['noprompt-agent', 'badprompt-agent']) {
    await assertRefused(t, agentId, [agentId, 'manifest entry names no prompt its definition file exports']);
  }
});

test("Runtime REQ-06: a handler name its own module's handlers record lacks is refused, naming it, even when another module defines it", async (t) => {
  await assertRefused(t, 'ghosthandler-agent', ['"ghost_turn"', "its own module's handlers record does not define"]);
  await assertRefused(t, 'foreignhandler-agent', ['"other_turn"', "its own module's handlers record does not define"]);
  // The name resolves in its own module: harness_turn dispatches.
  assert.equal((await dispatchOne(t, 'handler-agent')).dispatched.length, 1);
});

// ---------------------------------------------------------------------------
// Agent Runtime (v10.1) REQ-08 — the dispatch's terms and refusals
// ---------------------------------------------------------------------------

test('Runtime REQ-08: maxSessionTurns on defineAgent is written as Max session turns and recorded as a stop rule', async (t) => {
  const out = await dispatchOne(t, 'turns-agent');
  assert.equal(fields(out.dispatched[0].prompt)['Max session turns'], '2');
  assert.deepEqual(out.dispatched[0].metadata.effectiveConfiguration.stopRules, { stopOnResponse: true, maxSessionTurns: 2 });
  const handler = await dispatchOne(t, 'turns-handler-agent');
  assert.equal(fields(handler.dispatched[0].prompt)['Max session turns'], '1');
  assert.deepEqual(handler.dispatched[0].metadata.effectiveConfiguration.stopRules, { maxSessionTurns: 1 });
});

test("Runtime REQ-08: a non-standard agent's maxSessionTurns comes from its manifest entry; an agent with none carries no field", async (t) => {
  const out = await dispatchOne(t, 'nsturns-agent');
  assert.equal(fields(out.dispatched[0].prompt)['Max session turns'], '1');
  assert.deepEqual(out.dispatched[0].metadata.effectiveConfiguration.stopRules, { maxSessionTurns: 1 });
  const plain = await dispatchOne(t, 'ns-agent');
  assert.equal(fields(plain.dispatched[0].prompt)['Max session turns'], undefined);
});

test('Runtime REQ-08: a maxSessionTurns that is not a positive whole number is refused, naming it', async (t) => {
  await assertRefused(t, 'zeroturns-agent', ['`maxSessionTurns: 0`']);
});

const RUNTIME_REFUSALS = [
  ['handlerstop-agent', ['`stopOnResponse`', 'handler side']],
  ['handlersteps-agent', ['`maxSteps`', 'handler side']],
  ['handlerstoptool-agent', ['`stopTool`']],
  ['handlerfn-agent', ['"add-numbers"', 'function tool', 'handler side']],
  ['hiddensub-agent', ['`hidden`', '"child-agent"']],
  ['explicitsub-agent', ['`parentCommunication: "explicit"`']],
  ['hookedsub-agent', ['hooks', '"child-agent"', 'on-child']],
  ['blockingsub-agent', ['`blocking`']],
  ['ghostsub-agent', ['"ghost-agent"', 'no installed module offers']],
];
for (const [agentId, named] of RUNTIME_REFUSALS) {
  test(`Runtime REQ-08: ${agentId} is refused at dispatch, its comment naming the term`, async (t) => {
    await assertRefused(t, agentId, named);
  });
}

test('Runtime REQ-08: a prompt-backed side with a subagent relationship and a defineTool function tool is dispatched, the tool in its grant', async (t) => {
  const out = await dispatchOne(t, 'promptsub-agent');
  assert.equal(out.dispatched.length, 1);
  assert.equal(fields(out.dispatched[0].prompt).Tools, 'read-file,add-numbers');
  assert.deepEqual(out.dispatched[0].metadata.effectiveConfiguration.tools.granted, ['read-file', 'add-numbers']);
  // A handler side may declare a relationship too; only its lifecycle tools are a prompt-backed side's.
  assert.equal((await dispatchOne(t, 'handlersub-agent')).dispatched.length, 1);
});

test('Runtime REQ-08: a prompt tool entry and a handoff tool entry are each dispatched', async (t) => {
  for (const [agentId, tool] of [['prompttool-agent', 'child-agent'], ['handofftool-agent', 'handoff-target-agent']]) {
    const out = await dispatchOne(t, agentId);
    assert.equal(out.dispatched.length, 1, agentId);
    assert.equal(fields(out.dispatched[0].prompt).Tools, `read-file,${tool}`);
  }
});

test('Runtime REQ-08: a tool name no table row and no installed module declares is still refused', async (t) => {
  await assertRefused(t, 'teleport-agent', ['"teleport"', "no row in the binding's tool table"]);
});
