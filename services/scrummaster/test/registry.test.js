'use strict';

// ScrumMaster's registry builds its roster from module manifests (Agent
// Discovery REQ-01 to REQ-05): the real core module under setup/modules, and
// test modules written to a temporary directory.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { SETUP } = require('./support/agentDocs');
const { tempRoot, standardAgent, nonStandardAgent, writeModule, writeProjects } = require('./support/testModules');

const CORE_MODULES = path.join(SETUP, 'modules');
const SHIPPED_PROJECTS = path.join(__dirname, '..', 'config', 'projects.json');

// A registry instance of its own, loaded from `modulesRoot` and
// `projectsFile`, with every line it logs while loading.
function loadRegistry(modulesRoot, projectsFile) {
  process.env.VERTAIR_MODULES_PATH = modulesRoot;
  process.env.PROJECTS_CONFIG_PATH = projectsFile;
  delete require.cache[require.resolve('../src/registry')];
  const registry = require('../src/registry');
  const logged = [];
  const original = { log: console.log, error: console.error };
  console.log = (...args) => logged.push(args.join(' '));
  console.error = (...args) => logged.push(args.join(' '));
  try {
    registry.load();
  } finally {
    console.log = original.log;
    console.error = original.error;
  }
  return { registry, logged };
}

function loadError(modulesRoot, projectsFile) {
  try {
    loadRegistry(modulesRoot, projectsFile);
  } catch (err) {
    return err;
  }
  return assert.fail('the registry loaded, but it should have failed');
}

// --- The core module (REQ-01, REQ-03) ---

test('the core module loads its six entry agents with their manifest fields and packageId', () => {
  const { registry } = loadRegistry(CORE_MODULES, SHIPPED_PROJECTS);
  const ids = ['refinement-agent', 'backend-agent', 'frontend-agent', 'devops-agent', 'pm-drafting-agent', 'pm-adjudicating-agent'];
  for (const id of ids) {
    const agent = registry.getAgent(id);
    assert.ok(agent, `${id} is indexed`);
    assert.equal(agent.packageId, 'vertair-core-agents');
    assert.ok(agent.displayName);
    assert.ok(agent.routing.channelSuffix);
    assert.ok(agent.agentCard.name);
  }
  // The installed modules: the core module and the two v10.2 modules, each in its own directory.
  const modules = registry.getModules();
  assert.deepEqual(modules.map(m => m.dirName), ['archivist', 'core', 'quality-engineer']);
  assert.equal(modules.find(m => m.dirName === 'core').packageId, 'vertair-core-agents');
  for (const m of modules) {
    const manifest = JSON.parse(fs.readFileSync(path.join(CORE_MODULES, m.dirName, 'package.json'), 'utf8'));
    assert.equal(m.packageId, manifest.name, `${m.dirName}'s packageId is its manifest's name`);
  }
});

test('the Quality Engineer and Archivist modules index their entry agents with their suffixes, kept out of the Refinement offer (v10.2)', () => {
  const projectsFile = writeProjects(tempRoot(), [{
    name: 'everything',
    agents: ['refinement-agent', 'backend-agent', 'quality-engineer-agent', 'archivist-agent'],
  }]);
  const { registry } = loadRegistry(CORE_MODULES, projectsFile);
  const expected = {
    'quality-engineer-agent': { module: 'quality-engineer', displayName: 'Quality Engineer Agent', suffix: 'quality' },
    'archivist-agent': { module: 'archivist', displayName: 'Archivist Agent', suffix: 'archivist' },
  };
  for (const [id, want] of Object.entries(expected)) {
    const agent = registry.getAgent(id);
    assert.ok(agent, `${id} is indexed`);
    assert.equal(agent.displayName, want.displayName);
    assert.equal(agent.routing.channelSuffix, want.suffix);
    assert.equal(agent.assignableByRefinement, false, `${id} is kept out of the Refinement offer`);
    assert.deepEqual(registry.getModules().find(m => m.entryAgents.includes(id)).dirName, want.module);
  }
  assert.deepEqual(registry.getRefinementAssignableAgents('everything').map(a => a.id), ['refinement-agent', 'backend-agent']);
});

