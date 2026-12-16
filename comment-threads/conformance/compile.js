'use strict';
// Test-only compile step for the comment-threads module (TypeScript). The module
// has no build of its own, so this copies its .ts files into a scratch directory,
// adds the missing `.ts` to their relative `import` and `export ... from`
// specifiers, and loads the result under Node's type stripping. Nothing here is
// installed or shipped; no package is added.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MODULE_DIR = path.resolve(__dirname, '..');
const RELATIVE_SPECIFIER = /(\b(?:import|export)\b[^'"`;]*?\bfrom\s*)(['"])(\.{1,2}\/[^'"]+?)\2/g;

function rewriteSpecifiers(source) {
  return source.replace(RELATIVE_SPECIFIER, (match, head, quote, specifier) =>
    specifier.endsWith('.ts') ? match : `${head}${quote}${specifier}.ts${quote}`);
}

// Copies moduleDir's top-level .ts files (not the editor layer) into a fresh
// scratch directory and returns it. Throws when there is nothing to compile.
function stageModule(moduleDir = MODULE_DIR) {
  const files = fs.readdirSync(moduleDir).filter((name) => name.endsWith('.ts'));
  if (!files.includes('index.ts')) {
    throw new Error(`cannot compile the comment-threads module: no index.ts in ${moduleDir}`);
  }
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'comment-threads-oracle-'));
  for (const name of files) {
    const source = fs.readFileSync(path.join(moduleDir, name), 'utf8');
    fs.writeFileSync(path.join(out, name), rewriteSpecifiers(source));
  }
  return out;
}

// Loads the compiled module. Rejects if it cannot be compiled or loaded.
async function loadModule(moduleDir = MODULE_DIR) {
  const staged = stageModule(moduleDir);
  try {
    return await import(pathToFileURL(path.join(staged, 'index.ts')).href);
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
}

module.exports = { loadModule, stageModule, rewriteSpecifiers };
