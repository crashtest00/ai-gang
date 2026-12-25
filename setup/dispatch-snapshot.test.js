'use strict';

/**
 * Tests for the per-dispatch snapshot (V5.0 Agent Commons REQ-02 and its
 * Amendment 1).
 *
 * These cover the snapshot's own mechanics against real directories: the copy,
 * the executable bits, the content hash, the session environment, the owner
 * and turn records and the cleanup — and, for Amendment 1, that the copy reaches the
 * per-role definitions and the two role handbooks, that a change to one of them
 * moves the stamp, that a running snapshot is unaffected by a change to the
 * mount, and that no path the session is given for one of them still names
 * `/agent-docs`. They do not stand in for REQ-02's acceptance, which is about
 * what a session started by the runtime sees and is proved against a running
 * project container.
 *
 * Run through setup/commons/tools/test.sh, which runs this file alongside the
 * artifact helper's tests under the shared suite lock.
 */

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createSnapshot,
  sessionEnv,
  rewriteAgentPaths,
  removeSnapshot,
  recordTurn,
  processStart,
  pruneSnapshotRoot,
  hashSnapshot,
} = require('./dispatch-snapshot');

// Where the core module's instruction files sit under the mount: what a
// session reads in place of a role file (Agent Definitions REQ-09).
const DEVOPS = 'modules/core/instructions/devops-agent.md';
const BACKEND = 'modules/core/instructions/backend-agent.md';

// A stand-in for the whole /agent-docs mount, shaped like the real one: the
// commons (a tools/ directory with one shebang tool and one plain module it
// requires, and a skills/ directory with one skill), a module with two
// instruction files and one skill of its own, the two role handbooks — and the
// entries that stay on the
// mount because no agent reads them as an instruction, which is what lets these
// tests assert the snapshot does *not* carry them.
// Every temporary directory these tests mint, removed when the file is done —
// they are real directories under the OS temp dir, not a mocked filesystem.
const scratch = [];
after(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

// The mount-only entries: on the real mount these are the two specifications,
// JenkinsConfig.md, the Jenkinsfile template, graphs/ and the runtime.
const MOUNT_ONLY = {
  'SCRUMMASTER_SPEC_v1.md': '# ScrumMaster spec\n\n`/agent-docs/modules/{module}/{instruction-file}.md`\n',
  'JIRA_SPEC_v1.md': '# Jira spec\n',
  'JenkinsConfig.md': '# Jenkins config log\n',
  'Jenkinsfile.template': 'pipeline { }\n',
  'graphs/migration-status.md': `- see \`/agent-docs/${DEVOPS}\`\n`,
  'binding/tables.json': '{"tools": {}, "models": {}}\n',
  'runtime/main.ts': '// the runtime\n',
};

// The handbook line the DevOps instruction file really carries, and the bare mount
// mention its Working Environment list really carries — the first must be
// rewritten onto the snapshot, the second must not (see the tests below).
const DEVOPS_DEFINITION = [
  '# DevOps Agent',
  '',
  '## Working Environment',
  '- Access to shared agent definitions and reference docs at `/agent-docs`',
  '',
  '**Always check the handbook before acting.** The handbook at',
  '`/agent-docs/DEVOPS_HANDBOOK_v1.md` is the source of truth.',
  '',
].join('\n');

function makeMount(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-docs-src-'));
  scratch.push(dir);
  const contents = {
    'commons/tools/gateway-publish.js': '#!/usr/bin/env node\nconsole.log("published");\n',
    'commons/tools/envelope.js': "'use strict';\nmodule.exports = {};\n",
    'commons/skills/a2a-submit/SKILL.md': '---\nname: a2a-submit\n---\nbody\n',
    'modules/core/package.json': '{"name": "core"}\n',
    'modules/core/skills/requirements-first/SKILL.md': '---\nname: requirements-first\n---\nbody\n',
    [DEVOPS]: DEVOPS_DEFINITION,
    [BACKEND]: '# Backend Agent\n\n- `/agent-docs` — reference docs (read-only)\n',
    'DEVOPS_HANDBOOK_v1.md': '# DevOps handbook\n\nHow this system is built.\n',
    'DESKTOP_HANDBOOK_v1.md': '# Desktop handbook\n',
    ...MOUNT_ONLY,
    ...files,
  };
  for (const [rel, body] of Object.entries(contents)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, { mode: 0o644 });
  }
  return dir;
}

function makeRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-root-'));
  scratch.push(dir);
  return dir;
}

test('the snapshot is a full copy of the commons, tools and skills alike', () => {
  const source = makeMount();
  const root = makeRoot();
  const snapshot = createSnapshot({ source, root });

  assert.strictEqual(
    fs.readFileSync(path.join(snapshot.toolsDir, 'gateway-publish.js'), 'utf8'),
    fs.readFileSync(path.join(source, 'commons/tools/gateway-publish.js'), 'utf8')
  );
  assert.ok(fs.existsSync(path.join(snapshot.commonsDir, 'skills/a2a-submit/SKILL.md')));
  assert.strictEqual(snapshot.toolsDir, path.join(snapshot.commonsDir, 'tools'));
});

test('the comment-threads skill is in the snapshot with the same bytes and a name that parses', () => {
  const skill = fs.readFileSync(path.join(__dirname, 'commons/skills/comment-threads/SKILL.md'), 'utf8');
  const source = makeMount({ 'commons/skills/comment-threads/SKILL.md': skill });
  const snapshot = createSnapshot({ source, root: makeRoot() });

  const copied = path.join(snapshot.commonsDir, 'skills/comment-threads/SKILL.md');
  assert.strictEqual(fs.readFileSync(copied, 'utf8'), skill);
  const frontMatter = /^---\n([\s\S]*?)\n---\n/.exec(skill);
  assert.ok(frontMatter, 'the skill opens with front matter');
  assert.strictEqual(/^name: (.+)$/m.exec(frontMatter[1])[1], 'comment-threads');
  assert.ok(/^description: .+$/m.test(frontMatter[1]));
});

test('the snapshot directory is outside the project working tree', () => {
  const source = makeMount();
  // Default root, which is the value the runtime uses in the container.
  const snapshot = createSnapshot({ source });
  try {
    assert.ok(!snapshot.dispatchDir.startsWith('/workspace'), snapshot.dispatchDir);
    assert.ok(snapshot.dispatchDir.startsWith(os.tmpdir()), snapshot.dispatchDir);
  } finally {
    removeSnapshot(snapshot);
  }
});

test('a copied file with a shebang is executable and a plain module is not', () => {
  const source = makeMount();
  const snapshot = createSnapshot({ source, root: makeRoot() });

  const toolMode = fs.statSync(path.join(snapshot.toolsDir, 'gateway-publish.js')).mode & 0o777;
  const moduleMode = fs.statSync(path.join(snapshot.toolsDir, 'envelope.js')).mode & 0o777;
  assert.ok(toolMode & 0o111, `expected executable, got ${toolMode.toString(8)}`);
  assert.strictEqual(moduleMode & 0o111, 0, `expected non-executable, got ${moduleMode.toString(8)}`);
  assert.deepStrictEqual(snapshot.executables, ['tools/gateway-publish.js']);
});

test('the version is a sha256 hex digest and is equal for two snapshots of the same commons', () => {
  const source = makeMount();
  const first = createSnapshot({ source, root: makeRoot() });
  const second = createSnapshot({ source, root: makeRoot() });

  assert.match(first.version, /^[0-9a-f]{64}$/);
  assert.strictEqual(first.version, second.version);
});

test('changing a file in the commons changes the next snapshot version', () => {
  const source = makeMount();
  const before = createSnapshot({ source, root: makeRoot() });

  fs.writeFileSync(path.join(source, 'commons/skills/a2a-submit/SKILL.md'), '---\nname: a2a-submit\n---\nchanged\n');
  const after = createSnapshot({ source, root: makeRoot() });

  assert.notStrictEqual(after.version, before.version);
});

