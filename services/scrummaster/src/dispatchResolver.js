'use strict';

// Dispatch-time resolution of an agent's definition (Agent Definitions REQ-04
// to REQ-12): which model, tools, skills and stop rules a dispatched session
// runs with, and the refusal of a term the binding cannot apply.
//
// ScrumMaster resolves; the binding launches (Agent Definitions §4, Settled
// 1). This module reads the binding's tables as data, from the agent docs
// mount, at every dispatch, so an edit to a table takes effect on the next
// dispatch with no restart. It names no harness term of its own: a harness
// tool or model appears only in the tables, and only the subscriber's launch
// turns the resolved terms into the harness's arguments.
//
// What it reads under /agent-docs, where setup/ is mounted read-only:
//
//   binding/tables.json   the binding's tool and model tables
//   commons/skills/       the commons skills, part of the approved set
//   dispatch-snapshot.js  `hashSnapshot`, the digest each skill's version is
//
// and, through the registry, each installed module's `skills/` and the
// instruction files an agent names. The accepted-property list is read from
// the core module's define.ts under the registry's modules directory
// (VERTAIR_MODULES_PATH), beside the 0.2.0 types.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const registry = require('./registry');

// VERTAIR_AGENT_DOCS_PATH is a test seam for fixture roots, not operator configuration.
function agentDocsPath() {
  return path.resolve(process.env.VERTAIR_AGENT_DOCS_PATH || '/agent-docs');
}

// ---------------------------------------------------------------------------
// The properties the binding accepts (Agent Definitions REQ-09), by name, on
// the specification's 0.2.0 agent, side and prompt types. The list is the core
// module's, written beside the 0.2.0 types it declares (`ACCEPTED_PROPERTIES`
// in the core module's define.ts under the registry's modules directory).
// Every other property is refused (REQ-04, REQ-10), whether the 0.2.0 types
// declare it or not.
// `hooks` is accepted only when empty, and `stopOnResponse` only when true.
// ---------------------------------------------------------------------------
const ACCEPTED_KEYS = ['agent', 'workingSide', 'humanSide', 'prompt'];

function acceptedProperties() {
  // The core module's directory, under the modules directory the registry
  // indexes (VERTAIR_MODULES_PATH; Agent Discovery REQ-02).
  const file = path.join(registry.modulesPath(), 'core', 'define.ts');
  let accepted;
  try {
    accepted = require(file).ACCEPTED_PROPERTIES;
  } catch (err) {
    refuse(`the binding's list of accepted properties could not be read (${file}: ${err.message})`);
  }
  if (!accepted || !ACCEPTED_KEYS.every(key => Array.isArray(accepted[key]))) {
    refuse(`${file} exports no ACCEPTED_PROPERTIES list for ${ACCEPTED_KEYS.join(', ')}`);
  }
  return accepted;
}

// The one-line form of the `## DISPATCH` block's fields. A value goes into the
// subscriber's environment and argument list, so each name is one token that
// cannot be read as an option (the subscriber's own rule).
const NAME_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:\/@+-]*$/;

class Refusal extends Error {}
const refuse = reason => { throw new Refusal(reason); };

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// The binding's tables, read fresh. `tools` maps each Vertair tool name to the
// harness tools that provide it (an empty list is a script tool); `models`
// maps each model reference to a harness model. ScrumMaster reads only the
// names and the shape, never a harness term's meaning.
function readTables() {
  const file = path.join(agentDocsPath(), 'binding', 'tables.json');
  let tables;
  try {
    tables = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    refuse(`the binding's tables could not be read (${file}: ${err.message})`);
  }
  const tools = tables && tables.tools;
  const models = tables && tables.models;
  if (!tools || typeof tools !== 'object' || Array.isArray(tools) || !models || typeof models !== 'object' || Array.isArray(models)) {
    refuse(`the binding's tables (${file}) hold no "tools" and "models" tables`);
  }
  return { tools, models };
}

