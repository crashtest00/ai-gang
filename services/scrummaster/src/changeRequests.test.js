'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { readChangeRequests, readChangeRequest, startChangeRequestChecks, CHECK_INTERVAL_MS } = require('./changeRequests');

// The stand-in change request source is a local HTTP server that answers the
// binding's query. No test reaches GitHub, and no test uses a real token.

const REPO = { owner: 'acme', repo: 'widgets' };
const PR = (n, mergeable, head = `head${n}`) => ({ url: `https://github.com/acme/widgets/pull/${n}`, headRefOid: head, mergeable });

let tokenCount = 0;
const newToken = () => `stand-in-token-${process.pid}-${++tokenCount}`;

function page(nodes, { next = null, integrationHead = 'int1' } = {}) {
  return {
    status: 200,
    body: { data: { rateLimit: { limit: 5000, cost: 1, remaining: 4999, resetAt: 'x' }, repository: {
      pullRequests: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes },
      ref: { target: { oid: integrationHead } },
    } } },
  };
}

async function standIn(answer) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
      const request = { authorization: req.headers.authorization, ...(raw ? { body: JSON.parse(raw) } : { address: `${req.method} ${req.url}` }) };
      requests.push(request);
      const reply = await answer(request, requests.length);
      res.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.headers || {}) });
      res.end(JSON.stringify(reply.body || {}));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, url: `http://127.0.0.1:${server.address().port}/graphql`, close: () => new Promise(resolve => server.close(resolve)) };
}

// Projects live under PROJECTS_BASE_PATH/<name>/.env, as on ScrumMaster's mount.
function projectsWith(t, envs) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-projects-'));
  for (const [name, text] of Object.entries(envs)) {
    fs.mkdirSync(path.join(base, name));
    if (text !== null) fs.writeFileSync(path.join(base, name, '.env'), text);
  }
  const prev = process.env.PROJECTS_BASE_PATH;
  process.env.PROJECTS_BASE_PATH = base;
  t.after(() => {
    if (prev === undefined) delete process.env.PROJECTS_BASE_PATH;
    else process.env.PROJECTS_BASE_PATH = prev;
    fs.rmSync(base, { recursive: true, force: true });
  });
}

// Everything the code under test writes to the console, to search for the token.
function captureConsole(t) {
  const lines = [];
  for (const level of ['log', 'warn', 'error', 'info']) {
    t.mock.method(console, level, (...args) => { lines.push(args.map(String).join(' ')); });
  }
  return lines;
}

// Real I/O answers on its own time, so a test waits for its condition, up to 3 s.
async function until(condition) {
  for (let i = 0; i < 300 && !condition(); i++) await new Promise(r => setTimeout(r, 10));
}

const envOf = token => `PROJECT_NAME=p\nGH_TOKEN=${token}\nGITHUB_URL=\n`;

test('REQ-01: a check makes one request and returns the pull requests, their merge states and the integration head', async (t) => {
  const token = newToken();
  projectsWith(t, { alpha: envOf(token) });
  const source = await standIn(() => page([PR(1, 'CONFLICTING'), PR(2, 'MERGEABLE')], { integrationHead: 'abc' }));
  t.after(source.close);

  const result = await readChangeRequests('alpha', { repository: REPO, apiUrl: source.url });

  assert.deepEqual(result, {
    ok: true,
    integrationHead: 'abc',
    changeRequests: [
      { url: 'https://github.com/acme/widgets/pull/1', headCommit: 'head1', mergeState: 'conflicting', hasBuild: null },
      { url: 'https://github.com/acme/widgets/pull/2', headCommit: 'head2', mergeState: 'mergeable', hasBuild: null },
    ],
  });
  assert.equal(source.requests.length, 1);
  assert.equal(source.requests[0].authorization, `Bearer ${token}`);
  assert.deepEqual(source.requests[0].body.variables, { owner: 'acme', name: 'widgets', base: 'dev', ref: 'refs/heads/dev', after: null });
});

