'use strict';

// Shovel Ready Audit Story REQ-05's precondition: the PM Agents container
// reads each repository the audited documents pin, read-only, at the pin.
//
// Run through the code that runs in production: `mirror-repositories`, the
// script fetch-code execs as root, against real git repositories in a
// temporary directory, with a `chgrp` stand-in (a test is not root) and
// file:// URLs in place of https. A file is read at a pin exactly as a
// session reads it: `git --git-dir=<mirror> show <pin>:<path>`.
//
// What needs a real container (root owns the mirror, a session's user cannot
// read the credential or write the mirror, and a push with the credential is
// refused by the remote) is the live campaign's check, not this file's.
//
//   node --test services/pm-agents/

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PM_AGENTS = __dirname;
const MIRROR = path.join(PM_AGENTS, 'mirror-repositories');
const CORE_COMPOSE = path.join(PM_AGENTS, '..', 'core', 'docker-compose.yml');

// Neither the host's nor the user's git configuration takes part.
const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };

function git(args, options = {}) {
  const result = spawnSync('git', args, { encoding: 'utf8', env: GIT_ENV, ...options });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

function commit(repo, file, text, message) {
  fs.writeFileSync(path.join(repo, file), text);
  git(['-C', repo, 'add', file]);
  git(['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', message]);
  return git(['-C', repo, 'rev-parse', 'HEAD']).trim();
}

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-agents-code-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const calls = path.join(root, 'chgrp.log');
  fs.writeFileSync(path.join(bin, 'chgrp'), `#!/bin/sh\necho "chgrp $*" >> "${calls}"\n`, { mode: 0o755 });
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  return { root, bin, calls, source, destination: path.join(root, 'code') };
}

function upstream(ws, name) {
  const repo = path.join(ws.root, 'upstream', name);
  fs.mkdirSync(repo, { recursive: true });
  git(['init', '-q', '-b', 'dev', repo]);
  return repo;
}

function list(ws, lines) {
  fs.writeFileSync(path.join(ws.source, 'repositories'), lines.join('\n') + '\n');
}

