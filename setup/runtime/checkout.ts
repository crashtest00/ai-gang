// The project's checkout, which no session works in: a writer has a working
// tree of its own, and a verifier reads a snapshot (Agent Runtime REQ-12;
// Writer Working Trees REQ-01).
//
// A step whose grant holds `edit-file` or `write-file` is a writer. Its tree
// (setup/runtime/trees.ts) and a verifier's snapshot both borrow the
// checkout's git objects. Of the checkout itself, the runtime changes only its
// objects, its remote-tracking branches and git's clean-up settings.
//
// Any other step, `run-shell` included, is a read-only verifier. It runs in a
// snapshot of the checkout with no remote configured, and its environment
// carries no repository credential, so a file its shell changes stays in the
// snapshot and it cannot push. Its session runs as a user of its own, to which
// the snapshot belongs (setup/runtime/verifier-user.ts). The snapshot is made at the commit the
// dispatch block's `Pin` names, fetched from the project's remote into the
// checkout with the runtime's own credential, or, with no `Pin`, at the tip
// of the remote's development branch, `dev`, as it is now (Writer Working
// Trees REQ-12).
//
// A step where the runtime has no checkout gets neither a tree nor a
// snapshot: in the PM Agents container, whose sessions run through its
// launcher (services/pm-agents/Dockerfile: "No project checkout at
// /workspace"), and wherever the checkout directory does not exist.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Launch } from './launch.ts';
import { asVerifier, checkObjects, makeTurnDirs, removeTurnFiles } from './verifier-user.ts';

const run = promisify(execFile);

// The project's checkout (Docker Templates/docker-compose.template:24).
const CHECKOUT_DIR = '/workspace';
// The grants that make a step a writer.
const WRITER_TOOLS = ['edit-file', 'write-file'];
// The repository credential agents push with, under both names the project's
// environment file gives it (.env.template), left out of a verifier's
// environment.
const REPOSITORY_CREDENTIALS = ['GH_TOKEN', 'GITHUB_TOKEN'];
const GIT_TIMEOUT_MS = 120 * 1000;

export type CheckoutRole =
  | { kind: 'writer'; dir: string }
  | { kind: 'verifier'; dir: string }
  | { kind: 'none' };

// The project's checkout, or null where the runtime has none.
export function checkoutDir(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.VERTAIR_SESSION_LAUNCHER) return null;
  const dir = env.VERTAIR_CHECKOUT_DIR || CHECKOUT_DIR;
  return fs.existsSync(dir) ? dir : null;
}

export function checkoutRole(launch: Launch, env: NodeJS.ProcessEnv = process.env): CheckoutRole {
  const dir = checkoutDir(env);
  if (!dir) return { kind: 'none' };
  return launch.tools.some(tool => WRITER_TOOLS.includes(tool)) ? { kind: 'writer', dir } : { kind: 'verifier', dir };
}

// ---------------------------------------------------------------------------
// Git, and the checkout's own store
// ---------------------------------------------------------------------------

