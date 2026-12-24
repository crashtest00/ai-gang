'use strict';

// Chat Panel REQ-03, REQ-04, REQ-06: the chat process. The one long-running
// process in the PM Agents container that starts, feeds and ends chat
// sessions. The entrypoint starts it under pm2, beside the subscribers, even
// when no project enables a PM Agent.
//
// It meets Core only in Redis (REDIS_HOST, REDIS_PORT), with the keys Core's
// side defines (services/core/library/chat.py):
//
//   vertair:chat:commands             the command stream Core writes; each
//                                     entry is deleted once read, since a
//                                     start's carries the session's token
//   vertair:chat:events:<sessionId>   the session's events, written with
//                                     NOMKSTREAM: Core creates the stream
//                                     with the session's record and deletes
//                                     it with the record
//   vertair:chat:attached:<sessionId> Core's attached key, checked every
//                                     third of idleSeconds; the session
//                                     ends when it is gone
//   vertair:chat:live:<sessionId>     the live key, written here before the
//                                     session's tool can start, refreshed
//                                     every third of liveSeconds, and
//                                     deleted when the session ends
//
// A command is one of:
//
//   start      sessionId, repo, token, idleSeconds, liveSeconds
//   message    sessionId, text
//   interrupt  sessionId
//   stop       sessionId
//
// A start written more than 30 seconds before it is read is ignored: Core
// has already answered it 503. On start, before reading any command, the
// process ends every session's processes an earlier start left running and
// deletes every live key, since no session survives a restart. If ending
// them fails three times, it exits non-zero instead, before it deletes a
// live key or reads a command, and pm2 starts it again.
//
// A session ends when it is stopped, when its attached key or its live key
// is gone, when its tool crashes, or when this process is told to stop.
// Ending it deletes its live key, so Core refuses its token from then on,
// and ends its subprocess and every child.
//
// The session's tool runs through an adapter (adapters/, REQ-04), which the
// configuration selects (VERTAIR_CHAT_ADAPTER, REQ-07), as library-chat,
// through the chat launcher (VERTAIR_CHAT_LAUNCHER) by sudo (runner.js).
// The session's environment holds its token, its ids, Core's URL
// (VERTAIR_CORE_URL) and the merge route (VERTAIR_MERGE_ROUTE); nothing else of
// this process's environment reaches it, except the PM_AGENTS_* paths a test
// sets. The working tree of repository <repo> is LIBRARY_WORK_ROOT/<repo>
// (default /var/lib/vertair/library-work, the container's mount).

const fs = require('node:fs');
const path = require('node:path');
const { createClient } = require('redis');

const adapters = require('./adapters');
const { createRunner } = require('./runner');

const COMMANDS = 'vertair:chat:commands';
const eventsKey = (id) => `vertair:chat:events:${id}`;
const attachedKey = (id) => `vertair:chat:attached:${id}`;
const liveKey = (id) => `vertair:chat:live:${id}`;

// Where every agent reaches Core, and the library's merge route.
const CORE_URL = 'http://core:9100';
const MERGE_ROUTE = '/api/merge';

const START_MAX_AGE_MS = 30 * 1000;
const SWEEP_ATTEMPTS = 3;
// The retries keep a failing run longer than pm2's default `min_uptime` (1 s), so pm2 keeps restarting it rather than stopping it as unstable; lowering the wait or removing the retries changes that.
const SWEEP_RETRY_MS = 1000;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const log = (message) => process.stdout.write(`[chat] ${message}\n`);

function positiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

// The environment a session's tool gets: its own variables, PATH, and the
// test's path overrides.
function baseEnvironment() {
  const env = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' };
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('PM_AGENTS_')) env[name] = value;
  }
  return env;
}

function sessionEnvironment(id, repo, token) {
  return {
    ...baseEnvironment(),
    VERTAIR_CHAT_SESSION_ID: id,
    VERTAIR_CHAT_REPO: repo,
    VERTAIR_LIBRARY_TOKEN: token,
    VERTAIR_CORE_URL: CORE_URL,
    VERTAIR_MERGE_ROUTE: MERGE_ROUTE,
  };
}

