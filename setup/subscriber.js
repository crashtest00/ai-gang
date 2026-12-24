#!/usr/bin/env node
'use strict';

/**
 * Container Redis Streams Consumer
 *
 * Runs inside a project container. Consumes durable task entries from this
 * container's agent-dispatch stream(s) and invokes Claude Code for each one.
 * Replaces the Pub/Sub subscriber's in-memory queue with Redis Streams
 * consumer-group semantics: a task survives a container restart, an
 * unacknowledged task is reclaimed and retried, and a terminal outcome is
 * always durably reported back on the gateway stream.
 *
 * Required env vars:
 *   PROJECT_NAME          — matches the canonical project name recorded on the
 *                           work items in `core` (e.g. "hello-world"), which is
 *                           what a task envelope's `project` carries and what
 *                           makeTaskHandler below compares it against. Not a
 *                           Jira project name: no part of a dispatch reads one
 *   REDIS_HOST            — hostname of the Redis container
 *   REDIS_PORT            — Redis port (default 6379)
 *   ANTHROPIC_API_KEY     — required by Claude Code when the platform's
 *                           authMethod is "api-key"
 *   CLAUDE_CODE_OAUTH_TOKEN — required instead when it is "oauth-token"
 *                           (a token from `claude setup-token`)
 *
 * Optional env vars:
 *   AGENT_CHANNEL_SUFFIX   — scope this container to one agent role (e.g.
 *                            "backend"). Consumes exactly
 *                            vertair:agent:{project}:{suffix}.
 *   AGENT_CHANNEL_SUFFIXES — comma-separated list of roles for a single
 *                            container handling multiple roles (e.g.
 *                            "refinement,backend,frontend,devops"). Each
 *                            listed stream is consumed explicitly — there is
 *                            no wildcard/pattern subscription.
 *                            With neither this nor AGENT_CHANNEL_SUFFIX set, the
 *                            container consumes every agent in
 *                            services/scrummaster/config/agents.json except those
 *                            marked "assignableByRefinement": false
 *                            (setup/channel-suffixes.js). A suffix no agent there
 *                            owns makes the container exit at start.
 *   AGENTS_CONFIG_PATH     — where agents.json is read from; by default
 *                            /agent-config/agents.json (project container),
 *                            /app/config/agents.json (PM Agents container),
 *                            or the repository checkout.
 *   AGENT_DISPLAY_NAME     — label used in terminal task-status reports
 *                            (defaults to PROJECT_NAME).
 *   AGENT_MAX_ATTEMPTS     — must match ScrumMaster's per-stream maxAttempts
 *                            default (default 3).
 *   VERTAIR_SESSION_LAUNCHER — set only in the PM Agents container
 *                            (services/pm-agents/entrypoint): each session runs
 *                            as its agent's own user, through this launcher
 *                            (sessionCommand below; PM Agents REQ-23).
 *
 * Tasks are processed serially across all consumed streams — if a message
 * arrives while Claude is running, it waits until the current session
 * completes before being picked up (same behavior as the previous in-memory
 * queue, now backed by pending Streams entries instead of process memory).
 *
 * Each dispatch runs from a per-dispatch snapshot of everything an agent reads
 * during its session — the commons, the per-role definitions and the two role
 * handbooks (see setup/dispatch-snapshot.js) — with every mount path the
 * session is given for one of them rewritten onto that snapshot, so no file an
 * agent reads can change under it. The whole dispatch context is in the
 * session's environment rather than only in its prompt — seven variables:
 * PROJECT_NAME, REDIS_HOST, A2A_TASK_ID, A2A_CONTEXT_ID, A2A_LAST_MESSAGE_ID,
 * VERTAIR_COMMONS_DIR and VERTAIR_COMMONS_VERSION — with the snapshot's `tools/`
 * first on PATH, so a tool is invoked by name. A PM Agent dispatch adds an
 * eighth, VERTAIR_AGENT_ID, and may name the session's model (sessionLaunch
 * below; PM Agents REQ-20, REQ-21).
 *
 * A kind=TASK envelope's `payload` is a canonical A2A Message ({ kind:
 * "message", messageId, taskId, contextId, role, parts, ... }). This
 * subscriber only needs the
 * text Part(s) as the Claude Code prompt; it does not otherwise parse or
 * validate the message.
 */

