'use strict';

// The harness binding's tables, setup/binding/tables.json (Agent Definitions
// REQ-03, REQ-09, REQ-11; Coding-Agent Tool Suite REQ-03; Agent Migration
// REQ-05): their shape, their agreement with the core module's tool
// declarations and definitions, and the two searches that keep every harness
// term in the binding's own files.
//
// Run through setup/commons/tools/test.sh. The core module's TypeScript is
// loaded by Node's type stripping, with no build step.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const SETUP = path.join(__dirname, '..');
const REPO = path.join(SETUP, '..');
const MODULES = path.join(SETUP, 'modules');
const TABLES = JSON.parse(fs.readFileSync(path.join(__dirname, 'tables.json'), 'utf8'));

// Agent Definitions §4, Settled 4: the capabilities a definition names.
const CAPABILITIES = ['read-file', 'edit-file', 'write-file', 'search-files', 'run-shell', 'fetch-web', 'search-web'];

const importModule = file => import(pathToFileURL(file).href);

// Every installed module: a directory under setup/modules with a manifest.
function modules() {
  return fs.readdirSync(MODULES, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && fs.existsSync(path.join(MODULES, entry.name, 'package.json')))
    .map(entry => ({ name: entry.name, dir: path.join(MODULES, entry.name) }));
}

// Every file under `dir` whose name `keep` accepts, skipping node_modules.
function filesUnder(dir, keep) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') out.push(...filesUnder(full, keep));
    } else if (entry.isFile() && keep(entry.name)) out.push(full);
  }
  return out;
}

const quoted = term => new RegExp(`['"\`]${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`);

