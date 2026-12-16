'use strict';

// deriveAgentFromSummary — the recovery path for a create_subtask request that
// names its role in the summary but omits the agent id itself. Moved here with
// the function when the gateway's assignment module was deleted
// (human-work-items.md REQ-14).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Point the singleton registry at the fixture catalog/project config before
// requiring summaryAgent.js (which requires registry.js internally).
process.env.AGENTS_CATALOG_PATH = path.join(__dirname, '..', 'test', 'fixtures', 'agents.json');
process.env.PROJECTS_CONFIG_PATH = path.join(__dirname, '..', 'test', 'fixtures', 'projects.json');
delete require.cache[require.resolve('./registry')];
delete require.cache[require.resolve('./summaryAgent')];
const { deriveAgentFromSummary } = require('./summaryAgent');

test('deriveAgentFromSummary derives the agent from a role prefix the project has', () => {
  const agent = deriveAgentFromSummary('test-project', 'Backend: add the /health endpoint');
  assert.equal(agent.id, 'backend-agent');
});

test('deriveAgentFromSummary accepts the id and display-name spellings of the same role', () => {
  for (const summary of ['backend-agent: do it', 'Backend Agent: do it', 'BACKEND: do it']) {
    assert.equal(deriveAgentFromSummary('test-project', summary).id, 'backend-agent', summary);
  }
});

test('deriveAgentFromSummary does not derive an agent the project is not permitted', () => {
  // frontend-agent is in the fixture catalog but not in test-project's allowed set
  assert.equal(deriveAgentFromSummary('test-project', 'Frontend: build the form'), null);
});

test('deriveAgentFromSummary derives nothing from an unrecognized or absent role prefix', () => {
  assert.equal(deriveAgentFromSummary('test-project', 'Database: add an index'), null);
  assert.equal(deriveAgentFromSummary('test-project', 'Add the /health endpoint'), null);
  assert.equal(deriveAgentFromSummary('test-project', ': no role at all'), null);
  assert.equal(deriveAgentFromSummary('test-project', ''), null);
  assert.equal(deriveAgentFromSummary('test-project', undefined), null);
});

test('deriveAgentFromSummary derives nothing for an unconfigured project', () => {
  assert.equal(deriveAgentFromSummary('no-such-project', 'Backend: add the /health endpoint'), null);
});

test('deriveAgentFromSummary never derives the requesting agent back onto its own subtask', () => {
  assert.equal(
    deriveAgentFromSummary('test-project', 'Backend: add the /health endpoint', { excludeAgentId: 'backend-agent' }),
    null
  );
});
