'use strict';

// Pull Request Verification REQ-10, the agent: scripts/init-project.sh enables
// the Quality Engineer in each new project, and adds it to a project that was
// registered without it, changing nothing else. The script runs through the
// real --config entrypoint, with a stand-in for `docker`.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'init-project.sh');
const MODULES = path.join(REPO_ROOT, 'setup', 'modules');
const NAME = 'quality-project';
const QE = 'quality-engineer-agent';
const CORE_AGENTS = ['refinement-agent', 'backend-agent', 'frontend-agent', 'devops-agent'];

// Runs `body` with a fresh host whose project list is `projects`.
function withHost(projects, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertair-init-quality-'));
  try {
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(root, 'projects'));
    fs.writeFileSync(path.join(bin, 'docker'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    const repository = { url: 'https://github.com/an-org/a-repo.git' };
    const platform = path.join(root, 'platform.config.json');
    fs.writeFileSync(platform, JSON.stringify({
      schemaVersion: 2, authMethod: 'api-key', project: { name: 'platform-project', type: 'web', stack: 'node-express' }, repository,
    }));
    const config = path.join(root, 'config.json');
    const list = path.join(root, 'projects.json');
    fs.writeFileSync(list, JSON.stringify({ projects }));
    fs.chmodSync(list, 0o644); // A `mode` option is cut by the caller's umask.
    const { VERTAIR_MODULES_PATH: _inherited, ...inherited } = process.env;
    const env = {
      ...inherited,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      VERTAIR_PROJECTS_DIR: path.join(root, 'projects'),
      VERTAIR_PROJECTS_CONFIG: list,
      HQ_ENV: path.join(root, 'nonexistent.env'),
      VERTAIR_CONFIG_FILE: platform,
      VERTAIR_CORE_TOKENS_DIR: path.join(root, 'core-tokens'),
      GIT_AUTHOR_NAME: 'Vertair Test', GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Vertair Test', GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    body({
      root,
      list,
      text: () => fs.readFileSync(list, 'utf8'),
      projects: () => JSON.parse(fs.readFileSync(list, 'utf8')).projects,
      // `withRepository: false` is the upgrade's own run: no repository in the file and no terminal.
      setup(more = {}, { withRepository = true } = {}) {
        fs.writeFileSync(config, JSON.stringify({ schemaVersion: 2, project: { name: NAME, type: 'web', stack: 'node-express' }, ...(withRepository && { repository }) }));
        const result = spawnSync('bash', [SCRIPT_PATH, '--config', config], { cwd: REPO_ROOT, env: { ...env, ...more }, input: withRepository ? '\ny\n' : '', encoding: 'utf8', timeout: 30000 });
        assert.equal(result.status, 0, result.stderr + result.stdout);
        return result.stdout;
      },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a new project has the Quality Engineer enabled, and neither the Archivist nor a PM Agent (REQ-10)', () => {
  withHost([], (host) => {
    host.setup();
    assert.deepEqual(host.projects().map((p) => p.agents), [[...CORE_AGENTS, QE]]);
  });
});

test('a second setup run adds only the Quality Engineer to an edited project, and a third run changes nothing (REQ-10)', () => {
  // An operator took one agent out, put another in, reordered them and set a limit.
  const edited = { name: NAME, jiraProjectKey: 'QP', limits: { sessions: 2 }, agents: ['devops-agent', 'archivist-agent', 'backend-agent'], note: 'ours' };
  const other = { name: 'another-project', jiraProjectKey: null, agents: ['backend-agent'] };
  withHost([other, edited], (host) => {
    const second = host.setup();
    assert.match(second, /added quality-engineer-agent to its agents/);
    assert.match(second, /Core and ScrumMaster read this file only when they start: restart both/);
    assert.deepEqual(host.projects(), [other, { ...edited, agents: [...edited.agents, QE] }]);
    assert.equal(fs.statSync(host.list).mode & 0o777, 0o644, 'the file keeps its mode');

    const text = host.text();
    const { mtimeMs } = fs.statSync(host.list);
    assert.doesNotMatch(host.setup(), /added quality-engineer-agent/);
    assert.equal(host.text(), text);
    assert.equal(fs.statSync(host.list).mtimeMs, mtimeMs, 'the third run does not write the file');
  });
});

test('a run whose file names no repository leaves the project\'s own repository, its branch protection included, as it was (REQ-10)', () => {
  withHost([{ name: NAME, jiraProjectKey: null, agents: ['backend-agent'] }], (host) => {
    host.setup();
    const src = path.join(host.root, 'projects', NAME, 'src');
    const git = (...args) => spawnSync('git', ['-C', src, ...args], { encoding: 'utf8' }).stdout;
    fs.writeFileSync(path.join(src, 'unfinished.txt'), 'work in hand');
    const state = () => [git('rev-parse', 'HEAD'), git('remote', '-v'), git('status', '--porcelain')];
    const before = state();
    assert.match(before[2], /unfinished\.txt/);
    fs.writeFileSync(path.join(host.root, 'bin', 'gh'), `#!/usr/bin/env bash\necho "$*" >> '${host.root}/gh.log'\n`, { mode: 0o755 });
    const env = path.join(host.root, 'hq.env');
    fs.writeFileSync(env, 'GH_TOKEN=not-a-token\n');

    host.setup({ HQ_ENV: env }, { withRepository: false });
    assert.deepEqual(state(), before);
    assert.ok(!fs.existsSync(path.join(host.root, 'gh.log')), 'GitHub is not called');
    assert.ok(host.projects()[0].agents.includes(QE));
  });
});

test('an install without the Quality Engineer\'s module adds it to no project (REQ-10)', () => {
  const project = { name: NAME, jiraProjectKey: null, agents: ['backend-agent'] };
  withHost([project], (host) => {
    const modules = path.join(host.root, 'modules');
    fs.mkdirSync(path.join(modules, 'core'), { recursive: true });
    fs.copyFileSync(path.join(MODULES, 'core', 'package.json'), path.join(modules, 'core', 'package.json'));
    const before = host.text();
    host.setup({ VERTAIR_MODULES_PATH: modules });
    assert.equal(host.text(), before);
  });
});

test('ScrumMaster does not offer the Refinement Agent the Quality Engineer of a project set up with it (REQ-10)', () => {
  withHost([], (host) => {
    host.setup();
    const script = `
      const registry = require(${JSON.stringify(path.join(REPO_ROOT, 'services', 'scrummaster', 'src', 'registry.js'))});
      console.log(JSON.stringify({
        enabled: registry.getEffectiveAgents('${NAME}').map((a) => a.id),
        offered: registry.getRefinementAssignableAgents('${NAME}').map((a) => a.id),
      }));
    `;
    const run = spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, VERTAIR_MODULES_PATH: MODULES, PROJECTS_CONFIG_PATH: host.list }, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(run.status, 0, run.stderr);
    const { enabled, offered } = JSON.parse(run.stdout.trim().split('\n').pop());
    assert.ok(enabled.includes(QE));
    assert.deepEqual(offered, CORE_AGENTS);
  });
});