const hasRow = (tables, name) => typeof name === 'string'
  && Object.prototype.hasOwnProperty.call(tables.tools, name)
  && Array.isArray(tables.tools[name]);

// A script tool's row maps to no harness tool (Agent Definitions REQ-08).
const isScriptTool = (tables, name) => hasRow(tables, name) && tables.tools[name].length === 0;

// `hashSnapshot` from the snapshot module the subscriber runs, so a skill's
// recorded version is the digest the snapshot itself computes over that
// skill's directory (REQ-07).
function skillDigest(parentDir, name) {
  const snapshotModule = require(path.join(agentDocsPath(), 'dispatch-snapshot.js'));
  if (typeof snapshotModule.hashSnapshot !== 'function') {
    throw new Error(`${path.join(agentDocsPath(), 'dispatch-snapshot.js')} does not export hashSnapshot`);
  }
  return snapshotModule.hashSnapshot(parentDir, [name]);
}

// ---------------------------------------------------------------------------
// Skills (REQ-06, REQ-08)
// ---------------------------------------------------------------------------

// The approved set: every skill directory under commons/skills/ and under each
// installed module's skills/, name -> the directories that hold it. A skill
// directory is one that holds a SKILL.md, and an installed module is one the
// registry found (a directory with a package.json): the same two rules the
// subscriber's snapshot applies, so a name this set resolves is one the
// snapshot finds, and a name it refuses never reaches the subscriber.
function approvedSkills() {
  const sources = [path.join(agentDocsPath(), 'commons', 'skills')];
  for (const mod of registry.getModules()) sources.push(path.join(mod.dir, 'skills'));
  const byName = new Map();
  for (const source of sources) {
    let entries;
    try {
      entries = fs.readdirSync(source, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!fs.existsSync(path.join(source, entry.name, 'SKILL.md'))) continue;
      if (!byName.has(entry.name)) byName.set(entry.name, []);
      byName.get(entry.name).push(path.join(source, entry.name));
    }
  }
  return byName;
}

// The skills an assignment adds: the first line of the work item's
// description that starts `Skills:`, its names separated by commas
// (Decision 3). A description with no such line adds none.
function assignmentSkills(description) {
  const match = /^Skills:(.*)$/m.exec(description || '');
  if (!match) return [];
  return match[1].split(',').map(s => s.trim()).filter(Boolean);
}

// A skill's `requests-tools` front-matter key (Decision 5): Vertair tool names,
// comma-separated. A skill with no such key requests none.
function requestedBySkill(skillDir) {
  let text;
  try {
    text = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!front) return [];
  const line = /^requests-tools:(.*)$/m.exec(front[1]);
  if (!line) return [];
  return line[1].split(',').map(s => s.trim()).filter(Boolean);
}

const dedupe = list => [...new Set(list)];

// ---------------------------------------------------------------------------
// The definition's terms (REQ-02, REQ-04, REQ-09, REQ-10, REQ-12)
// ---------------------------------------------------------------------------

function refuseUnaccepted(object, accepted, where, agentId) {
  for (const key of Object.keys(object)) {
    if (!accepted.includes(key)) {
      refuse(`the definition of ${agentId} declares \`${key}\` ${where}, which this binding cannot apply`);
    }
  }
}

function refuseHooks(object, where, agentId) {
  if (object.hooks !== undefined && !(Array.isArray(object.hooks) && object.hooks.length === 0)) {
    refuse(`the definition of ${agentId} declares hooks ${where} (${JSON.stringify(object.hooks)}), which this binding cannot apply`);
  }
}

