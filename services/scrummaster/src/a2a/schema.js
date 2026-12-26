'use strict';

// ScrumMaster's view of the A2A message rules. The rules themselves exist once,
// in the agent commons (setup/commons/tools/a2a-schema.js), and this file loads
// that same file and re-exports it, so a rule changed there changes ScrumMaster
// and every agent's validator with no second edit.
//
// It looks first where the container mounts setup/:
// $VERTAIR_AGENT_DOCS_PATH (default /agent-docs), under commons/tools/, as
// dispatchResolver.js finds its files. A checkout without that directory uses
// the repository's own setup/commons/tools/. When neither holds the file,
// loading this module throws, which stops ScrumMaster at start.
//
// It is a load, not a symlink: setup/dispatch-snapshot.js refuses
// symlinks under the commons.

const fs = require('fs');
const path = require('path');

const FILE = 'a2a-schema.js';

function sourcePaths() {
  const mounted = path.join(
    path.resolve(process.env.VERTAIR_AGENT_DOCS_PATH || '/agent-docs'), 'commons', 'tools', FILE);
  const checkout = path.resolve(__dirname, '..', '..', '..', '..', 'setup', 'commons', 'tools', FILE);
  return [mounted, checkout];
}

function resolveSource() {
  const candidates = sourcePaths();
  const found = candidates.find(p => fs.existsSync(p));
  if (!found) {
    throw new Error(
      `ScrumMaster cannot start: the A2A message rules (${FILE}) are missing. ` +
      `Looked in ${candidates[0]} (the agent documents mount, VERTAIR_AGENT_DOCS_PATH or /agent-docs) ` +
      `and in ${candidates[1]} (this checkout's setup/commons/tools).`);
  }
  return found;
}

module.exports = require(resolveSource());
