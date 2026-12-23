"""
Core's recognition of comment-thread blocks and of a waiting thread —
Automatic Collaboration REQ-02 condition 3 (Comment-Thread Skill REQ-03,
REQ-04).

The comment-threads module is TypeScript and Core does not run it, so the
rules are written again here, line for line from the module's parser: a
block opens at a line that is exactly ``<!--`` (leading whitespace allowed),
closes at the first later line that, with the opener's indent removed, is
exactly ``-->``, and is a thread only if every line is indented as the opener
and its directives and messages parse. A document with CRLF line ends holds
no block, because no line is then exactly ``<!--``. The agreement is checked
on the skill's fixtures F1 to F8 against results the module's oracle
produced (``tests/fixtures/automatic_collaboration/``), and the module's
conformance folder fails when those files are not what the oracle produces.

Whitespace is JavaScript's, written out: Python's ``\\s`` and ``strip`` take
characters JavaScript's do not.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from workitems import registry

_WS = ' \t\n\v\f\r   -     　﻿'
_OPEN = re.compile(rf'([{_WS}]*)<!--')
# JavaScript's `.` excludes four line terminators; Python's only `\n`.
_HEADER = re.compile(r'\[([^|\]]+) \| ([^\n\r  ]+?)\]')


_TRIM = re.compile(rf'^[{_WS}]+|[{_WS}]+$')


def _trim(text: str) -> str:
    return _TRIM.sub('', text)


@dataclass(frozen=True)
class Thread:
    id: str
    ordinal: int  # which block carrying this id, in document order
    status: str   # 'open' or 'resolved'
    authors: tuple[str, ...]  # every message's author, in order

    @property
    def last_author(self) -> str | None:
        return self.authors[-1] if self.authors else None


def _dedent(line: str, indent: str) -> str | None:
    if indent == '' or line == '':
        return line
    return line[len(indent):] if line.startswith(indent) else None


def _parse_block(block: list[str], indent: str) -> tuple[str, str, tuple[str, ...]] | None:
    lines = []
    for line in block[1:-1]:
        dedented = _dedent(line, indent)
        if dedented is None:
            return None
        lines.append(dedented)
    thread_id = status = None
    index = 0
    while index < len(lines):
        line = lines[index]
        if _HEADER.fullmatch(line):
            break
        if line.startswith('@thread '):
            thread_id = _trim(line[len('@thread '):])
        elif line.startswith('@status '):
            candidate = _trim(line[len('@status '):])
            if candidate not in ('open', 'resolved'):
                return None
            status = candidate
        elif line.startswith('@'):
            pass  # an unknown directive is ignored, as the module does
        elif _trim(line) != '':
            return None
        index += 1
    if not thread_id or status is None:
        return None
    authors = []
    for line in lines[index:]:
        match = _HEADER.fullmatch(line)
        if match:
            authors.append(match.group(1))
    return thread_id, status, tuple(authors)


def parse_threads(doc: str) -> list[Thread]:
    """Every thread block in the document, in order."""
    lines = doc.split('\n')
    threads: list[Thread] = []
    ordinals: dict[str, int] = {}
    i = 0
    while i < len(lines):
        opener = _OPEN.fullmatch(lines[i])
        if opener is None:
            i += 1
            continue
        indent = opener.group(1)
        closing = next((j for j in range(i + 1, len(lines)) if _dedent(lines[j], indent) == '-->'), -1)
        if closing == -1:
            i += 1
            continue
        parsed = _parse_block(lines[i:closing + 1], indent)
        if parsed is not None:
            thread_id, status, authors = parsed
            ordinal = ordinals.get(thread_id, 0)
            ordinals[thread_id] = ordinal + 1
            threads.append(Thread(thread_id, ordinal, status, authors))
        i = closing + 1
    return threads


def is_agent_author(author: str) -> bool:
    """``<agentId>:<sessionId>`` with ``agentId`` provided by an installed module; any
    other author is a person (Automatic Collaboration §1)."""
    agent_id, colon, session_id = author.partition(':')
    return bool(colon and agent_id and session_id and registry.get_agent(agent_id))


def is_waiting(thread: Thread) -> bool:
    """An open thread whose last message is from a person. A thread with no
    message is not waiting."""
    last = thread.last_author
    return thread.status == 'open' and last is not None and not is_agent_author(last)


def has_waiting_thread(doc: str) -> bool:
    return any(is_waiting(t) for t in parse_threads(doc))
