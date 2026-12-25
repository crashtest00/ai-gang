#!/usr/bin/env node
'use strict';

// The two steps of jenkins.yaml's `pull-request-rebuild` job that need more
// than Pipeline's own steps (Delivery Monitoring REQ-07). ScrumMaster triggers
// that job when the infrastructure failed a pull request's build.
//
//   publish-rebuild-failure.js --job-path
//     prints the path of the job to build, `/<multibranch job>/PR-<n>`, read
//     from the failed build's address. It fails when the address is not a build
//     of the pull request that the trigger names.
//   publish-rebuild-failure.js
//     publishes `pipeline_retry` with the mark `infrastructure` for that pull
//     request, because the build could not be started. ScrumMaster has already
//     used the one re-run, so it reports this message to core.
//
// Every value comes from the trigger and is untrusted. The job passes them in
// the environment, and none of them reaches a shell.
//
// Env:
//   PROJECT_NAME, CHANGE_ID, CHANGE_URL
//   HEAD_COMMIT, FAILED_BUILD_URL, FAILED_STAGE   may each be empty
//   GATEWAY_PUBLISH_TOOL   default /agent-docs/commons/tools/gateway-publish.js

const { spawnSync } = require('node:child_process');

// http://<server>/[<prefix>/]job/<multibranch job>/job/PR-<n>/<build number>/
const BUILD_URL = /^https?:\/\/[^/?#]+(?:\/[^?#]*?)??((?:\/job\/[^/?#]+){2,})\/\d+\/?$/;

function jobPath(env) {
  const address = BUILD_URL.exec(env.FAILED_BUILD_URL || '');
  if (!address) throw new Error(`"${env.FAILED_BUILD_URL || ''}" is not the address of a pull request's build`);
  const names = address[1].split('/job/').slice(1).map(decodeURIComponent);
  if (names.some(name => /[/\r\n]/.test(name) || name === '.' || name === '..')) {
    throw new Error(`"${env.FAILED_BUILD_URL}" does not name a job`);
  }
  const wanted = `PR-${env.CHANGE_ID}`;
  if (!/^PR-\d+$/.test(wanted) || names.at(-1) !== wanted) {
    throw new Error(`the failed build is of ${names.at(-1)}, not of ${wanted}`);
  }
  return `/${names.join('/')}`;
}

function buildPayload(env) {
  const payload = {
    type: 'pipeline_retry',
    pull_requests: [env.CHANGE_URL],
    infrastructure: true,
    failure_text: `The infrastructure failed the PR build (PR #${env.CHANGE_ID}), and the build could not be started again.`,
  };
  if (/^[0-9a-f]{40}$/.test(env.HEAD_COMMIT || '')) payload.head_commit = env.HEAD_COMMIT;
  if (env.FAILED_BUILD_URL) payload.build_url = env.FAILED_BUILD_URL;
  if (env.FAILED_STAGE) payload.failed_stage = env.FAILED_STAGE;
  return payload;
}

function publish(env) {
  const tool = env.GATEWAY_PUBLISH_TOOL || '/agent-docs/commons/tools/gateway-publish.js';
  const result = spawnSync('node', [tool, env.PROJECT_NAME || '', '-'], {
    input: JSON.stringify(buildPayload(env)),
    encoding: 'utf8',
    timeout: 60000,
  });
  if (result.status !== 0) {
    throw new Error(`gateway-publish for ${env.PROJECT_NAME} failed: ${(result.stderr || result.error || '').toString().trim()}`);
  }
}

if (require.main === module) {
  try {
    if (process.argv[2] === '--job-path') {
      console.log(jobPath(process.env));
    } else {
      publish(process.env);
      console.log(`published pipeline_retry for ${process.env.CHANGE_URL}, whose build could not be started again, to ${process.env.PROJECT_NAME}`);
    }
  } catch (err) {
    console.error(`publish-rebuild-failure: ${err.message}`);
    process.exitCode = 1;
  }
}
