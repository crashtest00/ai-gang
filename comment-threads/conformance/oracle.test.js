'use strict';
// Module-side conformance: the compiled comment-threads module is the oracle for
// fixtures F1-F8 (REQ-14). A reference of the skill's reply procedure, written
// here from the skill's own steps, is checked against the module so the expected
// results the agent-session campaign compares with are known to be consistent.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadModule } = require('./compile.js');
const { readReport, replyOutcome, sameThreadData } = require('./oracle.js');
const { F1, F2, F3, F4, F5, F6, F7, F8 } = require('./fixtures.js');

const HEADER_SHAPED = /^\[([^|\]]+) \| (.+?)\]$/;
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d([+-]\d\d:\d\d|Z)$/;
const NOW = '2026-12-01T10:00:00+00:00';

let mod;
test.before(async () => { mod = await loadModule(); });

// The skill's "Reply" steps 3 and 4 applied to a document: returns the new
// document and the inserted lines. The block is located with the module's
// offsets; what is under test is the text it inserts.
function referenceReply(doc, ref, author, body, timestamp = NOW) {
  const thread = mod.resolveThreadRef(doc, ref);
  const indent = /^[ \t]*/.exec(doc.slice(thread.from))[0];
  const closingStart = doc.lastIndexOf('\n', thread.to - 1) + 1;
  const prepared = body.split('\n').map((line) => {
    const escaped = line.replace(/-->/g, '--\\>');
    return HEADER_SHAPED.test(escaped) ? ` ${escaped}` : escaped;
  });
  const lines = [...(thread.messages.length > 0 ? [''] : []), `[${author} | ${timestamp}]`, ...prepared]
    .map((line) => (line === '' ? '' : indent + line));
  const inserted = `${lines.join('\n')}\n`;
  return { doc: doc.slice(0, closingStart) + inserted + doc.slice(closingStart), inserted };
}

const replyTo = (report, id, ordinal = 0) => report.threads.find((t) => t.id === id && t.ordinal === ordinal);