// The catalog's entries at the base commit (ScrumMaster's catalog file at
// 058ea63, deleted by Agent Migration REQ-07), less the retired
// Desktop Agent (REQ-09): each id's display name, channel suffix and agent
// card, copied here as data.
const BASE_CATALOG = {
  "refinement-agent": {
    "displayName": "Refinement Agent",
    "channelSuffix": "refinement",
    "agentCard": {
      "name": "Refinement Agent",
      "description": "Decomposes an implementation-ready story into subtasks and assigns each to the agent role required to implement it.",
      "version": "1.0.0",
      "skills": [
        {
          "id": "decompose-story",
          "name": "Decompose story",
          "description": "Breaks a validated story down into self-contained subtasks, one per required agent role, and assigns each an owner."
        }
      ]
    }
  },
  "backend-agent": {
    "displayName": "Backend Agent",
    "channelSuffix": "backend",
    "agentCard": {
      "name": "Backend Agent",
      "description": "Implements APIs, business logic, and data persistence.",
      "version": "1.0.0",
      "skills": [
        {
          "id": "implement-backend-change",
          "name": "Implement backend change",
          "description": "Implements, verifies, and opens a pull request for a backend subtask's described behavior."
        }
      ]
    }
  },
  "frontend-agent": {
    "displayName": "Frontend Agent",
    "channelSuffix": "frontend",
    "agentCard": {
      "name": "Frontend Agent",
      "description": "Implements UI, components, styling, and client-side logic.",
      "version": "1.0.0",
      "skills": [
        {
          "id": "implement-frontend-change",
          "name": "Implement frontend change",
          "description": "Implements, verifies, and opens a pull request for a frontend subtask's described behavior."
        }
      ]
    }
  },
  "devops-agent": {
    "displayName": "DevOps Agent",
    "channelSuffix": "devops",
    "agentCard": {
      "name": "DevOps Agent",
      "description": "Owns pipelines, infrastructure, and deployment configuration.",
      "version": "1.0.0",
      "skills": [
        {
          "id": "operate-cicd-pipeline",
          "name": "Operate CI/CD pipeline",
          "description": "Maintains, triages, and troubleshoots the pipeline connecting GitHub and Jenkins for a project."
        }
      ]
    }
  },
  "pm-drafting-agent": {
    "displayName": "PM Drafting Agent",
    "channelSuffix": "pm-drafting",
    "agentCard": {
      "name": "PM Drafting Agent",
      "description": "Creates and edits PRDs, feature specifications, build briefs and remediations in the library, and opens a version's lifecycle steps.",
      "version": "1.0.0",
      "skills": [
        {
          "id": "draft-document",
          "name": "Draft document",
          "description": "Creates a document from its type's template, or edits one in place, filling only what cited sources support."
        }
      ]
    }
  },
  "pm-adjudicating-agent": {
    "displayName": "PM Adjudicating Agent",
    "channelSuffix": "pm-adjudicating",
    "agentCard": {
      "name": "PM Adjudicating Agent",
      "description": "Settles a question raised during definition work by an earlier answer, or turns it into an open decision a person answers, and records the answer.",
      "version": "1.0.0",
      "skills": [
        {
          "id": "adjudicate-question",
          "name": "Adjudicate question",
          "description": "Searches for an earlier answer and cites it as a finding, or puts an open decision in menu form for a person."
        }
      ]
    }
  }
};

test('the core module\'s agents in the index are the base catalog\'s ids, display names, suffixes and cards, less the retired agent', () => {
  const { registry } = loadRegistry(CORE_MODULES, SHIPPED_PROJECTS);
  const { deriveAgentCard } = require('../src/a2a/agentCard');
  const indexed = registry.getModules().filter(m => m.dirName === 'core').flatMap(m => m.entryAgents).sort();
  assert.deepEqual(indexed, Object.keys(BASE_CATALOG).sort(), 'the index holds exactly the base catalog\'s ids, less the retired one');
  for (const [id, expected] of Object.entries(BASE_CATALOG)) {
    const agent = registry.getAgent(id);
    assert.equal(agent.displayName, expected.displayName, `${id}'s display name`);
    assert.equal(agent.routing.channelSuffix, expected.channelSuffix, `${id}'s channel suffix`);
    assert.deepEqual(agent.agentCard, expected.agentCard, `${id}'s agent card`);
    assert.deepEqual(deriveAgentCard(agent), deriveAgentCard({ agentCard: expected.agentCard }), `${id}'s derived card`);
  }
});