test('REQ-01: one further request for each further page, and the integration head comes from the first', async (t) => {
  projectsWith(t, { alpha: envOf(newToken()) });
  const source = await standIn((req, n) => n === 1
    ? page([PR(1, 'MERGEABLE')], { next: 'cursor-1', integrationHead: 'first' })
    : page([PR(2, 'CONFLICTING')], { integrationHead: 'second' }));
  t.after(source.close);

  const result = await readChangeRequests('alpha', { repository: REPO, apiUrl: source.url });

  assert.equal(source.requests.length, 2);
  assert.equal(source.requests[1].body.variables.after, 'cursor-1');
  assert.equal(result.integrationHead, 'first');
  assert.deepEqual(result.changeRequests.map(c => c.url.split('/').pop()), ['1', '2']);
});

test('REQ-01: one request at start-up and 12 more in the next hour, with a controlled clock', async (t) => {
  projectsWith(t, { alpha: envOf(newToken()) });
  const source = await standIn(() => page([]));
  t.after(source.close);
  t.mock.timers.enable({ apis: ['setInterval'] });

  const finished = [];
  const checks = startChangeRequestChecks({
    projects: () => ['alpha'],
    check: name => readChangeRequests(name, { repository: REPO, apiUrl: source.url }).then(r => finished.push(r)),
  });
  t.after(checks.stop);
  // A tick is made only after the previous check has ended, as it would be in five minutes.
  const settle = count => until(() => finished.length >= count);

  await settle(1);
  assert.equal(source.requests.length, 1);
  for (let i = 1; i <= 12; i++) {
    t.mock.timers.tick(CHECK_INTERVAL_MS);
    await settle(1 + i);
  }
  assert.equal(CHECK_INTERVAL_MS, 5 * 60 * 1000);
  assert.equal(source.requests.length, 13);
});

test('REQ-01: no second check of a project starts while its previous check is still running', async (t) => {
  projectsWith(t, { alpha: envOf(newToken()), beta: envOf(newToken()) });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const source = await standIn(async (req) => {
    // alpha's answer is slow; beta's is immediate.
    if (req.authorization === alphaAuth) await held;
    return page([]);
  });
  t.after(source.close);
  t.after(() => release());
  const alphaAuth = `Bearer ${fs.readFileSync(path.join(process.env.PROJECTS_BASE_PATH, 'alpha', '.env'), 'utf8').match(/GH_TOKEN=(\S+)/)[1]}`;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const wait = until;
  const count = auth => source.requests.filter(r => r.authorization === auth).length;
  const betaAuth = `Bearer ${fs.readFileSync(path.join(process.env.PROJECTS_BASE_PATH, 'beta', '.env'), 'utf8').match(/GH_TOKEN=(\S+)/)[1]}`;

  const done = [];
  const checks = startChangeRequestChecks({
    projects: () => ['alpha', 'beta'],
    check: name => readChangeRequests(name, { repository: REPO, apiUrl: source.url }).then(() => done.push(name)),
  });
  t.after(checks.stop);
  await wait(() => count(alphaAuth) === 1 && done.includes('beta'));

  t.mock.timers.tick(CHECK_INTERVAL_MS);
  await wait(() => count(betaAuth) === 2);
  assert.equal(count(alphaAuth), 1, 'alpha is still running, so its tick starts nothing');
  assert.equal(count(betaAuth), 2, 'beta is not held up by alpha');

  release();
  await wait(() => done.includes('alpha'));
  t.mock.timers.tick(CHECK_INTERVAL_MS);
  await wait(() => count(alphaAuth) === 2);
  assert.equal(count(alphaAuth), 2);
});

