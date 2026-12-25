// The writers' working trees (Writer Working Trees REQ-01 to REQ-07), and the
// port each session's own application listens on (REQ-09).
//
// Every writer's turn runs in the tree of its own thread, `/trees/<thread id>`,
// and never in the shared checkout. A tree is a separate git repository that
// borrows the checkout's objects through git's alternates, so its branches,
// index and lock files are its own. A thread's tree is used again by each of
// its later turns, as the last one left it, until its work item is `done` or
// `cancelled`.
//
// What lies in the trees directory, where <name> is the encoded thread id,
// which holds no dot:
//   <name>                     a finished tree
//   <name>.json                the tree's record: a turn is using it, or it
//                              is held because a turn's processes could not be
//                              confirmed ended
//   .making-<pid>-<start>-...  a tree that the runtime of that process id and
//                              start time is making; renamed to <name> when it
//                              is finished
//   .removing-...              a tree that is being removed; renamed first, so
//                              no turn finds a tree with a part missing
// A crash therefore leaves a finished tree or none, and the next pass removes
// the rest.
//
// The thread's lease keeps two turns of one thread, and a turn and a removal,
// from using one tree at once (setup/runtime/lease.ts).
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fetchBranches, fetchCheckout, git, objectStore } from './checkout.ts';
import type { CoreClient } from './core-client.ts';
import { threadDir } from './thread-dir.ts';

const require = createRequire(import.meta.url);
const { namesCheckout, processStart } = require('../dispatch-snapshot.js');

// The project's `trees` directory (Docker Templates/docker-compose.template).
const TREES_DIR = '/trees';
const MAKING = '.making-';
const REMOVING = '.removing-';
// Deleting a turn's installed dependencies takes longer than other git work.
const CLEAN_TIMEOUT_MS = 10 * 60 * 1000;

export function treesRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.VERTAIR_TREES_DIR || TREES_DIR;
}

// A tree's directory name, and VERTAIR_TREE_ID's value: the thread's id as
// thread-dir.ts encodes it for a path.
export function treeName(threadId: string): string {
  return path.basename(threadDir(threadId).dir);
}

// ---------------------------------------------------------------------------
// A tree's processes
// ---------------------------------------------------------------------------

interface Proc { pid: number; start: string }

interface TreeRecord {
  threadId: string;
  // The runtime whose turn uses the tree.
  runtime: Proc;
  // The turn's root process, once it is started.
  root: Proc | null;
  // The processes that could not be confirmed ended, and why, on a held tree.
  held?: { processes: Proc[]; reason: string };
}

// The dispatch directories' `commons` of the turns this runtime is running. A
// thread's decision runs beside its harness turn, with the thread's id in its
// environment too: a process of a live turn is that turn's to end.
const liveTurns = new Set<string>();

export function turnStarted(commonsDir: string): () => void {
  liveTurns.add(commonsDir);
  return () => { liveTurns.delete(commonsDir); };
}

function running({ pid, start }: Proc): boolean {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
    return fields[19] === start && fields[0] !== 'Z' && fields[0] !== 'X';
  } catch {
    return false;
  }
}

// Every live process that belongs to a tree (REQ-05): one its record names by
// process id and start time, one whose environment has the tree's thread, and
// one whose working directory is inside the tree.
function processesOfTree(dir: string, threadId: string, record: TreeRecord | null): Proc[] {
  const named = [record?.root, ...(record?.held?.processes ?? [])].filter(p => p && running(p)) as Proc[];
  const found = new Map(named.map(p => [p.pid, p]));
  let real = dir;
  try { real = fs.realpathSync(dir); } catch { /* no tree: its processes may still run */ }
  for (const name of fs.readdirSync('/proc')) {
    const pid = Number(name);
    if (!/^[0-9]+$/.test(name) || pid === process.pid || found.has(pid)) continue;
    const start = processStart(pid);
    if (!start || !running({ pid, start })) continue;
    let env: string[] = [];
    let cwd = '';
    try { env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0'); } catch { /* another user's, or gone */ }
    try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch { /* another user's, or gone */ }
    if (!env.includes(`VERTAIR_THREAD_ID=${threadId}`) && cwd !== real && !cwd.startsWith(real + path.sep)) continue;
    const commons = env.find(entry => entry.startsWith('VERTAIR_COMMONS_DIR='));
    if (commons && liveTurns.has(commons.slice('VERTAIR_COMMONS_DIR='.length))) continue;
    found.set(pid, { pid, start });
  }
  return [...found.values()];
}

const pids = (processes: Proc[]) => processes.map(p => p.pid).join(', ');

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

const recordFile = (root: string, name: string) => path.join(root, `${name}.json`);