// The harness's command name and every `--` flag the binding's launch passes,
// read from the launch itself (setup/runtime/launch.ts), the one file besides the
// tables that may name them.
function launchTerms() {
  const source = fs.readFileSync(path.join(SETUP, 'runtime', 'launch.ts'), 'utf8');
  const command = /return \{ file: '([^']+)', args: launch\.args \}/.exec(source);
  assert.ok(command, 'the launch names the harness command');
  const flags = new Set([...source.matchAll(/[`'](--[A-Za-z][A-Za-z-]*)[=`']/g)].map(m => m[1]));
  assert.ok(flags.has('--model') && flags.has('--disallowedTools') && flags.has('--max-turns'), [...flags].join(' '));
  return { command: command[1], flags: [...flags] };
}

test('the tool table maps each Vertair tool name to a list of harness tools, and no harness tool to two names', () => {
  const seen = new Map();
  for (const [name, harnessTools] of Object.entries(TABLES.tools)) {
    assert.match(name, /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, `${name} is a Vertair name`);
    assert.ok(Array.isArray(harnessTools) && harnessTools.every(t => typeof t === 'string' && t), name);
    for (const tool of harnessTools) {
      assert.ok(!seen.has(tool), `${tool} is mapped by both ${seen.get(tool)} and ${name}`);
      seen.set(tool, name);
    }
  }
});

test('each capability maps to at least one harness tool, and every other row is a script tool mapping to none', () => {
  for (const name of CAPABILITIES) {
    assert.ok(TABLES.tools[name] && TABLES.tools[name].length > 0, `${name} maps to a harness tool`);
  }
  const scriptRows = Object.keys(TABLES.tools).filter(name => !CAPABILITIES.includes(name));
  for (const name of scriptRows) assert.deepStrictEqual(TABLES.tools[name], [], `${name} maps to no harness tool`);
});

// The `run-shell` row lists every harness tool that runs a shell command, so a
// grant without `run-shell` removes every way to run a script (Agent
// Definitions REQ-08: "a session whose grant lacks `run-shell` cannot run any
// script tool, whatever its grant lists"). The names come from the data file;
// the test asserts the row's shape and that no other row can run a shell.
test('the run-shell row lists its harness tools once each, and no other row lists any of them (REQ-08)', () => {
  const shell = TABLES.tools['run-shell'];
  assert.ok(Array.isArray(shell) && shell.length > 0, 'run-shell maps to at least one harness tool');
  assert.strictEqual(new Set(shell).size, shell.length, 'run-shell lists no harness tool twice');
  for (const [name, harnessTools] of Object.entries(TABLES.tools)) {
    if (name === 'run-shell') continue;
    for (const tool of shell) assert.ok(!harnessTools.includes(tool), `${tool} is mapped by ${name} as well as run-shell`);
  }
});

test('the table\'s script-tool rows and the union of every module\'s tools.ts declarations are the same names (Coding-Agent Tool Suite REQ-03; Agent Runtime REQ-11; Quality Engineer REQ-05; Archivist REQ-04)', async () => {
  const declared = [];
  for (const mod of modules()) {
    const file = path.join(mod.dir, 'tools.ts');
    if (!fs.existsSync(file)) continue;
    const { scriptTools } = await importModule(file);
    declared.push(...scriptTools.map(tool => tool.name));
  }
  assert.strictEqual(new Set(declared).size, declared.length, 'no two modules declare one script tool');
  const rows = Object.keys(TABLES.tools).filter(name => TABLES.tools[name].length === 0).sort();
  assert.deepStrictEqual(rows, [...declared].sort());
  assert.deepStrictEqual(
    [...declared].sort(),
    ['a2a-submit', 'alphaxiv', 'html2md', 'memory-query', 'qe-report', 'request-artifact', 'thread-state', 'tweet', 'xarticle'],
    'the core module\'s four, the Quality Engineer\'s one and the Archivist\'s four',
  );
  assert.ok(!('gateway-publish' in TABLES.tools), 'the raw entry point is declared for no agent');
});

test('each core module entry agent requests every table name except the script tools another module declares, and every model it names resolves (Agent Migration REQ-05; REQ-11)', async () => {
  const declaredBy = new Map();
  for (const mod of modules()) {
    const file = path.join(mod.dir, 'tools.ts');
    if (!fs.existsSync(file)) continue;
    const { scriptTools } = await importModule(file);
    for (const tool of scriptTools) declaredBy.set(tool.name, mod.name);
  }
  const others = new Set([...declaredBy].filter(([, owner]) => owner !== 'core').map(([name]) => name));
  assert.ok(others.size > 0, 'another module declares script tools');
  const names = Object.keys(TABLES.tools).filter(name => !others.has(name)).sort();
  const core = modules().find(mod => mod.name === 'core');
  const manifest = JSON.parse(fs.readFileSync(path.join(core.dir, 'package.json'), 'utf8'));
  for (const [id, entry] of Object.entries(manifest.vertair.agents)) {
    let prompt;
    if (entry.exception) {
      prompt = entry;
    } else {
      const definitions = await importModule(path.join(core.dir, entry.definition));
      // A migrated agent's working side is a handler side; its manifest entry names the prompt (C11).
      prompt = definitions.prompts[entry.prompt];
    }
    assert.deepStrictEqual([...prompt.tools].sort(), names, `core/${id} requests every name in the tool table that no other module declares`);
    assert.ok(typeof TABLES.models[prompt.model] === 'string' && TABLES.models[prompt.model],
      `${id}'s model reference "${prompt.model}" resolves to a harness model`);
  }
});

test('every other module\'s entry agents request only names the table holds, and every model they name resolves (REQ-11)', async () => {
  const names = new Set(Object.keys(TABLES.tools));
  let checked = 0;
  for (const mod of modules().filter(m => m.name !== 'core')) {
    const manifest = JSON.parse(fs.readFileSync(path.join(mod.dir, 'package.json'), 'utf8'));
    for (const [id, entry] of Object.entries(manifest.vertair.agents)) {
      const definitions = await importModule(path.join(mod.dir, entry.definition));
      const prompt = definitions.prompts[entry.prompt];
      assert.ok(prompt, `${mod.name}/${id} names the exported prompt "${entry.prompt}"`);
      for (const tool of prompt.tools) assert.ok(names.has(tool), `${mod.name}/${id} requests "${tool}", which the table has no row for`);
      assert.ok(typeof TABLES.models[prompt.model] === 'string' && TABLES.models[prompt.model],
        `${mod.name}/${id}'s model reference "${prompt.model}" resolves to a harness model`);
      checked += 1;
    }
  }
  assert.strictEqual(checked, 2, 'the Quality Engineer Agent and the Archivist Agent');
});

test('the model table maps the core module\'s one reference, standard, to a harness model', () => {
  assert.deepStrictEqual(Object.keys(TABLES.models), ['standard']);
  assert.match(TABLES.models.standard, /^[A-Za-z0-9][A-Za-z0-9._:\/@+-]*$/, 'one token the launch accepts');
});

test('no .ts or package.json under setup/modules names a harness tool, the harness command or a launch flag (Agent Definitions REQ-03)', () => {
  const { command, flags } = launchTerms();
  const harnessTools = Object.values(TABLES.tools).flat();
  const files = filesUnder(MODULES, name => name.endsWith('.ts') || name === 'package.json');
  assert.ok(files.length >= 4, `the search reaches the module's files: ${files.length}`);
  const offenders = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const term of [...harnessTools, command]) {
      if (quoted(term).test(text)) offenders.push(`${path.relative(REPO, file)}: ${term}`);
    }
    for (const flag of flags) if (text.includes(flag)) offenders.push(`${path.relative(REPO, file)}: ${flag}`);
  }
  assert.deepStrictEqual(offenders, []);
});

test('no .js file under services/scrummaster/src, tests included, names a harness tool or model (Agent Definitions REQ-09)', () => {
  const terms = [...Object.values(TABLES.tools).flat(), ...Object.values(TABLES.models)];
  const files = filesUnder(path.join(REPO, 'services', 'scrummaster', 'src'), name => name.endsWith('.js'));
  assert.ok(files.length >= 10, `the search reaches ScrumMaster's code: ${files.length}`);
  const offenders = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const term of terms) if (quoted(term).test(text)) offenders.push(`${path.relative(REPO, file)}: ${term}`);
  }
  assert.deepStrictEqual(offenders, []);
});

test('the searches are not vacuous: a quoted harness tool name is found', () => {
  const tool = TABLES.tools['read-file'][0];
  assert.ok(quoted(tool).test(`tools: ['${tool}']`));
  assert.ok(!quoted(tool).test(`${tool} your full agent definition`), 'prose using the same word is outside the search');
});
