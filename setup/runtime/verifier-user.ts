// The user a verifier's session runs as (Pull Request Verification REQ-11).
//
// A verifier judges what the other agents wrote, so it must not hold their
// rights. The project's image has a second user, `verifier`, and one sudo
// rule that lets the runtime's user run commands as it
// (Docker Templates/Dockerfile-node.template). The verifier has no rule of its
// own and is not in the runtime user's group. The runtime's user is in the
// verifier's group, so the runtime can open a directory to the verifier
// without root.
//
// Every command here runs as that user with an environment of its own, never
// the runtime's: verifiers share one user, so one that runs beside another
// turn could read whatever such a command is given.
//
// There is no fallback. Where the image lacks the user or its rule, or the
// user cannot read or write what a session needs, the turn fails with
// `verifier_user_unavailable` before any process of the harness starts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { threadDir, threadRoot } from './thread-dir.ts';

const require = createRequire(import.meta.url);
const { processStart } = require('../dispatch-snapshot.js');
const run = promisify(execFile);

export const VERIFIER_USER = 'verifier';

// Where each agent's Memory credential is, one file per agent id
// (setup/commons/tools/memory-query.js).
const MEMORY_TOKEN_DIR = '/run/secrets/memory';
const PLAIN_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const COMMAND_TIMEOUT_S = 120;

export class VerifierUserUnavailable extends Error {}

// ---------------------------------------------------------------------------
// Commands as the verifier's user
// ---------------------------------------------------------------------------

// The environment of the runtime's own commands as the verifier's user. It
// holds no secret.
export const commandEnv = (): Record<string, string | undefined> => ({ PATH: process.env.PATH });

// What starts a command as the verifier's user. sudo replaces PATH on a Debian
// image, so HOME and PATH are set after it. A command line is readable by
// every user: nothing secret may be added here.
export const verifierPrefix = (home: string, searchPath: string = process.env.PATH || ''): string[] =>
  ['sudo', '-n', '-u', VERIFIER_USER, '--', 'env', `HOME=${home}`, `PATH=${searchPath}`];