test('the version covers file paths, not only contents', () => {
  const a = makeMount({ 'commons/tools/one.js': "'use strict';\n" });
  const b = makeMount({ 'commons/tools/two.js': "'use strict';\n" });

  const first = createSnapshot({ source: a, root: makeRoot() });
  const second = createSnapshot({ source: b, root: makeRoot() });

  assert.notStrictEqual(first.version, second.version);
});

test('an empty directory and an absent one stamp differently', () => {
  // The two are different commons, so a stamp that could not tell them apart
  // would say that two sessions read the same one.
  const withEmpty = makeMount();
  fs.rmSync(path.join(withEmpty, 'commons/skills/a2a-submit'), { recursive: true });
  const without = makeMount();
  fs.rmSync(path.join(without, 'commons/skills'), { recursive: true });

  const empty = createSnapshot({ source: withEmpty, root: makeRoot() });
  const absent = createSnapshot({ source: without, root: makeRoot() });

  assert.deepStrictEqual(fs.readdirSync(path.join(empty.commonsDir, 'skills')), [],
    'the first snapshot has an empty skills directory');
  assert.ok(!fs.existsSync(path.join(absent.commonsDir, 'skills')),
    'the second has none at all');
  assert.notStrictEqual(empty.version, absent.version);
});

test('the version ignores file modes, so a source tree without executable bits still stamps the same', () => {
  const source = makeMount();
  const bare = createSnapshot({ source, root: makeRoot() });

  fs.chmodSync(path.join(source, 'commons/tools/gateway-publish.js'), 0o755);
  fs.chmodSync(path.join(source, 'commons/tools/envelope.js'), 0o600);
  const remoded = createSnapshot({ source, root: makeRoot() });

  assert.strictEqual(remoded.version, bare.version);
});

test('a running snapshot is unaffected by a later change to the commons', () => {
  const source = makeMount();
  const snapshot = createSnapshot({ source, root: makeRoot() });
  const asDispatched = fs.readFileSync(path.join(snapshot.toolsDir, 'gateway-publish.js'), 'utf8');
  const stampedVersion = snapshot.version;

  fs.writeFileSync(path.join(source, 'commons/tools/gateway-publish.js'), '#!/usr/bin/env node\nconsole.log("changed");\n');

  assert.strictEqual(fs.readFileSync(path.join(snapshot.toolsDir, 'gateway-publish.js'), 'utf8'), asDispatched);
  assert.strictEqual(snapshot.version, stampedVersion);
});

test('two successive dispatches get different directories and neither reads the other', () => {
  const source = makeMount();
  const root = makeRoot();
  const first = createSnapshot({ source, root });
  const second = createSnapshot({ source, root });

  assert.notStrictEqual(first.dispatchDir, second.dispatchDir);
  assert.notStrictEqual(first.commonsDir, second.commonsDir);
  assert.notStrictEqual(first.stateDir, second.stateDir);

  // Per-session state one dispatch wrote is not visible to the next.
  fs.writeFileSync(path.join(first.stateDir, 'chain.json'), '{"LAST":"m-1"}');
  assert.deepStrictEqual(fs.readdirSync(second.stateDir), []);

  // And removing the first leaves the second intact.
  removeSnapshot(first);
  assert.ok(!fs.existsSync(first.dispatchDir));
  assert.ok(fs.existsSync(path.join(second.toolsDir, 'gateway-publish.js')));
});

test('per-session state sits beside the snapshot, is writable, and is derivable from VERTAIR_COMMONS_DIR', () => {
  const source = makeMount();
  const snapshot = createSnapshot({ source, root: makeRoot() });
  const env = sessionEnv(snapshot, '/usr/bin');

  const derived = path.join(path.dirname(env.VERTAIR_COMMONS_DIR), 'state');
  assert.strictEqual(derived, snapshot.stateDir);
  assert.ok(fs.statSync(snapshot.stateDir).isDirectory());
  fs.writeFileSync(path.join(snapshot.stateDir, 'chain.json'), '{}');
  assert.ok(fs.existsSync(path.join(snapshot.stateDir, 'chain.json')));
  // Beside, not inside.
  assert.ok(!snapshot.stateDir.startsWith(snapshot.commonsDir + path.sep));
});

test('the session environment puts the snapshot tools first on PATH and stamps the version', () => {
  const source = makeMount();
  const snapshot = createSnapshot({ source, root: makeRoot() });
  const env = sessionEnv(snapshot, '/usr/local/bin:/usr/bin');

  assert.strictEqual(env.PATH, `${snapshot.toolsDir}:/usr/local/bin:/usr/bin`);
  assert.strictEqual(env.PATH.split(':')[0], snapshot.toolsDir);
  assert.strictEqual(env.VERTAIR_COMMONS_DIR, snapshot.commonsDir);
  assert.strictEqual(env.VERTAIR_COMMONS_VERSION, snapshot.version);
});

test('removing the snapshot removes the snapshot and the state beside it', () => {
  const source = makeMount();
  const snapshot = createSnapshot({ source, root: makeRoot() });
  fs.writeFileSync(path.join(snapshot.stateDir, 'chain.json'), '{}');

  removeSnapshot(snapshot);

  assert.ok(!fs.existsSync(snapshot.dispatchDir));
  assert.ok(!fs.existsSync(snapshot.commonsDir));
  assert.ok(!fs.existsSync(snapshot.stateDir));
  // Everything the dispatch created, which now includes the definitions and
  // the handbooks it carried.
  assert.ok(!fs.existsSync(path.join(snapshot.dispatchDir, DEVOPS)));
  assert.ok(!fs.existsSync(path.join(snapshot.dispatchDir, 'DEVOPS_HANDBOOK_v1.md')));
  assert.ok(!fs.existsSync(path.join(snapshot.dispatchDir, 'DESKTOP_HANDBOOK_v1.md')));
  // The mount it was copied from is untouched.
  assert.ok(fs.existsSync(path.join(source, 'commons/tools/gateway-publish.js')));
  assert.ok(fs.existsSync(path.join(source, DEVOPS)));
  assert.ok(fs.existsSync(path.join(source, 'DEVOPS_HANDBOOK_v1.md')));
});

// ---------------------------------------------------------------------------
// Row 27 — neither cleanup path leaks a copy of the commons
// ---------------------------------------------------------------------------

test('a failed copy leaves no dispatch directory behind', () => {
  // mkdtemp mints the directory before cpSync runs, and the runtime's guarded
  // removeSnapshot cannot reach it: createSnapshot never returned a snapshot to
  // pass. A failed copy used to mean a full copy, or an empty shell, left in the
  // container's temporary directory.
  const root = makeRoot();
  assert.throws(() => createSnapshot({ source: path.join(root, 'no-such-commons'), root }), /ENOENT/);
  assert.deepStrictEqual(fs.readdirSync(root), [], 'nothing was left in the snapshot root');
});

// ---------------------------------------------------------------------------
// Row 33 — why the commons must hold no symlink
// ---------------------------------------------------------------------------

