'use strict';

// BF-025 (v7.0.1), the configuration half: Jenkins' CPU and memory caps are
// read from the environment docker compose is run in, with defaults that
// build two node-template projects at once (jenkins.yaml's numExecutors is
// 2), and the JVM heap follows the memory cap instead of being fixed.
// Read from the real docker-compose.yml and Dockerfile text.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..');
const COMPOSE = fs.readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8');
const DOCKERFILE = fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8');
const JCASC = fs.readFileSync(path.join(dir, 'jenkins.yaml'), 'utf8');

function bytes(size) {
  const m = size.match(/^(\d+(?:\.\d+)?)([kmg])?b?$/i);
  assert.ok(m, `unreadable size ${size}`);
  return Number(m[1]) * { k: 2 ** 10, m: 2 ** 20, g: 2 ** 30 }[(m[2] || '').toLowerCase()] || Number(m[1]);
}

test('the CPU and memory caps come from configuration, with defaults at least the field-proven 2 CPUs / 3 GB', () => {
  const cpus = COMPOSE.match(/^\s*cpus: '\$\{JENKINS_CPUS:-([\d.]+)\}'$/m);
  const memory = COMPOSE.match(/^\s*memory: \$\{JENKINS_MEMORY:-(\w+)\}$/m);
  assert.ok(cpus, 'cpus is not read from JENKINS_CPUS');
  assert.ok(memory, 'memory is not read from JENKINS_MEMORY');
  assert.ok(Number(cpus[1]) >= 2, `default cpus ${cpus[1]}`);
  assert.ok(bytes(memory[1]) >= 3 * 2 ** 30, `default memory ${memory[1]}`);
  assert.match(JCASC, /^\s*numExecutors: 2$/m);
});

test('the JVM heap is a share of the memory cap, not a fixed size', () => {
  const opts = DOCKERFILE.match(/^ENV JAVA_OPTS="([^"]*)"$/m);
  assert.ok(opts, 'JAVA_OPTS not set in the Dockerfile');
  assert.doesNotMatch(opts[1], /-Xmx/);
  const share = opts[1].match(/-XX:MaxRAMPercentage=([\d.]+)/);
  assert.ok(share, 'no MaxRAMPercentage');
  assert.ok(Number(share[1]) > 0 && Number(share[1]) <= 50, `heap share ${share[1]}%`);
});