const fs = require('fs');
const path = require('path');
const { createClient } = require('redis');
const { execFile } = require('child_process');
const { buildEnvelope, KIND } = require('./commons/tools/envelope');
const { ensureGroup, createConsumer, publish: streamsPublish } = require('./commons/tools/streams');
const {
  createSnapshot,
  installSkills,
  sessionEnv,
  rewriteAgentPaths,
  removeSnapshot,
  pruneSnapshotRoot,
} = require('./dispatch-snapshot');

const { suffixesOrExit } = require('./channel-suffixes');

const PROJECT_NAME = process.env.PROJECT_NAME;
const REDIS_HOST = process.env.REDIS_HOST || 'localhost';
const REDIS_PORT = process.env.REDIS_PORT || 6379;
const AGENT_DISPLAY_NAME = process.env.AGENT_DISPLAY_NAME || PROJECT_NAME;
const MAX_ATTEMPTS = parseInt(process.env.AGENT_MAX_ATTEMPTS || '3', 10);

if (!PROJECT_NAME) {
  console.error('[subscriber] PROJECT_NAME env var is required');
  process.exit(1);
}

const NORMALIZED_PROJECT = PROJECT_NAME.toLowerCase();
const REDIS_URL = `redis://${REDIS_HOST}:${REDIS_PORT}`;
const GATEWAY_STREAM = `vertair:gateway:${NORMALIZED_PROJECT}`;

function agentStreamName(suffix) {
  return `vertair:agent:${NORMALIZED_PROJECT}:${suffix}`;
}

// Extract the Claude Code prompt text from a kind=TASK envelope's payload —
// a canonical A2A Message (the text Part(s) of `payload.parts`). The A2A
// Message, not a bare
// `.prompt` field, is the wire contract for the payload's content.
function extractPrompt(payload) {
  const parts = payload?.parts;
  if (!Array.isArray(parts)) return null;
  const text = parts.filter(p => p.kind === 'text').map(p => p.text).join('\n\n');
  return text || null;
}

// A PM Agent dispatch (PM Agents REQ-20, REQ-21) opens with ScrumMaster's
// `## DISPATCH` block (services/scrummaster/src/prompt.js): its first line is
// exactly the heading, and it ends at the first blank line, so nothing taken
// from a work item can be part of it. It carries the agent's catalog id and,
// when the task's step names one, the model to run it on. Every other dispatch
// has no such block and starts exactly as before.
const DISPATCH_HEADING = '## DISPATCH';
const DISPATCH_FIELDS = { 'Agent id': 'agentId', Model: 'model' };
// A value goes into an environment variable and a command-line argument, so
// it is one token that cannot be read as an option.
const DISPATCH_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:\/@+-]*$/;

// The session's launch, from the dispatch prompt: the prompt the session is
// given (the block removed), the harness's arguments, and the environment the
// block adds. The session's agent id is VERTAIR_AGENT_ID; its session id is the
// harness's own, which the harness exports to the commands a session runs
// (CLAUDE_CODE_SESSION_ID, the value the submit tool already sends as
// metadata.sessionId) — this subscriber neither mints nor chooses it. The
// model argument is passed only when the block names a model; without one the
// harness runs the deployment's default. Throws when the block is malformed.
function sessionLaunch(prompt) {
  const args = ['--print', '--dangerously-skip-permissions'];
  const lines = prompt.split('\n');
  if (lines[0] !== DISPATCH_HEADING) {
    return { prompt, args: [...args, '-'], env: {}, agentId: null, model: null };
  }
  const fields = {};
  let end = 1;
  for (; end < lines.length && lines[end] !== ''; end += 1) {
    const match = /^([^:]+): (.*)$/.exec(lines[end]);
    const key = match && DISPATCH_FIELDS[match[1]];
    if (!key || fields[key] !== undefined) throw new Error(`malformed ${DISPATCH_HEADING} line: "${lines[end]}"`);
    if (!DISPATCH_VALUE.test(match[2])) throw new Error(`malformed ${DISPATCH_HEADING} value for "${match[1]}": "${match[2]}"`);
    fields[key] = match[2];
  }
  if (end >= lines.length) throw new Error(`${DISPATCH_HEADING} block is not followed by a prompt`);
  if (!fields.agentId) throw new Error(`${DISPATCH_HEADING} block names no agent id`);
  const model = fields.model || null;
  return {
    prompt: lines.slice(end + 1).join('\n'),
    args: [...args, ...(model ? ['--model', model] : []), '-'],
    env: { VERTAIR_AGENT_ID: fields.agentId },
    agentId: fields.agentId,
    model,
  };
}