test('a symlink in the commons survives the copy as a symlink into the mount, and the version does not cover it', () => {
  // `dereference: true` does not reach an entry under the tree: at Node 22 the
  // link is copied as a link, its target rewritten to an absolute path back
  // into the source. So a symlinked tool in the snapshot still resolves through
  // the live /agent-docs mount — the one thing the snapshot exists to stop —
  // and listFiles' `entry.isFile()`, false for a link, keeps it out of the
  // stamp. This test is what a Node upgrade that changes either behaviour
  // trips, so the comment on COMMONS_SOURCE stays true.
  const source = makeMount({ 'commons/tools/target.js': "'use strict';\nmodule.exports = 1;\n" });
  fs.symlinkSync('target.js', path.join(source, 'commons', 'tools', 'linked.js'));

  const snapshot = createSnapshot({ source, root: makeRoot() });
  const copied = path.join(snapshot.toolsDir, 'linked.js');

  assert.ok(fs.lstatSync(copied).isSymbolicLink(), 'the copy is still a symlink, not a regular file');
  assert.strictEqual(fs.readlinkSync(copied), path.join(source, 'commons', 'tools', 'target.js'),
    'and it points back into the source tree, which in the container is the live mount');

  // Changing what the link resolves to changes nothing about the stamp.
  const before = snapshot.version;
  fs.writeFileSync(path.join(source, 'commons', 'tools', 'target.js'), "'use strict';\nmodule.exports = 2;\n");
  const after = createSnapshot({ source, root: makeRoot() });
  assert.notStrictEqual(after.version, before,
    'the target is itself a regular file in the commons, so its own content is stamped');
  assert.strictEqual(fs.readFileSync(copied, 'utf8'), "'use strict';\nmodule.exports = 2;\n",
    'while the already-taken snapshot now reads the changed file through the link');
});

test('a dangling symlink is invisible to the stamp rather than an error', () => {
  const source = makeMount();
  fs.symlinkSync(path.join(source, 'commons', 'tools', 'gone.js'), path.join(source, 'commons', 'tools', 'dangling.js'));
  const withLink = createSnapshot({ source, root: makeRoot() });

  fs.rmSync(path.join(source, 'commons', 'tools', 'dangling.js'));
  const without = createSnapshot({ source, root: makeRoot() });

  assert.strictEqual(withLink.version, without.version,
    'the stamp cannot tell a commons with a dangling link from one without it');
  assert.ok(!withLink.executables.includes('tools/dangling.js'));
});

// ---------------------------------------------------------------------------
// Concurrent Sessions REQ-05 — a sweep leaves a live runtime's directories and
// ends what a dead one left. Whose processes are ended, and how, is
// setup/runtime/turn.ts's; the runtime's own tests run the two together
// (setup/runtime/test/cancel.test.js).
// ---------------------------------------------------------------------------

const confirmed = async () => ({ confirmed: true, survivors: [] });

// Renames a dispatch directory to the name a runtime that is gone gave it:
// this process's id, with a start time that is not this process's.
function orphan(snapshot, as = `dispatch-${process.pid}-1-abcdef`) {
  const dir = path.join(path.dirname(snapshot.dispatchDir), as);
  fs.renameSync(snapshot.dispatchDir, dir);
  return dir;
}

test('REQ-05: pruneSnapshotRoot removes the directories of a runtime that is gone, and one an earlier version named, and reports them', async () => {
  const source = makeMount();
  const root = makeRoot();
  const gone = orphan(createSnapshot({ source, root }));
  const unnamed = orphan(createSnapshot({ source, root }), 'dispatch-Ab12Cd');
  const halfRemoved = orphan(createSnapshot({ source, root }), 'removing-dispatch-Ef34Gh');
  // Something in the root that is not a dispatch directory is not ours to
  // delete.
  fs.writeFileSync(path.join(root, 'unrelated.txt'), 'x');

  const { removed, kept } = await pruneSnapshotRoot(confirmed, root);

  assert.deepStrictEqual(removed, [gone, unnamed, halfRemoved].map(dir => path.basename(dir)).sort());
  assert.deepStrictEqual(kept, []);
  assert.deepStrictEqual(fs.readdirSync(root), ['unrelated.txt']);
  // The mounted commons it copied from is untouched.
  assert.ok(fs.existsSync(path.join(source, 'commons/tools/gateway-publish.js')));
});

test('REQ-05: a directory names its live owner from the moment it exists, so a sweep leaves one that is still being filled', async () => {
  const root = makeRoot();
  const { cpSync } = fs;
  let sweep;
  fs.cpSync = (...args) => {
    // The first copy into the new directory: nothing is in it yet.
    if (!sweep) {
      const [name] = fs.readdirSync(root);
      assert.ok(name.startsWith(`dispatch-${process.pid}-${processStart(process.pid)}-`), name);
      sweep = pruneSnapshotRoot(async () => { throw new Error('a live runtime\'s directory was taken'); }, root);
    }
    return cpSync(...args);
  };
  let snapshot;
  try { snapshot = createSnapshot({ source: makeMount(), root }); } finally { fs.cpSync = cpSync; }
  assert.deepStrictEqual(await sweep, { removed: [], kept: [] });
  assert.ok(fs.existsSync(snapshot.commonsDir));
});

test('REQ-05: the turn\'s record is handed to the sweep, and is no part of the version stamp', async () => {
  const root = makeRoot();
  const source = makeMount();
  const snapshot = createSnapshot({ source, root });
  const rootFile = recordTurn(snapshot, { agentId: 'backend-agent', threadId: 'HW-1', outputFile: '/x/1.log' });
  fs.writeFileSync(rootFile, '4242 777 4242\n');
  const entries = ['commons', 'modules', 'DESKTOP_HANDBOOK_v1.md', 'DEVOPS_HANDBOOK_v1.md'];
  const recorded = hashSnapshot(snapshot.dispatchDir, entries);
  fs.rmSync(rootFile);
  assert.strictEqual(hashSnapshot(snapshot.dispatchDir, entries), recorded);
  assert.strictEqual(createSnapshot({ source, root: makeRoot() }).version, snapshot.version);
  fs.writeFileSync(rootFile, '4242 777 4242\n');

  const dispatchDir = orphan(snapshot);
  const asked = [];
  await pruneSnapshotRoot(async left => { asked.push(left); return confirmed(); }, root);
  assert.deepStrictEqual(asked, [{
    dispatchDir, agentId: 'backend-agent', threadId: 'HW-1', outputFile: '/x/1.log',
    root: { pid: 4242, start: '777', sessionId: 4242 },
  }]);
});

test('REQ-05: a turn whose end cannot be confirmed keeps its directory, reported with its pids, and the other directories are still swept', async () => {
  const root = makeRoot();
  const source = makeMount();
  const stuck = createSnapshot({ source, root });
  recordTurn(stuck, { agentId: 'backend-agent', threadId: 'HW-2', outputFile: '/x/2.log' });
  const dir = orphan(stuck);
  const other = orphan(createSnapshot({ source, root }), 'dispatch-Ab12Cd');
  const failing = orphan(createSnapshot({ source, root }), 'dispatch-Zz99Zz');

  const { removed, kept } = await pruneSnapshotRoot(async left => {
    if (left.dispatchDir === failing) throw new Error('the search failed');
    return left.threadId ? { confirmed: false, survivors: [11, 12] } : confirmed();
  }, root);

  assert.deepStrictEqual(removed, [path.basename(other)]);
  assert.deepStrictEqual(kept, [
    { name: path.basename(dir), threadId: 'HW-2', survivors: [11, 12] },
    { name: path.basename(failing), error: 'the search failed' },
  ]);
  assert.ok(fs.existsSync(dir) && fs.existsSync(failing));
});

test('REQ-05: a turn whose root records itself while the sweep runs is ended before its directory is removed', async () => {
  const root = makeRoot();
  const snapshot = createSnapshot({ source: makeMount(), root });
  const rootFile = path.basename(recordTurn(snapshot, { agentId: 'backend-agent', threadId: 'HW-3', outputFile: '/x/3.log' }));
  const dir = orphan(snapshot);
  const asked = [];
  await pruneSnapshotRoot(async left => {
    asked.push(left.root && left.root.pid);
    if (asked.length === 1) fs.writeFileSync(path.join(dir, rootFile), '4243 778 4243\n');
    return confirmed();
  }, root);
  assert.deepStrictEqual(asked, [null, 4243]);
  assert.deepStrictEqual(fs.readdirSync(root), []);
});

