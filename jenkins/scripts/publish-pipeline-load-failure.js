#!/usr/bin/env node
'use strict';

// Publishes `pipeline_retry` for a PR build that ended without running its own
// failure steps: its Jenkinsfile failed to load, or a Jenkins restart ended it.
//
// setup/Jenkinsfile.template publishes `pipeline_retry` from its own
// `post { failure { ... } }` block, which only exists once the pipeline has
// compiled. A Groovy compile error fails the build before any stage or `post`
// block runs, so that handler never fires (BF-051). This script is the same
// publish for that case. It is run by jenkins/init.groovy.d/
// pipeline-load-failure.groovy, a listener inside Jenkins that sees every
// completed build, and takes what that listener knows on stdin as JSON:
//
//   { "repository": "<owner>/<repo>", "changeId": "<PR number>",
//     "buildUrl": "...", "buildNumber": "...", "log": ["console log lines"],
//     "compileError": true | false, "startedAt": <ms>, "serverStartedAt": <ms>,
//     "abortedByPerson": true | false, "headCommit": "<full sha>" | null,
//     "logFile": "<the build's console log>" }
//
// A compile error is published as it is. Any other build is published only when
// a restart ended it (Delivery Monitoring REQ-06): it started before Jenkins
// last started, no person aborted it, and its failure steps never began. The
// failure steps publish the message themselves, so a build that reached them
// must not be reported again. Their first shell command shows in the console, and
// the whole log is searched for it, because a long stage can follow it out of
// the last lines. The log is read as a stream. A log that cannot be read leaves
// that question open, and then nothing is published. The message of a build that
// a restart ended carries `infrastructure: true` and the pull request's head
// commit; the message for a compile error does not.
//
// This script runs outside the pipeline, so it is not told which project the
// build belongs to. The project is the one whose checkout under the projects
// mount has this repository as its `origin` (the mount checkout-project.sh reads
// too). The message is the same `pipeline_retry` the template publishes: the PR's
// url, the failing stage ("Jenkinsfile load" or "Jenkins restart") and the end of
// the build log, which holds a compile error if there was one. core resolves the
// PR to its work item the same way.
//
// Env:
//   PROJECTS_ROOT          default /vertair/projects
//   GATEWAY_PUBLISH_TOOL   default /agent-docs/commons/tools/gateway-publish.js

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawnSync } = require('node:child_process');

const MAX_LOG_LINES = 40;
const MAX_LOG_BYTES = 4000;
// The first shell command of setup/Jenkinsfile.template's failure steps, as
// `sh -x` prints it.
const FAILURE_STEPS_BEGAN = '+ rm -f .pipeline-retry-failures';

// Jenkins' console-note markup (ESC[8mha:...ESC[0m) and colour codes.
function cleanLogLine(line) {
  return line
    .replace(/\x1b\[8mha:[^\x1b]*\x1b\[0m/g, '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function logTail(lines) {
  const kept = lines.slice(-MAX_LOG_LINES).map(cleanLogLine).join('\n');
  const bytes = Buffer.from(kept, 'utf8');
  return bytes.length <= MAX_LOG_BYTES ? kept : bytes.subarray(bytes.length - MAX_LOG_BYTES).toString('utf8');
}

async function failureStepsBegan(logFile) {
  const stream = fs.createReadStream(logFile, 'utf8');
  try {
    for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
      if (cleanLogLine(line) === FAILURE_STEPS_BEGAN) return true;
    }
    return false;
  } finally {
    stream.destroy();
  }
}

// Why this build needs no message from here, or null when it needs one.
async function reasonToSkip(input) {
  if (input.compileError) return null;
  if (!(input.startedAt < input.serverStartedAt)) return 'Jenkins did not restart during the build';
  if (input.abortedByPerson) return 'a person aborted the build';
  if (await failureStepsBegan(input.logFile)) return 'the build ran its own failure steps';
  return null;
}

function normalizeRepositoryUrl(url) {
  const m = /github\.com[:/]+([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? m[1].toLowerCase() : null;
}

// The project whose checkout's origin is `repository`, or null.
function findProject(projectsRoot, repository) {
  const wanted = repository.toLowerCase();
  if (!fs.existsSync(projectsRoot)) return null;
  for (const name of fs.readdirSync(projectsRoot).sort()) {
    const config = path.join(projectsRoot, name, 'src', '.git', 'config');
    if (!fs.existsSync(config)) continue;
    const m = /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(fs.readFileSync(config, 'utf8'));
    if (m && normalizeRepositoryUrl(m[1]) === wanted) return name;
  }
  return null;
}

function buildPayload(input) {
  const payload = {
    type: 'pipeline_retry',
    pull_requests: [`https://github.com/${input.repository}/pull/${input.changeId}`],
    failure_text: input.compileError
      ? `The Jenkinsfile failed to load on the PR build (PR #${input.changeId}), so no stage ran.`
      : `Jenkins restarted during the PR build (PR #${input.changeId}), and the build ended before its failure steps ran.`,
    build_url: input.buildUrl,
    build_number: String(input.buildNumber),
    failed_stage: input.compileError ? 'Jenkinsfile load' : 'Jenkins restart',
  };
  if (!input.compileError) {
    payload.infrastructure = true;
    if (/^[0-9a-f]{40}$/.test(input.headCommit || '')) payload.head_commit = input.headCommit;
  }
  const log = logTail(input.log || []);
  if (log) payload.failure_log = log;
  return payload;
}

async function main(input, env = process.env) {
  const skipped = await reasonToSkip(input);
  if (skipped) return { skipped };

  const projectsRoot = env.PROJECTS_ROOT || '/vertair/projects';
  const tool = env.GATEWAY_PUBLISH_TOOL || '/agent-docs/commons/tools/gateway-publish.js';

  const project = findProject(projectsRoot, input.repository);
  if (!project) {
    throw new Error(`no project under ${projectsRoot} has ${input.repository} as its origin, so there is no stream to publish to`);
  }
  const result = spawnSync('node', [tool, project, '-'], {
    input: JSON.stringify(buildPayload(input)),
    encoding: 'utf8',
    timeout: 60000,
  });
  if (result.status !== 0) {
    throw new Error(`gateway-publish for ${project} failed: ${(result.stderr || result.error || '').toString().trim()}`);
  }
  return { project };
}

if (require.main === module) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', async () => {
    try {
      const { project, skipped } = await main(JSON.parse(raw));
      console.log(skipped ? `published nothing: ${skipped}` : `published pipeline_retry to ${project}`);
    } catch (err) {
      console.error(`publish-pipeline-load-failure: ${err.message}`);
      process.exitCode = 1;
    }
  });
}
