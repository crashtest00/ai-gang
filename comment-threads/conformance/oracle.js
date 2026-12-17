'use strict';
// The module-side oracle. It runs a document through the compiled comment-threads
// module and reduces the result to the data REQ-14 compares: ids, ordinals,
// statuses, messages, marker pairing and dangling markers. A report produced the
// same way from an agent session's output is compared with `sameThreadData`.

function readReport(mod, doc) {
  const ordinals = new Map();
  const threads = mod.parseCommentThreads(doc).map((thread) => {
    const ordinal = ordinals.get(thread.id) ?? 0;
    ordinals.set(thread.id, ordinal + 1);
    return {
      id: thread.id,
      ordinal,
      status: thread.status,
      messages: thread.messages.map(({ author, timestamp, body }) => ({ author, timestamp, body })),
      marker: thread.markers.length === 0
        ? null
        : { from: thread.markers[0].from, status: thread.markers[0].status },
    };
  });
  const dangling = [];
  for (const [id, markers] of mod.danglingMarkers(doc)) {
    for (const marker of markers) dangling.push({ id, from: marker.from, status: marker.status });
  }
  dangling.sort((a, b) => a.from - b.from);
  return { crlf: doc.includes('\r\n'), threads, dangling };
}

// The module's own outcome for a reply: the new document, or the thrown message.
function replyOutcome(mod, doc, ref, author, body) {
  try {
    return { ok: true, doc: mod.appendToThread(doc, ref, author, body) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

const withoutTimestamp = (message) => ({ author: message.author, body: message.body });

// REQ-14: after a reply, ids, statuses and messages equal the module's, except
// the new message's timestamp. `target` names the replied-to thread and how many
// messages it had before: { id, ordinal, previousCount }. `skipNewMessage` is the
// header-lookalike case, where the module ends the new message at the lookalike
// line, so only the messages before the new one are compared (the new one is
// REQ-09's to check). Marker offsets are not compared: they move with the
// inserted lines.
function sameThreadData(left, right, { target, skipNewMessage = false } = {}) {
  const shape = (report) => report.threads.map((thread) => {
    const isTarget = target !== undefined
      && thread.id === target.id && thread.ordinal === (target.ordinal ?? 0);
    let messages = thread.messages;
    if (isTarget) {
      messages = skipNewMessage
        ? messages.slice(0, target.previousCount)
        : messages.map((message, at) => (at === target.previousCount ? withoutTimestamp(message) : message));
    }
    return {
      id: thread.id,
      ordinal: thread.ordinal,
      status: thread.status,
      hasMarker: thread.marker !== null,
      messages,
    };
  });
  return JSON.stringify(shape(left)) === JSON.stringify(shape(right));
}

module.exports = { readReport, replyOutcome, sameThreadData };
