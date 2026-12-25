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
  // near zero for every entry it holds — delivered and about to start, or
  // running — by re-claiming it to itself every heartbeatIntervalMs (see
  // createConsumer), so the lease runs out only for an entry whose consumer
  // died, or stalled for this long. Such an entry is reclaimed once this has
  // passed since the last heartbeat, which is never sooner than since its
  // delivery.
  leaseMs: 35 * 60 * 1000,      // default: 35 minutes
  // How long an entry whose last attempt failed transiently waits before it
  // is retried, measured the same way. Applies only to entries whose handler
  // has returned (see the retryable hSet in runEntry); an entry whose handler
  // is still running, or never returned, is reclaimable only once leaseMs has
  // passed since its consumer's last heartbeat.
  retryDelayMs: 10 * 60 * 1000,
  maxAttempts: 3,                // default: 3 attempts
  blockMs: 5000,
  reclaimIntervalMs: 60 * 1000,
  batchSize: 10,
});

// refreshLease's check-and-claim (see createConsumer). KEYS[1] stream;
// ARGV group, consumer, entry id.
const REFRESH_LEASE_SCRIPT = `
local p = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[3], ARGV[3], 1, ARGV[2])
if #p == 0 then return 0 end
redis.call('XCLAIM', KEYS[1], ARGV[1], ARGV[2], 0, ARGV[3], 'JUSTID')
return 1
`;

function deadLetterStreamName(stream) {
  return `${stream}:dead`;
}

function attemptsKey(stream, group) {
  return `vertair:attempts:${stream}:${group}`;
}

// Entries whose last attempt ended in a transient failure, so they may be
// retried after retryDelayMs rather than leaseMs. A field is written when a
// handler throws and the entry is left pending, and removed when the entry is
// next attempted, acked, or dead-lettered.
function retryableKey(stream, group) {
  return `vertair:retryable:${stream}:${group}`;
}

