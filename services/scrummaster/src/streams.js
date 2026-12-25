'use strict';

// Redis Streams transport: durable producer/consumer primitives shared by
// every ScrumMaster<->agent flow.
//
// Design notes:
// - One shared client is enough. Unlike Pub/Sub, Streams commands (XADD,
//   XREADGROUP, XACK, ...) do not require a dedicated connection.
// - A stream entry carries exactly one field, `data`, holding the JSON
//   envelope (see envelope.js). Redis stream entry IDs are transport
//   offsets, not message identity — messageId/taskId/contextId live inside
//   the envelope and survive redelivery, reclaim, and dead-lettering.
// - Retry/attempt bookkeeping is kept in a side hash so the original entry
//   stays byte-for-byte immutable across retries.

const { fromStreamFields, toStreamFields, validateEnvelope } = require('./envelope');

const DEFAULTS = Object.freeze({
  // How long an entry is left with its consumer after the consumer last
  // showed it was alive before another consumer may claim it, measured as
  // the entry's XPENDING idle time. A live consumer keeps that idle time
  // near zero for every entry it holds — delivered and waiting its turn, or
  // running — by re-claiming it to itself every heartbeatIntervalMs (see
  // createConsumer), so the lease runs out only for an entry whose consumer
  // died, or stalled for this long (BF-068, the port of BF-052).
  // ScrumMaster's handlers finish in seconds, so 10 minutes is ample here;
  // the runtime, whose handler is a whole agent turn, uses 35. Work that was
  // in progress when ScrumMaster stopped waits this long.
  leaseMs: 10 * 60 * 1000,      // default: 10 minutes
  // How long an entry whose handler has returned without settling it waits
  // before it is retried, measured the same way: one whose attempt failed
  // transiently, or one deferred with `retryWithoutAttempt`. Such an entry is
  // marked retryable (see processEntry); any other pending entry is
  // reclaimable only once leaseMs has passed since its last heartbeat.
  retryDelayMs: 10 * 60 * 1000,
  maxAttempts: 3,                // default: 3 attempts
  blockMs: 5000,
  reclaimIntervalMs: 60 * 1000,
  batchSize: 10,
});

function deadLetterStreamName(stream) {
  return `${stream}:dead`;
}

// refreshLease's check-and-claim (see createConsumer). KEYS[1] stream;
// ARGV group, consumer, entry id.
const REFRESH_LEASE_SCRIPT = `
local p = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[3], ARGV[3], 1, ARGV[2])
if #p == 0 then return 0 end
redis.call('XCLAIM', KEYS[1], ARGV[1], ARGV[2], 0, ARGV[3], 'JUSTID')
return 1
`;

function attemptsKey(stream, group) {
  return `vertair:attempts:${stream}:${group}`;
}

// Entries whose handler returned and left them pending — a transient failure
// or a `retryWithoutAttempt` deferral — so they may be retried after
// retryDelayMs rather than leaseMs. A field is written when the handler
// returns that way, and removed when the entry is next attempted, acked, or
// dead-lettered.
function retryableKey(stream, group) {
  return `vertair:retryable:${stream}:${group}`;
}

function healthKey(stream, group) {
  return `vertair:health:${stream}:${group}`;
}

// Idempotently create a stream + consumer group. Safe to call on every
// startup — creating a *new* group would incorrectly replay retained
// history, so this only creates the group once and otherwise no-ops.
//
// The group starts at '0', not '$': if a message was ever added to this
// stream before the group existed (a producer racing bootstrap, or a
// pre-existing stream from an earlier deployment), '$' would silently make
// that entry permanently unreadable by this group. Starting at '0' costs
// nothing once the group already exists (BUSYGROUP short-circuits) and
// guarantees a freshly created group sees the stream's full retained
// history instead of only entries added after it.
async function ensureGroup(client, stream, group) {
  try {
    await client.xGroupCreate(stream, group, '0', { MKSTREAM: true });
  } catch (err) {
    if (!/BUSYGROUP/.test(err.message)) throw err;
  }
}

