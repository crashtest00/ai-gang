// The runtime inside the images it ships in, for what a host process cannot
// show: the kernel's own values, the agents' users, a memory limit. A
// container runs one of the two images this host already has, or the project image that
// VERTAIR_TEST_PROJECT_IMAGE names, with the
// checkout's setup/ mounted where the runtime is deployed, the checkout's PM
// Agents session launcher over the image's, and a test's harness stand-in in
// place of the harness. No test builds an image, and each removes its
// container; one whose test was stopped first removes itself in 15 minutes.
//
// A container shares the host's network, so the test Redis and the fake of
// Core on the host's loopback answer it.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { FAST_TIMINGS, redisUrl, SETUP_DIR, waitFor } from './support.js';

const run = promisify(execFile);

// The agent and its stream that each kind of container serves, and the image.
export const CONTAINERS = {
  project: { what: 'a project container', image: process.env.VERTAIR_TEST_PROJECT_IMAGE || 'vertair-source-dev:latest', agent: 'backend-agent', suffix: 'backend' },
  pm: { what: 'the PM Agents container', image: 'vertair-core-pm-agents:latest', agent: 'pm-drafting-agent', suffix: 'pm-drafting' },
};
const LAUNCHER = '/usr/local/lib/pm-agents/session';
const HARNESS = '/usr/local/bin/claude';