// PM Agents REQ-23. In the PM Agents container every agent has a user of its
// own, named for its id, and only that user can read the agent's library
// credential. A session there runs as its agent's user, through the launcher
// this variable names (services/pm-agents/session), by sudo; this process's
// own user, which may run the launcher as each agent, never runs a session,
// so a dispatch that names no agent is not launched. Without the variable, as
// in every project container, the harness starts directly, as before.
const SESSION_LAUNCHER = process.env.VERTAIR_SESSION_LAUNCHER || '';

// The command that starts the session for a launch (sessionLaunch above).
// Throws when this container runs sessions as their agents and the dispatch
// names none.
function sessionCommand(launch) {
  if (!SESSION_LAUNCHER) return { file: 'claude', args: launch.args };
  if (!launch.agentId) {
    throw new Error('this container runs each session as its agent\'s own user, and the dispatch names no agent');
  }
  return { file: 'sudo', args: ['-n', '-u', launch.agentId, '--', SESSION_LAUNCHER, 'claude', ...launch.args] };
}

// A session run as its agent's user reads the dispatch's snapshot through
// the group it shares with this process: every directory is opened to the
// group for reading, every file for reading (and running, where its owner
// may run it), and `state/`, where the submit tool keeps the session's
// chain, for writing. Nothing else in the snapshot is writable by the
// session. Its content is unchanged, so its version stamp still holds.
function shareSnapshotWithSession(snapshot) {
  const open = (target, isDir) => {
    const mode = fs.statSync(target).mode & 0o7777;
    const group = isDir || mode & 0o100 ? 0o050 : 0o040;
    fs.chmodSync(target, mode | group);
  };
  const walk = dir => {
    open(dir, true);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(target);
      else if (entry.isFile()) open(target, false);
    }
  };
  walk(snapshot.dispatchDir);
  fs.chmodSync(snapshot.stateDir, (fs.statSync(snapshot.stateDir).mode & 0o7777) | 0o070);
}

// Exits at start, naming the suffix, when one is unknown (BF-050).
function suffixList() {
  return suffixesOrExit(process.env);
}

// Serialize Claude invocations across every stream this container consumes —
// preserves the original single-container behavior where only one task runs
// at a time, now enforced with an explicit queue instead of process-local
// pub/sub delivery order.
let chain = Promise.resolve();
function runSerially(fn) {
  const result = chain.then(fn, fn);
  chain = result.catch(() => {});
  return result;
}

async function publishTaskStatus(client, envelope, statusPayload) {
  const statusEnvelope = buildEnvelope({
    kind: KIND.TASK_STATUS,
    project: NORMALIZED_PROJECT,
    taskId: envelope.taskId,
    contextId: envelope.contextId,
    correlationId: envelope.messageId,
    payload: {
      // taskId is the work item's own canonical id in both modes (one
      // Task per work item for its whole lifecycle). `ticket_key` is a
      // generic field name that stays; it carries that canonical id, never
      // a Jira issue key (V5.1 REQ-06).
      ticket_key: envelope.taskId,
      agent_name: AGENT_DISPLAY_NAME,
      ...statusPayload,
    },
  });
  await streamsPublish(client, GATEWAY_STREAM, statusEnvelope);
}

