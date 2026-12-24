// Support for the conformance suite (Agent Runtime REQ-02): a stub harness
// on PATH that answers each structured turn from the test's script, and the
// loop run in a child process against the in-process fake of Core
// (setup/runtime/test/fake-core.js). No test calls a model.
//
// The stub harness. A turn whose arguments carry the structured-output flag
// (every harness tool removed, a schema for its answer) is a structured
// turn: the stub takes the first unused entry of the script (STUB_ANSWERS)
// whose `match` is part of its prompt, or else the first unused entry with no
// `match`, waits its `sleepMs`, and prints the entry's `answer` in the
// `structured_output` field of a JSON result, the form the spike's S3 read.
// An entry with `exit` ends the turn with that status instead. Any other
// turn is a handler's harness turn: `STUB sleep <ms>` in its prompt makes it
// wait. Every start and end is recorded as a JSON line in TEST_RECORD, with
// the thread's steps as Core answers them at the start.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { GLOBAL_MODULES, HARNESS_COMMAND, SETUP_DIR, TEST_MODULES, tempDir } from '../test/support.js';

const STUB = `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const record = entry => fs.appendFileSync(process.env.TEST_RECORD, JSON.stringify(entry) + '\\n');
const structured = argv.includes('--json-schema');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function take() {
  const file = process.env.STUB_ANSWERS;
  const entries = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  const claim = i => { try { fs.mkdirSync(file + '.' + i + '.taken'); return true; } catch { return false; } };
  for (const pass of ['match', 'plain']) {
    for (const [i, e] of entries.entries()) {
      const fits = pass === 'match' ? (e.match && prompt.includes(e.match)) : !e.match;
      if (fits && claim(i)) return e;
    }
  }
  return null;
}
(async () => {
  let steps = null;
  try {
    const answer = await fetch(process.env.VERTAIR_CORE_URL + '/a2a/tasks/' + encodeURIComponent(process.env.VERTAIR_THREAD_ID),
      { headers: { Authorization: 'Bearer ' + process.env.VERTAIR_CORE_TOKEN } });
    steps = (await answer.json()).steps;
  } catch (err) { steps = String(err); }
  const entry = structured ? take() : null;
  record({ kind: 'start', at: Date.now(), structured, argv, prompt, steps, entry, threadId: process.env.VERTAIR_THREAD_ID });
  if (structured) {
    if (!entry) { process.stderr.write('the script has no answer for this turn'); process.exit(9); }
    if (entry.sleepMs) await sleep(entry.sleepMs);
    record({ kind: 'end', at: Date.now(), structured });
    if (entry.exit !== undefined) process.exit(entry.exit);
    process.stdout.write(JSON.stringify({ type: 'result', is_error: false, structured_output: entry.answer }));
    process.exit(0);
  }
  const wait = /STUB sleep (\\d+)/.exec(prompt);
  if (wait) await sleep(Number(wait[1]));
  record({ kind: 'end', at: Date.now(), structured });
  process.stdout.write('stub output for ' + process.env.VERTAIR_THREAD_ID + '\\n');
  process.exit(0);
})();
`;

const PRELOAD = `
const snapshot = require(${JSON.stringify(path.join(SETUP_DIR, 'dispatch-snapshot.js'))});
const createSnapshot = snapshot.createSnapshot;
snapshot.createSnapshot = (options = {}) => createSnapshot({ source: ${JSON.stringify(SETUP_DIR)}, ...options });
`;

// A fresh directory per test: the stub on bin/, its script, the preload, a
// HOME and a TMPDIR, under which each thread's directory lies.
export function stubHome(answers = []) {
  const dir = tempDir('conformance-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, HARNESS_COMMAND), STUB, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'preload.cjs'), PRELOAD);
  for (const sub of ['home', 'tmp']) fs.mkdirSync(path.join(dir, sub));
  const script = path.join(dir, 'answers.json');
  fs.writeFileSync(script, JSON.stringify(answers));
  const record = path.join(dir, 'harness.log');
  return {
    dir, bin, record, script, tmp: path.join(dir, 'tmp'),
    calls: () => (fs.existsSync(record) ? fs.readFileSync(record, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []),
    starts() { return this.calls().filter(c => c.kind === 'start'); },
    // A thread's directory as the runtime makes it (setup/runtime/thread-dir.ts).
    threadDir: id => path.join(dir, 'tmp', 'vertair-threads', encodeURIComponent(id).replace(/\./g, '%2E')),
  };
}

const DRIVER = path.join(import.meta.dirname, 'driver.ts');

export function drive(home, core, plan) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-r', path.join(home.dir, 'preload.cjs'), DRIVER, JSON.stringify({ coreUrl: core.url, ...plan })], {
      env: {
        ...process.env, NODE_PATH: GLOBAL_MODULES, PATH: `${home.bin}:${process.env.PATH}`,
        HOME: path.join(home.dir, 'home'), TMPDIR: home.tmp, TEST_RECORD: home.record, STUB_ANSWERS: home.script,
        VERTAIR_CORE_URL: core.url, PROJECT_NAME: plan.project, VERTAIR_MODULES_PATH: TEST_MODULES,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', c => { out += c; });
    child.stderr.on('data', c => { err += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 90000);
    child.on('exit', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`the conformance driver exited ${code}:\n${err}`));
      resolve({ reports: JSON.parse(out), log: err });
    });
  });
}