// A tree's record, or null when no turn uses the tree and it is not held. A
// record that cannot be read still says that the tree may be in use.
function readRecord(root: string, name: string): TreeRecord | null {
  let text: string;
  try {
    text = fs.readFileSync(recordFile(root, name), 'utf8');
  } catch (err: any) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const record = JSON.parse(text);
    if (record && typeof record === 'object') return record;
  } catch { /* below */ }
  return { threadId: decodeURIComponent(name), runtime: { pid: 0, start: '' }, root: null };
}

function writeRecord(root: string, name: string, record: TreeRecord): void {
  const file = recordFile(root, name);
  fs.writeFileSync(`${file}.new`, `${JSON.stringify(record)}\n`);
  fs.renameSync(`${file}.new`, file);
}

const removeRecord = (root: string, name: string) => fs.rmSync(recordFile(root, name), { force: true });

function hold(root: string, name: string, record: TreeRecord, processes: Proc[], reason: string): void {
  console.error(`[runtime] The working tree of thread ${record.threadId} is held: ${reason}`);
  writeRecord(root, name, { ...record, held: { processes, reason } });
}

// ---------------------------------------------------------------------------
// Between turns
// ---------------------------------------------------------------------------

// Removes a directory whose own directories may refuse writes, as some
// installed dependencies' do.
function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    allowWrites(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function allowWrites(dir: string): void {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) return;
  if ((stat.mode & 0o700) !== 0o700) fs.chmodSync(dir, (stat.mode & 0o7777) | 0o700);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) allowWrites(path.join(dir, entry.name));
}

// Git on a tree's own repository and files, whatever the tree's configuration
// says and whether or not its `.git` is still there.
const gitOnly = (dir: string, args: string[]) => git(dir, ['--git-dir', path.join(dir, '.git'), '--work-tree', dir, ...args], CLEAN_TIMEOUT_MS);

// Deletes every git-ignored file and directory of a tree (REQ-06), by git's
// own rules.
async function removeIgnored(dir: string): Promise<void> {
  const clean = () => gitOnly(dir, ['clean', '-ffdX', '--quiet']);
  try {
    await clean();
  } catch {
    const listed = await gitOnly(dir, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']);
    for (const rel of listed.split('\0')) if (rel.endsWith('/')) allowWrites(path.join(dir, rel));
    await clean();
  }
}

// The lock files that a git command which died left in the tree's repository
// (REQ-03).
function removeLocks(dir: string): void {
  const walk = (at: string) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const target = path.join(at, entry.name);
      if (entry.isDirectory()) walk(target);
      else if (entry.isFile() && entry.name.endsWith('.lock')) fs.rmSync(target, { force: true });
    }
  };
  const repository = path.join(dir, '.git');
  if (fs.existsSync(repository)) walk(repository);
}

// What follows a turn whose processes are confirmed ended: the leftover locks
// and the ignored files go, then the record. A failure here never costs the
// item its work, so it is logged.
async function settle(root: string, name: string, threadId: string): Promise<void> {
  const dir = path.join(root, name);
  if (fs.existsSync(dir)) {
    try {
      removeLocks(dir);
      await removeIgnored(dir);
    } catch (err: any) {
      console.error(`[runtime] Could not delete the ignored files in the working tree of thread ${threadId}: ${err.message}`);
    }
  }
  removeRecord(root, name);
}

// ---------------------------------------------------------------------------
// A writer's tree
// ---------------------------------------------------------------------------

// The end of a new turn on a held tree's thread (reason `working_tree_held`).
export class TreeHeld extends Error {}

export interface Tree {
  dir: string;
  // The directory's name, VERTAIR_TREE_ID's value.
  name: string;
  // Names the turn's root process in the tree's record.
  started(rootPid: number): void;
  // The live processes of the tree, for the turn to end.
  processes(): number[];
  // The turn's processes are confirmed ended.
  release(): Promise<void>;
  // They are not: the tree is held, with the processes that still run.
  hold(survivors: number[], reason: string): void;
}

async function checkoutConfig(checkout: string, name: string): Promise<string> {
  return git(checkout, ['config', '--local', '--get', name]).catch(() => '');
}

// The tracked files that name a path in `/workspace`, which would lead the
// tree's own commands to the shared checkout (REQ-08).
async function filesNamingCheckout(dir: string): Promise<string[]> {
  // `git grep` ends with status 1 when it finds nothing.
  const listed = await git(dir, ['grep', '-z', '-l', '-I', '-F', '/workspace']).catch(() => '');
  return listed.split('\0').filter(rel => {
    try {
      return rel !== '' && namesCheckout(fs.readFileSync(path.join(dir, rel), 'utf8'));
    } catch {
      return false;
    }
  });
}