test('REQ-05: a directory an earlier sweep renamed and could not remove is swept by the path its turn was started with', async () => {
  const root = makeRoot();
  const snapshot = createSnapshot({ source: makeMount(), root });
  const rootFile = path.basename(recordTurn(snapshot, { agentId: 'backend-agent', threadId: 'HW-4', outputFile: '/x/4.log' }));
  const dir = orphan(snapshot);
  const asked = [];
  const { kept } = await pruneSnapshotRoot(async left => {
    asked.push(left.dispatchDir);
    if (asked.length === 1) {
      fs.writeFileSync(path.join(dir, rootFile), '4244 779 4244\n');
      return confirmed();
    }
    return { confirmed: false, survivors: [4244] };
  }, root);
  assert.strictEqual(kept.length, 1);
  assert.deepStrictEqual(fs.readdirSync(root), [`removing-${path.basename(dir)}`]);
  await pruneSnapshotRoot(async left => { asked.push(left.dispatchDir); return confirmed(); }, root);
  assert.deepStrictEqual(asked, [dir, dir, dir]);
  assert.deepStrictEqual(fs.readdirSync(root), []);
});

test('pruneSnapshotRoot on a root that does not exist yet is a no-op, not an error', async () => {
  assert.deepStrictEqual(await pruneSnapshotRoot(confirmed, path.join(makeRoot(), 'not-created-yet')), { removed: [], kept: [] });
});

test('the runtime sweeps the snapshot root once, before its first consumer starts', () => {
  // After that, this runtime's own sessions are running, and the sweep has
  // nothing of an earlier process's left to find.
  const runtime = fs.readFileSync(path.join(__dirname, 'runtime', 'main.ts'), 'utf8');
  assert.match(runtime, /\{ pruneSnapshotRoot \} = require\('\.\.\/dispatch-snapshot\.js'\);/);
  const call = runtime.indexOf('await pruneSnapshotRoot(');
  const firstConsumer = runtime.indexOf('await consumer.start()');
  assert.notStrictEqual(call, -1, 'the runtime must call it');
  assert.ok(call < firstConsumer, 'and call it before the first consumer starts');
  assert.strictEqual(runtime.split('pruneSnapshotRoot(').length - 1, 1, 'exactly once');
});

// ---------------------------------------------------------------------------
// Amendment 1 (audit row 26) — the snapshot carries everything an agent reads
// during its session, and no path it is given for one of those files names the
// live mount.
//
// REQ-02's acceptance, in its own words: "with a session running, changing
// `/agent-docs/modules/<module>/<instruction file>` and `/agent-docs/DEVOPS_HANDBOOK_v1.md` on the
// host leaves what that session reads unchanged, the next dispatch reads the
// change and logs a different hash, and no path the session is given for either
// file names `/agent-docs`."
// ---------------------------------------------------------------------------

test('the snapshot carries the role definitions and both handbooks beside the commons', () => {
  const source = makeMount();
  const snapshot = createSnapshot({ source, root: makeRoot() });

  for (const rel of [DEVOPS, BACKEND,
    'DEVOPS_HANDBOOK_v1.md', 'DESKTOP_HANDBOOK_v1.md']) {
    assert.ok(fs.existsSync(path.join(snapshot.dispatchDir, rel)), `${rel} is in the snapshot`);
  }
  // A handbook is carried byte for byte; a definition differs only by the paths
  // rewritten onto this snapshot, which the tests below cover.
  assert.strictEqual(
    fs.readFileSync(path.join(snapshot.dispatchDir, 'DEVOPS_HANDBOOK_v1.md'), 'utf8'),
    fs.readFileSync(path.join(source, 'DEVOPS_HANDBOOK_v1.md'), 'utf8')
  );
  // Each keeps the name it has under the mount, which is what makes the rewrite
  // a single prefix rule.
  assert.deepStrictEqual(snapshot.entries,
    ['commons', 'modules', 'DEVOPS_HANDBOOK_v1.md', 'DESKTOP_HANDBOOK_v1.md']);
});

test('the snapshot carries nothing else from the mount: the specifications, graphs/ and the runtime stay on it', () => {
  const source = makeMount();
  const snapshot = createSnapshot({ source, root: makeRoot() });

  assert.deepStrictEqual(fs.readdirSync(snapshot.dispatchDir).sort(),
    ['DESKTOP_HANDBOOK_v1.md', 'DEVOPS_HANDBOOK_v1.md', 'commons', 'modules', 'state']);
  for (const rel of Object.keys(MOUNT_ONLY)) {
    assert.ok(!fs.existsSync(path.join(snapshot.dispatchDir, rel)),
      `${rel} is read by the platform or a person, not by an agent as an instruction`);
    assert.ok(fs.existsSync(path.join(source, rel)), `${rel} is still on the mount`);
  }
});

test('changing a role definition changes the next snapshot version', () => {
  const source = makeMount();
  const before = createSnapshot({ source, root: makeRoot() });

  fs.writeFileSync(path.join(source, DEVOPS), DEVOPS_DEFINITION + '\nOne more rule.\n');
  const after = createSnapshot({ source, root: makeRoot() });

  assert.notStrictEqual(after.version, before.version);
  assert.match(fs.readFileSync(path.join(after.dispatchDir, DEVOPS), 'utf8'),
    /One more rule\./, 'and the next dispatch reads the change');
});

test('changing a handbook changes the next snapshot version', () => {
  const source = makeMount();
  const before = createSnapshot({ source, root: makeRoot() });

  fs.writeFileSync(path.join(source, 'DEVOPS_HANDBOOK_v1.md'), '# DevOps handbook\n\nChanged.\n');
  const after = createSnapshot({ source, root: makeRoot() });

  assert.notStrictEqual(after.version, before.version);
  assert.match(fs.readFileSync(path.join(after.dispatchDir, 'DEVOPS_HANDBOOK_v1.md'), 'utf8'), /Changed\./);
});

test('a running snapshot keeps the definition and the handbook it was dispatched with', () => {
  // The mid-session case: the host changes both files while the session runs.
  const source = makeMount();
  const snapshot = createSnapshot({ source, root: makeRoot() });
  const definition = fs.readFileSync(path.join(snapshot.dispatchDir, DEVOPS), 'utf8');
  const handbook = fs.readFileSync(path.join(snapshot.dispatchDir, 'DEVOPS_HANDBOOK_v1.md'), 'utf8');
  const stamped = snapshot.version;

  fs.writeFileSync(path.join(source, DEVOPS), '# DevOps Agent\n\nReplaced mid-session.\n');
  fs.writeFileSync(path.join(source, 'DEVOPS_HANDBOOK_v1.md'), '# DevOps handbook\n\nReplaced mid-session.\n');

  assert.strictEqual(fs.readFileSync(path.join(snapshot.dispatchDir, DEVOPS), 'utf8'), definition);
  assert.strictEqual(fs.readFileSync(path.join(snapshot.dispatchDir, 'DEVOPS_HANDBOOK_v1.md'), 'utf8'), handbook);
  assert.strictEqual(snapshot.version, stamped);
  assert.doesNotMatch(definition, /Replaced mid-session/);
  assert.doesNotMatch(handbook, /Replaced mid-session/);
});

