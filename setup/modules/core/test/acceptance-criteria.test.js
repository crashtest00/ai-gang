// Assure 1 REQ-01 (last paragraph) and REQ-09 (first paragraph): the Refinement
// Agent requires and shows the `## Acceptance Criteria` list, and each building
// agent compares its work with every entry of it before opening a pull request.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const raw = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');
const instructions = (name) => raw(path.join('setup', 'modules', 'core', 'instructions', name));
const flat = (text) => text.replace(/\s+/g, ' ');

const HEADING = '## Acceptance Criteria';
// qe-report's own marker, read from the tool so the two cannot drift apart.
const qeReport = raw('setup/modules/quality-engineer/tools/qe-report');
const LIST_MARKER = new RegExp(qeReport.match(/const LIST_MARKER = \/(.+)\/;/)[1]);
const normalize = (line) => line.trim().replace(LIST_MARKER, '').trim();

// The section as REQ-01 reads it: from the heading to the next heading of
// level 1 or 2, every non-empty line one entry with text, no two the same.
function criteriaSection(description) {
  const lines = description.split(/\r?\n/);
  const starts = lines.flatMap((line, i) => (line.trim() === HEADING ? [i] : []));
  assert.equal(starts.length, 1, 'the heading appears once');
  const entries = [];
  for (const line of lines.slice(starts[0] + 1)) {
    const text = line.trim();
    if (/^#{1,2}(?:\s|$)/.test(text)) break;
    if (!text) continue;
    assert.match(text, LIST_MARKER, `"${text}" is a list entry`);
    assert.ok(normalize(text), `"${text}" has text after its marker`);
    assert.ok(!entries.includes(normalize(text)), `"${text}" appears once`);
    entries.push(normalize(text));
  }
  return entries;
}

test('REQ-01: the Refinement Agent requires the list in every subtask description and states its form', () => {
  const text = flat(instructions('refinement-agent.md'));
  assert.ok(text.includes(`The description of every new subtask must contain the heading \`${HEADING}\`, followed by a list with at least one entry.`));
  assert.match(text, /next heading of level 1 or 2/);
  assert.match(text, /Every non-empty line of the section is one list entry, marked `-`, `\*` or a number with a full stop/);
  assert.match(text, /Two entries must not have the same text\./);
  assert.match(text, /Core refuses the whole decomposition/);
});

test('REQ-01: the criteria line is gone, and constraints stay in prose outside the section', () => {
  const text = flat(instructions('refinement-agent.md'));
  assert.ok(!text.includes('Any constraints or acceptance criteria relevant to that role'));
  assert.ok(text.includes(`- Any constraints relevant to that role, in prose outside the \`${HEADING}\` section`));
});

test('REQ-01: the Refinement Agent\'s example is a description Core and qe-report accept', () => {
  const text = instructions('refinement-agent.md');
  const section = text.slice(text.indexOf('### Every subtask carries an acceptance criteria list'));
  const example = section.match(/```markdown\n([\s\S]*?)```/);
  assert.ok(example, 'the section shows an example description');
  const entries = criteriaSection(example[1]);
  assert.ok(entries.length >= 1);
  assert.ok(!entries.some((entry) => /Use the existing|Add no new/.test(entry)), 'the constraints are outside the list');
});

const BUILDERS = {
  'backend-agent.md': { step: '### Step 4 — Verify (mandatory gate before opening a PR)', reportStep: 'Step 8' },
  'frontend-agent.md': { step: '### Step 4 — Verify (mandatory gate before opening a PR)', reportStep: 'Step 8' },
  'devops-agent.md': { step: '### Step 4 — Verify (mandatory gate before opening a PR)', reportStep: 'Step 7' },
};

const verifyStep = (name) => {
  const text = instructions(name);
  const start = text.indexOf(BUILDERS[name].step);
  assert.ok(start >= 0, `${name} has its verify step`);
  const end = text.indexOf('\n### Step 5', start);
  return flat(text.slice(start, end));
};

for (const [name, { reportStep }] of Object.entries(BUILDERS)) {
  test(`REQ-09: ${name} compares the work with each criterion in its verify step and reports the unverified ones`, () => {
    const step = verifyStep(name);
    assert.ok(step.includes(`\`${HEADING}\``), 'the step names the list');
    assert.match(step, /compare (your work|the change) with each (entry|one)|entry by entry and compare your work with each one/);
    assert.match(step, /criterion you did not verify/);
    assert.match(step, /on a line of its own that starts `Not verified:`|its own line, starting `Not verified:`/);
    assert.ok(step.includes(`the summary you report in ${reportStep}`), `the summary is the one ${reportStep} reports`);
  });
}

test('REQ-09: the three building instructions each say it in their own words', () => {
  const sentences = Object.keys(BUILDERS).map((name) => verifyStep(name).match(/\*\*Acceptance criteria\*\* — [^]*?`Not verified:`[^.]*\./)[0]);
  assert.equal(new Set(sentences).size, 3);
});
