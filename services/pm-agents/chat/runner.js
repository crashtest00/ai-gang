'use strict';

// Chat Panel REQ-03, REQ-06: how a chat session's tool is run. Every
// subprocess an adapter starts goes through here, so each one runs as the
// chat user `library-chat`, through the chat launcher (`launch`), by sudo:
//
//   sudo -n -u library-chat -- <launcher> <command> [argument ...]
//
// /etc/sudoers.d/pm-agents lets the container's user run the launcher, and
// only the launcher, as library-chat, with the environment kept. The
// environment is exactly the one given here: the session's own variables,
// its token among them, and nothing else of the chat process's.
//
// Ending a subprocess sends SIGTERM to sudo, which relays it to the launcher,
// which ends the session's processes as `end-processes.js` finds them: those
// carrying the session id in their own environment, those in the tool's process
// group, and their descendants. SIGKILL follows if the subprocess has not exited
// within the grace period.

const { spawn } = require('node:child_process');

const CHAT_USER = 'library-chat';
const GRACE_MS = 5000;

function createRunner({ launcher, sudo = 'sudo' }) {
  if (!launcher) throw new Error('the chat launcher is not configured (VERTAIR_CHAT_LAUNCHER)');

  // Starts `command` for a session. `cwd` is the session's working tree, and
  // `env` its environment. Returns the child process, with its standard
  // input, output and error piped.
  function run(command, args, { cwd, env }) {
    return spawn(sudo, ['-n', '-u', CHAT_USER, '--', launcher, command, ...args], {
      cwd,
      env: { ...env, VERTAIR_CHAT_WORKDIR: cwd },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  // Ends a child `run` started, and resolves once it has exited.
  function terminate(child) {
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => child.kill('SIGKILL'), GRACE_MS);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }

  // Ends every chat session's processes, through the launcher's --end-all,
  // as library-chat. `env` is the environment to give it. Resolves with the
  // exit status, or null if it could not run.
  function endAll(env) {
    return new Promise((resolve) => {
      const child = spawn(sudo, ['-n', '-u', CHAT_USER, '--', launcher, '--end-all'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000); });
      child.on('error', (err) => resolve({ status: null, stderr: err.message }));
      child.on('close', (status) => resolve({ status, stderr: stderr.trim() }));
    });
  }

  return { run, terminate, endAll };
}

module.exports = { createRunner };