// Every instruction file an entry agent of a real module names, as the mount
// path ScrumMaster's `## ROLE` section prints for it: a non-standard agent's
// manifest `instructions`, and each standard agent's prompt `instructions`,
// read from its definition.
async function instructionMountPaths() {
  const { pathToFileURL } = require('url');
  const modulesDir = path.join(__dirname, 'modules');
  const paths = [];
  for (const name of fs.readdirSync(modulesDir).sort()) {
    const manifestFile = path.join(modulesDir, name, 'package.json');
    if (!fs.existsSync(manifestFile)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    for (const [id, entry] of Object.entries(manifest.vertair.agents)) {
      let prompt = entry;
      if (!entry.exception) {
        const definitions = await import(pathToFileURL(path.join(modulesDir, name, entry.definition)).href);
        // A migrated agent's working side is a handler side; the manifest entry names the prompt (C11).
        prompt = definitions.prompts[entry.prompt];
      }
      const files = Array.isArray(prompt.instructions) ? prompt.instructions : [prompt.instructions];
      for (const file of files) paths.push(`/agent-docs/${path.posix.join('modules', name, file)}`);
    }
  }
  return paths;
}

test("every instruction file path ScrumMaster prints is rewritten onto the session's own snapshot", async () => {
  // The prompt's `## ROLE` section names each instruction file by its mount
  // path, so the runtime rewrites the prompt it received — and this reads
  // the real modules, so a changed instruction file or a new agent trips here.
  const paths = await instructionMountPaths();
  assert.ok(paths.length >= 6, `expected every entry agent, got ${paths.length}`);

  const source = makeMount();
  const snapshot = createSnapshot({ source, root: makeRoot() });
  const realSnapshot = createSnapshot({ source: __dirname, root: makeRoot() });

  for (const definitionPath of paths) {
    const prompt = [
      '## ROLE',
      'You are the DevOps Agent. Read your full agent definition before taking any action:',
      definitionPath,
      '',
      '## TICKET CONTEXT',
      'Ticket: HW-1 — a ticket',
    ].join('\n');
    const rewritten = rewriteAgentPaths(prompt, snapshot);

    assert.ok(!rewritten.includes('/agent-docs'),
      `no path the session is given names the mount: ${rewritten}`);
    assert.ok(rewritten.includes(path.join(snapshot.dispatchDir, definitionPath.slice('/agent-docs/'.length))),
      `${definitionPath} resolves inside this dispatch's snapshot`);
    assert.ok(fs.existsSync(path.join(realSnapshot.dispatchDir, definitionPath.slice('/agent-docs/'.length))),
      `${definitionPath} is a file in the real tree's snapshot`);
    // Everything else in the prompt is untouched.
    assert.ok(rewritten.includes('Ticket: HW-1 — a ticket'));
  }
});

test('the handbook path a role definition makes mandatory resolves inside the snapshot, and the file is there', () => {
  const source = makeMount();
  const snapshot = createSnapshot({ source, root: makeRoot() });

  const definition = fs.readFileSync(path.join(snapshot.dispatchDir, DEVOPS), 'utf8');
  const expected = path.join(snapshot.dispatchDir, 'DEVOPS_HANDBOOK_v1.md');
  assert.ok(definition.includes(expected), definition);
  assert.ok(!definition.includes('/agent-docs/DEVOPS_HANDBOOK_v1.md'));
  assert.ok(fs.existsSync(expected), 'and the path it now names is a real file');
  assert.deepStrictEqual(snapshot.rewritten, [DEVOPS]);
});

test('a bare /agent-docs mention stays: it names the mount as a directory, which is still there', () => {
  // The deliberate choice. The Working Environment lists in three role
  // definitions name `/agent-docs` with no file after it. The mount still
  // exists, is still read-only, and still holds the specifications, graphs/ and
  // the Jenkinsfile template; rewriting the bare mention onto the snapshot,
  // which holds none of those and is writable, would make a true sentence false.
  // No file is read through it, so it is not a path REQ-02's clause covers.
  const source = makeMount();
  const snapshot = createSnapshot({ source, root: makeRoot() });

  const devops = fs.readFileSync(path.join(snapshot.dispatchDir, DEVOPS), 'utf8');
  const backend = fs.readFileSync(path.join(snapshot.dispatchDir, BACKEND), 'utf8');
  assert.ok(devops.includes('reference docs at `/agent-docs`'), devops);
  assert.strictEqual(backend, fs.readFileSync(path.join(source, BACKEND), 'utf8'),
    'a definition whose only mention is the bare mount is copied byte for byte');
});

test('a path under an entry that stays on the mount is not rewritten', () => {
  const source = makeMount();
  const snapshot = createSnapshot({ source, root: makeRoot() });

  const kept = [
    '/agent-docs/SCRUMMASTER_SPEC_v1.md',
    '/agent-docs/JIRA_SPEC_v1.md',
    '/agent-docs/JenkinsConfig.md',
    '/agent-docs/Jenkinsfile.template',
    '/agent-docs/graphs/migration-status.md',
    '/agent-docs/runtime/main.ts',
  ].join('\n');
  assert.strictEqual(rewriteAgentPaths(kept, snapshot), kept);
});

test('two dispatches of one mount stamp the same version, though their rewritten documents differ', () => {
  // The stamp is taken before the rewrite, and has to be: what the rewrite
  // substitutes in is the dispatch's own mkdtemp directory, different every
  // time, so hashing after it would give two sessions that ran the same commons
  // two different versions — the one thing the stamp exists to rule out.
  const source = makeMount();
  const first = createSnapshot({ source, root: makeRoot() });
  const second = createSnapshot({ source, root: makeRoot() });

  assert.strictEqual(first.version, second.version);
  assert.notStrictEqual(
    fs.readFileSync(path.join(first.dispatchDir, DEVOPS), 'utf8'),
    fs.readFileSync(path.join(second.dispatchDir, DEVOPS), 'utf8')
  );
});

test('Writer Working Trees REQ-08: a writer\'s snapshot names its working tree wherever a document or the prompt names the checkout, and nothing else changes', () => {
  const body = [
    'Your checkout is `/workspace`. Run `cd /workspace/src && ls`.',
    'It is at /workspace.',
    'file:/workspace/README, "/workspace", (/workspace)',
  ].join('\n');
  const kept = 'Left alone: /workspaces/x, /workspace-old, /workspace.bak, /var/jenkins_home/workspace, $HOME/workspace, <project>/workspace.';
  const source = makeMount({ [BACKEND]: `${body}\n${kept}\n`, 'commons/tools/envelope.js': "// /workspace/x\n" });
  const tree = '/trees/T-$&-1';
  const snapshot = createSnapshot({ source, root: makeRoot(), tree });
  const written = fs.readFileSync(path.join(snapshot.dispatchDir, BACKEND), 'utf8');

  assert.strictEqual(written, `${body.split('/workspace').join(tree)}\n${kept}\n`);
  assert.strictEqual(rewriteAgentPaths(`${body}\n${kept}\n`, snapshot), written, 'the prompt is rewritten the same way');
  assert.strictEqual(fs.readFileSync(path.join(snapshot.dispatchDir, 'commons/tools/envelope.js'), 'utf8'), '// /workspace/x\n', 'only Markdown is rewritten');
  assert.strictEqual(fs.readFileSync(path.join(source, BACKEND), 'utf8'), `${body}\n${kept}\n`, 'the mount is unchanged');
});

test('Writer Working Trees REQ-08: two writers\' snapshots and a verifier\'s carry the same version, and the verifier\'s keeps the checkout\'s path', () => {
  const source = makeMount({ [BACKEND]: 'Your checkout is `/workspace`.\n' });
  const [one, two, verifier] = ['/trees/one', '/trees/two', undefined].map(tree => createSnapshot({ source, root: makeRoot(), tree }));
  const read = snapshot => fs.readFileSync(path.join(snapshot.dispatchDir, BACKEND), 'utf8');

  assert.deepStrictEqual([one, two, verifier].map(read), ['/trees/one', '/trees/two', '/workspace'].map(p => `Your checkout is \`${p}\`.\n`));
  assert.strictEqual(one.version, two.version);
  assert.strictEqual(one.version, verifier.version);
});

test('a mount missing a handbook fails the dispatch and leaves nothing behind', () => {
  const source = makeMount();
  fs.rmSync(path.join(source, 'DESKTOP_HANDBOOK_v1.md'));
  const root = makeRoot();

  assert.throws(() => createSnapshot({ source, root }), /ENOENT.*DESKTOP_HANDBOOK_v1\.md/);
  assert.deepStrictEqual(fs.readdirSync(root), [], 'nothing was left in the snapshot root');
});

// ---------------------------------------------------------------------------
// The same properties against the real setup/ tree, which is what the mount is
// ---------------------------------------------------------------------------

test('the real setup/ tree snapshots exactly the four entries, and the state derivation still holds', () => {
  const snapshot = createSnapshot({ source: __dirname, root: makeRoot() });

  assert.deepStrictEqual(fs.readdirSync(snapshot.dispatchDir).sort(),
    ['DESKTOP_HANDBOOK_v1.md', 'DEVOPS_HANDBOOK_v1.md', 'commons', 'modules', 'state']);
  assert.deepStrictEqual(fs.readdirSync(path.join(snapshot.dispatchDir, 'modules', 'core', 'instructions')).sort(),
    ['backend-agent.md', 'devops-agent.md', 'frontend-agent.md', 'pm-adjudicating-agent.md',
      'pm-drafting-agent.md', 'refinement-agent.md']);
  // What stays on the mount is still only on the mount. This list plus the
  // four snapshotted entries is every top-level entry of `setup/`, so a new one
  // has to be classified rather than land unnoticed on either side (V5.0 audit
  // row 89).
  const keptOnTheMount = ['SCRUMMASTER_SPEC_v1.md', 'JIRA_SPEC_v1.md', 'JenkinsConfig.md',
    'Jenkinsfile.template', 'graphs', 'binding', 'runtime', 'dispatch-snapshot.js',
    'dispatch-snapshot.test.js', 'channel-suffixes.js', 'channel-suffixes.test.js', 'ROSTER_CHANGES.md'];
  for (const rel of keptOnTheMount) {
    assert.ok(fs.existsSync(path.join(__dirname, rel)), `${rel} is on the mount`);
    assert.ok(!fs.existsSync(path.join(snapshot.dispatchDir, rel)), `${rel} is not snapshotted`);
  }
  assert.deepStrictEqual(
    fs.readdirSync(__dirname).sort(),
    [...keptOnTheMount, ...snapshot.entries].sort(),
    'setup/ has an entry that is neither snapshotted nor enumerated as kept on the mount'
  );

  // a2a-submit.js derives its per-session state directory from
  // VERTAIR_COMMONS_DIR's parent, and the modules and handbooks sitting in
  // that same parent must not have moved it.
  const env = sessionEnv(snapshot, '/usr/bin');
  assert.strictEqual(path.join(path.dirname(env.VERTAIR_COMMONS_DIR), 'state'), snapshot.stateDir);
  assert.ok(fs.statSync(snapshot.stateDir).isDirectory());
});

// Every file and every directory under `dir`, as sorted slash-separated
// relative paths. The same two sets dispatch-snapshot.js hashes
// (`snapshotFiles` and `snapshotDirectories`, which is why an empty directory
// counts), computed here independently of it so the gate below is a statement
// about the tree rather than a restatement of the module.
function treeOf(dir) {
  const files = [];
  const directories = [];
  const walk = (at, prefix = '') => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        directories.push(rel);
        walk(path.join(at, entry.name), rel);
      } else {
        files.push(rel);
      }
    }
  };
  walk(dir);
  return { files: files.sort(), directories: directories.sort() };
}

