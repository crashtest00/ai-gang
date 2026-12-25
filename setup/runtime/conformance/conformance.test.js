// The conformance suite (Agent Runtime REQ-02): one test per row of the
// specification's core conformance profile, CP-01 to CP-32, each named by its
// row and quoting the row's requirement verbatim. setup/runtime/conformance/
// row-check.js compares a profile table with these names.
//
// Each test runs the runtime's own code: the step loop, run by the driver in
// a child process (setup/runtime/conformance/driver.ts) or as the runtime
// process, against the in-process fake of Core, with the stub harness on
// PATH answering each structured turn from the test's script. No test calls a
// model. The agents are the runtime's test module's
// (setup/runtime/test/fixtures/modules/runtime-test/).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startFakeCore } from '../test/fake-core.js';
import {
  addEntry, cleanupRedis, dispatchPrompt, newProject, redisClient, removeScratch, startRuntime, statuses, taskEnvelope, waitFor,
} from '../test/support.js';
import { drive, stubHome } from './support.js';

let core;
before(async () => { core = await startFakeCore(); });
after(async () => { await core.close(); removeScratch(); });

const PROMPT_TOOLS = ['add-numbers', 'fail-tool', 'summarize', 'handoff-agent', 'ask-decision', 'set-value'];

function setup(prefix = 'cp') {
  const project = `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  const token = core.addProject(project);
  const taskId = crypto.randomUUID();
  core.addThread(taskId, project);
  return { project, token, taskId };
}

const envelopeFor = (ctx, body, agent, tools = PROMPT_TOOLS, extra = []) =>
  taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt(body, { agent, tools, extra }));

const message = (taskId, text) => ({ kind: 'message', messageId: crypto.randomUUID(), taskId, role: 'user', parts: [{ kind: 'text', text }] });

const steps = id => [...core.thread(id).steps].sort((a, b) => a.seq - b.seq);
const kind = (id, k) => steps(id).filter(s => s.detail?.kind === k);
const time = iso => Date.parse(iso);

// Runs one dispatch of `agent` with the script `answers`; returns the
// context, the stub's home and the driver's reports.
async function scenario({ agent = 'prompt-agent', body = 'the dispatch', answers = [], inject = [], tools, extra, until, before: prepare } = {}) {
  const ctx = setup();
  const home = stubHome(answers);
  if (prepare) await prepare(ctx, home);
  const envelope = envelopeFor(ctx, body, agent, tools, extra);
  const { reports } = await drive(home, core, {
    token: ctx.token, project: ctx.project, dispatches: [{ envelope, inject: typeof inject === 'function' ? inject(ctx) : inject }],
    ...(until ? { until: until(ctx) } : {}),
  });
  return { ctx, home, envelope, reports };
}

const once = fn => { let p; return () => (p ||= fn()); };

// Three tool calls, the second of which throws, then a text answer
// (REQ-07's acceptance; CP-02, CP-12, CP-13, CP-32).
const toolsRun = once(() => scenario({
  answers: [
    { answer: { text: 'calling three tools', toolCalls: [
      { name: 'add-numbers', args: { a: 2, b: 3 } }, { name: 'fail-tool', args: {} }, { name: 'add-numbers', args: { a: 1, b: 1 } },
    ] } },
    { answer: { text: 'all done' } },
  ],
}));

// A message persisted on the thread before the dispatch, and one queued to
// the session while its first model call runs (CP-08 to CP-11, CP-32).
const injectRun = once(() => {
  let late;
  return scenario({
    answers: [
      { sleepMs: 700, answer: { text: 'adding', toolCalls: [{ name: 'add-numbers', args: { a: 4, b: 5 } }] } },
      { answer: { text: 'seen the late message' } },
    ],
    before: async (ctx) => {
      late = message(ctx.taskId, 'LATE message, queued while the model ran');
      const early = await fetch(`${core.url}/a2a/tasks/${ctx.taskId}/steps`, {
        method: 'POST', headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [message(ctx.taskId, 'EARLY message, persisted before the dispatch')], detail: { kind: 'queued' } }),
      }).then(r => r.json());
      await fetch(`${core.url}/a2a/tasks/${ctx.taskId}/steps/${early.id}`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ outcome: 'completed' }),
      });
    },
    inject: () => [{ afterStarts: 1, message: late }],
  }).then(r => ({ ...r, late }));
});

// A parent that sets a value, creates a child with an attachment, tries a
// second child beyond `maxInstances: 1`, and lists its subagents; the child
// outlives the parent's session, because it works only once the driver has
// marked that session as settled (CP-15 to CP-23, CP-31).
const childRun = once(() => scenario({
  answers: [
    { answer: { text: 'creating a child', toolCalls: [
      { name: 'set-value', args: { key: 'shared', value: 'the parent\'s' } },
      { name: 'subagent_create', args: { as: 'helper', message: 'AFTER THE PARENT\nwork on the brief', attachments: ['brief.txt'] } },
      { name: 'subagent_create', args: { as: 'helper', message: 'a second child' } },
      { name: 'subagents', args: {} },
    ] } },
    { answer: { text: 'the parent is done' } },
  ],
  tools: [...PROMPT_TOOLS],
  before: (ctx, home) => {
    const dir = path.join(home.threadDir(ctx.taskId), 'attachments');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'brief.txt'), 'the parent\'s brief');
  },
  until: ctx => ({ kind: 'children', threadId: ctx.taskId, count: 1 }),
}).then(r => {
  const child = core.thread(r.ctx.taskId).children[0];
  return { ...r, child, seen: JSON.parse(fs.readFileSync(path.join(r.home.threadDir(child.id), 'attachments', 'seen.json'), 'utf8')) };
}));

// A values-agent turn: the operations, then what each get read.
async function valuesTurn(ctx, home, ops) {
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt(JSON.stringify(ops), { agent: 'values-agent', tools: [] }));
  await drive(home, core, { token: ctx.token, project: ctx.project, dispatches: [{ envelope }] });
  return core.thread(ctx.taskId).values.get('__read') ?? null;
}

// decide() during a handler's step and after it (CP-05, CP-06).
const decideRun = once(() => scenario({
  agent: 'decide-agent', tools: [],
  answers: [{ match: 'DECIDE during', answer: { choice: 'during' } }, { match: 'DECIDE after', answer: { choice: 'after' } }],
  until: ctx => ({ kind: 'value', threadId: ctx.taskId, key: 'after' }),
}));

test('CP-01 | Execute one step at a time per thread (§1)', async () => {
  // Two dispatches on one thread, run together by one runtime: their turns
  // never overlap.
  const ctx = setup();
  const home = stubHome();
  const dispatches = [1, 2].map(n => ({ envelope: envelopeFor(ctx, `STUB sleep 400\nturn ${n}`, 'backend-agent', ['read-file']) }));
  await drive(home, core, { token: ctx.token, project: ctx.project, parallel: true, dispatches });
  const calls = home.calls();
  assert.equal(calls.filter(c => c.kind === 'start').length, 2);
  const [s1, e1, s2, e2] = calls.map(c => c.at);
  assert.deepEqual(calls.map(c => c.kind), ['start', 'end', 'start', 'end'], 'the second turn starts after the first ends');
  assert.ok(s1 < e1 && e1 <= s2 && s2 < e2);
  const turns = steps(ctx.taskId);
  assert.equal(turns.length, 2);
  assert.ok(time(turns[0].endedAt) <= time(turns[1].startedAt), 'one step at a time');
});

test('CP-02 | Persist messages and tool results before continuing (§1; §16)', async () => {
  const { ctx, home } = await toolsRun();
  const [first, second] = home.starts().filter(s => s.structured);
  // When the second model call starts, the first answer and the three tool
  // results are already in Core.
  const seen = second.steps;
  const model = seen.find(s => s.detail?.kind === 'model' && s.detail.step === 1);
  assert.ok(model.endedAt, 'the first model record has ended');
  assert.equal(model.messages[0].text, 'calling three tools');
  const results = seen.filter(s => s.detail?.kind === 'tool').map(s => [s.endedAt !== null, s.toolResults[0].status, s.toolResults[0].result]);
  assert.deepEqual(results, [[true, 'success', 5], [true, 'error', 'fail-tool threw'], [true, 'success', 2]]);
  assert.ok(first.steps.every(s => s.detail?.kind !== 'tool'), 'no tool ran before the first call');
  assert.equal(kind(ctx.taskId, 'model').length, 2);
});

test('CP-03 | Enforce configured limits and stop semantics (§1; §16 "enforce stop and safety semantics")', async () => {
  // A prompt-backed side's maxSteps: the second step's model record carries
  // the max-steps stop, and no third model call is made.
  const capped = await scenario({
    agent: 'steps-agent', tools: ['add-numbers'],
    answers: [1, 2, 3].map(n => ({ answer: { text: `step ${n}`, toolCalls: [{ name: 'add-numbers', args: { a: n, b: n } }] } })),
  });
  const models = kind(capped.ctx.taskId, 'model');
  assert.deepEqual(models.map(m => [m.detail.step, m.stop]), [[1, null], [2, 'max-steps']]);
  assert.equal(capped.home.starts().filter(s => s.structured).length, 2);
  // A handler side's Max session turns: with a cap of 1 and two messages
  // queued, the session runs one turn and stops with turn-cap; the two
  // messages it did not answer are kept on the thread as queued records.
  const ctx = setup();
  const home = stubHome();
  const envelope = envelopeFor(ctx, 'STUB sleep 600\nthe dispatch', 'backend-agent', ['read-file'], ['Max session turns: 1']);
  const unanswered = [message(ctx.taskId, 'queued 1'), message(ctx.taskId, 'queued 2')];
  await drive(home, core, {
    token: ctx.token, project: ctx.project,
    dispatches: [{ envelope, inject: unanswered.map(m => ({ message: m })) }],
  });
  const turns = steps(ctx.taskId).filter(s => s.detail?.kind !== 'queued');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].stop, 'turn-cap');
  assert.equal(turns[0].detail.pending, 2);
  assert.deepEqual(kind(ctx.taskId, 'queued').map(s => s.messages), unanswered.map(m => [m]));
});

test('CP-04 | Support queued work for idle and active threads (§1); support durable queue semantics (§16)', async () => {
  // An idle thread: an entry queued on the agent's stream before the runtime
  // starts is run once it starts (the queue is durable).
  const redis = await redisClient();
  const project = newProject('cp04');
  const token = core.addProject(project);
  const taskId = crypto.randomUUID();
  core.addThread(taskId, project);
  const home = stubHome();
  try {
    const envelope = taskEnvelope(project, taskId, dispatchPrompt('STUB sleep 900\nqueued while idle'));
    await addEntry(redis, project, envelope);
    const runtime = await startRuntime({ home: { ...home, record: home.record }, project, token, core });
    try {
      // An active thread: a message queued to its running session is its next turn.
      await waitFor(() => home.starts().length === 1, 20000, 'the idle thread\'s entry to run', runtime.log);
      await waitFor(() => statuses(redis, project, taskId).then(s => s.length === 1), 20000, 'the first report', runtime.log);
      assert.equal(steps(taskId).length, 1);
      assert.equal(steps(taskId)[0].messageId, envelope.messageId);
    } finally {
      await runtime.stop();
    }
  } finally {
    await cleanupRedis(redis, project);
    await redis.quit();
  }
  const ctx = setup();
  const active = stubHome();
  const envelope = envelopeFor(ctx, 'STUB sleep 600\nthe dispatch', 'backend-agent', ['read-file']);
  const queued = message(ctx.taskId, 'queued while active');
  await drive(active, core, { token: ctx.token, project: ctx.project, dispatches: [{ envelope, inject: [{ message: queued }] }] });
  assert.deepEqual(active.starts().map(s => s.prompt.split('\n').at(-1)), ['the dispatch', 'queued while active']);
  assert.equal(steps(ctx.taskId)[1].messageId, queued.messageId);
});

test('CP-05 | Expose `ThreadState.decide()` in accordance with Decisions (§1.1)', async () => {
  const { ctx } = await decideRun();
  const during = core.thread(ctx.taskId).values.get('during');
  assert.deepEqual(during, { result: { choice: 'during' }, execution: true }, 'decided while its step ran');
  const decisions = kind(ctx.taskId, 'decision');
  assert.equal(decisions.length, 2);
  assert.deepEqual(decisions[0].detail.request.prompt, 'DECIDE during');
  assert.deepEqual(decisions[0].detail.result, { choice: 'during' });
  // The request and result are readable through Core's API.
  const thread = await fetch(`${core.url}/a2a/tasks/${ctx.taskId}`, { headers: { Authorization: `Bearer ${ctx.token}` } }).then(r => r.json());
  assert.ok(thread.steps.some(s => s.detail?.kind === 'decision' && s.detail.result?.choice === 'during'));
});

test('CP-06 | Decision invocation is available when `state.execution` is `null` (§1.1)', async () => {
  const { ctx, home } = await decideRun();
  const after = core.thread(ctx.taskId).values.get('after');
  assert.deepEqual(after, { result: { choice: 'after' }, execution: null }, 'decided with state.execution null');
  const turn = steps(ctx.taskId).find(s => s.detail?.turn === 1);
  const decision = kind(ctx.taskId, 'decision').find(s => s.detail.request.prompt === 'DECIDE after');
  assert.ok(time(decision.startedAt) >= time(turn.endedAt), 'no step was running');
  assert.ok(home.starts().find(s => s.prompt.includes('DECIDE after')).argv.includes('--json-schema'), 'a structured turn');
});

test('CP-07 | Each model-context assembly proceeds in the page\'s order (§4)', async () => {
  const { ctx } = await toolsRun();
  for (const model of kind(ctx.taskId, 'model')) {
    assert.deepEqual(model.context.parts, [
      'system', 'after_system_message', 'snapshot', 'filter_messages', 'provider_messages', 'prefilter_llm_history', 'dispatch',
    ]);
  }
});

test('CP-08 | The snapshot is the set of eligible persisted messages when `filter_messages` starts (§4)', async () => {
  const { ctx, home } = await injectRun();
  // Each assembly's snapshot is every message persisted when it started:
  // the thread as Core answered it to the model call that assembly fed (the
  // model's own record, started after the assembly, holds no message yet).
  const calls = home.starts().filter(s => s.structured);
  const models = kind(ctx.taskId, 'model');
  assert.equal(calls.length, models.length);
  models.forEach((model, i) => {
    const persisted = calls[i].steps
      .flatMap(s => (s.messages || []).filter(m => !(s.detail?.side === 'prompt' && m.role === 'agent')))
      .map(m => m.messageId ?? null);
    assert.deepEqual(model.context.snapshot, persisted);
  });
});

test('CP-09 | Messages persisted before that moment are eligible for the current assembly (§4)', async () => {
  const { home } = await injectRun();
  const first = home.starts().filter(s => s.structured)[0];
  assert.match(first.prompt, /EARLY message, persisted before the dispatch/);
  assert.match(first.prompt, /the dispatch/);
});

test('CP-10 | Messages injected after that moment become eligible for the following assembly (§4)', async () => {
  const { ctx, home, late } = await injectRun();
  const [first, second] = kind(ctx.taskId, 'model');
  assert.ok(!first.context.snapshot.includes(late.messageId), 'not in the assembly it was queued during');
  assert.ok(second.context.snapshot.includes(late.messageId), 'in the following assembly');
  const prompts = home.starts().filter(s => s.structured).map(s => s.prompt);
  assert.doesNotMatch(prompts[0], /LATE message/);
  assert.match(prompts[1], /LATE message/);
});

test('CP-11 | `injectMessage()` does not restart steps 3–6 (§4)', async () => {
  const { ctx, home } = await injectRun();
  // The queued message restarted nothing: one assembly and one model call
  // per step, the first answered as scripted.
  const models = kind(ctx.taskId, 'model');
  assert.equal(models.length, 2);
  assert.equal(home.starts().filter(s => s.structured).length, 2);
  assert.equal(models[0].outcome, 'completed');
  assert.equal(models[0].messages[0].text, 'adding');
  assert.equal(kind(ctx.taskId, 'tool')[0].toolResults[0].result, 9);
});

test('CP-12 | Tool calls execute sequentially in the returned order (§5.1)', async () => {
  const { ctx } = await toolsRun();
  const tools = kind(ctx.taskId, 'tool');
  assert.deepEqual(tools.map(t => [t.detail.index, t.detail.name]), [[0, 'add-numbers'], [1, 'fail-tool'], [2, 'add-numbers']]);
  for (let i = 1; i < tools.length; i += 1) {
    assert.ok(time(tools[i - 1].endedAt) <= time(tools[i].startedAt), 'each result is persisted before the next call starts');
  }
});

test('CP-13 | Tool errors are persisted as tool results and do not crash the loop (§5.2)', async () => {
  const { ctx, reports } = await toolsRun();
  const failed = kind(ctx.taskId, 'tool')[1];
  assert.equal(failed.outcome, 'completed');
  assert.deepEqual(failed.toolResults, [{ name: 'fail-tool', status: 'error', result: 'fail-tool threw' }]);
  assert.equal(kind(ctx.taskId, 'tool')[2].toolResults[0].status, 'success', 'the next call ran');
  assert.equal(kind(ctx.taskId, 'model').length, 2, 'the loop went on to the next step');
  assert.equal(reports[0].status, 'completed');
});

test('CP-14 | Support function tools, prompt tools, agent handoff tools and runtime-injected subagent tools (§5)', async () => {
  // A function tool, a prompt tool and a handoff tool in one step; the
  // runtime-injected subagent tools in the subagent scenario.
  const { ctx, home } = await scenario({
    answers: [
      { answer: { text: 'three kinds', toolCalls: [
        { name: 'add-numbers', args: { a: 20, b: 22 } }, { name: 'summarize', args: { subject: 'the brief' } }, { name: 'handoff-agent', args: {} },
      ] } },
      { match: 'Summarize the brief', answer: { text: 'a summary of the brief' } },
      { match: 'You are the handoff agent.', answer: { text: 'the handoff agent answers' } },
    ],
  });
  const results = kind(ctx.taskId, 'tool').map(t => t.toolResults[0]);
  assert.deepEqual(results, [
    { name: 'add-numbers', status: 'success', result: 42 },
    { name: 'summarize', status: 'success', result: { text: 'a summary of the brief' } },
    { name: 'handoff-agent', status: 'success', result: { handoff: 'handoff-agent' } },
  ]);
  assert.ok(home.starts().some(s => s.structured && s.prompt.startsWith('Summarize the brief.')), 'the prompt tool ran as a structured turn');
  const models = kind(ctx.taskId, 'model');
  assert.deepEqual(models.map(m => m.detail.agent), ['prompt-agent', 'handoff-agent'], 'the next step is the handoff agent\'s');
  const child = await childRun();
  const lifecycle = kind(child.ctx.taskId, 'tool').map(t => t.detail.name);
  assert.deepEqual(lifecycle, ['set-value', 'subagent_create', 'subagent_create', 'subagents']);
  assert.equal(kind(child.ctx.taskId, 'tool')[1].toolResults[0].status, 'success');
});

test('CP-15 | Create child threads with parent linkage (§7)', async () => {
  const { ctx, child } = await childRun();
  const record = await fetch(`${core.url}/a2a/threads/${child.id}`, { headers: { Authorization: `Bearer ${ctx.token}` } }).then(r => r.json());
  assert.equal(record.parentId, ctx.taskId);
  assert.equal(record.as, 'helper');
  assert.equal(record.project, ctx.project);
  const created = kind(ctx.taskId, 'tool')[1].toolResults[0].result;
  assert.equal(created.id, child.id);
  assert.equal(created.parentId, ctx.taskId);
});

test('CP-16 | Keep child registry entries keyed by relationship name (`as`) (§7)', async () => {
  const { ctx, child } = await childRun();
  const listed = kind(ctx.taskId, 'tool')[3].toolResults[0];
  assert.deepEqual(listed.result.helper.map(c => c.id), [child.id], 'listed under its relationship name');
  const parent = await fetch(`${core.url}/a2a/threads/${ctx.taskId}`, { headers: { Authorization: `Bearer ${ctx.token}` } }).then(r => r.json());
  assert.deepEqual(parent.children.map(c => [c.id, c.as]), [[child.id, 'helper']]);
});

test('CP-17 | Expose parent and child lookup through `ThreadState` (§7)', async () => {
  const { ctx, child, seen } = await childRun();
  assert.equal(seen.parentId, ctx.taskId, 'the child read its parent through ThreadState');
  assert.deepEqual(kind(ctx.taskId, 'tool')[3].toolResults[0].result.helper.map(c => c.id), [child.id], 'the parent read its children through ThreadState');
});

test('CP-18 | Inject the built-in lifecycle tools for a prompt-backed side\'s non-hidden relationships (§7)', async () => {
  const { ctx } = await childRun();
  assert.deepEqual(kind(ctx.taskId, 'model')[0].context.tools.slice(-3), ['subagents', 'subagent_create', 'subagent_message']);
  const { ctx: plain } = await scenario({ agent: 'steps-agent', tools: ['add-numbers'], answers: [{ answer: { text: 'no tools' } }] });
  assert.deepEqual(kind(plain.taskId, 'model')[0].context.tools, ['add-numbers'], 'a side with no relationship has no lifecycle tool');
});

test('CP-19 | Return a tool error with guidance for a creation beyond `maxInstances` (§7)', async () => {
  const { ctx } = await childRun();
  const second = kind(ctx.taskId, 'tool')[2].toolResults[0];
  assert.equal(second.status, 'error');
  assert.match(second.result, /the relationship "helper" allows at most 1 instance/);
  assert.match(second.result, /subagent_message/);
  assert.equal(core.thread(ctx.taskId).children.length, 1, 'no second child');
});

test('CP-20 | Persist a child\'s initial arguments with its metadata (§7.4; the page writes lower-case "must")', async () => {
  const { ctx, child } = await childRun();
  const record = await fetch(`${core.url}/a2a/threads/${child.id}`, { headers: { Authorization: `Bearer ${ctx.token}` } }).then(r => r.json());
  assert.deepEqual(record.arguments, { message: 'AFTER THE PARENT\nwork on the brief', attachments: ['brief.txt'] });
});

test('CP-21 | Copy referenced attachments from the parent\'s file system to the child\'s, with child-local paths (§8.1)', async () => {
  const { home, child, seen } = await childRun();
  const local = path.join(home.threadDir(child.id), 'attachments', 'brief.txt');
  assert.deepEqual(seen.given, [{ path: local, text: 'the parent\'s brief' }], 'the child read its own copy, at its own path');
});

test('CP-22 | Convert a child\'s completion or failure to a queued parent message, copying its attachments to the parent (§8.2)', async () => {
  const { ctx, home, child } = await childRun();
  const queued = steps(ctx.taskId).flatMap(s => s.messages || []).find(m => m?.metadata?.subagent?.id === child.id);
  assert.equal(queued.metadata.subagent.outcome, 'completed');
  assert.match(queued.parts[0].text, new RegExp(`child ${child.id} done`));
  const parentDir = path.join(home.threadDir(ctx.taskId), 'attachments');
  assert.deepEqual(queued.attachments, [path.join(parentDir, 'result.txt'), path.join(parentDir, 'seen.json')]);
  assert.equal(fs.readFileSync(queued.attachments[0], 'utf8'), `result of ${child.id}`);
});

test('CP-23 | A session end (stop, fail, error or turn cap) does not terminate a child thread (§10)', async () => {
  const { ctx, child, reports } = await childRun();
  const childSteps = steps(child.id);
  assert.equal(childSteps.length, 1);
  assert.equal(childSteps[0].outcome, 'completed');
  assert.ok(reports[0].at < time(childSteps[0].endedAt), 'the child ended after the parent\'s session did');
  assert.equal(reports[0].status, 'completed');
});

test('CP-24 | A single thread does not execute multiple concurrent flows (§11; §16)', async () => {
  // Two runtimes, as two processes, given one thread at once: one flow runs
  // at a time.
  const ctx = setup();
  const home = stubHome();
  const one = envelopeFor(ctx, 'STUB sleep 500\nfrom one', 'backend-agent', ['read-file']);
  const two = envelopeFor(ctx, 'STUB sleep 500\nfrom two', 'backend-agent', ['read-file']);
  await Promise.all([
    drive(home, core, { token: ctx.token, project: ctx.project, holder: 'runtime-one', dispatches: [{ envelope: one }] }),
    drive(home, core, { token: ctx.token, project: ctx.project, holder: 'runtime-two', dispatches: [{ envelope: two }] }),
  ]);
  assert.deepEqual(home.calls().map(c => c.kind), ['start', 'end', 'start', 'end'], 'the flows never overlap');
  const turns = steps(ctx.taskId);
  assert.equal(turns.length, 2);
  assert.ok(time(turns[0].endedAt) <= time(turns[1].startedAt));
});

test('CP-25 | Values persist to durable per-thread storage that survives execution boundaries (key-value store section)', async () => {
  const ctx = setup('cp25');
  await valuesTurn(ctx, stubHome(), [{ op: 'set', key: 'kept', value: { n: 1 } }]);
  // A second driver is a new runtime process: the value is read back.
  assert.deepEqual(await valuesTurn(ctx, stubHome(), [{ op: 'get', key: 'kept' }]), [{ n: 1 }]);
});

test('CP-26 | A value `setValue` writes is visible to every later `getValue`', async () => {
  const ctx = setup('cp26');
  const home = stubHome();
  assert.deepEqual(await valuesTurn(ctx, home, [
    { op: 'set', key: 'k', value: 1 }, { op: 'get', key: 'k' }, { op: 'set', key: 'k', value: 2 }, { op: 'get', key: 'k' },
  ]), [1, 2]);
  assert.deepEqual(await valuesTurn(ctx, home, [{ op: 'get', key: 'k' }]), [2], 'and in a later turn');
});

test('CP-27 | Each thread has its own key space, unreadable by any other', async () => {
  const a = setup('cp27');
  const b = { ...a, taskId: crypto.randomUUID() };
  core.addThread(b.taskId, a.project);
  await valuesTurn(a, stubHome(), [{ op: 'set', key: 'mine', value: 'a' }]);
  assert.deepEqual(await valuesTurn(b, stubHome(), [{ op: 'get', key: 'mine' }]), [null], 'another thread reads its own key space');
  // A thread of another project is refused.
  const other = setup('cp27other');
  const refused = await fetch(`${core.url}/a2a/tasks/${a.taskId}/values/mine`, { headers: { Authorization: `Bearer ${other.token}` } });
  assert.equal(refused.status, 403);
});

test('CP-28 | Values round-trip with JSON-equivalent structure', async () => {
  const ctx = setup('cp28');
  const value = { list: [1, 'two', { three: [true, null, 3.5] }], nested: { empty: {}, none: [] }, text: 'é' };
  await valuesTurn(ctx, stubHome(), [{ op: 'set', key: 'v', value }]);
  assert.deepEqual(await valuesTurn(ctx, stubHome(), [{ op: 'get', key: 'v' }]), [value]);
});

test('CP-29 | `getValue` returns `null` for an unset key', async () => {
  const ctx = setup('cp29');
  assert.deepEqual(await valuesTurn(ctx, stubHome(), [{ op: 'get', key: 'never-set' }]), [null]);
});

test('CP-30 | `setValue(key, null)` and `setValue(key, undefined)` delete the key', async () => {
  const ctx = setup('cp30');
  const read = await valuesTurn(ctx, stubHome(), [
    { op: 'set', key: 'a', value: 1 }, { op: 'set', key: 'a', value: null }, { op: 'get', key: 'a' },
    { op: 'set', key: 'b', value: 2 }, { op: 'unset', key: 'b' }, { op: 'get', key: 'b' },
  ]);
  assert.deepEqual(read, [null, null]);
  const stored = core.thread(ctx.taskId).values;
  assert.ok(!stored.has('a') && !stored.has('b'), 'both keys are deleted from the store');
});

test('CP-31 | Values are never copied, inherited or synchronized between threads', async () => {
  const { ctx, child, seen } = await childRun();
  assert.equal(core.thread(ctx.taskId).values.get('shared'), 'the parent\'s');
  assert.equal(seen.shared, null, 'the child created after its parent set the key reads null for it');
  assert.equal(core.thread(child.id).values.size, 0, 'nothing was copied to the child');
});

test('CP-32 | A prompt-backed side\'s step runs in order: drain the queue, assemble the context, call the model, persist the response, execute tool calls sequentially, persist the results, evaluate stop conditions (§3)', async () => {
  const { ctx, home, late } = await injectRun();
  const all = steps(ctx.taskId).filter(s => s.detail?.kind);
  // The second step: drain (the queued record), assemble and call (the
  // model record), persist the response, run the tool calls, persist the
  // results, evaluate the stop.
  const second = kind(ctx.taskId, 'model')[1];
  const drained = all.find(s => s.detail.kind === 'queued' && (s.messages || []).some(m => m.messageId === late.messageId));
  assert.ok(drained.seq < second.seq, 'the queue is drained before the context is assembled');
  assert.ok(second.context, 'the context is assembled and recorded before the call');
  const call = home.starts().filter(s => s.structured)[1];
  assert.ok(call.steps.some(s => s.id === drained.id && s.endedAt), 'the drained message is persisted before the model is called');
  const first = kind(ctx.taskId, 'model')[0];
  const tool = kind(ctx.taskId, 'tool')[0];
  assert.ok(time(first.endedAt) <= time(tool.startedAt), 'the response is persisted before the tool runs');
  assert.ok(time(tool.endedAt) <= time(drained.startedAt), 'the result is persisted before the next step');
  assert.equal(second.stop, 'response', 'the stop is evaluated: stopOnResponse ends the turn on an answer with no tool call');
});
