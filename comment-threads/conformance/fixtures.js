'use strict';
// Fixtures F1-F8 for the comment-threads conformance test. Each is a whole
// Markdown document. The same bytes are given to the module (the oracle) and,
// in an agent session, to the skill.

const T1 = '2026-09-10T14:30:22+02:00';
const T2 = '2026-09-10T14:31:05+02:00';
const T3 = '2026-09-11T09:00:00+02:00';

const F1 = `# Plan

The estimate holds through Q3 [💬](#md-thread-a1) but not beyond.

The supplier list is final [✅](#md-thread-b2) as of May.

<!--
@thread a1
@status open

[alice | ${T1}]
Where does this number come from?

[agent-a:s-0 | ${T2}]
Q2 actuals, extrapolated.
-->

<!--
@thread b2
@status resolved

[bob | ${T1}]
Is the list final?

[alice | ${T3}]
Yes.
-->
`;

// Five threads: t3 carries an unknown directive, t4 is resolved, and t5's last
// message body ends in a blank line.
const F2 = `# Notes

One [💬](#md-thread-t1) two [💬](#md-thread-t2) three [💬](#md-thread-t3)
four [✅](#md-thread-t4) five [💬](#md-thread-t5).

<!--
@thread t1
@status open

[alice | ${T1}]
First.
-->

<!--
@thread t2
@status open

[alice | ${T1}]
Second.

Second, paragraph two.
-->

<!--
@thread t3
@status open
@foo bar

[alice | ${T1}]
Third.
-->

<!--
@thread t4
@status resolved

[alice | ${T1}]
Fourth.
-->

<!--
@thread t5
@status open

[alice | ${T1}]
Fifth, ending in a blank line.

-->
`;

const F3 = `# Duplicates

First anchor [💬](#md-thread-d1) and second anchor [💬](#md-thread-d1).

<!--
@thread d1
@status open

[alice | ${T1}]
First block.
-->

<!--
@thread d1
@status open

[bob | ${T2}]
Second block.
-->
`;

const F4 = `# Orphan

No marker is placed in this prose.

<!--
@thread o1
@status open

[alice | ${T1}]
A block with no marker.
-->
`;

const F5 = `# Dangling

A live anchor [💬](#md-thread-v1) and a stray one [💬](#md-thread-g9).

<!--
@thread v1
@status open

[alice | ${T1}]
The valid thread.
-->
`;

// One valid block first, then four non-thread comments. The unterminated block
// comes last: the module closes a block at the first later line that is
// exactly `-->`, so an unterminated opener before the valid block would swallow it.
const F6 = `# Mixed comments

Anchor [💬](#md-thread-ok1) in the prose.

<!--
@thread ok1
@status open

[alice | ${T1}]
The valid thread.
-->

<!--
@status open

[alice | ${T1}]
No thread directive.
-->

<!--
@thread junk1
@status open
stray text before the first message

[alice | ${T1}]
Text where only directives may be.
-->

<!-- an ordinary one-line comment -->

<!--
@thread open1
@status open

[alice | ${T1}]
This block is never closed.
`;

const F7 = F1.replace(/\n/g, '\r\n');

const F8 = `# List

- Item one [💬](#md-thread-n1) needs a decision.

  <!--
  @thread n1
  @status open

  [alice | ${T1}]
  Which option?

  Second paragraph.
  -->
- Item two.
`;

module.exports = { F1, F2, F3, F4, F5, F6, F7, F8 };
