'use strict';

// BF-015 (v7.0.1): jenkins.yaml's jobs are rendered through Job DSL and every
// pipeline they define is compiled, so an escape that changes meaning between
// the YAML text and the pipeline Jenkins runs is caught here, not on a
// customer's production promotion.
//
// The path a job's text takes in Jenkins, and how this test follows it:
//   1. JCasC reads jenkins.yaml and substitutes `${VAR}`, leaving `^${` as a
//      literal `${`. Followed here: the `jobs:` block scalars are extracted
//      from the YAML text and `^${` becomes `${`; a `${` without the `^`
//      fails the test, because JCasC would replace it with a variable.
//   2. Job DSL runs each script. Its `script('''…''')` literal is Groovy, so
//      backslash escapes are consumed (`\$` -> `$`, `\\` -> `\`). Followed
//      here: the real Job DSL (job-dsl-core, the version plugins.txt pins)
//      runs the scripts and produces each job's config.xml.
//   3. Pipeline compiles the config's script. Followed here: each pipeline's
//      script is compiled with the Groovy Jenkins' Pipeline runs (2.4.21,
//      bundled in the same jar), and its `sh` steps are read from the AST.
//
// What is not exercised: Jenkins itself, Pipeline's CPS transform and sandbox,
// Declarative's own model validation, and the plugins behind Job DSL's dynamic
// methods (genericTrigger, GitHub branch sources), whose calls are recorded,
// not checked against the plugins' schemas (test/render/render-jobs.groovy).
//
// Needs `java` (17 or later) on PATH and the job-dsl-core jar. The jar is
// downloaded once from repo.jenkins-ci.org, checked against JOB_DSL_SHA256,
// and cached in $XDG_CACHE_HOME/vertair/job-dsl (default ~/.cache). Offline,
// pre-seed that file, or point JOB_DSL_JAR at a copy. If neither java nor the
// jar can be had, the test fails; it never skips.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const JENKINS_DIR = path.join(__dirname, '..');
const YAML = fs.readFileSync(path.join(JENKINS_DIR, 'jenkins.yaml'), 'utf8');
const RENDERER = path.join(__dirname, 'render', 'render-jobs.groovy');

const JOB_DSL_VERSION = '3654.vdf58f53e2d15';
const JOB_DSL_FILE = `job-dsl-core-${JOB_DSL_VERSION}-jar-with-dependencies.jar`;
const JOB_DSL_URL = 'https://repo.jenkins-ci.org/public/org/jenkins-ci/plugins/job-dsl-core/'
  + `${JOB_DSL_VERSION}/${JOB_DSL_FILE}`;
const JOB_DSL_SHA256 = '6aa44380adc4c674f3b0bc599b47833b7416595fa421874040a7aa6d92a067aa';

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function jobDslJar() {
  if (process.env.JOB_DSL_JAR) {
    assert.equal(sha256(process.env.JOB_DSL_JAR), JOB_DSL_SHA256,
      `JOB_DSL_JAR (${process.env.JOB_DSL_JAR}) is not ${JOB_DSL_FILE}`);
    return process.env.JOB_DSL_JAR;
  }
  const cacheDir = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
    'vertair', 'job-dsl');
  const jar = path.join(cacheDir, JOB_DSL_FILE);
  if (fs.existsSync(jar) && sha256(jar) === JOB_DSL_SHA256) return jar;
  fs.mkdirSync(cacheDir, { recursive: true });
  let res;
  try {
    res = await fetch(JOB_DSL_URL);
  } catch (e) {
    assert.fail(`cannot download ${JOB_DSL_URL} (${e.message}); offline, place it at ${jar} or set JOB_DSL_JAR`);
  }
  assert.ok(res.ok, `downloading ${JOB_DSL_URL}: HTTP ${res.status}`);
  const partial = `${jar}.${process.pid}.part`;
  fs.writeFileSync(partial, Buffer.from(await res.arrayBuffer()));
  const got = sha256(partial);
  if (got !== JOB_DSL_SHA256) {
    fs.rmSync(partial, { force: true });
    assert.fail(`${JOB_DSL_URL} has sha256 ${got}, expected ${JOB_DSL_SHA256}`);
  }
  fs.renameSync(partial, jar);
  return jar;
}

