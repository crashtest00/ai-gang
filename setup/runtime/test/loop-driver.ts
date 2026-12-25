// Runs the step loop on a plan of dispatches, outside the runtime's consumer,
// for the tests of a session's turns (Agent Runtime REQ-08). The plan, a JSON
// argument, names Core's URL, the project's token and each dispatch with the
// messages to queue to its session once its first turn is running, and,
// optionally (`injectWhileEnding`), the messages to queue while the end of
// the session's first step is being recorded in Core. Prints the reports the
// loop published as JSON to the file named by the second argument, and
// whether the loop accepted each `injectWhileEnding` message to
// `<file>.accepted.json`; stdout carries the runtime's own log lines, as it
// does in the runtime. A test runs this in a child process
// with a HOME of its own, since a turn installs its skills under HOME.
import fs from 'node:fs';
import { createCoreClient } from '../core-client.ts';
import { createLoop } from '../loop.ts';

const plan = JSON.parse(process.argv[2]);
const reports: any[] = [];
const accepted: boolean[] = [];
const core = createCoreClient({ baseUrl: plan.coreUrl, token: plan.token });
// The messages to queue while a step's end is being recorded, by thread:
// queued once, when the first step of that thread ends.
const whileEnding = new Map<string, any[]>();
const endStep = core.endStep.bind(core);
core.endStep = async (taskId: string, stepId: string, record: Record<string, unknown>) => {
  const messages = whileEnding.get(taskId);
  if (messages) {
    whileEnding.delete(taskId);
    for (const message of messages) accepted.push(loop.injectMessage(taskId, message));
  }
  return endStep(taskId, stepId, record);
};
const loop = createLoop({
  core,
  project: plan.project,
  redisHost: 'localhost',
  token: plan.token,
  holder: 'loop-driver',
  timings: { leaseRenewMs: 200, leaseTtlMs: 2000, leaseWaitMs: 100, turnWallMs: 60000, cancelGraceMs: 500, stepEndRetryMs: 1000 },
  async report(envelope, status, messageId) { reports.push({ correlationId: envelope.messageId, messageId, ...status }); },
});

for (const dispatch of plan.dispatches) {
  if (dispatch.injectWhileEnding?.length) whileEnding.set(dispatch.envelope.taskId, dispatch.injectWhileEnding);
  const running = loop.runDispatch(dispatch.envelope);
  if (dispatch.inject.length) {
    while (!loop.injectMessage(dispatch.envelope.taskId, dispatch.inject[0])) await new Promise(r => setTimeout(r, 10));
    for (const message of dispatch.inject.slice(1)) loop.injectMessage(dispatch.envelope.taskId, message);
  }
  await running;
}
fs.writeFileSync(process.argv[3], JSON.stringify(reports));
fs.writeFileSync(`${process.argv[3]}.accepted.json`, JSON.stringify(accepted));