// Run Claude Code for one task envelope. Returns { success, reason,
// diagnostic } — never throws, so the caller decides retry/terminal-status
// behavior explicitly rather than via exception flow.
function runClaude(envelope) {
  const dispatchPrompt = extractPrompt(envelope.payload);
  return new Promise(resolve => {
    if (!dispatchPrompt) {
      resolve({ success: false, reason: 'invalid_message', diagnostic: 'payload has no text Part' });
      return;
    }

    let launch;
    let command;
    try {
      launch = sessionLaunch(dispatchPrompt);
      command = sessionCommand(launch);
    } catch (launchErr) {
      console.error(`[subscriber] Dispatch block unusable for ${envelope.taskId}: ${launchErr.message}`);
      resolve({ success: false, reason: 'invalid_message', diagnostic: launchErr.message });
      return;
    }
    const prompt = launch.prompt;

    // Snapshot the mount for this dispatch before spawning the session, so a
    // `git pull` on the host cannot change a tool, a skill, a role definition
    // or a handbook under the running session, and stamp the session with the
    // snapshot's content hash. See setup/dispatch-snapshot.js.
    let snapshot;
    try {
      snapshot = createSnapshot();
      installSkills(snapshot);
      if (SESSION_LAUNCHER) shareSnapshotWithSession(snapshot);
    } catch (snapshotErr) {
      if (snapshot) {
        try { removeSnapshot(snapshot); } catch { /* best effort */ }
      }
      console.error(`[subscriber] Commons snapshot failed for ${envelope.taskId}: ${snapshotErr.message}`);
      resolve({ success: false, reason: 'commons_snapshot_failed', diagnostic: snapshotErr.message });
      return;
    }

    // ScrumMaster's prompt opens with the role definition's path, a fixed
    // `/agent-docs/agents/<role>.md` from its own config, and the definition it
    // points at names its handbook the same way. Both are snapshotted, so both
    // paths are rewritten onto this dispatch's snapshot — the definition and
    // the handbook inside `createSnapshot`, the prompt here — and the session
    // is given no path into the live mount for either (Agent Commons REQ-02,
    // Amendment 1).
    const sessionPrompt = rewriteAgentPaths(prompt, snapshot);

    console.log(
      `[subscriber] Starting Claude for ticket ${envelope.taskId}` +
      (launch.agentId ? ` as ${launch.agentId}, model ${launch.model || 'the deployment default'}` : '') +
      (SESSION_LAUNCHER ? `, as that agent's own user through ${SESSION_LAUNCHER}` : '')
    );
    console.log(`[subscriber] Commons snapshot ${snapshot.commonsDir} version ${snapshot.version} for ${envelope.taskId}`);
    console.log(
      `[subscriber] Snapshot ${snapshot.dispatchDir} carries ${snapshot.entries.join(', ')}; `
      + `mount paths rewritten in the prompt: ${sessionPrompt === prompt ? 'none' : 'yes'}, `
      + `in ${snapshot.rewritten.length} snapshotted document(s)${snapshot.rewritten.length ? ` (${snapshot.rewritten.join(', ')})` : ''}`
    );

    // Pass the prompt via stdin to avoid shell escaping issues with complex prompts
    // Only a dispatch that names its agent gives the session VERTAIR_AGENT_ID:
    // a value this process inherited is never passed on to another session.
    const { VERTAIR_AGENT_ID: _inherited, ...inheritedEnv } = process.env;
    const child = execFile(
      command.file,
      command.args,
      {
        env: {
          ...inheritedEnv,
          ...launch.env,
          PROJECT_NAME,
          REDIS_HOST,
          A2A_TASK_ID: envelope.taskId,
          A2A_CONTEXT_ID: envelope.contextId,
          // The A2A message id of the dispatch message this session is
          // replying to. A kind=TASK envelope's `payload` *is* the canonical
          // A2A Message (see the header contract above), so the id is
          // payload.messageId — not envelope.messageId, which is the
          // transport id envelope.js mints for the stream entry.
          A2A_LAST_MESSAGE_ID: envelope.payload?.messageId,
          // PATH (snapshot tools first), VERTAIR_COMMONS_DIR and
          // VERTAIR_COMMONS_VERSION. Spread last so its PATH wins.
          ...sessionEnv(snapshot),
        },
        timeout: 30 * 60 * 1000, // 30 minute timeout per task
      },
      (err, _stdout, stderr) => {
        // The session has ended: the snapshot and any per-session state a tool
        // kept beside it go with it.
        try {
          removeSnapshot(snapshot);
        } catch (cleanupErr) {
          console.error(`[subscriber] Could not remove snapshot ${snapshot.dispatchDir}: ${cleanupErr.message}`);
        }
        // Bounded, best-effort diagnostic — not a guarantee that no secret
        // ever appears in agent stderr output; this truncates but does not
        // scrub.
        const diagnostic = stderr ? stderr.slice(0, 500) : undefined;
        if (err) {
          const reason = err.killed ? 'timeout' : `exit_code_${err.code ?? 'unknown'}`;
          console.error(`[subscriber] Claude failed for ${envelope.taskId}: ${reason}`);
          resolve({ success: false, reason, diagnostic });
        } else {
          console.log(`[subscriber] Claude completed ticket ${envelope.taskId}`);
          resolve({ success: true });
        }
      }
    );

    // Write the prompt to Claude's stdin, then close stdin to signal end of input
    child.stdin.write(sessionPrompt);
    child.stdin.end();
  });
}

