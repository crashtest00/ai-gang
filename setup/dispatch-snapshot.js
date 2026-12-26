'use strict';

/**
 * Per-dispatch agent-commons snapshot (V5.0 Agent Commons REQ-02, and its
 * Amendment 1: the snapshot carries the per-role definitions and the role
 * handbooks too, and no agent-facing path for one of them names the live mount).
 *
 * The commons is delivered by the read-only bind mount of `setup/` at
 * `/agent-docs`, so an operator's `git pull` stays the whole upgrade and there
 * is one copy on disk. What a session runs from is a copy of it taken at
 * dispatch time: the snapshot is the unit of atomicity and the unit of
 * versioning. A `git pull` landing between two tool invocations inside one
 * task therefore cannot change a tool under a running session, and every
 * session records which commons it ran.
 *
 * What is snapshotted is everything an agent *reads during its session*, not
 * only what is common to every agent (SNAPSHOT_ENTRIES below): `commons/`, the
 * modules in `modules/` with the instruction files their definitions name, and
 * the two role handbooks. The instruction files and handbooks are not common —
 * they are per-role — but a session reads them inside itself: ScrumMaster's
 * prompt carries each instruction file's *path*, so the session opens the
 * file, and the DevOps instruction file makes a mid-session read of
 * `DEVOPS_HANDBOOK_v1.md` mandatory. Left on the mount they were exactly the
 * hazard the snapshot exists to remove (V5.0 audit row 26, Amendment 1;
 * Agent Definitions REQ-09). What stays on the mount is what no agent reads as
 * an instruction: the two specifications, `JenkinsConfig.md`, the Jenkinsfile
 * template, `graphs/`, the binding's tables in `binding/`, `runtime/`
 * itself and its suffix module, and this module and the two tests beside it
 * (V5.0 audit row 89).
 *
 * The snapshot's `commons/skills/` holds the dispatch's effective skills and
 * no others when the caller names them (Agent Definitions REQ-06): each copied
 * from `commons/skills/` or from a module's `skills/`, before the version is
 * taken, so the version describes the skills the session reads and both
 * installers of the snapshot's skills install exactly that set.
 *
 * Layout of one dispatch, rooted at a directory this module mints
 * (`dispatch-XXXXXX` below; its full name also carries the process id and start
 * time of the runtime that owns it):
 *
 *   <root>/dispatch-XXXXXX/commons/               VERTAIR_COMMONS_DIR
 *   <root>/dispatch-XXXXXX/commons/tools/         first on the session's PATH
 *   <root>/dispatch-XXXXXX/modules/<module>/tools/ then each module's, on PATH
 *   <root>/dispatch-XXXXXX/commons/skills/        the effective skills
 *   <root>/dispatch-XXXXXX/session-skills/        those skills again, laid out for
 *                                                 the harness (runtime/launch.ts)
 *   <root>/dispatch-XXXXXX/modules/<module>/      the modules and their
 *                                                 instruction files
 *   <root>/dispatch-XXXXXX/DEVOPS_HANDBOOK_v1.md  the role handbooks
 *   <root>/dispatch-XXXXXX/DESKTOP_HANDBOOK_v1.md
 *   <root>/dispatch-XXXXXX/state/                 per-session state, beside it
 *   <root>/dispatch-XXXXXX/turn.json, turn.root   whose turn it is, for the
 *                                                 start-up sweep
 *
 * The dispatch directory is deliberately a *partial mirror of the mount*: each
 * snapshotted entry keeps the name it has under `/agent-docs`. That is what
 * makes the path rewrite one rule with no table — `/agent-docs/<entry>` becomes
 * `<dispatchDir>/<entry>` — for the prompt ScrumMaster rendered and for the
 * handbook path a definition names inside itself (see rewriteAgentPaths).
 * `state/` is the one directory in here that is not a mirror of anything; no
 * `state` entry exists under `/agent-docs`, so nothing rewrites onto it.
 *
 * `<root>` is under the OS temporary directory, never under `/workspace`:
 * `/workspace` is the project's git repository and holds no platform state.
 * Nothing writes into the snapshotted entries once the session starts — the
 * hash is the description of what the session ran, so it has to stay true for
 * the session's whole life. A tool that needs per-session state writes it in
 * the sibling `state/` directory, which the whole dispatch directory takes with
 * it when the session ends. `state/` is reachable from the environment without
 * a further variable: it is
 * `path.join(path.dirname(VERTAIR_COMMONS_DIR), 'state')`, and keeping
 * `VERTAIR_COMMONS_DIR` at `<dispatchDir>/commons` is what keeps that derivation
 * — the constructor's contract in `commons/tools/a2a-submit.js` — true.
 *
 * This module lives in `setup/` beside `runtime/`, the runtime that calls
 * it, and not in `setup/commons/` — it is not something an agent runs, and the
 * commons holds only what every agent shares. Keeping it out also keeps it out
 * of the hash it computes.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The mount every project container sees: docker-compose mounts `setup/` at
// `/agent-docs` read-only (`Docker Templates/docker-compose.template:28`,
// `scripts/init-project.sh:703`). When an environment arrives that the host
// cannot mount, this is the one value that changes.
//
// It must stay a plain tree of regular files and directories: it holds no
// symlink today, and a symlink here would quietly defeat the snapshot (V5.0
// audit row 33). `cpSync`'s `dereference: true` below does not reach an entry
// *under* the tree — at Node 22 a symlink is copied as a symlink either way,
// with its target rewritten to an absolute path back into the source — so a
// symlinked tool in the snapshot still resolves through `/agent-docs`, which is
// exactly the live mount a `git pull` changes under the running session. It is
// also invisible to `listFiles` below, whose `entry.isFile()` is false for a
// link, so the version stamp does not cover it and a dangling one is silently
// absent rather than an error. `dereference: true` stays because it is what
// makes a symlinked *source root* work; it is not a defence against this.
const MOUNT_SOURCE = '/agent-docs';

// The path prefix an agent is *given* for a mounted file — in ScrumMaster's
// prompt (the instruction files' paths, printed by `prompt.js`) and inside the
// instruction files themselves. It is the
// container-side constant the rewrite keys on, and it stays `/agent-docs` even
// when `source` below is a test directory: what is being rewritten is the text
// those two places already contain.
const MOUNT_PATH = '/agent-docs';

// The project's checkout as a text names it: `/workspace` where it is a whole
// path of its own or the start of one, so `/workspace/src` and `/workspace.`
// at the end of a sentence, and not `/workspaces`, `/workspace.bak`,
// `/var/jenkins_home/workspace`, `$HOME/workspace` or `<project>/workspace`.
const CHECKOUT_IN_TEXT = /(?<![\p{L}\p{N}_.~\-/})\]%@+]|<[^<>\s]*>)\/workspace(?![\p{L}\p{N}_\-~@+%]|\.[\p{L}\p{N}_])/gu;

// Whether a text names a path in the project's checkout.
function namesCheckout(text) {
  return text.search(CHECKOUT_IN_TEXT) !== -1;
}

// Everything an agent reads during its session, as top-level entries of the
// mount. Every one of them must be present: a dispatch that cannot carry one
// cannot make REQ-02's promise about it, and failing the dispatch loudly is
// better than a session reading a file that a `git pull` can change under it.
const SNAPSHOT_ENTRIES = ['commons', 'modules', 'DEVOPS_HANDBOOK_v1.md', 'DESKTOP_HANDBOOK_v1.md'];

// Outside the project's working tree by construction.
const SNAPSHOT_ROOT = path.join(os.tmpdir(), 'vertair-dispatch');

// A dispatch directory's name records the runtime process that owns it, by
// its process id and its start time together (Concurrent Sessions REQ-05).
// The owner is in the name because `mkdtemp` then creates the directory and
// its record in one step: a sweep in another process never sees a directory
// whose owner is not yet written. A name with no owner is one an earlier
// version made, and no live process owns it. `removing-` marks a directory a
// sweep has begun to remove.
const REMOVING = 'removing-';
const DISPATCH_NAME = /^(?:removing-)?dispatch-(?:(\d+)-(\d+)-)?[^-]+$/;

// A process's start time, field 22 of /proc/<pid>/stat, or null when no such
// process runs. With the process id it names one process for good, as
// setup/runtime/cancel.ts reads it.
function processStart(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return null;
  }
}

// Every regular file under `dir`, as slash-separated paths relative to `dir`,
// sorted, so the walk order is the same on every host.
function listFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listFiles(path.join(dir, entry.name), rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out.sort();
}

// Every directory under `dir`, in the same form and order as listFiles. Kept
// separate so listFiles stays "the files", which is what markExecutables and
// the hash's content loop both want.
function listDirectories(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    out.push(rel, ...listDirectories(path.join(dir, entry.name), rel));
  }
  return out.sort();
}

// The snapshotted entries' files and directories, as relative paths under the
// dispatch directory. Named entries rather than "everything under `dir`",
// because `state/` sits in the same directory and is the session's to write:
// it is not part of what the session *read*, so it is not hashed and not
// rewritten.
function snapshotFiles(dir, entries) {
  const out = [];
  for (const rel of entries) {
    const full = path.join(dir, rel);
    if (fs.statSync(full).isDirectory()) out.push(...listFiles(full, rel));
    else out.push(rel);
  }
  return out.sort();
}

function snapshotDirectories(dir, entries) {
  const out = [];
  for (const rel of entries) {
    const full = path.join(dir, rel);
    if (!fs.statSync(full).isDirectory()) continue;
    out.push(rel, ...listDirectories(full, rel));
  }
  return out.sort();
}

// SHA-256 over the snapshot's contents: every directory name, then for each
// file, in sorted relative-path order, the path and the SHA-256 of its bytes.
// Content-derived, so it needs no maintenance and cannot drift, and equal for
// two sessions that ran the same commons — which is what a session record has
// to be able to say. It covers every snapshotted entry, so it differs when an
// instruction file or a handbook differs and `VERTAIR_COMMONS_VERSION` describes
// everything the session read (Amendment 1). File modes are deliberately
// outside the hash: `markExecutables` below sets them from the content itself,
// so they add nothing and a source tree that lost its executable bits still
// hashes to the same value.
//
// The directory names are in it because a directory can be observable while
// holding no file: an empty `skills/` and an absent `skills/` are two
// different commons, and a stamp that could not tell them apart would say that
// two sessions read the same one (V5.0 audit row 32). The two section labels keep a
// directory's name from ever colliding with a file's.
//
// Exported for one skill's version (Agent Definitions REQ-07): for a skill at
// `<dir>/<name>`, `hashSnapshot(dir, [name])`.
function hashSnapshot(dir, entries) {
  const digest = crypto.createHash('sha256');
  digest.update('directories\n', 'utf8');
  for (const rel of snapshotDirectories(dir, entries)) {
    digest.update(rel, 'utf8');
    digest.update('\n');
  }
  digest.update('files\n', 'utf8');
  for (const rel of snapshotFiles(dir, entries)) {
    digest.update(rel, 'utf8');
    digest.update('\0');
    digest.update(crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex'), 'utf8');
    digest.update('\n');
  }
  return digest.digest('hex');
}

// Mark every copied tool executable, so a tool on PATH is invoked by name and
// its shebang runs it — no `node` and no path. A file that starts with `#!`
// says it is meant to be executed; the shared modules a tool requires do not,
// and are left alone. Only the commons' tools and each module's `tools/`
// directory hold executables: an instruction file and a handbook are read,
// never run.
function markExecutables(dir) {
  const marked = [];
  for (const rel of listFiles(dir)) {
    const file = path.join(dir, rel);
    const head = Buffer.alloc(2);
    const fd = fs.openSync(file, 'r');
    let read = 0;
    try {
      read = fs.readSync(fd, head, 0, 2, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (read === 2 && head[0] === 0x23 && head[1] === 0x21) {
      fs.chmodSync(file, 0o755);
      marked.push(rel);
    }
  }
  return marked;
}

// Each snapshotted module's `tools/` directory, in module-name order: the
// directories of the script tools a module declares (a module is a directory
// holding a package.json). A module with no `tools/` directory adds none.
function moduleToolsDirs(dispatchDir) {
  const modulesDir = path.join(dispatchDir, 'modules');
  if (!fs.existsSync(modulesDir)) return [];
  return fs.readdirSync(modulesDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
    .map(name => path.join(modulesDir, name))
    .filter(dir => fs.existsSync(path.join(dir, 'package.json')))
    .map(dir => path.join(dir, 'tools'))
    .filter(dir => fs.existsSync(dir) && fs.statSync(dir).isDirectory());
}

/**
 * Point a mount path at this session's own snapshot: every `/agent-docs/<entry>`
 * for a snapshotted entry becomes `<dispatchDir>/<entry>`.
 *
 * This is REQ-02's "every path an agent is given for one of them resolves
 * inside that session's own snapshot rather than the live mount", applied to
 * the two places such a path reaches an agent:
 *
 *   - the dispatch prompt, whose `## ROLE` section names the agent's
 *     instruction files under `/agent-docs/modules/`, so the runtime
 *     rewrites the prompt it received before spawning the session (the
 *     mechanism REQ-02 names);
 *   - the snapshotted documents themselves, because an instruction file names
 *     the handbook it makes mandatory by absolute mount path (the DevOps
 *     Agent's).
 *
 * A path under an entry that is *not* snapshotted is left alone, because the
 * mount is still where it lives and still where it should be read from: the two
 * specifications, `JenkinsConfig.md`, the Jenkinsfile template, `graphs/` and
 * `runtime/` (§4). So is a bare `/agent-docs` with no entry after it: it
 * names the mount as a directory, which still exists, is still read-only, and
 * still holds those files.
 *
 * Substitution is by split/join rather than String.replace, which would eat a
 * `$$` in the replacement — a temporary directory name can hold any character
 * `mkdtemp` produces.
 *
 * A writer's snapshot also names its working tree, `snapshot.tree`, which then
 * takes the place of the project's checkout in the same two places (Writer
 * Working Trees REQ-08). A verifier's names none, and its text keeps the
 * checkout's path.
 */
