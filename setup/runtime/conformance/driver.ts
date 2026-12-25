// Runs the step loop on a plan of dispatches, outside the runtime's consumer,
// for the conformance suite (Agent Runtime REQ-02). The plan, a JSON
// argument, names Core's URL, the project's token and each dispatch, with
// the messages to queue to its session once the stub harness has started a
// given number of structured turns. Dispatches run one after another, or
// together when the plan says `parallel`. Once they are settled, the driver
// stays until the plan's `until` holds (a value is set, or every child of a
// thread has ended and its completion reached the parent), so a child thread
// that outlives its parent's session runs to its end. Each dispatch that is
// settled, its report published, is marked by the file `settled-<thread>` in
// the temporary directory, which the test module's child can wait for. Prints
// the reports the loop published as JSON.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCoreClient } from '../core-client.ts';
import { createLoop } from '../loop.ts';

// The runtime logs to standard output; the reports alone go there here.
console.log = (...args: unknown[]) => console.error(...args);

const plan = JSON.parse(process.argv[2]);
const core = createCoreClient({ baseUrl: plan.coreUrl, token: plan.token });
const reports: any[] = [];
const loop = createLoop({
  core,
  project: plan.project,
  redisHost: 'localhost',
  token: plan.token,
  holder: plan.holder || 'conformance-driver',
  timings: { leaseRenewMs: 200, leaseTtlMs: 2000, leaseWaitMs: 50, turnWallMs: 60000, cancelGraceMs: 500, stepEndRetryMs: 1000 },
  async report(envelope, status, messageId) { reports.push({ correlationId: envelope.messageId, messageId, at: Date.now(), ...status }); },
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const structuredStarts = () => {
  const file = process.env.TEST_RECORD as string;
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    .filter(r => r.kind === 'start' && r.structured).length;
};

async function run(dispatch: any) {
  const running = loop.runDispatch(dispatch.envelope);
  for (const item of dispatch.inject || []) {
    while (structuredStarts() < (item.afterStarts ?? 0)) await sleep(10);
    while (!loop.injectMessage(dispatch.envelope.taskId, item.message)) await sleep(10);
  }
  await running;
  fs.writeFileSync(path.join(os.tmpdir(), `settled-${dispatch.envelope.taskId}`), '');
}

if (plan.parallel) await Promise.all(plan.dispatches.map(run));
else for (const dispatch of plan.dispatches) await run(dispatch);

async function holds(until: any): Promise<boolean> {
  if (until.kind === 'value') return (await core.getValue(until.threadId, until.key)) !== null;
  if (until.kind === 'children') {
    const parent = await core.readChild(until.threadId);
    if ((parent.children || []).length < until.count) return false;
    for (const c of parent.children) {
      const child = await core.readChild(c.id);
      if (!child.steps.length || child.steps.some((s: any) => !s.endedAt)) return false;
      const reached = parent.steps.some((s: any) => (s.messages || []).some((m: any) => m?.metadata?.subagent?.id === c.id));
      if (!reached) return false;
    }
    return true;
  }
  return true;
}
if (plan.until) {
  const deadline = Date.now() + (plan.lingerMs ?? 20000);
  while (!(await holds(plan.until))) {
    if (Date.now() > deadline) { process.stderr.write(`until ${JSON.stringify(plan.until)} did not hold\n`); process.exit(3); }
    await sleep(50);
  }
}
process.stdout.write(JSON.stringify(reports));
process.exit(0);
