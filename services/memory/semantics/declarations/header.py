"""Reading a document's header declarations from its extracted text
(Document Declarations REQ-01, REQ-02).

The text is V6's extraction of the file (never the stored bytes). A
document declares its identifier and target version in the first
table before the first level-two heading (its header table, one ``| Field | Value |`` row per
field), and its title in the profile's chosen place: a header field, or the
first level-one heading outside a fenced code block. The profile names the
fields (``recognition.py``); this module interprets those declarations and
knows no field name of its own.

A field the document does not declare, or declares with an empty value, is
absent from the result: nothing is defaulted or inferred (REQ-02). Lines are
1-based over the text split on ``\\n``, the unit V6 gives a library file
(Corpus Indexing REQ-02).
"""

from __future__ import annotations

import re
from dataclasses import dataclass

_FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
_HEADING = re.compile(r'^ {0,3}#(?!#)[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$')
_LEVEL_TWO = re.compile(r'^ {0,3}##(?!#)[ \t]')
_SEPARATOR = re.compile(r'^:?-+:?$')
_CELL_SPLIT = re.compile(r'(?<!\\)\|')


@dataclass(frozen=True)
class Declared:
    value: str
    line: int


@dataclass(frozen=True)
class Header:
    """What a document declares: the header table's fields by name, and the
    first level-one heading."""
    fields: dict[str, Declared]
    heading: Declared | None


def _unwrap(cell: str) -> str:
    """A value cell's text, trimmed, with one enclosing code span removed
    (emphasis marks are not removed)."""
    cell = cell.replace('\\|', '|').strip()
    if len(cell) > 2 and cell.startswith('`') and cell.endswith('`'):
        return cell[1:-1].strip()
    return cell


def _cells(line: str) -> list[str]:
    body = line.strip()
    body = body[1:] if body.startswith('|') else body
    body = body[:-1] if body.endswith('|') and not body.endswith('\\|') else body
    return [c.strip() for c in _CELL_SPLIT.split(body)]


def read(text: str) -> Header:
    fields: dict[str, Declared] = {}
    heading = None
    fence = None
    table_state = 'before'   # before the first table, in it, after it
    for number, raw in enumerate(text.split('\n'), start=1):
        line = raw.rstrip('\r')
        opening = _FENCE.match(line)
        if fence is not None:
            if opening and opening.group(1)[0] == fence[0] and len(opening.group(1)) >= len(fence) \
                    and not line.strip(' `~'):
                fence = None
            continue
        if opening:
            fence = opening.group(1)
            if table_state == 'in':
                table_state = 'after'
            continue
        if heading is None:
            match = _HEADING.match(line)
            if match and match.group(1):
                heading = Declared(match.group(1).strip(), number)
        if _LEVEL_TWO.match(line):
            table_state = 'after'      # the header is the table before the first ##
        if line.lstrip().startswith('|'):
            if table_state == 'after':
                continue
            table_state = 'in'
            cells = _cells(line)
            if len(cells) < 2 or all(_SEPARATOR.match(c) for c in cells if c):
                continue
            name, value = cells[0].replace('\\|', '|').strip(), _unwrap(cells[1])
            if name and value and name not in fields:
                fields[name] = Declared(value, number)
        elif table_state == 'in':
            table_state = 'after'
    return Header(fields, heading)