test("a standard agent's index entry carries its definition, its version and its instruction paths", () => {
  const { registry } = loadRegistry(CORE_MODULES, SHIPPED_PROJECTS);
  const backend = registry.getAgent('backend-agent');
  const bytes = fs.readFileSync(path.join(CORE_MODULES, 'core', 'definitions.ts'));
  assert.equal(backend.definitionFile.rel, 'core/definitions.ts');
  assert.equal(backend.definitionFile.version, crypto.createHash('sha256').update(bytes).digest('hex'));
  assert.equal(backend.profile, 'backend');
  assert.equal(backend.agentDefinition.name, 'backend-agent');
  assert.deepEqual(backend.instructionPaths, ['/agent-docs/modules/core/instructions/backend-agent.md']);

  const pm = registry.getAgent('pm-drafting-agent');
  assert.equal(pm.definitionFile, undefined, 'a non-standard agent has no definition file');
  assert.deepEqual(pm.instructionPaths, ['/agent-docs/modules/core/instructions/pm-drafting-agent.md']);
});

test('getEffectiveAgents and getRefinementAssignableAgents keep their results', () => {
  const projectsFile = writeProjects(tempRoot(), [{
    name: 'everything',
    agents: ['refinement-agent', 'backend-agent', 'frontend-agent', 'devops-agent', 'pm-drafting-agent', 'pm-adjudicating-agent'],
  }]);
  const { registry } = loadRegistry(CORE_MODULES, projectsFile);
  assert.equal(registry.getEffectiveAgents('everything').length, 6);
  assert.deepEqual(registry.getRefinementAssignableAgents('everything').map(a => a.id),
    ['refinement-agent', 'backend-agent', 'frontend-agent', 'devops-agent']);
  assert.equal(registry.getEffectiveAgents('no-such-project').length, 0);
  assert.equal(registry.isPmAgent('pm-drafting-agent'), true);
  assert.equal(registry.isPmAgent('backend-agent'), false);
});

test('stream names keep their form', () => {
  const { registry } = loadRegistry(CORE_MODULES, SHIPPED_PROJECTS);
  assert.equal(registry.agentStreamName('test-project', 'backend'), 'vertair:agent:test-project:backend');
  assert.equal(registry.gatewayStreamName('test-project'), 'vertair:gateway:test-project');
});

// --- Discovery (REQ-02) ---

test('a directory with no package.json is skipped with one log line naming it', () => {
  const root = tempRoot();
  writeModule(root, 'alpha', { agents: [standardAgent('alpha-agent')] });
  fs.mkdirSync(path.join(root, 'not-a-module'));
  const projectsFile = writeProjects(tempRoot(), [{ name: 'p', agents: ['alpha-agent'] }]);
  const { registry, logged } = loadRegistry(root, projectsFile);
  assert.ok(registry.getAgent('alpha-agent'));
  const skipped = logged.filter(line => line.includes('not-a-module'));
  assert.equal(skipped.length, 1);
  assert.match(skipped[0], /no package\.json/);
});

test("VERTAIR_MODULES_PATH set to another directory indexes that directory's modules only", () => {
  const root = tempRoot();
  writeModule(root, 'alpha', { agents: [standardAgent('alpha-agent')] });
  const projectsFile = writeProjects(tempRoot(), [{ name: 'p', agents: ['alpha-agent'] }]);
  const { registry } = loadRegistry(root, projectsFile);
  assert.deepEqual(registry.getModules().map(m => m.packageId), ['test-alpha']);
  assert.equal(registry.getAgent('backend-agent'), null);
  assert.equal(registry.getAgent('alpha-agent').packageId, 'test-alpha');
});

