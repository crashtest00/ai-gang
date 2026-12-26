'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const dotenv = require('dotenv');

// Conflict Recovery REQ-01, REQ-02 and REQ-04: the reading of a project's open
// change requests, kept apart from what is done with them. One call to
// readChangeRequests is one check of one project. It never throws and never
// changes anything; it returns the open pull requests with their merge state,
// or a named failure. startChangeRequestChecks is the timer that runs a check
// for each project at start-up and every five minutes.
//
// The query, the merge-state values and the rate-limit answers are those of the
// GitHub binding, "Reading the open change requests of an integration branch".

const DEFAULT_API_URL = 'https://api.github.com/graphql';
const DEFAULT_REST_URL = 'https://api.github.com';
const DEFAULT_INTEGRATION_BRANCH = 'dev';
const CHECK_INTERVAL_MS = 5 * 60 * 1000;
// REQ-02: a rate-limit answer that gives no time stops requests for this long.
const DEFAULT_RATE_LIMIT_WAIT_MS = 60 * 1000;
// Bounds a stuck request so a project's checks cannot stall for ever, since the
// next check never starts while the previous one runs.
const REQUEST_TIMEOUT_MS = 60 * 1000;

const QUERY = `query($owner: String!, $name: String!, $base: String!, $ref: String!, $after: String) {
  rateLimit { limit cost remaining resetAt }
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, baseRefName: $base, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        url headRefOid mergeable
        commits(last: 1) { nodes { commit { oid status { context(name: "continuous-integration/jenkins/pr-merge") { state } } } } }
      }
    }
    ref(qualifiedName: $ref) { target { oid } }
  }
}`;

// The three merge states of REQ-04. Any other value, and a missing one, is
// 'unknown': the caller does nothing for it and reads it again next check.
const MERGE_STATES = { CONFLICTING: 'conflicting', MERGEABLE: 'mergeable', UNKNOWN: 'unknown' };

function mergeState(value) {
  return Object.hasOwn(MERGE_STATES, value) ? MERGE_STATES[value] : 'unknown';
}

// Whether the CI server has posted a status for the pull request's head commit
// (Delivery Monitoring REQ-02): true for a status of any state, a pending one
// included, and false for none. Null when the answer does not say, which is also
// when its last commit is not its head.
function hasBuild(node) {
  const last = node.commits && node.commits.nodes && node.commits.nodes[0];
  const commit = last && last.commit;
  if (!commit || commit.oid !== node.headRefOid || commit.status === undefined) return null;
  return Boolean(commit.status && commit.status.context);
}

// The longest text of a source's error that a log line gets.
const MAX_ERROR_TEXT = 300;

// The wait that follows a rate-limit answer, per token. The key is a hash of the
// token, so the map holds nothing that is a credential. The wait is per token and
// not per project, because two projects can share one token (REQ-02).
const blockedUntil = new Map();

function tokenKey(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function projectsBasePath() {
  return process.env.PROJECTS_BASE_PATH || '/projects';
}

// The project's change request source token, read from the project's `.env` at
// each check, through the read-only projects mount. Null when it cannot be read
// or holds none.
function readToken(projectName) {
  let text;
  try {
    text = fs.readFileSync(path.join(projectsBasePath(), projectName, '.env'), 'utf8');
  } catch {
    return null;
  }
  const token = (dotenv.parse(text).GH_TOKEN || '').trim();
  return token || null;
}

// Whatever is written about a failure, the token is not in it.
function scrub(text, token) {
  return token ? String(text).split(token).join('[token]') : String(text);
}

// The first error an answer names, such as a permission the token lacks: its type
// and its message, on one line and cut short. '' when the answer names none.
function firstError(response, token) {
  const errors = response.data && response.data.errors;
  const error = Array.isArray(errors) && errors[0];
  if (!error) return '';
  const text = [error.type, error.message].filter(part => typeof part === 'string').join(': ');
  return scrub(text, token).replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_TEXT);
}

