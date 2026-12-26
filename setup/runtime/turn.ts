// One harness turn (Agent Runtime REQ-06, REQ-08, REQ-12, REQ-13): the
// binding's launch run once, from a per-turn snapshot of the agent-docs
// mount, with the prompt on standard input, under a wall-clock cap.
//
// Where a turn works (setup/runtime/checkout.ts): a writer's turn runs in its
// thread's own working tree (setup/runtime/trees.ts), and a verifier's in a
// snapshot of the checkout, with no remote and no repository credential, as a
// user of its own (setup/runtime/verifier-user.ts). A verifier may also use the
// project's container engine (setup/runtime/engine.ts).
//
// What a turn reads and writes is its own (Concurrent Sessions REQ-04 to
// REQ-06): its dispatch directory holds its skills and the record of its
// processes, its step has its own output file, and an error in one turn is
// that turn's `failed` result. Turns of one runtime process run at the same
// time, with no limit on their number (its REQ-01); what keeps the steps of
// one thread in order is the queue (setup/runtime/queue.ts) and the lease.
//
// The cancel (setup/runtime/cancel.ts): each turn runs under the init program
// in its subreaper mode, `tini -s`, as the root of a process session of its
// own. Turn.cancel(), which the lease calls on a cancel (setup/runtime/
// lease.ts) and the wall-clock cap calls at the cap, walks the root's process
// tree until none of it is left. Output the turn writes after its cancel is
// not kept. A turn in a project container that ended by itself has whatever it
// left running ended too, before its files are tidied. When the processes
// cannot be confirmed ended, a writer's tree is held, and only its own thread
// waits (Writer Working Trees REQ-05).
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
import { checkoutRole, makeSnapshot, verifierEnv } from './checkout.ts';
import type { Snapshot } from './checkout.ts';
import { openEngine, withoutEngine } from './engine.ts';
import type { Engine } from './engine.ts';
import { openTree, ports, TreeHeld, turnStarted } from './trees.ts';
import type { Tree } from './trees.ts';
import { launchWithSkills, sessionCommand } from './launch.ts';
import type { Launch } from './launch.ts';
import {
  checkVerifierUser, closeWriterTranscripts, commandEnv, removeLeftTurnFiles, shareDispatch, VERIFIER_USER, verifierPrefix, VerifierUserUnavailable,
} from './verifier-user.ts';

const require = createRequire(import.meta.url);
const snapshots = require('../dispatch-snapshot.js');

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

// The command that signals a session of another user as that user
// (services/pm-agents/Dockerfile's sudo rule for it, and the project image's
// for the verifier's user): this runtime's user may not signal its processes.
const KILL_AS_USER = '/bin/kill';
const runFile = promisify(execFile);

// The user a turn's session runs as when it is not this runtime's own: a PM
// Agent's, reached through the launcher, or the verifier's, reached by sudo
// alone. The verifier's is recorded with the turn. A turn with no record of a
// user ran as this runtime's, or, where there is a launcher, as its agent.
interface SessionUser { name: string; launcher: string }

function sessionUser(user: string | undefined, agentId: string | undefined): SessionUser | null {
  if (user) return { name: user, launcher: '' };
  const launcher = process.env.VERTAIR_SESSION_LAUNCHER || '';
  return launcher && agentId ? { name: agentId, launcher } : null;
}

// A command as the verifier's user is readable by any verifier that runs, so
// it is not given this process's environment.
const envFor = (user: SessionUser) => (user.launcher ? process.env : commandEnv());

function signalAsSessionUser(user: SessionUser) {
  return async (pids: number[], signal: SignalName) => {
    await runFile('sudo', ['-n', '-u', user.name, '--', KILL_AS_USER, `-${signal.slice(3)}`, ...pids.map(String)], { timeout: 5000, env: envFor(user) });
  };
}

// The processes started from one dispatch directory, found by the
// VERTAIR_COMMONS_DIR every process of its turn inherits. The process tree
// cannot find these once the turn's root is gone: a process in a session of
// its own is then re-parented away from the turn. Another user's environment
// is unreadable, so another user's processes are looked for as that user, with
// tools that BusyBox and Debian both have.
const FIND_AS_USER = [
  'for file in /proc/[0-9]*/environ; do',
  '  [ -r "$file" ] || continue',
  '  { tr "\\0" "\\n" < "$file"; } 2>/dev/null | grep -qxF -- "$1" && echo "$file"',
  'done',
  'exit 0',
].join('\n');

