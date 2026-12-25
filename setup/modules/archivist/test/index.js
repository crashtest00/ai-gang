// Tests for the Archivist module (Archivist Agent REQ-01, REQ-02, REQ-04).
// No test here calls a model: every harness turn is a stub, and the fetch
// tools run on saved fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const moduleDir = path.join(here, '..');
const modulesDir = path.join(moduleDir, '..');
const repoRoot = path.join(modulesDir, '..', '..');
const fx = (name) => path.join(here, 'fixtures', name);
const manifest = JSON.parse(fs.readFileSync(path.join(moduleDir, 'package.json'), 'utf8'));
const entry = manifest.vertair.agents['archivist-agent'];
const defs = await import('../definitions.ts');
const tools = await import('../tools.ts');
const core = await import('../../core/handlers.ts');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const FETCH_TOOLS = ['tweet', 'xarticle', 'html2md', 'alphaxiv'];
const REQUESTED = ['read-file', 'search-files', 'edit-file', 'write-file', 'run-shell', 'fetch-web', 'a2a-submit', 'memory-query', ...FETCH_TOOLS];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

// ---- REQ-01: the definition

test('manifest: one entry agent, archivist-agent, with the display name, suffix, prompt field and assignableByRefinement false (REQ-01)', () => {
  assert.equal(manifest.vertair.specVersion, '0.2.0');
  assert.ok(manifest.keywords.includes('standardagent'));
  assert.deepEqual(manifest.standardagent.entryAgents, ['archivist-agent']);
  assert.deepEqual(Object.keys(manifest.vertair.agents), ['archivist-agent']);
  assert.equal('dependencies' in manifest, false);
  assert.equal(entry.displayName, 'Archivist Agent');
  assert.deepEqual(entry.routing, { channelSuffix: 'archivist' });
  assert.equal(entry.assignableByRefinement, false);
  assert.equal(entry.definition, 'definitions.ts');
  assert.equal(entry.prompt, 'archivist');
  assert.equal(entry.exception, undefined);
});

test('definition loads with v10.0\'s validation, declares maxSessionTurns 3, and its working side declares neither stopOnResponse nor maxSteps (REQ-01)', () => {
  const agent = defs.agents['archivist-agent'];
  assert.deepEqual(Object.keys(defs.agents), ['archivist-agent']);
  assert.equal(agent.name, 'archivist-agent');
  assert.equal(agent.title, 'Archivist Agent');
  assert.equal(agent.maxSessionTurns, 3);
  assert.deepEqual(agent.sideA, { handler: 'harness_turn' });
  assert.deepEqual(agent.sideB, { human: true });
  assert.equal('stopOnResponse' in agent.sideA, false);
  assert.equal('maxSteps' in agent.sideA, false);
});

test('the prompt names the model reference standard, the requested tools, and archivist.md (REQ-01)', () => {
  const prompt = defs.prompts[entry.prompt];
  assert.equal(prompt.name, 'archivist');
  assert.equal(prompt.model, 'standard');
  assert.deepEqual(prompt.tools, REQUESTED);
  assert.deepEqual(prompt.instructions, ['./archivist.md']);
  assert.equal(prompt.prompt, fs.readFileSync(path.join(moduleDir, 'archivist.md'), 'utf8'));
  assert.deepEqual(Object.keys(defs.prompts), ['archivist']);
});

test('the working side\'s harness_turn resolves to the entry of the module\'s own handlers record, and it runs one turn (REQ-01)', async () => {
  assert.deepEqual(Object.keys(defs.handlers), ['harness_turn']);
  assert.equal(defs.handlers[defs.agents['archivist-agent'].sideA.handler], core.handlers.harness_turn);
  const calls = [];
  const state = { execution: { runHarnessTurn: async () => { calls.push('turn'); } } };
  await defs.handlers.harness_turn.execute(state, { text: 'dispatch' });
  assert.deepEqual(calls, ['turn']);
});

