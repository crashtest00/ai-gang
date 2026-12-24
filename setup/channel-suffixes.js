'use strict';

/**
 * Role-suffix resolution for the container runtime (setup/runtime/main.ts).
 *
 * The roster is the entry agents the module manifests name: each module under
 * the modules directory is a package whose package.json carries a `vertair`
 * block, and `vertair.agents` maps each entry agent's id to its entry (Agent
 * Discovery REQ-01; Agent Migration REQ-07). A container that names no suffix
 * consumes the stream of every agent there except one whose manifest entry
 * carries `exception` (the two PM Agents, whose streams only the PM Agents
 * container consumes, by naming its own suffixes). It does not filter on
 * `"assignableByRefinement": false`: that marker keeps an agent out of
 * ScrumMaster's Refinement offer, and the Quality Engineer and the Archivist
 * carry it while a default project container must still consume their
 * streams (coordinator decision C12). A suffix a container names must be some
 * agent's `routing.channelSuffix`.
 *
 * This module loads nothing but `fs` and `path`, so a test can run it without
 * Redis.
 */

const fs = require('fs');
const path = require('path');

// The modules directory beside this file: setup/modules in a checkout, and
// /agent-docs/modules in every container that mounts setup/ at /agent-docs,
// which is where the runtime runs from in each of them.
const DEFAULT_MODULES = path.join(__dirname, 'modules');

function modulesPath(env = process.env) {
  return env.VERTAIR_MODULES_PATH || DEFAULT_MODULES;
}

// Every entry agent of every module under `dir`, in module-name order and,
// within a module, in its manifest's order. A directory without a
// package.json is not a module.
function loadAgents(dir) {
  const agents = [];
  const modules = fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  for (const name of modules) {
    const manifest = path.join(dir, name, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const entries = parsed.vertair && parsed.vertair.agents;
    if (!entries || typeof entries !== 'object') throw new Error(`${manifest} has no "vertair.agents" block`);
    for (const [id, entry] of Object.entries(entries)) agents.push({ id, ...entry });
  }
  if (!agents.length) throw new Error(`no module under ${dir} names an agent; set VERTAIR_MODULES_PATH`);
  return agents;
}

// The suffixes this container consumes, from the manifests under `dir` (by
// default the modules directory the environment names, or the one beside this
// file). Throws, naming the suffix, when a suffix the environment names belongs
// to no agent.
function resolveSuffixes(env = process.env, dir) {
  const agents = loadAgents(dir || modulesPath(env));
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
        `unknown agent channel suffix "${unknown.join('", "')}": no agent in the module manifests owns it (known: ${known.join(', ')})`,
      );
    }
    return named;
  }
  return agents
    .filter(a => !a.exception)
    .map(a => a.routing && a.routing.channelSuffix)
    .filter(Boolean);
}

// What the runtime runs at start: the suffixes, or, when the environment
// names one no agent owns (or no manifest can be read), the error on stderr
// and a non-zero exit before any connection is made.
function suffixesOrExit(env = process.env, { exit = process.exit, log = console.error } = {}) {
  try {
    return resolveSuffixes(env);
  } catch (err) {
    log(`[subscriber] ${err.message}`);
    return exit(1);
  }
}

module.exports = { resolveSuffixes, suffixesOrExit };
