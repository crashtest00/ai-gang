// Runs the step loop on a plan of dispatches, outside the runtime's consumer,
// for the tests of a session's turns (Agent Runtime REQ-08). The plan, a JSON
// argument, names Core's URL, the project's token and each dispatch with the
// messages to queue to its session once its first turn is running. Prints
// the reports the loop published as JSON to the file named by the second
// argument; stdout carries the runtime's own log lines, as it does in the
// runtime. A test runs this in a child process
// with a HOME of its own, since a turn installs its skills under HOME.
import fs from 'node:fs';
import { createCoreClient } from '../core-client.ts';
import { createLoop } from '../loop.ts';

const plan = JSON.parse(process.argv[2]);
const reports: any[] = [];
const loop = createLoop({
  core: createCoreClient({ baseUrl: plan.coreUrl, token: plan.token }),
  project: plan.project,
  redisHost: 'localhost',
  token: plan.token,
  holder: 'loop-driver',
  timings: { leaseRenewMs: 200, leaseTtlMs: 2000, leaseWaitMs: 100, turnWallMs: 60000, cancelGraceMs: 500 },
  async report(envelope, status, messageId) { reports.push({ correlationId: envelope.messageId, messageId, ...status }); },
});

for (const dispatch of plan.dispatches) {
  const running = loop.runDispatch(dispatch.envelope);
  if (dispatch.inject.length) {
    while (!loop.injectMessage(dispatch.envelope.taskId, dispatch.inject[0])) await new Promise(r => setTimeout(r, 10));
    for (const message of dispatch.inject.slice(1)) loop.injectMessage(dispatch.envelope.taskId, message);
  }
  await running;
}
fs.writeFileSync(process.argv[3], JSON.stringify(reports));
