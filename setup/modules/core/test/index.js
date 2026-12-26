// Tests for the core module (Agent Migration REQ-01 to REQ-06, REQ-09;
// Agent Definitions REQ-01 to REQ-03, REQ-05, REQ-11 to REQ-13; Agent
// Discovery REQ-01; Coding-Agent Tool Suite REQ-03's declarations).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const moduleDir = path.join(here, '..');
const modulesDir = path.join(moduleDir, '..');
const repoRoot = path.join(modulesDir, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(moduleDir, 'package.json'), 'utf8'));
// The roster the base commit's agent catalog held, less the retired desktop
// agent and each entry's definition path (REQ-09 retires it; REQ-08 moves the paths).
const baseRoster = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'roster-058ea63.json'), 'utf8'));
// Each role file's SHA-256 at the base commit, and the one parenthesis REQ-07 rewrites.
const roleFixture = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'role-files-058ea63.json'), 'utf8'));
const roleHashes = roleFixture.sha256;
const RETIRED_ID = ['desktop', 'agent'].join('-');
const defs = await import('../definitions.ts');
const tools = await import('../tools.ts');

const STANDARD_IDS = ['refinement-agent', 'backend-agent', 'frontend-agent', 'devops-agent'];
const NON_STANDARD_IDS = ['pm-drafting-agent', 'pm-adjudicating-agent'];
const SIX = [...STANDARD_IDS, ...NON_STANDARD_IDS];
// A migrated agent's prompt: its working side is a handler side and names none,
// so the manifest entry's `prompt` does (Agent Runtime REQ-06, coordinator decision C11).
const promptOf = (id) => defs.prompts[manifest.vertair.agents[id].prompt];
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

// Every definition file under every module directory of `root` (each .ts, .js,
// .mjs and .cjs file outside `test/` and `node_modules/`), checked against
// Definitions REQ-01: only the core module's `define.ts` declares `defineAgent`
// and `definePrompt`, and a file that calls either imports it from there.
function scanDefinitionFiles(root) {
  const coreDefine = path.join(root, 'core', 'define.ts');
  const scanned = [];
  const violations = [];
  for (const mod of fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const dir = path.join(root, mod.name);
    const files = walk(dir).filter((f) => {
      const rel = path.relative(dir, f).split(path.sep);
      return /\.(ts|js|mjs|cjs)$/.test(f) && !rel.includes('test') && !rel.includes('node_modules');
    });
    for (const file of files) {
      if (file === coreDefine) continue;
      scanned.push(file);
      const rel = path.relative(root, file);
      const src = fs.readFileSync(file, 'utf8');
      for (const name of ['defineAgent', 'definePrompt']) {
        const declares = new RegExp(`(function\\s+${name}\\b|\\b(const|let|var)\\s+${name}\\b|\\bclass\\s+${name}\\b)`).test(src);
        if (declares) violations.push(`${rel}: declares its own ${name}`);
        const calls = new RegExp(`(^|[^\\w.])${name}\\s*\\(`).test(src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, ''));
        if (!calls || declares) continue;
        const imports = [...src.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)]
          .filter((m) => m[1].split(',').some((n) => n.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0] === name));
        const fromCore = imports.some((m) => m[2].startsWith('.') && path.resolve(path.dirname(file), m[2]) === coreDefine);
        if (!fromCore) violations.push(`${rel}: calls ${name} without importing it from the core module`);
      }
    }
  }
  return { scanned, violations };
}

// ---- Agent Discovery REQ-01, Agent Migration REQ-01, Agent Definitions REQ-13

test('manifest: packaging fields, and exactly the six entry agents (Discovery REQ-01, Migration REQ-01)', () => {
  assert.equal(manifest.name, 'vertair-core-agents');
  assert.equal(typeof manifest.version, 'string');
  assert.ok(manifest.keywords.includes('standardagent'));
  assert.deepEqual([...manifest.standardagent.entryAgents].sort(), [...SIX].sort());
  assert.equal(manifest.standardagent.parentHooks, undefined);
  assert.deepEqual(Object.keys(manifest.vertair.agents).sort(), [...SIX].sort());
  assert.equal('dependencies' in manifest, false, 'a module names no npm dependency');
});