// This process may not signal a command of the verifier's user, so the limit
// on its time runs as that user too.
export async function asVerifier(command: string[], home = '/'): Promise<string> {
  const [file, ...args] = [...verifierPrefix(home), 'timeout', '-k', '5', String(COMMAND_TIMEOUT_S), ...command];
  const { stdout } = await run(file, args, { cwd: '/', env: commandEnv(), maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

// ---------------------------------------------------------------------------
// The check before each verifier's turn
// ---------------------------------------------------------------------------

const REMEDY = 'Add the lines that scripts/init-project.sh prints for this project to its Dockerfile, build the image and recreate the container';

function whatIsMissing(err: any): string {
  const said = String(err.stderr || err.message).trim();
  if (err.code === 'ENOENT') return `the image has no sudo, which starts a session as the user ${VERIFIER_USER}. ${REMEDY}`;
  if (/unknown user/i.test(said)) return `the image has no user ${VERIFIER_USER}. ${REMEDY}`;
  return `the image has no sudo rule with which the runtime's user can run commands as ${VERIFIER_USER} (${said}). ${REMEDY}`;
}

// The harness's transcript folder, which the project's compose file mounts
// from the volume that Memory copies.
const transcripts = () => path.join(os.homedir(), '.claude', 'projects');

const canUse = (dir: string, tests: string) =>
  asVerifier(['sh', '-c', `for t in ${tests}; do test "-$t" "$1" || exit 1; done`, 'sh', dir]).then(() => true, () => false);

// Opens the transcript folder to the verifier's group for new entries. Its
// sticky bit keeps a verifier from renaming or removing another user's. The
// harness makes a session's folder and its tool results readable by every
// user, so each folder of the runtime's user is closed to the others. It is
// done at each verifier's turn, because a new run of setup gives the folder
// back to the runtime's group.
function openTranscripts(gid: number): void {
  const folder = transcripts();
  fs.mkdirSync(folder, { recursive: true });
  fs.chownSync(folder, process.getuid!(), gid);
  fs.chmodSync(folder, 0o3770);
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(folder, entry.name);
    try {
      const { uid, mode } = fs.statSync(dir);
      if (uid === process.getuid!() && mode & 0o077) fs.chmodSync(dir, 0o700);
    } catch (err: any) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
}

// Makes the folder of a writer's transcripts before its session does, closed
// to a verifier that already runs. The harness names it for the working
// directory. A failure is logged and does not stop the writer: the next
// verifier's turn closes the folder.
export function closeWriterTranscripts(workingDir: string): void {
  if (!fs.existsSync(transcripts())) return;
  const dir = path.join(transcripts(), workingDir.replace(/[^a-zA-Z0-9]/g, '-'));
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  } catch (err: any) {
    console.error(`[runtime] Could not close the transcript folder ${dir} to other users: ${err.message}`);
  }
}

// Checks that a verifier's session can run as its own user, and opens the
// transcript folder to it. Returns the id of the user's group; throws
// VerifierUserUnavailable, which names what is missing.
export async function checkVerifierUser(): Promise<number> {
  let gid: number;
  try {
    gid = Number(await asVerifier(['id', '-g']));
  } catch (err: any) {
    throw new VerifierUserUnavailable(whatIsMissing(err));
  }
  if (!process.getgroups!().includes(gid)) {
    throw new VerifierUserUnavailable(`the runtime's user is not in the group of the user ${VERIFIER_USER}. ${REMEDY}`);
  }
  try {
    openTranscripts(gid);
  } catch (err: any) {
    throw new VerifierUserUnavailable(`the transcript folder ${transcripts()} cannot be opened to the user ${VERIFIER_USER}: ${err.message}`);
  }
  if (!await canUse(transcripts(), 'w x')) {
    throw new VerifierUserUnavailable(`the user ${VERIFIER_USER} cannot write a transcript to ${transcripts()}: `
      + 'every directory above it must let other users pass (mode 0711)');
  }
  return gid;
}

// Checks that the verifier's user can read the objects its snapshot borrows.
// Git calls an object it may not read corrupt, which names the wrong cause.
export async function checkObjects(objects: string): Promise<void> {
  const remedy = `Give other users read access, for example with chmod -R o+rX ${objects}`;
  if (!await canUse(objects, 'r x')) {
    throw new VerifierUserUnavailable(`the user ${VERIFIER_USER} cannot read the checkout's objects in ${objects}. ${remedy}`);
  }
  // Git's temporary files come and go while a writer's fetch runs.
  const { stdout } = await run('sh', ['-c',
    'find "$1" ! -name "tmp_*" ! -name "*.lock" \\( -type d ! -perm -005 -o -type f ! -perm -004 \\) 2>/dev/null | head -n 1',
    'sh', objects], { timeout: COMMAND_TIMEOUT_S * 1000 });
  if (stdout.trim()) {
    throw new VerifierUserUnavailable(`the user ${VERIFIER_USER} cannot read the checkout's object ${stdout.trim()}. ${remedy}`);
  }
}

// ---------------------------------------------------------------------------
// The turn's directories
// ---------------------------------------------------------------------------

// Gives a directory tree of the runtime's to the verifier's group, to read.
// What is made in it later belongs to that group too.
export function shareForReading(target: string, gid: number): void {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) return;
  fs.chownSync(target, stat.uid, gid);
  if (stat.isDirectory()) {
    fs.chmodSync(target, 0o2750);
    for (const name of fs.readdirSync(target)) shareForReading(path.join(target, name), gid);
  } else {
    fs.chmodSync(target, stat.mode & 0o100 ? 0o750 : 0o640);
  }
}

// Lets the verifier's group pass a directory, or write in it, without a change
// to what is inside.
function giveDirectory(dir: string, gid: number, mode: number): void {
  fs.chownSync(dir, process.getuid!(), gid);
  fs.chmodSync(dir, mode);
}

// Opens a turn's dispatch directory to the verifier, which writes in `state/`
// only, and puts the agent's own Memory credential in it. Returns the
// credential's directory, empty when the agent has none, so that the Memory
// tool gives its own message.
export function shareDispatch(snapshot: { dispatchDir: string; stateDir: string }, agentId: string, gid: number): string {
  const credentials = path.join(snapshot.dispatchDir, 'memory');
  fs.mkdirSync(credentials);
  if (PLAIN_NAME.test(agentId)) {
    try {
      const token = fs.readFileSync(path.join(process.env.VERTAIR_MEMORY_TOKEN_DIR || MEMORY_TOKEN_DIR, agentId));
      fs.writeFileSync(path.join(credentials, agentId), token, { mode: 0o640 });
    } catch (err: any) {
      if (err.code !== 'ENOENT') console.error(`[runtime] ${agentId}'s Memory credential cannot be given to its session: ${err.message}`);
    }
  }
  shareForReading(snapshot.dispatchDir, gid);
  fs.chmodSync(snapshot.stateDir, 0o2770);
  giveDirectory(path.dirname(snapshot.dispatchDir), gid, 0o710);
  return credentials;
}

const snapshotsOf = (threadId: string) => path.join(threadDir(threadId).dir, 'snapshots');

export interface TurnDirs { dir: string; home: string }

// A verifier's own directories for one turn, made as its user in its thread's
// directory: one for its snapshot, and beside it a home that starts empty but
// for the link to the transcript folder. Their names carry the runtime that
// owns them, as a dispatch directory's name does.
export async function makeTurnDirs(threadId: string, gid: number): Promise<TurnDirs> {
  const { dir: thread, attachments } = threadDir(threadId);
  const parent = snapshotsOf(threadId);
  fs.mkdirSync(parent, { recursive: true });
  giveDirectory(threadRoot(), gid, 0o710);
  giveDirectory(thread, gid, 0o750);
  shareForReading(attachments, gid);
  giveDirectory(parent, gid, 0o3770);
  const dir = path.join(parent, `${process.pid}-${processStart(process.pid)}-${crypto.randomUUID()}`);
  const home = `${dir}.home`;
  await asVerifier(['sh', '-c', 'mkdir -m 750 "$1" && mkdir -m 700 "$2" "$2/.claude" && ln -s "$3" "$2/.claude/projects"',
    'sh', dir, home, transcripts()]);
  return { dir, home };
}

// Removes entries as the verifier's user, which owns what is in them: the
// contents of the turn's `state/` ($1), then each directory named. A package
// cache may hold directories that even their owner may not write.
const REMOVE = [
  'state=$1; shift',
  'set -- "$@" "$state"/* "$state"/.[!.]* "$state"/..?*',
  'status=0',
  'for entry; do',
  '  [ -e "$entry" ] || [ -L "$entry" ] || continue',
  '  [ -L "$entry" ] || chmod -R u+rwX "$entry" 2>/dev/null',
  '  rm -rf "$entry" || status=1',
  'done',
  'exit $status',
].join('\n');

// Removes what a verifier's turn wrote. The rest of its dispatch directory is
// the runtime's.
export async function removeTurnFiles(dispatchDir: string | null, dirs: string[]): Promise<void> {
  try {
    await asVerifier(['sh', '-c', REMOVE, 'sh', dispatchDir ? path.join(dispatchDir, 'state') : '/nonexistent', ...dirs]);
  } catch (err: any) {
    console.error(`[runtime] Could not remove a verifier's files (${dirs.join(', ')}): ${String(err.stderr || err.message).trim()}`);
  }
}

// The same for a turn whose runtime is gone: what its thread's snapshots
// directory holds of runtimes that no longer run.
export async function removeLeftTurnFiles(dispatchDir: string, threadId: string | undefined): Promise<void> {
  let left: string[] = [];
  if (threadId) {
    const parent = snapshotsOf(threadId);
    try {
      left = fs.readdirSync(parent).filter(name => {
        const [, pid, start] = /^(\d+)-(\d+)-/.exec(name) || [];
        return pid && processStart(Number(pid)) !== start;
      }).map(name => path.join(parent, name));
    } catch { /* the thread has no snapshots */ }
  }
  await removeTurnFiles(dispatchDir, left);
}
