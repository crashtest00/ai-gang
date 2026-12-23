'use strict';

// A stand-in for the `/agent-docs` mount (`setup/`, read-only in the
// container) for ScrumMaster's tests. It links the real commons skills, the
// real installed modules and the real snapshot module, so a test reads the
// core module exactly as the container does, and it writes the binding's
// tables as a fixture whose harness names are invented: no real harness tool
// or model name appears in ScrumMaster's tests (Agent Definitions REQ-09's
// search).
//
// `useAgentDocs()` must run before `../src/registry` loads, so each test file
// calls it at its top, as the files set PROJECTS_CONFIG_PATH.

const fs = require('fs');
const os = require('os');
const path = require('path');

const SETUP = path.resolve(__dirname, '..', '..', '..', '..', 'setup');

// The fixture tables: every Vertair tool name the core module's agents
// request, each mapped to invented harness tools; the two script tools map to
// none (REQ-08). One model reference, `standard`.
const FIXTURE_TABLES = Object.freeze({
  tools: {
    'read-file': ['harness-read'],
    'edit-file': ['harness-edit', 'harness-multi-edit'],
    'write-file': ['harness-write'],
    'search-files': ['harness-grep', 'harness-glob'],
    'run-shell': ['harness-shell'],
    'fetch-web': ['harness-fetch'],
    'search-web': ['harness-search'],
    'a2a-submit': [],
    'request-artifact': [],
  },
  models: { standard: 'fixture-model-1' },
});

function writeTables(root, tables) {
  fs.mkdirSync(path.join(root, 'binding'), { recursive: true });
  fs.writeFileSync(path.join(root, 'binding', 'tables.json'), JSON.stringify(tables, null, 2));
}

// The real snapshot module, linked into the root. The binding track exports
// `hashSnapshot` from it (Agent Definitions REQ-07: "the build exports it");
// until that change is merged into this branch the real module does not, so
// this writes a stand-in that compiles the real file's own text with that one
// export added, and the recorded skill versions are still the real digest.
// Once the real module exports it, the stand-in is never written.
function linkSnapshotModule(root) {
  const real = path.join(SETUP, 'dispatch-snapshot.js');
  const target = path.join(root, 'dispatch-snapshot.js');
  if (typeof require(real).hashSnapshot === 'function') {
    fs.symlinkSync(real, target);
    return;
  }
  fs.writeFileSync(target, [
    "'use strict';",
    "const fs = require('fs');",
    "const Module = require('module');",
    "const path = require('path');",
    `const real = ${JSON.stringify(real)};`,
    'const m = new Module(real, module);',
    'm.filename = real;',
    'm.paths = Module._nodeModulePaths(path.dirname(real));',
    "m._compile(fs.readFileSync(real, 'utf8') + '\\nmodule.exports.hashSnapshot = hashSnapshot;\\n', real);",
    'module.exports = m.exports;',
    '',
  ].join('\n'));
}

// Build an agent-docs root. `modules` replaces the installed modules with a
// directory of the caller's (a test module); by default the real `setup/modules`.
function makeAgentDocs({ tables = FIXTURE_TABLES, modules = path.join(SETUP, 'modules') } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scrummaster-agent-docs-'));
  fs.mkdirSync(path.join(root, 'commons'));
  fs.symlinkSync(path.join(SETUP, 'commons', 'skills'), path.join(root, 'commons', 'skills'));
  fs.symlinkSync(modules, path.join(root, 'modules'));
  linkSnapshotModule(root);
  writeTables(root, tables);
  return root;
}

// Point ScrumMaster at an agent-docs root: the modules it discovers and the
// root it reads skills, tables and the snapshot module from.
function useAgentDocs(options) {
  const root = makeAgentDocs(options);
  process.env.VERTAIR_AGENT_DOCS_PATH = root;
  process.env.VERTAIR_MODULES_PATH = path.join(root, 'modules');
  return root;
}

module.exports = { SETUP, FIXTURE_TABLES, makeAgentDocs, useAgentDocs, writeTables };