function makeTaskHandler(client) {
  return async function handleTaskEnvelope(envelope, meta) {
    if (envelope.project !== NORMALIZED_PROJECT) {
      const err = new Error(
        `task envelope declares project "${envelope.project}", does not match this container's project "${NORMALIZED_PROJECT}"`
      );
      err.permanent = true;
      throw err;
    }

    const result = await runSerially(() => runClaude(envelope));

    if (result.success) {
      await publishTaskStatus(client, envelope, { status: 'completed' });
      return;
    }

    // A retryable attempt failure stays delivery metadata; only publish the
    // terminal 'failed' Task outcome once attempts are exhausted.
    if (meta.attemptNumber >= MAX_ATTEMPTS) {
      await publishTaskStatus(client, envelope, {
        status: 'failed',
        reason: result.reason,
        diagnostic: result.diagnostic,
      });
    }

    throw new Error(result.reason);
  };
}

async function main() {
  const suffixes = suffixList();
  const client = createClient({ url: REDIS_URL });
  client.on('error', err => console.error('[subscriber] Redis error:', err));
  await client.connect();
  console.log(`[subscriber] Connected to ${REDIS_URL} for project ${PROJECT_NAME}`);

  // Anything left in the snapshot root belongs to a process that no longer
  // exists: a subscriber that was killed rather than shut down never reaches
  // removeSnapshot, and pm2 restarts it. Swept once, here, before the first
  // consumer starts — dispatches are serial, so from the next line on a
  // directory in there may be the running session's (see pruneSnapshotRoot).
  try {
    const pruned = pruneSnapshotRoot();
    if (pruned.length) {
      console.log(`[subscriber] Removed ${pruned.length} commons snapshot(s) left behind by an earlier process`);
    }
  } catch (pruneErr) {
    console.error(`[subscriber] Could not sweep the snapshot root: ${pruneErr.message}`);
  }

  const handler = makeTaskHandler(client);
  const consumerName = process.env.HOSTNAME || `${PROJECT_NAME}-container`;
  const consumers = [];

  for (const suffix of suffixes) {
    const stream = agentStreamName(suffix);
    const group = `agent-${suffix}`;
    await ensureGroup(client, stream, group);
    const consumer = createConsumer(client, {
      stream,
      group,
      consumerName,
      handler,
      maxAttempts: MAX_ATTEMPTS,
    });
    await consumer.start();
    consumers.push(consumer);
    console.log(`[subscriber] Consuming ${stream} as ${group}/${consumerName}`);
  }

  const shutdown = async () => {
    console.log('[subscriber] Shutting down — stopping consumers cleanly');
    await Promise.all(consumers.map(c => c.stop()));
    await client.quit();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) {
  main().catch(err => {
    console.error('[subscriber] Fatal error:', err);
    process.exit(1);
  });
}

// For services/scrummaster/src/subscriberLaunch.test.js, which checks the
// launch a dispatch prompt produces without starting a consumer.
module.exports = { sessionLaunch };
