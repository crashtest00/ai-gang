'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { deriveAgentCard } = require('./a2a/agentCard');

// The roster, built from the module manifests (Agent Discovery REQ-01 to
// REQ-05), and the per-project available-agent configuration
// (services/scrummaster/config/projects.json).
//
// Each module is a directory under VERTAIR_MODULES_PATH (default
// /agent-docs/modules, where setup/modules is mounted read-only) whose
// `package.json` is its manifest. Discovery reads that one level of
// directories and nothing else: no node_modules, no registry.
//
// Both are loaded and validated once, at first use (effectively at process
// startup — see index.js, which calls load() eagerly so a malformed manifest
// or project config fails the process before it accepts any traffic). Each
// standard-form agent's definition file is imported here, once: Node caches an
// imported module for the life of the process, so a changed definition takes
// effect when ScrumMaster restarts, as a changed manifest does, and its
// recorded version (Agent Definitions REQ-07) is computed from the bytes
// loaded at this moment.

// The specification version every manifest must target (Agent Definitions
// REQ-13).
const SPEC_VERSION = '0.2.0';

// The path every session is given for a mounted file. A session reads an
// instruction file under this prefix, which the subscriber's snapshot rewrites
// onto its own copy; it stays `/agent-docs` whatever directory this process
// reads the modules from.
const AGENT_DOCS_MOUNT = '/agent-docs';

let catalog = null;   // { byId: Map<string, agent>, ids: string[], modules: module[] }
let projects = null;  // Map<string, { name, jiraProjectKey, agents: string[], tools: string[]|null }>

function modulesPath() {
  return path.resolve(process.env.VERTAIR_MODULES_PATH || '/agent-docs/modules');
}