test('REQ-01: a check that rejects is logged, and the next tick checks again', async (t) => {
  const lines = captureConsole(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  let calls = 0;
  const checks = startChangeRequestChecks({
    projects: () => ['alpha'],
    check: async () => { calls++; throw new Error('boom'); },
  });
  t.after(checks.stop);
  await new Promise(r => setImmediate(r));
  t.mock.timers.tick(CHECK_INTERVAL_MS);
  await new Promise(r => setImmediate(r));
  assert.equal(calls, 2);
  assert.ok(lines.some(l => l.includes('alpha') && l.includes('boom')));
});

test('REQ-02: a rate limit that names a time stops every request with that token until then, for a second project too', async (t) => {
  const token = newToken();
  projectsWith(t, { alpha: envOf(token), beta: envOf(token) });
  captureConsole(t);
  let clock = 1_000_000_000_000;
  const now = () => clock;
  const source = await standIn(() => ({
    status: 200,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String((clock + 20 * 60 * 1000) / 1000) },
    body: { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] },
  }));
  t.after(source.close);
  const read = name => readChangeRequests(name, { repository: REPO, apiUrl: source.url, now });

  const first = await read('alpha');
  assert.equal(first.ok, false);
  assert.equal(first.failure, 'rate-limited');
  assert.equal(first.until, clock + 20 * 60 * 1000);
  assert.equal(source.requests.length, 1);

  clock += 19 * 60 * 1000;
  assert.equal((await read('alpha')).failure, 'rate-limited');
  assert.equal((await read('beta')).failure, 'rate-limited');
  assert.equal(source.requests.length, 1, 'no request for either project inside the 20 minutes');

  clock += 60 * 1000;
  await read('beta');
  assert.equal(source.requests.length, 2, 'a request is made again once the time has come');
});

test('REQ-02: a rate limit with no time stops requests for one minute; retry-after gives seconds', async (t) => {
  const tokenA = newToken();
  const tokenB = newToken();
  projectsWith(t, { alpha: envOf(tokenA), beta: envOf(tokenB) });
  captureConsole(t);
  let clock = 5_000_000_000_000;
  const now = () => clock;
  const source = await standIn(req => req.authorization === `Bearer ${tokenA}`
    ? { status: 200, body: { errors: [{ message: 'You have exceeded a secondary rate limit.' }] } }
    : { status: 403, headers: { 'retry-after': '90' }, body: { message: 'secondary rate limit' } });
  t.after(source.close);
  const read = name => readChangeRequests(name, { repository: REPO, apiUrl: source.url, now });

  const a = await read('alpha');
  assert.equal(a.failure, 'rate-limited');
  assert.equal(a.until, clock + 60 * 1000);
  clock += 59 * 1000;
  await read('alpha');
  assert.equal(source.requests.length, 1);
  clock += 1000;
  await read('alpha');
  assert.equal(source.requests.length, 2);

  const b = await read('beta');
  assert.equal(b.failure, 'rate-limited');
  assert.equal(b.until, clock + 90 * 1000);
});

test('REQ-02: a project with no token, an empty token or no repository is logged and skipped, and others are still checked', async (t) => {
  const lines = captureConsole(t);
  projectsWith(t, { none: null, blank: 'GH_TOKEN=\n', other: 'JIRA_TOKEN=x\n', good: envOf(newToken()) });
  const source = await standIn(() => page([PR(1, 'MERGEABLE')]));
  t.after(source.close);
  const read = (name, repository = REPO) => readChangeRequests(name, { repository, apiUrl: source.url });

  for (const name of ['none', 'blank', 'other', 'missing-directory']) {
    const result = await read(name);
    assert.equal(result.failure, 'no-token');
    assert.ok(lines.some(l => l.includes(name) && l.includes('no-token')), `${name} is logged by name with its cause`);
  }
  assert.equal((await read('good', null)).failure, 'no-repository');
  assert.ok(lines.some(l => l.includes('good') && l.includes('no-repository')));
  assert.equal(source.requests.length, 0);

  assert.equal((await read('good')).ok, true);
});