// --- Validation (REQ-04) ---

test('an invalid manifest fails startup with one message naming every problem and its module', () => {
  const root = tempRoot();
  writeModule(root, 'no-name', { agents: [standardAgent('a-agent')], manifest: { name: undefined } });
  writeModule(root, 'old-spec', {
    agents: [standardAgent('b-agent')],
    manifest: { vertair: { specVersion: '0.1.0', agents: { 'b-agent': standardAgent('b-agent').entry } } },
  });
  writeModule(root, 'no-keyword', { agents: [standardAgent('c-agent')], manifest: { keywords: [] } });
  writeModule(root, 'unlisted', {
    agents: [standardAgent('d-agent')],
    manifest: { standardagent: { entryAgents: ['d-agent', 'ghost-entry'] } },
  });
  writeModule(root, 'extra-entry', {
    agents: [standardAgent('e-agent'), standardAgent('e2-agent')],
    manifest: { standardagent: { entryAgents: ['e-agent'] } },
  });
  writeModule(root, 'dup-id', { agents: [standardAgent('a-agent')] });
  writeModule(root, 'dup-package', { agents: [standardAgent('f-agent')], packageId: 'test-old-spec' });
  writeModule(root, 'hooks', { agents: [standardAgent('g-agent')], manifest: { standardagent: { entryAgents: ['g-agent'], parentHooks: ['x'] } } });
  writeModule(root, 'no-exception-reason', { agents: [nonStandardAgent('h-agent', { exception: '' })] });
  writeModule(root, 'no-instructions', { agents: [nonStandardAgent('i-agent', { instructions: undefined })] });
  writeModule(root, 'both', { agents: [nonStandardAgent('j-agent', { definition: 'definitions.js' })] });
  writeModule(root, 'neither', { agents: [standardAgent('k-agent', { entry: { definition: undefined } })] });
  writeModule(root, 'wrong-profile', { agents: [standardAgent('l-agent', { profile: 'backend', entry: { profile: 'frontend' } })] });

  const err = loadError(root, writeProjects(tempRoot(), [{ name: 'p', agents: [] }]));
  const message = err.message;
  assert.match(message, /^Invalid module manifests under /);
  // Modules are read in name order, so the second module to claim an agent id
  // or a packageId is the one named with the problem.
  const expected = [
    /module both: agent "j-agent": holds "exception" and also "definition" or "profile"/,
    /module hooks: "standardagent\.parentHooks" must be absent/,
    /module extra-entry: agent "e2-agent": has a "vertair\.agents" entry but is not in "standardagent\.entryAgents"/,
    /module neither: agent "k-agent": holds neither "exception" nor "definition"/,
    /module no-exception-reason: agent "h-agent": "exception" must say which standard-agent test the agent meets \(broad reach, or work that cannot be clearly defined in advance\) and why/,
    /module no-instructions: agent "i-agent": "instructions" \(its one instruction file\) is required/,
    /module no-keyword: "keywords" must be an array that includes "standardagent"/,
    /module no-name: "name" \(the packageId\) is required/,
    /module no-name: agent "a-agent": is also offered by module dup-id/,
    /module old-spec: packageId "test-old-spec" is also used by module dup-package/,
    /module old-spec: "vertair\.specVersion" is "0\.1\.0"; it must be "0\.2\.0"/,
    /module unlisted: entry agent "ghost-entry" has no "vertair\.agents" entry/,
    /module wrong-profile: agent "l-agent": "profile" frontend is not a profile of its definition/,
  ];
  for (const pattern of expected) assert.match(message, pattern);
  assert.equal(message.split('\n').length, expected.length + 1, 'one line per problem, under one heading');
});

test("a definition that exports no agent under the entry's id fails validation, naming the module", () => {
  const root = tempRoot();
  const agent = standardAgent('m-agent');
  agent.definition = null;
  writeModule(root, 'missing-export', { agents: [agent] });
  const err = loadError(root, writeProjects(tempRoot(), [{ name: 'p', agents: [] }]));
  assert.match(err.message, /module missing-export: agent "m-agent": its definition definitions\.js exports no agent under "m-agent"/);
});