// The terms of a standard-form agent: its definition, working side and prompt,
// each checked against what the binding accepts.
function standardTerms(agent) {
  const ACCEPTED = acceptedProperties();
  const id = agent.id;
  const definition = agent.agentDefinition;
  refuseUnaccepted(definition, ACCEPTED.agent, 'on the agent', id);
  refuseHooks(definition, 'on the agent', id);

  const sides = [definition.sideA, definition.sideB];
  const working = sides.filter(s => s && typeof s === 'object' && Object.prototype.hasOwnProperty.call(s, 'prompt'));
  const human = sides.filter(s => s && typeof s === 'object' && s.human === true);
  for (const side of sides) {
    if (!side || typeof side !== 'object') refuse(`the definition of ${id} has a side that is not an object`);
    if (Object.prototype.hasOwnProperty.call(side, 'handler')) {
      refuse(`the definition of ${id} declares \`handler\` on a side, which this binding cannot apply`);
    }
  }
  if (working.length !== 1 || human.length !== 1) {
    refuse(`the definition of ${id} must have one prompt-backed working side and one human side`);
  }
  const side = working[0];
  refuseUnaccepted(side, ACCEPTED.workingSide, 'on its working side', id);
  refuseUnaccepted(human[0], ACCEPTED.humanSide, 'on its human side', id);
  if (side.stopOnResponse !== undefined && side.stopOnResponse !== true) {
    refuse(`the definition of ${id} declares \`stopOnResponse: ${JSON.stringify(side.stopOnResponse)}\` on its working side, which this binding cannot apply`);
  }
  if (side.maxSteps !== undefined && !(Number.isInteger(side.maxSteps) && side.maxSteps > 0)) {
    refuse(`the definition of ${id} declares \`maxSteps: ${JSON.stringify(side.maxSteps)}\`, which is not a positive whole number`);
  }

  const prompt = (agent.prompts || {})[side.prompt];
  if (!prompt || typeof prompt !== 'object') {
    refuse(`the definition of ${id} names the prompt "${side.prompt}", which its definition file does not export`);
  }
  refuseUnaccepted(prompt, ACCEPTED.prompt, `on its prompt "${side.prompt}"`, id);
  refuseHooks(prompt, `on its prompt "${side.prompt}"`, id);

  // A profile-built prompt is named `<definition>.<profile>` (the core
  // module's convention); a prompt with no profile names its definition.
  const profile = agent.profile || null;
  const definitionName = profile ? side.prompt.slice(0, -(profile.length + 1)) : side.prompt;

  const stopRules = {};
  if (side.stopOnResponse === true) stopRules.stopOnResponse = true;
  if (side.maxSteps !== undefined) stopRules.maxSteps = side.maxSteps;

  return {
    definition: definitionName,
    profile: profile || 'none',
    modelReference: prompt.model,
    tools: prompt.tools === undefined ? [] : prompt.tools,
    skills: Array.isArray(prompt.skills) ? prompt.skills : [],
    stopRules,
    maxSteps: side.maxSteps,
  };
}

