'use strict';

// Chat Panel REQ-04: the adapter for the agent harness the PM Agents
// container already runs, Claude Code (`claude`, installed globally by the
// image). The only file of the chat process that knows the tool.
//
// Each turn runs `claude --print` once, through the runner, with the
// person's text on standard input and the output as stream-json:
//
//   - the first turn names the session with --session-id, and each later
//     turn continues it with --resume, so the conversation carries over;
//     the transcript is kept in the session's own home (the launcher's);
//   - partial messages are included, so a reply's text streams as it is
//     written: each text delta is a `text` event;
//   - each tool_use block of an assistant message is a `tool_use` event;
//   - the `result` line ends the turn, as an `error` first when it reports
//     one.
//
// Permissions are skipped, as a PM Agent session's are
// (setup/runtime/launch.ts): the session runs unattended as library-chat, whose
// operating-system rights are the limit (REQ-03, REQ-08).

const { randomUUID } = require('node:crypto');
const { createTurnSession } = require('../turn-session');

const COMMAND = 'claude';
const BASE_ARGS = ['--print', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  '--dangerously-skip-permissions'];

function create(runner) {
  let toolSession = null;
  let created = false;

  function parser() {
    let streamed = false;
    return (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return [];
      }
      if (!message || typeof message !== 'object') return [];
      switch (message.type) {
        case 'system':
          if (message.subtype === 'init') created = true;
          return [];
        case 'stream_event': {
          const event = message.event || {};
          const delta = event.delta || {};
          if (event.type === 'content_block_delta' && delta.type === 'text_delta' && delta.text) {
            streamed = true;
            return [{ type: 'text', text: delta.text }];
          }
          return [];
        }
        case 'assistant': {
          const blocks = (message.message && Array.isArray(message.message.content)) ? message.message.content : [];
          const events = [];
          for (const block of blocks) {
            if (block.type === 'tool_use') {
              events.push({ type: 'tool_use', name: String(block.name || ''), input: block.input ?? {} });
            } else if (block.type === 'text' && block.text && !streamed) {
              // Only when no partial message streamed this turn's text.
              events.push({ type: 'text', text: block.text });
            }
          }
          return events;
        }
        case 'result':
          if (message.is_error || message.subtype !== 'success') {
            const reason = typeof message.result === 'string' && message.result ? message.result : message.subtype;
            return [{ type: 'error', message: `the turn ended with an error: ${reason}` }, { type: 'turn_end' }];
          }
          return [{ type: 'turn_end' }];
        default:
          return [];
      }
    };
  }

  return createTurnSession({
    runner,
    tool: {
      command: COMMAND,
      begin(resume) {
        toolSession = resume || randomUUID();
        created = Boolean(resume);
      },
      args() {
        return [...BASE_ARGS, ...(created ? ['--resume', toolSession] : ['--session-id', toolSession])];
      },
      parser,
    },
  });
}

module.exports = { create };
