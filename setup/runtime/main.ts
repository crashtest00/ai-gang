// The Standard Agents runtime's process (Agent Runtime REQ-03 to REQ-08,
// REQ-13, REQ-14): it consumes this project's agent-dispatch streams, as the
// subscriber's consumer loop does, and runs each dispatch as steps on its
// thread, whose records live in Core.
//
// Required environment:
//   PROJECT_NAME            the project's canonical name, which a task
//                           envelope's `project` carries
//   REDIS_HOST, REDIS_PORT  the platform's Redis (port 6379 by default)
//   VERTAIR_CORE_TOKEN      the project's own token for Core's API; without
//                           it, the file named for the project in
//                           /run/secrets/core/ (the PM Agents container)
// Optional:
//   VERTAIR_CORE_URL        Core's API, http://core:9100 by default
//   AGENT_CHANNEL_SUFFIX, AGENT_CHANNEL_SUFFIXES, VERTAIR_MODULES_PATH
//                           which agents' streams are consumed, as for the
//                           subscriber (setup/channel-suffixes.js)
//   AGENT_DISPLAY_NAME      the label in task-status reports
//   VERTAIR_SESSION_LAUNCHER  the PM Agents container's launcher
//   VERTAIR_RUNTIME_TIMINGS a JSON object overriding the timings below, in
//                           milliseconds; for tests
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { checkoutDir } from './checkout.ts';
import { createCoreClient, readProjectToken } from './core-client.ts';
import { clearEngine } from './engine.ts';
import { removeHomeSkills } from './launch.ts';
import { createLoop } from './loop.ts';
import { createQueue } from './queue.ts';
import { checkLeftTrees, removeEndedTrees, treesRoot } from './trees.ts';
import { endLeftTurn } from './turn.ts';
import { checkVerifierUser } from './verifier-user.ts';

const require = createRequire(import.meta.url);
const { createClient } = require('redis');
const { buildEnvelope, KIND } = require('../commons/tools/envelope.js');
const { ensureGroup, createConsumer, publish } = require('../commons/tools/streams.js');
const { pruneSnapshotRoot } = require('../dispatch-snapshot.js');
const { suffixesOrExit } = require('../channel-suffixes.js');

const DEFAULT_TIMINGS = {
  // REQ-05: the thread lease is renewed every 30 seconds, and lasts three
  // renewals; a lease another flow holds is asked for again every 5 seconds.
  leaseRenewMs: 30 * 1000,
  leaseTtlMs: 90 * 1000,
  leaseWaitMs: 5 * 1000,
  // REQ-08: each turn's wall-clock cap, today's 30 minutes.
  turnWallMs: 30 * 60 * 1000,
  // A cancelled turn's processes get this long after SIGTERM before SIGKILL.
  cancelGraceMs: 5 * 1000,
  // A step's end that Core does not answer, or answers with a 5xx, is sent
  // again for this long. With the last try's own 15 seconds (core-client.ts)
  // that is 60 seconds, which is what a thread lease has left at least when an
  // outage begins, so the tries are over before a redelivered entry can take
  // the thread.
  stepEndRetryMs: 45 * 1000,
  // The stream's own lease and reclaim, as built (streams.js's DEFAULTS).
  streamLeaseMs: 35 * 60 * 1000,
  streamReclaimMs: 60 * 1000,
  streamRetryDelayMs: 10 * 60 * 1000,
  // The time between two passes over the writers' working trees (Writer
  // Working Trees REQ-04).
  treePassMs: 10 * 60 * 1000,
};

function timings() {
  const raw = process.env.VERTAIR_RUNTIME_TIMINGS;
  if (!raw) return DEFAULT_TIMINGS;
  const overrides = JSON.parse(raw);
  for (const [name, value] of Object.entries(overrides)) {
    if (!(name in DEFAULT_TIMINGS) || typeof value !== 'number' || !(value > 0)) {
      throw new Error(`VERTAIR_RUNTIME_TIMINGS: "${name}" is not a timing, or not a positive number`);
    }
  }
  return { ...DEFAULT_TIMINGS, ...overrides };
}

