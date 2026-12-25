// One harness turn (Agent Runtime REQ-06, REQ-08, REQ-12, REQ-13): the
// binding's launch run once, from a per-turn snapshot of the agent-docs
// mount, with the prompt on standard input, under a wall-clock cap.
//
// The checkout (setup/runtime/checkout.ts): a writer's turn holds the
// project's checkout lock in Core for the whole turn and runs in the
// checkout; a verifier's turn runs in a snapshot of it, with no remote and no
// repository credential.
//
// What a turn reads and writes is its own (Concurrent Sessions REQ-04 to
// REQ-06): its dispatch directory holds its skills and the record of its
// processes, its step has its own output file, and an error in one turn is
// that turn's `failed` result. Turns of one runtime process still run one at
// a time, through oneTurnAtATime below, which nothing in a turn relies on.
//
// The cancel (setup/runtime/cancel.ts): each turn runs under the init program
// in its subreaper mode, `tini -s`, as the root of a process session of its
// own. Turn.cancel(), which the lease calls on a cancel (setup/runtime/
// lease.ts) and the wall-clock cap calls at the cap, walks the root's process
// tree until none of it is left. A writer whose processes cannot be confirmed
// ended keeps the checkout lock, so the next writer does not start until an
// operator removes it. Output the turn writes after its cancel is not kept.
//
// Out of memory (Concurrent Sessions REQ-08): every process of a turn has the
// kernel's highest out-of-memory score adjustment, so one of them is killed
// before the runtime is. A turn whose harness or root is killed is reported
// `failed` once the rest of its processes are ended, and is not started again.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { killTree } from './cancel.ts';
import type { KillResult, SignalName } from './cancel.ts';
import { checkoutRole, makeSnapshot, takeCheckoutLock, verifierEnv } from './checkout.ts';
import type { CheckoutLock, Snapshot } from './checkout.ts';
import { launchWithSkills, sessionCommand } from './launch.ts';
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

// What starts each turn: a shell that raises its own out-of-memory score
// adjustment to the highest value, writes its process id, start time and
// process session to the dispatch directory's `turn.root` ($1), and then
// becomes the init program, in its subreaper mode. The process keeps its id
// and start time through `exec`, and everything below it inherits the
// adjustment. The harness does not start when either step fails, nor when the
// record is gone again, because a sweep took the directory (pruneSnapshotRoot
// in setup/dispatch-snapshot.js).
const START = [
  'fail() { echo "the turn could not be started: $1" >&2; exit 126; }',
  'record=$1; shift',
  'echo 1000 > /proc/self/oom_score_adj || fail "its out-of-memory score adjustment could not be set"',
  'read -r stat < /proc/self/stat',
  'root() { echo "$1 ${22} $6" > "$record"; }',
  'root $stat && [ -s "$record" ] || fail "its process could not be recorded"',
  'exec tini -s -- "$@"',
].join('\n');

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

// The processes started from one dispatch directory, found by the
// VERTAIR_COMMONS_DIR every process of its turn inherits. The process tree
// cannot find these once the turn's root is gone: a process in a session of
// its own is then re-parented away from the turn. Another user's environment
// is unreadable, so a PM Agent's processes are looked for as the agent's
// user, through the launcher, with the image's BusyBox tools.
const FIND_AS_USER = [
  'for file in /proc/[0-9]*/environ; do',
  '  { tr "\\0" "\\n" < "$file"; } 2>/dev/null | grep -qxF -- "$1" && echo "$file"',
  'done',
  'exit 0',
].join('\n');