// The terms of a non-standard agent, from its manifest entry (REQ-12).
function nonStandardTerms(agent) {
  return {
    definition: 'none',
    profile: 'none',
    modelReference: agent.model,
    tools: agent.tools,
    skills: agent.skills || [],
    stopRules: 'none',
    maxSteps: undefined,
  };
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

// Resolve one dispatch of `agent` (a registry entry) for a work item in
// `projectName` whose description is `description`. `stepModel` is the
// harness model a PM Agent's lifecycle step names, if any (REQ-11).
//
// Returns { refusal: reason } when the dispatch must be refused, or
// { dispatch, effectiveConfiguration }: `dispatch` is what the prompt's
// `## DISPATCH` block carries, `effectiveConfiguration` what the dispatch
// message records (REQ-07).
function resolveDispatch({ agent, projectName, description, stepModel = null }) {
  try {
    return resolveOrRefuse({ agent, projectName, description, stepModel });
  } catch (err) {
    if (err instanceof Refusal) return { refusal: err.message };
    throw err;
  }
}

function resolveOrRefuse({ agent, projectName, description, stepModel }) {
  const id = agent.id;
  const terms = agent.exception === undefined ? standardTerms(agent) : nonStandardTerms(agent);
  const tables = readTables();

  // Model (REQ-11): every prompt names a reference the model table maps.
  if (typeof terms.modelReference !== 'string' || !terms.modelReference) {
    refuse(`the definition of ${id} names no model reference`);
  }
  const mapped = Object.prototype.hasOwnProperty.call(tables.models, terms.modelReference)
    ? tables.models[terms.modelReference] : undefined;
  if (typeof mapped !== 'string' || !mapped) {
    refuse(`the model reference "${terms.modelReference}" of ${id} resolves to no harness model in the binding's model table`);
  }
  const harnessModel = stepModel || mapped;

  // Skills (REQ-06): the base's, then the profile's (composed in the prompt),
  // then the assignment's; a duplicate keeps its first position.
  const skills = dedupe([...terms.skills, ...assignmentSkills(description)]);
  const approved = approvedSkills();
  const skillDirs = [];
  for (const name of skills) {
    const dirs = approved.get(name) || [];
    if (dirs.length === 0) refuse(`the skill "${name}" (for ${id}) is not in the approved set`);
    if (dirs.length > 1) refuse(`the skill "${name}" (for ${id}) is offered by two directories: ${dirs.join(' and ')}`);
    skillDirs.push({ name, dir: dirs[0] });
  }

  // Requested tools (REQ-08): the definition's (or the manifest entry's),
  // then each effective skill's `requests-tools`. Each must have a row.
  for (const tool of terms.tools) {
    if (!hasRow(tables, tool)) {
      refuse(`the tool ${typeof tool === 'string' ? `"${tool}"` : JSON.stringify(tool)} requested by ${id} has no row in the binding's tool table`);
    }
  }
  const requested = [...terms.tools];
  for (const { name, dir } of skillDirs) {
    for (const tool of requestedBySkill(dir)) {
      if (!hasRow(tables, tool)) {
        refuse(`the skill "${name}" requests the tool "${tool}" (for ${id}), which has no row in the binding's tool table`);
      }
      requested.push(tool);
    }
  }
  const requestedTools = dedupe(requested);

  // The grant: the requested tools the project's policy allows. A project
  // with no `tools` list allows every requested tool.
  const project = registry.getProject(projectName);
  const policy = project && Array.isArray(project.tools) ? project.tools : null;
  const granted = policy ? requestedTools.filter(t => policy.includes(t)) : requestedTools;

  // A script tool runs only through the shell (REQ-08, Decision 6).
  const unreachable = granted.filter(t => isScriptTool(tables, t));
  if (unreachable.length > 0 && !granted.includes('run-shell')) {
    refuse(`${id}'s grant holds the script tool ${unreachable.map(t => `"${t}"`).join(', ')} but not "run-shell", so its session could not run it`);
  }

  for (const [field, values] of [['Model', [harnessModel]], ['Tools', granted], ['Skills', skills]]) {
    for (const value of values) {
      if (!NAME_TOKEN.test(value)) refuse(`the ${field} name "${value}" for ${id} is not one token`);
    }
  }

  // Versions (REQ-07): the definition file's from the bytes the registry
  // loaded; each instruction file's and each skill's from what is on the
  // mount now, at dispatch.
  const versions = {};
  if (agent.definitionFile) versions[`definition ${agent.definitionFile.rel}`] = agent.definitionFile.version;
  for (const instruction of agent.instructionFiles || []) {
    let bytes;
    try {
      bytes = fs.readFileSync(instruction.file);
    } catch (err) {
      refuse(`the instruction file ${instruction.rel} of ${id} cannot be read (${err.message})`);
    }
    versions[`instructions ${instruction.rel}`] = sha256(bytes);
  }
  for (const { name, dir } of skillDirs) {
    versions[`skill ${name}`] = skillDigest(path.dirname(dir), name);
  }

  return {
    dispatch: {
      agentId: id,
      model: harnessModel,
      tools: granted,
      skills,
      maxSteps: terms.maxSteps,
    },
    effectiveConfiguration: {
      agentId: id,
      definition: terms.definition,
      profile: terms.profile,
      model: { reference: terms.modelReference, harnessModel },
      skills,
      tools: { requested: requestedTools, granted },
      stopRules: terms.stopRules,
      versions,
    },
  };
}

module.exports = { resolveDispatch };
