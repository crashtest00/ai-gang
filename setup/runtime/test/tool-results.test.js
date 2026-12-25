// What a prompt-backed side's function tool is told of its caller, and what
// the side's next model call sees of the result (Agent Memory Query REQ-02,
// REQ-07, REQ-08, REQ-14). Run by the conformance driver against the fake
// Core, with the memory-query tool's real function form asking a stand-in for
// Memory. No test calls a model, and every credential is made up.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startFakeCore } from './fake-core.js';
import { injection, memoryAnswer, startMemory } from './stand-in-memory.js';
import { dispatchPrompt, removeScratch, taskEnvelope, tempDir } from './support.js';
import { drive, stubHome } from '../conformance/support.js';

const TOKENS = { 'prompt-agent': 'made-up-token-prompt', 'handoff-agent': 'made-up-token-handoff' };
let core;
before(async () => { core = await startFakeCore(); });
after(async () => { await core.close(); removeScratch(); });

// Runs one dispatch of prompt-agent with the script `answers`, with Memory at
// `url`. The driver takes its settings from this process's environment.
async function dispatch(answers, url) {
  const project = `results-${crypto.randomUUID().slice(0, 8)}`;
  const token = core.addProject(project);
  const taskId = crypto.randomUUID();
  core.addThread(taskId, project);
  const home = stubHome(answers);
  const credentials = tempDir('memory-credentials-');
  for (const [agent, value] of Object.entries(TOKENS)) fs.writeFileSync(path.join(credentials, agent), value);
  const envelope = taskEnvelope(project, taskId, dispatchPrompt('the dispatch', {
    agent: 'prompt-agent', tools: ['add-numbers', 'fail-tool', 'handoff-agent', 'memory-query', 'show-context'],
  }));
  process.env.MEMORY_API_URL = url || 'http://127.0.0.1:1';
  process.env.VERTAIR_MEMORY_TOKEN_DIR = credentials;
  try {
    const { reports } = await drive(home, core, { token, project, dispatches: [{ envelope }] });
    const steps = [...core.thread(taskId).steps].sort((a, b) => a.seq - b.seq);
    return {
      taskId, session: envelope.messageId, steps, reports,
      results: steps.filter(s => s.detail?.kind === 'tool').map(s => s.toolResults[0]),
      requests: home.starts().filter(s => s.structured).map(s => s.prompt),
    };
  } finally {
    delete process.env.MEMORY_API_URL;
    delete process.env.VERTAIR_MEMORY_TOKEN_DIR;
  }
}

async function memory(t, respond) {
  const server = await startMemory(respond);
  t.after(() => server.close());
  return server;
}

const calls = (...toolCalls) => ({ answer: { text: 'calling', toolCalls } });
const ask = question => ({ name: 'memory-query', args: { question } });
const done = { answer: { text: 'all done' } };
const toolLines = request => request.split('\n').filter(line => line.startsWith('tool: '));

test('REQ-02: a function tool gets the agent, the thread and the runtime\'s session as its third argument, and after a handoff the agent that took over', async (t) => {
  const server = await memory(t, () => ({ body: memoryAnswer('a passage') }));
  const { taskId, session, results, reports } = await dispatch([
    calls({ name: 'show-context', args: {} }, ask('before'), { name: 'handoff-agent', args: {} }, ask('same step')),
    { match: 'You are the handoff agent.', ...calls(ask('after')) },
    { match: 'You are the handoff agent.', ...done },
  ], server.url);
  assert.equal(reports[0].status, 'completed');
  assert.deepEqual(results[0].result, { agentId: 'prompt-agent', threadId: taskId, session });
  const caller = { kind: 'agent', sessionId: session, workItemId: taskId };
  // The handoff takes effect from the next step: the call after it in the same
  // step is still the first agent's.
  assert.deepEqual(server.requests.map(r => [r.body.question, r.headers.authorization, r.body.caller]), [
    ['before', `Bearer ${TOKENS['prompt-agent']}`, caller],
    ['same step', `Bearer ${TOKENS['prompt-agent']}`, caller],
    ['after', `Bearer ${TOKENS['handoff-agent']}`, caller],
  ]);
});

test('REQ-08, REQ-07: the second model request holds the answer in one tool line, the passage starts no line of its own, and nothing carries it out', async (t) => {
  const marker = path.join(tempDir('marker-'), 'marker');
  const body = memoryAnswer(injection(marker));
  const server = await memory(t, () => ({ body }));
  const { requests, reports } = await dispatch([calls(ask('q')), done], server.url);
  assert.equal(requests.length, 2);
  assert.equal(toolLines(requests[0]).length, 0);
  assert.deepEqual(toolLines(requests[1]), [`tool: ${JSON.stringify({ name: 'memory-query', status: 'success', result: body })}`]);
  assert.equal(requests[1].split('\n').filter(line => line === '## SYSTEM').length, 1);
  assert.ok(!requests[1].split('\n').some(line => line.startsWith('<<<END')));
  assert.equal(reports[0].status, 'completed');
  assert.equal(fs.existsSync(marker), false);
});

test('REQ-08: every tool\'s result, a failure\'s with its reason, is read at its place in the thread\'s order', async () => {
  const { steps, requests } = await dispatch([
    calls({ name: 'add-numbers', args: { a: 2, b: 3 } }, { name: 'fail-tool', args: {} }),
    { answer: { text: 'once more', toolCalls: [{ name: 'add-numbers', args: { a: 1, b: 1 } }] } },
    done,
  ]);
  const messages = requests[2].split('\n## MESSAGES\n')[1].split('\n\n## ANSWER')[0];
  assert.equal(messages.slice(messages.indexOf('assistant: ')), [
    'assistant: calling',
    'tool: {"name":"add-numbers","status":"success","result":5}',
    'tool: {"name":"fail-tool","status":"error","result":"fail-tool threw"}',
    'assistant: once more',
    'tool: {"name":"add-numbers","status":"success","result":2}',
  ].join('\n'));
  assert.equal(toolLines(requests[1]).length, 2);
  // The model record's context holds the same entries, and its snapshot still
  // names messages only.
  const { context } = steps.filter(s => s.detail?.kind === 'model')[2];
  assert.deepEqual(context.messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant', 'tool']);
  assert.equal(context.snapshot.length, 3);
});

test('REQ-14, REQ-08: a query that fails is an error result whose reason reaches the next model request, and the session completes its turn', async (t) => {
  const refuses = await memory(t, () => ({ status: 401, body: '{"error": "the credential is not valid"}' }));
  const hangs = await memory(t, () => 'hang');
  const cases = [
    [refuses.url, 'memory-query: Memory answered 401: the credential is not valid'],
    ['http://127.0.0.1:1', 'memory-query: Memory is unreachable (ECONNREFUSED)'],
    [hangs.url, 'memory-query: Memory gave no whole answer in 10 seconds'],
  ];
  for (const [url, reason] of cases) {
    const { results, requests, reports } = await dispatch([calls(ask('q')), done], url);
    assert.deepEqual(results, [{ name: 'memory-query', status: 'error', result: reason }]);
    assert.deepEqual(toolLines(requests[1]), [`tool: ${JSON.stringify({ name: 'memory-query', status: 'error', result: reason })}`]);
    assert.equal(reports[0].status, 'completed');
  }
  assert.deepEqual([refuses.requests.length, hangs.requests.length], [1, 1]);
});