// Everything the real setup/commons/ holds, to its full depth. Written out so
// that a file appearing in it has to be put here deliberately — which is the
// whole of the check below (V5.1 audit row 51).
const REAL_COMMONS_TREE = {
  files: [
    'skills/a2a-submit/SKILL.md',
    'skills/comment-threads/SKILL.md',
    'skills/memory-query/SKILL.md',
    // Not executable: the story contract a Story Foundry task's description
    // carries, read by pm-drafting-agent sessions at $VERTAIR_COMMONS_DIR/story-contract.md.
    'story-contract.md',
    'tools/a2a-schema.js',
    'tools/a2a-submit.js',
    'tools/a2a-submit.test.js',
    'tools/a2a-validate.js',
    'tools/a2a-validate.test.js',
    'tools/envelope.js',
    'tools/gateway-publish.js',
    'tools/memory-query.js',
    'tools/memory-query.test.js',
    'tools/request-artifact.js',
    'tools/request-artifact.test.js',
    'tools/streams.js',
    'tools/streams.test.js',
    'tools/test.sh',
    'tools/thread-state.js',
    'tools/thread-state.test.js',
  ],
  directories: ['skills', 'skills/a2a-submit', 'skills/comment-threads', 'skills/memory-query', 'tools'],
};

test('the real commons/ is classified to its full depth, not just as a top-level entry', () => {
  // The classification above is of setup/'s *top-level* entries, so a stray
  // file one level inside an already-classified directory is invisible to it:
  // that is exactly how an orphan `commons/package-lock.json` reached every
  // dispatch, and moved VERTAIR_COMMONS_VERSION, until pass 2 found it by
  // reading (V5.1 audit rows 43 and 51).
  //
  // `commons/` is the entry that gets this treatment because of what it is:
  // `markExecutables` chmods every file in it that opens with a shebang, and
  // `tools/` goes first on the session's PATH — so a file that appears in it can
  // be a command an agent runs by name. The argument does not reach the other
  // three entries, and the test below says why instead of repeating this one.
  const snapshot = createSnapshot({ source: __dirname, root: makeRoot() });

  assert.deepStrictEqual(
    treeOf(path.join(snapshot.dispatchDir, 'commons')),
    REAL_COMMONS_TREE,
    'setup/commons/ holds a file or directory this test does not enumerate — it is in every dispatch, '
      + 'in VERTAIR_COMMONS_VERSION, and if it is executable it is on the session PATH. Classify it here '
      + 'deliberately, or delete it'
  );
  // The snapshot is the copy; the mount is the thing being described. They are
  // the same tree, and the check is about both.
  assert.deepStrictEqual(treeOf(path.join(__dirname, 'commons')), REAL_COMMONS_TREE);
});

test('a stray file one level inside commons/ is caught, and does move the version stamp', () => {
  // Not vacuous: the same comparison over a mount carrying exactly the mistake
  // row 43 found — an orphan package-lock.json in commons/ — sees it, where
  // readdirSync of the mount's top level cannot. And the stamp it moves is why
  // that matters: two sessions that ran the same commons would have recorded
  // different versions of it.
  const cleanSource = makeMount();
  const clean = createSnapshot({ source: cleanSource, root: makeRoot() });
  const cleanTree = treeOf(path.join(clean.dispatchDir, 'commons'));

  const source = makeMount();
  fs.writeFileSync(path.join(source, 'commons', 'package-lock.json'), '{"lockfileVersion": 3}\n');
  const orphaned = createSnapshot({ source, root: makeRoot() });

  // The gate as it stood: the two mounts are indistinguishable at setup/'s top
  // level, which is the only level it looked at.
  assert.deepStrictEqual(fs.readdirSync(source).sort(), fs.readdirSync(cleanSource).sort());
  assert.deepStrictEqual(
    treeOf(path.join(orphaned.dispatchDir, 'commons')).files,
    [...cleanTree.files, 'package-lock.json'].sort()
  );
  assert.notStrictEqual(orphaned.version, clean.version);
});