// Makes a thread's tree (REQ-02): the checkout's branches are brought up to
// date, then a repository that borrows its objects is given `origin`'s
// branches and checked out at `origin/dev`, with no branch of its own.
async function makeTree(root: string, checkout: string, name: string, threadId: string): Promise<void> {
  await fetchCheckout(checkout);
  const objects = await objectStore(checkout);
  const dir = path.join(root, `${MAKING}${process.pid}-${processStart(process.pid)}-${name}-${crypto.randomUUID().slice(0, 8)}`);
  try {
    fs.mkdirSync(dir, { mode: 0o755 });
    await git(dir, ['init', '--quiet']);
    fs.writeFileSync(path.join(dir, '.git', 'objects', 'info', 'alternates'), `${objects}\n`);
    await git(dir, ['remote', 'add', 'origin', await git(checkout, ['config', '--get', 'remote.origin.url'])]);
    for (const setting of ['user.name', 'user.email']) {
      const value = await checkoutConfig(checkout, setting);
      if (value) await git(dir, ['config', '--local', setting, value]);
    }
    await fetchBranches(dir);
    await git(dir, ['checkout', '--quiet', '--detach', 'refs/remotes/origin/dev']);
    const naming = await filesNamingCheckout(dir);
    if (naming.length) {
      console.warn(`[runtime] ${naming.length} tracked file(s) of the project name a path in /workspace, which is the shared checkout and not `
        + `a writer's working tree; a relative path corrects each: ${naming.join(', ')}`);
    }
    fs.renameSync(dir, path.join(root, name));
  } catch (err) {
    removeDir(dir);
    throw err;
  }
  console.log(`[runtime] Made the working tree ${path.join(root, name)} for thread ${threadId}`);
}

// The tree of a thread's next writer turn, recorded as in use. Throws
// TreeHeld when a process of an earlier turn still runs, and any other error
// when there is no trees directory or the tree cannot be made. There is no
// fallback to the shared checkout.
export async function openTree(checkout: string, threadId: string, root = treesRoot()): Promise<Tree> {
  if (!fs.existsSync(root)) throw new Error(`there is no trees directory at ${root}; the project's compose file must mount it`);
  const name = treeName(threadId);
  const dir = path.join(root, name);
  const left = readRecord(root, name);
  const alive = processesOfTree(dir, threadId, left);
  if (left) {
    if (alive.length) {
      const reason = `processes ${pids(alive)} of an earlier turn still run`;
      hold(root, name, left, alive, reason);
      throw new TreeHeld(reason);
    }
    await settle(root, name, threadId);
    console.log(`[runtime] No process of an earlier turn runs in the working tree of thread ${threadId}; it is free again`);
  }
  if (!fs.existsSync(dir)) {
    await makeTree(root, checkout, name, threadId);
  } else {
    if (!alive.length) removeLocks(dir);
    try {
      await fetchBranches(dir);
    } catch (err: any) {
      console.error(`[runtime] Could not fetch in the working tree of thread ${threadId}; the turn uses it as it is: ${err.message}`);
    }
  }
  let record: TreeRecord = { threadId, runtime: { pid: process.pid, start: processStart(process.pid) }, root: null };
  writeRecord(root, name, record);
  return {
    dir,
    name,
    started(rootPid) {
      const start = processStart(rootPid);
      if (!start) return;
      record = { ...record, root: { pid: rootPid, start } };
      writeRecord(root, name, record);
    },
    processes: () => processesOfTree(dir, threadId, record).map(p => p.pid),
    release: () => settle(root, name, threadId),
    hold(survivors, reason) {
      const named = survivors.map(pid => ({ pid, start: processStart(pid) })).filter(p => p.start);
      hold(root, name, record, named, reason);
    },
  };
}

// ---------------------------------------------------------------------------
// The runtime's own passes over the trees
// ---------------------------------------------------------------------------

function entries(root: string): string[] {
  try {
    return fs.readdirSync(root);
  } catch (err: any) {
    if (err.code !== 'ENOENT') console.error(`[runtime] Could not read ${root}: ${err.message}`);
    return [];
  }
}

// At start-up, after the sweep has ended what it could of an earlier
// runtime's turns: each tree still recorded is freed when none of its
// processes runs, and held otherwise (REQ-05).
export async function checkLeftTrees(root = treesRoot()): Promise<void> {
  for (const file of entries(root).filter(entry => entry.endsWith('.json'))) {
    const name = file.slice(0, -'.json'.length);
    try {
      const record = readRecord(root, name) as TreeRecord;
      // Another runtime that still runs answers for its own turns.
      if (record.runtime.pid !== process.pid && running(record.runtime)) continue;
      const alive = processesOfTree(path.join(root, name), record.threadId, record);
      if (alive.length) {
        hold(root, name, record, alive, `processes ${pids(alive)} of an earlier runtime's turn still run`);
      } else {
        await settle(root, name, record.threadId);
        console.log(`[runtime] The working tree of thread ${record.threadId} was in use by an earlier runtime; none of its processes runs, and it is free again`);
      }
    } catch (err: any) {
      console.error(`[runtime] Could not check the tree record ${file}: ${err.message}`);
    }
  }
}

