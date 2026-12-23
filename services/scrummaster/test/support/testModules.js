'use strict';

// Test modules: module directories written to a temporary root, in the core
// module's manifest form (Agent Discovery REQ-01), each with a definition file
// whose named export `agents` maps an agent id to a `defineAgent` object and
// whose `prompts` holds each prompt it names (Agent Definitions REQ-05). The
// definition file is CommonJS JavaScript so a test can write it as text; the
// registry loads it with `require`, as it loads the core module's TypeScript.

const fs = require('fs');
const os = require('os');
const path = require('path');

function tempRoot(prefix = 'scrummaster-modules-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function card(name) {
  return { name, description: `${name} for a test.`, version: '1.0.0', skills: [] };
}

// A standard-form agent: its manifest entry, its definition and its prompt.
// `prompt` and `agent` override or add properties on the prompt and the
// agent; `side` on the working side.
function standardAgent(id, { profile, prompt = {}, agent = {}, side = {}, entry = {} } = {}) {
  const base = 'test-engineer';
  const promptName = profile ? `${base}.${profile}` : id;
  return {
    id,
    entry: {
      displayName: `Test ${id}`,
      routing: { channelSuffix: id },
      agentCard: card(`Test ${id}`),
      definition: 'definitions.js',
      ...(profile ? { profile } : {}),
      ...entry,
    },
    definition: {
      name: id,
      title: `Test ${id}`,
      description: `${id}, a test agent.`,
      sideA: { prompt: promptName, stopOnResponse: true, ...side },
      sideB: { human: true },
      hooks: [],
      ...agent,
    },
    prompt: {
      name: promptName,
      toolDescription: `Run ${id}.`,
      prompt: `You are ${id}.`,
      model: 'standard',
      tools: ['read-file'],
      hooks: [],
      instructions: [`./instructions/${id}.md`],
      skills: ['a2a-submit'],
      ...prompt,
    },
  };
}

// A non-standard agent: a manifest entry only (Agent Definitions REQ-12).
function nonStandardAgent(id, entry = {}) {
  return {
    id,
    entry: {
      displayName: `Test ${id}`,
      routing: { channelSuffix: id },
      agentCard: card(`Test ${id}`),
      exception: 'Broad reach: it works across every item of a version (PRD §8).',
      instructions: `instructions/${id}.md`,
      model: 'standard',
      tools: ['read-file'],
      skills: ['a2a-submit'],
      ...entry,
    },
  };
}

// Write one module directory. `manifest` overrides fields of the manifest the
// agents produce; `skills` maps a module skill name to its SKILL.md text.
function writeModule(root, dirName, { agents = [], manifest = {}, skills = {}, packageId = `test-${dirName}` } = {}) {
  const dir = path.join(root, dirName);
  fs.mkdirSync(path.join(dir, 'instructions'), { recursive: true });
  const vertairAgents = {};
  const definitions = {};
  const prompts = {};
  for (const a of agents) {
    vertairAgents[a.id] = a.entry;
    if (a.definition) definitions[a.id] = a.definition;
    if (a.prompt) prompts[a.prompt.name] = a.prompt;
    fs.writeFileSync(path.join(dir, 'instructions', `${a.id}.md`), `# ${a.id}\n\nInstructions for a test agent.\n`);
  }
  fs.writeFileSync(path.join(dir, 'definitions.js'),
    `'use strict';\nexports.agents = ${JSON.stringify(definitions, null, 2)};\nexports.prompts = ${JSON.stringify(prompts, null, 2)};\n`);
  for (const [name, text] of Object.entries(skills)) {
    fs.mkdirSync(path.join(dir, 'skills', name), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', name, 'SKILL.md'), text);
  }
  const pkg = {
    name: packageId,
    version: '1.0.0',
    private: true,
    keywords: ['standardagent'],
    standardagent: { entryAgents: agents.map(a => a.id) },
    vertair: { specVersion: '0.2.0', agents: vertairAgents },
    ...manifest,
  };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  return dir;
}

function writeProjects(dir, projects) {
  const file = path.join(dir, 'projects.json');
  fs.writeFileSync(file, JSON.stringify({ projects }, null, 2));
  return file;
}

// A SKILL.md with front matter, optionally requesting tools (Decision 5).
function skillText(name, requestsTools) {
  const lines = ['---', `name: ${name}`, `description: ${name}, a test skill.`];
  if (requestsTools) lines.push(`requests-tools: ${requestsTools}`);
  lines.push('---', '', `# ${name}`, '');
  return lines.join('\n');
}

module.exports = { tempRoot, standardAgent, nonStandardAgent, writeModule, writeProjects, skillText };
