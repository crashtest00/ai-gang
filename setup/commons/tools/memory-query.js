#!/usr/bin/env node
'use strict';

/**
 * Memory query tool — an agent's door to Memory in the middle of a task
 * (Agent Memory Query REQ-01). It has one operation: it sends a question to
 * Memory and returns the answer. It lists and reads nothing else.
 *
 * Usage (from an agent session — first on the session's PATH, so invoke it by
 * that bare name):
 *   memory-query.js --question <text> [--scope project|platform] [--limit <n>]
 *
 * It prints the body Memory answered, unchanged, on stdout, and exits 0. Every
 * other message goes to stderr, in one line. A usage error exits 64; any other
 * refusal, an error answer, an unreachable Memory and a call that has no whole
 * answer after 10 seconds exit 1. No call is tried again (REQ-14).
 *
 * The tool states who asks; no option does (REQ-02). A session's environment
 * names the caller:
 *   VERTAIR_AGENT_ID         the agent, whose own credential file is read
 *   A2A_TASK_ID              the work item the session works on
 *   CLAUDE_CODE_SESSION_ID   the harness session, as a2a-submit.js reads it
 * A missing one is refused by name, and never guessed.
 *
 * Two more settings have a default:
 *   MEMORY_API_URL             Memory's address, http://memory:9200 when unset.
 *                              Set but empty means that there is no address, as
 *                              it does for ScrumMaster, so the tool refuses.
 *   VERTAIR_MEMORY_TOKEN_DIR   the directory of the credential files,
 *                              /run/secrets/memory when unset
 *
 * `execute` is the same call as a function tool of a prompt-backed side. The
 * runtime's call context names the caller there, not the environment.
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

const DEFAULT_URL = 'http://memory:9200';
const TOKEN_DIR = '/run/secrets/memory';
const TIMEOUT_MS = 10000;
const INPUTS = ['question', 'scope', 'limit'];
const SCOPES = ['project', 'platform'];
// Looks one name up in a process of its own, and prints the callback's values.
const LOOKUP = `require('node:dns').lookup(process.argv[1], JSON.parse(process.argv[2]),
  (err, ...found) => process.stdout.write(JSON.stringify({ code: err ? err.code : undefined, found })))`;
const USAGE = 'usage: memory-query.js --question <text> [--scope project|platform] [--limit <n>]';

class UsageError extends Error {}

// The request's fields, from the inputs either form was given. Memory checks
// the question's length and the limit's range (REQ-05, REQ-06).
function requestFields(inputs) {
  const unknown = Object.keys(inputs).filter(name => !INPUTS.includes(name));
  if (unknown.length) throw new UsageError(`unknown input ${JSON.stringify(unknown.join(', '))}; the inputs are ${INPUTS.join(', ')}`);
  const { question, scope, limit } = inputs;
  if (typeof question !== 'string' || !question.trim()) throw new UsageError('question is missing');
  if (scope !== undefined && !SCOPES.includes(scope)) throw new UsageError(`scope must be ${SCOPES.join(' or ')}`);
  if (limit !== undefined && !Number.isInteger(limit)) throw new UsageError('limit must be a whole number');
  return { question, scope, limit };
}

function memoryBaseUrl(env) {
  const base = (env.MEMORY_API_URL === undefined ? DEFAULT_URL : env.MEMORY_API_URL.trim()).replace(/\/+$/, '');
  if (!base) throw new Error('MEMORY_API_URL is empty, so Memory has no address');
  if (!URL.canParse(base) || !/^https?:$/.test(new URL(base).protocol)) throw new Error('MEMORY_API_URL is not an http address');
  return base;
}

// The agent's own credential (REQ-04). No message holds the token or a part of
// it: a header the HTTP client would refuse is refused here first.
function readToken(agentId, env) {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(agentId)) throw new Error('the agent id is not a plain name, so it selects no memory credential');
  const file = path.join(env.VERTAIR_MEMORY_TOKEN_DIR || TOKEN_DIR, agentId);
  let token;
  try {
    token = fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    throw new Error(`the agent ${agentId} has no memory credential: ${file} cannot be read (${err.code})`);
  }
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error(`the agent ${agentId} has no memory credential: ${file} holds no token`);
  return token;
}

// The name lookup of a request. The system's lookup cannot be cancelled, and a
// process cannot even exit before it returns, which takes 20 seconds or more
// when the name server is silent. A process of its own can be stopped, so the
// command ends within its time limit (REQ-14).
function lookup(hostname, options, callback) {
  execFile(process.execPath, ['-e', LOOKUP, hostname, JSON.stringify(options)], { timeout: TIMEOUT_MS, killSignal: 'SIGKILL' }, (err, stdout) => {
    if (err) return callback(err);
    const { code, found } = JSON.parse(stdout);
    return callback(code ? Object.assign(new Error(code), { code }) : null, ...found);
  });
}

// One request, bounded as a whole: the timer runs from the start of the call to
// the last byte of the answer.
function post(url, token, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const target = new URL(url);
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.request(target, {
      method: 'POST',
      lookup,
      agent: false,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('error', fail);
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') });
      });
    });
    function fail(err) {
      clearTimeout(timer);
      reject(new Error(`Memory is unreachable (${err.code || 'the request failed'})`));
    }
    const timer = setTimeout(() => {
      reject(new Error(`Memory gave no whole answer in ${TIMEOUT_MS / 1000} seconds`));
      req.destroy();
    }, TIMEOUT_MS);
    req.on('error', fail);
    req.end(payload);
  });
}

// The reason an error answer gives: Memory's own `error` text, on one line. A
// body in any other form is not repeated.
function refusal({ status, text }, token) {
  let error;
  try { ({ error } = JSON.parse(text)); } catch { /* no reason to give */ }
  const reason = typeof error === 'string' ? `: ${error.split(token).join('[credential]').replace(/\s+/g, ' ').trim().slice(0, 500)}` : '';
  return `Memory answered ${status}${reason}`;
}

