'use strict';

// The projects the PM Agents container runs a subscriber for (PM Agents
// REQ-02): each project in ScrumMaster's project configuration whose `agents`
// list names a PM Agent. The configuration is read where ScrumMaster reads it,
// not restated, so enabling a PM Agent in a project is the one edit Escalation
// E1 names.
//
//   node enabled-projects.js <projects.json> <agents list>
//
// Prints one project name per line. A name becomes a directory and a process
// name, so a name that is not one plain path segment is refused.

const fs = require('node:fs');

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function pmAgentIds(listPath) {
  return fs.readFileSync(listPath, 'utf8').split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .map(line => line.split(/\s+/)[0]);
}

function enabledProjects(config, ids) {
  const projects = Array.isArray(config && config.projects) ? config.projects : [];
  const names = [];
  for (const project of projects) {
    const agents = Array.isArray(project.agents) ? project.agents : [];
    if (!agents.some(agent => ids.includes(agent))) continue;
    if (typeof project.name !== 'string' || !NAME.test(project.name)) {
      throw new Error(`project name ${JSON.stringify(project.name)} is not a plain name`);
    }
    if (!names.includes(project.name)) names.push(project.name);
  }
  return names;
}

const [configPath, listPath] = process.argv.slice(2);
if (!configPath || !listPath) {
  process.stderr.write('usage: enabled-projects.js <projects.json> <agents list>\n');
  process.exit(64);
}
try {
  const names = enabledProjects(JSON.parse(fs.readFileSync(configPath, 'utf8')), pmAgentIds(listPath));
  process.stdout.write(names.map(name => `${name}\n`).join(''));
} catch (err) {
  process.stderr.write(`[pm-agents] cannot read the enabled projects from ${configPath}: ${err.message}\n`);
  process.exit(1);
}