test('REQ-02: any other failure is a named failure with no retry', async (t) => {
  projectsWith(t, { alpha: envOf(newToken()), beta: envOf(newToken()), gamma: envOf(newToken()) });
  captureConsole(t);
  const statuses = { 1: 502, 2: 200, 3: 200 };
  const source = await standIn((req, n) => n === 3
    ? { status: 200, body: { data: { repository: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }] } }
    : { status: statuses[n], body: { unexpected: true } });
  t.after(source.close);
  const read = name => readChangeRequests(name, { repository: REPO, apiUrl: source.url });

  for (const name of ['alpha', 'beta', 'gamma']) {
    const result = await read(name);
    assert.equal(result.ok, false);
    assert.equal(result.failure, 'request-failed');
  }
  assert.equal(source.requests.length, 3, 'one request each: nothing is retried within a check');

  await source.close();
  const down = await read('alpha');
  assert.equal(down.failure, 'request-failed');
});

test('REQ-02: the token is in no log line, failure, cause or result of the run', async (t) => {
  const token = newToken();
  projectsWith(t, { alpha: envOf(token), beta: envOf(token), gone: envOf(token) });
  const lines = captureConsole(t);
  const answers = [
    // the source echoes the token back in a failure body
    { status: 500, body: { message: `bad credentials ${token}` } },
    { status: 200, body: { errors: [{ type: 'RATE_LIMITED', message: `limit for ${token}` }] } },
  ];
  const source = await standIn((req, n) => answers[n - 1] || page([PR(1, 'CONFLICTING')]));
  const outputs = [];
  outputs.push(await readChangeRequests('alpha', { repository: REPO, apiUrl: source.url }));
  outputs.push(await readChangeRequests('beta', { repository: REPO, apiUrl: source.url }));
  outputs.push(await readChangeRequests('beta', { repository: REPO, apiUrl: source.url }));
  await source.close();
  outputs.push(await readChangeRequests('gone', { repository: REPO, apiUrl: source.url, now: () => Date.now() + 3600_000 }));

  const everything = JSON.stringify(outputs) + lines.join('\n');
  assert.ok(lines.length >= 3, 'the failures were logged');
  assert.equal(everything.includes(token), false);
  assert.equal(everything.includes('stand-in-token'), false);
});

test('REQ-04: conflicting, mergeable and unknown are told apart, and any other value reads as unknown', async (t) => {
  projectsWith(t, { alpha: envOf(newToken()) });
  const source = await standIn(() => page([
    PR(1, 'CONFLICTING'), PR(2, 'MERGEABLE'), PR(3, 'UNKNOWN'),
    PR(4, 'SOMETHING_NEW'), PR(5, null), PR(6, undefined), PR(7, 'conflicting'), PR(8, 'toString'),
  ]));
  t.after(source.close);

  const result = await readChangeRequests('alpha', { repository: REPO, apiUrl: source.url });

  assert.deepEqual(result.changeRequests.map(c => c.mergeState), [
    'conflicting', 'mergeable', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown',
  ]);
});

test('REQ-04: the sequence unknown, conflicting, unknown, conflicting is read as it comes, one answer per check', async (t) => {
  projectsWith(t, { alpha: envOf(newToken()) });
  const sequence = ['UNKNOWN', 'CONFLICTING', 'UNKNOWN', 'CONFLICTING', 'MERGEABLE'];
  const source = await standIn((req, n) => page([PR(1, sequence[n - 1], 'same-head')]));
  t.after(source.close);

  const seen = [];
  for (let i = 0; i < sequence.length; i++) {
    seen.push((await readChangeRequests('alpha', { repository: REPO, apiUrl: source.url })).changeRequests[0].mergeState);
  }

  assert.deepEqual(seen, ['unknown', 'conflicting', 'unknown', 'conflicting', 'mergeable']);
});

// ---------------------------------------------------------------------------
// Delivery Monitoring REQ-02 — the status of the pull-request build
// ---------------------------------------------------------------------------

// A pull request whose last commit is `oid`, with the given `status` field.
const withStatus = (n, status, oid = `head${n}`) => ({ ...PR(n, 'MERGEABLE'), commits: { nodes: [{ commit: { oid, status } }] } });

