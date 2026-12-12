'use strict';

/**
 * Tests for streams.js's reclaim lease (BF-052), against the real test Redis
 * (services/core/docker-compose.test.yml, redis://localhost:16399 — start it
 * first if it is not already up; never `down` it).
 *
 * Every test drives createConsumer — the consumer setup/subscriber.js runs —
 * through real XREADGROUP/XPENDING/XCLAIM traffic, with millisecond overrides
 * of leaseMs, retryDelayMs and reclaimIntervalMs in place of the 35-minute
 * and 10-minute defaults. The killed consumer is a real child process
 * SIGKILLed mid-handler, so its entry is left pending exactly as a dead
 * container leaves it.
 *
 * Each test uses a stream name of its own and deletes every key it wrote,
 * rather than flushing a database other suites share. Run through
 * setup/commons/tools/test.sh, which holds the shared suite lock.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const { createClient } = require('redis');
const { buildEnvelope, KIND } = require('./envelope');
const { createConsumer, ensureGroup, publish } = require('./streams');

const REDIS_URL = process.env.REDIS_TEST_URL || 'redis://localhost:16399';
const STREAMS_PATH = path.join(__dirname, 'streams.js');

let client;

before(async () => {
  client = createClient({ url: REDIS_URL });
  await client.connect();
});

after(async () => {
  await client.quit();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function names() {
  const stream = `aigang:test:streams-lease:${crypto.randomUUID()}`;
  return { stream, group: 'lease-test' };
}

async function cleanup(stream, group) {
  await client.del([
    stream,
    `${stream}:dead`,
    `aigang:attempts:${stream}:${group}`,
    `aigang:retryable:${stream}:${group}`,
    `aigang:health:${stream}:${group}`,
  ]);
}

function taskEnvelope() {
  return buildEnvelope({
    kind: KIND.TASK,
    project: 'lease-test',
    taskId: `task-${crypto.randomUUID()}`,
    contextId: `ctx-${crypto.randomUUID()}`,
    payload: {},
  });
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(20);
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
}

async function pendingCount(stream, group) {
  const summary = await client.xPending(stream, group);
  return summary.pending;
}

test('a handler slower than retryDelayMs, inside leaseMs, is handled once', async () => {
  const { stream, group } = names();
  const retryDelayMs = 200;
  const leaseMs = 3000;
  const handlerMs = 1200;   // six times retryDelayMs, well inside leaseMs
  const calls = [];
  const slowHandler = (consumer) => async (envelope) => {
    calls.push({ consumer, messageId: envelope.messageId });
    await sleep(handlerMs);
  };
  const options = { stream, group, retryDelayMs, leaseMs, reclaimIntervalMs: 50, blockMs: 100 };

  // Two consumers in one group: whichever reads the entry runs the slow
  // handler, and both run reclaim every 50 ms while it does — the shape in
  // which the old XAUTOCLAIM-at-retryDelayMs claimed a running entry again.
  await ensureGroup(client, stream, group);
  const a = createConsumer(client, { ...options, consumerName: 'a', handler: slowHandler('a') });
  const b = createConsumer(client, { ...options, consumerName: 'b', handler: slowHandler('b') });
  try {
    await a.start();
    await b.start();
    const envelope = taskEnvelope();
    await publish(client, stream, envelope);

    await waitFor(async () => calls.length >= 1 && (await pendingCount(stream, group)) === 0,
      handlerMs + 2000, 'the entry to be handled and acked');
    // Keep reclaim running past the handler's end: a duplicate claimed
    // while it ran would start here.
    await sleep(500);

    assert.equal(calls.length, 1, `handled ${calls.length} times: ${JSON.stringify(calls)}`);
    assert.equal(calls[0].messageId, envelope.messageId);
    assert.equal(await pendingCount(stream, group), 0);
  } finally {
    await a.stop();
    await b.stop();
    await cleanup(stream, group);
  }
});

// The child: one consumer whose handler announces it has started and then
// never returns, so it is still mid-handler when the parent SIGKILLs it.
const CHILD_SOURCE = `
const { createClient } = require('redis');
const { createConsumer } = require(${JSON.stringify(STREAMS_PATH)});
(async () => {
  const [url, stream, group] = process.argv.slice(1);
  const client = createClient({ url });
  await client.connect();
  const consumer = createConsumer(client, {
    stream, group, consumerName: 'doomed',
    leaseMs: 60000, retryDelayMs: 60000, reclaimIntervalMs: 60000, blockMs: 100,
    handler: async (envelope) => {
      process.stdout.write('started ' + envelope.messageId + '\\n');
      await new Promise(() => {});
    },
  });
  await consumer.start();
  process.stdout.write('ready\\n');
})().catch((err) => { console.error(err); process.exit(1); });
`;

function spawnDoomedConsumer(stream, group) {
  const child = spawn(process.execPath, ['-e', CHILD_SOURCE, REDIS_URL, stream, group], {
    env: process.env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let out = '';
  const lines = [];
  child.stdout.on('data', (chunk) => {
    out += chunk;
    let i;
    while ((i = out.indexOf('\n')) >= 0) {
      lines.push(out.slice(0, i));
      out = out.slice(i + 1);
    }
  });
  return { child, lines };
}

test("a killed consumer's entry is reclaimed after leaseMs, and not before", async () => {
  const { stream, group } = names();
  const leaseMs = 1500;
  const retryDelayMs = 100;   // far shorter than the lease: must not apply
  await ensureGroup(client, stream, group);

  const { child, lines } = spawnDoomedConsumer(stream, group);
  const exited = new Promise((r) => child.once('exit', r));
  const survivorCalls = [];
  const survivor = createConsumer(client, {
    stream, group, consumerName: 'survivor',
    leaseMs, retryDelayMs, reclaimIntervalMs: 50, blockMs: 100,
    handler: async (envelope) => { survivorCalls.push({ at: Date.now(), messageId: envelope.messageId }); },
  });

  try {
    await waitFor(() => lines.includes('ready'), 10000, 'the child consumer to start');
    const envelope = taskEnvelope();
    await publish(client, stream, envelope);
    await waitFor(() => lines.includes(`started ${envelope.messageId}`), 5000, 'the child handler to start');

    // Its delivery time, as Redis measures the lease.
    const [owned] = await client.xPendingRange(stream, group, '-', '+', 1);
    assert.equal(owned.consumer, 'doomed');
    const deliveredAt = Date.now() - owned.millisecondsSinceLastDelivery;

    child.kill('SIGKILL');
    await exited;

    // Only now does a live consumer join; it reads no new entries, so the
    // abandoned one can reach it only through reclaim.
    await survivor.start();
    await waitFor(() => survivorCalls.length >= 1, leaseMs + 3000, 'the survivor to reclaim the entry');

    const [call] = survivorCalls;
    assert.equal(call.messageId, envelope.messageId);
    assert.ok(call.at - deliveredAt >= leaseMs,
      `reclaimed ${call.at - deliveredAt} ms after delivery, before leaseMs (${leaseMs} ms)`);
    await waitFor(async () => (await pendingCount(stream, group)) === 0, 2000, 'the reclaimed entry to be acked');
    assert.equal(survivorCalls.length, 1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await survivor.stop();
    await cleanup(stream, group);
  }
});

test('a transient failure is still retried after retryDelayMs, not leaseMs', async () => {
  const { stream, group } = names();
  const retryDelayMs = 200;
  const leaseMs = 60000;
  const attempts = [];
  await ensureGroup(client, stream, group);
  const consumer = createConsumer(client, {
    stream, group, consumerName: 'c',
    leaseMs, retryDelayMs, reclaimIntervalMs: 50, blockMs: 100,
    handler: async (envelope, { attemptNumber }) => {
      attempts.push(attemptNumber);
      if (attemptNumber === 1) throw new Error('transient');
    },
  });
  try {
    await consumer.start();
    await publish(client, stream, taskEnvelope());
    await waitFor(async () => attempts.length >= 2 && (await pendingCount(stream, group)) === 0,
      5000, 'the retry to succeed');
    assert.deepEqual(attempts, [1, 2]);
    assert.equal(await client.hLen(`aigang:retryable:${stream}:${group}`), 0);
  } finally {
    await consumer.stop();
    await cleanup(stream, group);
  }
});
