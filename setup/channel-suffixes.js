'use strict';

/**
 * Role-suffix resolution for the container subscriber (setup/subscriber.js).
 *
 * The catalog, services/scrummaster/config/agents.json, is the one list of
 * roles. A container that names no suffix consumes the stream of every agent
 * in it except those marked `"assignableByRefinement": false` (the two PM
 * Agents, whose streams only the PM Agents container consumes) — the same
 * filter ScrumMaster applies in services/scrummaster/src/registry.js. A
 * suffix a container names must be some agent's `routing.channelSuffix`.
 *
 * This module loads nothing but `fs` and `path`, so a test can run it without
 * Redis.
 */

const fs = require('fs');
const path = require('path');

// Where the catalog is found, first match wins: an explicit path; the mount a
// project container's generated compose adds; the ScrumMaster configuration
// directory the PM Agents container mounts; the repository checkout.
const CATALOG_CANDIDATES = [
  '/agent-config/agents.json',
  '/app/config/agents.json',
  path.join(__dirname, '..', 'services', 'scrummaster', 'config', 'agents.json'),
];

function catalogPath(env = process.env) {
  if (env.AGENTS_CONFIG_PATH) return env.AGENTS_CONFIG_PATH;
  const found = CATALOG_CANDIDATES.find(candidate => fs.existsSync(candidate));
  if (!found) {
    throw new Error(`agents.json not found (looked in ${CATALOG_CANDIDATES.join(', ')}); set AGENTS_CONFIG_PATH`);
  }
  return found;
}

function loadAgents(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed.agents)) throw new Error(`${file} has no "agents" array`);
  return parsed.agents;
}

// The suffixes this container consumes. Throws, naming the suffix, when a
// suffix the environment names belongs to no agent in the catalog.
function resolveSuffixes(env = process.env, file) {
  const agents = loadAgents(file || catalogPath(env));
  const known = agents.map(a => a.routing && a.routing.channelSuffix).filter(Boolean);

  let named = null;
  if (env.AGENT_CHANNEL_SUFFIX) named = [env.AGENT_CHANNEL_SUFFIX];
  else if (env.AGENT_CHANNEL_SUFFIXES) {
    named = env.AGENT_CHANNEL_SUFFIXES.split(',').map(s => s.trim()).filter(Boolean);
  }
  if (named) {
    const unknown = named.filter(s => !known.includes(s));
    if (unknown.length) {
      throw new Error(
        `unknown agent channel suffix "${unknown.join('", "')}": no agent in the catalog owns it (known: ${known.join(', ')})`,
      );
    }
    return named;
  }
  return agents
    .filter(a => a.assignableByRefinement !== false)
    .map(a => a.routing && a.routing.channelSuffix)
    .filter(Boolean);
}

// What the subscriber runs at start: the suffixes, or, when the environment
// names one no agent owns (or the catalog cannot be read), the error on stderr
// and a non-zero exit before any connection is made.
function suffixesOrExit(env = process.env, { exit = process.exit, log = console.error } = {}) {
  try {
    return resolveSuffixes(env);
  } catch (err) {
    log(`[subscriber] ${err.message}`);
    return exit(1);
  }
}

module.exports = { resolveSuffixes, suffixesOrExit, catalogPath };
