// The rules the PM Agents' instruction files must state: the Drafting Agent
// names a Feature Specification's governing PRD (Governing PRD Link REQ-08),
// and the Adjudicating Agent records a relayed answer and an outside session's
// decision (Decision Card REQ-11). A test reads the section the agent follows
// for that step, so a rule in the wrong place fails.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'instructions');

// The text from one marker to the next, with its line breaks read as spaces.
function part(file, from, to) {
  const text = fs.readFileSync(path.join(dir, file), 'utf8');
  const start = text.indexOf(from);
  assert.notEqual(start, -1, `${file} has "${from}"`);
  const end = text.indexOf(to, start + from.length);
  assert.notEqual(end, -1, `${file} has "${to}" after "${from}"`);
  return text.slice(start, end).replace(/\s+/g, ' ');
}

const DRAFTING = 'pm-drafting-agent.md';
const ADJUDICATING = 'pm-adjudicating-agent.md';

test('drafting: with no PRD to be found, no file is created and the task reports input-required (Governing PRD Link REQ-08)', () => {
  const step = part(DRAFTING, '2. **Resolve the type and template.**', '3. **Create the file**');
  assert.match(step, /`Feature Specification`, find the PRD that governs it, from the work item or the governing documents/);
  assert.match(step, /If neither shows which PRD governs it, stop: create no file\. Post a `comment` saying so, then report `input-required`/);
  assert.match(step, /Link that PRD in the file's `Governing PRD` row/);
});

test('drafting: a Feature Specification\'s merge carries governingPrds and its registration governingPrd (Governing PRD Link REQ-08)', () => {
  const step = part(DRAFTING, '5. **Register**', '6. **Link the step item.**');
  assert.match(step, /the document you link in the file's `Governing PRD` row/);
  assert.match(step, /The merge also carries `"governingPrds": \{"<path in repo>": "<the PRD's path in repo, or its artifact id>"\}`/);
  assert.match(step, /the registration below also carries `"governingPrd": "<the PRD's artifact id>"`/);
});

test('drafting: a file another caller\'s merge added gets its type and PRD in one metadata call (Governing PRD Link REQ-08)', () => {
  const step = part(DRAFTING, '5. **Register**', '6. **Link the step item.**');
  assert.match(step, /another caller's merge has already added the file, its record has no type/);
  assert.match(step, /one metadata call on that record: `POST http:\/\/core:9100\/artifacts\/<id>\/metadata`/);
  assert.match(step, /`"governingPrd": "<the PRD's artifact id>"` in the same call/);
});

test('adjudicating: a relayed answer is named in the record\'s sources and its author still decided (Decision Card REQ-11)', () => {
  const step = part(ADJUDICATING, '### 2a. An option other than', '### 2b.');
  assert.match(step, /shown with `relayed by <username>`, add `Answered in chat; relayed by <username>`; `decidedBy` stays the comment's `author`/);
});

test('adjudicating: an outside session\'s decision is recorded and closed with no replacement task (Decision Card REQ-11)', () => {
  const step = part(ADJUDICATING, '### 2a. An option other than', '### 2b.');
  const [write, close, outside] = ['send one `record-decision`', '--close true', '`Put by outside session:` line, create no replacement task'].map(s => step.indexOf(s));
  assert.ok(write !== -1 && write < close && close < outside, 'the record is written and the decision closed first, as for its own');
  assert.match(step.slice(outside), /Report `completed`/);
});

test('adjudicating: an outside session\'s decision answered Need more info stays open, with no record and no new decision (Decision Card REQ-11)', () => {
  const step = part(ADJUDICATING, '### 2b.', '1. Re-read your sources.');
  assert.match(step, /or naming no option, is `Need more info`: no record is written/);
  assert.match(step, /`Put by outside session:` line, create no new open decision either/);
  assert.match(step, /`update-open-decision` with no `--close`, whose `--text` says that the answer was `Need more info` and that whoever asked will put the decision again/);
  assert.match(step, /The decision stays open\. Report `completed`, and skip the steps below/);
});

test('adjudicating: an own answer is never read as an option (Decision Card REQ-14)', () => {
  const step = part(ADJUDICATING, '### 1. Find the answer', '### 2a.');
  assert.match(step, /A comment that starts with `Own answer: ` is an \*\*own answer\*\*/);
  assert.match(step, /An own answer names no option, even when its text starts with a number/);
  assert.match(step, /and it is not `Need more info`, so 2a and 2b do not apply to it\. Record it by \[2c\]/);
});

test('adjudicating: an own answer is recorded as an added option, chosen, and closed (Decision Card REQ-14)', () => {
  const step = part(ADJUDICATING, '### 2c. An own answer: write the record', '## Handing Over the Replacement');
  assert.match(step, /one more option added after every row of the menu\. Its `number` is the next one after the menu's last row, its `whatHappens` is the own answer's text verbatim, its `example` is left out, and its `cost` is `Not stated: the owner's own answer`/);
  assert.match(step, /`chosen`: the added option's number\. `menuPick` stays the number in the menu's `My pick` line/);
  assert.match(step, /`reason`: `no reason given`/);
  assert.match(step, /read it back and close the open decision as in 2a/);
  assert.match(step, /its description quotes the own answer verbatim after the replacement text/);
  assert.match(step, /You MUST NOT change the own answer's text, in the record or in that quotation, and MUST NOT match it to a similar option/);
});
