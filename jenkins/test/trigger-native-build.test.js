'use strict';

// BF-026: a refused native-build dispatch is reported as STATUS=failed with
// the error text, and the script does not poll for a run that never started.
// The real scripts/trigger-native-build.sh runs with a stub `gh` first on PATH.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'trigger-native-build.sh');

function fixture(ghBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-build-'));
  const work = path.join(root, 'work');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(path.join(work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'workflows', 'build-desktop.yml'), 'name: build\n');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env bash\necho "$@" >> "${root}/gh-calls"\n${ghBody}\n`, { mode: 0o755 });
  // A stub sleep keeps the polling path from taking real time.
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  return { root, work, bin };
}

function run({ work, bin }) {
  const r = spawnSync('bash', [SCRIPT], {
    cwd: work,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CANDIDATE_SHA: 'abc123' },
  });
  const values = {};
  for (const line of r.stdout.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) values[line.slice(0, i)] = line.slice(i + 1);
  }
  return { ...r, values };
}

test('a dispatch gh refuses prints STATUS=failed with the error text and does not poll', () => {
  const fx = fixture('if [[ "$1" == workflow ]]; then echo "HTTP 403: Resource not accessible by integration" >&2; exit 1; fi\nexit 0');
  try {
    const r = run(fx);
    assert.equal(r.status, 0);
    assert.equal(r.values.STATUS, 'failed');
    assert.equal(r.values.URL, '');
    assert.match(r.values.ERROR, /HTTP 403: Resource not accessible/);
    const calls = fs.readFileSync(path.join(fx.root, 'gh-calls'), 'utf8').trim().split('\n');
    assert.equal(calls.length, 1, `only the dispatch ran, got: ${calls.join(' | ')}`);
    assert.match(calls[0], /^workflow run build-desktop\.yml/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('an accepted dispatch still polls for the run and reports its outcome', () => {
  const fx = fixture([
    'case "$1" in',
    '  workflow) exit 0 ;;',
    '  run) case "$2" in list) echo 77 ;; watch) exit 0 ;; view) echo https://example.test/run/77 ;; esac ;;',
    'esac',
  ].join('\n'));
  try {
    const r = run(fx);
    assert.equal(r.values.STATUS, 'passed');
    assert.equal(r.values.URL, 'https://example.test/run/77');
    assert.equal(r.values.ERROR, undefined);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
