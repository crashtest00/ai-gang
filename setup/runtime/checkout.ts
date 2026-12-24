// The project's checkout: one writer at a time, and a verifier reads a
// snapshot (Agent Runtime REQ-12, REQ-13).
//
// A step whose grant holds `edit-file` or `write-file` is a writer. It holds
// the project's checkout lock, a per-project record in Core, for its whole
// turn, and a second writer waits for it. The lock never expires: the runtime
// releases it once the writer's processes are confirmed ended, and otherwise
// an operator removes it through Core's admin site.
//
// Any other step, `run-shell` included, is a read-only verifier. It runs in a
// snapshot of the checkout with no remote configured, and its environment
// carries no repository credential, so a file its shell changes stays in the
// snapshot and it cannot push. The snapshot is made at the commit the
// dispatch block's `Pin` names, fetched from the project's remote into the
// checkout with the runtime's own credential, or at the checkout's `HEAD`
// with no `Pin`.
//
// A step where the runtime has no checkout takes no lock and gets no
// snapshot: in the PM Agents container, whose sessions run through its
// launcher (services/pm-agents/Dockerfile: "No project checkout at
// /workspace"), and wherever the checkout directory does not exist.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createCoreClient } from './core-client.ts';
import type { Launch } from './launch.ts';
import { threadDir } from './thread-dir.ts';

const run = promisify(execFile);

// The project's checkout (Docker Templates/docker-compose.template:24).
const CHECKOUT_DIR = '/workspace';
// The grants that make a step a writer.
const WRITER_TOOLS = ['edit-file', 'write-file'];
// The repository credential agents push with, under both names the project's
// environment file gives it (.env.template), left out of a verifier's
// environment.
const REPOSITORY_CREDENTIALS = ['GH_TOKEN', 'GITHUB_TOKEN'];
// How often a writer asks again for a lock another writer holds.
const LOCK_WAIT_MS = 2000;
const GIT_TIMEOUT_MS = 120 * 1000;

export type CheckoutRole =
  | { kind: 'writer'; dir: string }
  | { kind: 'verifier'; dir: string }
  | { kind: 'none' };

export function checkoutRole(launch: Launch, env: NodeJS.ProcessEnv = process.env): CheckoutRole {
  if (env.VERTAIR_SESSION_LAUNCHER) return { kind: 'none' };
  const dir = env.VERTAIR_CHECKOUT_DIR || CHECKOUT_DIR;
  if (!fs.existsSync(dir)) return { kind: 'none' };
  return launch.tools.some(tool => WRITER_TOOLS.includes(tool)) ? { kind: 'writer', dir } : { kind: 'verifier', dir };
}

// ---------------------------------------------------------------------------
// The writer's lock
// ---------------------------------------------------------------------------

export interface CheckoutLock {
  lockId: string;
  release(): Promise<void>;
}

// Takes the project's checkout lock for a writer's turn, waiting while
// another writer holds it. Resolves to null when the turn is cancelled while
// it waits.
export async function takeCheckoutLock(token: string, threadId: string, cancelled: () => boolean): Promise<CheckoutLock | null> {
  // The Core client the runtime's main process builds (setup/runtime/main.ts),
  // from the same address and the same project token.
  const core = createCoreClient({ baseUrl: process.env.VERTAIR_CORE_URL || 'http://core:9100', token });
  const holder = `${os.hostname()}/${process.pid}/${threadId}`;
  let waiting = false;
  for (;;) {
    if (cancelled()) return null;
    const answer = await core.takeCheckoutLock(threadId, holder);
    if (answer.held) {
      console.log(`[runtime] ${threadId} holds the checkout lock ${answer.lockId}`);
      const lockId: string = answer.lockId;
      return {
        lockId,
        async release() {
          for (let attempt = 1; ; attempt += 1) {
            try {
              await core.releaseCheckoutLock(lockId);
              console.log(`[runtime] ${threadId} released the checkout lock ${lockId}`);
              return;
            } catch (err: any) {
              if (attempt >= 3) {
                console.error(`[runtime] Could not release the checkout lock ${lockId}: ${err.message}; an operator must remove it`);
                return;
              }
              await new Promise(resolve => setTimeout(resolve, 1000));
            }
          }
        },
      };
    }
    if (!waiting) console.log(`[runtime] The checkout is locked by thread ${answer.threadId ?? 'unknown'}; ${threadId} waits for it`);
    waiting = true;
    await new Promise(resolve => setTimeout(resolve, LOCK_WAIT_MS));
  }
}

// ---------------------------------------------------------------------------
// The verifier's snapshot
// ---------------------------------------------------------------------------

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const { stdout } = await run('git', ['-C', cwd, ...args], {
    env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

const FULL_SHA = /^[0-9a-f]{40}$/;

// The commit a Pin names, present in the checkout's object store once this
// resolves. A full commit id is fetched by itself when the checkout lacks it;
// a full ref name (`refs/...`, such as a pull request's `refs/pull/<n>/head`,
// Quality Engineer REQ-02) is resolved on the remote and fetched by that name;
// a branch or tag is resolved on the remote first. None writes a ref or
// FETCH_HEAD in the checkout, which a writer may be using.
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
  commit: string;
  remove(): void;
}

// A repository of the verifier's own, in its thread's directory, checked out
// at the commit and with no remote. It borrows the checkout's objects
// through git's alternates, so nothing is copied, and anything written in it
// stays in it.
export async function makeSnapshot(checkout: string, threadId: string, pin: string | null): Promise<Snapshot> {
  const commit = pin
    ? await pinnedCommit(checkout, pin)
    : await git(checkout, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const objects = path.join(await git(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'objects');
  const dir = path.join(threadDir(threadId).dir, 'snapshots', crypto.randomUUID());
  const remove = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
    await git(dir, ['init', '--quiet']);
    fs.writeFileSync(path.join(dir, '.git', 'objects', 'info', 'alternates'), `${objects}\n`);
    await git(dir, ['checkout', '--quiet', '--detach', commit]);
    const remotes = await git(dir, ['remote']);
    if (remotes) throw new Error(`the snapshot has a remote: ${remotes}`);
  } catch (err) {
    remove();
    throw err;
  }
  return { dir, commit, remove };
}

// A verifier's environment: the runtime's, without the repository credential.
export function verifierEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env };
  for (const name of REPOSITORY_CREDENTIALS) delete out[name];
  return out;
}
