// One harness turn (Agent Runtime REQ-06, REQ-08, REQ-12, REQ-13): the
// binding's launch run once, from a per-turn snapshot of the agent-docs
// mount, with the prompt on standard input, under a wall-clock cap.
//
// The checkout (setup/runtime/checkout.ts): a writer's turn holds the
// project's checkout lock in Core for the whole turn and runs in the
// checkout; a verifier's turn runs in a snapshot of it, with no remote and no
// repository credential. Turns of one runtime process still run one at a
// time, as the subscriber's did, because each installs its skills into the
// process's one home directory.
//
// The cancel (setup/runtime/cancel.ts): each turn runs under the init program
// in its subreaper mode, `tini -s`, as the root of a process session of its
// own. Turn.cancel(), which the lease calls on a cancel (setup/runtime/
// lease.ts) and the wall-clock cap calls at the cap, walks the root's process
// tree until none of it is left. A writer whose processes cannot be confirmed
// ended keeps the checkout lock, so the next writer does not start until an
// operator removes it. Output the turn writes after its cancel is not kept.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { killTree } from './cancel.ts';
import type { KillResult, SignalName } from './cancel.ts';
import { checkoutRole, makeSnapshot, takeCheckoutLock, verifierEnv } from './checkout.ts';
import type { CheckoutLock, Snapshot } from './checkout.ts';
import { sessionCommand } from './launch.ts';
import type { Launch } from './launch.ts';

const require = createRequire(import.meta.url);
const snapshots = require('../dispatch-snapshot.js');

// ---------------------------------------------------------------------------
// One turn at a time in this process
// ---------------------------------------------------------------------------

let turnChain: Promise<unknown> = Promise.resolve();

// Resolves, once no other turn of this process runs, to the function that
// lets the next one run.
function oneTurnAtATime(): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const previous = turnChain;
  turnChain = previous.then(() => held);
  return previous.then(() => release);
}

// ---------------------------------------------------------------------------
// The turn's root and its cancel (REQ-13)
// ---------------------------------------------------------------------------

// The init program each turn runs under, in its subreaper mode.
const INIT = ['tini', '-s', '--'];

// How long a cancelled turn whose processes are all gone waits for its
// output streams to close.
const CLOSE_WAIT_MS = 2000;

// The command that signals a PM Agent's session as the agent's own user
// (services/pm-agents/Dockerfile's sudo rule for it): this runtime's user may
// not signal that user's processes.
const KILL_AS_USER = '/bin/kill';
const runFile = promisify(execFile);

