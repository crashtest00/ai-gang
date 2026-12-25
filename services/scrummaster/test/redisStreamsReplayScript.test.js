'use strict';

// scripts/redis-streams-replay.js, run as an operator runs it. No Redis answers
// at the address it gets, so a refusal must come before it connects.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'redis-streams-replay.js');
const replay = stream => spawnSync(process.execPath, [SCRIPT, stream, '1719000000000-0'], {
  encoding: 'utf8', timeout: 3000, env: { ...process.env, REDIS_HOST: '127.0.0.1', REDIS_PORT: '1' },
});

test('an agent\'s dead-lettered dispatch is refused, and the person is told to move its item to ready', () => {
  const { status, stderr } = replay('vertair:agent:hello-world:backend:dead');
  assert.equal(status, 1);
  assert.match(stderr, /move the work item to `ready`/);
});

test('a gateway stream is not refused', () => {
  const { stderr } = replay('vertair:gateway:hello-world:dead');
  assert.match(stderr, /Redis error/);
  assert.doesNotMatch(stderr, /ready/);
});