test('Delivery Monitoring REQ-02: a status of any state is a build, none is not, and an answer that does not say is null', async (t) => {
  projectsWith(t, { alpha: envOf(newToken()) });
  const source = await standIn(() => page([
    withStatus(1, { context: { state: 'PENDING' } }), withStatus(2, { context: { state: 'FAILURE' } }), withStatus(3, { context: { state: 'SUCCESS' } }),
    // no status at all, and statuses of other contexts only
    withStatus(4, null), withStatus(5, { context: null }),
    // the last commit is not the head, no commit, and no status field
    withStatus(6, { context: { state: 'SUCCESS' } }, 'an-older-commit'), withStatus(7, null, 'an-older-commit'),
    { ...PR(8, 'MERGEABLE'), commits: { nodes: [] } }, withStatus(9, undefined),
  ]));
  t.after(source.close);

  const result = await readChangeRequests('alpha', { repository: REPO, apiUrl: source.url });

  assert.deepEqual(result.changeRequests.map(c => c.hasBuild), [true, true, true, false, false, null, null, null, null]);
  assert.match(source.requests[0].body.query, /commits\(last: 1\) \{ nodes \{ commit \{ oid status \{ context\(name: "continuous-integration\/jenkins\/pr-merge"\) \{ state \} \} \} \} \}/);
});

test('Delivery Monitoring REQ-02: a check sends the source as many requests with ten stalled pull requests as with none', async (t) => {
  projectsWith(t, { alpha: envOf(newToken()) });
  captureConsole(t);
  const redis = require('./redis');
  const registry = require('./registry');
  const admission = require('./admission');
  const canonicalWorkItems = require('./canonicalWorkItems');
  const { checkProject } = require('./conflictRecovery');
  const numbers = Array.from({ length: 10 }, (_, i) => i + 1);
  const store = new Map([[admission.recordsKey('flights', 'alpha'), JSON.stringify(Object.fromEntries(numbers.map(n =>
    [`item-${n}`, { workItemId: `item-${n}`, dispatchId: `d-${n}`, admittedAt: new Date().toISOString(), statusRowId: null }])))]]);
  const comments = [];
  t.mock.method(redis, 'getClient', () => ({ get: async key => store.get(key) ?? null, set: async (key, value) => { store.set(key, value); } }));
  t.mock.method(registry, 'getProject', () => ({ stallMinutes: { pullRequestBuild: 60, verification: 90 } }));
  t.mock.method(canonicalWorkItems, 'getWorkItem', async id => ({
    id, project: 'alpha', status: 'in-review', history: [], links: [], assignee_agent_id: 'backend-agent',
    artifacts: [{ artifact_type: 'pull_request', reference: PR(id.split('-')[1]).url, created_at: new Date().toISOString() }],
  }));
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => { comments.push(payload); });

  let status = { context: { state: 'SUCCESS' } };
  const source = await standIn(() => page(numbers.map(n => withStatus(n, status))));
  t.after(source.close);
  const start = Date.now();
  const check = async minutes => {
    const before = source.requests.length;
    await checkProject('alpha', {
      now: () => start + minutes * 60_000,
      read: name => readChangeRequests(name, { repository: REPO, apiUrl: source.url }),
    });
    return source.requests.length - before;
  };

  assert.equal(await check(0), 1);
  assert.equal(comments.length, 0);
  status = null;
  assert.deepEqual([await check(5), await check(65), await check(70)], [1, 1, 1]);
  assert.equal(comments.length, 10);
});

