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
import { createRequire } from 'node:module';
import { createCoreClient, readProjectToken } from './core-client.ts';
import { removeHomeSkills } from './launch.ts';
import { createLoop } from './loop.ts';
import { createQueue } from './queue.ts';
import { endLeftTurn } from './turn.ts';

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
  // The stream's own lease and reclaim, as built (streams.js's DEFAULTS).
  streamLeaseMs: 35 * 60 * 1000,
  streamReclaimMs: 60 * 1000,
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
  try {
    const swept = await pruneSnapshotRoot((left: any) => endLeftTurn(left, config.cancelGraceMs));
    if (swept.removed.length) console.log(`[runtime] Removed ${swept.removed.length} commons snapshot(s) left behind by an earlier process`);
    for (const { name, threadId, survivors, error } of swept.kept) {
      console.error(`[runtime] Left dispatch directory ${name}${threadId ? ` of thread ${threadId}` : ''} in place: `
        + (error ?? `the end of processes ${survivors.join(', ')} cannot be confirmed`));
    }
  } catch (err: any) {
    console.error(`[runtime] Could not sweep the snapshot root: ${err.message}`);
  }

  const consumerName = process.env.HOSTNAME || `${projectName}-container`;
  const loop = createLoop({
    core,
    project,
    redisHost,
    token,
    holder: `${consumerName}/${process.pid}/${crypto.randomUUID().slice(0, 8)}`,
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
  });
  const handler = createQueue({ project, runDispatch: envelope => loop.runDispatch(envelope) });

  const consumers: any[] = [];
  for (const suffix of suffixes) {
    const stream = `vertair:agent:${project}:${suffix}`;
    const group = `agent-${suffix}`;
    await ensureGroup(client, stream, group);
    const consumer = createConsumer(client, {
      stream,
      group,
      consumerName,
      handler,
      leaseMs: config.streamLeaseMs,
      reclaimIntervalMs: config.streamReclaimMs,
    });
    await consumer.start();
    consumers.push(consumer);
    console.log(`[runtime] Consuming ${stream} as ${group}/${consumerName}`);
  }

  const shutdown = async () => {
    console.log('[runtime] Shutting down — stopping consumers cleanly');
    await Promise.all(consumers.map(c => c.stop()));
    await client.quit();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch(err => {
  console.error('[runtime] Fatal error:', err);
  process.exit(1);
});