function projectsPath() {
  return process.env.PROJECTS_CONFIG_PATH || '/app/config/projects.json';
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const isNonEmptyString = value => typeof value === 'string' && value.length > 0;
const isStringList = value => Array.isArray(value) && value.every(isNonEmptyString);
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

// Every module directory under `root`: one level of subdirectories, each with
// a package.json. A directory without one is skipped with one log line.
function discoverModules(root) {
  const found = [];
  const problems = [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Cannot read the modules directory ${root}: ${err.message}`);
  }
  for (const entry of entries.filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = path.join(root, entry.name);
    const manifestFile = path.join(dir, 'package.json');
    if (!fs.existsSync(manifestFile)) {
      console.log(`[registry] Skipping ${dir}: it has no package.json, so it is not a module`);
      continue;
    }
    try {
      found.push({ dirName: entry.name, dir, manifest: readJson(manifestFile) });
    } catch (err) {
      problems.push(`module ${entry.name}: package.json cannot be read as JSON (${err.message})`);
    }
  }
  return { found, problems };
}

// A definition file, imported once per load and hashed from the same bytes.
function loadDefinitionFile(file, cache) {
  if (cache.has(file)) return cache.get(file);
  let result;
  try {
    const bytes = fs.readFileSync(file);
    const exported = require(file);
    result = {
      version: crypto.createHash('sha256').update(bytes).digest('hex'),
      agents: exported.agents,
      prompts: exported.prompts || {},
      handlers: exported.handlers || {},
    };
  } catch (err) {
    result = { error: err.message };
  }
  cache.set(file, result);
  return result;
}

// The working side of a definition: the side that carries `prompt` (a
// prompt-backed side) or `handler` (a handler side).
function workingSideOf(definition) {
  for (const side of [definition.sideA, definition.sideB]) {
    if (side && typeof side === 'object' && (typeof side.prompt === 'string' || typeof side.handler === 'string')) return side;
  }
  return null;
}

// The prompt a working side runs. A prompt-backed side names it; a handler
// side names none, so the agent's manifest entry names it in `prompt`
// (Agent Runtime REQ-06, coordinator decision C11). Null when neither does.
function workingPromptOf(side, entry) {
  if (!side) return null;
  if (typeof side.prompt === 'string') return side.prompt;
  return isNonEmptyString(entry.prompt) ? entry.prompt : null;
}

// A module-relative path: where this process reads it (`file`), the label a
// record names it by (`rel`, `<module>/<path>`), and the path a session is
// given for it (`agentPath`, under the mount).
function moduleFile(mod, relPath) {
  const clean = path.posix.normalize(String(relPath).replace(/^\.\//, ''));
  return {
    rel: `${mod.dirName}/${clean}`,
    file: path.join(mod.dir, clean),
    agentPath: `${AGENT_DOCS_MOUNT}/modules/${mod.dirName}/${clean}`,
  };
}

// The fields of one `vertair.agents` entry that every agent needs.
function checkCommonFields(entry, at) {
  if (!isNonEmptyString(entry.displayName)) at('"displayName" is required');
  if (!entry.routing || typeof entry.routing !== 'object' || !isNonEmptyString(entry.routing.channelSuffix)) {
    at('"routing.channelSuffix" is required');
  }
  const card = entry.agentCard;
  if (!card || typeof card !== 'object' || !isNonEmptyString(card.name) || !isNonEmptyString(card.description)) {
    at('"agentCard.name" and "agentCard.description" are required');
  }
  if (entry.assignableByRefinement !== undefined && typeof entry.assignableByRefinement !== 'boolean') {
    at('"assignableByRefinement" must be true or false when present');
  }
}

// A non-standard agent's fields (Agent Definitions REQ-12).
function indexNonStandard(entry, mod, indexed, at) {
  if (!isNonEmptyString(entry.exception)) at('"exception" must say which standard-agent test the agent meets (broad reach, or work that cannot be clearly defined in advance) and why');
  if (entry.definition !== undefined || entry.profile !== undefined) {
    at('holds "exception" and also "definition" or "profile"; a non-standard agent has neither');
  }
  if (!isNonEmptyString(entry.instructions)) at('"instructions" (its one instruction file) is required');
  if (!isNonEmptyString(entry.model)) at('"model" is required');
  if (!Array.isArray(entry.tools)) at('"tools" must be a list of tool names');
  if (entry.skills !== undefined && !isStringList(entry.skills)) at('"skills" must be a list of skill names when present');
  if (isNonEmptyString(entry.instructions)) indexed.instructionFiles = [moduleFile(mod, entry.instructions)];
}

// A standard-form agent's definition, loaded and checked to hold the agent.
function indexStandard(id, entry, mod, indexed, at, definitionCache) {
  if (!isNonEmptyString(entry.definition)) {
    at('"definition" must be a module-relative path');
    return;
  }
  if (entry.profile !== undefined && !isNonEmptyString(entry.profile)) at('"profile" must be a non-empty string when present');
  const definitionFile = moduleFile(mod, entry.definition);
  const loaded = loadDefinitionFile(definitionFile.file, definitionCache);
  if (loaded.error) {
    at(`its definition ${entry.definition} cannot be loaded (${loaded.error})`);
    return;
  }
  const definition = loaded.agents && loaded.agents[id];
  if (!definition || typeof definition !== 'object') {
    at(`its definition ${entry.definition} exports no agent under "${id}" in its named export "agents"`);
    return;
  }
  if (entry.prompt !== undefined && !isNonEmptyString(entry.prompt)) at('"prompt" must be a prompt name when present');
  const side = workingSideOf(definition);
  const promptName = workingPromptOf(side, entry);
  if (isNonEmptyString(entry.profile) && !(promptName && promptName.endsWith(`.${entry.profile}`))) {
    at(`"profile" ${entry.profile} is not a profile of its definition (its working side runs prompt ${promptName || 'none'})`);
  }
  const prompt = promptName ? loaded.prompts[promptName] : null;
  indexed.definitionFile = { rel: definitionFile.rel, version: loaded.version };
  indexed.agentDefinition = definition;
  indexed.workingPrompt = promptName;
  indexed.prompts = loaded.prompts;
  indexed.handlers = loaded.handlers;
  indexed.instructionFiles = prompt && Array.isArray(prompt.instructions)
    ? prompt.instructions.map(relPath => moduleFile(mod, relPath)) : [];
}

// Validate every manifest and build the agent index. Throws one message that
// names every problem and the module it is in (Agent Discovery REQ-04), so a
// maintainer can fix them in one pass.
function parseModules(found, root, initialProblems) {
  const errors = [...initialProblems];
  const byId = new Map();
  const ownerOf = new Map();
  const packageOwner = new Map();
  const modules = [];
  const definitionCache = new Map();

  for (const mod of found) {
    const problem = text => errors.push(`module ${mod.dirName}: ${text}`);
    const m = mod.manifest;
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      problem('package.json must hold an object');
      continue;
    }

    if (!isNonEmptyString(m.name)) problem('"name" (the packageId) is required and must be a non-empty string');
    else if (packageOwner.has(m.name)) problem(`packageId "${m.name}" is also used by module ${packageOwner.get(m.name)}`);
    else packageOwner.set(m.name, mod.dirName);
    if (!isNonEmptyString(m.version)) problem('"version" is required and must be a non-empty string');
    if (!Array.isArray(m.keywords) || !m.keywords.includes('standardagent')) {
      problem('"keywords" must be an array that includes "standardagent"');
    }

    const declared = m.standardagent && m.standardagent.entryAgents;
    const entryAgents = isStringList(declared) && declared.length > 0 ? declared : [];
    if (entryAgents.length === 0) problem('"standardagent.entryAgents" must be a non-empty array of agent ids');
    if (m.standardagent && m.standardagent.parentHooks !== undefined) {
      problem('"standardagent.parentHooks" must be absent: this binding applies no parent hooks');
    }

    const block = m.vertair;
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      problem('the "vertair" block is required');
      continue;
    }
    if (block.specVersion !== SPEC_VERSION) {
      problem(`"vertair.specVersion" is ${JSON.stringify(block.specVersion)}; it must be "${SPEC_VERSION}"`);
    }
    const agentsBlock = block.agents;
    if (!agentsBlock || typeof agentsBlock !== 'object' || Array.isArray(agentsBlock)) {
      problem('"vertair.agents" must be an object of agent entries');
      continue;
    }

    modules.push({ dirName: mod.dirName, dir: mod.dir, packageId: m.name, entryAgents });
    for (const id of entryAgents) {
      if (!has(agentsBlock, id)) problem(`entry agent "${id}" has no "vertair.agents" entry`);
    }

    for (const [id, entry] of Object.entries(agentsBlock)) {
      const before = errors.length;
      const at = text => problem(`agent "${id}": ${text}`);
      if (!entryAgents.includes(id)) at('has a "vertair.agents" entry but is not in "standardagent.entryAgents"');
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        at('its entry must be an object');
        continue;
      }
      if (ownerOf.has(id)) {
        at(`is also offered by module ${ownerOf.get(id)}`);
        continue;
      }
      ownerOf.set(id, mod.dirName);
      checkCommonFields(entry, at);

      const indexed = { ...entry, id, packageId: m.name, module: { dirName: mod.dirName, dir: mod.dir } };
      if (has(entry, 'exception')) {
        indexNonStandard(entry, mod, indexed, at);
      } else if (entry.definition === undefined) {
        at('holds neither "exception" nor "definition"');
      } else {
        indexStandard(id, entry, mod, indexed, at, definitionCache);
      }
      // The paths a session is given for its instruction files, base first
      // and profile second (Agent Definitions REQ-09, `## ROLE`).
      indexed.instructionPaths = (indexed.instructionFiles || []).map(f => f.agentPath);

      if (errors.length === before) byId.set(id, indexed);
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid module manifests under ${root}:\n  - ${errors.join('\n  - ')}`);
  }

  return { byId, ids: Array.from(byId.keys()), modules };
}

// Validate the raw projects.json contents. A project naming an agent no
// installed module offers is loaded with the name kept in its list, and the
// agent is reported absent, one line per agent per project (Agent Discovery
// REQ-05). Readers that walk a project's list skip an absent agent.
//
// A project's optional `tools` list is its tool policy (Agent Definitions
// REQ-08): a requested tool is granted only if the list names it. A project
// with no `tools` list allows every requested tool.
//
// A project's optional `stallMinutes` object holds its bounds for the stall
// checks, each a whole number above zero (Delivery Monitoring REQ-01). A bound
// it leaves out has its default.
const DEFAULT_STALL_MINUTES = Object.freeze({ pullRequestBuild: 60, verification: 90 });

function parseProjects(raw, file, cat) {
  const errors = [];
  const list = Array.isArray(raw.projects) ? raw.projects : null;
  if (!list) errors.push(`"projects" must be a non-empty array`);

  const byName = new Map();
  const absent = [];

  (list || []).forEach((entry, i) => {
    const where = `projects[${i}]`;
    if (!entry || typeof entry.name !== 'string' || !entry.name) {
      errors.push(`${where}.name is required`);
      return;
    }
    if (byName.has(entry.name)) {
      errors.push(`duplicate project name "${entry.name}" (${where})`);
    }
    const agentIds = Array.isArray(entry.agents) ? entry.agents : null;
    if (!agentIds) {
      errors.push(`${where}.agents must be an array (project: ${entry.name})`);
    } else {
      for (const id of agentIds) {
        if (!cat.byId.has(id)) absent.push({ project: entry.name, id });
      }
    }
    if (entry.tools !== undefined && !(Array.isArray(entry.tools) && entry.tools.every(t => typeof t === 'string'))) {
      errors.push(`${where}.tools must be a list of tool names when present (project: ${entry.name})`);
    }
    const stallMinutes = { ...DEFAULT_STALL_MINUTES };
    if (entry.stallMinutes !== undefined) {
      if (!entry.stallMinutes || typeof entry.stallMinutes !== 'object' || Array.isArray(entry.stallMinutes)) {
        errors.push(`${where}.stallMinutes must be an object when present (project: ${entry.name})`);
      } else {
        for (const field of Object.keys(DEFAULT_STALL_MINUTES)) {
          const value = entry.stallMinutes[field];
          if (value === undefined) continue;
          if (Number.isInteger(value) && value > 0) stallMinutes[field] = value;
          else errors.push(`${where}.stallMinutes.${field} must be a whole number above zero when present (project: ${entry.name})`);
        }
      }
    }
    byName.set(entry.name, {
      name: entry.name,
      jiraProjectKey: entry.jiraProjectKey || null,
      agents: agentIds || [],
      tools: Array.isArray(entry.tools) ? [...entry.tools] : null,
      stallMinutes,
    });
  });

  if (errors.length > 0) {
    throw new Error(`Invalid project configuration at ${file}:\n  - ${errors.join('\n  - ')}`);
  }

  for (const { project, id } of absent) {
    console.log(`[registry] Agent "${id}" is absent from project "${project}": no installed module offers it`);
  }

  return byName;
}

function load() {
  if (catalog && projects) return;
  const root = modulesPath();
  const pPath = projectsPath();

  const { found, problems } = discoverModules(root);
  const loaded = parseModules(found, root, problems);
  console.log(`[registry] Loaded ${loaded.ids.length} agent(s) from ${loaded.modules.length} module(s) under ${root}`);

  const loadedProjects = parseProjects(readJson(pPath), pPath, loaded);
  console.log(`[registry] Loaded ${loadedProjects.size} project(s) from ${pPath}`);

  // Fail fast: every registered agent must produce a valid AgentCard, now
  // from its manifest's `agentCard`. An entry that can't derive one is a
  // configuration error, not a runtime-recoverable condition. Nothing reads
  // the derived cards, so they are not retained — deriving each one is the
  // whole point.
  for (const id of loaded.ids) {
    deriveAgentCard(loaded.byId.get(id));
  }
  catalog = loaded;
  projects = loadedProjects;
}

// Look up an agent by id. Returns null if no installed module offers it —
// callers must not treat "not found" as a fallback to any default.
function getAgent(id) {
  load();
  return catalog.byId.get(id) || null;
}

// The installed modules, each { dirName, dir, packageId, entryAgents }, in
// directory order. Dispatch reads each one's `skills/` as part of the approved
// skill set (Agent Definitions REQ-06).
function getModules() {
  load();
  return catalog.modules;
}

function getProjectNames() {
  load();
  return Array.from(projects.keys());
}

function getProject(name) {
  load();
  return projects.get(name) || null;
}

// The effective allowed-agent set for a project: index entries (not just
// ids) for every agent id the project's configuration enables and an
// installed module offers. An absent agent is left out. Returns [] for an
// unconfigured project name rather than throwing — callers decide whether
// that's an error for their context.
function getEffectiveAgents(projectName) {
  load();
  const project = projects.get(projectName);
  if (!project) return [];
  return project.agents
    .map(id => catalog.byId.get(id))
    .filter(Boolean);
}

// The set the Refinement Agent is offered (PM Agents REQ-03): the project's
// effective set less every agent whose manifest entry is marked
// `"assignableByRefinement": false`. An entry without the marker stays
// assignable, so the implementation roles need none. Only the Refinement
// Agent's `## ALLOWED AGENTS` block reads this; every other caller keeps
// getEffectiveAgents, the whole set. It is an offer, not a check: Core's
// materializer is the one validator that refuses a Refinement Agent batch
// naming a PM Agent.
function getRefinementAssignableAgents(projectName) {
  return getEffectiveAgents(projectName).filter(agent => agent.assignableByRefinement !== false);
}

// The PM Agents (PM Agents REQ-01). The gateway and dispatch recognise a PM
// Agent task by its work item's current `assignee_agent_id` being one of these
// ids (REQ-19, REQ-24), never by an A2A Task's `metadata.agentId`, which keeps
// the first agent a reopened Task was registered for.
const PM_AGENT_IDS = Object.freeze(['pm-drafting-agent', 'pm-adjudicating-agent']);

function isPmAgent(agentId) {
  return PM_AGENT_IDS.includes(agentId);
}

// Stream topology. Logical
// names are stable configuration, never accepted from an untrusted payload —
// every caller must derive `project` from the configured destination it is
// already bound to (a Jira issue's own project, or the stream a consumer is
// reading), not from message content.
const GATEWAY_GROUP = 'scrummaster';
// ScrumMaster's dispatch-trigger consumer group on the core service's
// outbound event stream — this service's only group there, one among the
// groups any interested subscriber creates for itself (see
// services/core/workitems/stream_topology.py's module comment).
const DISPATCH_GROUP = 'dispatch';

function normalizeProjectName(name) {
  return String(name).trim().toLowerCase();
}

// ScrumMaster -> agent: vertair:agent:{project}:{suffix}, group agent-{suffix}
function agentStreamName(projectName, suffix) {
  return `vertair:agent:${normalizeProjectName(projectName)}:${suffix}`;
}

function agentGroupName(suffix) {
  return `agent-${suffix}`;
}

// Agent -> ScrumMaster: vertair:gateway:{project}, group scrummaster
function gatewayStreamName(projectName) {
  return `vertair:gateway:${normalizeProjectName(projectName)}`;
}

// Core service -> ScrumMaster (outbound events): matches
// services/core/workitems/stream_topology.py's event_stream_name()
// exactly — the shared naming contract both sides agree on (same reasoning
// as commandStreamName in canonicalWorkItems.js).
function workItemEventStreamName(projectName) {
  return `vertair:workitems:${normalizeProjectName(projectName)}:events`;
}

module.exports = {
  load,
  modulesPath,
  getAgent,
  getModules,
  getProjectNames,
  getProject,
  getEffectiveAgents,
  getRefinementAssignableAgents,
  isPmAgent,
  normalizeProjectName,
  agentStreamName,
  agentGroupName,
  gatewayStreamName,
  workItemEventStreamName,
  GATEWAY_GROUP,
  DISPATCH_GROUP,
};
