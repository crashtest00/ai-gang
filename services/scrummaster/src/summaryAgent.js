'use strict';

// Infer the agent a `create_subtask` request is for when the request carries
// no explicit agent id. This is inference, not validation: the platform's
// only assignment validator is core's (services/core/workitems/assignment.py),
// which checks whatever agent the gateway forwards, this one included.
//
// Subtask summaries follow a `<Role>: <what to do>` convention, so that prefix
// is the one role signal the payload already carries. Derivation succeeds
// only when the prefix names exactly one agent the project actually has — an
// unrecognized, ambiguous, or absent prefix returns null, leaving the caller
// to report the request rather than guess. This never falls back to a default
// agent: it only recovers an id the request itself already implies.

const registry = require('./registry');

// `excludeAgentId` is the agent that made the request. It is never a
// derivation candidate: handing the subtask back to its own requester routes
// the work straight back to the agent that asked for it to be done by
// someone else. An explicit id is the requester's stated intent and is
// forwarded like any other; this is inference, and inference must not
// produce that loop on its own.
// Returns the catalog entry, or null.
function deriveAgentFromSummary(projectName, summary, { excludeAgentId } = {}) {
  const role = summaryRolePrefix(summary);
  if (!role) return null;

  const matches = registry
    .getEffectiveAgents(projectName)
    .filter(agent => agent.id !== excludeAgentId && roleAliases(agent).includes(role));

  return matches.length === 1 ? matches[0] : null;
}

// Compare role names on their letters and digits alone, so "Backend",
// "backend-agent" and "Backend Agent" are the same role.
function normalizeRole(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function withoutAgentSuffix(token) {
  return token.replace(/agent$/, '') || token;
}

function summaryRolePrefix(summary) {
  const text = String(summary || '');
  const colon = text.indexOf(':');
  if (colon <= 0) return null;
  return withoutAgentSuffix(normalizeRole(text.slice(0, colon))) || null;
}

// Every spelling of one agent's role that a summary prefix may legitimately
// use: its catalog id, its stream routing suffix, and its display name, each
// with and without a trailing "agent".
function roleAliases(agent) {
  const tokens = [agent.id, agent.routing && agent.routing.channelSuffix, agent.displayName]
    .filter(Boolean)
    .map(normalizeRole)
    .filter(Boolean);
  return Array.from(new Set(tokens.concat(tokens.map(withoutAgentSuffix))));
}

module.exports = { deriveAgentFromSummary };