// The real discovery and dispatch path: ScrumMaster's registry loads the
// module from a modules directory, and its resolver builds the dispatch block.
// The binding's tables are a fixture with invented harness names, so this test
// does not depend on the binding's own rows.
function withRegistry(fn) {
  const { useAgentDocs, FIXTURE_TABLES, SETUP } = require(path.join(repoRoot, 'services/scrummaster/test/support/agentDocs.js'));
  const modules = fs.mkdtempSync(path.join(os.tmpdir(), 'archivist-modules-'));
  // Copies, because the registry skips a symbolic link to a module directory.
  fs.cpSync(path.join(SETUP, 'modules', 'core'), path.join(modules, 'core'), { recursive: true });
  fs.cpSync(moduleDir, path.join(modules, 'archivist'), { recursive: true });
  const tables = { ...FIXTURE_TABLES, tools: { ...FIXTURE_TABLES.tools } };
  for (const name of ['memory-query', ...FETCH_TOOLS]) tables.tools[name] = [];
  const saved = { ...process.env };
  try {
    const root = useAgentDocs({ tables, modules });
    process.env.PROJECTS_CONFIG_PATH = path.join(repoRoot, 'services/scrummaster/config/projects.json');
    for (const m of ['registry', 'dispatchResolver']) delete require.cache[require.resolve(path.join(repoRoot, `services/scrummaster/src/${m}.js`))];
    const registry = require(path.join(repoRoot, 'services/scrummaster/src/registry.js'));
    const origLog = console.log;
    console.log = () => {};
    try { registry.load(); } finally { console.log = origLog; }
    const { resolveDispatch } = require(path.join(repoRoot, 'services/scrummaster/src/dispatchResolver.js'));
    return fn({ registry, resolveDispatch });
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test('discovery and dispatch: the registry indexes archivist-agent, refinement is not offered it, and the dispatch block holds the archivist prompt\'s Model, Tools and Skills (REQ-01)', () => {
  withRegistry(({ registry, resolveDispatch }) => {
    const agent = registry.getAgent('archivist-agent');
    assert.ok(agent, 'archivist-agent is indexed');
    assert.equal(agent.displayName, 'Archivist Agent');
    assert.equal(agent.routing.channelSuffix, 'archivist');
    assert.equal(agent.workingPrompt, 'archivist');
    assert.equal(agent.assignableByRefinement, false);
    assert.ok(agent.handlers.harness_turn);
    const offered = registry.getRefinementAssignableAgents('anything').map((a) => a.id);
    assert.equal(offered.includes('archivist-agent'), false);
    assert.ok(registry.getModules().some((m) => m.dirName === 'archivist'));

    const resolved = resolveDispatch({ agent, projectName: 'anything', description: 'Archive: https://example.test/a' });
    assert.equal(resolved.refusal, undefined, resolved.refusal);
    const { dispatch, effectiveConfiguration } = resolved;
    assert.equal(dispatch.agentId, 'archivist-agent');
    assert.equal(dispatch.model, 'fixture-model-1');
    assert.deepEqual(dispatch.tools, REQUESTED);
    assert.deepEqual(effectiveConfiguration.tools.requested, REQUESTED);
    assert.deepEqual(dispatch.skills, ['a2a-submit', 'memory-query']);
    assert.equal(dispatch.maxSessionTurns, 3);
    assert.equal(dispatch.maxSteps, undefined);
    assert.deepEqual(effectiveConfiguration.stopRules, { maxSessionTurns: 3 });
    const instruction = Object.keys(effectiveConfiguration.versions).find((k) => k.startsWith('instructions '));
    assert.equal(instruction, 'instructions archivist/archivist.md');
    assert.equal(effectiveConfiguration.versions[instruction], sha256(fs.readFileSync(path.join(moduleDir, 'archivist.md'))));
  });
});

test('the module follows the modules\' rules: .ts imports, no generated JavaScript, no lock file, define functions imported from core (REQ-01)', () => {
  const files = walk(moduleDir).map((f) => path.relative(moduleDir, f));
  assert.equal(files.some((f) => f.endsWith('package-lock.json')), false);
  assert.deepEqual(files.filter((f) => /\.(js|mjs|cjs)$/.test(f) && !f.split(path.sep).includes('test')), []);
  for (const f of files.filter((f) => f.endsWith('.ts'))) {
    const src = fs.readFileSync(path.join(moduleDir, f), 'utf8');
    for (const m of src.matchAll(/from\s+'(\.[^']*)'/g)) assert.ok(m[1].endsWith('.ts'), `${f}: ${m[1]}`);
  }
  const src = fs.readFileSync(path.join(moduleDir, 'definitions.ts'), 'utf8');
  assert.match(src, /import \{ defineAgent, definePrompt, readInstructions \} from '\.\.\/core\/define\.ts'/);
  assert.equal(/function\s+define(Agent|Prompt)\b/.test(src), false);
});

// ---- REQ-02: the library's paths are held in one place

test('no file under setup/modules/archivist names strategy/ or roadmap.md (REQ-02)', () => {
  const hits = [];
  for (const f of walk(moduleDir)) {
    if (f === fileURLToPath(import.meta.url)) continue;
    if (f.startsWith(path.join(here, 'fixtures'))) continue;
    const text = fs.readFileSync(f, 'utf8');
    if (/strategy\/|roadmap\.md/.test(text)) hits.push(path.relative(moduleDir, f));
  }
  assert.deepEqual(hits, []);
});

test('only the instruction file names the library\'s paths, and it names each once, in its Library section (REQ-02)', () => {
  const named = [];
  for (const f of walk(moduleDir)) {
    if (f.startsWith(path.join(here))) continue;
    if (/(^|[^\w])(research|parking-lot)\//.test(fs.readFileSync(f, 'utf8'))) named.push(path.relative(moduleDir, f));
  }
  assert.deepEqual(named, ['archivist.md']);
  const text = fs.readFileSync(path.join(moduleDir, 'archivist.md'), 'utf8');
  const library = text.split('## The Library')[1].split('\n## ')[0];
  assert.match(library, /`research\/`/);
  assert.match(library, /`parking-lot\/`/);
  const outside = text.replace(library, '');
  assert.equal(/(^|[^\w<])(research|parking-lot)\//.test(outside), false);
});

test('the instruction file carries the skill\'s method, the two curl steps and the sweep steps, and no roadmap link (REQ-02 to REQ-07)', () => {
  const text = fs.readFileSync(path.join(moduleDir, 'archivist.md'), 'utf8');
  assert.match(text, /curl -sS -m 20 https:\/\/api\.fxtwitter\.com\/<user>\/status\/<id>/);
  assert.match(text, /curl -sS -L -m 30 <url> -o <scratch>\/page\.html/);
  for (const verdict of ['`confirms`', '`challenges`', '`new idea`', '`noise`']) assert.ok(text.includes(verdict), verdict);
  assert.match(text, /a2a-submit completed .*--pull-request/);
  assert.match(text, /input-required/);
  assert.match(text, /Research sweep: <subject>/);
  assert.match(text, /`Archive: pasted article`/);
  assert.match(text, /A sweep writes no file, creates no branch, pushes nothing and opens no pull request/);
  assert.equal(/add-artifact-link/.test(text), false, 'the Archivist does not use add-artifact-link');
});

test('the instruction file follows the writing style: no hard-wrapped paragraph', () => {
  const lines = fs.readFileSync(path.join(moduleDir, 'archivist.md'), 'utf8').split('\n');
  let inFence = false;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i - 1].startsWith('```') || lines[i].startsWith('```')) inFence = lines[i].startsWith('```') ? !inFence : inFence;
    const prev = lines[i - 1];
    const plain = (l) => /^[A-Za-z]/.test(l);
    if (!inFence && plain(prev) && plain(lines[i])) assert.fail(`line ${i + 1} continues a paragraph on a new source line`);
  }
});

// ---- REQ-04: the fetch tools

const MANAGEMENT_SHA256 = {
  'tweet.py': '480e6802a90032b821e4e38270f1ed65cdd0bcd51771e02ffb47fae03c1288a1',
  'xarticle.py': '7bcd12a8c39706b00b80b37d5a34c4dd56c342bfe8d431b8ca510aa8e913685c',
  'html2md.py': '707f3c37c1594a3df652b5a316429688cf12cec918811ab619e71b6b04318b9e',
  'alphaxiv.py': '7c46a3974c00518797ae7f4d8563a8dd4a4e550217a09e697356449e31390e76',
};

test('the four scripts are copies, byte for byte, of the skill\'s scripts at the Management pin (REQ-04)', () => {
  for (const [file, hash] of Object.entries(MANAGEMENT_SHA256)) {
    assert.equal(sha256(fs.readFileSync(path.join(moduleDir, 'tools', file))), hash, file);
  }
});

test('tools.ts declares the four fetch tools, each with an executable wrapper, and the prompt requests them (REQ-04)', () => {
  assert.deepEqual(tools.scriptTools.map((t) => t.name), FETCH_TOOLS);
  for (const t of tools.scriptTools) {
    assert.ok(t.description.length > 0);
    const wrapper = path.join(repoRoot, t.script);
    assert.equal(path.basename(wrapper), t.name);
    assert.ok(fs.statSync(wrapper).mode & 0o111, `${t.name} wrapper is executable`);
    assert.equal(fs.readFileSync(wrapper, 'utf8'), `#!/bin/sh\nexec python3 -I "$(dirname "$0")/${t.name}.py" "$@"\n`);
    assert.ok(fs.existsSync(path.join(moduleDir, 'tools', `${t.name}.py`)));
    assert.ok(defs.prompts.archivist.tools.includes(t.name));
    assert.equal(fs.readFileSync(path.join(moduleDir, 'tools', `${t.name}.py`), 'utf8').startsWith('#!'), false, 'the copy has no #! line');
  }
});

// Each tool, run through its wrapper as a session runs it (by name, from the
// PATH, in isolated mode), prints what Management's copy printed for the same fixture.
const toolsPath = path.join(moduleDir, 'tools');
function run(tool, args, input) {
  const env = { ...process.env, PATH: `${toolsPath}:${process.env.PATH}` };
  const r = spawnSync(tool, args, { input, env, encoding: 'buffer' });
  assert.equal(r.status, 0, `${tool}: ${r.stderr}`);
  return r.stdout;
}
const expected = (name) => fs.readFileSync(fx(name));

test('tweet prints tweet.text exactly, from standard input, with no trailing newline (REQ-04)', () => {
  assert.deepEqual(run('tweet', [], fs.readFileSync(fx('tweet.json'))), expected('tweet.expected'));
  assert.equal(run('tweet', [], fs.readFileSync(fx('tweet.json'))).toString('utf8').endsWith('kept.'), true);
});

test('xarticle prints the markdown of an X Article from standard input (REQ-04)', () => {
  assert.deepEqual(run('xarticle', [], fs.readFileSync(fx('xarticle.json'))), expected('xarticle.expected'));
});

test('html2md converts the saved page\'s article element and drops figures and navigation (REQ-04)', () => {
  const out = run('html2md', [fx('page.html')]);
  assert.deepEqual(out, expected('html2md.expected'));
  assert.equal(out.toString('utf8').includes('dropped'), false);
  assert.equal(out.toString('utf8').includes('skip'), false);
});

test('alphaxiv prints the abstract and body, and its title, date and authors with --meta (REQ-04)', () => {
  assert.deepEqual(run('alphaxiv', [fx('alphaxiv.html')]), expected('alphaxiv.expected'));
  assert.deepEqual(run('alphaxiv', ['--meta', fx('alphaxiv.html')]), expected('alphaxiv-meta.expected'));
});

test('a tool run from a directory that holds a planted json.py ignores it, because the interpreter runs isolated (REQ-04)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivist-planted-'));
  fs.writeFileSync(path.join(dir, 'json.py'), 'raise SystemExit("planted module ran")\n');
  const r = spawnSync(path.join(toolsPath, 'tweet'), [], { cwd: dir, input: fs.readFileSync(fx('tweet.json')), encoding: 'buffer', env: { ...process.env, PYTHONPATH: dir } });
  assert.equal(r.status, 0, String(r.stderr));
  assert.deepEqual(r.stdout, expected('tweet.expected'));
});

test('the Node image template installs python3 and the template\'s apk list gains nothing else beyond it (REQ-04)', () => {
  const template = fs.readFileSync(path.join(repoRoot, 'Docker Templates', 'Dockerfile-node.template'), 'utf8');
  const list = template.match(/RUN apk add --no-cache \\\n((?:\s+\S+(?: \\)?\n)+)/)[1].split('\n').map((l) => l.replace(/\s*\\$/, '').trim()).filter(Boolean);
  assert.ok(list.includes('python3'));
  assert.deepEqual(list, ['git', 'bash', 'vim', 'nano', 'curl', 'openssh-client', 'ripgrep', 'github-cli', 'python3', 'tini']);
});
