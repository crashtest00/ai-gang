'use strict';

// The Jenkins image builds the same thing every time and can run a Python
// project's tests (BF-066, BF-067). Read from the real plugins.txt and
// Dockerfile text: every plugin and every global npm package has one exact
// version, the image has what a Python project's Install stage needs to make
// a virtual environment, and every reference file is readable whatever the
// checkout's permissions.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..');
const PLUGINS = fs.readFileSync(path.join(dir, 'plugins.txt'), 'utf8');
const DOCKERFILE = fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8');

// The Dockerfile as instructions: comments dropped, continuation lines joined.
function instructions(text) {
  return text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
    .replace(/\\\n/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}
const STEPS = instructions(DOCKERFILE);

test('every plugin line names one exact version', () => {
  const lines = PLUGINS.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  assert.ok(lines.length > 0, 'plugins.txt lists no plugin');
  const names = new Set();
  for (const line of lines) {
    // name:version, where the version is a release, not latest, experimental,
    // a range or a URL.
    const m = line.match(/^([a-z0-9][a-z0-9._-]*):([0-9][0-9A-Za-z._+-]*)$/);
    assert.ok(m, `not an exact pin: ${line}`);
    assert.ok(!names.has(m[1]), `pinned twice: ${m[1]}`);
    names.add(m[1]);
  }
});

test('the five plugins with open advisories on December 25, 2026 are at their fixed versions', () => {
  const pins = new Map(
    PLUGINS.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.split(':')),
  );
  assert.equal(pins.get('credentials-binding'), '728.v902a_273b_8947');
  assert.equal(pins.get('github-branch-source'), '1989.v8b_98b_d4859b_7');
  assert.equal(pins.get('configuration-as-code'), '2165.vcf993974c8eb_');
  assert.equal(pins.get('git'), '5.11.1');
  assert.equal(pins.get('generic-webhook-trigger'), '2.5.2');
  // configuration-as-code 2165 needs these, which the old set did not carry.
  assert.equal(pins.get('json-api'), '20261213-235.v45ea_a_9ef118b_');
  assert.equal(pins.get('nimbus-jose-jwt-api'), '10.10-12.vd4e6d651b_7f7');
});

test('every global npm package has an exact version', () => {
  const installs = STEPS.filter((s) => /\bnpm (install|i)\b.*(\s-g\b|\s--global\b)/.test(s));
  assert.ok(installs.length > 0, 'no global npm install found');
  for (const step of installs) {
    const args = step.replace(/^.*\bnpm (?:install|i)\b/, '').split(/&&|;|\|/)[0].trim().split(/\s+/);
    const packages = args.filter((a) => !a.startsWith('-'));
    assert.ok(packages.length > 0, `no package in: ${step}`);
    for (const pkg of packages) {
      assert.match(pkg, /^(@[^/@\s]+\/)?[^@\s]+@\d+\.\d+\.\d+$/, `not an exact version: ${pkg}`);
    }
  }
  assert.ok(STEPS.some((s) => /\bnpm install -g redis@6\.4\.0\b/.test(s)), 'redis is not pinned to 6.4.0');
});

test('the apt step installs python3-pip and python3-venv', () => {
  const apt = STEPS.find((s) => /^RUN .*apt-get install -y .*\bdocker\.io\b/.test(s));
  assert.ok(apt, 'the main apt-get install step is missing');
  assert.match(apt, /\spython3-pip\s/);
  assert.match(apt, /\spython3-venv\s/);
});

test('a root step makes the reference directory readable after the last copy into it', () => {
  const copyIndex = STEPS.reduce(
    (last, s, i) => (/^COPY\s.*\s\/usr\/share\/jenkins\/ref(\/\S*)?$/.test(s) ? i : last),
    -1,
  );
  assert.ok(copyIndex >= 0, 'nothing is copied into /usr/share/jenkins/ref');
  const chmodIndex = STEPS.findIndex((s) => s === 'RUN chmod -R a+rX /usr/share/jenkins/ref');
  assert.ok(chmodIndex >= 0, 'no chmod -R a+rX /usr/share/jenkins/ref step');
  assert.ok(chmodIndex > copyIndex, 'the chmod runs before the last copy into the reference directory');
  // The steps that write into the reference directory after the chmod must
  // not exist either: a later RUN that creates files there would undo it.
  for (const s of STEPS.slice(chmodIndex + 1)) {
    assert.doesNotMatch(s, /\/usr\/share\/jenkins\/ref/, `touches the reference directory after the chmod: ${s}`);
  }
  // The user is root when the chmod runs, and the step changes no user.
  const users = STEPS.slice(0, chmodIndex).filter((s) => /^USER\s/.test(s));
  assert.equal(users.at(-1), 'USER root');
  const usersAfter = STEPS.slice(chmodIndex + 1).filter((s) => /^USER\s/.test(s));
  assert.deepEqual(usersAfter, [], 'a USER line after the chmod changes the user it leaves');
});