function rewriteAgentPaths(text, snapshot) {
  let out = snapshot.tree ? text.replace(CHECKOUT_IN_TEXT, () => snapshot.tree) : text;
  for (const entry of snapshot.entries) {
    out = out.split(`${MOUNT_PATH}/${entry}`).join(path.join(snapshot.dispatchDir, entry));
  }
  return out;
}

// Rewrite the mount paths inside the snapshotted documents. Markdown only:
// those are the files an agent is given as instructions, and they are where an
// instruction to read another snapshotted file lives. A comment in a tool's
// source is not a path an agent is given, and one of them
// (`commons/tools/gateway-publish.js`) documents Jenkins' own invocation, which
// REQ-04 keeps on the mount on purpose.
//
// Runs after the hash is taken, and that order is deliberate: what it
// substitutes in is this dispatch's own directory name, which `mkdtemp` makes
// different every time. Hashing afterwards would give two dispatches of an
// identical mount two different stamps and destroy the one thing the stamp is
// for — saying that two sessions ran the same commons. The stamp therefore
// describes the mount content the session read; the rewrite carries no
// information it could describe.
function rewriteSnapshottedDocs(snapshot) {
  const rewritten = [];
  for (const rel of snapshotFiles(snapshot.dispatchDir, snapshot.entries)) {
    if (!rel.endsWith('.md')) continue;
    const file = path.join(snapshot.dispatchDir, rel);
    const before = fs.readFileSync(file, 'utf8');
    const after = rewriteAgentPaths(before, snapshot);
    if (after === before) continue;
    fs.writeFileSync(file, after);
    rewritten.push(rel);
  }
  return rewritten;
}