// The `jobs:` entries of a JCasC file, each `- script: |` literal block scalar
// as YAML reads it (block indentation removed, clip chomping), after JCasC's
// `^${` escape.
function jobScripts(yaml) {
  const lines = yaml.split('\n');
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  assert.ok(start >= 0, 'no top-level jobs: key in jenkins.yaml');
  const scripts = [];
  let entries = 0;
  for (let i = start + 1; i < lines.length && !/^\S/.test(lines[i]); i++) {
    if (/^\s*-\s/.test(lines[i])) entries++;
    const head = lines[i].match(/^( *)- script: \|\s*$/);
    if (!head) continue;
    const itemIndent = head[1].length;
    const body = [];
    let indent = null;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const line = lines[j];
      if (line.trim() === '') { body.push(''); continue; }
      const n = line.match(/^ */)[0].length;
      if (n <= itemIndent) break;
      if (indent === null) indent = n;
      assert.ok(n >= indent, `jenkins.yaml:${j + 1} is less indented than its block scalar`);
      body.push(line.slice(indent));
    }
    while (body.length && body[body.length - 1] === '') body.pop();
    const text = `${body.join('\n')}\n`;
    const unescaped = text.match(/(^|[^^])\$\{[^}]*\}/);
    assert.equal(unescaped, null,
      `jenkins.yaml job at line ${i + 1} has ${unescaped && unescaped[0].trim()}, which JCasC would substitute; write ^\${…}`);
    scripts.push(text.replace(/\^\$\{/g, '${'));
    i = j - 1;
  }
  assert.equal(scripts.length, entries, 'every jobs: entry should be a `- script: |` block');
  return scripts;
}