export async function git(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<string> {
  const { stdout } = await run('git', ['-C', cwd, ...args], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

// The checkout's object store, which a writer's tree and a verifier's snapshot
// borrow through git's alternates.
export async function objectStore(checkout: string): Promise<string> {
  return path.join(await git(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'objects');
}

// Every branch of `origin`, into remote-tracking branches, and nothing else:
// no local branch, index, file, tag or FETCH_HEAD changes. A branch that is
// gone from `origin` goes here too. A fetch may start git's own clean-up in
// the background, which must not run in the checkout (below), nor in a tree
// whose turn is over.
export function fetchBranches(dir: string): Promise<string> {
  return git(dir, ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fetch', '--quiet', '--prune', '--no-tags', '--no-write-fetch-head',
    'origin', '+refs/heads/*:refs/remotes/origin/*']);
}

// Git's automatic clean-up deletes objects that no branch of the checkout
// needs, and it cannot know that a tree still borrows them (Writer Working
// Trees REQ-07).
const NO_CLEAN_UP = [['gc.auto', '0'], ['maintenance.auto', 'false']];

async function refresh(checkout: string): Promise<void> {
  for (const [name, value] of NO_CLEAN_UP) {
    const set = await git(checkout, ['config', '--local', '--get', name]).catch(() => null);
    if (set !== value) await git(checkout, ['config', '--local', name, value]);
  }
  await fetchBranches(checkout);
}

// Brings the checkout's remote-tracking branches up to date, one fetch at a
// time in this runtime (Writer Working Trees REQ-02). A caller that arrives
// while a fetch runs is given the next one, which starts after it asked and
// serves every caller that waits.
let fetching: Promise<void> | null = null;
let nextFetch: Promise<void> | null = null;
export function fetchCheckout(checkout: string): Promise<void> {
  if (fetching) {
    nextFetch ??= fetching.catch(() => { /* its own callers' failure */ }).then(() => {
      nextFetch = null;
      return fetchCheckout(checkout);
    });
    return nextFetch;
  }
  fetching = refresh(checkout).finally(() => { fetching = null; });
  return fetching;
}

// ---------------------------------------------------------------------------
// The verifier's snapshot
// ---------------------------------------------------------------------------

const FULL_SHA = /^[0-9a-f]{40}$/;

// The commit a Pin names, present in the checkout's object store once this
// resolves. A full commit id is fetched by itself when the checkout lacks it;
// a full ref name (`refs/...`, such as a pull request's `refs/pull/<n>/head`,
// Quality Engineer REQ-02) is resolved on the remote and fetched by that name;
// a branch or tag is resolved on the remote first. None writes a ref or
// FETCH_HEAD in the checkout.
async function pinnedCommit(checkout: string, pin: string): Promise<string> {
  let commit = pin;
  if (pin.startsWith('refs/')) {
    const listed = await git(checkout, ['ls-remote', 'origin', pin]);
    const match = listed.split('\n').filter(Boolean).map(line => line.split('\t')).find(([, ref]) => ref === pin);
    if (!match) throw new Error(`the remote has no ref ${pin}`);
    commit = match[0];
    try {
      await git(checkout, ['cat-file', '-e', `${commit}^{commit}`]);
    } catch {
      await git(checkout, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', pin]);
    }
    return git(checkout, ['rev-parse', '--verify', `${commit}^{commit}`]);
  }
  if (!FULL_SHA.test(pin)) {
    const listed = await git(checkout, ['ls-remote', 'origin', `refs/heads/${pin}`, `refs/tags/${pin}^{}`, `refs/tags/${pin}`]);
    const lines = listed.split('\n').filter(Boolean).map(line => line.split('\t'));
    const match = lines.find(([, ref]) => ref === `refs/tags/${pin}^{}`) || lines[0];
    if (!match) throw new Error(`the remote has no branch or tag ${pin}`);
    commit = match[0];
  }
  try {
    await git(checkout, ['cat-file', '-e', `${commit}^{commit}`]);
  } catch {
    await git(checkout, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', commit]);
  }
  return git(checkout, ['rev-parse', '--verify', `${commit}^{commit}`]);
}

export interface Snapshot {
  dir: string;
  // The turn's home directory, beside the snapshot.
  home: string;
  commit: string;
  // Removes both as the verifier's user, and what the turn wrote in the
  // `state/` of its dispatch directory.
  remove(dispatchDir?: string): Promise<void>;
}

// A repository of the verifier's own, in its thread's directory, checked out
// at the commit and with no remote. It borrows the checkout's objects
// through git's alternates, so nothing is copied, and anything written in it
// stays in it. The fetch is the runtime's, which holds the credential; the
// repository is made as the verifier's user, whose group `gid` names, so it
// belongs to that user.
export async function makeSnapshot(checkout: string, threadId: string, pin: string | null, gid: number): Promise<Snapshot> {
  if (!pin) await fetchCheckout(checkout);
  const commit = pin
    ? await pinnedCommit(checkout, pin)
    : await git(checkout, ['rev-parse', '--verify', 'refs/remotes/origin/dev^{commit}']);
  const objects = await objectStore(checkout);
  await checkObjects(objects);
  const { dir, home } = await makeTurnDirs(threadId, gid);
  const remove = (dispatchDir?: string) => removeTurnFiles(dispatchDir ?? null, [dir, home]);
  const own = (...args: string[]) => asVerifier(['git', '-C', dir, ...args], home);
  try {
    await own('init', '--quiet');
    await asVerifier(['sh', '-c', 'echo "$1" > "$2"', 'sh', objects, path.join(dir, '.git', 'objects', 'info', 'alternates')]);
    await own('checkout', '--quiet', '--detach', commit);
    const remotes = await own('remote');
    if (remotes) throw new Error(`the snapshot has a remote: ${remotes}`);
  } catch (err) {
    await remove();
    throw err;
  }
  return { dir, home, commit, remove };
}

// A verifier's environment: the runtime's, without the repository credential
// and without the directory of every agent's Memory credential.
export function verifierEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env };
  for (const name of [...REPOSITORY_CREDENTIALS, 'VERTAIR_MEMORY_TOKEN_DIR']) delete out[name];
  return out;
}
