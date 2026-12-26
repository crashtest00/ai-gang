'use strict';

// Pull Request Verification REQ-08 and REQ-10, in the files that build and
// start a project's container engine: its image and its two scripts, the
// entries of Docker Templates/docker-compose.template, and the step of
// scripts/init-project.sh that adds the missing ones to a project's compose
// file. The step runs in the real --config entrypoint, with stand-ins for
// `docker` and `df` and a directory in place of /sys/block. What the engine
// does once it runs needs a host where one may be started, and is not here.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'init-project.sh');
const TEMPLATES = path.join(REPO_ROOT, 'Docker Templates');
const read = file => fs.readFileSync(file, 'utf8');
const template = read(path.join(TEMPLATES, 'docker-compose.template'));

const HOST_IDS = 'id:root:x:0:0:root:/root:/bin/sh\nid:nogroup:x:65534:\nrange:someone:100000:65536\n';

// One entry of a compose file: its key's line and what is indented below it.
function entry(text, section, key) {
  const lines = text.split('\n');
  const from = lines.indexOf(`${section}:`);
  assert.notEqual(from, -1, `${section} is there`);
  let to = lines.findIndex((line, i) => i > from && /^\S/.test(line));
  if (to === -1) to = lines.length;
  const at = lines.findIndex((line, i) => i > from && i < to && line.startsWith(`  ${key}:`));
  assert.notEqual(at, -1, `${section} has ${key}`);
  let end = at + 1;
  while (end < to && (/^ {4}/.test(lines[end]))) end++;
  return lines.slice(at, end).join('\n');
}
const settings = text => text.split('\n').filter(line => !/^\s*#/.test(line)).join('\n');

function makeProject({ name = 'engine-project', compose, ids = HOST_IDS, loops = { 7: null }, freeKb = 20000000, dockerfile } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-init-engine-'));
  const projects = path.join(root, 'projects');
  const projectDir = path.join(projects, name);
  const bin = path.join(root, 'bin');
  const sys = path.join(root, 'sys-block');
  for (const dir of [projectDir, bin, sys]) fs.mkdirSync(dir, { recursive: true });
  for (const [n, file] of Object.entries(loops)) {
    fs.mkdirSync(path.join(sys, `loop${n}`, ...(file ? ['loop'] : [])), { recursive: true });
    if (file) fs.writeFileSync(path.join(sys, `loop${n}`, 'loop', 'backing_file'), file);
  }
  fs.writeFileSync(path.join(root, 'ids'), ids);
  fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env bash\necho "$*" >> '${root}/docker.log'\n[[ "$*" != *"/etc:/host-etc:ro"* ]] || cat '${root}/ids'\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'df'), `#!/usr/bin/env bash\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/x 1 1 ${freeKb} 1%% /\\n'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'platform.config.json'), JSON.stringify({
    schemaVersion: 2, authMethod: 'api-key',
    project: { name: 'platform-project', type: 'web', stack: 'node-express' },
    repository: { url: 'https://github.com/an-org/a-repo.git' },
  }));
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify({ projects: [] }));
  const config = path.join(root, 'config.json');
  fs.writeFileSync(config, JSON.stringify({
    schemaVersion: 2,
    project: { name, type: 'web', stack: 'node-express' },
    repository: { url: 'https://github.com/an-org/a-repo.git' },
  }));
  const file = path.join(projectDir, 'docker-compose.yml');
  if (compose !== undefined) fs.writeFileSync(file, compose);
  if (dockerfile !== undefined) fs.writeFileSync(path.join(projectDir, 'Dockerfile'), dockerfile);
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    VERTAIR_PROJECTS_DIR: projects,
    VERTAIR_PROJECTS_CONFIG: path.join(root, 'projects.json'),
    VERTAIR_SYS_BLOCK_DIR: sys,
    HQ_ENV: path.join(root, 'nonexistent.env'),
    VERTAIR_CONFIG_FILE: path.join(root, 'platform.config.json'),
    VERTAIR_CORE_TOKENS_DIR: path.join(root, 'core-tokens'),
    GIT_AUTHOR_NAME: 'Vertair Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Vertair Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  return {
    root, projects, projectDir, file,
    compose: () => read(file),
    dockerCalls: () => read(path.join(root, 'docker.log')),
    setup() {
      const result = spawnSync('bash', [SCRIPT_PATH, '--config', config], { cwd: REPO_ROOT, env, input: '\ny\n', encoding: 'utf8', timeout: 30000 });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      return result.stdout + result.stderr;
    },
  };
}

function withProject(options, body) {
  const project = makeProject(options);
  try { return body(project); } finally { fs.rmSync(project.root, { recursive: true, force: true }); }
}

// Every line of `before` is in `after`, in its order; returns what is new.
function added(before, after) {
  const old = before.replace(/\n$/, '').split('\n');
  const fresh = [];
  for (const line of after.replace(/\n$/, '').split('\n')) {
    if (old.length && line === old[0]) old.shift();
    else fresh.push(line);
  }
  assert.deepEqual(old, [], 'every line of the file is still there, in order');
  return fresh;
}

// ---- the engine's files ----

test('REQ-08: the engine is not privileged, has no host socket, no network of the install, no .env, and the settings the proof ran with', () => {
  const engine = settings(entry(template, 'services', 'engine'));
  const disk = settings(entry(template, 'services', 'engine-disk'));
  for (const service of [engine, disk]) {
    assert.doesNotMatch(service, /privileged|docker\.sock|env_file|vertair|network_mode: host|pid:|ipc:|userns/);
    assert.match(service, /^ {4}cap_drop: \[ALL\]$/m);
    assert.match(service, /^ {4}read_only: true$/m);
  }
  assert.match(engine, /^ {4}networks: \[engine\]$/m);
  assert.match(engine, /^ {4}cap_add: \[SETUID, SETGID, SETPCAP, NET_ADMIN\]$/m);
  assert.match(engine, /^ {4}devices: \["\/dev\/net\/tun:\/dev\/net\/tun"\]$/m);
  assert.deepEqual(engine.match(/^ {6}- [\s\S]*?$/gm).filter(line => /seccomp|unconfined/.test(line)).map(line => line.trim()), [
    '- "seccomp=../../Docker Templates/engine/seccomp.json"', '- apparmor=unconfined', '- systempaths=unconfined',
  ]);
  assert.deepEqual(engine.slice(engine.indexOf('    volumes:')).split('\n').slice(1, 3).map(line => line.trim()), [
    '- engine-data:/home/rootless/.local/share/docker:nocopy', '- engine-certs:/certs',
  ], 'its two volumes and no directory of the host');
  assert.match(disk, /^ {4}network_mode: none$/m);
  assert.match(disk, /^ {4}volumes:\n {6}- \.\/engine-disk:\/disk$/m);
  assert.match(template, /^ {2}engine: \{\}$/m, 'a network of the project, not an external one');
  assert.doesNotMatch(settings(entry(template, 'services', 'dev')), /DOCKER_|docker\.sock/, 'the project container has no engine address of its own');
});

test('REQ-08: the limits on memory, processors, processes and disk are for the whole engine', () => {
  const engine = settings(entry(template, 'services', 'engine'));
  for (const line of ['mem_limit: 2g', 'memswap_limit: 2g', 'cpus: 2', 'pids_limit: 1024']) assert.ok(engine.includes(`    ${line}\n`), line);
  assert.match(entry(template, 'volumes', 'engine-data'), /driver_opts: \{type: ext4, device: \/dev\/loop7, o: nodev\}/);
  assert.match(engine, /engine-disk:\n {8}condition: service_completed_successfully/, 'the disk is attached first, or the engine does not start');
});

test('REQ-08: the compose template says that a public address of the host must be named', () => {
  const engine = entry(template, 'services', 'engine');
  assert.match(engine, /with a PUBLIC address must name it here[\s\S]*\n {6}ENGINE_BLOCK_ALSO: ""/);
});

test('REQ-08: the seccomp profile refuses by default', () => {
  const profile = JSON.parse(read(path.join(TEMPLATES, 'engine', 'seccomp.json')));
  assert.equal(profile.defaultAction, 'SCMP_ACT_ERRNO');
});

// Runs the entrypoint with stand-ins that record what it calls; `fail` names
// a command line that fails.
function entrypoint({ mount = '/dev/loop7 /home/rootless/.local/share/docker ext4 rw 0 0', fail = 'nothing', also = '', owned = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-engine-entry-'));
  try {
    const data = path.join(dir, owned ? 'data' : 'missing');
    if (owned) fs.mkdirSync(data);
    fs.writeFileSync(path.join(dir, 'mounts'), `${mount.replace('/home/rootless/.local/share/docker', data)}\n`);
    for (const name of ['iptables', 'ip6tables']) {
      fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho "${name} $*" >> '${dir}/calls'\ncase "${name} $*" in *'${fail}'*) echo refused >&2; exit 1;; esac\n`, { mode: 0o755 });
    }
    fs.writeFileSync(path.join(dir, 'setpriv'), `#!/bin/sh\necho "setpriv $*" | head -n 1 >> '${dir}/calls'\nwhile [ "$1" != sh ]; do shift; done\nexec "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'dockerd-entrypoint.sh'), `#!/bin/sh\nprintf '%s\\n' "flags $DOCKERD_ROOTLESS_ROOTLESSKIT_FLAGS" started >> '${dir}/calls'\n`, { mode: 0o755 });
    const script = read(path.join(TEMPLATES, 'engine', 'engine-entrypoint.sh'))
      .replace('data=/home/rootless/.local/share/docker', `data='${data}'`)
      .replace('/proc/mounts', path.join(dir, 'mounts'))
      .replace('/usr/local/bin/dockerd-entrypoint.sh', path.join(dir, 'dockerd-entrypoint.sh'));
    const run = spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, ENGINE_BLOCK_ALSO: also } });
    const calls = fs.existsSync(path.join(dir, 'calls')) ? read(path.join(dir, 'calls')).trim().split('\n') : [];
    return { status: run.status, stderr: run.stderr, calls };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('REQ-08: the engine starts only after every private and link-local range, and each address named, is refused, and the right to change the rules is given up', () => {
  const { status, stderr, calls } = entrypoint({ also: '203.0.113.7 198.51.100.0/24' });
  assert.equal(status, 0, stderr);
  const refused = calls.filter(call => call.endsWith('-j REJECT')).map(call => call.split(' ')[4]);
  assert.deepEqual(refused, ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4', '240.0.0.0/4', '203.0.113.7', '198.51.100.0/24']);
  assert.ok(calls.includes('ip6tables -P OUTPUT DROP'));
  assert.match(calls.at(-3), /^setpriv --reuid=300000 --regid=300000 .*--inh-caps=-all --bounding-set=-net_admin,-setpcap/);
  assert.equal(calls.at(-1), 'started');
});

test('REQ-08: the engine forwards ports without the mode that stalls connections of verifiers that run at once', () => {
  assert.equal(entrypoint().calls.at(-2), 'flags --source-ip-transparent=false');
});

test('REQ-08: the engine does not start when any one rule cannot be put in place', () => {
  for (const rule of ['iptables -F OUTPUT', '-d 10.0.0.0/8', '-d 203.0.113.7', 'ip6tables -P OUTPUT DROP']) {
    const { status, calls } = entrypoint({ fail: rule, also: '203.0.113.7' });
    assert.notEqual(status, 0, rule);
    assert.ok(!calls.includes('started'), rule);
  }
});

test('REQ-08: the engine does not start when its data is not on its own disk file', () => {
  for (const mount of ['/dev/sda1 /home/rootless/.local/share/docker ext4 rw 0 0', 'tmpfs /home/rootless/.local/share/docker tmpfs rw 0 0', '/dev/loop7 /elsewhere ext4 rw 0 0']) {
    const { status, stderr, calls } = entrypoint({ mount });
    assert.notEqual(status, 0, mount);
    assert.match(stderr, /not on the project's disk file.*does not start/);
    assert.deepEqual(calls, [], 'refused before anything else');
  }
  const foreign = entrypoint({ owned: false });
  assert.notEqual(foreign.status, 0);
  assert.match(foreign.stderr, /is not the disk of this engine/);
  assert.ok(!foreign.calls.includes('started'));
});

// Runs the disk helper with stand-ins. `attached` is the content the loop
// device already holds, or null for a free one.
function diskHelper(dir, { attached = null, room = true } = {}) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(dir, 'calls');
  fs.rmSync(log, { force: true });
  const device = path.join(dir, 'device');
  if (attached) fs.writeFileSync(device, attached); else fs.rmSync(device, { force: true });
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\n${body}\n`, { mode: 0o755 });
  stub('fallocate', room ? 'truncate -s 4096 "$3"' : 'truncate -s 10 "$3"; exit 1');
  stub('mkfs.ext4', 'for last; do :; done; printf "id-of-this-disk!" | dd of="$last" bs=1 seek=1128 conv=notrunc 2>/dev/null');
  stub('losetup', `[ $# -gt 1 ] || [ -e '${device}' ]`);
  const image = path.join(dir, 'engine.img');
  const run = spawnSync('/bin/sh', [path.join(TEMPLATES, 'engine', 'engine-disk.sh'), device, image], { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}` } });
  return { status: run.status, stderr: run.stderr, calls: read(log).trim().split('\n'), image, device };
}

test('REQ-08: the disk helper makes the disk file once, reserved in full and owned by the engine\'s user, and attaches it at each start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-engine-disk-'));
  try {
    const first = diskHelper(dir);
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(first.calls, [
      `fallocate -l 6442450944 ${first.image}.new`,
      `mkfs.ext4 -q -E nodiscard,root_owner=300000:300000 ${first.image}.new`,
      `losetup ${first.device}`, `losetup ${first.device} ${first.image}`,
    ]);
    const made = fs.readFileSync(first.image);
    const again = diskHelper(dir, { attached: made });
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(again.calls, [`losetup ${first.device}`], 'attached already: nothing to do');
    const afterRestart = diskHelper(dir);
    assert.deepEqual(afterRestart.calls, [`losetup ${first.device}`, `losetup ${first.device} ${first.image}`], 'attached again, not made again');
    assert.deepEqual(fs.readFileSync(first.image), made);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('REQ-08: the disk helper fails, so the engine does not start, when the device holds another file or the host has no room', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-engine-disk-'));
  try {
    const full = diskHelper(dir, { room: false });
    assert.notEqual(full.status, 0);
    assert.match(full.stderr, /no room for a disk file/);
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('engine.img')), [], 'no part of a file is left');
    diskHelper(dir);
    for (const other of [Buffer.alloc(4096, 'x'), Buffer.from('short')]) {
      const taken = diskHelper(dir, { attached: other });
      assert.notEqual(taken.status, 0);
      assert.match(taken.stderr, /holds another file\. Name a free loop device/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the image templates ----

const START = '# The browser that checks a running page';
function blockOf(text) {
  const start = text.indexOf(START);
  assert.notEqual(start, -1, 'the block is there');
  return text.slice(start, text.indexOf('\n\n', start) + 1);
}
const dockerfile = name => read(path.join(TEMPLATES, `Dockerfile-${name}.template`));

test('REQ-08: each image template installs the browser, its driver and the engine\'s client as root, outside every home folder', () => {
  const engineImage = /^FROM (\S+)$/m.exec(read(path.join(TEMPLATES, 'engine', 'Dockerfile')))[1];
  assert.match(engineImage, /^docker:[\d.]+-dind-rootless@sha256:[0-9a-f]{64}$/);
  for (const name of ['node', 'python', 'tauri']) {
    const text = dockerfile(name);
    const block = blockOf(text);
    assert.equal(block, blockOf(dockerfile('node')), `${name} has the same lines`);
    assert.match(block, /apk add --no-cache chromium-headless-shell/);
    assert.match(block, /apt-get install -y --no-install-recommends chromium-headless-shell/);
    assert.match(block, /npm install -g playwright-core@\d+\.\d+\.\d+$/m);
    const copies = [...block.matchAll(/^COPY --from=(\S+) (\S+) (\S+)$/gm)];
    assert.deepEqual(copies.map(copy => copy[1]), [engineImage, engineImage], 'the client is the engine\'s own version');
    assert.deepEqual(copies.map(copy => copy[3]), ['/usr/local/bin/docker', '/usr/local/libexec/docker/cli-plugins/docker-buildx']);
    assert.doesNotMatch(block, /\/home|\/root/);
    const users = [...text.matchAll(/^USER (\S+)$/gm)];
    const at = text.indexOf(START);
    assert.ok(at < users.at(-1).index, 'before the last USER line');
    assert.notEqual(users.filter(user => user.index < at).at(-1)?.[1] ?? 'root', 'vertair', 'the block runs as root');
  }
});

test('REQ-10: setup prints the build file\'s missing lines, says what is unverifiable until then, and leaves the file as it was', () => {
  const whole = dockerfile('node');
  const old = whole.replace(`${blockOf(whole)}\n`, '');
  withProject({ dockerfile: old }, project => {
    const said = project.setup();
    assert.equal(said.split(blockOf(whole)).length, 2, said);
    assert.match(said, /reports what needs either as `unverifiable` until you add these lines/);
    assert.equal(read(path.join(project.projectDir, 'Dockerfile')), old);
  });
  withProject({ dockerfile: whole }, project => assert.ok(!project.setup().includes(START)));
});

// ---- the add-only step ----

test('REQ-08/REQ-10: a new project gets the engine: the template\'s entries, the certificate mount and the engine\'s network', () => {
  withProject({}, project => {
    const said = project.setup();
    assert.match(said, /Updated: .*added the project's container engine, on \/dev\/loop7/);
    assert.match(said, /public address, name it in ENGINE_BLOCK_ALSO/);
    const made = project.compose();
    for (const [section, key] of [['services', 'engine-disk'], ['services', 'engine'], ['networks', 'engine'], ['volumes', 'engine-data'], ['volumes', 'engine-certs']]) {
      assert.equal(entry(made, section, key), entry(template, section, key), `${section}.${key}`);
    }
    const dev = entry(made, 'services', 'dev');
    assert.match(dev, /\n {6}- \.\/trees:\/trees\n {6}- engine-certs:\/engine-certs:ro\n/);
    assert.match(dev, /\n {4}networks:\n {6}- vertair\n {6}- engine$/);
    assert.ok(fs.statSync(path.join(project.projectDir, 'engine-disk')).isDirectory());
    project.setup();
    assert.equal(project.compose(), made, 'the next run changes nothing');
  });
});

const OPERATOR = `# our own file
services:
  dev:
    build: .   # built here
    env_file: .env
    volumes:
      - ./src:/workspace
      - ./trees:/trees
      - ./extra:/extra

    networks:
      - vertair   # the install
      - ours
    ports: ["8080:80"]
  db:
    image: postgres:16
    # note

# the networks
networks:
  vertair:
    external: true
  ours: {}
x-custom: {a: 1}
`;

test('REQ-10: on a compose file an operator edited, setup adds only the missing parts, and a further run changes nothing', () => {
  withProject({ compose: OPERATOR }, project => {
    project.setup();
    const second = project.compose();
    const fresh = added(OPERATOR, second);
    const parts = [['services', 'engine-disk'], ['services', 'engine'], ['networks', 'engine'], ['volumes', 'engine-data'], ['volumes', 'engine-certs']];
    const expected = ['      - engine-certs:/engine-certs:ro', '      - engine', ...parts.flatMap(([section, key]) => entry(template, section, key).split('\n')), 'volumes:'];
    assert.deepEqual(fresh.filter(line => line).sort(), expected.sort(), 'the engine\'s entries and nothing else');
    assert.match(second, /- ours\n {6}- engine\n {4}ports:/);
    project.setup();
    assert.equal(project.compose(), second);
  });
});

test('REQ-10: setup adds back one missing entry, with the loop device the file already names', () => {
  withProject({ loops: { 5: null } }, project => {
    project.setup();
    const whole = project.compose();
    assert.match(whole, /\/dev\/loop5/);
    assert.doesNotMatch(whole, /\/dev\/loop7/);
    const data = `${entry(whole, 'volumes', 'engine-data')}\n`;
    fs.writeFileSync(project.file, whole.replace(data, ''));
    fs.rmSync(path.join(project.root, 'sys-block'), { recursive: true });
    project.setup();
    assert.deepEqual(project.compose().split('\n').sort(), whole.split('\n').sort());
    assert.equal(entry(project.compose(), 'volumes', 'engine-data'), data.trimEnd());
  });
});

test('REQ-10: a file with another indentation, no networks for its container and no volumes section gets each part in its place', () => {
  const compose = 'services:\n    dev:\n        build: .\n        volumes:\n            - ./src:/workspace\n            - ./trees:/trees\n';
  withProject({ compose }, project => {
    project.setup();
    const made = project.compose();
    added(compose, made);
    assert.ok(made.startsWith(`${compose}            - engine-certs:/engine-certs:ro\n        networks:\n          - default\n          - engine\n\n    engine-disk:\n`), made.slice(0, 400));
    assert.match(made, /^ {4}engine:$/m);
    assert.match(made, /\nnetworks:\n {2}engine: \{\}\n\nvolumes:\n {2}engine-data:\n/);
    project.setup();
    assert.equal(project.compose(), made);
  });
});

test('REQ-10: a file with no safe place for a part is left as it was, and setup says what to add by hand', () => {
  const variants = [
    OPERATOR.replace('networks:\n      - vertair   # the install\n      - ours', 'networks: [vertair, ours]'),
    OPERATOR.replace('networks:\n      - vertair   # the install\n      - ours', 'network_mode: host'),
    OPERATOR.replace('# the networks\nnetworks:\n  vertair:\n    external: true\n  ours: {}', 'networks: {vertair: {external: true}, ours: {}}'),
    OPERATOR.replace('  dev:', '  app:'),
  ];
  for (const compose of variants) {
    withProject({ compose }, project => {
      const said = project.setup();
      assert.equal(project.compose(), compose);
      assert.match(said, /was not added to .*\n.*\n\s+Add by hand what it lacks/);
      assert.match(said, /`unverifiable`/);
    });
  }
});

test('REQ-08: setup does not add an engine whose numbers it cannot confirm to be free on the host', () => {
  const taken = [
    '', `${HOST_IDS}id:someone:x:300000:300000::/:/bin/sh\n`, `${HOST_IDS}id:agroup:x:365536:\n`, `${HOST_IDS}range:someone:296608:65536\n`,
  ];
  for (const ids of taken) {
    withProject({ ids }, project => {
      const said = project.setup();
      assert.match(said, /not added[\s\S]*from 300000 to 365536/, ids);
      assert.doesNotMatch(project.compose(), /engine-\w+:/);
    });
  }
  withProject({ ids: `${HOST_IDS}range:someone:234464:65536\nid:next:x:365537:\n` }, project => {
    assert.match(project.setup(), /added the project's container engine/, 'numbers beside the range are no matter');
    assert.match(project.dockerCalls(), /run --rm --network none --cap-drop ALL --user 65534:65534 .*-v \/etc:\/host-etc:ro/);
  });
});

test('REQ-08: each project gets a loop device of its own, and none that is in use', () => {
  withProject({ loops: { 7: '/some/file', 6: null, 5: null } }, project => {
    const other = path.join(project.projects, 'another');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'docker-compose.yml'), 'devices: ["/dev/loop6:/dev/loop6"]\n');
    assert.match(project.setup(), /on \/dev\/loop5/);
  });
  withProject({ loops: { 7: '/some/file' } }, project => {
    assert.match(project.setup(), /no free loop device[\s\S]*sudo modprobe loop/);
    assert.doesNotMatch(project.compose(), /engine-\w+:/);
  });
});

test('REQ-08: setup does not add an engine to a host with no room for its disk', () => {
  withProject({ freeKb: 7340031 }, project => {
    assert.match(project.setup(), /has less than 7 GB free/);
    assert.doesNotMatch(project.compose(), /engine-\w+:/);
  });
});
