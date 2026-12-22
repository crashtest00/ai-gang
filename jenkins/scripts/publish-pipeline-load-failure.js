#!/usr/bin/env node
'use strict';

// Publishes `pipeline_retry` for a PR build whose Jenkinsfile failed to load.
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
//     "buildUrl": "...", "buildNumber": "...", "log": ["console log lines"] }
//
// The Jenkinsfile never loaded, so it cannot say which project it belongs to.
// The project is the one whose checkout under the projects mount has this
// repository as its `origin` (the mount checkout-project.sh reads too). The
// message is the same `pipeline_retry` the template publishes: the PR's url,
// the failing stage (here "Jenkinsfile load") and the end of the build log,
// which holds the compile error. core resolves the PR to its work item the same
// way.
//
// Env:
//   PROJECTS_ROOT          default /vertair/projects
//   GATEWAY_PUBLISH_TOOL   default /agent-docs/commons/tools/gateway-publish.js

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MAX_LOG_LINES = 40;
const MAX_LOG_BYTES = 4000;
const FAILED_STAGE = 'Jenkinsfile load';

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
    failure_text: `The Jenkinsfile failed to load on the PR build (PR #${input.changeId}), so no stage ran.`,
    build_url: input.buildUrl,
    build_number: String(input.buildNumber),
    failed_stage: FAILED_STAGE,
  };
  const log = logTail(input.log || []);
  if (log) payload.failure_log = log;
  return payload;
}

function main(input, env = process.env) {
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
  process.stdin.on('end', () => {
    try {
      const { project } = main(JSON.parse(raw));
      console.log(`published pipeline_retry for the PR build's load failure to ${project}`);
    } catch (err) {
      console.error(`publish-pipeline-load-failure: ${err.message}`);
      process.exitCode = 1;
    }
  });
}

module.exports = { main };
