// Each thread's own directory, for its attachments and the runtime's files
// (Agent Runtime REQ-12; CP-21, CP-22). It lies outside the project's
// checkout, which every thread in the project shares. Sessions of different
// threads can run at the same time: each writes in its own thread's directory
// only, and one output file per step. Attachments move between a parent's
// and a child's directories by copy, and the path a thread is given is inside
// its own directory.
//
// The directories live under the runtime's temporary directory, which the
// PM Agents container gives each project's runtime of its own
// (services/pm-agents/entrypoint).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function threadRoot(): string {
  return path.join(os.tmpdir(), 'vertair-threads');
}

// A thread id is a work item id or a child thread's id; either is used as one
// path segment, so anything that could leave the root is encoded.
function segment(threadId: string): string {
  if (typeof threadId !== 'string' || threadId === '') throw new Error('a thread id is required');
  return encodeURIComponent(threadId).replace(/\./g, '%2E');
}

export interface ThreadDir {
  dir: string;
  attachments: string;
  steps: string;
}

// The thread's directory, created on first use: `attachments/` for the
// files a thread is given or produces, `steps/` for the runtime's output of
// each of its steps. A directory that cannot be created, on a full disk say,
// is logged here and not thrown: the open or copy that needs it then fails,
// inside the turn that makes it, and ends that turn alone (Concurrent
// Sessions REQ-06).
export function threadDir(threadId: string): ThreadDir {
  const dir = path.join(threadRoot(), segment(threadId));
  const attachments = path.join(dir, 'attachments');
  const steps = path.join(dir, 'steps');
  try {
    fs.mkdirSync(attachments, { recursive: true, mode: 0o750 });
    fs.mkdirSync(steps, { recursive: true, mode: 0o750 });
  } catch (err: any) {
    console.error(`[runtime] Could not create thread ${threadId}'s directory: ${err.message}`);
  }
  return { dir, attachments, steps };
}

// Copy one attachment from one thread's directory into another's (a parent's
// to its child's, CP-21, or a child's to its parent's, CP-22). `relative` is
// the path inside the source thread's `attachments/`; a path that leaves it
// is refused. Returns the path the target thread is given, inside its own
// directory.
export function copyAttachment(fromThread: string, toThread: string, relative: string): string {
  const from = threadDir(fromThread).attachments;
  const source = path.resolve(from, relative);
  if (source !== from && !source.startsWith(from + path.sep)) {
    throw new Error(`attachment "${relative}" is outside thread ${fromThread}'s attachments`);
  }
  const target = path.join(threadDir(toThread).attachments, path.relative(from, source));
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o750 });
  fs.cpSync(source, target, { recursive: true, dereference: false, errorOnExist: false, force: true });
  return target;
}
