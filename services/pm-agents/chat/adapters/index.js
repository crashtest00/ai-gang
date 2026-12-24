'use strict';

// Chat Panel REQ-04, REQ-07: the chat process's adapters, and which one it
// uses. The chat process loads the adapter that VERTAIR_CHAT_ADAPTER names,
// or the default when it is unset. Changing the vendor is one new adapter in
// this directory, one line in ADAPTERS, and the configuration: no code
// outside adapters/ changes.

const ADAPTERS = {
  // The agent harness the PM Agents container already runs.
  'claude-code': './claude-code',
  // A stand-in that replays a fixed transcript (stub-transcript.json).
  stub: './stub',
};

const DEFAULT = 'claude-code';

function load(name) {
  const key = name || DEFAULT;
  if (!Object.hasOwn(ADAPTERS, key)) {
    throw new Error(`no chat adapter is named ${JSON.stringify(key)}; the adapters are ${Object.keys(ADAPTERS).join(', ')}`);
  }
  return require(ADAPTERS[key]);
}

module.exports = { load };
