// Ending every process a cancelled turn started (Agent Runtime REQ-13,
// coordinator decision C9).
//
// Each turn runs under an init program in its subreaper mode (`tini -s`), as
// the turn's root, in a process session of its own (setup/runtime/turn.ts).
// While the harness runs, a process whose parent exits is re-parented to the
// root, so every process the turn starts stays in the root's process tree,
// whatever session it moved to. A harness starts each shell command in a new
// session of its own, so a signal to the turn's session alone does not reach
// the shell's processes.
//
// killTree() walks that tree by parent link, reading /proc, and signals every
// process it finds, the process group of each and every process in the
// session of each. It walks again until none is left. Each process is known
// by its process id and its start time, so a process re-parented away from
// the root once the root has exited is still followed, and a reused process
// id is never taken for a known process. SIGTERM goes first; after the grace
// period every process still found gets SIGKILL. A process still found when
// the confirmation bar passes (S5's 10 seconds) is one whose end cannot be
// confirmed, and the caller holds the turn's working tree (Writer
// Working Trees REQ-05).
//
// A process this runtime's user may not signal (EPERM), such as a PM Agent's
// session, which runs as the agent's own user through sudo, is handed to the
// caller's `signalAs`, which signals it as that user.
import fs from 'node:fs';

// S5's bar: every process of a cancelled turn is gone within 10 seconds.
const CONFIRM_MS = 10 * 1000;
const POLL_MS = 100;

interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  sid: number;
  start: string;
  zombie: boolean;
}

// /proc/<pid>/stat: `pid (comm) state ppid pgrp session ... starttime ...`.
// The command name may hold spaces and parentheses, so the fields are read
// after its last closing parenthesis.
function readStat(pid: number): Proc | null {
  let text: string;
  try {
    text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 2).split(' ');
  // fields[0] is the state, [1] ppid, [2] pgrp, [3] session, [19] starttime.
  return {
    pid,
    ppid: Number(fields[1]),
    pgid: Number(fields[2]),
    sid: Number(fields[3]),
    start: fields[19],
    zombie: fields[0] === 'Z' || fields[0] === 'X',
  };
}

// The real user id a process runs as (/proc/<pid>/status, `Uid:`).
function realUid(pid: number): number | null {
  try {
    const match = /^Uid:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function listProcs(): Proc[] {
  const procs: Proc[] = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name)) continue;
    const proc = readStat(Number(name));
    if (proc) procs.push(proc);
  }
  return procs;
}

export type SignalName = 'SIGTERM' | 'SIGKILL';

export interface KillOptions {
  // How long after SIGTERM the processes still found get SIGKILL.
  graceMs: number;
  // How long after the cancel a process still found is unconfirmed.
  confirmMs?: number;
  // Signals, as the processes' own user, those this user may not signal.
  signalAs?: (pids: number[], signal: SignalName) => Promise<void>;
  // Sends one signal to a process, or to a group by its negated id;
  // process.kill unless a test replaces it.
  signal?: (pid: number, signal: SignalName) => void;
}

export interface KillResult {
  confirmed: boolean;
  // Every process found in the turn, root included.
  found: number;
  // The processes still running when the bar passed.
  survivors: number[];
  elapsedMs: number;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function killTree(rootPid: number, options: KillOptions): Promise<KillResult> {
  const confirmMs = options.confirmMs ?? CONFIRM_MS;
  const send = options.signal ?? ((pid: number, signal: SignalName) => { process.kill(pid, signal); });
  const started = Date.now();

  // This process's own session and group are never the turn's.
  const self = readStat(process.pid);
  const ownSids = new Set([self?.sid]);
  const ownPgids = new Set([self?.pgid]);

  const known = new Map<number, string>();       // pid -> start time
  const sids = new Set<number>();
  const pgids = new Set<number>();
  const root = readStat(rootPid);
  if (root && !root.zombie) known.set(root.pid, root.start);
  // The root leads the session and the group it was started in, so what it
  // started there is found even once it has exited.
  if (!ownSids.has(rootPid)) sids.add(rootPid);
  if (!ownPgids.has(rootPid)) pgids.add(rootPid);

  // One walk: every live process that is a known process, a child of one, or
  // in a known session or group, to a fixed point. Returns the live ones.
  const walk = (): Proc[] => {
    const procs = listProcs().filter(p => !p.zombie && p.pid !== process.pid);
    const live = new Map<number, Proc>();
    let grew = true;
    while (grew) {
      grew = false;
      for (const p of procs) {
        if (live.has(p.pid)) continue;
        const member = known.get(p.pid) === p.start
          || (live.has(p.ppid))
          || sids.has(p.sid)
          || pgids.has(p.pgid);
        if (!member) continue;
        live.set(p.pid, p);
        if (!known.has(p.pid) || known.get(p.pid) !== p.start) known.set(p.pid, p.start);
        if (!ownSids.has(p.sid)) sids.add(p.sid);
        if (!ownPgids.has(p.pgid)) pgids.add(p.pgid);
        grew = true;
      }
    }
    return [...live.values()];
  };

  // SIGTERM goes once to each process and group; SIGKILL at every walk.
  // A process handed to signalAs is handed once per signal.
  const termed = new Set<string>();
  const handed: Record<SignalName, Set<string>> = { SIGTERM: new Set(), SIGKILL: new Set() };

  const signalAll = async (live: Proc[], signal: SignalName) => {
    const refused: number[] = [];
    // The root last: while it runs, it is the subreaper of the rest.
    const ordered = [...live.filter(p => p.pid !== rootPid), ...live.filter(p => p.pid === rootPid)];
    for (const p of ordered) {
      const id = `${p.pid}:${p.start}`;
      if (signal === 'SIGTERM' && termed.has(id)) continue;
      termed.add(id);
      try {
        send(p.pid, signal);
      } catch (err: any) {
        // A root process, such as sudo itself, is one no session user may
        // signal either; it exits once the session it runs has.
        if (err.code === 'EPERM' && !handed[signal].has(id) && realUid(p.pid) !== 0) refused.push(p.pid);
      }
    }
    for (const pgid of pgids) {
      if (signal === 'SIGTERM' && termed.has(`group:${pgid}`)) continue;
      termed.add(`group:${pgid}`);
      try { send(-pgid, signal); } catch { /* gone, or not ours to signal */ }
    }
    if (refused.length && options.signalAs) {
      for (const pid of refused) handed[signal].add(`${pid}:${known.get(pid)}`);
      try {
        await options.signalAs(refused, signal);
      } catch (err: any) {
        console.error(`[runtime] Could not signal ${refused.join(', ')} as the session's user: ${err.message}`);
      }
    }
  };

  let live = walk();
  const found = new Set(live.map(p => p.pid));
  if (live.length) await signalAll(live, 'SIGTERM');
  for (;;) {
    live = walk();
    for (const p of live) found.add(p.pid);
    if (!live.length) return { confirmed: true, found: found.size, survivors: [], elapsedMs: Date.now() - started };
    const elapsed = Date.now() - started;
    if (elapsed >= confirmMs) {
      return { confirmed: false, found: found.size, survivors: live.map(p => p.pid), elapsedMs: elapsed };
    }
    // New processes found during the grace period get SIGTERM; after it,
    // every one still found gets SIGKILL, at every walk.
    await signalAll(live, elapsed >= options.graceMs ? 'SIGKILL' : 'SIGTERM');
    await sleep(POLL_MS);
  }
}