async function processesOf(dispatchDir: string, agentId: string | undefined, launcher: string): Promise<number[]> {
  const variable = `VERTAIR_COMMONS_DIR=${path.join(dispatchDir, 'commons')}`;
  const found: number[] = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (fs.readFileSync(`/proc/${name}/environ`, 'utf8').split('\0').includes(variable)) found.push(Number(name));
    } catch { /* gone, or another user's */ }
  }
  if (launcher && agentId) {
    const { stdout } = await runFile('sudo', ['-n', '-u', agentId, '--', launcher, 'sh', '-c', FIND_AS_USER, 'sh', variable], {
      timeout: 5000,
      // The search itself is no process of the turn.
      env: { ...process.env, VERTAIR_COMMONS_DIR: path.dirname(dispatchDir) },
    });
    for (const match of stdout.matchAll(/^\/proc\/(\d+)\//gm)) if (!found.includes(Number(match[1]))) found.push(Number(match[1]));
  }
  return found;
}

// Ends every process of a turn: those in its root's tree, when `rootPid` is
// given, then any the tree no longer reaches.
async function endProcesses(rootPid: number | null, dispatchDir: string, agentId: string | undefined, graceMs: number): Promise<KillResult> {
  const launcher = process.env.VERTAIR_SESSION_LAUNCHER || '';
  const options = { graceMs, signalAs: launcher && agentId ? signalAsSessionUser(agentId) : undefined };
  const started = Date.now();
  let found = 0;
  let pids = rootPid === null ? await processesOf(dispatchDir, agentId, launcher) : [rootPid];
  while (pids.length) {
    const ends = await Promise.all(pids.map(pid => killTree(pid, options)));
    found += Math.max(...ends.map(end => end.found));
    const survivors = [...new Set(ends.flatMap(end => end.survivors))];
    if (survivors.length) return { confirmed: false, found, survivors, elapsedMs: Date.now() - started };
    pids = await processesOf(dispatchDir, agentId, launcher);
  }
  return { confirmed: true, found, survivors: [], elapsedMs: Date.now() - started };
}

// Ends what is left of a turn whose runtime is gone, for the start-up sweep
// (pruneSnapshotRoot in setup/dispatch-snapshot.js). The recorded root is
// signalled only while the process id still names the process that wrote the
// record.
export async function endLeftTurn(
  left: { dispatchDir: string; agentId?: string; threadId?: string; root: { pid: number; start: string } | null },
  graceMs: number,
): Promise<KillResult> {
  const running = left.root !== null && snapshots.processStart(left.root.pid) === left.root.start;
  const end = await endProcesses(running ? left.root!.pid : null, left.dispatchDir, left.agentId, graceMs);
  if (end.found) {
    console.log(`[runtime] Thread ${left.threadId ?? 'unknown'} had a turn left running by an earlier runtime: `
      + `${end.found} processes found, ${end.survivors.length} still running after ${end.elapsedMs} ms`);
  }
  return end;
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

// The part of a failed turn's output that becomes its diagnostic.
const DIAGNOSTIC_LIMIT = 500;

// The exit status the init program gives for a harness that SIGKILL ended.
const KILLED = 137;

export function runTurn(spec: TurnSpec): Turn {
  const launcher = process.env.VERTAIR_SESSION_LAUNCHER || '';
  let cancelled: string | null = null;
  let ended = false;
  // Set once the runtime has begun to end the turn's processes, for whatever
  // reason: that reason decides the result.
  let ending = false;
  // Set once the turn's root is started: begins the cancel's process walk.
  let onCancel: (() => void) | null = null;

  const cancel = (reason: string) => {
    if (ended || ending || cancelled) return;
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
        let command: { file: string; args: string[] };
        let rootRecord: string;
        try {
          snapshot = snapshots.createSnapshot({ skills: spec.launch.skills });
          command = sessionCommand(launchWithSkills(spec.launch, snapshot), launcher);
          rootRecord = snapshots.recordTurn(snapshot, { agentId: spec.launch.agentId, threadId: spec.threadId, outputFile: spec.outputFile });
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
          let output = '';
          let stderr = '';
          let dropped = 0;
          let outputError: any = null;
          let wallTimer: NodeJS.Timeout | null = null;
          let out: number | null = null;
          let markClosed!: () => void;
          const closed = new Promise<void>(r => { markClosed = r; });
          const finish = (r: TurnResult, sure = true) => {
            if (ended) return;
            ended = true;
            if (wallTimer) clearTimeout(wallTimer);
            if (out !== null) {
              if (dropped) note(`${dropped} bytes of output after the turn was ended were not kept`);
              try { fs.closeSync(out); } catch { /* closed */ }
            }
            resolve({ result: r, confirmed: sure });
          };
          const note = (line: string) => {
            try { fs.writeFileSync(out as number, `[runtime] ${line}\n`); } catch { /* the file refuses writes */ }
          };
          const outputFailed = (err: any): TurnResult => ({
            outcome: 'failed', reason: 'output_write_failed',
            diagnostic: `the turn's output file ${spec.outputFile} cannot be written: ${err.message}`, output, pid,
          });
          const startFailed = (err: any): TurnResult => (
            { outcome: 'failed', reason: `exit_code_${err.code ?? 'unknown'}`, diagnostic: err.message, output, pid }
          );
          let pid: number | undefined;

          // Ends the turn's processes, then the turn with the result
          // `resultOf` gives, whose diagnostic is replaced when their end
          // cannot be confirmed.
          const endWith = (what: string, resultOf: () => TurnResult) => {
            if (ended || ending || pid === undefined) return;
            ending = true;
            endProcesses(pid, snapshot.dispatchDir, spec.launch.agentId, spec.graceMs).then(async (k: KillResult) => {
              if (!k.confirmed) {
                console.error(`[runtime] The ${what} turn on ${spec.threadId} still has processes ${k.survivors.join(', ')} `
                  + `after ${k.elapsedMs} ms; their end cannot be confirmed`);
                finish({ ...resultOf(), diagnostic: `processes ${k.survivors.join(', ')} could not be confirmed ended` }, false);
                return;
              }
              console.log(`[runtime] The ${what} turn on ${spec.threadId} ended: ${k.found} processes gone in ${k.elapsedMs} ms`);
              await Promise.race([closed, new Promise(r => setTimeout(r, CLOSE_WAIT_MS))]);
              finish(resultOf());
            }).catch((err: any) => {
              console.error(`[runtime] The ${what} turn's process walk failed on ${spec.threadId}: ${err.message}`);
              finish({ ...resultOf(), diagnostic: `the process walk failed: ${err.message}` }, false);
            });
          };

          // Agent Runtime REQ-13: what the turn writes after its cancel is
          // not kept. A write that fails ends the turn as a cancel does.
          const keep = (chunk: Buffer, isErr: boolean) => {
            if (ended) return;
            if (cancelled || outputError) { dropped += chunk.length; return; }
            if (isErr) { if (stderr.length < DIAGNOSTIC_LIMIT) stderr += chunk.toString(); }
            else output = (output + chunk.toString()).slice(-RECORD_OUTPUT_LIMIT);
            try {
              fs.writeFileSync(out as number, chunk);
            } catch (err: any) {
              outputError = err;
              console.error(`[runtime] Ending the turn on ${spec.threadId}: its output cannot be written: ${err.message}`);
              endWith('unwritable', () => outputFailed(err));
            }
          };
          // The harness's own message: its standard error, or the end of its
          // standard output when it wrote none.
          const lastWords = () => (stderr ? stderr.slice(0, DIAGNOSTIC_LIMIT) : output.slice(-DIAGNOSTIC_LIMIT)) || undefined;

          try {
            out = fs.openSync(spec.outputFile, 'a', 0o640);
          } catch (err: any) {
            finish(outputFailed(err));
            return;
          }
          // The init program is the turn's root, the leader of a process
          // session of its own, and the subreaper of every process the turn
          // starts.
          let child: ChildProcess;
          try {
            child = spawn('/bin/sh', ['-c', START, 'sh', rootRecord, command.file, ...command.args], {
              env, cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
            });
          } catch (err: any) {
            finish(startFailed(err));
            return;
          }
          child.on('error', (err: any) => {
            markClosed();
            finish(startFailed(err));
          });
          pid = child.pid;
          // A process that could not be started has no id, and no streams
          // either when open files ran out: its `error` event ends the turn.
          if (pid === undefined) return;
          child.stdout!.on('data', (chunk: Buffer) => keep(chunk, false));
          child.stderr!.on('data', (chunk: Buffer) => keep(chunk, true));
          // A SIGKILL the runtime did not send. What the turn started may
          // still run and hold its output open, so this does not wait for
          // `close`.
          child.on('exit', (code: number | null, signal: string | null) => {
            if (cancelled || outputError || (code !== KILLED && signal === null)) return;
            endWith('killed', () => {
              const said = lastWords();
              const killed = signal === null || signal === 'SIGKILL';
              return {
                outcome: 'failed', reason: `exit_code_${code ?? signal}`, output, pid,
                diagnostic: (killed ? 'the session was killed (SIGKILL); exhausted memory is the usual cause' : `the session was ended by ${signal}`)
                  + (said ? `. It last wrote: ${said}` : ''),
              };
            });
          });
          child.on('close', (code: number | null) => {
            markClosed();
            if (cancelled || ending) return; // the process walk ends the turn
            if (code === 0) finish({ outcome: 'completed', output, pid });
            else finish({ outcome: 'failed', reason: `exit_code_${code ?? 'unknown'}`, diagnostic: lastWords(), output, pid });
          });
          onCancel = () => {
            note(`Cancelled (${cancelled}); output after this point is not kept`);
            endWith('cancelled', () => (
              { outcome: 'cancelled', reason: cancelled as string, diagnostic: stderr ? stderr.slice(0, DIAGNOSTIC_LIMIT) : undefined, output, pid }
            ));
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
        // With processes that may still run, the directory and its record
        // stay for the next start-up's sweep to end them.
        if (snapshot && confirmed) {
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
  })().catch((err: any): TurnResult => {
    // Concurrent Sessions REQ-06: whatever else goes wrong in a turn is that
    // turn's failure, reported at once.
    ended = true;
    console.error(`[runtime] The turn on ${spec.threadId} failed: ${err.message}`);
    return { outcome: 'failed', reason: 'turn_error', diagnostic: err.message, output: '' };
  });

  return { result, cancel };
}
