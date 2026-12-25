'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');

const jenkins = require('./jenkins');

// jenkins.js has no shared client instance (unlike jira.js's axios.create()),
// so tests mock axios.post directly rather than a module-local export.
function withJenkinsUrl(url, fn) {
  const prev = process.env.JENKINS_URL;
  if (url === undefined) delete process.env.JENKINS_URL;
  else process.env.JENKINS_URL = url;

  return fn().finally(() => {
    if (prev === undefined) delete process.env.JENKINS_URL;
    else process.env.JENKINS_URL = prev;
  });
}

// `ref` is always `{ workItemId }` (V5.2 REQ-08) — these assert the whole
// payload with `assert.deepEqual` rather than naming the retired key, so
// its absence is proven structurally.

test('triggerReleaseCandidate posts to the release-candidate webhook with the work item and project', async (t) => {
  let call = null;
  t.mock.method(axios, 'post', async (url, payload, config) => { call = { url, payload, config }; });

  await withJenkinsUrl('https://jenkins.example.com', () =>
    jenkins.triggerReleaseCandidate({ workItemId: 'wi-release-1' }, 'hello-world')
  );

  assert.equal(call.url, 'https://jenkins.example.com/generic-webhook-trigger/invoke');
  assert.deepEqual(call.payload, { workItemId: 'wi-release-1', projectName: 'hello-world' });
  assert.deepEqual(call.config, { params: { token: 'release-candidate' }, timeout: 30000 });
});

test('triggerProductionPromote posts to the production-promote webhook with the work item, project and candidate SHA', async (t) => {
  let call = null;
  t.mock.method(axios, 'post', async (url, payload, config) => { call = { url, payload, config }; });

  await withJenkinsUrl('https://jenkins.example.com', () =>
    jenkins.triggerProductionPromote({ workItemId: 'wi-release-1' }, 'hello-world', 'abc1234')
  );

  assert.equal(call.url, 'https://jenkins.example.com/generic-webhook-trigger/invoke');
  assert.deepEqual(call.payload, { workItemId: 'wi-release-1', projectName: 'hello-world', candidateSha: 'abc1234' });
  assert.deepEqual(call.config, { params: { token: 'production-promote' }, timeout: 30000 });
});

test('triggerPreviewTeardown posts to the release-preview-teardown webhook with the work item and project', async (t) => {
  let call = null;
  t.mock.method(axios, 'post', async (url, payload, config) => { call = { url, payload, config }; });

  await withJenkinsUrl('https://jenkins.example.com', () =>
    jenkins.triggerPreviewTeardown({ workItemId: 'wi-release-1' }, 'hello-world')
  );

  assert.equal(call.url, 'https://jenkins.example.com/generic-webhook-trigger/invoke');
  assert.deepEqual(call.payload, { workItemId: 'wi-release-1', projectName: 'hello-world' });
  assert.deepEqual(call.config, { params: { token: 'release-preview-teardown' }, timeout: 30000 });
});

test('triggerPullRequestRebuild posts to the pull-request-rebuild webhook with the pull request and the failed build', async (t) => {
  const calls = [];
  t.mock.method(axios, 'post', async (url, payload, config) => { calls.push({ url, payload, config }); });
  const pullRequest = { projectName: 'hello-world', changeId: '7', changeUrl: 'https://github.com/org/repo/pull/7' };

  await withJenkinsUrl('https://jenkins.example.com', async () => {
    await jenkins.triggerPullRequestRebuild({
      ...pullRequest, headCommit: 'a'.repeat(40), buildUrl: 'http://localhost:8080/job/p/job/PR-7/3/', failedStage: 'Resolve',
    });
    await jenkins.triggerPullRequestRebuild({ ...pullRequest, headCommit: null });
  });

  assert.equal(calls[0].url, 'https://jenkins.example.com/generic-webhook-trigger/invoke');
  assert.deepEqual(calls[0].payload, {
    ...pullRequest, headCommit: 'a'.repeat(40), buildUrl: 'http://localhost:8080/job/p/job/PR-7/3/', failedStage: 'Resolve',
  });
  assert.deepEqual(calls[0].config, { params: { token: 'pull-request-rebuild' }, timeout: 30000 });
  assert.deepEqual(calls[1].payload, { ...pullRequest, headCommit: '', buildUrl: '', failedStage: '' },
    'an unknown value is an empty string');
});

test('triggerPullRequestRebuild rejects when Jenkins refuses it or no address is set, and logs no trigger', async (t) => {
  const pullRequest = { projectName: 'hello-world', changeId: '7', changeUrl: 'https://github.com/org/repo/pull/7' };
  const logs = [];
  t.mock.method(console, 'log', (...args) => { logs.push(args.join(' ')); });
  t.mock.method(axios, 'post', async () => { throw new Error('Request failed with status code 404'); });

  await withJenkinsUrl('https://jenkins.example.com', () =>
    assert.rejects(() => jenkins.triggerPullRequestRebuild(pullRequest), /404/));
  await withJenkinsUrl(undefined, () =>
    assert.rejects(() => jenkins.triggerPullRequestRebuild(pullRequest), /JENKINS_URL is not set/));
  assert.deepEqual(logs, []);
});