// The statuses in which a dispatched item is out of flight. `failed` is not
// one: a failed item may be dispatched again and finds its work.
const OUT_OF_FLIGHT = ['done', 'cancelled'];

type PassCore = Pick<CoreClient, 'takeLease' | 'releaseLease' | 'readChild'>;

export interface PassOptions {
  core: PassCore;
  holder: string;
  leaseTtlMs: number;
  // True once the runtime is stopping: the pass ends after the current tree.
  stopping?: () => boolean;
  root?: string;
}

// Removes the trees of the items that left flight (REQ-04). A tree goes only
// while the pass holds its thread's lease, and on that lease's own answer; a
// child thread has no status, so its tree follows the thread at the top of
// its parent links, whose lease is held too. Whatever cannot be learned keeps
// the tree.
export async function removeEndedTrees({ core, holder, leaseTtlMs, stopping = () => false, root = treesRoot() }: PassOptions): Promise<void> {
  for (const entry of entries(root)) {
    // What a removal, or a runtime that is gone, left behind.
    const maker = entry.startsWith(MAKING) ? /^(\d+)-(\d+)-/.exec(entry.slice(MAKING.length)) : null;
    if (!entry.startsWith(REMOVING) && !(maker && !running({ pid: Number(maker[1]), start: maker[2] }))) continue;
    try { removeDir(path.join(root, entry)); } catch (err: any) {
      console.error(`[runtime] Could not remove ${path.join(root, entry)}: ${err.message}`);
    }
  }

  for (const name of entries(root).filter(entry => !entry.includes('.'))) {
    if (stopping()) return;
    let threadId: string;
    try { threadId = decodeURIComponent(name); } catch { continue; } // not a tree's name
    const leases: { threadId: string; leaseId: string }[] = [];
    // One try, without waiting. Null when another flow holds the lease.
    const lease = async (id: string): Promise<any> => {
      const answer = await core.takeLease(id, holder, Math.ceil(leaseTtlMs / 1000));
      if (!answer.held) return null;
      leases.push({ threadId: id, leaseId: answer.leaseId });
      return answer;
    };
    try {
      const record = readRecord(root, name);
      if (record) {
        if (record.held) console.error(`[runtime] The working tree of thread ${threadId} is held: ${record.held.reason}. Delete ${path.join(root, name)} and its record to remove it`);
        continue;
      }
      let answer = await lease(threadId);
      if (!answer) continue;
      if (answer.baseline == null) {
        let top = threadId;
        for (const seen = new Set<string>(); !seen.has(top);) {
          seen.add(top);
          const parent = (await core.readChild(top)).parentId;
          if (parent) top = parent;
        }
        if (top === threadId) continue;
        answer = await lease(top);
        if (!answer) continue;
      }
      if (!OUT_OF_FLIGHT.includes(answer.baseline)) continue;
      // A turn records its tree under the lease this pass now holds.
      if (readRecord(root, name)) continue;
      const removing = path.join(root, `${REMOVING}${name}-${crypto.randomUUID().slice(0, 8)}`);
      fs.renameSync(path.join(root, name), removing);
      removeDir(removing);
      console.log(`[runtime] Removed the working tree of thread ${threadId}, whose item is ${answer.baseline}`);
    } catch (err: any) {
      console.error(`[runtime] The working tree of thread ${threadId} stays: ${err.message}`);
      // Every other tree would wait for the same answer.
      if (err.code === 'unreachable') return;
    } finally {
      for (const held of leases) {
        try { await core.releaseLease(held.threadId, held.leaseId); } catch (err: any) {
          console.error(`[runtime] Could not release the lease of thread ${held.threadId}: ${err.message}`);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Application ports
// ---------------------------------------------------------------------------

const FIRST_PORT = 20000;
const LAST_PORT = 20999;

function canBind(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, () => server.close(() => resolve(true)));
  });
}

export interface Ports {
  // A port that no live session has and that can be bound now, or null.
  take(): Promise<number | null>;
  // Only once the session's processes are confirmed ended.
  giveBack(port: number): void;
}

// The search goes on from the last port given, so a port that was just given
// back is not the next one given.
export function createPorts(first = FIRST_PORT, last = LAST_PORT): Ports {
  const given = new Set<number>();
  let next = first;
  return {
    async take() {
      for (let tried = first; tried <= last; tried += 1) {
        const port = next;
        next = port === last ? first : port + 1;
        if (given.has(port)) continue;
        given.add(port);
        if (await canBind(port)) return port;
        given.delete(port);
      }
      return null;
    },
    giveBack(port) { given.delete(port); },
  };
}

// The ports of this runtime's sessions.
export const ports = createPorts();