function signalAsSessionUser(user: string) {
  return async (pids: number[], signal: SignalName) => {
    await runFile('sudo', ['-n', '-u', user, '--', KILL_AS_USER, `-${signal.slice(3)}`, ...pids.map(String)], { timeout: 5000 });
  };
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
  const launcher = process.env.VERTAIR_SESSION_LAUNCHER || '';
  let cancelled: string | null = null;
  let ended = false;
  // Set once the turn's root is started: begins the cancel's process walk.
  let onCancel: (() => void) | null = null;

  const cancel = (reason: string) => {
    if (ended || cancelled) return;
    cancelled = reason;
    console.log(`[runtime] Cancelling the turn on ${spec.threadId}: ${reason}`);
    if (onCancel) onCancel();
  };

  const cancelledResult = (): TurnResult => ({ outcome: 'cancelled', reason: cancelled as string, output: '' });

  const result = (async (): Promise<TurnResult> => {
    const role = checkoutRole(spec.launch);
    let lock: CheckoutLock | null = null;
    let tree: Snapshot | null = null;
    // Kept when the turn's processes could not be confirmed ended.
    let confirmed = true;
    try {
      if (role.kind === 'writer') {
        try {
          lock = await takeCheckoutLock(spec.token, spec.threadId, () => cancelled !== null);
        } catch (err: any) {
          return { outcome: 'failed', reason: 'checkout_lock_unavailable', diagnostic: err.message, output: '' };
        }
        if (!lock) return cancelledResult();
      }
      const next = await oneTurnAtATime();
      let snapshot: any;
      try {
        if (cancelled) return cancelledResult();
        if (role.kind === 'verifier') {
          try {
            tree = await makeSnapshot(role.dir, spec.threadId, spec.launch.pin);
          } catch (err: any) {
            return { outcome: 'failed', reason: 'checkout_snapshot_failed', diagnostic: err.message, output: '' };
          }
          if (cancelled) return cancelledResult();
        }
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
        let env: Record<string, string | undefined> = {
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
        // REQ-12: a verifier cannot push.
        if (role.kind === 'verifier') env = verifierEnv(env);
        const cwd = tree ? tree.dir : role.kind === 'writer' ? role.dir : undefined;
        console.log(
          `[runtime] Starting a turn on ${spec.threadId} as ${spec.launch.agentId}, model ${spec.launch.model}, `
          + `tools ${spec.launch.tools.join(', ') || 'none'}, skills ${spec.launch.skills.join(', ') || 'none'}`
          + `${spec.launch.maxSteps ? `, at most ${spec.launch.maxSteps} steps` : ''}`
          + (role.kind === 'writer' ? `, as the checkout's writer in ${role.dir}` : '')
          + (tree ? `, as a verifier in a snapshot at ${tree.commit}` : '')
          + (launcher ? `, as that agent's own user through ${launcher}` : ''),
        );
        const ran = await new Promise<{ result: TurnResult; confirmed: boolean }>(resolve => {
          const out = fs.openSync(spec.outputFile, 'a', 0o640);
          let output = '';
          let stderr = '';
          let dropped = 0;
          let wallTimer: NodeJS.Timeout | null = null;
          let markClosed!: () => void;
          const closed = new Promise<void>(r => { markClosed = r; });
          const finish = (r: TurnResult, sure = true) => {
            if (ended) return;
            ended = true;
            if (wallTimer) clearTimeout(wallTimer);
            if (dropped) {
              try { fs.writeSync(out, `[runtime] ${dropped} bytes of output after the cancel were not kept\n`); } catch { /* closed */ }
            }
            try { fs.closeSync(out); } catch { /* closed */ }
            resolve({ result: r, confirmed: sure });
          };
          // REQ-13: what the turn writes after its cancel is not kept.
          const keep = (chunk: Buffer, isErr: boolean) => {
            if (cancelled) { dropped += chunk.length; return; }
            fs.writeSync(out, chunk);
            if (isErr) { if (stderr.length < 500) stderr += chunk.toString(); }
            else output = (output + chunk.toString()).slice(-RECORD_OUTPUT_LIMIT);
          };
          // The init program is the turn's root, the leader of a process
          // session of its own, and the subreaper of every process the turn
          // starts.
          const child = spawn(INIT[0], [...INIT.slice(1), command.file, ...command.args], {
            env, cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
          });
          const pid = child.pid;
          child.stdout!.on('data', (chunk: Buffer) => keep(chunk, false));
          child.stderr!.on('data', (chunk: Buffer) => keep(chunk, true));
          child.on('error', (err: any) => {
            markClosed();
            finish({ outcome: 'failed', reason: `exit_code_${err.code ?? 'unknown'}`, diagnostic: err.message, output, pid });
          });
          child.on('close', (code: number | null, signal: string | null) => {
            markClosed();
            if (cancelled) return; // the cancel's process walk ends the turn
            const diagnostic = stderr ? stderr.slice(0, 500) : undefined;
            if (code === 0) finish({ outcome: 'completed', output, pid });
            else finish({ outcome: 'failed', reason: `exit_code_${code ?? signal ?? 'unknown'}`, diagnostic, output, pid });
          });
          onCancel = () => {
            try { fs.writeSync(out, `[runtime] Cancelled (${cancelled}); output after this point is not kept\n`); } catch { /* closed */ }
            if (pid === undefined) return;
            const reason = cancelled as string;
            killTree(pid, {
              graceMs: spec.graceMs,
              signalAs: launcher ? signalAsSessionUser(spec.launch.agentId) : undefined,
            }).then(async (k: KillResult) => {
              const diagnostic = stderr ? stderr.slice(0, 500) : undefined;
              if (!k.confirmed) {
                console.error(`[runtime] The cancelled turn on ${spec.threadId} still has processes ${k.survivors.join(', ')} `
                  + `after ${k.elapsedMs} ms; their end cannot be confirmed`);
                finish({
                  outcome: 'cancelled', reason, output, pid,
                  diagnostic: `processes ${k.survivors.join(', ')} could not be confirmed ended`,
                }, false);
                return;
              }
              console.log(`[runtime] The cancelled turn on ${spec.threadId} ended: ${k.found} processes gone in ${k.elapsedMs} ms`);
              await Promise.race([closed, new Promise(r => setTimeout(r, CLOSE_WAIT_MS))]);
              finish({ outcome: 'cancelled', reason, diagnostic, output, pid });
            }, (err: any) => {
              console.error(`[runtime] The cancel's process walk failed on ${spec.threadId}: ${err.message}`);
              finish({ outcome: 'cancelled', reason, output, pid, diagnostic: `the process walk failed: ${err.message}` }, false);
            });
          };
          // A cancel that arrived while the turn was being prepared.
          if (cancelled) onCancel();
          // REQ-08: the wall-clock cap per turn; a turn that reaches it is
          // cancelled as any cancel is.
          wallTimer = setTimeout(() => cancel('timeout'), spec.wallMs);
          wallTimer.unref();
          child.stdin!.on('error', () => { /* the session closed its input early */ });
          child.stdin!.write(sessionPrompt);
          child.stdin!.end();
        });
        confirmed = ran.confirmed;
        return ran.result;
      } finally {
        if (snapshot) {
          try { snapshots.removeSnapshot(snapshot); } catch (err: any) {
            console.error(`[runtime] Could not remove snapshot ${snapshot.dispatchDir}: ${err.message}`);
          }
        }
        next();
      }
    } finally {
      if (tree && confirmed) tree.remove();
      if (lock) {
        if (confirmed) await lock.release();
        else console.error(`[runtime] ${spec.threadId} keeps the checkout lock ${lock.lockId}: an operator must remove it once its processes are gone`);
      }
    }
  })();

  return { result, cancel };
}
