'use strict';

// Chat Panel REQ-06: "Ending a session MUST kill its subprocess and every
// child". The chat launcher (launch) runs this, as library-chat, to end a
// session's processes:
//
//   node end-processes.js <session id> [<group>]   one session's processes
//   node end-processes.js --all                    every session's processes
//
// It matches a process by one of three tests, and by nothing else:
//
//   - its own environment, read from /proc/<pid>/environ, holds that
//     session's VERTAIR_CHAT_SESSION_ID, which the chat process gives the
//     launcher and every process the tool starts inherits;
//   - it is in the tool's process group, when a group is given;
//   - its parent is a process already matched, so it descends from one.
//
// So a child that starts a session or group of its own (`setsid cmd &`, a
// child spawned detached) is found while it keeps the inherited variable or
// stays in the descendant tree. A process that both clears or rewrites its
// environment (`env -i`) and leaves the tree (a parent that exits, so it is
// reparented to init) matches none of the three tests: it is not found, and this
// does not end it. `--all` ends every process that carries any session id:
// the chat process runs it on start, since no session survives a restart.
// When PM_AGENTS_CHAT_ROOT is set (a test), it ends only the processes that
// carry the same chat root.
//
// The processes are found through /proc, which shows this user its own
// processes' environments. Each gets SIGTERM, up to three seconds to exit,
// then SIGKILL, repeated until a search finds none, so a process started
// while they are ended is ended too. This process and its ancestors (the
// launcher, and sudo) are never ended.

const fs = require('node:fs');

const SESSION_ID = /^[0-9a-f-]+$/;
const GRACE_MS = 3000;
const ROUNDS = 50;

const [target, groupArg] = process.argv.slice(2);
const all = target === '--all';
if (!all && !SESSION_ID.test(target || '')) {
  process.stderr.write('usage: end-processes.js <session id> [<group>] | --all\n');
  process.exit(64);
}
const group = /^[1-9][0-9]*$/.test(groupArg || '') ? Number(groupArg) : null;
const root = process.env.PM_AGENTS_CHAT_ROOT;

const read = (file) => {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
};

// pid -> { ppid, pgrp } for every process that has not exited.
function processes() {
  const table = new Map();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name)) continue;
    const stat = read(`/proc/${name}/stat`);
    if (!stat) continue;
    // The command name, in parentheses, may hold spaces: the fields after it.
    const fields = stat.toString().slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'Z' || fields[0] === 'X') continue;
    table.set(Number(name), { ppid: Number(fields[1]), pgrp: Number(fields[2]) });
  }
  return table;
}

function carriesSession(pid) {
  const environ = read(`/proc/${pid}/environ`);
  if (!environ) return false;
  const entries = environ.toString().split('\0');
  if (all) {
    if (!entries.some((entry) => entry.startsWith('VERTAIR_CHAT_SESSION_ID='))) return false;
    return root === undefined || entries.includes(`PM_AGENTS_CHAT_ROOT=${root}`);
  }
  return entries.includes(`VERTAIR_CHAT_SESSION_ID=${target}`);
}

// The session's processes now living.
function sessionProcesses() {
  const table = processes();
  const spared = new Set();
  for (let pid = process.pid; pid > 1 && !spared.has(pid); pid = table.get(pid)?.ppid ?? 0) spared.add(pid);
  const found = new Set();
  for (const [pid, { pgrp }] of table) {
    if (!spared.has(pid) && ((group !== null && pgrp === group) || carriesSession(pid))) found.add(pid);
  }
  // And whatever descends from them.
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, { ppid }] of table) {
      if (!found.has(pid) && !spared.has(pid) && found.has(ppid)) {
        found.add(pid);
        grew = true;
      }
    }
  }
  return [...found];
}

function signal(pids, name) {
  for (const pid of pids) {
    try {
      process.kill(pid, name);
    } catch {
      // It has exited already, or is not this user's.
    }
  }
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

let found = sessionProcesses();
signal(found, 'SIGTERM');
const deadline = Date.now() + GRACE_MS;
while (found.length && Date.now() < deadline) {
  pause(100);
  found = sessionProcesses();
}
for (let round = 0; found.length && round < ROUNDS; round += 1) {
  signal(found, 'SIGKILL');
  pause(20);
  found = sessionProcesses();
}
if (found.length) {
  process.stderr.write(`end-processes: ${found.length} process(es) still running: ${found.join(' ')}\n`);
  process.exit(1);
}
