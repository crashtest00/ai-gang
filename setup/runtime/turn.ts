// One harness turn (Agent Runtime REQ-06, REQ-08, REQ-13), in its first
// form: the binding's launch run once, from a per-turn snapshot of the
// agent-docs mount, with the prompt on standard input, under a wall-clock cap.
//
// Two hooks are left for the cancellation track to fill:
//   - takeCheckout() is taken before a turn and released after it. In this
//     form it keeps today's behaviour, one turn at a time in the process; the
//     checkout lock, held by a writer and never by a verifier, replaces it
//     (REQ-12).
//   - Turn.cancel() is how the lease reports a cancel (setup/runtime/lease.ts)
//     and how the wall-clock cap ends a turn. In this form it signals the
//     turn's process group; the process-tree walk under an init subreaper
//     replaces it (REQ-13).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { sessionCommand } from './launch.ts';
import type { Launch } from './launch.ts';

const require = createRequire(import.meta.url);
const snapshots = require('../dispatch-snapshot.js');

// ---------------------------------------------------------------------------
// The checkout hook (REQ-12)
// ---------------------------------------------------------------------------

let checkoutChain: Promise<unknown> = Promise.resolve();

// Resolves, once the turn may run, to the function that releases it.
export function takeCheckout(_step: { threadId: string; launch: Launch }): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const previous = checkoutChain;
  checkoutChain = previous.then(() => held);
  return previous.then(() => release);
}

// ---------------------------------------------------------------------------
// A session run as its agent's user (the PM Agents container)
// ---------------------------------------------------------------------------

