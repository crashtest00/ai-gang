'use strict';

// Pull Request Verification REQ-02: the acceptance criteria of a work item.
// Exact text, copied and never written or repaired here.

const SECTION = /^##[ \t]+Acceptance Criteria[ \t]*#*[ \t]*$/;
const HEADING = /^#{1,2}(?:[ \t]|$)/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

// The section `## Acceptance Criteria` of a description, up to the next heading
// of level 1 or 2, or to the end. A `#` line inside a code fence is no heading.
function sectionOf(description) {
  const text = String(description || '');
  let start = null;
  let fence = null;
  let at = 0;
  for (const piece of text.split('\n')) {
    const line = piece.replace(/\r$/, '');
    const next = at + piece.length + 1;
    const mark = FENCE.exec(line);
    if (fence) {
      if (mark && mark[1].startsWith(fence) && line.trim() === mark[1]) fence = null;
    } else if (mark) {
      fence = mark[1];
    } else if (start !== null && HEADING.test(line)) {
      return text.slice(start, at);
    } else if (start === null && SECTION.test(line)) {
      start = next;
    }
    at = next;
  }
  return start === null ? '' : text.slice(start);
}

// The criteria of an item that Core gave in full, or null when it has none.
// Only the blank lines around a section are left out.
function criteriaOf(full) {
  if (full.type === 'story') {
    const field = (full.storyDetail && full.storyDetail.acceptance_criteria) || '';
    return field.trim() ? field : null;
  }
  const section = sectionOf(full.description).replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
  return section.trim() ? section : null;
}

module.exports = { criteriaOf };
