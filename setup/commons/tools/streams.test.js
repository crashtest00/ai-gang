'use strict';

/**
 * Tests for streams.js's reclaim lease (BF-052), against the real test Redis
 * (services/core/docker-compose.test.yml, redis://localhost:16399 — start it
 * first if it is not already up; never `down` it).
 *
 * Every test drives createConsumer — the consumer setup/runtime/main.ts runs —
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
  const stream = `vertair:test:streams-lease:${crypto.randomUUID()}`;
  return { stream, group: 'lease-test' };
}

async function cleanup(stream, group) {
  await client.del([
    stream,
    `${stream}:dead`,
    `vertair:attempts:${stream}:${group}`,
    `vertair:retryable:${stream}:${group}`,
    `vertair:health:${stream}:${group}`,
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
  const [url, stream, group, leaseArg] = process.argv.slice(1);
  const leaseMs = Number(leaseArg || 60000);
  const client = createClient({ url });
  await client.connect();
  const consumer = createConsumer(client, {
    stream, group, consumerName: 'doomed',
    leaseMs, retryDelayMs: 60000, reclaimIntervalMs: 60000, blockMs: 100,
    handler: async (envelope) => {
      process.stdout.write('started ' + envelope.messageId + '\\n');
      await new Promise(() => {});
    },
  });
  await consumer.start();
  process.stdout.write('ready\\n');
})().catch((err) => { console.error(err); process.exit(1); });
`;

function spawnDoomedConsumer(stream, group, leaseMs) {
  const args = ['-e', CHILD_SOURCE, REDIS_URL, stream, group];
  if (leaseMs !== undefined) args.push(String(leaseMs));
  const child = spawn(process.execPath, args, {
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
    assert.equal(await client.hLen(`vertair:retryable:${stream}:${group}`), 0);
  } finally {
    await consumer.stop();
    await cleanup(stream, group);
  }
});

// --- The lease starts when the handler starts (BF-052, v7.0.1 audit row 9) --
//
// A live consumer heartbeats every entry it holds, from delivery until its
// handler returns, so no other consumer's reclaim can take an entry that is
// waiting its turn or running. These tests run a short leaseMs (heartbeat at a
// fifth of it) and a second consumer reclaiming every 50 ms throughout.

async function pendingOwners(stream, group) {
  const range = await client.xPendingRange(stream, group, '-', '+', 100);
  return range.map((e) => e.consumer);
}

test('an entry queued behind a slow handler in its batch is not reclaimed, and each entry is handled once', async () => {
  const { stream, group } = names();
  const leaseMs = 600;
  const firstHandlerMs = 4 * leaseMs;
  const calls = [];
  const options = { stream, group, leaseMs, retryDelayMs: 100, reclaimIntervalMs: 50, blockMs: 100 };
  await ensureGroup(client, stream, group);
  // Both entries exist before either consumer reads, so 'a' takes them in one
  // XREADGROUP batch and the second waits for the first's handler.
  const first = taskEnvelope();
  const second = taskEnvelope();
  await publish(client, stream, first);
  await publish(client, stream, second);

  const handler = (consumer) => async (envelope) => {
    calls.push({ consumer, messageId: envelope.messageId });
    if (envelope.messageId === first.messageId) await sleep(firstHandlerMs);
  };
  const a = createConsumer(client, { ...options, consumerName: 'a', handler: handler('a') });
  const b = createConsumer(client, { ...options, consumerName: 'b', handler: handler('b') });
  try {
    await a.start();
    await waitFor(() => calls.length >= 1, 5000, "a's first handler to start");
    assert.deepEqual(await pendingOwners(stream, group), ['a', 'a'], 'both entries delivered to a in one batch');
    // Only now does b join; it can reach the queued entry only by reclaim.
    await b.start();

    await waitFor(async () => calls.length >= 2 && (await pendingCount(stream, group)) === 0,
      firstHandlerMs + 3000, 'both entries to be handled and acked');
    await sleep(3 * leaseMs);   // a duplicate claimed late would run here

    assert.deepEqual(calls, [
      { consumer: 'a', messageId: first.messageId },
      { consumer: 'a', messageId: second.messageId },
    ]);
  } finally {
    await a.stop();
    await b.stop();
    await cleanup(stream, group);
  }
});

test("an entry waiting on another consumer's handler on one serial chain is not reclaimed", async () => {
  // The field shape: setup/runtime/main.ts gives a container one consumer per
  // stream, all with one name, and runs their handlers on one serial chain.
  const x = names();
  const y = names();
  const leaseMs = 600;
  const firstHandlerMs = 4 * leaseMs;
  const calls = [];
  let chain = Promise.resolve();
  const runSerially = (fn) => {
    const result = chain.then(fn, fn);
    chain = result.catch(() => {});
    return result;
  };
  const containerHandler = (label) => (envelope) => runSerially(async () => {
    calls.push({ consumer: 'container', stream: label, messageId: envelope.messageId });
    if (label === 'x') await sleep(firstHandlerMs);
  });
  const otherHandler = (label) => async (envelope) => {
    calls.push({ consumer: 'other', stream: label, messageId: envelope.messageId });
  };
  const options = { leaseMs, retryDelayMs: 100, reclaimIntervalMs: 50, blockMs: 100 };
  await ensureGroup(client, x.stream, x.group);
  await ensureGroup(client, y.stream, y.group);
  const consumers = [
    createConsumer(client, { ...options, ...x, consumerName: 'container-1', handler: containerHandler('x') }),
    createConsumer(client, { ...options, ...y, consumerName: 'container-1', handler: containerHandler('y') }),
  ];
  const others = [
    createConsumer(client, { ...options, ...x, consumerName: 'container-2', handler: otherHandler('x') }),
    createConsumer(client, { ...options, ...y, consumerName: 'container-2', handler: otherHandler('y') }),
  ];
  try {
    for (const c of consumers) await c.start();
    const ex = taskEnvelope();
    await publish(client, x.stream, ex);
    await waitFor(() => calls.length >= 1, 5000, 'the x handler to start');
    const ey = taskEnvelope();
    await publish(client, y.stream, ey);
    await waitFor(async () => (await pendingOwners(y.stream, y.group)).includes('container-1'),
      5000, 'the y entry to be delivered to container-1');
    for (const c of others) await c.start();

    await waitFor(async () => calls.length >= 2
      && (await pendingCount(x.stream, x.group)) === 0 && (await pendingCount(y.stream, y.group)) === 0,
    firstHandlerMs + 3000, 'both entries to be handled and acked');
    await sleep(3 * leaseMs);

    assert.deepEqual(calls, [
      { consumer: 'container', stream: 'x', messageId: ex.messageId },
      { consumer: 'container', stream: 'y', messageId: ey.messageId },
    ]);
  } finally {
    for (const c of [...consumers, ...others]) await c.stop();
    await cleanup(x.stream, x.group);
    await cleanup(y.stream, y.group);
  }
});

test('a handler running far past leaseMs keeps its lease by heartbeat and is handled once', async () => {
  const { stream, group } = names();
  const leaseMs = 500;
  const handlerMs = 5 * leaseMs;
  const calls = [];
  const options = { stream, group, leaseMs, retryDelayMs: 100, reclaimIntervalMs: 50, blockMs: 100 };
  const handler = (consumer) => async (envelope) => {
    calls.push({ consumer, messageId: envelope.messageId });
    await sleep(handlerMs);
  };
  await ensureGroup(client, stream, group);
  const a = createConsumer(client, { ...options, consumerName: 'a', handler: handler('a') });
  const b = createConsumer(client, { ...options, consumerName: 'b', handler: handler('b') });
  try {
    await a.start();
    const envelope = taskEnvelope();
    await publish(client, stream, envelope);
    await waitFor(() => calls.length >= 1, 5000, 'the handler to start');
    await b.start();

    // Midway, the entry is still a's and its idle time is far below leaseMs.
    await sleep(2 * leaseMs);
    const [mid] = await client.xPendingRange(stream, group, '-', '+', 1);
    assert.equal(mid.consumer, 'a');
    assert.ok(mid.millisecondsSinceLastDelivery < leaseMs,
      `idle ${mid.millisecondsSinceLastDelivery} ms mid-handler, not refreshed`);

    await waitFor(async () => (await pendingCount(stream, group)) === 0, handlerMs + 3000, 'the entry to be acked');
    await sleep(3 * leaseMs);
    assert.deepEqual(calls, [{ consumer: 'a', messageId: envelope.messageId }]);
  } finally {
    await a.stop();
    await b.stop();
    await cleanup(stream, group);
  }
});

test("a killed consumer's held entries, running and queued, are reclaimed after leaseMs since its last heartbeat", async () => {
  const { stream, group } = names();
  const leaseMs = 1000;
  await ensureGroup(client, stream, group);
  // Both entries exist before the child reads, so it takes them in one batch:
  // the first runs (and never returns), the second waits its turn.
  const first = taskEnvelope();
  const second = taskEnvelope();
  await publish(client, stream, first);
  await publish(client, stream, second);

  const { child, lines } = spawnDoomedConsumer(stream, group, leaseMs);
  const exited = new Promise((r) => child.once('exit', r));
  const survivorCalls = [];
  const survivor = createConsumer(client, {
    stream, group, consumerName: 'survivor',
    leaseMs, retryDelayMs: 100, reclaimIntervalMs: 50, blockMs: 100,
    handler: async (envelope) => { survivorCalls.push({ at: Date.now(), messageId: envelope.messageId }); },
  });

  try {
    await waitFor(() => lines.includes(`started ${first.messageId}`), 10000, 'the child handler to start');
    assert.deepEqual(await pendingOwners(stream, group), ['doomed', 'doomed']);
    await survivor.start();

    // While the child lives, its heartbeat keeps both entries from the survivor.
    await sleep(2 * leaseMs);
    assert.equal(survivorCalls.length, 0, 'reclaimed from a live consumer');
    assert.deepEqual(await pendingOwners(stream, group), ['doomed', 'doomed']);

    child.kill('SIGKILL');
    await exited;
    // The last heartbeat of each entry, as Redis measures the lease.
    const lastBeat = new Map((await client.xPendingRange(stream, group, '-', '+', 10))
      .map((e) => [e.id, Date.now() - e.millisecondsSinceLastDelivery]));
    const lastBeatOf = (messageId) => {
      // Entry ids are in publish order: first, then second.
      const ids = [...lastBeat.keys()];
      return lastBeat.get(messageId === first.messageId ? ids[0] : ids[1]);
    };

    await waitFor(() => survivorCalls.length >= 2, leaseMs + 3000, 'the survivor to reclaim both entries');
    await waitFor(async () => (await pendingCount(stream, group)) === 0, 2000, 'the reclaimed entries to be acked');
    assert.deepEqual(survivorCalls.map((c) => c.messageId).sort(), [first.messageId, second.messageId].sort());
    for (const call of survivorCalls) {
      const since = call.at - lastBeatOf(call.messageId);
      assert.ok(since >= leaseMs, `reclaimed ${since} ms after the last heartbeat, before leaseMs (${leaseMs} ms)`);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await survivor.stop();
    await cleanup(stream, group);
  }
});

test('a Redis error at handler start leaves that entry pending for reclaim and the consumer keeps going', async () => {
  const { stream, group } = names();
  const leaseMs = 800;
  await ensureGroup(client, stream, group);
  const first = taskEnvelope();
  const second = taskEnvelope();
  await publish(client, stream, first);
  await publish(client, stream, second);

  // The real client, except that its first EVAL (the lease refresh at the
  // first entry's handler start) fails as a dropped connection would.
  let failed = false;
  const flaky = new Proxy(client, {
    get(target, prop) {
      if (prop === 'eval' && !failed) {
        return async () => { failed = true; throw new Error('injected EVAL failure'); };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const calls = [];
  const consumer = createConsumer(flaky, {
    stream, group, consumerName: 'c',
    leaseMs, retryDelayMs: 100, reclaimIntervalMs: 50, blockMs: 100,
    handler: async (envelope) => { calls.push({ at: Date.now(), messageId: envelope.messageId }); },
  });
  try {
    const startedAt = Date.now();
    await consumer.start();
    await waitFor(() => calls.length >= 2, leaseMs + 3000, 'both entries to be handled');
    await waitFor(async () => (await pendingCount(stream, group)) === 0, 2000, 'both entries to be acked');
    assert.ok(failed, 'the injected failure did not happen');
    // The second entry ran in the same batch; the first only by reclaim.
    assert.deepEqual(calls.map((c) => c.messageId), [second.messageId, first.messageId]);
    assert.ok(calls[1].at - startedAt >= leaseMs, `first entry rerun ${calls[1].at - startedAt} ms after start, before leaseMs`);
  } finally {
    await consumer.stop();
    await cleanup(stream, group);
  }
});

test('stop() mid-batch leaves the batch entries not yet started pending', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const first = taskEnvelope();
  const second = taskEnvelope();
  await publish(client, stream, first);
  await publish(client, stream, second);
  const calls = [];
  const consumer = createConsumer(client, {
    stream, group, consumerName: 'c',
    leaseMs: 60000, retryDelayMs: 60000, reclaimIntervalMs: 60000, blockMs: 100,
    handler: async (envelope) => { calls.push(envelope.messageId); await sleep(300); },
  });
  let stopped = false;
  try {
    await consumer.start();
    await waitFor(() => calls.length >= 1, 5000, 'the first handler to start');
    await consumer.stop();
    stopped = true;
    assert.deepEqual(calls, [first.messageId]);
    const pending = await client.xPendingRange(stream, group, '-', '+', 10);
    assert.deepEqual(pending.map((e) => e.consumer), ['c']);
  } finally {
    if (!stopped) await consumer.stop();
    await cleanup(stream, group);
  }
});

// BF-070. Uses a stand-in client rather than the test Redis, because the
// failure depends on the `redis` release: in some (6.2.1 among them),
// disconnect() on an already-closed client throws ClientClosedError
// synchronously, before any promise exists, and others return quietly. The
// stand-in's read connection does what the throwing releases do, so this
// test fails on a stop() that only `.catch()`es disconnect()'s promise.
function closedClientError() {
  const err = new Error('The client is closed');
  err.name = 'ClientClosedError';
  return err;
}

function standInClient() {
  return {
    async xGroupCreate() { return 'OK'; },
    duplicate() {
      let open = false;
      let interrupt = null;
      return {
        on() { return this; },
        async connect() { open = true; },
        xReadGroup() {
          if (!open) return Promise.reject(closedClientError());
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { interrupt = null; resolve(null); }, 50);
            interrupt = () => { clearTimeout(timer); reject(new Error('Disconnects client')); };
          });
        },
        disconnect() {
          if (!open) throw closedClientError();   // synchronous, as in 6.2.1
          open = false;
          if (interrupt) interrupt();
          return Promise.resolve();
        },
        quit() {
          return open ? Promise.resolve('OK') : Promise.reject(closedClientError());
        },
      };
    },
  };
}

test('stop() called twice on one consumer returns without error the second time', async () => {
  const consumer = createConsumer(standInClient(), {
    stream: 'vertair:test:streams-second-stop', group: 'second-stop', consumerName: 'c',
    leaseMs: 60000, retryDelayMs: 60000, reclaimIntervalMs: 60000, blockMs: 50,
    handler: async () => {},
  });
  await consumer.start();
  await sleep(20);
  await consumer.stop();
  await assert.doesNotReject(() => consumer.stop());
});