test('Delivery Monitoring REQ-02: an answer with errors is logged with the first error\'s type and message, and with no token', async (t) => {
  const token = newToken();
  projectsWith(t, { alpha: envOf(token) });
  const lines = captureConsole(t);
  const answers = [
    [{ type: 'FORBIDDEN', message: `Resource not accessible\n by ${token}`, path: ['a-path'] }, { type: 'OTHER', message: 'a second error' }],
    [{ message: `${'x'.repeat(290)}${token}` }],
    [null],
    'not a list',
  ];
  const source = await standIn((req, n) => ({ status: 200, body: { data: { repository: { secret: 'the-answer' } }, errors: answers[n - 1] } }));
  t.after(source.close);
  const causes = [];
  for (let i = 0; i < answers.length; i += 1) {
    const result = await readChangeRequests('alpha', { repository: REPO, apiUrl: source.url });
    assert.equal(result.failure, 'request-failed');
    causes.push(result.cause);
  }

  assert.equal(causes[0], 'status 200, with the error FORBIDDEN: Resource not accessible by [token]');
  assert.ok(lines[0].includes(causes[0]));
  assert.ok(causes[1].length < 340);
  assert.deepEqual(causes.slice(2), Array(2).fill('status 200, with no pull requests in the answer'));
  const written = lines.concat(causes).join('\n');
  for (const text of [token, token.slice(0, 10), 'the-answer', 'a-path', 'a second error']) assert.equal(written.includes(text), false);
});

// Pull Request Verification REQ-04 and REQ-05: one pull request by its address.

const PULL = { state: 'open', merged: false, base: { ref: 'dev' }, head: { sha: 'abc' } };
const readOne = (source, over = {}) => readChangeRequest('alpha', { repository: REPO, number: 7, apiUrl: new URL(source.url).origin, ...over });

test('Pull Request Verification REQ-04: one request reads one pull request: its state, its target and its head commit', async (t) => {
  const token = newToken();
  projectsWith(t, { alpha: envOf(token) });
  const answers = [PULL, { ...PULL, state: 'closed' }, { ...PULL, state: 'closed', merged: true }, { ...PULL, base: { ref: 'main' } }];
  const source = await standIn((_, n) => ({ status: 200, body: answers[n - 1] }));
  t.after(source.close);

  const read = { ok: true, isOpen: true, isMerged: false, targetsIntegration: true, headCommit: 'abc' };
  assert.deepEqual(await readOne(source), read);
  assert.deepEqual(source.requests, [{ authorization: `Bearer ${token}`, address: 'GET /repos/acme/widgets/pulls/7' }]);
  assert.deepEqual(await readOne(source), { ...read, isOpen: false });
  assert.deepEqual(await readOne(source), { ...read, isOpen: false, isMerged: true });
  assert.deepEqual(await readOne(source), { ...read, targetsIntegration: false });
});

test('Pull Request Verification REQ-04: an answer that does not give the pull request is a named failure that holds no token', async (t) => {
  const token = newToken();
  projectsWith(t, { alpha: envOf(token), bare: 'PROJECT_NAME=bare\n' });
  const lines = captureConsole(t);
  const answers = [{ status: 404, body: { message: `Not Found ${token}` } }, { status: 502 }, { status: 200, body: { ...PULL, head: null } }, { status: 200, body: { ...PULL, state: 'other' } }];
  const source = await standIn((_, n) => answers[n - 1]);
  t.after(source.close);

  for (let i = 0; i < answers.length; i += 1) {
    const { ok, failure } = await readOne(source);
    assert.deepEqual([ok, failure], [false, 'request-failed']);
  }
  assert.equal((await readChangeRequest('bare', { repository: REPO, number: 7 })).failure, 'no-token');
  assert.equal((await readOne(source, { repository: null })).failure, 'no-repository');
  await source.close();
  assert.equal((await readOne(source)).failure, 'request-failed');
  assert.equal(lines.join('\n').includes(token), false);
});

test('Pull Request Verification REQ-04: the list and the single read wait for the same rate limit', async (t) => {
  projectsWith(t, { alpha: envOf(newToken()) });
  captureConsole(t);
  const source = await standIn(() => ({ status: 429, headers: { 'retry-after': '120' } }));
  t.after(source.close);

  assert.equal((await readOne(source)).failure, 'rate-limited');
  assert.equal((await readChangeRequests('alpha', { repository: REPO, apiUrl: source.url })).failure, 'rate-limited');
  assert.equal((await readOne(source)).failure, 'rate-limited');
  assert.equal(source.requests.length, 1);
});