// Reads a rate-limit answer, or returns null when the answer is none. A status of
// 200 is no proof of an answer, so the body's errors are read too. The wait comes
// from `retry-after` (seconds) or else `x-ratelimit-reset` (UTC seconds).
function rateLimitUntil(response, now) {
  const headers = response.headers || {};
  const errors = Array.isArray(response.data && response.data.errors) ? response.data.errors : [];
  const inBody = errors.some(e => e && (e.type === 'RATE_LIMITED' || /rate limit/i.test(String(e.message || ''))));
  const exhausted = String(headers['x-ratelimit-remaining']) === '0';
  const retryAfter = Number(headers['retry-after']);
  const hasRetryAfter = headers['retry-after'] !== undefined && Number.isFinite(retryAfter) && retryAfter >= 0;
  const limited = inBody
    || response.status === 429
    || (response.status === 403 && (hasRetryAfter || exhausted));
  if (!limited) return null;
  if (hasRetryAfter) return now + retryAfter * 1000;
  const reset = Number(headers['x-ratelimit-reset']);
  if (headers['x-ratelimit-reset'] !== undefined && Number.isFinite(reset)) return reset * 1000;
  return now + DEFAULT_RATE_LIMIT_WAIT_MS;
}

function failure(name, projectName, cause, extra) {
  console.warn(`[changeRequests] ${projectName}: ${name} (${cause})`);
  return { ok: false, failure: name, cause, ...extra };
}

// What every read needs first: `{ token }`, or `{ refused }`, a named failure.
function credentials(projectName, repository) {
  const token = readToken(projectName);
  if (!token) return { refused: failure('no-token', projectName, 'the project has no readable token') };
  if (!repository || !repository.owner || !repository.repo) {
    return { refused: failure('no-repository', projectName, 'the project has no readable repository') };
  }
  return { token };
}

// One request, `send(config)`, under the rules of REQ-02: none while the token
// waits for a rate limit, and an answer that names a limit starts the wait.
// Resolves to `{ response }`, of any status, or to `{ failed }`, a named failure.
async function request(projectName, token, now, send) {
  const key = tokenKey(token);
  const waitUntil = blockedUntil.get(key);
  if (waitUntil !== undefined && now() < waitUntil) {
    return { failed: failure('rate-limited', projectName, `waiting for a rate limit until ${new Date(waitUntil).toISOString()}`, { until: waitUntil }) };
  }

  let response;
  try {
    response = await send({
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      validateStatus: () => true,
      timeout: REQUEST_TIMEOUT_MS,
    });
  } catch (err) {
    return { failed: failure('request-failed', projectName, scrub(err && err.code ? err.code : 'no answer', token)) };
  }

  const until = rateLimitUntil(response, now());
  if (until !== null) {
    blockedUntil.set(key, until);
    return { failed: failure('rate-limited', projectName, `the source's rate limit is reached until ${new Date(until).toISOString()}`, { until }) };
  }
  return { response };
}