test('the handbooks are regular files, and only a shebang file in a module\'s tools/ is executable in the snapshotted modules', () => {
  // The scope decision for `modules/` and the two handbooks, asserted rather
  // than assumed. A handbook is a regular file and has no inside to reach.
  // `modules/` is a tree, but what makes `commons/` need its full-depth
  // classification above is that a file in it can become a command an agent
  // runs by name. Two places hold commands: `commons/tools/` and each module's
  // `tools/` (Quality Engineer REQ-05, Archivist REQ-04), and both are on the
  // session PATH. So no file under `modules/` outside a module's `tools/` may
  // be executable in the snapshot, and inside one only a file that opens with a
  // shebang is, which this fails on.
  const snapshot = createSnapshot({ source: __dirname, root: makeRoot() });

  for (const rel of ['DESKTOP_HANDBOOK_v1.md', 'DEVOPS_HANDBOOK_v1.md']) {
    assert.ok(fs.statSync(path.join(snapshot.dispatchDir, rel)).isFile(), `${rel} is a regular file`);
  }
  const modulesDir = path.join(snapshot.dispatchDir, 'modules');
  const files = treeOf(modulesDir).files;
  assert.ok(files.length > 0, 'the snapshot carries the modules');
  const executable = files.filter(rel => fs.statSync(path.join(modulesDir, rel)).mode & 0o111);
  const inTools = rel => /^[^/]+\/tools\//.test(rel);
  assert.deepStrictEqual(executable.filter(rel => !inTools(rel)), []);
  for (const rel of files.filter(inTools)) {
    const shebang = fs.readFileSync(path.join(modulesDir, rel)).subarray(0, 2).toString() === '#!';
    assert.strictEqual(executable.includes(rel), shebang, `${rel}: executable exactly when it opens with a shebang`);
  }
});

test('each module\'s tools/ directory follows the commons tools on PATH, in module-name order, before the inherited PATH', () => {
  const source = makeMount({
    'modules/archivist/package.json': '{"name": "archivist"}\n',
    'modules/archivist/tools/tweet': '#!/bin/sh\nexec python3 -I "$(dirname "$0")/tweet.py" "$@"\n',
    'modules/archivist/tools/tweet.py': 'print("tweet")\n',
    'modules/quality-engineer/package.json': '{"name": "quality-engineer"}\n',
    'modules/quality-engineer/tools/qe-report': '#!/usr/bin/env node\nconsole.log("report");\n',
    // A module with no tools/ directory adds no PATH entry, and a tools/ directory
    // under a directory that is not a module (no package.json) is not on PATH.
    'modules/not-a-module/tools/stray': '#!/bin/sh\n',
  });
  const snapshot = createSnapshot({ source, root: makeRoot() });
  const modulesDir = path.join(snapshot.dispatchDir, 'modules');

  assert.deepStrictEqual(snapshot.moduleToolsDirs, [
    path.join(modulesDir, 'archivist', 'tools'),
    path.join(modulesDir, 'quality-engineer', 'tools'),
  ]);
  const env = sessionEnv(snapshot, '/usr/local/bin:/usr/bin');
  assert.strictEqual(env.PATH, [snapshot.toolsDir, ...snapshot.moduleToolsDirs, '/usr/local/bin:/usr/bin'].join(':'));
  assert.strictEqual(sessionEnv(snapshot, '').PATH, [snapshot.toolsDir, ...snapshot.moduleToolsDirs].join(':'));
  assert.deepStrictEqual(Object.keys(env).sort(), ['PATH', 'VERTAIR_COMMONS_DIR', 'VERTAIR_COMMONS_VERSION']);

  // Executable as the commons tools are: by shebang alone.
  const mode = rel => fs.statSync(path.join(modulesDir, rel)).mode & 0o111;
  assert.ok(mode('archivist/tools/tweet'), 'a wrapper with a shebang is executable');
  assert.ok(mode('quality-engineer/tools/qe-report'));
  assert.strictEqual(mode('archivist/tools/tweet.py'), 0, 'a script with no shebang stays as copied');
  assert.strictEqual(mode('not-a-module/tools/stray'), 0, 'a directory with no manifest is not a module');
  assert.deepStrictEqual(snapshot.executables, [
    'tools/gateway-publish.js',
    'modules/archivist/tools/tweet',
    'modules/quality-engineer/tools/qe-report',
  ]);
});

test('a tool a module adds is in the version stamp, and a session with no module tools gets the old PATH', () => {
  const base = createSnapshot({ source: makeMount(), root: makeRoot() });
  assert.deepStrictEqual(base.moduleToolsDirs, []);
  assert.strictEqual(sessionEnv(base, '/usr/bin').PATH, `${base.toolsDir}:/usr/bin`);

  const withTool = createSnapshot({
    source: makeMount({ 'modules/core/tools/thread': '#!/bin/sh\n' }),
    root: makeRoot(),
  });
  assert.notStrictEqual(withTool.version, base.version, 'the hash covers what the session runs');
  assert.deepStrictEqual(withTool.moduleToolsDirs, [path.join(withTool.dispatchDir, 'modules', 'core', 'tools')]);
});

test('no snapshotted markdown in the real setup/ tree still names a snapshotted entry under /agent-docs', () => {
  // The gate for a mention added later: a new role definition, a new handbook
  // section or a SKILL.md that hardcodes the mount fails here.
  const snapshot = createSnapshot({ source: __dirname, root: makeRoot() });
  const prefixes = snapshot.entries.map(entry => `/agent-docs/${entry}`);

  const offenders = [];
  const walk = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (rel === 'state') continue;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile() && rel.endsWith('.md')) {
        const body = fs.readFileSync(path.join(dir, entry.name), 'utf8');
        if (prefixes.some(p => body.includes(p))) offenders.push(rel);
      }
    }
  };
  walk(snapshot.dispatchDir);

  assert.deepStrictEqual(offenders, []);
  // And the rewrite really did something, so this is not vacuous.
  assert.deepStrictEqual(snapshot.rewritten,
    ['DESKTOP_HANDBOOK_v1.md', 'DEVOPS_HANDBOOK_v1.md', DEVOPS]);
});

// Every `*_HANDBOOK_v1.md` mention in a snapshotted markdown file, as the
// whole path-shaped token it sits in. A mention the rewrite carried is
// absolute — `<dispatchDir>/DEVOPS_HANDBOOK_v1.md` — so anything that does not
// start with `/` is a bare filename, which is the case the prefix test above
// structurally cannot see: it searches for `/agent-docs/<entry>`, and a bare
// name carries no prefix to find (V5.0 audit row 83).
function bareHandbookMentions(dispatchDir) {
  const bare = [];
  const walk = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (rel === 'state') continue;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile() && rel.endsWith('.md')) {
        const body = fs.readFileSync(path.join(dir, entry.name), 'utf8');
        for (const token of body.match(/[A-Za-z0-9._/-]*_HANDBOOK_v1\.md/g) || []) {
          if (!token.startsWith('/')) bare.push(`${rel}: ${token}`);
        }
      }
    }
  };
  walk(dispatchDir);
  return bare.sort();
}

test('no snapshotted markdown names a snapshotted handbook by bare filename', () => {
  // The handbooks sit at the dispatch directory's root while a definition
  // naming one sits in `modules/<module>/instructions/`, so a bare name resolves from neither. Only an
  // absolute `/agent-docs/...` path is a path the rewrite can carry into the
  // snapshot, and the prefix test above cannot catch a bare one.
  const snapshot = createSnapshot({ source: __dirname, root: makeRoot() });
  assert.deepStrictEqual(bareHandbookMentions(snapshot.dispatchDir), []);
});

test('a bare handbook mention added to a snapshotted document is caught', () => {
  // Not vacuous: the same check over a mount carrying exactly the mistake row
  // 83 found — a definition and a handbook each naming the other handbook by
  // bare filename — names both files.
  const source = makeMount();
  fs.writeFileSync(path.join(source, DEVOPS),
    'See `DESKTOP_HANDBOOK_v1.md` for desktop builds.\n');
  fs.writeFileSync(path.join(source, 'DESKTOP_HANDBOOK_v1.md'),
    '# Desktop handbook\n\nIt supplements `DEVOPS_HANDBOOK_v1.md`.\n');
  const snapshot = createSnapshot({ source, root: makeRoot() });

  assert.deepStrictEqual(bareHandbookMentions(snapshot.dispatchDir), [
    'DESKTOP_HANDBOOK_v1.md: DEVOPS_HANDBOOK_v1.md',
    `${DEVOPS}: DESKTOP_HANDBOOK_v1.md`,
  ]);
});