function mirror(ws) {
  const result = spawnSync(MIRROR, [ws.source, ws.destination, 'agents-group'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${ws.bin}:${process.env.PATH}` },
  });
  const calls = fs.existsSync(ws.calls) ? fs.readFileSync(ws.calls, 'utf8').split('\n').filter(Boolean) : [];
  return { ...result, calls };
}

// How a session reads a file at a pin.
function showAtPin(mirrorDir, pin, file) {
  return spawnSync('git', [`--git-dir=${mirrorDir}`, 'show', `${pin}:${file}`], { encoding: 'utf8', env: GIT_ENV });
}

function walk(dir) {
  const found = [dir];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(full));
    else found.push(full);
  }
  return found;
}

test('each listed repository is mirrored and a file reads at its pin, full or short', () => {
  const ws = workspace();
  const source = upstream(ws, 'source');
  const first = commit(source, 'claims.txt', 'the behaviour at the first pin\n', 'first');
  const second = commit(source, 'claims.txt', 'the behaviour at the second pin\n', 'second');
  git(['-C', source, 'tag', 'v1.0.0', first]);
  const other = upstream(ws, 'other');
  const otherPin = commit(other, 'README', 'other\n', 'other');
  list(ws, ['# the repositories the documents pin', '', `example-owner/source file://${source}`, `other file://${other}`]);

  const result = mirror(ws);
  assert.equal(result.status, 0, result.stderr);

  const sourceMirror = path.join(ws.destination, 'example-owner', 'source.git');
  assert.equal(showAtPin(sourceMirror, first, 'claims.txt').stdout, 'the behaviour at the first pin\n');
  assert.equal(showAtPin(sourceMirror, second.slice(0, 7), 'claims.txt').stdout, 'the behaviour at the second pin\n');
  assert.equal(showAtPin(sourceMirror, 'v1.0.0', 'claims.txt').stdout, 'the behaviour at the first pin\n');
  assert.equal(showAtPin(path.join(ws.destination, 'other.git'), otherPin, 'README').stdout, 'other\n');
});

test('a later run brings in commits made since and prunes removed branches', () => {
  const ws = workspace();
  const source = upstream(ws, 'source');
  commit(source, 'claims.txt', 'one\n', 'one');
  git(['-C', source, 'branch', 'short-lived']);
  list(ws, [`source file://${source}`]);
  assert.equal(mirror(ws).status, 0);
  const sourceMirror = path.join(ws.destination, 'source.git');

  const later = commit(source, 'claims.txt', 'two\n', 'two');
  assert.notEqual(showAtPin(sourceMirror, later, 'claims.txt').status, 0, 'not readable before the next run');
  git(['-C', source, 'branch', '-D', 'short-lived']);

  const result = mirror(ws);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(showAtPin(sourceMirror, later, 'claims.txt').stdout, 'two\n');
  const branches = git([`--git-dir=${sourceMirror}`, 'for-each-ref', '--format=%(refname)', 'refs/heads']).split('\n').filter(Boolean);
  assert.deepEqual(branches, ['refs/heads/dev']);
});

test('a fetch starts no automatic maintenance, so nothing races the chmod after it', () => {
  // A fetch otherwise runs `git maintenance run --auto`, which can go on in
  // the background while `chmod -R` walks the mirror: its lock file vanishes
  // under chmod, chmod fails, and the script exits 1 after a good fetch.
  const ws = workspace();
  const source = upstream(ws, 'source');
  commit(source, 'claims.txt', 'one\n', 'one');
  list(ws, [`source file://${source}`]);
  const trace = path.join(ws.root, 'git-trace.log');
  const result = spawnSync(MIRROR, [ws.source, ws.destination, 'agents-group'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${ws.bin}:${process.env.PATH}`, GIT_TRACE: trace },
  });
  assert.equal(result.status, 0, result.stderr);
  const spawned = fs.readFileSync(trace, 'utf8').split('\n').filter(l => /run_command: git (maintenance run|gc) --auto/.test(l));
  assert.deepEqual(spawned, [], 'no automatic maintenance is started');
  const sourceMirror = path.join(ws.destination, 'source.git');
  assert.equal(git([`--git-dir=${sourceMirror}`, 'config', 'maintenance.auto']).trim(), 'false');
  assert.equal(git([`--git-dir=${sourceMirror}`, 'config', 'gc.auto']).trim(), '0');
});

test('nothing in the mirrors is writable by the group or others, and the root is the group\'s alone', () => {
  const ws = workspace();
  const source = upstream(ws, 'source');
  commit(source, 'claims.txt', 'one\n', 'one');
  list(ws, [`owner/source file://${source}`]);
  // A permissive umask in the caller does not reach the mirror.
  const result = spawnSync('sh', ['-c', `umask 000; exec "${MIRROR}" "$@"`, 'sh', ws.source, ws.destination, 'agents-group'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${ws.bin}:${process.env.PATH}` },
  });
  assert.equal(result.status, 0, result.stderr);

  const writable = walk(ws.destination).filter(p => fs.statSync(p).mode & 0o022);
  assert.deepEqual(writable, []);
  assert.equal(fs.statSync(ws.destination).mode & 0o777, 0o750);
  const calls = fs.readFileSync(ws.calls, 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(calls, [`chgrp agents-group ${ws.destination}`]);
});

test('a name that is not plain, a line without a URL, or a failed fetch is reported and skipped; the rest are fetched', () => {
  const ws = workspace();
  const source = upstream(ws, 'source');
  const pin = commit(source, 'claims.txt', 'one\n', 'one');
  list(ws, [
    `../escape file://${source}`,
    `owner/../escape file://${source}`,
    `a/b/c file://${source}`,
    'no-url',
    `missing file://${path.join(ws.root, 'no-such-repository')}`,
    `source file://${source}`,
  ]);

  const result = mirror(ws);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /repository name "\.\.\/escape" is not a plain name/);
  assert.match(result.stderr, /repository name "owner\/\.\.\/escape" is not a plain name/);
  assert.match(result.stderr, /repository name "a\/b\/c" is not a plain name/);
  assert.match(result.stderr, /repository no-url has no URL/);
  assert.match(result.stderr, /fetching missing failed/);
  assert.equal(showAtPin(path.join(ws.destination, 'source.git'), pin, 'claims.txt').stdout, 'one\n');
  assert.ok(!fs.existsSync(path.join(ws.root, 'escape.git')));
  assert.deepEqual(fs.readdirSync(ws.destination).sort(), ['missing.git', 'source.git']);
});

test('without a repository list nothing is fetched and the run says so', () => {
  const ws = workspace();
  const result = mirror(ws);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /no repository list at .*repositories/);
  assert.ok(!fs.existsSync(ws.destination));
});

test('the read credential is only ever asked for, never written back', () => {
  const ws = workspace();
  const source = upstream(ws, 'source');
  commit(source, 'claims.txt', 'one\n', 'one');
  list(ws, [`source file://${source}`]);
  const credentials = path.join(ws.source, 'credentials');
  const stored = 'https://reader:read-only-value@code.example.invalid\n';
  fs.writeFileSync(credentials, stored, { mode: 0o600 });
  assert.equal(mirror(ws).status, 0);
  const sourceMirror = path.join(ws.destination, 'source.git');

  // The helper git runs for a fetch from that host answers from the file.
  const filled = git([`--git-dir=${sourceMirror}`, 'credential', 'fill'],
    { input: 'protocol=https\nhost=code.example.invalid\n\n' });
  assert.match(filled, /^username=reader$/m);
  assert.match(filled, /^password=read-only-value$/m);

  // What git does after a fetch succeeds or is refused leaves the file as it was.
  for (const action of ['approve', 'reject']) {
    git([`--git-dir=${sourceMirror}`, 'credential', action],
      { input: 'protocol=https\nhost=other.example.invalid\nusername=u\npassword=p\n\n' });
    git([`--git-dir=${sourceMirror}`, 'credential', action],
      { input: 'protocol=https\nhost=code.example.invalid\nusername=reader\npassword=read-only-value\n\n' });
  }
  assert.equal(fs.readFileSync(credentials, 'utf8'), stored);
});

test('fetch-code runs the mirror over the mounted, root-only source into the agents\' mirror directory', () => {
  const fetch = fs.readFileSync(path.join(PM_AGENTS, 'fetch-code'), 'utf8');
  assert.match(fetch, /^exec \/usr\/local\/lib\/pm-agents\/mirror-repositories \\\n  \/run\/pm-agents-source\/code \/var\/lib\/pm-agents\/code \\\n  "\$\(id -gn vertair\)"$/m);
  // The compose file mounts the operator's directory there, read-only, beneath
  // the directory the image makes root's alone.
  const compose = fs.readFileSync(CORE_COMPOSE, 'utf8');
  const block = compose.slice(compose.indexOf('\n  pm-agents:\n'));
  assert.match(block, /^ {6}- \.\.\/pm-agents\/code:\/run\/pm-agents-source\/code:ro$/m);
  const dockerfile = fs.readFileSync(path.join(PM_AGENTS, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /mkdir -p \/run\/pm-agents-source && chmod 0700 \/run\/pm-agents-source/);
  assert.match(dockerfile, /^COPY .* fetch-code mirror-repositories \/usr\/local\/lib\/pm-agents\/$/m);
  // The list and credential are never in the image or the repository.
  assert.ok(fs.readFileSync(path.join(PM_AGENTS, '.dockerignore'), 'utf8').split(/\s+/).includes('code'));
  const ignore = fs.readFileSync(path.join(PM_AGENTS, 'code', '.gitignore'), 'utf8').split('\n');
  assert.ok(ignore.includes('*') && ignore.includes('!.gitignore'));
});