async function main() {
  const adapter = adapters.load(process.env.VERTAIR_CHAT_ADAPTER);
  const runner = createRunner({ launcher: process.env.VERTAIR_CHAT_LAUNCHER });
  const workRoot = process.env.LIBRARY_WORK_ROOT || '/var/lib/vertair/library-work';
  const url = `redis://${process.env.REDIS_HOST || 'localhost'}:${process.env.REDIS_PORT || '6379'}`;

  const client = createClient({ url });
  client.on('error', (err) => log(`redis: ${err.message}`));
  await client.connect();
  const reader = client.duplicate();
  reader.on('error', (err) => log(`redis: ${err.message}`));
  await reader.connect();

  // REQ-06: no session survives a restart. An earlier start that exited
  // without ending its sessions (a crash) left their processes running, so
  // they are ended first, then their live keys are deleted. While they may
  // still run, this process does not become ready: it exits, and pm2 starts
  // it again.
  for (let attempt = 1; ; attempt += 1) {
    const ended = await runner.endAll(baseEnvironment());
    if (ended.status === 0) break;
    const why = ended.status === null ? ended.stderr : `status ${ended.status}${ended.stderr ? `: ${ended.stderr}` : ''}`;
    log(`ending the processes an earlier start left failed, attempt ${attempt} of ${SWEEP_ATTEMPTS} (${why})`);
    if (attempt === SWEEP_ATTEMPTS) {
      throw new Error(`the processes an earlier start left may still run: ending them failed ${SWEEP_ATTEMPTS} times`);
    }
    await new Promise((resolve) => setTimeout(resolve, SWEEP_RETRY_MS));
  }
  let cursor = '0';
  let purged = 0;
  do {
    const [next, keys] = await client.sendCommand(['SCAN', cursor, 'MATCH', liveKey('*'), 'COUNT', '500']);
    cursor = next;
    if (keys.length) purged += await client.del(keys);
  } while (cursor !== '0');
  log(`ready: deleted ${purged} live key(s) left by an earlier start`);

  const sessions = new Map();
  let stopping = false;

  function write(session, event) {
    if (session.ended) return;
    const fields = [];
    for (const [name, value] of Object.entries(event)) {
      if (name === 'fatal' || value === undefined || value === null) continue;
      fields.push(name, typeof value === 'string' ? value : JSON.stringify(value));
    }
    session.writes = session.writes
      .then(() => client.sendCommand(['XADD', eventsKey(session.id), 'NOMKSTREAM', '*', ...fields]))
      .catch((err) => log(`session ${session.id}: an event was not written: ${err.message}`));
  }

  function pump(session) {
    if (session.ended || session.busy || !session.queue.length) return;
    session.busy = true;
    try {
      session.tool.send(session.queue.shift());
    } catch (err) {
      session.busy = false;
      write(session, { type: 'error', message: err.message });
    }
  }

  async function end(session, why) {
    if (session.ended) return;
    session.ended = true;
    sessions.delete(session.id);
    clearInterval(session.refresh);
    clearInterval(session.check);
    log(`session ${session.id} ends: ${why}`);
    await Promise.allSettled([client.del(liveKey(session.id)), session.tool.stop()]);
  }

  async function start(entryId, fields) {
    const id = fields.sessionId;
    const writtenMs = Number(entryId.split('-')[0]);
    if (Date.now() - writtenMs > START_MAX_AGE_MS) {
      log(`start for ${id} ignored: written ${Math.round((Date.now() - writtenMs) / 1000)} s before it was read`);
      return;
    }
    const idle = positiveInteger(fields.idleSeconds);
    const live = positiveInteger(fields.liveSeconds);
    const repo = fields.repo || '';
    if (!SESSION_ID.test(id || '') || !fields.token || !idle || !live || !REPO.test(repo)) {
      log(`start for ${JSON.stringify(id)} ignored: it is malformed`);
      return;
    }
    if (sessions.has(id)) return;
    const cwd = path.join(workRoot, repo);
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      log(`start for ${id} ignored: no working tree for ${repo} at ${cwd}`);
      return;
    }

    // The live key exists before the session's tool can start.
    await client.set(liveKey(id), '1', { EX: live });
    const session = {
      id, busy: false, ended: false, queue: [], writes: Promise.resolve(), tool: adapter.create(runner),
    };
    sessions.set(id, session);
    session.tool.on('event', (event) => {
      write(session, event);
      if (event.type === 'error' && event.fatal) {
        end(session, 'the agent tool crashed');
      } else if (event.type === 'turn_end') {
        session.busy = false;
        pump(session);
      }
    });
    session.tool.start(cwd, sessionEnvironment(id, repo, fields.token));
    session.refresh = setInterval(async () => {
      if ((await client.set(liveKey(id), '1', { EX: live, XX: true }).catch(() => 'unknown')) === null) {
        end(session, 'its live key is gone');
      }
    }, (live * 1000) / 3);
    session.check = setInterval(async () => {
      if ((await client.exists(attachedKey(id)).catch(() => 1)) === 0) end(session, 'no browser is attached');
    }, (idle * 1000) / 3);
    log(`session ${id} started in ${cwd}`);
  }

  async function handle(entryId, fields) {
    const session = sessions.get(fields.sessionId);
    switch (fields.type) {
      case 'start':
        await start(entryId, fields);
        break;
      case 'message':
        if (session && fields.text) {
          session.queue.push(fields.text);
          pump(session);
        }
        break;
      case 'interrupt':
        if (session && session.busy) session.tool.interrupt();
        break;
      case 'stop':
        if (session) await end(session, 'stopped');
        break;
      default:
        log(`command ${entryId} ignored: unknown type ${JSON.stringify(fields.type)}`);
    }
  }

  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    const open = [...sessions.values()];
    log(`${signal}: ending ${open.length} session(s)`);
    await Promise.allSettled(open.map((session) => end(session, signal)));
    await Promise.allSettled(open.map((session) => session.writes));
    reader.disconnect().catch(() => {});
    await client.quit().catch(() => {});
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  let after = '0-0';
  while (!stopping) {
    let batches;
    try {
      batches = await reader.xRead({ key: COMMANDS, id: after }, { BLOCK: 1000, COUNT: 50 });
    } catch (err) {
      if (stopping) break;
      log(`reading the command stream failed: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      continue;
    }
    for (const batch of batches || []) {
      for (const { id: entryId, message: fields } of batch.messages) {
        after = entryId;
        await client.xDel(COMMANDS, entryId);
        try {
          await handle(entryId, fields);
        } catch (err) {
          log(`command ${entryId} failed: ${err.message}`);
        }
      }
    }
  }
}

main().catch((err) => {
  process.stderr.write(`[chat] cannot start: ${err.message}\n`);
  process.exit(1);
});