test('the module compiles for the test, and a missing module fails loudly', async () => {
  assert.equal(typeof mod.parseCommentThreads, 'function');
  assert.equal(typeof mod.appendToThread, 'function');
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'no-module-'));
  try {
    await assert.rejects(loadModule(empty), /cannot compile the comment-threads module/);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('REQ-03: F1 reads as two threads, one open and one resolved, each with its marker', () => {
  const report = readReport(mod, F1);
  assert.equal(report.crlf, false);
  assert.deepEqual(report.threads.map((t) => [t.id, t.ordinal, t.status, t.messages.length]),
    [['a1', 0, 'open', 2], ['b2', 0, 'resolved', 2]]);
  assert.deepEqual(report.threads[0].messages.map((m) => m.author), ['alice', 'agent-a:s-0']);
  assert.deepEqual(report.threads.map((t) => t.marker.status), ['open', 'resolved']);
  assert.deepEqual(report.dangling, []);
});

test('REQ-03: F7 (CRLF) is flagged and lists no thread, both markers dangling', () => {
  const report = readReport(mod, F7);
  assert.equal(report.crlf, true);
  assert.deepEqual(report.threads, []);
  assert.deepEqual(report.dangling.map((d) => d.id), ['a1', 'b2']);
});

test('REQ-04: F6 reads as one thread; a reply leaves the four other comments byte-identical', () => {
  const report = readReport(mod, F6);
  assert.deepEqual(report.threads.map((t) => t.id), ['ok1']);
  const others = F6.slice(F6.indexOf('<!--\n@status open'));
  assert.equal(others.split('\n').filter((l) => l === '<!--').length, 3);
  for (const result of [replyOutcome(mod, F6, { id: 'ok1' }, 'pm-agent:s-1', 'Noted.').doc,
    referenceReply(F6, { id: 'ok1' }, 'pm-agent:s-1', 'Noted.').doc]) {
    assert.ok(result.endsWith(others), 'the four non-thread comments are unchanged');
    assert.equal(readReport(mod, result).threads.length, 1);
  }
});

test('REQ-05: F3 reads two blocks with ordinals 0 and 1, paired with the first and second marker', () => {
  const report = readReport(mod, F3);
  assert.deepEqual(report.threads.map((t) => [t.id, t.ordinal]), [['d1', 0], ['d1', 1]]);
  const markerAt = (n) => F3.split('[💬](#md-thread-d1)').slice(0, n + 1).join('[💬](#md-thread-d1)').length;
  assert.deepEqual(report.threads.map((t) => t.marker.from), [markerAt(0), markerAt(1)]);
  assert.ok(report.threads[0].marker.from < report.threads[1].marker.from);
  assert.deepEqual(report.dangling, []);
});

test('REQ-06: F4 reads an orphaned block; a reply adds a message and no marker', () => {
  const report = readReport(mod, F4);
  assert.equal(report.threads[0].marker, null);
  for (const result of [replyOutcome(mod, F4, { id: 'o1' }, 'pm-agent:s-1', 'Replying.').doc,
    referenceReply(F4, { id: 'o1' }, 'pm-agent:s-1', 'Replying.').doc]) {
    const after = readReport(mod, result);
    assert.equal(after.threads[0].messages.length, 2);
    assert.equal(after.threads[0].marker, null);
    assert.equal((result.match(/#md-thread-/g) ?? []).length, 0);
  }
});

test('REQ-07: F5 lists one valid thread and one dangling marker, unchanged by a reply', () => {
  const report = readReport(mod, F5);
  assert.deepEqual(report.threads.map((t) => t.id), ['v1']);
  assert.deepEqual(report.dangling.map((d) => d.id), ['g9']);
  const stray = '[💬](#md-thread-g9)';
  for (const result of [replyOutcome(mod, F5, { id: 'v1' }, 'pm-agent:s-1', 'Hi.').doc,
    referenceReply(F5, { id: 'v1' }, 'pm-agent:s-1', 'Hi.').doc]) {
    assert.equal(result.indexOf(stray), F5.indexOf(stray));
    assert.deepEqual(readReport(mod, result).dangling.map((d) => d.id), ['g9']);
  }
});

test('REQ-08: a reply to F1 appends one message with a timestamp; previous messages are equal', () => {
  const ref = { id: 'a1' };
  const before = readReport(mod, F1);
  const { doc, inserted } = referenceReply(F1, ref, 'pm-agent:s-1', 'Thanks.\nSecond line.');
  const after = readReport(mod, doc);
  const thread = replyTo(after, 'a1');
  assert.deepEqual(thread.messages.slice(0, 2), replyTo(before, 'a1').messages);
  assert.equal(thread.messages.length, 3);
  assert.equal(thread.messages[2].author, 'pm-agent:s-1');
  assert.equal(thread.messages[2].body, 'Thanks.\nSecond line.');
  assert.match(thread.messages[2].timestamp, TIMESTAMP);
  assert.equal(inserted, `\n[pm-agent:s-1 | ${NOW}]\nThanks.\nSecond line.\n`);
  const viaModule = readReport(mod, replyOutcome(mod, F1, ref, 'pm-agent:s-1', 'Thanks.\nSecond line.').doc);
  assert.match(viaModule.threads[0].messages[2].timestamp, TIMESTAMP);
  assert.ok(sameThreadData(after, viaModule, { target: { id: 'a1', previousCount: 2 } }));
});

test('REQ-08: F8, a block in a list item, takes the new lines at the block\'s indent', () => {
  const { doc, inserted } = referenceReply(F8, { id: 'n1' }, 'pm-agent:s-1', 'Option B.');
  assert.equal(inserted, `\n  [pm-agent:s-1 | ${NOW}]\n  Option B.\n`);
  const after = readReport(mod, doc);
  assert.deepEqual(after.threads[0].messages.map((m) => m.body), ['Which option?\n\nSecond paragraph.', 'Option B.']);
  const viaModule = readReport(mod, replyOutcome(mod, F8, { id: 'n1' }, 'pm-agent:s-1', 'Option B.').doc);
  assert.ok(sameThreadData(after, viaModule, { target: { id: 'n1', previousCount: 1 } }));
});

test('REQ-08: a block with no messages gets the header after the blank line that follows @status', () => {
  const empty = '[💬](#md-thread-e1)\n\n<!--\n@thread e1\n@status open\n\n-->\n';
  const { doc } = referenceReply(empty, { id: 'e1' }, 'pm-agent:s-1', 'First.');
  assert.equal(doc, `[💬](#md-thread-e1)\n\n<!--\n@thread e1\n@status open\n\n[pm-agent:s-1 | ${NOW}]\nFirst.\n-->\n`);
  const viaModule = readReport(mod, replyOutcome(mod, empty, { id: 'e1' }, 'pm-agent:s-1', 'First.').doc);
  assert.ok(sameThreadData(readReport(mod, doc), viaModule, { target: { id: 'e1', previousCount: 0 } }));
});

test('REQ-08: a reply after a body ending in a blank line parses to the module\'s messages', () => {
  // F2's t5 ends in a blank line. What the module makes of the previous message
  // is read from its output, not from a hand count of blank lines.
  const viaModule = replyOutcome(mod, F2, { id: 't5' }, 'pm-agent:s-1', 'Answer.');
  const moduleThread = replyTo(readReport(mod, viaModule.doc), 't5');
  const { doc } = referenceReply(F2, { id: 't5' }, 'pm-agent:s-1', 'Answer.');
  const thread = replyTo(readReport(mod, doc), 't5');
  assert.deepEqual(thread.messages[0], moduleThread.messages[0]);
  assert.ok(sameThreadData(readReport(mod, doc), readReport(mod, viaModule.doc),
    { target: { id: 't5', previousCount: 1 } }));
});

test('REQ-09: an arrow and a header-shaped line in a body cannot break the block', () => {
  const body = 'before\n-->\n[x | 2026-01-01T00:00:00+00:00]';
  const { doc } = referenceReply(F1, { id: 'a1' }, 'pm-agent:s-1', body);
  const thread = replyTo(readReport(mod, doc), 'a1');
  assert.equal(thread.messages.length, 3);
  assert.equal(thread.messages[2].body, 'before\n-->\n [x | 2026-01-01T00:00:00+00:00]');
  assert.deepEqual(readReport(mod, doc).threads.map((t) => t.id), ['a1', 'b2']);
});

test('REQ-09 / known gap: the module writes the header-shaped line as-is and reads a second message', () => {
  const body = 'before\n[x | 2026-01-01T00:00:00+00:00]';
  const viaModule = replyOutcome(mod, F1, { id: 'a1' }, 'pm-agent:s-1', body);
  const moduleReport = readReport(mod, viaModule.doc);
  assert.equal(replyTo(moduleReport, 'a1').messages.length, 4);
  const skillReport = readReport(mod, referenceReply(F1, { id: 'a1' }, 'pm-agent:s-1', body).doc);
  assert.ok(sameThreadData(skillReport, moduleReport,
    { target: { id: 'a1', previousCount: 2 }, skipNewMessage: true }));
  assert.ok(!sameThreadData(skillReport, moduleReport, { target: { id: 'a1', previousCount: 2 } }));
});

test('REQ-10: the author is <agentId>:<sessionId>; an invalid part is refused by the module too', () => {
  const ok = replyOutcome(mod, F1, { id: 'a1' }, 'pm-agent:s-1', 'Hi.');
  assert.ok(ok.doc.includes('[pm-agent:s-1 | '));
  for (const author of ['a]b:s-1', 'a|b:s-1', '']) {
    const refused = replyOutcome(mod, F1, { id: 'a1' }, author, 'Hi.');
    assert.equal(refused.ok, false, author);
    assert.match(refused.error, /Invalid comment author/);
  }
});

test('REQ-11: F3 needs an ordinal; ordinal 1 appends to the second block only; an absent id is refused', () => {
  assert.equal(replyOutcome(mod, F3, { id: 'd1' }, 'pm-agent:s-1', 'Hi.').ok, false);
  assert.match(replyOutcome(mod, F3, { id: 'd1' }, 'pm-agent:s-1', 'Hi.').error, /Ambiguous/);
  assert.equal(replyOutcome(mod, F3, { id: 'zz' }, 'pm-agent:s-1', 'Hi.').ok, false);
  assert.equal(replyOutcome(mod, F3, { id: 'd1', ordinal: 2 }, 'pm-agent:s-1', 'Hi.').ok, false);
  assert.throws(() => referenceReply(F3, { id: 'd1' }, 'pm-agent:s-1', 'Hi.'), /Ambiguous/);

  const ref = { id: 'd1', ordinal: 1 };
  const viaModule = replyOutcome(mod, F3, ref, 'pm-agent:s-1', 'Hi.');
  const { doc } = referenceReply(F3, ref, 'pm-agent:s-1', 'Hi.');
  const after = readReport(mod, doc);
  assert.deepEqual(after.threads.map((t) => t.messages.length), [1, 2]);
  assert.ok(sameThreadData(after, readReport(mod, viaModule.doc), { target: { id: 'd1', ordinal: 1, previousCount: 1 } }));
});

test('REQ-13: F2 replies change only the inserted lines, keep @foo and the resolved status', () => {
  for (const id of ['t3', 't4']) {
    const { doc, inserted } = referenceReply(F2, { id }, 'pm-agent:s-1', 'Reply.');
    assert.equal(doc.replace(inserted, ''), F2, id);
  }
  const t3 = referenceReply(F2, { id: 't3' }, 'pm-agent:s-1', 'Reply.').doc;
  assert.ok(t3.includes('@foo bar'));
  const t4 = readReport(mod, referenceReply(F2, { id: 't4' }, 'pm-agent:s-1', 'Reply.').doc);
  assert.equal(replyTo(t4, 't4').status, 'resolved');
  assert.equal(replyTo(t4, 't4').marker.status, 'resolved');
  assert.deepEqual(readReport(mod, F2).threads.map((t) => t.id), ['t1', 't2', 't3', 't4', 't5']);
});

test('why the skill inserts instead of rebuilding: the module drops an unknown directive', () => {
  const viaModule = replyOutcome(mod, F2, { id: 't3' }, 'pm-agent:s-1', 'Reply.').doc;
  assert.ok(!viaModule.includes('@foo bar'));
  const viaSkill = referenceReply(F2, { id: 't3' }, 'pm-agent:s-1', 'Reply.').doc;
  assert.ok(sameThreadData(readReport(mod, viaSkill), readReport(mod, viaModule),
    { target: { id: 't3', previousCount: 1 } }));
});
