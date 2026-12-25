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
const net = require('node:net');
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
    `vertair:givenup:${stream}:${group}`,
    `vertair:health:${stream}:${group}`,
  ]);
}

// The real client with some of its commands replaced.
function clientWith(replaced) {
  return new Proxy(client, {
    get(target, prop) {
      if (Object.hasOwn(replaced, prop)) return replaced[prop];
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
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

async function withTimeout(promise, timeoutMs, label) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} did not return in ${timeoutMs} ms`)), timeoutMs); });
  try { return await Promise.race([promise, late]); } finally { clearTimeout(timer); }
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
// handler returns, so no other consumer's reclaim can take an entry whose
// handler waits behind another's, as the runtime's waits behind an earlier
// entry of its thread (setup/runtime/queue.ts), or runs. These tests run a short leaseMs (heartbeat at a
// fifth of it) and a second consumer reclaiming every 50 ms throughout.

async function pendingOwners(stream, group) {
  const range = await client.xPendingRange(stream, group, '-', '+', 100);
  return range.map((e) => e.consumer);
}

test('an entry whose handler waits behind a slow one of its batch is not reclaimed, and each entry is handled once', async () => {
  const { stream, group } = names();
  const leaseMs = 600;
  const firstHandlerMs = 4 * leaseMs;
  const calls = [];
  const options = { stream, group, leaseMs, retryDelayMs: 100, reclaimIntervalMs: 50, blockMs: 100 };
  await ensureGroup(client, stream, group);
  // Both entries exist before either consumer reads, so 'a' takes them in one
  // XREADGROUP batch. Its handler runs one entry after the other, as the
  // runtime does for two entries of one thread.
  const first = taskEnvelope();
  const second = taskEnvelope();
  await publish(client, stream, first);
  await publish(client, stream, second);

  const handler = (consumer) => {
    let chain = Promise.resolve();
    return (envelope) => {
      chain = chain.then(async () => {
        calls.push({ consumer, messageId: envelope.messageId });
        if (envelope.messageId === first.messageId) await sleep(firstHandlerMs);
      });
      return chain;
    };
  };
  const a = createConsumer(client, { ...options, consumerName: 'a', handler: handler('a') });
  const b = createConsumer(client, { ...options, consumerName: 'b', handler: handler('b') });
  try {
    await a.start();
    await waitFor(() => calls.length >= 1, 5000, "a's first handler to start");
    assert.deepEqual(await pendingOwners(stream, group), ['a', 'a'], 'both entries delivered to a in one batch');
    // Only now does b join; it can reach the waiting entry only by reclaim.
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

test("an entry whose handler waits behind another consumer's is not reclaimed", async () => {
  // The field shape: setup/runtime/main.ts gives a container one consumer per
  // stream, all with one name and one queue, and two entries of one thread on
  // two roles' streams run one after the other.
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

test("a killed consumer's held entries, all running, are reclaimed after leaseMs since its last heartbeat", async () => {
  const { stream, group } = names();
  const leaseMs = 1000;
  await ensureGroup(client, stream, group);
  // Both entries exist before the child reads, so it takes them in one batch
  // and runs both; neither handler returns.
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
    await waitFor(() => [first, second].every((e) => lines.includes(`started ${e.messageId}`)), 10000, "both of the child's handlers to start");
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
  const flaky = clientWith({
    async eval(...args) {
      if (failed) return client.eval(...args);
      failed = true;
      throw new Error('injected EVAL failure');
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

// --- Entries run at the same time (Concurrent Sessions REQ-02, REQ-03) ------

// A handler whose calls the test ends one by one, by messageId.
function gatedHandler() {
  const started = [];
  const gates = new Map();
  const gate = (id) => {
    if (!gates.has(id)) {
      let end;
      gates.set(id, { promise: new Promise((resolve, reject) => { end = { resolve, reject }; }), ...end });
    }
    return gates.get(id);
  };
  return {
    started,
    handler: (envelope) => { started.push(envelope.messageId); return gate(envelope.messageId).promise; },
    end: (envelope) => gate(envelope.messageId).resolve(),
    fail: (envelope, err) => { gate(envelope.messageId).promise.catch(() => {}); gate(envelope.messageId).reject(err); },
  };
}

async function publishAll(stream, count) {
  const envelopes = Array.from({ length: count }, taskEnvelope);
  const ids = [];
  for (const envelope of envelopes) ids.push((await publish(client, stream, envelope)).entryId);
  return { envelopes, ids, messageIds: envelopes.map((e) => e.messageId) };
}

const pendingIds = async (stream, group) => (await client.xPendingRange(stream, group, '-', '+', 100)).map((e) => e.id);

const QUIET = { leaseMs: 60000, retryDelayMs: 60000, reclaimIntervalMs: 60000, blockMs: 100 };

test('REQ-02: more entries than one batch run at once; one that ends first is acked while the others stay pending', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const { envelopes, ids, messageIds } = await publishAll(stream, 5);
  const gated = gatedHandler();
  const consumer = createConsumer(client, { ...QUIET, stream, group, consumerName: 'c', batchSize: 2, handler: gated.handler });
  try {
    await consumer.start();
    await waitFor(() => gated.started.length === 5, 5000, 'every handler to start while none has returned');
    assert.deepEqual(gated.started, messageIds, 'started in stream order');
    gated.end(envelopes[3]);
    await waitFor(async () => (await pendingCount(stream, group)) === 4, 5000, 'the fourth entry to be acked');
    assert.deepEqual(await pendingIds(stream, group), ids.filter((_, i) => i !== 3), 'no other entry is acked');
  } finally {
    envelopes.forEach(gated.end);
    await consumer.stop();
    await cleanup(stream, group);
  }
});

test('REQ-02: an entry whose handler throws stays pending with its own attempt count, and its running neighbour completes and is acked', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const { envelopes, ids } = await publishAll(stream, 2);
  const gated = gatedHandler();
  const consumer = createConsumer(client, { ...QUIET, stream, group, consumerName: 'c', handler: gated.handler });
  try {
    await consumer.start();
    await waitFor(() => gated.started.length === 2, 5000, 'both handlers to start');
    gated.fail(envelopes[0], new Error('transient'));
    await waitFor(() => client.hExists(`vertair:retryable:${stream}:${group}`, ids[0]), 5000, 'the failed entry to be marked');
    assert.deepEqual(await pendingIds(stream, group), ids, 'the running neighbour is neither acked nor released');
    gated.end(envelopes[1]);
    await waitFor(async () => (await pendingCount(stream, group)) === 1, 5000, 'the neighbour to be acked');
    assert.deepEqual(await pendingIds(stream, group), [ids[0]]);
    assert.deepEqual({ ...await client.hGetAll(`vertair:attempts:${stream}:${group}`) }, { [ids[0]]: '1' });
    assert.equal(await client.xLen(`${stream}:dead`), 0);
  } finally {
    envelopes.forEach(gated.end);
    await consumer.stop();
    await cleanup(stream, group);
  }
});

test('REQ-02: with its heartbeat blocked and its lease run out, a held entry is not started again by scans, overlapping ones included', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const { envelopes, messageIds } = await publishAll(stream, 1);
  let evals = 0;
  let scans = 0;
  let mostScans = 0;
  let scansDone = 0;
  let claims = 0;
  const stalled = clientWith({
    // The refresh at the handler's start reaches Redis; no heartbeat does. A
    // later refresh is answered as if it had, so a second start would not be
    // stopped by it.
    async eval(...args) {
      evals += 1;
      return evals === 1 ? client.eval(...args) : 1;
    },
    async xClaim(...args) {
      claims += 1;
      return client.xClaim(...args);
    },
    // Each scan takes longer than the interval between two.
    async xPendingRange(...args) {
      scans += 1;
      mostScans = Math.max(mostScans, scans);
      try {
        const found = await client.xPendingRange(...args);
        await sleep(200);
        if (found.length) scansDone += 1;
        return found;
      } finally {
        scans -= 1;
      }
    },
  });
  const gated = gatedHandler();
  const consumer = createConsumer(stalled, {
    stream, group, consumerName: 'c', leaseMs: 300, retryDelayMs: 300, reclaimIntervalMs: 50, blockMs: 100, handler: gated.handler,
  });
  try {
    await consumer.start();
    await waitFor(() => scansDone >= 5, 10000, 'scans to find the entry with its lease run out');
    assert.ok(mostScans > 1, 'no two scans overlapped');
    assert.ok(evals > 1, 'the heartbeat did not run');
    assert.equal(claims, 0, 'the running entry is not claimed again');
    assert.deepEqual(gated.started, messageIds, 'started once');
    gated.end(envelopes[0]);
    await waitFor(async () => (await pendingCount(stream, group)) === 0, 5000, 'the entry to be acked');
    await sleep(500);
    assert.deepEqual(gated.started, messageIds);
  } finally {
    envelopes.forEach(gated.end);
    await consumer.stop();
    await cleanup(stream, group);
  }
});

test('REQ-02: an entry that two overlapping scans both find free is started once, although the first one\'s lease on it runs out before the second claims it', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const { envelopes, ids, messageIds } = await publishAll(stream, 1);
  await client.xReadGroup(group, 'dead', [{ key: stream, id: '>' }], { COUNT: 10 });
  const leaseMs = 300;
  let looks = 0;
  let second;
  const secondScan = new Promise((r) => { second = r; });
  const claimed = [];
  const stalled = clientWith({
    eval: async () => 1, // no refresh reaches Redis
    // The first scan waits until the second has found the entry too; the
    // second goes on only when the first's lease has run out.
    async hExists(...args) {
      looks += 1;
      if (looks === 1) await secondScan;
      else if (looks === 2) { second(); await sleep(3 * leaseMs); }
      return client.hExists(...args);
    },
    async xClaim(...args) {
      const entries = await client.xClaim(...args);
      claimed.push(...entries.filter(Boolean).map(e => e.id));
      return entries;
    },
  });
  const gated = gatedHandler();
  const consumer = createConsumer(stalled, {
    stream, group, consumerName: 'c', leaseMs, retryDelayMs: leaseMs, reclaimIntervalMs: 50, blockMs: 100, handler: gated.handler,
  });
  try {
    await consumer.start();
    await waitFor(() => claimed.length === 2, 10000, 'both scans to claim the entry');
    await sleep(300);
    assert.deepEqual(claimed, [ids[0], ids[0]]);
    assert.deepEqual(gated.started, messageIds, 'started once');
  } finally {
    second();
    envelopes.forEach(gated.end);
    await consumer.stop();
    await cleanup(stream, group);
  }
});

test('REQ-02: entries that reclaim takes back from a dead consumer run at once too', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const { envelopes, messageIds } = await publishAll(stream, 3);
  await client.xReadGroup(group, 'dead', [{ key: stream, id: '>' }], { COUNT: 10 });
  const gated = gatedHandler();
  const consumer = createConsumer(client, {
    ...QUIET, stream, group, consumerName: 'c', leaseMs: 300, reclaimIntervalMs: 50, handler: gated.handler,
  });
  try {
    await consumer.start();
    await waitFor(() => gated.started.length === 3, 5000, 'every reclaimed entry to start while none has returned');
    assert.deepEqual(gated.started, messageIds);
  } finally {
    envelopes.forEach(gated.end);
    await consumer.stop();
    await cleanup(stream, group);
  }
});

test("REQ-03: entries reach the handler in stream order, also when an earlier one's bookkeeping is slow", async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const { envelopes, ids, messageIds } = await publishAll(stream, 3);
  const slow = clientWith({
    async hIncrBy(key, id, by) {
      if (id === ids[0]) await sleep(400);
      return client.hIncrBy(key, id, by);
    },
  });
  const gated = gatedHandler();
  const consumer = createConsumer(slow, { ...QUIET, stream, group, consumerName: 'c', handler: gated.handler });
  try {
    await consumer.start();
    await waitFor(() => gated.started.length === 3, 5000, 'every handler to start');
    assert.deepEqual(gated.started, messageIds);
  } finally {
    envelopes.forEach(gated.end);
    await consumer.stop();
    await cleanup(stream, group);
  }
});

// --- Taking back a predecessor's entries at start-up (REQ-09) ----------------

test('REQ-09: takeBack() starts the entries pending to its own name at once, in stream order, before any new entry; another consumer\'s and one waiting for its retry are left', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const own = await publishAll(stream, 3);
  await client.xReadGroup(group, 'c', [{ key: stream, id: '>' }], { COUNT: 10 });
  const others = await publishAll(stream, 1);
  await client.xReadGroup(group, 'other', [{ key: stream, id: '>' }], { COUNT: 10 });
  const fresh = await publishAll(stream, 1);
  await client.hSet(`vertair:retryable:${stream}:${group}`, own.ids[1], '1');

  let fails = 1;
  const flaky = clientWith({
    async xPendingRange(...args) {
      if (fails-- > 0) throw new Error('injected XPENDING failure');
      return client.xPendingRange(...args);
    },
  });
  const gated = gatedHandler();
  // One entry a page, so the pages are walked too.
  const consumer = createConsumer(flaky, { ...QUIET, stream, group, consumerName: 'c', batchSize: 1, handler: gated.handler });
  try {
    await consumer.takeBack();
    assert.deepEqual(gated.started, [own.messageIds[0], own.messageIds[2]], 'handed over before takeBack() returns');
    await consumer.start();
    await waitFor(() => gated.started.length >= 3, 5000, 'the entries taken back, and the new one, to start');
    await sleep(300);
    assert.deepEqual(gated.started, [own.messageIds[0], own.messageIds[2], fresh.messageIds[0]]);
    assert.deepEqual(await pendingOwners(stream, group), ['c', 'c', 'c', 'other', 'c']);
    assert.ok(await client.hExists(`vertair:retryable:${stream}:${group}`, own.ids[1]), 'the retry still waits');
  } finally {
    [...own.envelopes, ...others.envelopes, ...fresh.envelopes].forEach(gated.end);
    await consumer.stop();
    await cleanup(stream, group);
  }
});

// --- Giving an entry up (REQ-10) ----------------------------------------------

test('REQ-10: after its last attempt an entry is reported given up, with the last error, while it is still pending, and then dead-lettered', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const { ids, messageIds } = await publishAll(stream, 1);
  let attempts = 0;
  const reports = [];
  const consumer = createConsumer(client, {
    stream, group, consumerName: 'c', leaseMs: 60000, retryDelayMs: 100, reclaimIntervalMs: 50, blockMs: 100,
    handler: async () => { attempts += 1; throw new Error(`refused ${attempts}`); },
    async onGiveUp(envelope, { attemptNumber, error }) {
      reports.push({ messageId: envelope.messageId, attemptNumber, error, pending: await pendingIds(stream, group), dead: await client.xLen(`${stream}:dead`) });
      // A report that cannot be sent leaves the entry pending and is tried again.
      if (reports.length === 1) throw new Error('the report could not be sent');
    },
  });
  try {
    await consumer.start();
    await waitFor(async () => (await pendingCount(stream, group)) === 0 && (await client.xLen(`${stream}:dead`)) > 0, 10000, 'the entry to be dead-lettered');
    assert.equal(attempts, 3, 'tried three times, and not again for the report');
    const report = { messageId: messageIds[0], error: 'refused 3', pending: ids, dead: 0 };
    assert.deepEqual(reports, [{ ...report, attemptNumber: 3 }, { ...report, attemptNumber: 4 }]);
    const dead = await client.xRange(`${stream}:dead`, '-', '+');
    assert.deepEqual(dead.map((e) => JSON.parse(e.message.data).reason), ['retry exhausted: refused 3']);
    assert.equal(await client.exists([`vertair:givenup:${stream}:${group}`, `vertair:attempts:${stream}:${group}`, `vertair:retryable:${stream}:${group}`]), 0);
  } finally {
    await consumer.stop();
    await cleanup(stream, group);
  }
});

test('REQ-10: an entry that fails with a permanent error is given up at its first attempt; a report that cannot be sent is tried again, and the handler is not', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const { ids } = await publishAll(stream, 1);
  let attempts = 0;
  const reports = [];
  const consumer = createConsumer(client, {
    stream, group, consumerName: 'c', leaseMs: 60000, retryDelayMs: 100, reclaimIntervalMs: 50, blockMs: 100,
    handler: async () => { attempts += 1; throw Object.assign(new Error('refused for good'), { permanent: true }); },
    async onGiveUp(envelope, { attemptNumber, error }) {
      reports.push({ attemptNumber, error, pending: await pendingIds(stream, group), dead: await client.xLen(`${stream}:dead`) });
      if (reports.length === 1) throw new Error('the report could not be sent');
    },
  });
  try {
    await consumer.start();
    await waitFor(async () => (await pendingCount(stream, group)) === 0 && (await client.xLen(`${stream}:dead`)) > 0, 10000, 'the entry to be dead-lettered');
    assert.equal(attempts, 1);
    const report = { error: 'refused for good', pending: ids, dead: 0 };
    assert.deepEqual(reports, [{ attemptNumber: 1, ...report }, { attemptNumber: 2, ...report }]);
    const dead = await client.xRange(`${stream}:dead`, '-', '+');
    assert.deepEqual(dead.map((e) => JSON.parse(e.message.data).reason), ['refused for good']);
    assert.equal(await client.exists([`vertair:givenup:${stream}:${group}`, `vertair:attempts:${stream}:${group}`, `vertair:retryable:${stream}:${group}`]), 0);
  } finally {
    await consumer.stop();
    await cleanup(stream, group);
  }
});

test('REQ-10: an entry whose consumer is killed between its give-up report and its acknowledgement is reported again and never handed to a handler', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const { messageIds } = await publishAll(stream, 1);
  const child = spawn(process.execPath, ['-e', `
    const { createClient } = require('redis');
    const { createConsumer } = require(${JSON.stringify(STREAMS_PATH)});
    (async () => {
      const [url, stream, group] = process.argv.slice(1);
      const client = createClient({ url });
      await client.connect();
      await createConsumer(client, {
        stream, group, consumerName: 'c', maxAttempts: 1, blockMs: 100,
        handler: async () => { throw new Error('refused'); },
        onGiveUp: () => { process.stdout.write('reported'); return new Promise(() => {}); },
      }).start();
    })();
  `, REDIS_URL, stream, group], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((r) => child.once('exit', r));
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  const calls = [];
  const reports = [];
  const consumer = createConsumer(client, {
    ...QUIET, stream, group, consumerName: 'c', maxAttempts: 1,
    handler: async (envelope) => { calls.push(envelope.messageId); },
    onGiveUp: async (envelope, { error }) => { reports.push([envelope.messageId, error]); },
  });
  try {
    await waitFor(() => out === 'reported', 10000, 'the child to report the give-up');
    child.kill('SIGKILL');
    await exited;
    assert.equal(await pendingCount(stream, group), 1);
    await consumer.takeBack();
    await waitFor(async () => (await pendingCount(stream, group)) === 0, 5000, 'the give-up to be finished');
    assert.deepEqual(calls, []);
    assert.deepEqual(reports, [[messageIds[0], 'refused']]);
    assert.equal(await client.xLen(`${stream}:dead`), 1);
  } finally {
    child.kill('SIGKILL');
    await consumer.stop();
    await cleanup(stream, group);
  }
});

// --- An orderly stop (REQ-11) ---------------------------------------------------

test('REQ-11: stop() waits for every running handler, whose lease its heartbeat keeps, and acks each; an entry not yet handed over stays pending, unstarted, with its attempt given back', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const { envelopes, ids, messageIds } = await publishAll(stream, 3);
  const leaseMs = 500;
  let release;
  const released = new Promise((r) => { release = r; });
  let reached = false;
  const slow = clientWith({
    async hIncrBy(key, id, by) {
      const count = await client.hIncrBy(key, id, by);
      if (id === ids[2] && by === 1) { reached = true; await released; }
      return count;
    },
  });
  const gated = gatedHandler();
  const consumer = createConsumer(slow, { ...QUIET, stream, group, consumerName: 'c', leaseMs, handler: gated.handler });
  const taken = [];
  const other = createConsumer(client, {
    ...QUIET, stream, group, consumerName: 'other', leaseMs, reclaimIntervalMs: 50, handler: async (envelope) => { taken.push(envelope.messageId); },
  });
  try {
    await consumer.start();
    await waitFor(() => gated.started.length === 2 && reached, 5000, 'two handlers to start and the third entry to be in its bookkeeping');
    let stopped = false;
    const stopping = consumer.stop().then(() => { stopped = true; });
    release();
    // The third entry is released at once; the two running ones are kept for
    // longer than the lease against another consumer's reclaim.
    await waitFor(async () => (await client.hGet(`vertair:attempts:${stream}:${group}`, ids[2])) === '0', 5000, "the third entry's attempt to be given back");
    await other.start();
    await sleep(3 * leaseMs);
    assert.equal(stopped, false, 'stop() returned while two handlers ran');
    assert.deepEqual(gated.started, messageIds.slice(0, 2));
    assert.deepEqual(taken, [messageIds[2]], 'only the entry no longer held was reclaimed');
    gated.end(envelopes[1]);
    await sleep(100);
    assert.equal(stopped, false, 'stop() returned while one handler ran');
    assert.deepEqual(await pendingIds(stream, group), [ids[0]]);
    gated.end(envelopes[0]);
    await stopping;
    assert.equal(await pendingCount(stream, group), 0, 'acked before stop() returned');
  } finally {
    release();
    envelopes.forEach(gated.end);
    await consumer.stop();
    await other.stop();
    await cleanup(stream, group);
  }
});

test('REQ-11: an entry whose handler says it began nothing stays pending with its attempt given back, is not a retry, and is taken back at the next start-up', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const { ids } = await publishAll(stream, 1);
  let calls = 0;
  const options = { ...QUIET, stream, group, consumerName: 'c', maxAttempts: 1 };
  const refusing = createConsumer(client, { ...options, handler: async () => { calls += 1; throw Object.assign(new Error('stopping'), { notStarted: true }); } });
  const attempts = [];
  const next = createConsumer(client, { ...options, handler: async (_envelope, { attemptNumber }) => { attempts.push(attemptNumber); } });
  try {
    await refusing.start();
    await waitFor(() => calls === 1, 5000, 'the handler to be called');
    await refusing.stop();
    assert.deepEqual(await pendingIds(stream, group), ids);
    assert.equal(await client.xLen(`${stream}:dead`), 0);
    assert.equal(await client.hExists(`vertair:retryable:${stream}:${group}`, ids[0]), 0);
    await next.takeBack();
    await waitFor(() => attempts.length === 1, 5000, 'the entry to be taken back');
    assert.deepEqual(attempts, [1]);
  } finally {
    await refusing.stop();
    await next.stop();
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

// --- start() returns once the consumer reads ---------------------------------

// A client whose duplicated connection, the consumer's read connection, is
// `make()`'s.
const readingThrough = make => clientWith({ duplicate: make });

test('start() returns only once the read connection is open, so an entry added then reaches the consumer that has waited longest', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  let opened = false;
  const slow = readingThrough(() => {
    const read = client.duplicate();
    const connect = read.connect.bind(read);
    read.connect = async () => { await sleep(400); await connect(); opened = true; };
    return read;
  });
  const gated = gatedHandler();
  const consumer = createConsumer(slow, { ...QUIET, stream, group, consumerName: 'c', handler: gated.handler });
  try {
    await consumer.start();
    assert.ok(opened, 'start() returned before the read connection was open');
    const { messageIds, envelopes } = await publishAll(stream, 1);
    await waitFor(() => gated.started.length === 1, 5000, 'the entry to start');
    assert.deepEqual(gated.started, messageIds);
    envelopes.forEach(gated.end);
  } finally {
    await consumer.stop();
    await cleanup(stream, group);
  }
});

test('a stop() while start() waits for the read connection ends both, and the consumer reads nothing', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  let connecting;
  const reached = new Promise((r) => { connecting = r; });
  // A server that accepts the connection and never answers, so the read
  // connection stays between being asked for and being open.
  const sockets = [];
  const silent = net.createServer((s) => { sockets.push(s); s.on('error', () => {}); connecting(); });
  await new Promise((r) => { silent.listen(0, '127.0.0.1', r); });
  const stuck = readingThrough(() => createClient({ url: `redis://127.0.0.1:${silent.address().port}`, password: 'unanswered' }));
  const gated = gatedHandler();
  const consumer = createConsumer(stuck, { ...QUIET, stream, group, consumerName: 'c', handler: gated.handler });
  try {
    let returned = false;
    const starting = consumer.start().then(() => { returned = true; });
    await reached;
    await sleep(100);
    assert.equal(returned, false, 'start() waits while the connection is not open');
    await withTimeout(consumer.stop(), 5000, 'stop()');
    await withTimeout(starting, 5000, 'start()');
    await publishAll(stream, 1);
    await sleep(300);
    assert.deepEqual(gated.started, []);
    assert.equal(await client.xLen(stream), 1);
    assert.equal(await pendingCount(stream, group), 0, 'the entry was never read');
  } finally {
    await consumer.stop();
    sockets.forEach(s => s.destroy());
    silent.close();
    await cleanup(stream, group);
  }
});

test('a stop() just before the read connection is asked for ends start(), and no read connection is opened', async () => {
  const { stream, group } = names();
  let consumer;
  let stopping;
  let creates = 0;
  let duplicates = 0;
  const held = new Proxy(client, {
    get(target, key) {
      if (key === 'duplicate') return () => { duplicates += 1; return target.duplicate(); };
      if (key === 'xGroupCreate') {
        return async (...args) => {
          creates += 1;
          // The second is the reading loop's own, right before it connects.
          if (creates === 2) stopping = consumer.stop();
          return target.xGroupCreate(...args);
        };
      }
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  consumer = createConsumer(held, { ...QUIET, stream, group, consumerName: 'c', handler: gatedHandler().handler });
  try {
    await withTimeout(consumer.start(), 5000, 'start()');
    assert.ok(stopping, 'stop() was called during start()');
    await withTimeout(stopping, 5000, 'stop()');
    assert.equal(duplicates, 0);
  } finally {
    await consumer.stop();
    await cleanup(stream, group);
  }
});

test('with the read connection refused, start() returns after the first attempt and the consumer reads once it is accepted; stop() ends the attempts', async () => {
  const { stream, group } = names();
  await ensureGroup(client, stream, group);
  const target = new URL(REDIS_URL);
  // A relay to Redis, listening only once the test says so.
  const sockets = new Set();
  const relay = net.createServer((s) => {
    const t = net.connect(Number(target.port), target.hostname);
    for (const x of [s, t]) { sockets.add(x); x.on('error', () => {}); x.on('close', () => { s.destroy(); t.destroy(); }); }
    s.pipe(t).pipe(s);
  });
  await new Promise((r) => { relay.listen(0, '127.0.0.1', r); });
  const { port } = relay.address();
  await new Promise((r) => { relay.close(r); });
  const refused = readingThrough(() => createClient({ url: `redis://127.0.0.1:${port}` }));
  const gated = gatedHandler();
  const make = (consumerName) => createConsumer(refused, { ...QUIET, stream, group, consumerName, handler: gated.handler });
  const stopped = make('stopped');
  const consumer = make('c');
  try {
    await withTimeout(stopped.start(), 3000, 'start() with the connection refused');
    await withTimeout(stopped.stop(), 5000, 'stop() between two attempts');
    await withTimeout(consumer.start(), 3000, 'start() with the connection refused');
    const { envelopes, messageIds } = await publishAll(stream, 1);
    await sleep(200);
    assert.deepEqual(gated.started, []);
    await new Promise((r) => { relay.listen(port, '127.0.0.1', r); });
    await waitFor(() => gated.started.length === 1, 10000, 'the entry to start once the connection is accepted');
    assert.deepEqual(gated.started, messageIds);
    envelopes.forEach(gated.end);
  } finally {
    await consumer.stop();
    sockets.forEach(s => s.destroy());
    relay.close();
    await cleanup(stream, group);
  }
});