// --- Absent agents (REQ-05) ---

test('a project naming an absent agent loads, keeps the name, and logs one line naming the agent and the project', () => {
  const root = tempRoot();
  writeModule(root, 'alpha', { agents: [standardAgent('alpha-agent')] });
  const projectsFile = writeProjects(tempRoot(), [
    { name: 'with-ghost', agents: ['alpha-agent', 'ghost-agent'] },
    { name: 'other', agents: ['ghost-agent'] },
  ]);
  const { registry, logged } = loadRegistry(root, projectsFile);

  assert.deepEqual(registry.getProject('with-ghost').agents, ['alpha-agent', 'ghost-agent']);
  assert.deepEqual(registry.getEffectiveAgents('with-ghost').map(a => a.id), ['alpha-agent']);
  assert.deepEqual(registry.getRefinementAssignableAgents('with-ghost').map(a => a.id), ['alpha-agent']);
  const lines = logged.filter(line => line.includes('ghost-agent'));
  assert.deepEqual(lines, [
    '[registry] Agent "ghost-agent" is absent from project "with-ghost": no installed module offers it',
    '[registry] Agent "ghost-agent" is absent from project "other": no installed module offers it',
  ]);
});

test("the Refinement Agent's ALLOWED AGENTS block does not name an absent agent", () => {
  const projectsFile = writeProjects(tempRoot(), [{ name: 'p', agents: ['refinement-agent', 'backend-agent', 'ghost-agent'] }]);
  const { registry } = loadRegistry(CORE_MODULES, projectsFile);
  const { buildTaskPrompt } = require('../src/prompt');
  const issue = { key: '1', summary: 's', comments: [] };
  const prompt = buildTaskPrompt(issue, registry.getAgent('refinement-agent'), {
    allowedAgents: registry.getRefinementAssignableAgents('p'),
  });
  const block = prompt.slice(prompt.indexOf('## ALLOWED AGENTS'));
  assert.match(block, /- backend-agent:/);
  assert.doesNotMatch(prompt, /ghost-agent/);
});

// --- Projects ---

test("a project's tools list is its tool policy; a project without one has none", () => {
  const projectsFile = writeProjects(tempRoot(), [
    { name: 'limited', agents: ['backend-agent'], tools: ['read-file', 'run-shell'] },
    { name: 'open', agents: ['backend-agent'] },
  ]);
  const { registry } = loadRegistry(CORE_MODULES, projectsFile);
  assert.deepEqual(registry.getProject('limited').tools, ['read-file', 'run-shell']);
  assert.equal(registry.getProject('open').tools, null);
});

test("Delivery Monitoring REQ-01: a project's stallMinutes are its bounds, and one it leaves out has its default", () => {
  const projectsFile = writeProjects(tempRoot(), [
    { name: 'none', agents: [] },
    { name: 'empty', agents: [], stallMinutes: {} },
    { name: 'one', agents: [], stallMinutes: { verification: 30 } },
    { name: 'both', agents: [], stallMinutes: { pullRequestBuild: 1, verification: 200 } },
  ]);
  const { registry } = loadRegistry(CORE_MODULES, projectsFile);
  assert.deepEqual(['none', 'empty', 'one', 'both'].map(name => registry.getProject(name).stallMinutes), [
    { pullRequestBuild: 60, verification: 90 }, { pullRequestBuild: 60, verification: 90 },
    { pullRequestBuild: 60, verification: 30 }, { pullRequestBuild: 1, verification: 200 },
  ]);
});

