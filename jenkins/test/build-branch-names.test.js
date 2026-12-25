'use strict';

/**
 * Delivery Monitoring REQ-08, the build file's half — both messages carry
 * `branches`, from each pull request's URL to its branch. The branch comes from
 * `CHANGE_BRANCH` in a pull-request build, and in an integration build from the
 * lookup that build already makes.
 *
 * The shell scripts are extracted from setup/Jenkinsfile.template and executed
 * under `sh -xe`. `git rev-list` and `gh` are stubs; `gh` counts its calls.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEMPLATE = fs.readFileSync(path.join(__dirname, '..', '..', 'setup', 'Jenkinsfile.template'), 'utf8');
const { validateGatewayPayload } = require('../../setup/commons/tools/a2a-validate.js');

const URL_1 = 'https://github.com/org/repo/pull/1';
const URL_2 = 'https://github.com/org/repo/pull/2';
const SHAS = ['1', '2', '3', '4'].map(d => d.repeat(40));

const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

function scriptContaining(marker) {
  const at = TEMPLATE.indexOf(marker);
  assert.notEqual(at, -1, `the template must still contain ${marker}`);
  const open = TEMPLATE.lastIndexOf("'''", at);
  return TEMPLATE.slice(open + 3, TEMPLATE.indexOf("'''", at)).replace(/\\\\/g, '\\');
}

const MERGED_SCRIPT = scriptContaining('for sha in $(git rev-list');
const BRANCHES_SCRIPT = scriptContaining("awk -F '\\\\t' 'NF >= 6");
const BETA_SCRIPT = scriptContaining('type:"beta_deployed"');
const RETRY_SCRIPT = scriptContaining('type:"pipeline_retry"');

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-names-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'gateway-publish.js'),
    "require('fs').appendFileSync(process.env.PUBLISH_LOG, require('fs').readFileSync(0, 'utf8').trim() + '\\n');\n");
  return dir;
}

function sh(dir, script, env = {}) {
  const result = spawnSync('sh', ['-xe'], {
    cwd: dir, encoding: 'utf8',
    input: script.split('/agent-docs/commons/tools').join(dir),
    env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, PUBLISH_LOG: path.join(dir, 'published'), ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// The integration build's lookup, with `rows[sha]` as GitHub's answer.
function resolve(dir, rows) {
  const shas = Object.keys(rows);
  fs.writeFileSync(path.join(dir, 'bin', 'git'), `#!/bin/sh\nprintf '%s\\n' ${shas.join(' ')}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'rows.json'), JSON.stringify(rows));
  fs.writeFileSync(path.join(dir, 'bin', 'gh'), [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    `const dir = ${JSON.stringify(dir)};`,
    "fs.appendFileSync(dir + '/gh-calls', process.argv.slice(2).join(' ') + '\\n');",
    "const sha = /commits\\/([^/]+)\\/pulls/.exec(process.argv[3])[1];",
    "const row = JSON.parse(fs.readFileSync(dir + '/rows.json', 'utf8'))[sha];",
    "if (row) console.log(row.join('\\t'));",
    '',
  ].join('\n'), { mode: 0o755 });
  const merged = sh(dir, MERGED_SCRIPT, { DEPLOYED_BASE: 'base', PROMOTE_SHA: 'tip' });
  return { merged, branches: sh(dir, BRANCHES_SCRIPT) };
}

const row = (url, branch) => [url, 'true', 'dev', 'true', 'f'.repeat(40), branch];

function messages(dir) {
  const sent = fs.readFileSync(path.join(dir, 'published'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  for (const message of sent) assert.deepEqual(validateGatewayPayload(message), message, 'the real validator accepts it');
  return sent;
}

const BETA_ENV = {
  PROJECT_NAME: 'p', PUBLISH_FAILURE_MARKER: 'marker', DEPLOYED_SHA: SHAS[0], BUILD_IDENTIFIER: 'b-7',
  BUILD_URL: 'https://ci.test/job/dev/7/', BETA_URL: 'https://b.test',
};
const RETRY_ENV = {
  PROJECT_NAME: 'p', RETRY_FAILURE_MARKER: 'marker', FAILURE_TEXT: 'failed', FAILED_STAGE: 'Test',
  BUILD_URL: 'https://ci.test/job/dev/7/', BUILD_NUMBER: '7', JOB_NAME: 'p/dev',
};

test('REQ-08: an integration build names each pull request\'s branch in both messages, from the lookup it already makes', () => {
  const dir = workspace();
  const { merged, branches } = resolve(dir, {
    [SHAS[0]]: row(URL_1, 'feature/a=b'), [SHAS[1]]: null, [SHAS[2]]: row(URL_2, 'bugfix/c'), [SHAS[3]]: row(URL_1, 'feature/a=b'),
  });
  assert.equal(fs.readFileSync(path.join(dir, 'gh-calls'), 'utf8').trim().split('\n').length, 4, 'one request for each commit and none for the branches');
  // The later stage removes the file; neither message may need it.
  fs.rmSync(path.join(dir, '.merged-branches'));

  sh(dir, BETA_SCRIPT, { ...BETA_ENV, PROMOTE_PRS: `${URL_1} ${SHAS[1]} ${URL_2}`, PROMOTE_MERGED: merged, PROMOTE_BRANCHES: branches });
  sh(dir, RETRY_SCRIPT, { ...RETRY_ENV, FAILED_PRS: `${URL_1} ${SHAS[1]} ${URL_2}`, FAILED_BRANCHES: branches });
  const sent = messages(dir);
  assert.deepEqual(sent.map(m => m.type), ['beta_deployed', 'pipeline_retry']);
  for (const message of sent) {
    assert.deepEqual(message.branches, { [URL_1]: 'feature/a=b', [URL_2]: 'bugfix/c' });
  }
});

test('REQ-08: with no branch known, neither message has the field', () => {
  const dir = workspace();
  const { merged, branches } = resolve(dir, { [SHAS[0]]: null, [SHAS[1]]: [URL_1] });
  assert.equal(branches, '');
  sh(dir, BETA_SCRIPT, { ...BETA_ENV, PROMOTE_PRS: URL_1, PROMOTE_MERGED: merged, PROMOTE_BRANCHES: branches });
  sh(dir, RETRY_SCRIPT, { ...RETRY_ENV, FAILED_PRS: URL_1, FAILED_BRANCHES: branches });
  for (const message of messages(dir)) assert.equal('branches' in message, false);
});

test('REQ-08: a branch name is text, never a command', () => {
  const dir = workspace();
  const name = 'feature/$(touch${IFS}ran);`touch${IFS}ran`"\'';
  sh(dir, RETRY_SCRIPT, { ...RETRY_ENV, FAILED_PRS: URL_1, FAILED_BRANCHES: `${URL_1}=${name}` });
  assert.deepEqual(messages(dir)[0].branches, { [URL_1]: name });
  assert.equal(fs.existsSync(path.join(dir, 'ran')), false);
});

test('REQ-08: a pull-request build takes the branch from CHANGE_BRANCH, also when its checkout failed', () => {
  assert.match(TEMPLATE, /env\.PROMOTE_BRANCHES = env\.CHANGE_URL && env\.CHANGE_BRANCH \? "\$\{env\.CHANGE_URL\}=\$\{env\.CHANGE_BRANCH\}" : ''/);
  assert.match(TEMPLATE,
    /def failedBranches = env\.PROMOTE_BRANCHES \?: \(env\.CHANGE_URL && env\.CHANGE_BRANCH \? "\$\{env\.CHANGE_URL\}=\$\{env\.CHANGE_BRANCH\}" : ''\)/);
  assert.match(TEMPLATE, /"FAILED_BRANCHES=\$\{failedBranches\}"/, 'the failure message reads the same value');
  const dir = workspace();
  sh(dir, RETRY_SCRIPT, { ...RETRY_ENV, FAILED_PRS: URL_1, FAILED_BRANCHES: `${URL_1}=feature/x` });
  assert.deepEqual(messages(dir)[0].branches, { [URL_1]: 'feature/x' });
});
