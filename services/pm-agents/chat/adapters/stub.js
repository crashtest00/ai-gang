'use strict';

// Chat Panel REQ-04, REQ-07: a stub adapter, which replays a fixed
// transcript (stub-transcript.json) instead of running an agent tool. It
// runs its stand-in tool (stub-tool.js) through the runner exactly as a real
// adapter runs its tool: as library-chat, through the launcher, one
// subprocess per turn. Selected by configuration (VERTAIR_CHAT_ADAPTER=stub).

const path = require('node:path');
const { createTurnSession } = require('../turn-session');

const TOOL = path.join(__dirname, 'stub-tool.js');
const TRANSCRIPT = path.join(__dirname, 'stub-transcript.json');
const TYPES = new Set(['text', 'tool_use', 'turn_end', 'error']);

function create(runner) {
  return createTurnSession({
    runner,
    tool: {
      command: process.execPath,
      begin() {},
      args: () => [TOOL, TRANSCRIPT],
      parser: () => (line) => {
        try {
          const event = JSON.parse(line);
          return event && TYPES.has(event.type) ? [event] : [];
        } catch {
          return [];
        }
      },
    },
  });
}

module.exports = { create };
