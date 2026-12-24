// The bundle check (UI Core Views REQ-08, REQ-14), run by `npm run build` after the build. It fails the build when:
// - a file of the named drop list is in src/, or the desktop app framework is a dependency or an import;
// - the built bundle holds the framework, an SSH client or a dropped file's own text;
// - "gonq", ignoring case, appears in the bundle anywhere but the thread protocol's guidance title and the bundled skill;
// - the bundle's token values differ from the brand's token file (SCORE_TOKENS, or this UI's copy when unset).
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ui = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(ui, '..', 'library', 'static', 'library', 'ui');
const failures = [];
const fail = (message) => failures.push(message);

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

// The drop list, by path at Gonq 877c1be (REQ-08).
const DROPPED = [
  'src/components/ConnectDialog.tsx',
  'src/components/MenuBar.tsx',
  'src/platform/remote.ts',
  'src/platform/connect.ts',
  'src/platform/recents.ts',
  'src/components/AboutDialog.tsx',
];
for (const path of DROPPED) if (existsSync(join(ui, path))) fail(`${path} is on the drop list but is in src/`);

// The desktop app framework's packages, as Gonq 877c1be names them.
const FRAMEWORK = ['@tauri-apps/api', '@tauri-apps/plugin-dialog', '@tauri-apps/plugin-fs', '@tauri-apps/plugin-opener', '@tauri-apps/cli'];
const pkg = JSON.parse(readFileSync(join(ui, 'package.json'), 'utf8'));
for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
  if (name.startsWith('@tauri-apps/')) fail(`package.json depends on ${name}`);
}
for (const file of walk(join(ui, 'src'))) {
  if (readFileSync(file, 'utf8').includes('@tauri-apps/')) fail(`${relative(ui, file)} imports the desktop app framework`);
}

if (!existsSync(join(out, 'ui.js')) || !existsSync(join(out, 'ui.css'))) {
  fail(`the build output is missing from ${relative(ui, out)}`);
} else {
  const files = walk(out).filter((f) => /\.(js|css|html|svg|json|map)$/.test(f));
  const bundle = files.map((f) => readFileSync(f, 'utf8')).join('\n');

  // The framework, an SSH client, and the dropped files' own words.
  const FORBIDDEN = [...FRAMEWORK, '@tauri-apps', '__TAURI', 'tauri', 'ssh://', 'sftp', 'russh', 'Connect to Server', 'About Gonq', 'gonq.recent', 'django-admin/workitems'];
  for (const word of FORBIDDEN) if (bundle.toLowerCase().includes(word.toLowerCase())) fail(`the bundle holds "${word}"`);

  // "gonq" only where the thread protocol carries it (REQ-14): the guidance title and the bundled skill's text.
  const title = 'Gonq comment threads: guidance for AI agents';
  const skill = readFileSync(join(ui, 'src', 'agent-skill', 'SKILL.md'), 'utf8');
  const STOP = new Set(['"', "'", '`', '\\', '\n', '\r']);
  const allowed = [title];
  for (const m of skill.matchAll(/gonq/gi)) {
    let a = m.index;
    let b = m.index + 4;
    while (a > 0 && m.index - a < 24 && !STOP.has(skill[a - 1])) a--;
    while (b < skill.length && b - m.index < 28 && !STOP.has(skill[b])) b++;
    allowed.push(skill.slice(a, b));
  }
  const lower = bundle.toLowerCase();
  let stray = 0;
  for (const m of lower.matchAll(/gonq/g)) {
    const ok = allowed.some((s) => {
      const s2 = s.toLowerCase();
      for (let k = s2.indexOf('gonq'); k >= 0; k = s2.indexOf('gonq', k + 1)) {
        if (lower.startsWith(s2, m.index - k)) return true;
      }
      return false;
    });
    if (!ok) {
      stray++;
      if (stray <= 5) fail(`the bundle holds "gonq" outside the thread protocol: …${bundle.slice(Math.max(0, m.index - 40), m.index + 40)}…`);
    }
  }

  // The token values (REQ-14): every custom property of the brand's light, dark and shared blocks, with its value.
  const tokens = process.env.SCORE_TOKENS ?? join(ui, 'src', 'styles', 'score-tokens.css');
  const css = readFileSync(join(out, 'ui.css'), 'utf8');
  const norm = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, '').replace(/'/g, '"');
  const blocks = (text) => {
    const found = [];
    for (const m of norm(text).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const decls = new Map();
      for (const d of m[2].split(';')) {
        const i = d.indexOf(':');
        if (d.startsWith('--') && i > 0) decls.set(d.slice(0, i), d.slice(i + 1));
      }
      found.push({ selector: m[1].replace(/"/g, ''), decls });
    }
    return found;
  };
  const built = blocks(css);
  let checked = 0;
  for (const { selector, decls } of blocks(readFileSync(tokens, 'utf8'))) {
    if (selector.startsWith('@') || decls.size === 0) continue;
    for (const [name, value] of decls) {
      checked++;
      const holds = built.some((b) => b.selector === selector && b.decls.get(name) === value);
      if (!holds) fail(`ui.css does not set ${name}: ${value} under ${selector}`);
    }
  }
  if (checked === 0) fail(`no token values found in ${tokens}`);
  else console.log(`check-bundle: ${checked} token values checked against ${tokens}`);
}

if (failures.length > 0) {
  for (const f of failures) console.error(`check-bundle: ${f}`);
  process.exit(1);
}
console.log('check-bundle: passed');