// Entries the consumer has given up, after their last attempt or at once for a
// permanent error, each with that attempt's error. A field is written before
// the give-up is reported and removed when the entry is dead-lettered, so an
// entry whose consumer dies in between is never handed to a handler again.
function givenUpKey(stream, group) {
  return `vertair:givenup:${stream}:${group}`;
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

// Durably enqueue an envelope. If `dedupeKey` is supplied, the add is
// idempotent: a caller that has already durably enqueued this logical
// message (e.g. the same Jira webhook delivered twice) gets
// `{ deduped: true }` back instead of a second stream entry.
async function publish(client, stream, envelope, { dedupeKey, dedupeTtlSeconds = 7 * 24 * 60 * 60 } = {}) {
  validateEnvelope(envelope);

  if (dedupeKey) {
    const idemKey = `vertair:idem:publish:${dedupeKey}`;
    const claimed = await client.set(idemKey, envelope.messageId, { NX: true, EX: dedupeTtlSeconds });
    if (claimed !== 'OK') {
      return { deduped: true, messageId: envelope.messageId };
    }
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
  await client.hDel(givenUpKey(stream, group), entryId);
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
// `.permanent = true` gives the entry up at once, at whatever attempt it is;
// one with `.notStarted = true` says the handler began nothing (the process is
// stopping), so the entry stays pending and its attempt is given back; any
// other throw is treated as a transient failure and left pending for
// reclaim/retry up to maxAttempts.
//
// Entries run at the same time (Concurrent Sessions REQ-02): each is handed
// to the handler as it is delivered, taken back at start-up or reclaimed,
// without waiting for another's handler to return, and there is no limit on
// how many run. They are handed over one at a time, in the order they were
// taken, so a handler that orders its own work (setup/runtime/queue.ts, by
// thread) sees them in that order.
//
// `onGiveUp(envelope, { entryId, attemptNumber, error })`, when given, is
// awaited when an entry is given up, because its last attempt failed or an
// attempt failed with a permanent error, before the entry is dead-lettered and
// acknowledged. It may be called again for the same entry. If it throws, the
// entry stays pending and the give-up is tried again after retryDelayMs.
function createConsumer(client, {
  stream,
  group,
  consumerName,
  handler,
  onGiveUp = async () => {},
  leaseMs = DEFAULTS.leaseMs,
  retryDelayMs = DEFAULTS.retryDelayMs,
  maxAttempts = DEFAULTS.maxAttempts,
  blockMs = DEFAULTS.blockMs,
  reclaimIntervalMs = DEFAULTS.reclaimIntervalMs,
  batchSize = DEFAULTS.batchSize,
}) {
  // How often a held entry's lease is refreshed: a fifth of leaseMs, so four
  // heartbeats in a row can fail before the lease runs out.
  const heartbeatIntervalMs = Math.max(1, Math.floor(leaseMs / 5));
  let running = false;
  // entryId -> heartbeat timer, for every entry this consumer holds: from the
  // moment it is taken until its handler returns, or until a heartbeat finds
  // that it is another consumer's.
  const held = new Map();
  // entryId -> the promise of its whole run, for every entry taken and not
  // yet done with. Unlike `held` it does not depend on the lease, so an entry
  // whose lease ran out under a running handler is still never started twice.
  const active = new Map();
  // The hand-off chain: an entry's bookkeeping, up to the call of its
  // handler, runs after that of the entry taken before it.
  let handOff = Promise.resolve();
  let loopPromise = null;
  let reclaimTimer = null;
  // A dedicated, duplicated connection for the blocking XREADGROUP call.
  // node-redis serializes all commands over one connection, so multiple
  // concurrent consumers (one per project's gateway/webhook stream, in the
  // same process) sharing the caller's `client` would queue behind each
  // other's blocking reads. Non-blocking commands (XACK, XAUTOCLAIM, ...)
  // stay on the shared `client`, which is fine to interleave.
  let readClient = null;

  async function getAttempts(entryId) {
    const value = await client.hGet(attemptsKey(stream, group), entryId);
    return value ? parseInt(value, 10) : 0;
  }

  async function bumpAttempts(entryId, by = 1) {
    return client.hIncrBy(attemptsKey(stream, group), entryId, by);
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

  function release(entryId) {
    const timer = held.get(entryId);
    if (timer) clearInterval(timer);
    held.delete(entryId);
  }

  // Heartbeat an entry until release(): keeps it from reaching leaseMs while
  // it waits to be handed over, waits inside the handler (the runtime,
  // setup/runtime/queue.ts, runs one thread's entries one after the other),
  // or runs. Stops on its own if the entry is no longer this consumer's. The
  // timer is unref'd, and stop() returns once every entry is released, so it
  // never keeps the process alive.
  function hold(entryId) {
    const timer = setInterval(() => {
      refreshLease(entryId).then((owned) => {
        // Only this heartbeat's own hold: the entry may have been released
        // and held again (by reclaim) while the refresh was in flight.
        if (!owned && held.get(entryId) === timer) release(entryId);
      }).catch((err) => {
        console.error(`[streams] lease heartbeat error on ${stream}/${group} ${entryId}:`, err.message);
      });
    }, heartbeatIntervalMs);
    timer.unref();
    held.set(entryId, timer);
  }

  // Take an entry: hold it, and run it once those taken before it have been
  // handed over. An entry this consumer is already running, or has yet to
  // hand over, is left alone; the check and the mark are one tick, so two
  // scans cannot both start it. Never throws.
  function take(entryId, fields) {
    if (!running || active.has(entryId)) return;
    hold(entryId);
    const begun = handOff.then(() => begin(entryId, fields));
    handOff = begun.catch(() => {});
    active.set(entryId, (async () => {
      try {
        const attempt = await begun;
        if (attempt) await settle(entryId, attempt);
      } catch (err) {
        // A Redis error around the handler (the lease refresh, attempt
        // bookkeeping, ack). Nothing awaits this until stop(), so a throw
        // here would be an unhandled rejection; instead the entry stays
        // pending, unheld, and is reclaimed after leaseMs.
        console.error(`[streams] error processing ${stream}/${group} ${entryId}:`, err.message);
      } finally {
        release(entryId);
        active.delete(entryId);
      }
    })());
  }

  // An entry's bookkeeping and the call of its handler. Answers the attempt,
  // whose `result` is the handler's own promise, without waiting for it; or
  // nothing, when the handler is not to be called.
  async function begin(entryId, fields) {
    // The lease starts again when the handler starts (BF-052, v7.0.1 audit
    // row 9). If the entry stopped being this consumer's while it waited
    // (reclaimed by another consumer, acked or deleted), it is not run here.
    if (!(await refreshLease(entryId))) {
      console.warn(`[streams] ${stream}/${group} ${entryId} is no longer held by ${consumerName}; not running it`);
      return null;
    }
    const envelope = fromStreamFields(fields);
    if (!envelope) {
      await deadLetter(client, stream, group, entryId, { raw: fields }, 'invalid_envelope', await getAttempts(entryId));
      return null;
    }
    const attemptNumber = await bumpAttempts(entryId);
    // From here until the handler returns, the entry is in flight: it is
    // reclaimable only after leaseMs, whatever an earlier attempt left.
    await client.hDel(retryableKey(stream, group), entryId);
    // Set when an earlier attempt gave the entry up and its report or its
    // dead-lettering was not finished. A permanent error gives an entry up at
    // any attempt, so the mark is read at each one.
    const givenUp = await client.hGet(givenUpKey(stream, group), entryId);
    // After stop(), an entry not yet handed over stays pending to this
    // consumer, for its next takeBack() or another consumer's reclaim.
    if (!running) {
      await bumpAttempts(entryId, -1);
      return null;
    }
    if (typeof givenUp === 'string') return { envelope, attemptNumber, givenUp };
    let result;
    try {
      result = Promise.resolve(handler(envelope, { entryId, attemptNumber }));
    } catch (err) {
      result = Promise.reject(err);
    }
    result.catch(() => {}); // settle() handles it, a few ticks from now
    return { envelope, attemptNumber, result };
  }

  // What an attempt's end does to its entry, and to no other.
  async function settle(entryId, { envelope, attemptNumber, givenUp, result }) {
    let returned = false;
    try {
      if (givenUp !== undefined) {
        await giveUp(entryId, envelope, givenUp, attemptNumber);
        return;
      }
      await result;
      returned = true;
      await client.xAck(stream, group, entryId);
      await client.hDel(attemptsKey(stream, group), entryId);
      await recordSuccess(client, stream, group);
    } catch (err) {
      if (err && err.notStarted) {
        await bumpAttempts(entryId, -1);
        return;
      }
      // A handler that returned is not given up for an ack that failed.
      const givingUp = !returned && givenUp === undefined && (err?.permanent || attemptNumber >= maxAttempts);
      if (givingUp) {
        try {
          const message = String(err?.message);
          await client.hSet(givenUpKey(stream, group), entryId, message);
          await giveUp(entryId, envelope, message, attemptNumber);
          return;
        } catch (failure) {
          err = failure;
        }
      }
      if (givingUp || attemptNumber >= maxAttempts) {
        console.error(`[streams] could not finish ${stream}/${group} ${entryId}, trying again after ${retryDelayMs} ms:`, err?.message);
      }
      // Leave pending, marked retryable: the handler has returned, so the
      // entry becomes reclaimable once its idle time exceeds retryDelayMs.
      await client.hSet(retryableKey(stream, group), entryId, String(attemptNumber));
    }
  }

  // The end of an entry that is given up, after its last attempt or at once
  // for a permanent error: reported, then dead-lettered and acknowledged, in
  // that order, so a crash in between repeats the report and loses nothing.
  async function giveUp(entryId, envelope, error, attemptNumber) {
    await onGiveUp(envelope, { entryId, attemptNumber, error });
    const reason = attemptNumber >= maxAttempts ? `retry exhausted: ${error}` : error;
    await deadLetter(client, stream, group, entryId, envelope, reason, attemptNumber);
  }

  // Claim one pending entry once it has been idle for minIdleMs, and take it.
  // XCLAIM re-checks the idle time atomically, so an entry that another
  // consumer claimed, or that its own consumer is still holding, since the
  // XPENDING read is left alone.
  async function claim(id, minIdleMs) {
    const claimed = await client.xClaim(stream, group, consumerName, minIdleMs, id);
    for (const entry of claimed || []) {
      if (!entry) continue;
      if (!entry.message) {
        // The entry was deleted or trimmed while pending; nothing to run.
        await client.xAck(stream, group, entry.id);
        await client.hDel(attemptsKey(stream, group), entry.id);
        await client.hDel(retryableKey(stream, group), entry.id);
        await client.hDel(givenUpKey(stream, group), entry.id);
        continue;
      }
      take(entry.id, entry.message);
    }
  }

  // Claim one pending entry if it has been idle past its own threshold:
  // retryDelayMs for an entry whose last attempt failed transiently, leaseMs
  // for any other (a handler still running, or one whose consumer died before
  // it returned). An entry this consumer is running is never claimed, however
  // long its heartbeat has failed.
  async function reclaimIfDue({ id, millisecondsSinceLastDelivery: idleMs }) {
    if (active.has(id)) return;
    const retryable = await client.hExists(retryableKey(stream, group), id);
    const thresholdMs = retryable ? retryDelayMs : leaseMs;
    if (idleMs < thresholdMs) return;
    await claim(id, thresholdMs);
  }

  // Calls `each` for every entry pending in the group that matches `filter`,
  // in stream order.
  async function forEachPending(filter, each) {
    let start = '-';
    while (running) {
      const pending = await client.xPendingRange(stream, group, start, '+', batchSize, filter);
      for (const entry of pending) {
        if (!running) return;
        await each(entry);
      }
      if (pending.length < batchSize) return;
      start = `(${pending[pending.length - 1].id}`;
    }
  }

  // Per-entry reclaim (BF-052). XAUTOCLAIM takes one min-idle-time for the
  // whole scan, so it cannot hold a running entry for leaseMs while retrying
  // a failed one after retryDelayMs. Instead, list pending entries idle past
  // the shorter of the two with XPENDING, and decide each one in
  // reclaimIfDue.
  async function reclaimStale() {
    try {
      await forEachPending({ IDLE: Math.min(retryDelayMs, leaseMs) }, reclaimIfDue);
    } catch (err) {
      console.error(`[streams] reclaim error on ${stream}/${group}:`, err.message);
    }
  }

  // `settled` is called once the first read is about to go out on an open
  // connection, or once it is known that it will not be soon: the first
  // attempt to connect failed (the client goes on trying), or the loop was
  // stopped or failed before that.
  async function loop(settled) {
    try {
      await ensureGroup(client, stream, group);
      if (!running) return; // stop() found no readClient to close
      readClient = client.duplicate();
      readClient.on('error', err => {
        console.error(`[streams] read connection error on ${stream}:`, err.message);
        settled();
      });
      await readClient.connect();
    } catch (err) {
      if (!running) return; // stop() closed readClient while it was connecting
      throw err;
    } finally {
      settled();
    }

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

      for (const { messages } of response || []) {
        for (const { id, message } of messages) take(id, message);
      }
    }

    await readClient.quit().catch(() => {});
  }

  return {
    // Take back, at once and in stream order, the entries pending to this
    // consumer's own name, which an earlier process of the same name left
    // (Concurrent Sessions REQ-09). An entry waiting for its retry delay
    // keeps it. Called before start(), and returns once those entries are
    // handed over, so they come before any new entry; a Redis error is
    // retried here, because no new entry may be read first.
    async takeBack() {
      running = true;
      while (running) {
        try {
          await forEachPending({ consumer: consumerName }, async ({ id }) => {
            if (active.has(id) || await client.hExists(retryableKey(stream, group), id)) return;
            await claim(id, 0);
          });
          await handOff;
          return;
        } catch (err) {
          console.error(`[streams] could not take back the entries of ${consumerName} on ${stream}/${group}, trying again:`, err.message);
          await new Promise(r => setTimeout(r, 1000));
        }
      }
    },
    // Returns once the consumer reads: its read connection is open, so an
    // entry added from here on can come to it. While Redis refuses that
    // connection, returns after the first attempt instead, and the consumer
    // reads as soon as a later attempt succeeds.
    async start() {
      if (loopPromise) return;
      running = true;
      await ensureGroup(client, stream, group);
      if (!running) return; // stopped meanwhile
      const settled = new Promise(resolve => { loopPromise = loop(resolve); });
      reclaimTimer = setInterval(() => { reclaimStale(); }, reclaimIntervalMs);
      await settled;
    },
    // Hand over no further entry, and return once every handler that was
    // called has returned and its entry is settled. Their heartbeats go on
    // until then, so a long wait loses no lease.
    async stop() {
      running = false;
      if (reclaimTimer) clearInterval(reclaimTimer);
      // Interrupt an in-flight blocking read immediately rather than waiting
      // up to blockMs for it to time out on its own — shutdown must be
      // prompt without abandoning work (the entry stays pending/reclaimable
      // either way, since nothing here acks it).
      //
      // A failed disconnect is ignored, and that has to include one thrown
      // synchronously: on a client that is already closed (a second stop()),
      // some `redis` releases' disconnect() throws ClientClosedError from
      // destroy() before it returns a promise, so a `.catch()` on its result
      // never sees it (BF-070). Awaiting inside try catches both.
      if (readClient?.isOpen) {
        try {
          await readClient.disconnect();
        } catch {
          // already closed, or closing failed: either way it is not reading
        }
      }
      if (loopPromise) await loopPromise;
      loopPromise = null;
      await Promise.all([...active.values()]);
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