// Asks the question as the caller: `caller` holds the three values, and
// `names` what each is called where the caller gets it. Returns the body.
async function query(inputs, caller, names, env) {
  const { question, scope, limit } = requestFields(inputs);
  for (const key of ['agentId', 'workItemId', 'sessionId']) {
    if (typeof caller[key] !== 'string' || !caller[key].trim()) throw new Error(`${names[key]} is not set`);
  }
  const base = memoryBaseUrl(env);
  const token = readToken(caller.agentId, env);
  const answer = await post(`${base}/retrieve`, token, {
    question, scope, limit, caller: { kind: 'agent', sessionId: caller.sessionId, workItemId: caller.workItemId },
  });
  if (answer.status !== 200) throw new Error(refusal(answer, token));
  return answer.text;
}

// The function-tool form. A refusal or a failure is an error result, so the
// step goes on with its reason (REQ-14).
async function execute(_state, args, context) {
  const { agentId, threadId, session } = context || {};
  try {
    const result = await query(args || {}, { agentId, workItemId: threadId, sessionId: session }, {
      agentId: 'the call context\'s agent id', workItemId: 'the call context\'s thread id', sessionId: 'the call context\'s session',
    }, process.env);
    return { status: 'success', result };
  } catch (err) {
    return { status: 'error', result: `memory-query: ${err.message}` };
  }
}

function parseArguments(argv) {
  const inputs = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = INPUTS.find(input => argv[i] === `--${input}`);
    if (!name) throw new UsageError(`unknown argument ${JSON.stringify(argv[i])}`);
    if (name in inputs) throw new UsageError(`--${name} is given twice`);
    if (argv[i + 1] === undefined) throw new UsageError(`--${name} needs a value`);
    inputs[name] = name === 'limit' && /^-?\d+$/.test(argv[i + 1]) ? Number(argv[i + 1]) : argv[i + 1];
  }
  return inputs;
}

async function main(argv, env) {
  try {
    process.stdout.write(await query(parseArguments(argv), {
      agentId: env.VERTAIR_AGENT_ID, workItemId: env.A2A_TASK_ID, sessionId: env.CLAUDE_CODE_SESSION_ID,
    }, { agentId: 'VERTAIR_AGENT_ID', workItemId: 'A2A_TASK_ID', sessionId: 'CLAUDE_CODE_SESSION_ID' }, env));
  } catch (err) {
    const usage = err instanceof UsageError;
    process.stderr.write(`memory-query: ${err.message}${usage ? `; ${USAGE}` : ''}\n`);
    process.exitCode = usage ? 64 : 1;
  }
}

if (require.main === module) main(process.argv.slice(2), process.env);

module.exports = { execute };