async function main() {
  const projectName = process.env.PROJECT_NAME;
  if (!projectName) {
    console.error('[runtime] PROJECT_NAME env var is required');
    process.exit(1);
  }
  const project = projectName.toLowerCase();
  const redisHost = process.env.REDIS_HOST || 'localhost';
  const redisUrl = `redis://${redisHost}:${process.env.REDIS_PORT || 6379}`;
  const displayName = process.env.AGENT_DISPLAY_NAME || projectName;
  const gatewayStream = `vertair:gateway:${project}`;
  const config = timings();
  let token: string;
  try {
    token = readProjectToken(project);
  } catch (err: any) {
    console.error(`[runtime] ${err.message}`);
    process.exit(1);
  }
  const suffixes = suffixesOrExit(process.env);

  const core = createCoreClient({ baseUrl: process.env.VERTAIR_CORE_URL || 'http://core:9100', token });
  const client = createClient({ url: redisUrl });
  client.on('error', (err: Error) => console.error('[runtime] Redis error:', err));
  await client.connect();
  console.log(`[runtime] Connected to ${redisUrl} for project ${projectName}`);

  try {
    removeHomeSkills();
  } catch (err: any) {
    console.error(`[runtime] Could not remove the skills an earlier version left in this user's home: ${err.message}`);
  }

  // The snapshot root is swept once, before the first consumer starts. What a
  // runtime that is gone left there is removed, its turn's processes ended
  // first; a live runtime's directories are left alone.
  let unconfirmed = (_threadId: string): string | null => null;
  try {
    const swept = await pruneSnapshotRoot((left: any) => endLeftTurn(left, config.cancelGraceMs));
    if (swept.removed.length) console.log(`[runtime] Removed ${swept.removed.length} commons snapshot(s) left behind by an earlier process`);
    for (const { name, threadId, survivors, error } of swept.kept) {
      console.error(`[runtime] Left dispatch directory ${name}${threadId ? ` of thread ${threadId}` : ''} in place: `
        + (error ?? `the end of processes ${survivors.join(', ')} cannot be confirmed`));
    }
    // A directory with no thread in its record may be any lost session's.
    unconfirmed = threadId => swept.kept
      .filter((left: any) => !left.threadId || left.threadId === threadId)
      .map(({ name, survivors, error }: any) => (error
        ? `it could not be confirmed that the processes of ${name} ended: ${error}`
        : `it could not be confirmed that its processes ${survivors.join(', ')} ended`))
      .join('; ') || null;
  } catch (err: any) {
    console.error(`[runtime] Could not sweep the snapshot root: ${err.message}`);
    unconfirmed = () => `it could not be confirmed that its processes ended: ${err.message}`;
  }

  const consumerName = process.env.HOSTNAME || `${projectName}-container`;
  const holder = `${consumerName}/${process.pid}/${crypto.randomUUID().slice(0, 8)}`;
  let stopping = false;

  // The writers' working trees (Writer Working Trees REQ-04, REQ-05). Those an
  // earlier runtime left in use are freed or held, after the sweep has ended
  // what it could, and the first pass removes those of items that left flight,
  // both before the first consumer starts.
  if (checkoutDir() && !fs.existsSync(treesRoot())) {
    console.error(`[runtime] There is no trees directory at ${treesRoot()}: every writer of this project fails until its compose file mounts one`);
  }
  if (checkoutDir()) {
    await checkVerifierUser().catch(err => console.error(`[runtime] Every verifier of this project fails: ${err.message}`));
    await clearEngine();
  }
  const passOverTrees = () => removeEndedTrees({ core, holder: `${holder}/trees`, leaseTtlMs: config.leaseTtlMs, stopping: () => stopping });
  await checkLeftTrees();
  await passOverTrees();
  let pass: Promise<void> = Promise.resolve();
  let passTimer: NodeJS.Timeout;
  const nextPass = () => {
    passTimer = setTimeout(() => { pass = passOverTrees().then(nextPass); }, config.treePassMs);
    passTimer.unref();
  };
  nextPass();

  const loop = createLoop({
    core,
    project,
    redisHost,
    token,
    holder,
    timings: config,
    async report(envelope, status, messageId) {
      const statusEnvelope = buildEnvelope({
        kind: KIND.TASK_STATUS,
        project,
        taskId: envelope.taskId,
        contextId: envelope.contextId,
        correlationId: envelope.messageId,
        messageId,
        payload: { ticket_key: envelope.taskId, agent_name: displayName, ...status },
      });
      await publish(client, gatewayStream, statusEnvelope);
    },
    unconfirmed,
  });
  const handler = createQueue({ project, runDispatch: envelope => loop.runDispatch(envelope) });

  const consumers: any[] = [];
  // An orderly stop (Concurrent Sessions REQ-11): no further entry is
  // started, every running handler is waited for, and only then is the
  // connection that carries their acknowledgements closed.
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log('[runtime] Shutting down — stopping consumers cleanly');
    loop.stop();
    clearTimeout(passTimer);
    await Promise.all([pass, ...consumers.map(c => c.stop())]);
    await client.quit();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  for (const suffix of suffixes) {
    const stream = `vertair:agent:${project}:${suffix}`;
    const group = `agent-${suffix}`;
    await ensureGroup(client, stream, group);
    consumers.push(createConsumer(client, {
      stream,
      group,
      consumerName,
      handler,
      onGiveUp: (envelope: any, { error }: { error: string }) => loop.giveUp(envelope, error),
      leaseMs: config.streamLeaseMs,
      reclaimIntervalMs: config.streamReclaimMs,
      retryDelayMs: config.streamRetryDelayMs,
    }));
  }

  // What an earlier process of this name left is taken back from every
  // stream before a new entry is read from any (Concurrent Sessions REQ-09).
  for (const consumer of consumers) {
    if (!stopping) await consumer.takeBack();
  }
  for (const [i, consumer] of consumers.entries()) {
    if (stopping) return;
    await consumer.start();
    console.log(`[runtime] Consuming vertair:agent:${project}:${suffixes[i]} as agent-${suffixes[i]}/${consumerName}`);
  }
}

main().catch(err => {
  console.error('[runtime] Fatal error:', err);
  process.exit(1);
});