test('a trailing slash on JENKINS_URL is stripped before appending the webhook path', async (t) => {
  let seenUrl = null;
  t.mock.method(axios, 'post', async (url) => { seenUrl = url; });

  await withJenkinsUrl('https://jenkins.example.com/', () =>
    jenkins.triggerReleaseCandidate({ workItemId: 'wi-release-1' }, 'hello-world')
  );

  assert.equal(seenUrl, 'https://jenkins.example.com/generic-webhook-trigger/invoke');
});

// Delivery Monitoring REQ-09: JENKINS_URL is required, so there is no silent
// skip. A trigger that somehow runs without it rejects and sends nothing.
test('each trigger function rejects, naming JENKINS_URL, and sends nothing when JENKINS_URL is unset', async (t) => {
  let called = false;
  t.mock.method(axios, 'post', async () => { called = true; });

  await withJenkinsUrl(undefined, async () => {
    await assert.rejects(() => jenkins.triggerReleaseCandidate({ workItemId: 'wi-release-1' }, 'hello-world'), /JENKINS_URL/);
    await assert.rejects(() => jenkins.triggerProductionPromote({ workItemId: 'wi-release-1' }, 'hello-world', 'abc1234'), /JENKINS_URL/);
    await assert.rejects(() => jenkins.triggerPreviewTeardown({ workItemId: 'wi-release-1' }, 'hello-world'), /JENKINS_URL/);
  });

  assert.equal(called, false);
});

// A CI server that accepts the connection and never answers must not hold the
// release event's stream entry: every trigger request carries a 30-second
// timeout, and the timeout's rejection reaches the caller.
test('every trigger request carries a 30-second timeout', async (t) => {
  const timeouts = [];
  t.mock.method(axios, 'post', async (_url, _payload, config) => { timeouts.push(config.timeout); });

  await withJenkinsUrl('https://jenkins.example.com', async () => {
    await jenkins.triggerReleaseCandidate({ workItemId: 'wi-release-1' }, 'hello-world');
    await jenkins.triggerProductionPromote({ workItemId: 'wi-release-1' }, 'hello-world', 'abc1234');
    await jenkins.triggerPreviewTeardown({ workItemId: 'wi-release-1' }, 'hello-world');
  });

  assert.equal(jenkins.TRIGGER_TIMEOUT_MS, 30000);
  assert.deepEqual(timeouts, [30000, 30000, 30000]);
});

test('a request that runs out of time rejects with its timeout code', async (t) => {
  t.mock.method(axios, 'post', async () => {
    throw Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' });
  });

  await assert.rejects(
    () => withJenkinsUrl('https://jenkins.example.com', () => jenkins.triggerPreviewTeardown({ workItemId: 'wi-release-1' }, 'hello-world')),
    { code: 'ECONNABORTED' }
  );
});

test('an axios rejection propagates to the caller rather than being swallowed', async (t) => {
  t.mock.method(axios, 'post', async () => { throw new Error('ECONNREFUSED'); });

  await assert.rejects(
    () => withJenkinsUrl('https://jenkins.example.com', () => jenkins.triggerReleaseCandidate({ workItemId: 'wi-release-1' }, 'hello-world')),
    /ECONNREFUSED/
  );
});

// BF-007 (v7.0.1): "Triggered …" is logged only after the request was sent
// and answered — never for one Jenkins refused. (The JENKINS_URL-unset skip
// this once also covered is gone: Delivery Monitoring REQ-09.)
function captureLogs(t) {
  const lines = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'warn', () => {});
  return lines;
}

test('no "Triggered" log is written when the request is rejected', async (t) => {
  t.mock.method(axios, 'post', async () => { throw new Error('ECONNREFUSED'); });
  const logs = captureLogs(t);

  await withJenkinsUrl('https://jenkins.example.com', async () => {
    await assert.rejects(() => jenkins.triggerProductionPromote({ workItemId: 'wi-release-1' }, 'hello-world', 'abc1234'));
  });

  assert.deepEqual(logs.filter((l) => l.includes('Triggered')), []);
});

test('each trigger logs "Triggered" once Jenkins has answered', async (t) => {
  t.mock.method(axios, 'post', async () => ({ status: 200 }));
  const logs = captureLogs(t);

  await withJenkinsUrl('https://jenkins.example.com', async () => {
    await jenkins.triggerReleaseCandidate({ workItemId: 'wi-release-1' }, 'hello-world');
    await jenkins.triggerProductionPromote({ workItemId: 'wi-release-1' }, 'hello-world', 'abc1234');
    await jenkins.triggerPreviewTeardown({ workItemId: 'wi-release-1' }, 'hello-world');
  });

  assert.deepEqual(logs.filter((l) => l.includes('Triggered')), [
    '[jenkins] Triggered release-candidate for wi-release-1 (hello-world)',
    '[jenkins] Triggered production-promote for wi-release-1 (hello-world @ abc1234)',
    '[jenkins] Triggered release-preview-teardown for wi-release-1 (hello-world)',
  ]);
});
