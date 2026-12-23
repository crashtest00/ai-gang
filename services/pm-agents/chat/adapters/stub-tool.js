'use strict';

// The stub adapter's stand-in tool (stub.js). Reads the person's text on
// standard input and replays the transcript the first argument names, one
// contract event per line on standard output. A step is one of:
//
//   { "event": {...} }       write the event; "{input}" in a string is the text
//   { "delayMs": n }         wait n milliseconds
//   { "probe": true }        start a long-running child process, and record
//                            in $TMPDIR/stub-tool.json this process's id, the
//                            child's, the working directory, the umask and the
//                            environment, so a test can see where and how the
//                            tool ran, and that ending the session ends both
//
// When the text equals the transcript's "crashOn", the tool writes the
// transcript's first event and exits with status 70, as a crashing tool does.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const transcript = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const input = fs.readFileSync(0, 'utf8').trim();

function fill(value) {
  if (typeof value === 'string') return value.split('{input}').join(input);
  if (Array.isArray(value)) return value.map(fill);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v)]));
  return value;
}
const write = (event) => process.stdout.write(`${JSON.stringify(fill(event))}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  if (input === transcript.crashOn) {
    write(transcript.steps.find((step) => step.event).event);
    process.exit(70);
  }
  for (const step of transcript.steps) {
    if (step.event) write(step.event);
    else if (step.delayMs) await sleep(step.delayMs);
    else if (step.probe) {
      const child = spawn('sleep', ['600'], { stdio: 'ignore' });
      child.unref();
      fs.writeFileSync(path.join(process.env.TMPDIR || '/tmp', 'stub-tool.json'), JSON.stringify({
        pid: process.pid, child: child.pid, cwd: process.cwd(), umask: process.umask().toString(8), env: process.env,
      }));
    }
  }
})();