test('the only snapshotted non-markdown files naming a mount path are three comments', () => {
  // Not rewritten on purpose: a comment is not a path an agent is given, and
  // gateway-publish.js's usage lines document Jenkins' own invocation, which
  // REQ-04 keeps on the mount. This list is the gate — a tool that hardcodes the
  // mount in code lands here and has to be dealt with rather than slipping in.
  const snapshot = createSnapshot({ source: __dirname, root: makeRoot() });
  const prefixes = snapshot.entries.map(entry => `/agent-docs/${entry}`);

  const found = [];
  const walk = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (rel === 'state') continue;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile() && !rel.endsWith('.md')) {
        const body = fs.readFileSync(path.join(dir, entry.name), 'utf8');
        if (prefixes.some(p => body.includes(p))) found.push(rel);
      }
    }
  };
  walk(snapshot.dispatchDir);

  assert.deepStrictEqual(found.sort(), [
    'commons/tools/a2a-schema.js',
    'commons/tools/envelope.js',
    'commons/tools/gateway-publish.js',
  ]);
});

test('the runtime rewrites the prompt it received before writing it to the session', () => {
  // The real enforcement point is a dispatch into a running container, which is
  // where REQ-02's acceptance is proved. This is the cheap structural half: the
  // prompt that reaches the session is the rewritten one, and the rewrite
  // happens after the snapshot it rewrites onto exists.
  const turn = fs.readFileSync(path.join(__dirname, 'runtime', 'turn.ts'), 'utf8');
  const created = turn.indexOf('snapshot = snapshots.createSnapshot({ skills: spec.launch.skills, tree: workTree?.dir });');
  assert.notStrictEqual(created, -1, 'the runtime snapshots the dispatch\'s effective skills');
  const rewritten = turn.indexOf('let sessionPrompt: string = snapshots.rewriteAgentPaths(spec.prompt, snapshot);');
  const written = turn.indexOf('child.stdin!.write(sessionPrompt);');
  assert.notStrictEqual(rewritten, -1, 'the runtime rewrites the prompt');
  assert.notStrictEqual(written, -1, 'and writes the rewritten prompt, not the one it received');
  assert.ok(created < rewritten && rewritten < written);
  assert.strictEqual(turn.split('child.stdin!.write(').length - 1, 1, 'and writes stdin once');
});

// The effective skills (Agent Definitions REQ-06, REQ-07): a dispatch's
// snapshot holds the skills its block names and no others, found in the
// commons or in a module, and the version stamp describes that set.

const COMMENT_THREADS = { 'commons/skills/comment-threads/SKILL.md': '---\nname: comment-threads\n---\nbody\n' };

test('a snapshot given skills holds exactly those, from the commons and from a module, each once', () => {
  const source = makeMount(COMMENT_THREADS);
  const snapshot = createSnapshot({ source, root: makeRoot(),
    skills: ['comment-threads', 'requirements-first', 'comment-threads'] });

  assert.deepStrictEqual(fs.readdirSync(path.join(snapshot.commonsDir, 'skills')).sort(),
    ['comment-threads', 'requirements-first']);
  assert.strictEqual(
    fs.readFileSync(path.join(snapshot.commonsDir, 'skills', 'requirements-first', 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(source, 'modules/core/skills/requirements-first/SKILL.md'), 'utf8'));
  assert.ok(!fs.existsSync(path.join(snapshot.dispatchDir, 'effective-skills')), 'no staging directory is left');
  // The mount itself is untouched.
  assert.ok(fs.existsSync(path.join(source, 'commons/skills/a2a-submit/SKILL.md')));
});

test('an empty skill list leaves an empty skills directory, and no list copies the commons skills as they are', () => {
  const source = makeMount(COMMENT_THREADS);
  const none = createSnapshot({ source, root: makeRoot(), skills: [] });
  assert.deepStrictEqual(fs.readdirSync(path.join(none.commonsDir, 'skills')), []);

  const all = createSnapshot({ source, root: makeRoot() });
  assert.deepStrictEqual(fs.readdirSync(path.join(all.commonsDir, 'skills')).sort(), ['a2a-submit', 'comment-threads']);
});

test('a skill in no skills directory fails the snapshot, naming it, and leaves nothing behind', () => {
  const source = makeMount(COMMENT_THREADS);
  const root = makeRoot();
  assert.throws(() => createSnapshot({ source, root, skills: ['a2a-submit', 'no-such-skill'] }),
    /the skill "no-such-skill" is in no skills directory of the snapshot/);
  assert.deepStrictEqual(fs.readdirSync(root), []);
});

test('a skill in both the commons and a module fails the snapshot, naming both directories', () => {
  const source = makeMount({ 'modules/core/skills/a2a-submit/SKILL.md': '---\nname: a2a-submit\n---\nother\n' });
  const root = makeRoot();
  assert.throws(() => createSnapshot({ source, root, skills: ['a2a-submit'] }),
    /the skill "a2a-submit" is in two skills directories: commons\/skills\/a2a-submit and modules\/core\/skills\/a2a-submit/);
  assert.deepStrictEqual(fs.readdirSync(root), []);
});

test('a directory under modules/ with no package.json is not a module: its skills are neither found nor a second copy', () => {
  const source = makeMount({
    'modules/loose/skills/requirements-first/SKILL.md': '---\nname: requirements-first\n---\nloose\n',
    'modules/loose/skills/looseskill/SKILL.md': '---\nname: looseskill\n---\nbody\n',
  });
  const snapshot = createSnapshot({ source, root: makeRoot(), skills: ['requirements-first'] });
  assert.strictEqual(
    fs.readFileSync(path.join(snapshot.commonsDir, 'skills', 'requirements-first', 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(source, 'modules/core/skills/requirements-first/SKILL.md'), 'utf8'));
  assert.throws(() => createSnapshot({ source, root: makeRoot(), skills: ['looseskill'] }),
    /the skill "looseskill" is in no skills directory of the snapshot/);
});

test('a directory with no SKILL.md is not a skill: it is neither found nor a second copy', () => {
  const source = makeMount({
    'modules/core/skills/a2a-submit/notes.md': 'not a skill\n',
    'modules/core/skills/bareskill/notes.md': 'not a skill\n',
  });
  const snapshot = createSnapshot({ source, root: makeRoot(), skills: ['a2a-submit'] });
  assert.deepStrictEqual(fs.readdirSync(path.join(snapshot.commonsDir, 'skills')), ['a2a-submit']);
  assert.throws(() => createSnapshot({ source, root: makeRoot(), skills: ['bareskill'] }),
    /the skill "bareskill" is in no skills directory of the snapshot/);
});

test('the version stamp describes the effective skills: a different set gives a different stamp', () => {
  const source = makeMount(COMMENT_THREADS);
  const one = createSnapshot({ source, root: makeRoot(), skills: ['a2a-submit'] });
  const same = createSnapshot({ source, root: makeRoot(), skills: ['a2a-submit'] });
  const two = createSnapshot({ source, root: makeRoot(), skills: ['a2a-submit', 'comment-threads'] });
  assert.strictEqual(one.version, same.version);
  assert.notStrictEqual(one.version, two.version);
});

test('hashSnapshot over one skill is that skill\'s version: it moves with that skill and no other', () => {
  const source = makeMount(COMMENT_THREADS);
  const skills = path.join(source, 'commons', 'skills');
  const before = { a: hashSnapshot(skills, ['a2a-submit']), c: hashSnapshot(skills, ['comment-threads']) };
  assert.match(before.a, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(before.a, before.c);

  fs.appendFileSync(path.join(skills, 'comment-threads', 'SKILL.md'), 'one more line\n');
  assert.strictEqual(hashSnapshot(skills, ['a2a-submit']), before.a);
  assert.notStrictEqual(hashSnapshot(skills, ['comment-threads']), before.c);
});