// A session run as its agent's user reads the turn's snapshot through the
// group it shares with this process: every directory is opened to the group
// for reading, every file for reading (and running, where its owner may run
// it), and `state/`, where the submit tool keeps the session's chain, for
// writing. Nothing else in the snapshot is writable by the session.
function shareSnapshotWithSession(snapshot: any): void {
  const open = (target: string, isDir: boolean) => {
    const mode = fs.statSync(target).mode & 0o7777;
    const group = isDir || mode & 0o100 ? 0o050 : 0o040;
    fs.chmodSync(target, mode | group);
  };
  const walk = (dir: string) => {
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

// ---------------------------------------------------------------------------
// The turn
// ---------------------------------------------------------------------------

export interface TurnSpec {
  launch: Launch;
  prompt: string;
  project: string;
  redisHost: string;
  threadId: string;
  contextId: string;
  lastMessageId: string | undefined;
  token: string;
  outputFile: string;
  wallMs: number;
  graceMs: number;
}

export interface TurnResult {
  outcome: 'completed' | 'failed' | 'cancelled';
  reason?: string;
  diagnostic?: string;
  output: string;
  pid?: number;
}

export interface Turn {
  result: Promise<TurnResult>;
  cancel(reason: string): void;
}

// The part of a turn's output kept on its step's record; the whole of it is
// in the thread directory's file.
const RECORD_OUTPUT_LIMIT = 64 * 1024;

export function runTurn(spec: TurnSpec): Turn {
  let cancelled: string | null = null;
  let child: ReturnType<typeof spawn> | null = null;
  let killTimer: NodeJS.Timeout | null = null;
  let ended = false;

  const signalGroup = (signal: NodeJS.Signals) => {
    if (!child || child.pid === undefined || ended) return;
    try { process.kill(-child.pid, signal); } catch { /* gone, or not ours to signal */ }
    try { child.kill(signal); } catch { /* gone */ }
  };

  // Signals a started turn: SIGTERM, then SIGKILL after the grace period.
  const stop = () => {
    signalGroup('SIGTERM');
    killTimer = setTimeout(() => signalGroup('SIGKILL'), spec.graceMs);
    killTimer.unref();
  };

  const cancel = (reason: string) => {
    if (ended || cancelled) return;
    cancelled = reason;
    console.log(`[runtime] Cancelling the turn on ${spec.threadId}: ${reason}`);
    if (child) stop();
  };

  const result = (async (): Promise<TurnResult> => {
    const release = await takeCheckout({ threadId: spec.threadId, launch: spec.launch });
    let snapshot: any;
    try {
      if (cancelled) return { outcome: 'cancelled', reason: cancelled, output: '' };
      const launcher = process.env.VERTAIR_SESSION_LAUNCHER || '';
      const command = sessionCommand(spec.launch, launcher);
      try {
        snapshot = snapshots.createSnapshot({ skills: spec.launch.skills });
        snapshots.installSkills(snapshot);
        if (launcher) shareSnapshotWithSession(snapshot);
      } catch (err: any) {
        if (snapshot) { try { snapshots.removeSnapshot(snapshot); } catch { /* best effort */ } }
        snapshot = undefined;
        return { outcome: 'failed', reason: 'commons_snapshot_failed', diagnostic: err.message, output: '' };
      }
      const sessionPrompt = snapshots.rewriteAgentPaths(spec.prompt, snapshot);
      // Only a dispatch that names its agent gives the session
      // VERTAIR_AGENT_ID: a value this process inherited is never passed on.
      const { VERTAIR_AGENT_ID: _inherited, ...inheritedEnv } = process.env;
      const env = {
        ...inheritedEnv,
        ...spec.launch.env,
        PROJECT_NAME: spec.project,
        REDIS_HOST: spec.redisHost,
        A2A_TASK_ID: spec.threadId,
        A2A_CONTEXT_ID: spec.contextId,
        A2A_LAST_MESSAGE_ID: spec.lastMessageId,
        // The thread the turn belongs to and the project's token, so a tool
        // the turn runs reaches its own thread's records in Core (REQ-11).
        VERTAIR_THREAD_ID: spec.threadId,
        VERTAIR_CORE_TOKEN: spec.token,
        // PATH (snapshot tools first), VERTAIR_COMMONS_DIR and
        // VERTAIR_COMMONS_VERSION. Spread last so its PATH wins.
        ...snapshots.sessionEnv(snapshot),
      };
      console.log(
        `[runtime] Starting a turn on ${spec.threadId} as ${spec.launch.agentId}, model ${spec.launch.model}, `
        + `tools ${spec.launch.tools.join(', ') || 'none'}, skills ${spec.launch.skills.join(', ') || 'none'}`
        + `${spec.launch.maxSteps ? `, at most ${spec.launch.maxSteps} steps` : ''}`
        + (launcher ? `, as that agent's own user through ${launcher}` : ''),
      );
      return await new Promise<TurnResult>(resolve => {
        const out = fs.openSync(spec.outputFile, 'a', 0o640);
        let output = '';
        let stderr = '';
        let wallTimer: NodeJS.Timeout | null = null;
        const finish = (r: TurnResult) => {
          if (ended) return;
          ended = true;
          if (wallTimer) clearTimeout(wallTimer);
          if (killTimer) clearTimeout(killTimer);
          try { fs.closeSync(out); } catch { /* closed */ }
          resolve(r);
        };
        // The turn is the leader of a process group of its own, so a cancel
        // reaches the processes it starts in that group.
        child = spawn(command.file, command.args, { env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
        const pid = child.pid;
        // A cancel that arrived while the snapshot was made.
        if (cancelled) stop();
        child.stdout!.on('data', (chunk: Buffer) => {
          fs.writeSync(out, chunk);
          output = (output + chunk.toString()).slice(-RECORD_OUTPUT_LIMIT);
        });
        child.stderr!.on('data', (chunk: Buffer) => {
          fs.writeSync(out, chunk);
          if (stderr.length < 500) stderr += chunk.toString();
        });
        child.on('error', (err: any) => {
          finish({ outcome: 'failed', reason: `exit_code_${err.code ?? 'unknown'}`, diagnostic: err.message, output, pid });
        });
        child.on('close', (code: number | null, signal: string | null) => {
          const diagnostic = stderr ? stderr.slice(0, 500) : undefined;
          if (cancelled) finish({ outcome: 'cancelled', reason: cancelled, diagnostic, output, pid });
          else if (code === 0) finish({ outcome: 'completed', output, pid });
          else finish({ outcome: 'failed', reason: `exit_code_${code ?? signal ?? 'unknown'}`, diagnostic, output, pid });
        });
        // REQ-08: the wall-clock cap per turn; a turn that reaches it is
        // cancelled as any cancel is.
        wallTimer = setTimeout(() => cancel('timeout'), spec.wallMs);
        wallTimer.unref();
        child.stdin!.on('error', () => { /* the session closed its input early */ });
        child.stdin!.write(sessionPrompt);
        child.stdin!.end();
      });
    } finally {
      if (snapshot) {
        try { snapshots.removeSnapshot(snapshot); } catch (err: any) {
          console.error(`[runtime] Could not remove snapshot ${snapshot.dispatchDir}: ${err.message}`);
        }
      }
      release();
    }
  })();

  return { result, cancel };
}
