'use strict';

// Chat Panel REQ-04: the adapter contract, and the one way of meeting it that
// both v9.2 adapters share.
//
// A chat adapter is a module in adapters/ that exports
//
//   create(runner) -> session
//
// where `runner` is the chat process's (runner.js) and the session has:
//
//   start(cwd, env, resume?)  bind the session to its working tree and
//                             environment; `resume` names an earlier session
//                             of the tool to continue
//   send(text)                start a turn with the person's text
//   interrupt()               end the current turn
//   stop()                    end the session; resolves once its subprocess
//                             and every child have exited
//   on('event', listener)     the event stream the panel renders
//
// Each event is one of:
//
//   { type: 'text', text }            a chunk of assistant text
//   { type: 'tool_use', name, input } the agent used a tool; `input` an object
//   { type: 'turn_end', reason? }     the turn is over (`reason`: interrupted);
//                                     the session takes the next send
//   { type: 'error', message, fatal? } an error; `fatal` means the session
//                                     cannot go on, and no turn_end follows
//
// These are the events Core relays, so nothing outside adapters/ knows the
// tool. A tool-specific type never leaves its adapter.
//
// createTurnSession runs one subprocess per turn, through the runner: the
// tool reads the person's text on standard input and writes one line per
// event on standard output, which the adapter's parser turns into contract
// events. A turn_end is held until the subprocess has exited, so a turn_end
// always means the session is ready for the next send. An interrupt ends the
// turn's subprocess and its children; a subprocess that exits non-zero,
// uninterrupted, is a crash, reported as a fatal error.

const { EventEmitter } = require('node:events');
const readline = require('node:readline');

// The adapter-specific part:
//   tool.command          the tool's command
//   tool.begin(resume)    called once, by start
//   tool.args()           the arguments of the next turn's subprocess
//   tool.parser()         a new turn's parser: (line) -> [event, ...]
function createTurnSession({ runner, tool }) {
  const emitter = new EventEmitter();
  let cwd = null;
  let env = null;
  let started = false;
  let stopped = false;
  let child = null;
  let interrupted = false;

  const emit = (event) => {
    if (!stopped) emitter.emit('event', event);
  };

  function start(dir, environment, resume) {
    if (started) throw new Error('the session has already started');
    started = true;
    cwd = dir;
    env = { ...environment };
    tool.begin(resume || null);
  }

  function send(text) {
    if (!started || stopped) throw new Error('the session is not running');
    if (child) throw new Error('a turn is already running');
    const parse = tool.parser();
    let held = null;
    let stderrTail = '';
    interrupted = false;
    const turn = runner.run(tool.command, tool.args(), { cwd, env });
    child = turn;

    turn.stdin.on('error', () => {});
    turn.stdin.end(text);
    turn.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });
    readline.createInterface({ input: turn.stdout }).on('line', (line) => {
      if (interrupted) return;
      for (const event of parse(line)) {
        if (event.type === 'turn_end') held = event;
        else emit(event);
      }
    });
    turn.on('error', () => {});
    turn.on('close', (code, signal) => {
      child = null;
      if (stopped) return;
      if (interrupted) {
        emit({ type: 'turn_end', reason: 'interrupted' });
      } else if (code === 0) {
        emit(held || { type: 'turn_end' });
      } else {
        if (stderrTail.trim()) process.stderr.write(`[chat] the tool's last output: ${stderrTail.trim()}\n`);
        emit({ type: 'error', message: `the agent tool exited unexpectedly (${code === null ? signal : `status ${code}`})`, fatal: true });
      }
    });
  }

  function interrupt() {
    if (!child || interrupted) return;
    interrupted = true;
    runner.terminate(child);
  }

  async function stop() {
    stopped = true;
    if (child) await runner.terminate(child);
  }

  return { start, send, interrupt, stop, on: (name, listener) => emitter.on(name, listener) };
}

module.exports = { createTurnSession };
