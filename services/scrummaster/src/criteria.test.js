'use strict';

// Pull Request Verification REQ-02.
const test = require('node:test');
const assert = require('node:assert/strict');
const { criteriaOf } = require('./criteria');

const subtask = description => ({ type: 'subtask', description });

test('REQ-02: a story gives its acceptance criteria field, unchanged', () => {
  const text = '1. It works  \n\n2. `a` | b\n';
  assert.equal(criteriaOf({ type: 'story', description: '## Acceptance Criteria\nother', storyDetail: { acceptance_criteria: text } }), text);
});

test('REQ-02: a story with an empty field has no criteria, whatever its description holds', () => {
  assert.equal(criteriaOf({ type: 'story', description: '## Acceptance Criteria\n1. x', storyDetail: { acceptance_criteria: ' ' } }), null);
  assert.equal(criteriaOf({ type: 'story', description: '## Acceptance Criteria\n1. x' }), null);
});

test('REQ-02: a new subtask gives the section of its description to the end, as exact text', () => {
  assert.equal(criteriaOf(subtask('Do it.\n\n## Acceptance Criteria\n\n1. One\n   two\n\n### Detail\n- three\n')), '1. One\n   two\n\n### Detail\n- three');
});

test('REQ-02: the section of a subtask ends at the next heading of level 1 or 2', () => {
  assert.equal(criteriaOf(subtask('## Acceptance Criteria\n1. One\n\n## Notes\nno')), '1. One');
  assert.equal(criteriaOf(subtask('## Acceptance Criteria\r\n1. One\r\n# Notes\r\nno')), '1. One');
});

test('REQ-02: a comment line inside a code fence does not end the section', () => {
  const section = '1. This prints 3:\n```sh\n# count\nwc -l\n```\n2. Two';
  assert.equal(criteriaOf(subtask(`## Acceptance Criteria\n${section}\n## Next\nno`)), section);
});

test('REQ-02: an old subtask with no section, and one whose section is empty, have none', () => {
  for (const text of ['Just do it. Acceptance Criteria: works', '', null, '### Acceptance Criteria\n1. x', '## Acceptance Criteria\n\n## Notes\nx']) {
    assert.equal(criteriaOf(subtask(text)), null);
  }
});
