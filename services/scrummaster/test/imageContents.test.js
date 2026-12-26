'use strict';

// What the ScrumMaster image holds (BF-096). The Dockerfile's `COPY . .` copies
// the build context, so .dockerignore is what keeps the host's .env and
// node_modules out of the image. The container takes its settings from
// env_file in docker-compose.yml, and npm ci installs its own dependencies.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DOCKERIGNORE = path.join(ROOT, '.dockerignore');
const DOCKERFILE = path.join(ROOT, 'Dockerfile');

// The .dockerignore patterns, without comments, blank lines or exceptions.
function ignorePatterns() {
  return fs.readFileSync(DOCKERIGNORE, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('!'))
    .map((line) => line.replace(/^\/+/, '').replace(/\/+$/, ''));
}

// A regular expression for a .dockerignore pattern, which Docker matches
// against the whole path from the context root. A pattern that matches a
// directory leaves out everything under it.
function patternRegExp(pattern) {
  let source = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*' && pattern[i + 1] === '*') {
      source += '.*';
      i += 1;
      if (pattern[i + 1] === '/') i += 1;
    } else if (ch === '*') {
      source += '[^/]*';
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}(/.*)?$`);
}

// Whether the build context leaves out this path, given relative to it.
function ignored(relativePath) {
  return ignorePatterns().some((pattern) => patternRegExp(pattern).test(relativePath));
}

// Every source path the Dockerfile's COPY and ADD instructions name.
function copySources() {
  return fs.readFileSync(DOCKERFILE, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^(COPY|ADD)\s/i.test(line))
    .flatMap((line) => {
      const args = line.split(/\s+/).slice(1).filter((arg) => !arg.startsWith('--'));
      return args.slice(0, -1);
    });
}

// The runtime modules under src/, leaving out the colocated *.test.js files,
// which the image never runs.
function runtimeModules(dir = path.join(ROOT, 'src')) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return runtimeModules(full);
    return entry.name.endsWith('.js') && !entry.name.endsWith('.test.js') ? [full] : [];
  });
}

test('.dockerignore leaves out .env', () => {
  assert.ok(ignored('.env'), '.env would be copied into the image');
});

test('.dockerignore leaves out node_modules and everything under it', () => {
  assert.ok(ignored('node_modules'), 'node_modules would be copied into the image');
  assert.ok(ignored('node_modules/dotenv/package.json'));
});

test('.dockerignore leaves out .git, the compose files and test/', () => {
  assert.ok(ignored('.git'));
  assert.ok(ignored('docker-compose.yml'));
  assert.ok(ignored('docker-compose.test.yml'));
  assert.ok(ignored('test'));
  assert.ok(ignored('test/imageContents.test.js'));
});

test('no .dockerignore pattern leaves out src, config or the package files', () => {
  for (const kept of ['src', 'src/index.js', 'config', 'config/projects.json', 'package.json', 'package-lock.json']) {
    assert.ok(!ignored(kept), `${kept} would be left out of the image`);
  }
});

test('no COPY or ADD in the Dockerfile names .env or node_modules', () => {
  const sources = copySources();
  assert.ok(sources.length > 0, 'the Dockerfile has no COPY to check');
  for (const source of sources) {
    assert.doesNotMatch(source, /(^|\/)\.env($|\/)/, `the Dockerfile copies ${source}`);
    assert.doesNotMatch(source, /(^|\/)node_modules($|\/)/, `the Dockerfile copies ${source}`);
  }
});

test('no runtime module under src/ requires a file from test/', () => {
  const modules = runtimeModules();
  assert.ok(modules.includes(path.join(ROOT, 'src', 'index.js')));
  const requirePattern = /require\(\s*['"](\.{1,2}\/[^'"]*)['"]\s*\)/g;
  for (const file of modules) {
    const text = fs.readFileSync(file, 'utf8');
    for (const [, specifier] of text.matchAll(requirePattern)) {
      const target = path.relative(ROOT, path.resolve(path.dirname(file), specifier));
      assert.ok(
        !ignored(target),
        `${path.relative(ROOT, file)} requires ${specifier}, which the image leaves out`,
      );
    }
  }
});