// One check of one project. Resolves to
//   { ok: true, integrationHead, changeRequests: [{ url, headCommit, mergeState, hasBuild }] }
// where mergeState is 'conflicting', 'mergeable' or 'unknown', and hasBuild is
// true, false or null for unknown, or to
//   { ok: false, failure, cause, until? }
// with failure one of 'no-token', 'no-repository', 'rate-limited' (until is the
// time in ms when requests may start again) and 'request-failed'. A check makes
// one request, and one more for each further page of 100 pull requests.
//
// `repository` is `{ owner, repo }`, the project's own (dispatchConsumer.js's
// projectRepository); null when it cannot be read. `now`, `apiUrl` and
// `integrationBranch` are for tests and for a project whose integration branch
// is not `dev`.
async function readChangeRequests(projectName, { repository, integrationBranch = DEFAULT_INTEGRATION_BRANCH, now = Date.now, apiUrl = DEFAULT_API_URL } = {}) {
  const { token, refused } = credentials(projectName, repository);
  if (refused) return refused;

  const changeRequests = [];
  let integrationHead = null;
  let after = null;
  for (;;) {
    const { response, failed } = await request(projectName, token, now, config => axios.post(apiUrl, {
      query: QUERY,
      variables: {
        owner: repository.owner,
        name: repository.repo,
        base: integrationBranch,
        ref: `refs/heads/${integrationBranch}`,
        after,
      },
    }, config));
    if (failed) return failed;

    const repo = response.status === 200 && response.data && !response.data.errors && response.data.data
      && response.data.data.repository;
    const connection = repo && repo.pullRequests;
    if (!connection || !Array.isArray(connection.nodes)) {
      const error = firstError(response, token);
      return failure('request-failed', projectName, `status ${response.status}, ${error ? `with the error ${error}` : 'with no pull requests in the answer'}`);
    }

    if (after === null) integrationHead = (repo.ref && repo.ref.target && repo.ref.target.oid) || null;
    for (const node of connection.nodes) {
      changeRequests.push({ url: node.url, headCommit: node.headRefOid, mergeState: mergeState(node.mergeable), hasBuild: hasBuild(node) });
    }

    const page = connection.pageInfo || {};
    if (!page.hasNextPage || !page.endCursor) return { ok: true, integrationHead, changeRequests };
    after = page.endCursor;
  }
}

// One pull request of the project's repository, read by its own address (Pull
// Request Verification REQ-04 and REQ-05). Resolves to
//   { ok: true, isOpen, isMerged, targetsIntegration, headCommit }
// or to a failure, as readChangeRequests does. It never throws.
async function readChangeRequest(projectName, { repository, number, integrationBranch = DEFAULT_INTEGRATION_BRANCH, now = Date.now, apiUrl = DEFAULT_REST_URL } = {}) {
  const { token, refused } = credentials(projectName, repository);
  if (refused) return refused;
  const address = `${apiUrl}/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/pulls/${number}`;
  const { response, failed } = await request(projectName, token, now, config => axios.get(address, config));
  if (failed) return failed;

  const pull = response.status === 200 && response.data;
  if (!pull || !['open', 'closed'].includes(pull.state) || !(pull.head && pull.head.sha) || !(pull.base && pull.base.ref)) {
    return failure('request-failed', projectName, `status ${response.status}, with no pull request ${number} in the answer`);
  }
  return {
    ok: true,
    isOpen: pull.state === 'open',
    isMerged: Boolean(pull.merged),
    targetsIntegration: pull.base.ref === integrationBranch,
    headCommit: pull.head.sha,
  };
}

// REQ-01: runs `check(projectName)` for each project at start-up and then every
// five minutes, on this process's own timer. A project's next check does not
// start while its previous one is still running; that tick skips it. `projects`
// is read at each tick, so a project registered later is checked from then on.
// `check` never rejects the timer: a failure is logged and the next tick tries
// again. Returns `{ stop }`.
function startChangeRequestChecks({ projects, check, intervalMs = CHECK_INTERVAL_MS }) {
  const running = new Set();

  function tick() {
    let names;
    try {
      names = projects();
    } catch (err) {
      console.error(`[changeRequests] could not list the projects: ${err.message}`);
      return;
    }
    for (const name of names) {
      if (running.has(name)) continue;
      running.add(name);
      Promise.resolve()
        .then(() => check(name))
        .catch(err => console.error(`[changeRequests] ${name}: the check failed: ${err.message}`))
        .finally(() => running.delete(name));
    }
  }

  tick();
  const timer = setInterval(tick, intervalMs);
  return { stop: () => clearInterval(timer) };
}

module.exports = { readChangeRequests, readChangeRequest, startChangeRequestChecks, CHECK_INTERVAL_MS };