// Replace the snapshot's `commons/skills/` with exactly the named skills, in
// the snapshot's own copies: each from `commons/skills/<name>` or from
// `modules/<module>/skills/<name>`. A skill is a directory holding a SKILL.md,
// and a module is a directory holding a package.json: the rules ScrumMaster's
// approved set applies. A name found in neither, or in two of those
// directories, fails the dispatch, naming the skill (and both paths):
// ScrumMaster refuses such a task before it is sent (Agent Definitions
// REQ-06), so reaching this is a dispatch the runtime cannot run as named.
function keepEffectiveSkills(dispatchDir, skills) {
  const commonsSkills = path.join(dispatchDir, 'commons', 'skills');
  const holders = [commonsSkills];
  const modulesDir = path.join(dispatchDir, 'modules');
  if (fs.existsSync(modulesDir)) {
    for (const entry of fs.readdirSync(modulesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      if (!fs.existsSync(path.join(modulesDir, entry.name, 'package.json'))) continue;
      holders.push(path.join(modulesDir, entry.name, 'skills'));
    }
  }
  const found = [];
  for (const name of new Set(skills)) {
    const at = holders.map(dir => path.join(dir, name)).filter(dir => fs.existsSync(path.join(dir, 'SKILL.md')));
    if (at.length === 0) throw new Error(`the skill "${name}" is in no skills directory of the snapshot`);
    if (at.length > 1) {
      throw new Error(`the skill "${name}" is in two skills directories: ${at.map(dir => path.relative(dispatchDir, dir)).join(' and ')}`);
    }
    found.push([name, at[0]]);
  }
  const kept = path.join(dispatchDir, 'effective-skills');
  fs.mkdirSync(kept);
  for (const [name, from] of found) fs.cpSync(from, path.join(kept, name), { recursive: true });
  fs.rmSync(commonsSkills, { recursive: true, force: true });
  fs.renameSync(kept, commonsSkills);
}

/**
 * Take one dispatch's snapshot. Returns the paths the caller needs plus the
 * version stamp. Every dispatch gets its own directory — `mkdtemp` is what
 * guarantees two dispatches in one container cannot share one — and the
 * directory's name records this process as its owner.
 *
 * `skills`, when given, is the dispatch's effective skills: the snapshot's
 * `commons/skills/` then holds those and no others (keepEffectiveSkills).
 * Without it the commons' skills are copied as they are.
 *
 * `tree`, when given, is the writer's working tree, which the snapshot's
 * documents then name in place of the checkout (rewriteAgentPaths).
 */
function createSnapshot({ source = MOUNT_SOURCE, root = SNAPSHOT_ROOT, entries = SNAPSHOT_ENTRIES, skills, tree } = {}) {
  fs.mkdirSync(root, { recursive: true });
  const dispatchDir = fs.mkdtempSync(path.join(root, `dispatch-${process.pid}-${processStart(process.pid)}-`));
  // `mkdtemp` has already minted the directory, so everything after it runs
  // under this guard: a copy that throws — an absent mount, ENOSPC, a dangling
  // symlink — used to leave the whole directory behind, once per attempt and so
  // three times per task at the old consumer loop's retry limit. The runtime's own
  // guarded `removeSnapshot` cannot reach it, because there is no snapshot to
  // pass it: this call never returned (V5.0 audit row 27).
  try {
    // An absent or unreadable mount fails here, and an incomplete one fails on
    // the next line: either way the dispatch reports commons_snapshot_failed
    // rather than running a session whose instructions can change under it.
    const present = new Set(fs.readdirSync(source));
    const missing = entries.filter(entry => !present.has(entry));
    if (missing.length) {
      throw Object.assign(
        new Error(`ENOENT: the mount ${source} is missing ${missing.join(', ')}`),
        { code: 'ENOENT' }
      );
    }

    const commonsDir = path.join(dispatchDir, 'commons');
    const stateDir = path.join(dispatchDir, 'state');
    for (const entry of entries) {
      fs.cpSync(path.join(source, entry), path.join(dispatchDir, entry), { recursive: true, dereference: true });
    }
    if (skills) keepEffectiveSkills(dispatchDir, skills);
    fs.mkdirSync(stateDir, { recursive: true });
    const executables = markExecutables(commonsDir);
    const moduleTools = moduleToolsDirs(dispatchDir);
    for (const dir of moduleTools) {
      for (const rel of markExecutables(dir)) executables.push(path.relative(dispatchDir, path.join(dir, rel)));
    }
    const snapshot = {
      dispatchDir,
      commonsDir,
      toolsDir: path.join(commonsDir, 'tools'),
      moduleToolsDirs: moduleTools,
      stateDir,
      entries: [...entries],
      executables,
      version: hashSnapshot(dispatchDir, entries),
      tree,
    };
    snapshot.rewritten = rewriteSnapshottedDocs(snapshot);
    return snapshot;
  } catch (err) {
    fs.rmSync(dispatchDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * The commons half of the session's environment: the snapshot's tools first on
 * PATH, then each module's `tools/` directory from the snapshot (a module's
 * script tools, Quality Engineer REQ-05 and Archivist REQ-04), the snapshot
 * directory, and the version stamp.
 *
 * Three values, and no fourth for the instruction files and handbooks: their paths
 * reach the session in its prompt and in the documents themselves, already
 * rewritten, and REQ-03's acceptance counts the session's variables at seven.
 */
function sessionEnv(snapshot, basePath = process.env.PATH) {
  return {
    PATH: [snapshot.toolsDir, ...(snapshot.moduleToolsDirs || []), ...(basePath ? [basePath] : [])].join(':'),
    VERTAIR_COMMONS_DIR: snapshot.commonsDir,
    VERTAIR_COMMONS_VERSION: snapshot.version,
  };
}

// The session has ended: the snapshot and any per-session state beside it go
// with it.
function removeSnapshot(snapshot) {
  fs.rmSync(snapshot.dispatchDir, { recursive: true, force: true });
}

/**
 * Record, before the turn starts, whose it is: the agent, the thread, the
 * step's output file and `user`, the user its session runs as when that is not
 * the runtime's own. Returns the file the turn's root process writes its own
 * process id, start time and process session to as it starts
 * (setup/runtime/turn.ts), so no root runs without its record. Both files sit
 * beside the snapshotted entries, outside the content hash.
 */
function recordTurn(snapshot, { agentId, threadId, outputFile, user }) {
  fs.writeFileSync(path.join(snapshot.dispatchDir, 'turn.json'), `${JSON.stringify({ agentId, threadId, outputFile, user })}\n`);
  return path.join(snapshot.dispatchDir, 'turn.root');
}

// The turn a dispatch directory records: `root` is null until the turn's root
// process has started.
function readTurn(dispatchDir) {
  const read = name => {
    try { return fs.readFileSync(path.join(dispatchDir, name), 'utf8'); } catch { return ''; }
  };
  let turn = {};
  try { turn = JSON.parse(read('turn.json')); } catch { /* no turn was prepared, or its write was cut short */ }
  const root = /^(\d+) (\d+) (\d+)\n/.exec(read('turn.root'));
  return { ...turn, root: root && { pid: Number(root[1]), start: root[2], sessionId: Number(root[3]) } };
}

/**
 * Remove every dispatch directory in `<root>` that no live process uses.
 *
 * A runtime that is killed rather than shut down never reaches
 * `removeSnapshot`, and pm2 restarts it — so its snapshot, a full copy of the
 * commons, would sit in the container's temporary directory for the container's
 * life, one per kill (V5.0 audit row 27). The runtime calls this once, before
 * its first consumer starts. For each directory (Concurrent Sessions REQ-05):
 *
 *   - its owner, the runtime its name records, is alive: it is left alone,
 *     whether its session is running or it is still being filled;
 *   - its owner is gone: `endTurn({ dispatchDir, agentId, threadId, user, root })`
 *     ends what is left of its turn, which can outlive its runtime, and
 *     answers `{ confirmed, survivors }`. The directory is removed once that
 *     end is confirmed, and is otherwise left and reported in `kept`.
 *
 * Between a runtime's death and its turn's root writing `turn.root`, the turn
 * is starting but looks as if it never did. So the directory is renamed
 * before it is removed, and its record read again: a root that writes its
 * record after the rename finds the directory gone and does not start the
 * harness, and one that wrote it before is seen by the second reading.
 */
async function pruneSnapshotRoot(endTurn, root = SNAPSHOT_ROOT) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return { removed: [], kept: [] };
    throw err;
  }
  const removed = [];
  const kept = [];
  const sweep = async name => {
    const [, pid, start] = DISPATCH_NAME.exec(name);
    if (pid && processStart(pid) === start) return;
    let dispatchDir = path.join(root, name);
    // The path the turn was started with, which its processes still carry when
    // an earlier sweep renamed the directory and got no further.
    const startedIn = path.join(root, name.startsWith(REMOVING) ? name.slice(REMOVING.length) : name);
    let turn = readTurn(dispatchDir);
    let end = await endTurn({ dispatchDir: startedIn, ...turn });
    if (end.confirmed && !name.startsWith(REMOVING)) {
      const removing = path.join(root, `${REMOVING}${name}`);
      fs.renameSync(dispatchDir, removing);
      const recorded = turn.root;
      turn = readTurn(removing);
      if (turn.root && !recorded) end = await endTurn({ dispatchDir: startedIn, ...turn });
      dispatchDir = removing;
    }
    if (!end.confirmed) {
      kept.push({ name, threadId: turn.threadId, survivors: end.survivors });
      return;
    }
    fs.rmSync(dispatchDir, { recursive: true, force: true });
    removed.push(name);
  };
  await Promise.all(entries.filter(entry => entry.isDirectory() && DISPATCH_NAME.test(entry.name)).map(async ({ name }) => {
    try {
      await sweep(name);
    } catch (err) {
      // One directory's error leaves the others' sweep alone.
      kept.push({ name, error: err.message });
    }
  }));
  return { removed: removed.sort(), kept: kept.sort((a, b) => a.name.localeCompare(b.name)) };
}

module.exports = {
  createSnapshot,
  sessionEnv,
  rewriteAgentPaths,
  removeSnapshot,
  recordTurn,
  processStart,
  pruneSnapshotRoot,
  hashSnapshot,
  namesCheckout,
};
