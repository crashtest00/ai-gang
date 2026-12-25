// The rules that Subtask Completion REQ-10 and REQ-12 put in documents and
// agent instructions: a delivered subtask of a story moves to done, its story
// waits at in-review for a person, and a rejected story is refined again.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8').replace(/\s+/g, ' ');

test('REQ-10: each listed document states that a delivered subtask moves to Done and its story waits at In Review', () => {
  const places = {
    'setup/DEVOPS_HANDBOOK_v1.md': /delivered subtask of a story moves to Done by itself, and its story waits at In Review for a person/,
    'setup/JenkinsConfig.md': /moves it to Done if it is a subtask of a story \(its story then waits at In Review for a person\)/,
    'setup/SCRUMMASTER_SPEC_v1.md': /a subtask of a story moves to Done and any other item to In Review/,
    'setup/JIRA_SPEC_v1.md': /`In Progress` → `Done` \| `core`, on the same event, for a delivered subtask of a story/,
    'setup/Jenkinsfile.template': /move to Done \(a subtask of a story\) or In Review \(any other item\)/,
    'setup/modules/core/instructions/devops-agent.md': /moves a delivered subtask of a story to Done and any other delivered work item to In Review/,
    'docs/ClaudeInstructions.md': /subtask transitions to Done with a completion comment, and that its story waits at In Review/,
  };
  for (const [file, rule] of Object.entries(places)) {
    assert.match(read(file).replace(/\/\/ ?/g, ''), rule, file);
  }
});

test('REQ-10: no listed document still says that every delivered item stops at In Review', () => {
  const old = /moves (it|each resolved work item|the delivered work item) to In Review[ ,]/;
  for (const file of ['setup/DEVOPS_HANDBOOK_v1.md', 'setup/JenkinsConfig.md', 'setup/modules/core/instructions/devops-agent.md']) {
    assert.doesNotMatch(read(file), old, file);
  }
});

test('REQ-10: the release strategy names the partly delivered story in both of its gate lines', () => {
  const text = read('docs/release-strategy.md');
  assert.ok(text.includes('(no story waits for acceptance, and no open story has a delivered subtask on `beta`)'));
  assert.ok(text.includes("`beta`'s queue is clean — no story awaiting acceptance, and no open story delivered in part"));
});

test('REQ-12: the Refinement Agent adds a subtask for work a comment asks for after delivery, and asks when nothing says what to change', () => {
  const text = read('setup/modules/core/instructions/refinement-agent.md');
  assert.match(text, /A change that a person's comment asks for after the existing subtasks were delivered is missing work\. Create a new subtask for it, even when a `done` subtask had the same scope\./);
  assert.match(text, /nothing is missing and no comment says what to change, use `input-required` to ask what to change\. Do not report `completed`\./);
  assert.match(text, /applies to each refinement, and not to the story's whole life/);
});

test('REQ-10: the release strategy lists the ways to clear the gate', () => {
  const text = read('docs/release-strategy.md');
  for (const row of ['| A story at `in-review` |', '| A story delivered in part |', '| Any other item at `in-review`']) {
    assert.ok(text.includes(row), row);
  }
});