test('manifest: names specification 0.2.0 (Definitions REQ-13), for every module under setup/modules', () => {
  const dirs = fs.readdirSync(modulesDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  assert.ok(dirs.length >= 1);
  for (const d of dirs) {
    const m = JSON.parse(fs.readFileSync(path.join(modulesDir, d.name, 'package.json'), 'utf8'));
    assert.equal(m.vertair.specVersion, '0.2.0', d.name);
  }
});

test('manifest: each entry equals its catalog entry at the base commit, less the retired desktop agent (Migration REQ-01, REQ-09)', () => {
  assert.equal(baseRoster.agents.length, 6);
  assert.equal(manifest.vertair.agents[RETIRED_ID], undefined);
  for (const entry of baseRoster.agents) {
    const got = manifest.vertair.agents[entry.id];
    assert.ok(got, entry.id);
    assert.equal(got.displayName, entry.displayName, entry.id);
    assert.deepEqual(got.routing, entry.routing, entry.id);
    assert.deepEqual(got.agentCard, entry.agentCard, entry.id);
    assert.equal(got.assignableByRefinement, entry.assignableByRefinement, entry.id);
  }
  assert.equal(Object.keys(manifest.vertair.agents).length, baseRoster.agents.length);
});

test('manifest: a standard-form entry names definitions.ts, whose agents export holds it; a profile names a profile of its definition', () => {
  for (const id of STANDARD_IDS) {
    const entry = manifest.vertair.agents[id];
    assert.equal(entry.definition, 'definitions.ts', id);
    assert.equal(entry.exception, undefined, id);
    assert.ok(fs.existsSync(path.join(moduleDir, entry.definition)));
    assert.equal(defs.agents[id].name, id);
    const promptName = entry.prompt;
    assert.ok(defs.prompts[promptName], promptName);
    if (entry.profile) {
      assert.equal(promptName, `software-engineer.${entry.profile}`);
    } else {
      assert.equal(id, 'refinement-agent');
    }
  }
  assert.deepEqual(Object.keys(defs.agents).sort(), [...STANDARD_IDS].sort(), 'the agents export holds the four standard-form agents only');
});

test('manifest: a non-standard entry holds exception, instructions, model, tools and skills, and no definition or profile (Definitions REQ-12, Migration REQ-04)', () => {
  for (const id of NON_STANDARD_IDS) {
    const entry = manifest.vertair.agents[id];
    assert.equal(entry.definition, undefined, id);
    assert.equal(entry.profile, undefined, id);
    assert.ok(typeof entry.exception === 'string' && entry.exception.length > 0, id);
    assert.ok(fs.existsSync(path.join(moduleDir, entry.instructions)), `${id} instructions`);
    assert.equal(entry.model, 'standard');
    assert.deepEqual(entry.tools, defs.prompts['refinement'].tools, `${id} requests every tool the standard agents do`);
    assert.deepEqual(entry.skills, ['a2a-submit', 'comment-threads', 'memory-query', 'requirements-first']);
    assert.equal(entry.assignableByRefinement, false);
  }
});

// ---- Migration REQ-02, REQ-06: instruction text moves byte for byte

test('instructions: each file equals its role file at the base commit, except the one REQ-07 sentence in refinement-agent.md (Migration REQ-02, REQ-06)', () => {
  const dir = path.join(moduleDir, 'instructions');
  assert.deepEqual(fs.readdirSync(dir).sort(), Object.keys(roleHashes).sort());
  for (const [name, hash] of Object.entries(roleHashes)) {
    let text = fs.readFileSync(path.join(dir, name), 'utf8');
    if (name === 'refinement-agent.md') {
      const replaced = "(the installed modules' manifests)";
      assert.equal(text.split(replaced).length, 2, 'the replacement sentence appears once');
      text = text.replace(replaced, roleFixture.replacedSentence.join(""));
    }
    assert.equal(sha256(Buffer.from(text, 'utf8')), hash, name);
  }
  const oldDir = path.join(repoRoot, 'setup', 'agents');
  assert.deepEqual(fs.existsSync(oldDir) ? walk(oldDir) : [], [], 'setup/agents holds no role file');
});

// ---- Definitions REQ-01, REQ-02, REQ-03 (Migration), REQ-11

test('definitions: each prompt equals its instruction files joined in order, and carries a model, tools and a stop rule (Definitions REQ-01, REQ-02, REQ-11)', () => {
  for (const id of STANDARD_IDS) {
    const agent = defs.agents[id];
    assert.ok(Array.isArray(agent.hooks) && agent.hooks.length === 0, `${id} hooks`);
    assert.equal(agent.sideA.stopOnResponse, undefined, `${id}: a handler side carries no stopOnResponse`);
    assert.equal(agent.maxSessionTurns, 1, `${id}: maxSessionTurns is its stop rule`);
    assert.deepEqual(agent.sideB, { human: true });
    const prompt = promptOf(id);
    assert.equal(prompt.model, 'standard', id);
    assert.ok(Array.isArray(prompt.tools), id);
    assert.deepEqual(prompt.hooks, []);
    const joined = prompt.instructions
      .map((p) => fs.readFileSync(path.join(moduleDir, p), 'utf8'))
      .join('');
    assert.equal(prompt.prompt, joined, id);
    assert.ok(prompt.instructions.every((p) => p.endsWith('.md')));
  }
});

test('definitions: define functions return their argument unchanged, and are the core module\'s (Definitions REQ-01)', async () => {
  const { defineAgent, definePrompt } = await import('../define.ts');
  const a = { name: 'x', sideA: { human: true }, sideB: { human: true } };
  const p = { name: 'x', toolDescription: 'x', prompt: 'x', model: 'm' };
  assert.equal(defineAgent(a), a);
  assert.equal(definePrompt(p), p);
  const found = scanDefinitionFiles(modulesDir);
  assert.ok(found.scanned.length >= 2, 'the scan reaches the core module\'s definition files');
  assert.deepEqual(found.violations, []);
});

test('definitions: the enforcement scan fails on a module that declares its own define function or calls one it did not import from core (Definitions REQ-01)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modules-fixture-'));
  try {
    fs.cpSync(moduleDir, path.join(root, 'core'), { recursive: true, filter: (src) => !src.includes('node_modules') });
    const other = path.join(root, 'other');
    fs.mkdirSync(path.join(other, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(other, 'package.json'), '{}');
    // A compliant module: imports the helpers from the core module.
    fs.writeFileSync(path.join(other, 'good.ts'), "import { defineAgent } from '../core/define.ts';\nexport const agents = { a: defineAgent({}) };\n");
    assert.deepEqual(scanDefinitionFiles(root).violations, []);
    // Its own declaration, in three forms.
    fs.writeFileSync(path.join(other, 'own-function.ts'), 'export function defineAgent(a) { return a; }\n');
    fs.writeFileSync(path.join(other, 'nested', 'own-const.js'), 'const definePrompt = (p) => p;\nmodule.exports = { definePrompt };\n');
    // A call with no import, and a call imported from somewhere that is not the core module.
    fs.writeFileSync(path.join(other, 'no-import.ts'), 'export const agents = { a: defineAgent({}) };\n');
    fs.writeFileSync(path.join(other, 'wrong-import.ts'), "import { definePrompt } from './mine.ts';\nexport const prompts = { p: definePrompt({}) };\n");
    const failing = scanDefinitionFiles(root).violations.map((v) => v.split(':')[0]).sort();
    assert.deepEqual(failing, [
      path.join('other', 'nested', 'own-const.js'),
      path.join('other', 'no-import.ts'),
      path.join('other', 'own-function.ts'),
      path.join('other', 'wrong-import.ts'),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('definitions: Backend, Frontend and DevOps are three profiles of software-engineer with identical model, stop rules, skills and tools (Migration REQ-03)', () => {
  const three = ['backend-agent', 'frontend-agent', 'devops-agent'];
  const resolved = three.map((id) => {
    const entry = manifest.vertair.agents[id];
    const agent = defs.agents[id];
    const prompt = promptOf(id);
    assert.equal(prompt.name.split('.')[0], 'software-engineer', id);
    assert.equal(prompt.name.split('.')[1], entry.profile, id);
    return { model: prompt.model, side: agent.sideA, turns: agent.maxSessionTurns, hooks: agent.hooks, skills: prompt.skills, tools: prompt.tools };
  });
  assert.deepEqual(resolved[1], resolved[0]);
  assert.deepEqual(resolved[2], resolved[0]);
  assert.deepEqual(resolved[0].skills, ['a2a-submit', 'comment-threads', 'memory-query']);
  const instr = three.map((id) => promptOf(id).instructions);
  assert.deepEqual(instr, [
    ['./instructions/backend-agent.md'],
    ['./instructions/frontend-agent.md'],
    ['./instructions/devops-agent.md'],
  ]);
});

test('definitions: Refinement is one definition with the commons skills (Migration REQ-04)', () => {
  const prompt = promptOf('refinement-agent');
  assert.deepEqual(prompt.skills, ['a2a-submit', 'comment-threads', 'memory-query']);
  assert.deepEqual(prompt.instructions, ['./instructions/refinement-agent.md']);
});

test('profiles: a base and two profiles compose instructions and skills in order and tools as a union (Definitions REQ-05)', async () => {
  const fx = await import('./fixtures/profile-module/definitions.ts');
  const a = fx.prompts[fx.agents['alpha-agent'].sideA.prompt];
  const b = fx.prompts[fx.agents['beta-agent'].sideA.prompt];
  assert.deepEqual(a.instructions, ['./instructions/base.md', './instructions/alpha.md']);
  assert.deepEqual(b.instructions, ['./instructions/base.md', './instructions/beta.md']);
  assert.deepEqual(a.skills, ['a2a-submit', 'comment-threads']);
  assert.deepEqual(b.skills, ['a2a-submit']);
  assert.deepEqual(a.tools, ['read-file', 'run-shell', 'fetch-web']);
  assert.deepEqual(b.tools, ['read-file', 'run-shell', 'edit-file']);
  assert.equal(a.prompt, 'Base text.\nAlpha text.\n');
});

test('definitions: changing one byte of an instruction file changes the prompt in a new process, and not the definition file (Definitions REQ-01)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core-module-'));
  try {
    const copy = path.join(tmp, 'core');
    fs.cpSync(moduleDir, copy, { recursive: true, filter: (s) => !s.includes(`${path.sep}test`) });
    const load = () =>
      execFileSync(process.execPath, ['--input-type=module', '-e',
        "const m = await import(process.argv[1]); console.log(JSON.stringify(m.prompts['software-engineer.backend'].prompt))",
        path.join(copy, 'definitions.ts')], { encoding: 'utf8' });
    const before = load();
    const defBytes = fs.readFileSync(path.join(copy, 'definitions.ts'));
    const file = path.join(copy, 'instructions', 'backend-agent.md');
    const bytes = fs.readFileSync(file);
    bytes[bytes.length - 2] = bytes[bytes.length - 2] ^ 1;
    fs.writeFileSync(file, bytes);
    assert.notEqual(load(), before);
    assert.deepEqual(fs.readFileSync(path.join(copy, 'definitions.ts')), defBytes);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('modules: no package-lock, no generated JavaScript outside tests, no dependencies entry (Definitions REQ-01)', () => {
  const files = walk(modulesDir).map((f) => path.relative(modulesDir, f));
  assert.equal(files.some((f) => f.endsWith('package-lock.json')), false);
  const js = files.filter((f) => /\.(js|mjs|cjs)$/.test(f) && !f.split(path.sep).includes('test'));
  assert.deepEqual(js, []);
  for (const f of files.filter((f) => f.endsWith('package.json') && !f.split(path.sep).includes('test'))) {
    assert.equal('dependencies' in JSON.parse(fs.readFileSync(path.join(modulesDir, f), 'utf8')), false, f);
  }
});

test('definitions: every relative import in a .ts file names its .ts file, and no syntax type stripping lacks is used (Definitions REQ-01)', () => {
  for (const f of walk(modulesDir).filter((f) => f.endsWith('.ts'))) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/from\s+'(\.[^']*)'/g)) assert.ok(m[1].endsWith('.ts'), `${f}: ${m[1]}`);
    assert.equal(/^\s*(export\s+)?(const\s+)?enum\s|^\s*(export\s+)?namespace\s/m.test(src), false, f);
    assert.equal(/constructor\s*\([^)]*\b(public|private|protected|readonly)\b/.test(src), false, f);
  }
});

test('definitions: a definition names only Vertair tool names (Definitions REQ-03)', () => {
  const allowed = new Set([
    'read-file', 'edit-file', 'write-file', 'search-files', 'run-shell', 'fetch-web', 'search-web',
    ...tools.scriptTools.map((t) => t.name),
  ]);
  const requested = new Set();
  for (const p of Object.values(defs.prompts)) for (const t of p.tools) requested.add(t);
  for (const id of NON_STANDARD_IDS) for (const t of manifest.vertair.agents[id].tools) requested.add(t);
  for (const t of requested) assert.ok(allowed.has(t), t);
  // Every migrated agent requests every name (Migration REQ-05).
  for (const p of Object.values(defs.prompts)) assert.deepEqual([...p.tools].sort(), [...allowed].sort());
  for (const id of NON_STANDARD_IDS) assert.deepEqual([...manifest.vertair.agents[id].tools].sort(), [...allowed].sort());
});

test('definitions: every prompt names a model reference (Definitions REQ-11)', () => {
  const src = fs.readFileSync(path.join(moduleDir, 'definitions.ts'), 'utf8');
  assert.equal([...src.matchAll(/definePrompt\(/g)].length >= 1, true);
  for (const p of Object.values(defs.prompts)) assert.equal(p.model, 'standard');
  for (const id of NON_STANDARD_IDS) assert.equal(manifest.vertair.agents[id].model, 'standard');
});

// ---- Tool Suite REQ-03

test('tools: tools.ts declares exactly a2a-submit, request-artifact, thread-state and memory-query, each with an existing script; no definition lists gateway-publish (Tool Suite REQ-03)', () => {
  assert.deepEqual(tools.scriptTools.map((t) => t.name), ['a2a-submit', 'request-artifact', 'thread-state', 'memory-query']);
  for (const t of tools.scriptTools) {
    assert.ok(t.description.length > 0);
    assert.ok(fs.existsSync(path.join(repoRoot, t.script)), t.script);
  }
  for (const p of Object.values(defs.prompts)) {
    assert.ok(['a2a-submit', 'request-artifact', 'thread-state', 'memory-query'].every((n) => p.tools.includes(n)));
    assert.equal(p.tools.includes('gateway-publish'), false);
  }
  assert.equal(JSON.stringify(manifest).includes('gateway-publish'), false);
});

// ---- Agent Memory Query REQ-01, REQ-13

test('memory-query: every agent of every installed module is granted the tool and its skill (Agent Memory Query REQ-13)', async () => {
  const seen = [];
  for (const e of fs.readdirSync(modulesDir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    const m = JSON.parse(fs.readFileSync(path.join(modulesDir, e.name, 'package.json'), 'utf8'));
    for (const [id, entry] of Object.entries(m.vertair.agents)) {
      const grant = entry.exception ? entry : (await import(path.join(modulesDir, e.name, entry.definition))).prompts[entry.prompt];
      assert.ok(grant.tools.includes('memory-query'), `${id} has the tool`);
      assert.ok(grant.skills.includes('memory-query'), `${id} has the skill`);
      seen.push(id);
    }
  }
  for (const id of [...SIX, 'archivist-agent', 'quality-engineer-agent']) assert.ok(seen.includes(id), id);
});

test('memory-query: the skill has the six headings, the description the same six points, and neither names an address or a route (Agent Memory Query REQ-13)', () => {
  const skill = fs.readFileSync(path.join(repoRoot, 'setup', 'commons', 'skills', 'memory-query', 'SKILL.md'), 'utf8');
  const { description } = defs.tools['memory-query'];
  const points = ['When to ask', 'How to ask', 'How to weigh the answer', 'What a passage is', 'What not to repeat', 'When there is no answer'];
  assert.match(skill, /^---\nname: memory-query\n/);
  assert.deepEqual([...skill.matchAll(/^## (.+)$/gm)].map((h) => h[1]), points);
  assert.deepEqual(points.filter((p) => !description.includes(`${p}: `)), []);
  assert.equal(tools.scriptTools.find((t) => t.name === 'memory-query').description, description);
  const address = /:\/\/|:\d{2,5}\b|localhost|MEMORY_API_URL|\b(GET|POST)\b|(^|[\s`"'(])\/[a-z]/m;
  assert.match('ask http://memory', address);
  assert.match('read `/retrieve/queries`', address);
  for (const text of [skill, description]) {
    assert.doesNotMatch(text, address);
    assert.doesNotMatch(text, /\bretrieve\b/);
  }
});

test('memory-query: the runtime\'s catalog finds the function form in the core module, and it sends the caller of its context (Agent Memory Query REQ-01, REQ-02)', async (t) => {
  const { catalog } = await import('../../../runtime/tools.ts');
  const { memoryAnswer, startMemory } = await import('../../../runtime/test/stand-in-memory.js');
  const found = (await catalog(modulesDir)).tool('memory-query');
  assert.equal(found.kind, 'function');
  assert.equal(found.module.name, 'core');
  assert.equal(found.description, defs.tools['memory-query'].description);
  const ITEM = '0b6f6f0e-3c1d-4c39-9d0a-5a8f1f6d2b11';
  const body = memoryAnswer('a passage');
  const server = await startMemory(() => ({ body }));
  const credentials = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-credentials-'));
  fs.writeFileSync(path.join(credentials, 'backend-agent'), 'made-up-token');
  process.env.MEMORY_API_URL = server.url;
  process.env.VERTAIR_MEMORY_TOKEN_DIR = credentials;
  t.after(async () => {
    delete process.env.MEMORY_API_URL;
    delete process.env.VERTAIR_MEMORY_TOKEN_DIR;
    fs.rmSync(credentials, { recursive: true, force: true });
    await server.close();
  });
  const answer = await found.definition.execute({}, { question: 'q' }, { agentId: 'backend-agent', threadId: ITEM, session: 'session-1' });
  assert.deepEqual(answer, { status: 'success', result: body });
  assert.deepEqual(server.requests.map((r) => r.body), [
    { question: 'q', caller: { kind: 'agent', sessionId: 'session-1', workItemId: ITEM } },
  ]);
});

// ---- Migration REQ-04: requirements-first

test('skill: requirements-first is carried as text and every skill a PM Agent lists exists in the approved set (Migration REQ-04)', () => {
  const skill = fs.readFileSync(path.join(moduleDir, 'skills', 'requirements-first', 'SKILL.md'), 'utf8');
  assert.match(skill, /^---\nname: requirements-first\n/);
  assert.equal(/\]\(\.\.\//.test(skill), false, 'no link to a document outside Source');
  const approved = new Set([
    ...fs.readdirSync(path.join(repoRoot, 'setup', 'commons', 'skills')),
    ...fs.readdirSync(path.join(moduleDir, 'skills')),
  ]);
  for (const id of NON_STANDARD_IDS) for (const s of manifest.vertair.agents[id].skills) assert.ok(approved.has(s), s);
});

// ---- Migration REQ-09

test('the retired desktop agent is gone: no instruction file, definition or manifest names it (Migration REQ-09)', () => {
  const hits = walk(moduleDir)
    .filter((f) => !f.includes(`${path.sep}test${path.sep}`))
    .filter((f) => fs.readFileSync(f, 'utf8').includes(RETIRED_ID));
  assert.deepEqual(hits, []);
});

// ---- Agent Runtime REQ-06, REQ-11, REQ-14

test('migration: each standard agent runs harness_turn, drops stopOnResponse, stops after one session turn, and its entry names its v10.0 prompt (Runtime REQ-06, REQ-14)', () => {
  const v100Prompts = {
    'refinement-agent': 'refinement',
    'backend-agent': 'software-engineer.backend',
    'frontend-agent': 'software-engineer.frontend',
    'devops-agent': 'software-engineer.devops',
  };
  for (const id of STANDARD_IDS) {
    assert.deepEqual(defs.agents[id].sideA, { handler: 'harness_turn' }, id);
    assert.equal(defs.agents[id].maxSessionTurns, 1, id);
    assert.equal(manifest.vertair.agents[id].prompt, v100Prompts[id], id);
    assert.equal(promptOf(id).model, 'standard', `${id} keeps its v10.0 model`);
  }
});

test('migration: the handlers export resolves each side\'s handler name to the core module\'s defineHandler object (Runtime REQ-06)', () => {
  assert.deepEqual(Object.keys(defs.handlers), ['harness_turn']);
  assert.equal(typeof defs.handlers.harness_turn.execute, 'function');
  for (const id of STANDARD_IDS) assert.ok(defs.handlers[defs.agents[id].sideA.handler], id);
});

test('migration: harness_turn runs the one harness turn its execution offers, and nothing else (Runtime REQ-06)', async () => {
  const calls = [];
  const state = { execution: { runHarnessTurn: async () => { calls.push('turn'); } } };
  await defs.handlers.harness_turn.execute(state, { text: 'dispatch' });
  assert.deepEqual(calls, ['turn']);
});

test('migration: each PM Agent\'s entry declares maxSessionTurns 1 and requests thread-state (Runtime REQ-11, REQ-14)', () => {
  for (const id of NON_STANDARD_IDS) {
    const entry = manifest.vertair.agents[id];
    assert.equal(entry.maxSessionTurns, 1, id);
    assert.ok(entry.tools.includes('thread-state'), id);
    assert.equal(entry.prompt, undefined, `${id} has no definition and so no prompt export`);
  }
});

test('migration: every migrated entry agent\'s resolved tools include thread-state (Runtime REQ-11)', () => {
  for (const id of STANDARD_IDS) assert.ok(promptOf(id).tools.includes('thread-state'), id);
});

// ---- Refinement Blockers and Write Sets REQ-09 to REQ-13: the instruction text

const instructionText = (name) => fs.readFileSync(path.join(moduleDir, 'instructions', name), 'utf8').replace(/\s+/g, ' ');

test('RB REQ-09: the Refinement Agent lists the story\'s subtasks first and adds only what is missing', () => {
  const text = instructionText('refinement-agent.md');
  assert.ok(text.includes('work-items?parentId=$A2A_TASK_ID'));
  assert.ok(text.indexOf('List the Existing Subtasks First') < text.indexOf('## Decomposition Rules'));
  assert.match(text, /Keep every existing subtask\. Create only the work that none of them covers\./);
  assert.match(text, /name that subtask as a blocker with its `id`\. Do not name one whose `status` is `cancelled` or `failed`/);
  assert.match(text, /not in a final status, use `input-required` and create nothing\. The question names the subtask and the change\./);
});

test('RB REQ-09: the two rules of "One subtask per agent role" stay', () => {
  const text = instructionText('refinement-agent.md');
  assert.match(text, /A change that a person's comment asks for after the existing subtasks were delivered is missing work\./);
  assert.match(text, /use `input-required` to ask what to change\. Do not report `completed`\./);
});

test('RB REQ-10: the Refinement Agent\'s text says how to order, block, predict, declare artifact paths and shared files', () => {
  const text = instructionText('refinement-agent.md');
  assert.match(text, /Create a blocker before the subtasks that wait for it\. Make one call at a time, and copy the blocker's id from the tool's output\./);
  assert.match(text, /Name a blocker only when the subtask cannot be built or verified without the blocker's merged work/);
  assert.match(text, /Two subtasks that change the same file are kept apart already\. Do not add a blocker for that\./);
  assert.match(text, /Read the file list of the project's integration branch before you declare\./);
  assert.match(text, /tests included/);
  assert.match(text, /Use a directory where the exact names are unknown/);
  assert.match(text, /Write that path in the description, without the artifact's id\. Declare it in the write set too/);
  assert.match(text, /If the librarian prints a different path because yours is taken, the file is outside the declared set/);
  assert.match(text, /Declare it on each subtask that is expected to change it, and on no other\./);
  assert.match(text, /No file is exempt\./);
});

test('RB REQ-04: the undeclared form uses the flag names of the submission tool', () => {
  const text = instructionText('refinement-agent.md');
  for (const flag of ['--blocked-by', '--writes-file', '--writes-service']) assert.ok(text.includes(flag), flag);
  assert.match(text, /Give neither `--writes-file` nor `--writes-service`\. The subtask is then undeclared\./);
  assert.match(text, /Do not declare the whole repository, and do not guess a broad directory\. Never pass an empty list\./);
  assert.match(text, /Your `completed` summary names each subtask you left undeclared and says why\./);
  assert.match(text, /A successful `create-subtask` call prints `subtask <id>`\./);
});

test('RB REQ-12: one subtask records a project-wide convention and declares CLAUDE.md', () => {
  const text = instructionText('refinement-agent.md');
  assert.match(text, /give the work of recording it to one subtask, and declare `CLAUDE\.md` in that subtask's write set\. No other subtask declares `CLAUDE\.md`\./);
});

test('RB REQ-11: both searches of the specification find nothing in the shipped files', () => {
  const sites = new RegExp(['[Kk]ey [Dd]irectories', 'Entry' + ' Points', 'Available' + ' Agents', '[Pp]roject [Mm]ap\\b'].join('|'));
  const steps = /Update CLAUDE\.md|Keeping CLAUDE\.md/;
  const files = (...roots) => roots.flatMap((r) => walk(path.join(repoRoot, r)).filter((f) => !f.includes('node_modules')));
  for (const f of files('setup/modules', 'scripts', 'docs', 'projects')) {
    const body = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(body, sites, f);
  }
  for (const f of files('setup/modules')) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), steps, f);
});

test('RB REQ-11: backend and frontend Step 5 is the one convention rule, and both still read the file', () => {
  for (const name of ['backend-agent.md', 'frontend-agent.md']) {
    const text = instructionText(name);
    assert.match(text, /Add a line to the Conventions section of `\/workspace\/CLAUDE\.md` only when your work introduces a convention that later work must follow and the code does not show\./, name);
    assert.ok(text.includes('cat /workspace/CLAUDE.md'), name);
    assert.ok(text.includes('Follow the conventions in that file.'), name);
  }
});

test('RB REQ-11: the init-project.sh stub and the sample projects hold only framework, conventions and test framework', () => {
  const sections = (text) => [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  const script = fs.readFileSync(path.join(repoRoot, 'scripts', 'init-project.sh'), 'utf8');
  const stub = script.slice(script.indexOf("<<CLAUDEMD\n"), script.indexOf('\nCLAUDEMD\n'));
  assert.deepEqual(sections(stub), ['Framework / Runtime', 'Conventions', 'Test Framework']);
  for (const p of ['hello-web', 'hello-desktop']) {
    const body = fs.readFileSync(path.join(repoRoot, 'projects', p, 'src', 'CLAUDE.md'), 'utf8');
    assert.deepEqual(sections(body), ['Framework / Runtime', 'Conventions', 'Test Framework'], p);
  }
  const doc = fs.readFileSync(path.join(repoRoot, 'docs', 'ClaudeInstructions.md'), 'utf8');
  const s33 = doc.slice(doc.indexOf('### 3.3 '), doc.indexOf('### 3.4 '));
  assert.ok(s33.startsWith('### 3.3 Project Notes (CLAUDE.md)'));
});

test('RB REQ-13: backend, frontend and DevOps tell the agent that an old list in CLAUDE.md may be out of date', () => {
  for (const name of ['backend-agent.md', 'frontend-agent.md', 'devops-agent.md']) {
    assert.match(instructionText(name), /A list of folders, start files or agents in (it|that file) may be out of date\. Check the tree, and do not update such a list\./, name);
  }
});

test('RB REQ-14: the Refinement Agent requests no delivery and still names and declares each artifact\'s path', () => {
  const text = instructionText('refinement-agent.md');
  assert.doesNotMatch(text, /request-artifact|[Rr]equesting|request its delivery|artifact delivery/);
  assert.match(text, /The agent that builds the subtask requests the file itself, at that path\./);
  assert.ok(text.includes('--artifact-link'));
});

test('RB REQ-14: each building agent requests the artifacts its work needs before it starts', () => {
  for (const name of ['backend-agent.md', 'frontend-agent.md', 'devops-agent.md']) {
    const text = instructionText(name).replace(/\s+/g, ' ');
    assert.match(text, /Before you start the work, request each linked artifact your work needs\. When the description names a path for it, request it at that path\./, name);
    assert.doesNotMatch(text, /may request it directly/, name);
    assert.ok(text.includes('request-artifact.js $PROJECT_NAME <artifact-id> <requested-path>'), name);
  }
});

test('Release in Vertair REQ-06: the three coding agents name the three branch prefixes with their use, and the breaking change line', () => {
  for (const name of ['backend-agent.md', 'frontend-agent.md', 'devops-agent.md']) {
    const text = instructionText(name).replace(/\s+/g, ' ');
    assert.ok(text.includes('`feature/` for new behavior.'), name);
    assert.ok(text.includes('`bugfix/` for a repair.'), name);
    assert.ok(text.includes('`chore/` for work that a user does not notice.'), name);
    assert.ok(text.includes('Use no other prefix. The platform\'s clean-up of merged branches knows only these three.'), name);
    assert.ok(text.includes('When the pull request breaks an existing use of the software, its description has a line that begins with `BREAKING CHANGE:` and says what breaks. No other pull request has such a line.'), name);
  }
});

test('Release in Vertair REQ-06: the Backend and Frontend Agents\' commands show the prefix, not feature/ alone', () => {
  for (const name of ['backend-agent.md', 'frontend-agent.md']) {
    const text = instructionText(name);
    assert.doesNotMatch(text, /git checkout -b feature\//, name);
    assert.doesNotMatch(text, /git push origin feature\//, name);
    assert.ok(text.includes('git checkout -b <prefix>/<reference>-short-description origin/dev'), name);
    assert.ok(text.includes('git push origin <prefix>/<reference>-short-description'), name);
    assert.ok(text.includes('`<prefix>` is one of three:'), name);
  }
});
