'use strict';

const fs = require('fs');
const { deriveAgentCard } = require('./a2a/agentCard');

// Canonical agent catalog (services/scrummaster/config/agents.json) and per-project
// available-agent configuration (services/scrummaster/config/projects.json).
//
// Both are loaded and validated once, at first use (effectively at process
// startup — see index.js, which calls load() eagerly so a malformed catalog
// or project config fails the process before it accepts any traffic).

let catalog = null;   // { byId: Map<string, agent>, ids: string[] }
let projects = null;  // Map<string, { name, jiraProjectKey, agents: string[] }>

function catalogPath() {
  return process.env.AGENTS_CATALOG_PATH || '/app/config/agents.json';
}

function projectsPath() {
  return process.env.PROJECTS_CONFIG_PATH || '/app/config/projects.json';
}

function readJson(path) {
  return JSON.parse(fs.readFileSync(path, 'utf8'));
}

// Validate and index the raw agents.json contents. Throws with a message
// that names every problem found (not just the first) so a maintainer can
// fix a broken catalog in one pass.
function parseCatalog(raw, path) {
  const errors = [];
  const agents = Array.isArray(raw.agents) ? raw.agents : null;
  if (!agents) errors.push(`"agents" must be a non-empty array`);

  const seenIds = new Set();
  const byId = new Map();

  (agents || []).forEach((entry, i) => {
    const where = `agents[${i}]`;
    if (!entry || typeof entry !== 'object') {
      errors.push(`${where} must be an object`);
      return;
    }
    const { id, displayName, definitionPath, routing, agentCard } = entry;

    if (!id || typeof id !== 'string') {
      errors.push(`${where}.id is required and must be a non-empty string`);
    } else if (seenIds.has(id)) {
      errors.push(`duplicate agent id "${id}" (${where})`);
    } else {
      seenIds.add(id);
    }

    if (!displayName || typeof displayName !== 'string') {
      errors.push(`${where}.displayName is required (id: ${id || '?'})`);
    }
    if (!definitionPath || typeof definitionPath !== 'string') {
      errors.push(`${where}.definitionPath is required (id: ${id || '?'})`);
    }
    if (!routing || typeof routing !== 'object' || !routing.channelSuffix || typeof routing.channelSuffix !== 'string') {
      errors.push(`${where}.routing.channelSuffix is required (id: ${id || '?'})`);
    }
    if (!agentCard || typeof agentCard !== 'object' || !agentCard.name || !agentCard.description) {
      errors.push(`${where}.agentCard.{name,description} are required (id: ${id || '?'})`);
    }
    if (entry.assignableByRefinement !== undefined && typeof entry.assignableByRefinement !== 'boolean') {
      errors.push(`${where}.assignableByRefinement must be true or false when present (id: ${id || '?'})`);
    }

    if (id && typeof id === 'string' && displayName && definitionPath && routing?.channelSuffix) {
      byId.set(id, entry);
    }
  });

  const retiredAgents = raw.retiredAgents === undefined ? [] : raw.retiredAgents;
  if (!Array.isArray(retiredAgents)) {
    errors.push(`"retiredAgents" must be an array if present`);
  } else {
    retiredAgents.forEach((entry, i) => {
      const where = `retiredAgents[${i}]`;
      if (!entry || typeof entry.id !== 'string' || !entry.id) {
        errors.push(`${where}.id is required`);
        return;
      }
      if (seenIds.has(entry.id)) {
        errors.push(`"${entry.id}" appears in both agents and retiredAgents (${where})`);
      }
    });
  }

  if (errors.length > 0) {
    throw new Error(`Invalid agent catalog at ${path}:\n  - ${errors.join('\n  - ')}`);
  }

  return {
    byId,
    ids: Array.from(byId.keys()),
  };
}

// Validate the raw projects.json contents against the loaded catalog.
// Throws, naming the invalid project and agent id, if a project references
// an agent id that isn't a valid catalog entry.
function parseProjects(raw, path, cat) {
  const errors = [];
  const list = Array.isArray(raw.projects) ? raw.projects : null;
  if (!list) errors.push(`"projects" must be a non-empty array`);

  const byName = new Map();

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
        if (!cat.byId.has(id)) {
          errors.push(`project "${entry.name}" references unknown agent id "${id}" — not present in agents.json`);
        }
      }
    }
    byName.set(entry.name, {
      name: entry.name,
      jiraProjectKey: entry.jiraProjectKey || null,
      agents: agentIds || [],
    });
  });

  if (errors.length > 0) {
    throw new Error(`Invalid project configuration at ${path}:\n  - ${errors.join('\n  - ')}`);
  }

  return byName;
}

function load() {
  if (catalog && projects) return;
  const cPath = catalogPath();
  const pPath = projectsPath();

  catalog = parseCatalog(readJson(cPath), cPath);
  console.log(`[registry] Loaded ${catalog.ids.length} agent(s) from ${cPath}`);

  projects = parseProjects(readJson(pPath), pPath, catalog);
  console.log(`[registry] Loaded ${projects.size} project(s) from ${pPath}`);

  // Fail fast: every registered agent must produce a valid AgentCard. A
  // catalog entry that can't derive one is a configuration error, not a
  // runtime-recoverable condition. Nothing reads the derived cards, so they
  // are not retained — deriving each one is the whole point.
  for (const id of catalog.ids) {
    deriveAgentCard(catalog.byId.get(id));
  }
}

// Look up a catalog entry by id. Returns null if the id is not a registered
// agent — callers must not treat "not found" as a fallback to any default.
function getAgent(id) {
  load();
  return catalog.byId.get(id) || null;
}

function getProjectNames() {
  load();
  return Array.from(projects.keys());
}

function getProject(name) {
  load();
  return projects.get(name) || null;
}

// The effective allowed-agent set for a project: catalog entries (not just
// ids) for every agent id the project's configuration enables. Returns []
// for an unconfigured project name rather than throwing — callers decide
// whether that's an error for their context.
function getEffectiveAgents(projectName) {
  load();
  const project = projects.get(projectName);
  if (!project) return [];
  return project.agents
    .map(id => catalog.byId.get(id))
    .filter(Boolean);
}

// The set the Refinement Agent is offered (PM Agents REQ-03): the project's
// effective set less every catalog entry marked `"assignableByRefinement":
// false`. An entry without the marker stays assignable, so the five
// implementation roles need none. Only the Refinement Agent's `## ALLOWED
// AGENTS` block reads this; every other caller keeps getEffectiveAgents, the
// whole set. It is an offer, not a check: Core's materializer is the one
// validator that refuses a Refinement Agent batch naming a PM Agent.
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
  // Exported for direct contract testing of catalog/project-config
  // validation without needing to write temp files or reset module state.
  parseCatalog,
  parseProjects,
  getAgent,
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