const started = [];
export function removeContainers() {
  for (const name of started.splice(0)) {
    try { execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' }); } catch { /* it was never created */ }
  }
}

// Starts a container of one kind that runs nothing yet. `home` is a test's
// harness home (cancelHome); `args` are further `docker run` arguments.
// `installed` leaves the image's own harness in place of the stand-in.
export async function startContainer(kind, { home, args = [], installed = false }) {
  const { image } = CONTAINERS[kind];
  const name = `pa-test-${crypto.randomUUID().slice(0, 8)}`;
  const mounts = ['-v', `${SETUP_DIR}:/agent-docs:ro`];
  if (kind === 'pm') mounts.push('-v', `${path.join(SETUP_DIR, '..', 'services', 'pm-agents', 'session')}:${LAUNCHER}:ro`);
  mounts.push('-v', `${home.dir}:${home.dir}`);
  // The agents' users read the stand-in and append to its record.
  fs.chmodSync(home.dir, 0o777);
  fs.writeFileSync(home.record, '');
  fs.chmodSync(home.record, 0o666);
  if (!installed) {
    // The images' harness command is a link, which a mount follows to a file
    // node refuses to run as a script; hence a shell file that names it.
    const command = path.join(home.dir, 'harness-command');
    fs.writeFileSync(command, `#!/bin/sh\nexec node ${home.harness} "$@"\n`, { mode: 0o755 });
    mounts.push('-v', `${command}:${HARNESS}:ro`);
  }
  started.push(name);
  await run('docker', ['run', '-d', '--rm', '--name', name, '--init', '--network', 'host', ...mounts, ...args,
    '--entrypoint', 'sleep', image, '900']);

  const container = {
    name,
    exec: async (command, options = {}) =>
      (await run('docker', ['exec', ...(options.user ? ['-u', options.user] : []), name, ...command], { maxBuffer: 1 << 24 })).stdout,
    // Which of these processes still run in it.
    async running(pids) {
      const out = await container.exec(['sh', '-c', 'for p; do [ -d "/proc/$p" ] && echo "$p"; done; exit 0', 'sh', ...pids.map(String)]);
      return out.split('\n').filter(Boolean).map(Number);
    },
    signal: (pid, signal) => container.exec(['kill', `-${signal}`, String(pid)], { user: 'root' }),
    oomScoreAdj: async pid => Number(await container.exec(['cat', `/proc/${pid}/oom_score_adj`])),
    async state() {
      const { stdout } = await run('docker', ['inspect', '--format', '{{.State.Running}} {{.State.Pid}} {{.State.StartedAt}} {{.RestartCount}}', name]);
      return stdout.trim();
    },

    // Starts a runtime in it, as its entrypoint does: the container's user, a
    // HOME and TMPDIR of its own, and the PM Agents launcher where there is
    // one. Two runtimes of one container share both directories.
    async runtime({ project, token, core, hostname, timings = {}, umask = '027', env: extra = {} }) {
      const url = new URL(redisUrl());
      const output = [];
      const env = {
        PROJECT_NAME: project,
        REDIS_HOST: url.hostname,
        REDIS_PORT: url.port,
        AGENT_CHANNEL_SUFFIX: CONTAINERS[kind].suffix,
        HOSTNAME: hostname,
        HOME: path.join(home.dir, 'home'),
        TMPDIR: path.join(home.dir, 'tmp'),
        TEST_RECORD: home.record,
        VERTAIR_CORE_URL: core.url,
        VERTAIR_CORE_TOKEN: token,
        VERTAIR_RUNTIME_TIMINGS: JSON.stringify({ ...FAST_TIMINGS, ...timings }),
        VERTAIR_CHECKOUT_DIR: '/nonexistent', // these sessions work in no checkout
        ...(kind === 'pm' ? { VERTAIR_SESSION_LAUNCHER: LAUNCHER } : {}),
        ...extra,
      };
      const child = spawn('docker', ['exec', ...Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]), name,
        'sh', '-c', `umask ${umask}; echo "runtime pid $$"; exec node /agent-docs/runtime/main.ts`], { stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', chunk => output.push(chunk.toString()));
      child.stderr.on('data', chunk => output.push(chunk.toString()));
      const exited = new Promise(resolve => child.on('exit', resolve));
      const log = () => output.join('');
      await waitFor(() => log().includes('Consuming') || child.exitCode !== null, 60000, 'the runtime to start consuming', log);
      assert.equal(child.exitCode, null, `the runtime exited at start:\n${log()}`);
      const pid = Number(/runtime pid (\d+)/.exec(log())[1]);
      return {
        pid, log,
        async kill() {
          if (child.exitCode !== null) return;
          await container.signal(pid, 'KILL');
          await exited;
        },
      };
    },
  };
  return container;
}

// The lines of a template that make the verifier's user, as one shell command.
function userBlock() {
  const template = fs.readFileSync(path.join(SETUP_DIR, '..', 'Docker Templates', 'Dockerfile-node.template'), 'utf8');
  const [, block] = /^# The user of a verifier's session.*\n(?:#.*\n)*RUN ((?:.*\\\n)*.*)\n/m.exec(template);
  return block;
}

export const REPOSITORY_TOKEN = 'stand-in-repository-token';

// A project container as a project has one: the runtime's user has its home,
// a checkout of a bare origin at /workspace, a trees directory, a process
// manager that holds the repository token, and the Memory credentials of two
// agents. An image that lacks the verifier's user gets it from the template's
// own lines, unless `user` is false, which takes the user out.
export async function startProjectContainer({ home, user = true }) {
  const container = await startContainer('project', { home });
  const root = command => container.exec(['sh', '-c', command], { user: 'root' });
  const has = await root('[ -f /etc/sudoers.d/verifier ] && echo yes; exit 0');
  if (user && !has) await root(userBlock());
  if (!user && has) await root('rm /etc/sudoers.d/verifier; if command -v deluser > /dev/null; then deluser verifier; else userdel verifier; fi');
  await root(`mkdir -p /workspace /trees /run/secrets/memory && for agent in backend-agent frontend-agent; do echo "credential of $agent" > /run/secrets/memory/$agent; done \
    && chmod 600 /run/secrets/memory/* && chown -R vertair:vertair /workspace /trees /run/secrets/memory`);
  await container.exec(['sh', '-ec', `umask 022; mkdir -p ~/.claude/projects
    git config --global user.name test; git config --global user.email test@example.invalid
    git init --quiet --bare --initial-branch=main /tmp/origin.git
    git clone --quiet /tmp/origin.git /workspace 2> /dev/null; cd /workspace
    echo base > README; git add README; git commit --quiet -m base; git push --quiet origin HEAD:main HEAD:dev
    GH_TOKEN=${REPOSITORY_TOKEN} pm2 ping > /dev/null`]);
  const start = container.runtime;
  // The project's environment, as its compose file gives it.
  container.runtime = options => start({
    umask: '022',
    ...options,
    env: {
      HOME: '/home/vertair', TMPDIR: '/tmp', VERTAIR_CHECKOUT_DIR: '/workspace', VERTAIR_TREES_DIR: '/trees',
      GH_TOKEN: REPOSITORY_TOKEN, GITHUB_TOKEN: REPOSITORY_TOKEN, ...options.env,
    },
  });
  return container;
}