test('Delivery Monitoring REQ-01: a stallMinutes bound that is not a whole number above zero fails the load and names the field', () => {
  for (const field of ['pullRequestBuild', 'verification']) {
    for (const value of [0, '60', -5, 1.5, null, true]) {
      const file = writeProjects(tempRoot(), [{ name: 'p', agents: [], stallMinutes: { [field]: value } }]);
      assert.match(loadError(CORE_MODULES, file).message,
        new RegExp(`projects\\[0\\]\\.stallMinutes\\.${field} must be a whole number above zero when present \\(project: p\\)`), `${field}: ${JSON.stringify(value)}`);
    }
  }
  for (const value of [60, [60], null, 'x']) {
    const file = writeProjects(tempRoot(), [{ name: 'p', agents: [], stallMinutes: value }]);
    assert.match(loadError(CORE_MODULES, file).message, /projects\[0\]\.stallMinutes must be an object when present/);
  }
});

test('a malformed project configuration still fails startup', () => {
  const duplicate = writeProjects(tempRoot(), [{ name: 'p', agents: [] }, { name: 'p', agents: [] }]);
  assert.match(loadError(CORE_MODULES, duplicate).message, /duplicate project name "p"/);
  const badTools = writeProjects(tempRoot(), [{ name: 'p', agents: [], tools: 'read-file' }]);
  assert.match(loadError(CORE_MODULES, badTools).message, /projects\[0\]\.tools must be a list of tool names/);
});

test('an assignableByRefinement marker that is not true or false fails validation, naming the module and the agent', () => {
  const root = tempRoot();
  writeModule(root, 'marker', { agents: [standardAgent('x-agent', { entry: { assignableByRefinement: 'no' } })] });
  const err = loadError(root, writeProjects(tempRoot(), [{ name: 'p', agents: [] }]));
  assert.match(err.message, /module marker: agent "x-agent": "assignableByRefinement" must be true or false when present/);
});

// --- Handler working sides (Agent Runtime REQ-06, coordinator decision C11, SR-3-01) ---

// A fixture manifest whose agent's working side is a handler side: its
// manifest entry's `prompt` names the prompt it runs, as T6 writes the core
// module's in a later wave.
function handlerModule(root, { profile = 'backend', promptName = `test-engineer.${profile}`, entryPrompt = promptName } = {}) {
  const agent = standardAgent('h-agent', { profile, entry: { prompt: entryPrompt } });
  agent.prompt.name = promptName;
  agent.prompt.instructions = ['./instructions/h-agent.md', './instructions/shared.md'];
  agent.definition.sideA = { handler: 'harness_turn' };
  const dir = writeModule(root, 'handlers', { agents: [agent] });
  fs.writeFileSync(path.join(dir, 'instructions', 'shared.md'), '# shared\n');
  fs.appendFileSync(path.join(dir, 'definitions.js'),
    'exports.handlers = { harness_turn: { description: "One harness turn.", execute: async () => {} } };\n');
  return dir;
}

test("a handler working side's agent passes discovery: the profile check and the instruction files read the manifest entry's prompt", () => {
  const root = tempRoot();
  handlerModule(root);
  const { registry } = loadRegistry(root, writeProjects(tempRoot(), [{ name: 'p', agents: ['h-agent'] }]));
  const agent = registry.getAgent('h-agent');
  assert.equal(agent.profile, 'backend');
  assert.equal(agent.workingPrompt, 'test-engineer.backend');
  assert.deepEqual(agent.instructionPaths, [
    '/agent-docs/modules/handlers/instructions/h-agent.md', '/agent-docs/modules/handlers/instructions/shared.md',
  ]);
  assert.deepEqual(Object.keys(agent.handlers), ['harness_turn']);
});

test("a handler working side whose manifest prompt's profile is not the entry's profile fails validation, naming the prompt", () => {
  const root = tempRoot();
  handlerModule(root, { profile: 'backend', promptName: 'test-engineer.frontend' });
  const err = loadError(root, writeProjects(tempRoot(), [{ name: 'p', agents: [] }]));
  assert.match(err.message, /module handlers: agent "h-agent": .*test-engineer\.frontend/);
});

test('a manifest entry whose prompt is not a non-empty string fails validation, naming the agent', () => {
  const root = tempRoot();
  handlerModule(root, { entryPrompt: '' });
  const err = loadError(root, writeProjects(tempRoot(), [{ name: 'p', agents: [] }]));
  assert.match(err.message, /module handlers: agent "h-agent": .*prompt/);
});
