// The side a step runs (Agent Runtime REQ-06): a handler side runs its own
// module's handler, a handler that throws fails its turn only, a
// non-standard agent runs one harness turn, and an agent no installed module
// offers fails its turn. Run by the conformance driver against the fake Core.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startFakeCore } from './fake-core.js';
import { dispatchPrompt, removeScratch, taskEnvelope } from './support.js';
import { drive, stubHome } from '../conformance/support.js';

let core;
before(async () => { core = await startFakeCore(); });
after(async () => { await core.close(); removeScratch(); });

async function dispatch(agent, body = 'STUB sleep 10\nwork', tools = ['read-file']) {
  const project = `sides-${crypto.randomUUID().slice(0, 8)}`;
  const token = core.addProject(project);
  const taskId = crypto.randomUUID();
  core.addThread(taskId, project);
  const home = stubHome();
  const { reports } = await drive(home, core, { token, project, dispatches: [{ envelope: taskEnvelope(project, taskId, dispatchPrompt(body, { agent, tools })) }] });
  return { home, reports, steps: core.thread(taskId).steps };
}

test('REQ-06: a handler side runs harness_turn from its own module\'s handlers: one harness turn launched by the binding\'s launch', async () => {
  const { home, steps, reports } = await dispatch('backend-agent');
  const [start] = home.starts();
  assert.equal(home.starts().length, 1);
  assert.equal(start.structured, false);
  assert.deepEqual(start.argv.slice(0, 4), ['--print', '--dangerously-skip-permissions', '--model', 'model-one']);
  assert.deepEqual([steps[0].detail.side, steps[0].detail.handler, steps[0].outcome], ['handler', 'harness_turn', 'completed']);
  assert.equal(reports[0].status, 'completed');
});

test('REQ-06: a handler that throws fails its turn only, with one failed report', async () => {
  const { home, steps, reports } = await dispatch('throwing-agent');
  assert.equal(home.starts().length, 0);
  assert.deepEqual([steps[0].outcome, steps[0].detail.reason, steps[0].detail.diagnostic], ['failed', 'handler_error', 'the handler threw']);
  assert.deepEqual(reports.map(r => [r.status, r.reason]), [['failed', 'handler_error']]);
});

test('REQ-14: a non-standard agent runs its dispatch as one harness turn', async () => {
  const { home, steps } = await dispatch('ns-agent');
  assert.equal(home.starts().length, 1);
  assert.deepEqual([steps[0].detail.side, steps[0].outcome], ['harness', 'completed']);
});

test('REQ-06: an agent no installed module offers fails its turn, naming the agent', async () => {
  const { home, steps } = await dispatch('ghost-agent');
  assert.equal(home.starts().length, 0);
  assert.equal(steps[0].detail.reason, 'unknown_agent');
  assert.match(steps[0].detail.diagnostic, /"ghost-agent"/);
});