function render(scripts, jar) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenkins-render-'));
  try {
    const input = path.join(dir, 'scripts.json');
    fs.writeFileSync(input, JSON.stringify(scripts));
    const run = spawnSync('java', ['-cp', jar, 'groovy.ui.GroovyMain', RENDERER, input],
      { encoding: 'utf8', timeout: 180000, maxBuffer: 64 * 1024 * 1024 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, `renderer exited ${run.status}:\n${run.stderr}`);
    return JSON.parse(run.stdout.slice(run.stdout.indexOf('{')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function jobsOf(yaml) {
  return [...yaml.matchAll(/^\s*(pipelineJob|multibranchPipelineJob)\('([^']+)'\)/gm)]
    .map((m) => ({ type: m[1], name: m[2] }));
}

// One rendered `sh` step's text as the shell receives it when every
// interpolated value is replaced by `<name>`.
function shText(step) {
  return step.strings.map((s, k) => s + (k < step.values.length ? `<${step.values[k]}>` : '')).join('');
}

let rendered;
async function renderedJobs() {
  if (!rendered) rendered = render(jobScripts(YAML), await jobDslJar());
  return rendered;
}

function pipelineOf(out, name) {
  const job = out.jobs.find((j) => j.name === name);
  assert.ok(job, `${name} was not rendered`);
  assert.ok(job.pipeline, `${name} is not a pipeline job`);
  return job.pipeline;
}

test('the cached job-dsl-core is the version plugins.txt installs', () => {
  const plugins = fs.readFileSync(path.join(JENKINS_DIR, 'plugins.txt'), 'utf8');
  assert.match(plugins, new RegExp(`^job-dsl:${JOB_DSL_VERSION.replace(/\./g, '\\.')}$`, 'm'));
});

test('every jenkins.yaml job renders through Job DSL', async () => {
  const out = await renderedJobs();
  assert.deepEqual(out.errors, []);
  assert.deepEqual(out.jobs.map((j) => j.name).sort(), jobsOf(YAML).map((j) => j.name).sort());
});

test('every rendered pipeline compiles', async () => {
  const out = await renderedJobs();
  const pipelines = jobsOf(YAML).filter((j) => j.type === 'pipelineJob');
  assert.ok(pipelines.length >= 5);
  for (const { name } of pipelines) {
    const p = pipelineOf(out, name);
    assert.equal(p.compileError, null, `${name} does not compile:\n${p.compileError}`);
    assert.ok(p.sh.length > 0, `${name} has no sh steps`);
  }
});

test("production-promote's confirm stage passes $body to jq literally", async () => {
  const p = pipelineOf(await renderedJobs(), 'production-promote');
  const jq = p.sh.filter((s) => s.path.includes('Confirm on the release') && /\bjq\b/.test(s.strings.join('')));
  assert.equal(jq.length, 1, 'expected one jq sh step in the confirm stage');
  assert.ok(!jq[0].values.includes('body'),
    `the confirm stage interpolates Groovy \`body\` into its sh text: ${shText(jq[0])}`);
  assert.match(shText(jq[0]), /'\{body: \$body\}'/);
});

const PROMOTE = '/opt/vertair/jenkins/scripts/release-promote.sh';

test('production-promote runs one build at a time, and the limit is in the job itself (Release in Vertair REQ-09)', async () => {
  const job = (await renderedJobs()).jobs.find((j) => j.name === 'production-promote');
  const outsideThePipeline = job.xml.replace(/<script>[\s\S]*?<\/script>/, '');
  assert.match(outsideThePipeline,
    /<properties>[\s\S]*<disableConcurrentBuilds>\s*<abortPrevious>false<\/abortPrevious>\s*<\/disableConcurrentBuilds>[\s\S]*<\/properties>/);
});

test('production-promote checks the release first, and reports each step after it is done (Release in Vertair REQ-09, REQ-10)', async () => {
  const p = pipelineOf(await renderedJobs(), 'production-promote');
  const steps = p.sh.filter((s) => s.path[0] !== 'post').map((s) => [s.path[0], shText(s).replace(/ -o \S+| -i \S+/g, '').trim()]);
  assert.deepEqual(steps.slice(0, 9), [
    ['Check out the project', 'rm -rf "$PROJECT_DIR"'],
    ['Check out the project', '/opt/vertair/jenkins/scripts/checkout-project.sh "$PROJECT_NAME" origin/prod "$PROJECT_DIR"'],
    ['Check the release', `${PROMOTE} check "$WORK_ITEM_ID" "$PROJECT_NAME" "$TRIGGER_CANDIDATE_SHA"`],
    ['Merge the frozen release PR', `${PROMOTE} merge "$WORK_ITEM_ID"`],
    ['Merge the frozen release PR', `${PROMOTE} report "$WORK_ITEM_ID" merge`],
    ['Redeploy the already-built artifact to production', 'ssh prod-deploy@"$PROD_VM_HOST" deploy "$PROJECT_NAME" "$CANDIDATE_SHA"'],
    ['Redeploy the already-built artifact to production', `${PROMOTE} report "$WORK_ITEM_ID" deployment`],
    ['Tag the release', '/opt/vertair/jenkins/scripts/tag-release.sh'],
    ['Tag the release', `${PROMOTE} report "$WORK_ITEM_ID" tag`],
  ]);
  assert.match(p.script, /if \(env\.DEPLOY_FAILED == null\) \{\s*dir\("\$\{PROJECT_DIR\}"\) \{\s*sh '[^']*release-promote\.sh report "\$WORK_ITEM_ID" deployment'/);
});

test("production-promote takes the candidate from release-promote.sh's output, and only that script reads the trigger's (Release in Vertair REQ-09)", async () => {
  const out = await renderedJobs();
  const p = pipelineOf(out, 'production-promote');
  for (const name of ['RELEASE_RECORDED', 'CANDIDATE_SHA', 'BASE_SHA', 'RELEASE_VERSION']) {
    assert.deepEqual(p.script.match(new RegExp(`env\\.${name} = .*`, 'g')), [`env.${name} = values.${name}`]);
  }
  assert.match(p.script, /env\.MERGE_SHA = keyValues\([\s\S]*?\)\.MERGE_SHA/);
  assert.match(p.script, /env\.RELEASE_TAG = keyValues\([^\n]*\)\.TAG/);
  assert.equal(p.script.match(/TRIGGER_CANDIDATE_SHA/g).length, 1);
  const { xml } = out.jobs.find((j) => j.name === 'production-promote');
  assert.deepEqual([...xml.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]).filter((k) => k.includes('CANDIDATE')), ['TRIGGER_CANDIDATE_SHA']);
});

test("production-promote's failure comment quotes the reason and the failed deployment, and never offers a merge by hand (Release in Vertair REQ-09)", async () => {
  const p = pipelineOf(await renderedJobs(), 'production-promote');
  const post = p.script.slice(p.script.indexOf('failure {'));
  assert.match(post, /reasonFile = "\$\{PROJECT_DIR\}\/\.git\/vertair-failure"/);
  for (const script of ['release-promote.sh', 'tag-release.sh']) {
    assert.match(fs.readFileSync(path.join(JENKINS_DIR, 'scripts', script), 'utf8'), /> \.git\/vertair-failure/);
  }
  assert.match(post, /env\.CURRENT_STAGE \?:/);
  assert.match(post, /\(reason \? "\\n\\n" \+ reason : ''\)/);
  assert.match(post, /env\.DEPLOY_FAILED != null && env\.CURRENT_STAGE != env\.DEPLOY_FAILED \? "\\n\\nThe production deploy failed too\."/);
  assert.doesNotMatch(post, /gh pr|manually|inspect/);
  const jq = p.sh.filter((s) => s.path[0] === 'post');
  assert.equal(jq.length, 1);
  assert.match(shText(jq[0]), /--arg body "\$FAILURE_BODY" '\{body: \$body\}'/);
});

test("a failed production deploy doesn't stop the tag, and still fails the job (BF-014)", async () => {
  const p = pipelineOf(await renderedJobs(), 'production-promote');
  const deploy = p.sh.filter((s) => shText(s).includes('prod-deploy@'));
  assert.equal(deploy.length, 1);
  assert.equal(deploy[0].options.returnStatus, true, 'the deploy must record its status, not throw');
  const order = ['Check out the project', 'Check the release', 'Merge the frozen release PR', 'Redeploy the already-built artifact to production',
    'Tag the release', 'Fail on a failed production deploy',
    'Tear down the preview container', 'Confirm on the release'];
  assert.deepEqual(p.stages, order);
  assert.match(p.script, /stage\('Fail on a failed production deploy'\) \{\s*when \{ expression \{ return env\.DEPLOY_FAILED != null \} \}[\s\S]*?error\(/);
  assert.match(p.script, /if \(status != 0\) \{ env\.DEPLOY_FAILED = env\.STAGE_NAME \}/);
});

test('no job names a host path; every script a job runs is mounted where the job looks (BF-012)', async () => {
  assert.equal((YAML.match(/\/home\/vertair/g) || []).length, 0);
  const compose = fs.readFileSync(path.join(JENKINS_DIR, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /^\s*- \.\/scripts:\/opt\/vertair\/jenkins\/scripts:ro$/m);
  assert.match(compose, /^\s*- \.\.\/projects:\/vertair\/projects:ro$/m);
  const out = await renderedJobs();
  const used = new Set();
  for (const job of out.jobs.filter((j) => j.pipeline)) {
    for (const step of job.pipeline.sh) {
      for (const m of step.strings.join('').matchAll(/\/opt\/vertair\/jenkins\/scripts\/([\w./-]+)/g)) used.add(m[1]);
    }
  }
  assert.deepEqual([...used].sort(), ['checkout-project.sh', 'close-release-pr.sh', 'disk-usage-sweep.js', 'prune-docker-cache.js',
    'prune-workspaces.js', 'publish-rebuild-failure.js', 'release-cut.sh', 'release-promote.sh', 'tag-release.sh', 'trigger-native-build.sh']);
  for (const file of used) assert.ok(fs.existsSync(path.join(JENKINS_DIR, 'scripts', file)), file);
});

test('both release jobs clone into their own workspace with the github-token credential (BF-012)', async () => {
  const out = await renderedJobs();
  for (const name of ['release-candidate', 'production-promote']) {
    const p = pipelineOf(out, name);
    assert.match(p.script, /PROJECT_DIR = 'project'/, name);
    assert.match(p.script, /GIT_CREDS = credentials\('github-token'\)/, name);
    const checkout = p.sh.filter((s) => s.strings.join('').includes('checkout-project.sh'));
    assert.equal(checkout.length, 1, name);
    assert.equal(checkout[0].path[0], p.stages[0], `${name} clones in its first stage`);
  }
});

test('release-candidate runs one build at a time, and the limit is in the job itself (Release in Vertair REQ-03)', async () => {
  const job = (await renderedJobs()).jobs.find((j) => j.name === 'release-candidate');
  const outsideThePipeline = job.xml.replace(/<script>[\s\S]*?<\/script>/, '');
  assert.match(outsideThePipeline,
    /<properties>[\s\S]*<disableConcurrentBuilds>\s*<abortPrevious>false<\/abortPrevious>\s*<\/disableConcurrentBuilds>[\s\S]*<\/properties>/);
});

test('release-candidate asks Core first, and pushes only after the answer (Release in Vertair REQ-03)', async () => {
  const p = pipelineOf(await renderedJobs(), 'release-candidate');
  const text = (stage) => p.sh.filter((s) => s.path[0] === stage).map(shText);
  assert.deepEqual(p.stages.slice(0, 2), ['Pin candidate SHA', 'Cut release/<sha> and open the frozen PR']);
  assert.deepEqual(text(p.stages[0]), [
    '/opt/vertair/jenkins/scripts/checkout-project.sh "$PROJECT_NAME" origin/beta "$PROJECT_DIR"',
    '/opt/vertair/jenkins/scripts/release-cut.sh cut "$WORK_ITEM_ID"',
  ]);
  assert.deepEqual(text(p.stages[1]), [
    '/opt/vertair/jenkins/scripts/release-cut.sh open-pr "$WORK_ITEM_ID" "$CANDIDATE_SHA"',
  ]);
  for (const step of p.sh) assert.doesNotMatch(shText(step), /git push|gh pr create/);
});

test('every stage after the first, the preview included, runs only on the decision "cut" (Release in Vertair REQ-03)', async () => {
  const p = pipelineOf(await renderedJobs(), 'release-candidate');
  const stages = p.script.split(/\bstage\('/).slice(1);
  assert.equal(stages.length, p.stages.length);
  assert.ok(p.stages.includes('Deploy SHA-pinned preview to the Beta VM'));
  assert.doesNotMatch(stages[0], /when \{/);
  for (const stage of stages.slice(1)) {
    assert.match(stage, /^[^\n]*\{\n\s*when \{ expression \{ return env\.CUT_DECISION == 'cut' \} \}\n/, stage.split('\n')[0]);
  }
});

test("release-candidate takes the decision and the candidate from release-cut.sh's output (Release in Vertair REQ-03)", async () => {
  const p = pipelineOf(await renderedJobs(), 'release-candidate');
  const cut = p.sh.find((s) => shText(s).includes('release-cut.sh cut'));
  assert.equal(cut.options.returnStdout, true);
  assert.match(p.script, /env\.CUT_DECISION = values\.DECISION/);
  assert.match(p.script, /if \(env\.CUT_DECISION == 'cut'\) \{\s*env\.CANDIDATE_SHA = values\.CANDIDATE_SHA/);
  assert.doesNotMatch(p.script, /rev-parse origin\/beta/);
});

test("pull-request-rebuild starts the pull request's build without waiting, or publishes its failure (Delivery Monitoring REQ-07)", async () => {
  const out = await renderedJobs();
  const p = pipelineOf(out, 'pull-request-rebuild');
  const script = 'node /opt/vertair/jenkins/scripts/publish-rebuild-failure.js';
  assert.deepEqual(p.sh, [
    { path: ['Start the build'], options: { returnStdout: true }, strings: [`${script} --job-path`], values: [] },
    { path: ['post', 'unsuccessful'], options: {}, strings: [script], values: [] },
  ], 'no value of the trigger is written into a command');
  assert.deepEqual(p.builds, [{ path: ['Start the build'], arguments: { job: 'jobPath', wait: 'false' } }]);
  assert.match(p.script, /def jobPath = sh\(/, 'the build started is the one the script names');

  // The trigger's variables are the script's environment, and its fields are
  // those of ScrumMaster's triggerPullRequestRebuild.
  const { xml } = out.jobs.find((j) => j.name === 'pull-request-rebuild');
  assert.match(xml, /<token>pull-request-rebuild<\/token>/);
  const variables = [...xml.matchAll(/<key>([^<]+)<\/key>\s*<value>\$\.([^<]+)<\/value>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(variables, [['PROJECT_NAME', 'projectName'], ['CHANGE_ID', 'changeId'], ['CHANGE_URL', 'changeUrl'],
    ['HEAD_COMMIT', 'headCommit'], ['FAILED_BUILD_URL', 'buildUrl'], ['FAILED_STAGE', 'failedStage']]);
  const source = fs.readFileSync(path.join(JENKINS_DIR, 'scripts', 'publish-rebuild-failure.js'), 'utf8');
  for (const [name] of variables) assert.ok(source.includes(`env.${name}`), `the script reads ${name}`);
});
