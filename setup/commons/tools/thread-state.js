#!/usr/bin/env node
'use strict';

/**
 * Thread-state helper — a handler turn's door to its own thread's durable
 * key-value store (Agent Runtime REQ-11). The store lives in Core's database;
 * this tool only reaches the thread the turn runs on.
 *
 * Usage (from an agent session — first on the session's PATH, so invoke it by
 * that bare name):
 *   thread-state.js get <key>
 *   thread-state.js set <key> <value>    (a `null` value deletes the key)
 *
 * `set` stores <value> parsed as JSON when it is JSON, and as a string when it
 * is not, so `set k v` and `set k '"v"'` store the same string. `get` prints a
 * string value as it is, any other value as JSON, and `null` for an unset key
 * (Agent Runtime REQ-11: `set k v`, then `get k` prints `v`), and
 * exits 0. `set` prints nothing and exits 0. A usage error exits 64; a
 * refusal or an unreachable Core exits 1 with the reason on stderr.
 *
 * The runtime puts three variables in the turn's environment:
 *   VERTAIR_THREAD_ID    the thread whose store this is
 *   VERTAIR_CORE_TOKEN   the project's token; Core derives the project from it
 *                        and refuses a thread of another project
 *   VERTAIR_CORE_URL     Core's API, http://core:9100 by default
 * There is no flag to name another thread: a key of another thread is not
 * reachable from here.
 */

const http = require('node:http');
const https = require('node:https');

const DEFAULT_URL = 'http://core:9100';

function request(method, url, token, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const lib = target.protocol === 'https:' ? https : http;
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = lib.request(target, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function fail(message, code = 1) {
  process.stderr.write(`thread-state: ${message}\n`);
  process.exit(code);
}

async function main(argv, env) {
  const [op, key, raw, ...extra] = argv;
  if ((op !== 'get' && op !== 'set') || !key || extra.length > 0
      || (op === 'get' && raw !== undefined) || (op === 'set' && raw === undefined)) {
    fail('usage: thread-state.js get <key> | thread-state.js set <key> <value>', 64);
  }
  const threadId = env.VERTAIR_THREAD_ID;
  const token = env.VERTAIR_CORE_TOKEN;
  if (!threadId || !token) fail('this session has no thread: VERTAIR_THREAD_ID and VERTAIR_CORE_TOKEN are not set', 1);
  const base = (env.VERTAIR_CORE_URL || DEFAULT_URL).replace(/\/+$/, '');
  const url = `${base}/a2a/tasks/${encodeURIComponent(threadId)}/values/${encodeURIComponent(key)}`;

  let value;
  if (op === 'set') {
    try { value = JSON.parse(raw); } catch { value = raw; }
  }
  let res;
  try {
    res = op === 'get' ? await request('GET', url, token) : await request('PUT', url, token, value);
  } catch (err) {
    fail(`Core is unreachable: ${err.message}`);
  }
  if (res.status < 200 || res.status >= 300) fail(`Core answered ${res.status}: ${res.text.trim()}`);
  if (op === 'get') {
    const text = res.text.trim() || 'null';
    let parsed;
    try { parsed = JSON.parse(text); } catch { fail(`Core answered a value that is not JSON: ${text}`); }
    process.stdout.write(`${typeof parsed === 'string' ? parsed : text}\n`);
  }
}

main(process.argv.slice(2), process.env);
