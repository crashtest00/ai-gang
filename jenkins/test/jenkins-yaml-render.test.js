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
// and cached in $XDG_CACHE_HOME/ai-gang/job-dsl (default ~/.cache). Offline,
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
    'ai-gang', 'job-dsl');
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