// The dedupe key and the add are one Redis script, the same one core uses
// (workitems/streams.py's _PUBLISH_DEDUPED_SCRIPT), so they cannot separate.
// Order is what makes a failure leave no key: the script checks the key, runs
// XADD, and only then sets the key. An XADD that fails raises before the SET
// is reached, so nothing has been written.
// KEYS[1] = stream, KEYS[2] = idempotency key; ARGV[1] = messageId (the key's
// value), ARGV[2] = TTL seconds, ARGV[3..] = the entry's field/value pairs.
const PUBLISH_DEDUPED_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  return false
end
local fields = {}
for i = 3, #ARGV do
  fields[#fields + 1] = ARGV[i]
end
local entry_id = redis.call('XADD', KEYS[1], '*', unpack(fields))
redis.call('SET', KEYS[2], ARGV[1], 'EX', tonumber(ARGV[2]))
return entry_id
`;

// Durably enqueue an envelope. If `dedupeKey` is supplied, the add is
// idempotent: a caller that has already durably enqueued this logical
// message (e.g. the same Jira webhook delivered twice) gets
// `{ deduped: true }` back instead of a second stream entry. The key exists
// exactly when the entry was added, so a publish that failed can be retried.
async function publish(client, stream, envelope, { dedupeKey, dedupeTtlSeconds = 7 * 24 * 60 * 60 } = {}) {
  validateEnvelope(envelope);

  if (dedupeKey) {
    const idemKey = `vertair:idem:publish:${dedupeKey}`;
    const entryId = await client.eval(PUBLISH_DEDUPED_SCRIPT, {
      keys: [stream, idemKey],
      arguments: [envelope.messageId, String(dedupeTtlSeconds), ...Object.entries(toStreamFields(envelope)).flat()],
    });
    if (entryId === null) return { deduped: true, messageId: envelope.messageId };
    return { deduped: false, entryId, messageId: envelope.messageId };
  }

  const entryId = await client.xAdd(stream, '*', toStreamFields(envelope));
  return { deduped: false, entryId, messageId: envelope.messageId };
}

// Move an entry to <stream>:dead, acknowledge it in the source group, and
// record why. Preserves the original entry id and envelope for replay.
async function deadLetter(client, stream, group, entryId, envelope, reason, attempts) {
  const dead = deadLetterStreamName(stream);
  await client.xAdd(dead, '*', {
    data: JSON.stringify({
      originalStream: stream,
      originalEntryId: entryId,
      envelope,
      reason,
      attempts,
      deadLetteredAt: new Date().toISOString(),
    }),
  });
  await client.xAck(stream, group, entryId);
  await client.hDel(attemptsKey(stream, group), entryId);
  await client.hDel(retryableKey(stream, group), entryId);
}

function compareStreamIds(a, b) {
  const [aMs, aSeq] = a.split('-').map(Number);
  const [bMs, bSeq] = b.split('-').map(Number);
  if (aMs !== bMs) return aMs - bMs;
  return (aSeq || 0) - (bSeq || 0);
}

// Trim acknowledged entries older than retentionMs (default 7 days).
// Never trims past the oldest entry still pending in `group` — an
// unacknowledged poison message or a slow retry must stay recoverable
// regardless of age.
async function trimAcknowledged(client, stream, group, retentionMs = 7 * 24 * 60 * 60 * 1000) {
  const cutoffId = `${Date.now() - retentionMs}-0`;
  let minId = cutoffId;
  try {
    const range = await client.xPendingRange(stream, group, '-', '+', 1);
    if (range.length > 0 && compareStreamIds(range[0].id, cutoffId) < 0) {
      minId = range[0].id;
    }
  } catch { /* group may not exist yet */ }
  await client.xTrim(stream, 'MINID', minId);
}

// Trim dead-letter entries older than retentionMs (default 30 days).
// Dead-letter entries have no consumer group of their own to protect —
// operators are expected to replay what they need within the window.
async function trimDeadLetters(client, sourceStream, retentionMs = 30 * 24 * 60 * 60 * 1000) {
  const cutoffId = `${Date.now() - retentionMs}-0`;
  await client.xTrim(deadLetterStreamName(sourceStream), 'MINID', cutoffId);
}

// Replay a dead-lettered entry back onto its original stream. The replay
// carries a fresh Redis entry id but keeps the original envelope
// (messageId/taskId/contextId unchanged) so normal idempotency handling
// applies, and sets correlationId to the original messageId so the replay
// is auditably linked to the dead-lettered attempt.
async function replay(client, deadStream, deadEntryId) {
  const entries = await client.xRange(deadStream, deadEntryId, deadEntryId);
  if (!entries.length) throw new Error(`dead-letter entry ${deadEntryId} not found on ${deadStream}`);

  const record = JSON.parse(entries[0].message.data);
  const replayEnvelope = {
    ...record.envelope,
    correlationId: record.envelope.messageId,
  };
  validateEnvelope(replayEnvelope);

  const entryId = await client.xAdd(record.originalStream, '*', toStreamFields(replayEnvelope));
  await client.hSet(deadStream + ':replays', deadEntryId, JSON.stringify({
    replayedAt: new Date().toISOString(),
    newEntryId: entryId,
    newStream: record.originalStream,
  }));
  return { entryId, stream: record.originalStream, envelope: replayEnvelope };
}

async function recordSuccess(client, stream, group) {
  await client.set(healthKey(stream, group), new Date().toISOString());
}

// Aggregate health/diagnostics for one stream+group.
async function health(client, stream, group) {
  const result = {
    stream,
    group,
    connected: client.isReady,
    length: 0,
    pending: 0,
    undeliveredCount: null,
    oldestPendingAgeMs: null,
    retryCount: 0,
    deadLetterCount: 0,
    lastSuccessAt: null,
    consumers: [],
  };

  try {
    result.length = await client.xLen(stream);
  } catch { /* stream may not exist yet */ }

  try {
    const summary = await client.xPending(stream, group);
    result.pending = summary?.pending || 0;
    if (summary?.pending > 0 && summary.consumers) {
      result.consumers = summary.consumers.map(c => ({ name: c.name, pending: Number(c.deliveriesCounter ?? c.pending ?? 0) }));
    }
    const range = await client.xPendingRange(stream, group, '-', '+', 1);
    if (range.length > 0) {
      result.oldestPendingAgeMs = range[0].millisecondsSinceLastDelivery;
    }
  } catch { /* group may not exist yet */ }

  try {
    // node-redis's xInfoGroups() mapping drops the 'lag' field (Redis
    // 7+: entries never yet delivered to this group), so read it via the
    // raw reply instead — this is the "undelivered count".
    const raw = await client.sendCommand(['XINFO', 'GROUPS', stream]);
    const groupInfo = (raw || []).map(flatReplyToObject).find(g => g.name === group);
    if (groupInfo && groupInfo.lag !== undefined && groupInfo.lag !== null) {
      result.undeliveredCount = Number(groupInfo.lag);
    }
  } catch { /* stream/group may not exist yet */ }

  try {
    const attempts = await client.hVals(attemptsKey(stream, group));
    result.retryCount = attempts.reduce((sum, v) => sum + (parseInt(v, 10) || 0), 0);
  } catch { /* no in-flight retries recorded */ }

  try {
    result.deadLetterCount = await client.xLen(deadLetterStreamName(stream));
  } catch { /* no dead-letter stream yet */ }

  result.lastSuccessAt = await client.get(healthKey(stream, group));

  return result;
}

function flatReplyToObject(pairs) {
  const obj = {};
  for (let i = 0; i < pairs.length; i += 2) obj[pairs[i]] = pairs[i + 1];
  return obj;
}

// health status classification.
function classifyHealth(h, { pendingAgeThresholdMs = 10 * 60 * 1000, deadLetterThreshold = 1 } = {}) {
  if (!h.connected) return 'unhealthy';
  if ((h.oldestPendingAgeMs ?? 0) > pendingAgeThresholdMs) return 'degraded';
  if (h.deadLetterCount >= deadLetterThreshold) return 'degraded';
  return 'healthy';
}

// Create a durable consumer-group processor for one stream.
//
// `handler(envelope, meta)` must return normally on success (the entry is
// then XACKed) or throw to indicate failure. Throwing an Error with
// `.permanent = true` sends the entry straight to the dead-letter stream
// without consuming a retry attempt slot; any other throw is treated as a
// transient failure and left pending for reclaim/retry up to maxAttempts.
//
// `onDeadLetter(envelope, reason, attempts)` (optional) runs, best-effort,
// whenever an entry with a real (parsed) envelope is dead-lettered — both an
// immediate `.permanent` rejection and ordinary retry exhaustion. This stream
// is transport-only and has no notion of what a caller's envelope means, so
// it cannot itself update any domain-level record of the outcome; a caller
// that keeps its own bookkeeping about a message's fate (e.g. gateway.js's
// A2A Task store, which a container's later status report is compared
// against) hooks in here rather than duplicating retry/exhaustion logic at
// the call site. A hook failure is logged, never allowed to re-fail the
// entry or block the consumer loop.
function createConsumer(client, {
  stream,
  group,
  consumerName,
  handler,
  leaseMs = DEFAULTS.leaseMs,
  retryDelayMs = DEFAULTS.retryDelayMs,
  maxAttempts = DEFAULTS.maxAttempts,
  blockMs = DEFAULTS.blockMs,
  reclaimIntervalMs = DEFAULTS.reclaimIntervalMs,
  batchSize = DEFAULTS.batchSize,
  onDeadLetter,
}) {
  // How often a held entry's lease is refreshed: a fifth of leaseMs, so four
  // heartbeats in a row can fail before the lease runs out.
  const heartbeatIntervalMs = Math.max(1, Math.floor(leaseMs / 5));
  let running = false;
  let loopPromise = null;
  let reclaimTimer = null;
  // entryId -> heartbeat timer, for every entry this consumer holds: from the
  // moment it is taken until it has been processed, or until a heartbeat
  // finds that it is another consumer's.
  const held = new Map();
  // Every entry taken and not yet processed. Unlike `held` it does not depend
  // on the lease, so an entry whose lease ran out under a running handler is
  // never claimed back by this consumer and started a second time.
  const active = new Set();
  // reclaimStale passes still running, which stop() waits for.
  const reclaims = new Set();
  // A dedicated, duplicated connection for the blocking XREADGROUP call.
  // node-redis serializes all commands over one connection, so multiple
  // concurrent consumers (one per project's gateway/webhook stream, in the
  // same process) sharing the caller's `client` would queue behind each
  // other's blocking reads. Non-blocking commands (XACK, XCLAIM, ...)
  // stay on the shared `client`, which is fine to interleave.
  let readClient = null;

  async function getAttempts(entryId) {
    const value = await client.hGet(attemptsKey(stream, group), entryId);
    return value ? parseInt(value, 10) : 0;
  }

  async function bumpAttempts(entryId) {
    return client.hIncrBy(attemptsKey(stream, group), entryId, 1);
  }

  async function markRetryable(entryId, attempts) {
    await client.hSet(retryableKey(stream, group), entryId, String(Math.max(0, attempts)));
  }

  async function fireOnDeadLetter(envelope, reason, attemptNumber) {
    if (!onDeadLetter) return;
    try {
      await onDeadLetter(envelope, reason, attemptNumber);
    } catch (hookErr) {
      console.error(`[streams] ${stream}/${group} onDeadLetter hook failed for a dead-lettered entry:`, hookErr.message);
    }
  }

  // Re-claim an entry to this consumer, resetting its idle time, but only if
  // it is still pending to this consumer — atomically, so an entry another
  // consumer has reclaimed is never taken back. Returns whether it was.
  // JUSTID leaves the delivery counter alone.
  async function refreshLease(entryId) {
    const owned = await client.eval(REFRESH_LEASE_SCRIPT, {
      keys: [stream],
      arguments: [group, consumerName, entryId],
    });
    return Number(owned) === 1;
  }

  // Heartbeat an entry until release(): keeps it from reaching leaseMs while
  // it waits its turn behind the other entries of its batch, or while its
  // handler runs. Stops on its own if the entry is no longer this consumer's.
  // The timer is unref'd, and every taken entry is released once processed,
  // so it never outlives its handler or keeps the process alive.
  function hold(entryId) {
    const timer = setInterval(() => {
      refreshLease(entryId).then((owned) => {
        // Only this heartbeat's own hold: the entry may have been released
        // and taken again (by reclaim) while the refresh was in flight.
        if (!owned && held.get(entryId) === timer) {
          clearInterval(timer);
          held.delete(entryId);
        }
      }).catch((err) => {
        console.error(`[streams] lease heartbeat error on ${stream}/${group} ${entryId}:`, err.message);
      });
    }, heartbeatIntervalMs);
    timer.unref();
    held.set(entryId, timer);
  }

  function release(entryId) {
    const timer = held.get(entryId);
    if (timer) clearInterval(timer);
    held.delete(entryId);
    active.delete(entryId);
  }

  // Take a batch of delivered or claimed entries: hold them all at once, so
  // none reaches leaseMs while it waits for those before it, then process
  // them one after another. Every entry is released once processed, and any
  // not reached because an earlier one threw is released too. An entry this
  // consumer is already processing is left alone.
  async function processAll(entries) {
    const taken = [];
    for (const { id, message } of entries) {
      if (active.has(id)) continue;
      active.add(id);
      hold(id);
      taken.push({ id, message });
    }
    try {
      for (const { id, message } of taken) {
        try {
          await processEntry(id, message);
        } finally {
          release(id);
        }
      }
    } finally {
      for (const { id } of taken) release(id);
    }
  }

  async function processEntry(entryId, fields) {
    // The lease starts again when the handler starts (BF-052). If the entry
    // stopped being this consumer's while it waited (reclaimed by another
    // consumer, acked or deleted), it is not run here.
    if (!(await refreshLease(entryId))) {
      console.warn(`[streams] ${stream}/${group} ${entryId} is no longer held by ${consumerName}; not running it`);
      return;
    }

    const envelope = fromStreamFields(fields);

    if (!envelope) {
      await deadLetter(client, stream, group, entryId, { raw: fields }, 'invalid_envelope', await getAttempts(entryId));
      return;
    }

    const attemptNumber = await bumpAttempts(entryId);
    // From here until the handler returns, the entry is in flight: it is
    // reclaimable only after leaseMs, whatever an earlier attempt left.
    await client.hDel(retryableKey(stream, group), entryId);

    try {
      await handler(envelope, { entryId, attemptNumber });
      await client.xAck(stream, group, entryId);
      await client.hDel(attemptsKey(stream, group), entryId);
      await recordSuccess(client, stream, group);
    } catch (err) {
      if (err && err.retryWithoutAttempt) {
        const attempts = await client.hIncrBy(attemptsKey(stream, group), entryId, -1);
        if (attempts <= 0) await client.hDel(attemptsKey(stream, group), entryId);
        // Due again after retryDelayMs, not leaseMs: the handler has returned.
        await markRetryable(entryId, attempts);
        console.log(`[streams] ${stream}/${group} entry ${entryId} deferred without consuming an attempt:`, err.message);
        return;
      }
      if (err && err.permanent) {
        console.error(`[streams] ${stream}/${group} entry ${entryId} permanently failed (attempt ${attemptNumber}):`, err.message);
        await deadLetter(client, stream, group, entryId, envelope, err.message, attemptNumber);
        await fireOnDeadLetter(envelope, err.message, attemptNumber);
        return;
      }
      if (attemptNumber >= maxAttempts) {
        console.error(`[streams] ${stream}/${group} entry ${entryId} exhausted ${attemptNumber} attempts, dead-lettering:`, err?.message);
        await deadLetter(client, stream, group, entryId, envelope, `retry exhausted: ${err?.message}`, attemptNumber);
        await fireOnDeadLetter(envelope, `retry exhausted: ${err?.message}`, attemptNumber);
        return;
      }
      // Leave pending, marked retryable: the handler has returned, so the
      // entry becomes reclaimable once its idle time exceeds retryDelayMs.
      // Log now, not just on eventual dead-letter — otherwise a stuck entry
      // retrying under maxAttempts is invisible in `docker logs` for its
      // entire retry window (found during V2 local-mode E2E testing: three
      // gateway-stream entries were retrying silently with nothing in the
      // container logs to explain why).
      await markRetryable(entryId, attemptNumber);
      console.error(`[streams] ${stream}/${group} entry ${entryId} failed (attempt ${attemptNumber}/${maxAttempts}), will retry:`, err?.message);
    }
  }

  // Claim one pending entry once it has been idle for minIdleMs, and process
  // it. XCLAIM re-checks the idle time atomically, so an entry that another
  // consumer claimed, or that its own consumer is still holding, since the
  // XPENDING read is left alone.
  async function claim(id, minIdleMs) {
    const claimed = await client.xClaim(stream, group, consumerName, minIdleMs, id);
    const toProcess = [];
    for (const entry of claimed || []) {
      if (!entry) continue;
      if (!entry.message) {
        // The entry was deleted or trimmed while pending; nothing to run.
        await client.xAck(stream, group, entry.id);
        await client.hDel(attemptsKey(stream, group), entry.id);
        await client.hDel(retryableKey(stream, group), entry.id);
        continue;
      }
      toProcess.push(entry);
    }
    await processAll(toProcess);
  }

  // Claim one pending entry if it has been idle past its own threshold:
  // retryDelayMs for an entry marked retryable, leaseMs for any other (a
  // handler still running, or one whose consumer died before it returned).
  // An entry this consumer is processing is never claimed, however long its
  // heartbeat has failed.
  async function reclaimIfDue({ id, millisecondsSinceLastDelivery: idleMs }) {
    if (active.has(id)) return;
    const retryable = await client.hExists(retryableKey(stream, group), id);
    const thresholdMs = retryable ? retryDelayMs : leaseMs;
    if (idleMs < thresholdMs) return;
    await claim(id, thresholdMs);
  }

  // Per-entry reclaim (BF-068, the port of BF-052). XAUTOCLAIM takes one
  // min-idle-time for the whole scan, so it cannot hold a running entry for
  // leaseMs while retrying a failed one after retryDelayMs. Instead, list
  // pending entries idle past the shorter of the two with XPENDING, and
  // decide each one in reclaimIfDue. A stopped consumer claims nothing more.
  async function reclaimStale() {
    try {
      let start = '-';
      while (running) {
        const pending = await client.xPendingRange(stream, group, start, '+', batchSize, {
          IDLE: Math.min(retryDelayMs, leaseMs),
        });
        for (const entry of pending) {
          if (!running) return;
          await reclaimIfDue(entry);
        }
        if (pending.length < batchSize) return;
        start = `(${pending[pending.length - 1].id}`;
      }
    } catch (err) {
      console.error(`[streams] reclaim error on ${stream}/${group}:`, err.message);
    }
  }

  function startReclaim() {
    const pass = reclaimStale();
    reclaims.add(pass);
    pass.finally(() => reclaims.delete(pass));
  }

  async function loop() {
    await ensureGroup(client, stream, group);
    readClient = client.duplicate();
    readClient.on('error', err => console.error(`[streams] read connection error on ${stream}:`, err.message));
    await readClient.connect();

    while (running) {
      let response;
      try {
        response = await readClient.xReadGroup(group, consumerName, [{ key: stream, id: '>' }], {
          COUNT: batchSize,
          BLOCK: blockMs,
        });
      } catch (err) {
        if (!running) break; // stop() force-disconnected readClient to interrupt the blocking call
        console.error(`[streams] read error on ${stream}:`, err.message);
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }

      if (!response) continue;

      for (const { messages } of response) {
        await processAll(messages);
      }
    }

    await readClient.quit().catch(() => {});
  }

  return {
    async start() {
      if (running) return;
      running = true;
      await ensureGroup(client, stream, group);
      loopPromise = loop();
      reclaimTimer = setInterval(startReclaim, reclaimIntervalMs);
    },
    // Returns once every handler that was called has returned and its entry
    // is processed, so no heartbeat is sent after that. Entries still held
    // keep their heartbeats until then, so a long wait loses no lease.
    async stop() {
      running = false;
      if (reclaimTimer) clearInterval(reclaimTimer);
      // Interrupt an in-flight blocking read immediately rather than waiting
      // up to blockMs for it to time out on its own — shutdown must be
      // prompt without abandoning work (the entry stays pending/reclaimable
      // either way, since nothing here acks it).
      if (readClient) await readClient.disconnect().catch(() => {});
      if (loopPromise) await loopPromise;
      await Promise.all([...reclaims]);
    },
  };
}

module.exports = {
  DEFAULTS,
  ensureGroup,
  publish,
  deadLetter,
  deadLetterStreamName,
  trimAcknowledged,
  trimDeadLetters,
  replay,
  health,
  classifyHealth,
  createConsumer,
};