async function processesOf(dispatchDir: string, user: SessionUser | null): Promise<number[]> {
  const variable = `VERTAIR_COMMONS_DIR=${path.join(dispatchDir, 'commons')}`;
  const found: number[] = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (fs.readFileSync(`/proc/${name}/environ`, 'utf8').split('\0').includes(variable)) found.push(Number(name));
    } catch { /* gone, or another user's */ }
  }
  if (user) {
    const through = user.launcher ? [user.launcher] : [];
    const { stdout } = await runFile('sudo', ['-n', '-u', user.name, '--', ...through, 'sh', '-c', FIND_AS_USER, 'sh', variable], {
      timeout: 5000,
      // The search itself is no process of the turn.
      env: { ...envFor(user), VERTAIR_COMMONS_DIR: path.dirname(dispatchDir) },
    });
    for (const match of stdout.matchAll(/^\/proc\/(\d+)\//gm)) if (!found.includes(Number(match[1]))) found.push(Number(match[1]));
  }
  return found;
}

// Ends every process of a turn: those in its root's tree, when `rootPid` is
// given, then any the tree no longer reaches.
async function endProcesses(rootPid: number | null, dispatchDir: string, user: SessionUser | null, graceMs: number): Promise<KillResult> {
  const options = { graceMs, signalAs: user ? signalAsSessionUser(user) : undefined };
  const started = Date.now();
  let found = 0;
  let pids = rootPid === null ? await processesOf(dispatchDir, user) : [rootPid];
  while (pids.length) {
    const ends = await Promise.all(pids.map(pid => killTree(pid, options)));
    found += Math.max(...ends.map(end => end.found));
    const survivors = [...new Set(ends.flatMap(end => end.survivors))];
    if (survivors.length) return { confirmed: false, found, survivors, elapsedMs: Date.now() - started };
    pids = await processesOf(dispatchDir, user);
  }
  return { confirmed: true, found, survivors: [], elapsedMs: Date.now() - started };
}

// The processes of a turn whose end could not be confirmed, and why.
interface Left { survivors: number[]; reason: string }

const unended = (survivors: number[]): Left => ({ survivors, reason: `processes ${survivors.join(', ')} could not be confirmed ended` });
const walkFailed = (err: any): Left => ({ survivors: [], reason: `the process walk failed: ${err.message}` });

// Ends what a turn in a project container left running once its harness had
// ended: any process of its dispatch directory, and, for a writer, any other
// of its working tree. Null when none is left.
async function endRest(dispatchDir: string, tree: Tree | null, spec: TurnSpec, user: SessionUser | null): Promise<Left | null> {
  try {
    const end = await endProcesses(null, dispatchDir, user, spec.graceMs);
    if (!end.confirmed) return unended(end.survivors);
    let found = end.found;
    for (let pids = tree?.processes() ?? []; pids.length; pids = tree!.processes()) {
      const ends = await Promise.all(pids.map(pid => killTree(pid, { graceMs: spec.graceMs })));
      found += pids.length;
      const survivors = [...new Set(ends.flatMap(e => e.survivors))];
      if (survivors.length) return unended(survivors);
    }
    if (found) console.log(`[runtime] The turn on ${spec.threadId} left ${found} processes running; they are ended`);
    return null;
  } catch (err: any) {
    return walkFailed(err);
  }
}

// Ends what is left of a turn whose runtime is gone, for the start-up sweep
// (pruneSnapshotRoot in setup/dispatch-snapshot.js). The recorded root is
// signalled only while the process id still names the process that wrote the
// record. A verifier's files are removed as its user, before the sweep removes
// the rest.
export async function endLeftTurn(
  left: { dispatchDir: string; agentId?: string; threadId?: string; user?: string; root: { pid: number; start: string } | null },
  graceMs: number,
): Promise<KillResult> {
  const running = left.root !== null && snapshots.processStart(left.root.pid) === left.root.start;
  const end = await endProcesses(running ? left.root!.pid : null, left.dispatchDir, sessionUser(left.user, left.agentId), graceMs);
  if (end.found) {
    console.log(`[runtime] Thread ${left.threadId ?? 'unknown'} had a turn left running by an earlier runtime: `
      + `${end.found} processes found, ${end.survivors.length} still running after ${end.elapsedMs} ms`);
  }
  if (end.confirmed && left.user) await removeLeftTurnFiles(left.dispatchDir, left.threadId);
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
    // The port of an application the session starts (Writer Working Trees REQ-09).
    let port: number | null = null;
    let workTree: Tree | null = null;
    let verified: Snapshot | null = null;
    let verifierGroup = 0;
    let engine: Engine | null = null;
    const user = sessionUser(role.kind === 'verifier' ? VERIFIER_USER : undefined, spec.launch.agentId);
    // Set when the turn's processes could not be confirmed ended: its files
    // then stay as they are.
    let left: Left | null = null;
    let overNow = () => { /* no session was prepared */ };
    try {
      if (role.kind !== 'none') {
        port = await ports.take();
        if (port === null) return { outcome: 'failed', reason: 'port_unavailable', diagnostic: 'no port from 20000 to 20999 is free', output: '' };
      }
      let snapshot: any;
      let credentials: string | null = null;
      try {
        if (cancelled) return cancelledResult();
        if (role.kind === 'writer') {
          try {
            workTree = await openTree(role.dir, spec.threadId);
          } catch (err: any) {
            return { outcome: 'failed', reason: err instanceof TreeHeld ? 'working_tree_held' : 'working_tree_failed', diagnostic: err.message, output: '' };
          }
          if (cancelled) return cancelledResult();
        }
        if (role.kind === 'verifier') {
          try {
            verifierGroup = await checkVerifierUser();
            verified = await makeSnapshot(role.dir, spec.threadId, spec.launch.pin, verifierGroup);
          } catch (err: any) {
            return { outcome: 'failed', reason: err instanceof VerifierUserUnavailable ? 'verifier_user_unavailable' : 'checkout_snapshot_failed', diagnostic: err.message, output: '' };
          }
          if (cancelled) return cancelledResult();
        }
        let command: { file: string; args: string[] };
        let rootRecord: string;
        try {
          snapshot = snapshots.createSnapshot({ skills: spec.launch.skills, tree: workTree?.dir });
          overNow = turnStarted(snapshot.commonsDir);
          command = sessionCommand(launchWithSkills(spec.launch, snapshot), launcher, verified ? verifierPrefix(verified.home, snapshots.sessionEnv(snapshot).PATH) : []);
          rootRecord = snapshots.recordTurn(snapshot, { agentId: spec.launch.agentId, threadId: spec.threadId, outputFile: spec.outputFile, user: verified ? VERIFIER_USER : undefined });
          if (launcher) shareSnapshotWithSession(snapshot);
          if (verified) {
            // The turn's root writes this file. Made here, it is shared for
            // reading with the rest.
            fs.writeFileSync(rootRecord, '');
            credentials = shareDispatch(snapshot, spec.launch.agentId, verifierGroup);
          }
        } catch (err: any) {
          if (snapshot) { try { snapshots.removeSnapshot(snapshot); } catch { /* best effort */ } }
          snapshot = undefined;
          return { outcome: 'failed', reason: 'commons_snapshot_failed', diagnostic: err.message, output: '' };
        }
        let sessionPrompt: string = snapshots.rewriteAgentPaths(spec.prompt, snapshot);
        if (workTree) {
          sessionPrompt += `\n\nYour working directory is ${workTree.dir}, your own copy of the project's repository. Use no other checkout of the project. A server you start listens on port ${port}, the value of PORT.\n`;
        }
        // Only a dispatch that names its agent gives the session
        // VERTAIR_AGENT_ID, and only a writer's has a VERTAIR_TREE_ID: a value
        // this process inherited is never passed on.
        const { VERTAIR_AGENT_ID: _agent, VERTAIR_TREE_ID: _tree, ...inheritedEnv } = process.env;
        let env: Record<string, string | undefined> = withoutEngine({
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
          // The working tree's directory name, from which Core finds the
          // files a writer submits (Writer Working Trees REQ-10).
          ...(workTree ? { VERTAIR_TREE_ID: workTree.name } : {}),
          ...(port === null ? {} : { PORT: String(port) }),
          // PATH (snapshot tools first), VERTAIR_COMMONS_DIR and
          // VERTAIR_COMMONS_VERSION. Spread last so its PATH wins.
          ...snapshots.sessionEnv(snapshot),
        });
        let noEngine = '';
        if (verified) {
          const opened = await openEngine(spec.launch, snapshot.dispatchDir);
          if (typeof opened === 'string') noEngine = opened; else engine = opened;
          // REQ-12: a verifier cannot push.
          env = { ...verifierEnv(env), VERTAIR_MEMORY_TOKEN_DIR: credentials as string, ...engine?.env };
          if (cancelled) return cancelledResult();
        }
        if (workTree) closeWriterTranscripts(workTree.dir);
        const cwd = workTree?.dir ?? verified?.dir;
        console.log(
          `[runtime] Starting a turn on ${spec.threadId} as ${spec.launch.agentId}, model ${spec.launch.model}, `
          + `tools ${spec.launch.tools.join(', ') || 'none'}, skills ${spec.launch.skills.join(', ') || 'none'}`
          + `${spec.launch.maxSteps ? `, at most ${spec.launch.maxSteps} steps` : ''}`
          + (workTree ? `, as a writer in the working tree ${workTree.dir}` : '')
          + (verified ? `, as a verifier in a snapshot at ${verified.commit}, as the user ${VERIFIER_USER}, ${engine ? 'with the project\'s container engine' : `with no container engine: ${noEngine}`}` : '')
          + (launcher ? `, as that agent's own user through ${launcher}` : ''),
        );
        const ran = await new Promise<{ result: TurnResult; left: Left | null }>(resolve => {
          let output = '';
          let stderr = '';
          let dropped = 0;
          let outputError: any = null;
          let wallTimer: NodeJS.Timeout | null = null;
          let out: number | null = null;
          let markClosed!: () => void;
          const closed = new Promise<void>(r => { markClosed = r; });
          const finish = (r: TurnResult, unconfirmed: Left | null = null) => {
            if (ended) return;
            ended = true;
            if (wallTimer) clearTimeout(wallTimer);
            if (out !== null) {
              if (dropped) note(`${dropped} bytes of output after the turn was ended were not kept`);
              try { fs.closeSync(out); } catch { /* closed */ }
            }
            resolve({ result: r, left: unconfirmed });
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
            endProcesses(pid, snapshot.dispatchDir, user, spec.graceMs).then(async (k: KillResult) => {
              if (!k.confirmed) {
                console.error(`[runtime] The ${what} turn on ${spec.threadId} still has processes ${k.survivors.join(', ')} `
                  + `after ${k.elapsedMs} ms; their end cannot be confirmed`);
                finish({ ...resultOf(), diagnostic: unended(k.survivors).reason }, unended(k.survivors));
                return;
              }
              console.log(`[runtime] The ${what} turn on ${spec.threadId} ended: ${k.found} processes gone in ${k.elapsedMs} ms`);
              await Promise.race([closed, new Promise(r => setTimeout(r, CLOSE_WAIT_MS))]);
              finish(resultOf());
            }).catch((err: any) => {
              console.error(`[runtime] The ${what} turn's process walk failed on ${spec.threadId}: ${err.message}`);
              finish({ ...resultOf(), diagnostic: walkFailed(err).reason }, walkFailed(err));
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
          try {
            workTree?.started(pid);
          } catch (err: any) {
            // Without this record the turn does not go on: its process is
            // ended, with no prompt sent, before the tree is released.
            console.error(`[runtime] Ending the turn on ${spec.threadId}: its working tree's record cannot be written: ${err.message}`);
            endWith('unrecorded', () => ({
              outcome: 'failed', reason: 'working_tree_failed',
              diagnostic: `the working tree's record cannot be written: ${err.message}`, output, pid,
            }));
          }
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
          if (!ending) child.stdin!.write(sessionPrompt);
          child.stdin!.end();
        });
        left = ran.left;
        // In a project container the turn's working files outlive it or are
        // shared, so nothing it started may outlive it either.
        if (!left && role.kind !== 'none') {
          left = await endRest(snapshot.dispatchDir, workTree, spec, user);
          if (left) console.error(`[runtime] The turn on ${spec.threadId} has ended, but ${left.reason}`);
        }
        return ran.result;
      } finally {
        // With processes that may still run, the directory and its record
        // stay for the next start-up's sweep to end them.
        overNow();
        await engine?.clear();
        if (verified && !left) {
          await verified.remove(snapshot?.dispatchDir);
          verified = null;
        }
        if (snapshot && !left) {
          try { snapshots.removeSnapshot(snapshot); } catch (err: any) {
            console.error(`[runtime] Could not remove snapshot ${snapshot.dispatchDir}: ${err.message}`);
          }
        }
      }
    } finally {
      if (port !== null && !left) ports.giveBack(port);
      if (workTree) {
        if (left) workTree.hold(left.survivors, left.reason);
        else await workTree.release();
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
