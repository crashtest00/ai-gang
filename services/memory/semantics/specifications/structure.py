"""A document's structure, read from its extracted Markdown: the entities it
defines, the owner of each line, and the headings' anchors (Specification
Semantics REQ-01, REQ-02).

The rules, as AI Gang's own tool proved them and the build brief states them
(I-99 to I-106):

- Nothing inside a fenced code block is a section, an item, a citation or a
  path.
- A section is an ATX heading, an item a list item led by a bold identifier.
  Either is an *entity* only when it defines a local identifier: a leading
  token the profile's patterns match in full (``REQ-04``), or a numbered
  heading's section number with the profile's sign (``§7.1``; the trailing
  period of ``1.`` is dropped). The identifier defines only when it stands
  alone before the title's separator (``—``, ``–``, ``:`` or `` - ``; inside
  a bold item, also ``.`` followed by text). ``REQ-17 and REQ-18 — x``,
  ``REQ-19/REQ-20``, ``SR-20's`` and ``**AC-02 (SUCCESS-02):**`` mention
  identifiers and define none.
- An entity's parent is the nearest enclosing section that defines an
  identifier, or the document; an item's parent is never another item.
- A line belongs to the innermost identified entity that contains it: an
  identified item for as long as the list item lasts, else the nearest
  identified section, else the document.
- A heading's anchor is GitHub's; a repeated anchor gains ``-1``, ``-2``.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

_FENCE = re.compile(r'^[ \t]*(`{3,}|~{3,})(.*)$')
_HEADING = re.compile(r'^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$')
_ITEM = re.compile(r'^(?P<indent>[ \t]*)(?:[-*+]|\d+[.)])[ \t]+\*\*(?P<body>.+?)\*\*(?P<rest>.*)$')
_MARKER = re.compile(r'^(?P<indent>[ \t]*)(?:[-*+]|\d+[.)])(?:[ \t]|$)')
_NUMBER = re.compile(r'^(\d+(?:\.\d+)*)\.?(?=[ \t]|$)')
_SEPARATOR = re.compile(r'^[ \t]*(?:—|–|:)|^[ \t]+-[ \t]')
_LINK = re.compile(r'\[([^\]]*)\]\([^)]*\)')


@dataclass(frozen=True)
class Entity:
    kind: str                  # 'section' or 'item'
    local: str                 # REQ-04, §7.1
    title: str
    line: int
    parent: int | None         # index of the parent entity in Structure.entities; None: the document


@dataclass
class Structure:
    """What one document's text defines. ``owner[n]`` is the entity a line
    belongs to (an index into ``entities``), None for the document; a line
    inside a fenced code block is absent."""
    entities: list[Entity] = field(default_factory=list)
    owner: dict[int, int | None] = field(default_factory=dict)
    anchors: list[tuple[int, str, int | None]] = field(default_factory=list)   # (line, anchor, entity index)
    lines: list[str] = field(default_factory=list)
    defining: dict[int, tuple[int, int]] = field(default_factory=dict)         # line -> span of the defining token


def anchor(title: str) -> str:
    """GitHub's anchor for a heading's text, before the repeat suffix."""
    title = _LINK.sub(lambda m: m.group(1), title).strip().lower()
    return re.sub(r'[^\w\- ]', '', title).replace(' ', '-')


class Patterns:
    """The profile's identifier patterns, compiled once."""

    def __init__(self, local_patterns, section_sign):
        self.local = re.compile('|'.join(f'(?:{p})' for p in local_patterns)) if local_patterns else None
        self.sign = section_sign

    def leading(self, text: str):
        """The local identifier ``text`` starts with, and its length, or None."""
        if self.local is not None:
            found = self.local.match(text)
            if found and found.end() > 0:
                return found.group(0), found.end()
        return None

    def section_number(self, text: str):
        if self.sign:
            found = _NUMBER.match(text)
            if found:
                return self.sign + found.group(1), found.end()
        return None


def _stands_alone_in_heading(after: str) -> bool:
    return not after.strip() or bool(_SEPARATOR.match(after))


def _title(after: str) -> str:
    after = after.strip()
    for sep in ('—', '–', ':', '-', '.'):
        if after.startswith(sep):
            return after[len(sep):].strip()
    return after


def _heading_definition(text: str, patterns: Patterns):
    """(local identifier, title, span) a heading's text defines, or None."""
    number = patterns.section_number(text)
    if number:
        local, end = number
        return local, _title(text[end:]), (0, end)
    leading = patterns.leading(text)
    if leading:
        local, end = leading
        if _stands_alone_in_heading(text[end:]):
            return local, _title(text[end:]), (0, end)
    return None


def _item_definition(body: str, rest: str, patterns: Patterns, offset: int):
    """(local identifier, title, span) a bold list item defines, or None.
    ``offset`` is where ``body`` starts in the line."""
    leading = patterns.leading(body)
    if not leading:
        return None
    local, end = leading
    inside, after = body[end:], rest
    if inside:
        alone = bool(_SEPARATOR.match(inside)) or (inside.startswith('.') and bool((inside[1:] + after).strip()))
    else:
        alone = not after.strip() or bool(_SEPARATOR.match(after))
    if not alone:
        return None
    return local, _title(inside + after), (offset, offset + end)


def parse(text: str, patterns: Patterns) -> Structure:
    result = Structure(lines=text.split('\n'))
    fence = None
    sections: list[tuple[int, int | None]] = []     # (heading level, entity index)
    items: list[tuple[int, int]] = []               # (indent, entity index)
    seen: dict[str, int] = {}
    blank_before = False

    def current_section() -> int | None:
        for _, index in reversed(sections):
            if index is not None:
                return index
        return None

    def add(kind, local, title, line, parent) -> int:
        result.entities.append(Entity(kind, local, title, line, parent))
        return len(result.entities) - 1

    for number, raw in enumerate(result.lines, start=1):
        line = raw.rstrip('\r')
        opening = _FENCE.match(line)
        if fence is not None:
            if opening and opening.group(1)[0] == fence[0] and len(opening.group(1)) >= len(fence) \
                    and not opening.group(2).strip():
                fence = None
            continue
        if opening:
            fence = opening.group(1)
            items.clear()
            continue
        if not line.strip():
            blank_before = True
            continue
        indent = len(line) - len(line.lstrip(' \t'))
        heading = _HEADING.match(line)
        if heading and heading.group(2):
            level, title_text = len(heading.group(1)), heading.group(2)
            while sections and sections[-1][0] >= level:
                sections.pop()
            items.clear()
            digest = anchor(title_text)
            count = seen.get(digest, 0)
            seen[digest] = count + 1
            definition = _heading_definition(title_text, patterns)
            index = None
            if definition:
                local, title, span = definition
                index = add('section', local, title, number, current_section())
                start = line.index(title_text)
                result.defining[number] = (start + span[0], start + span[1])
            result.anchors.append((number, digest if not count else f'{digest}-{count}', index))
            sections.append((level, index))
            result.owner[number] = index if index is not None else current_section()
            blank_before = False
            continue
        marker = _MARKER.match(line)
        if marker:
            while items and items[-1][0] >= indent:
                items.pop()
        elif blank_before:
            while items and items[-1][0] >= indent:
                items.pop()
        blank_before = False
        found = _ITEM.match(line)
        if found:
            definition = _item_definition(found.group('body'), found.group('rest'), patterns, found.start('body'))
            if definition:
                local, title, span = definition
                index = add('item', local, title, number, current_section())
                items.append((indent, index))
                result.defining[number] = span
                result.owner[number] = index
                continue
        result.owner[number] = items[-1][1] if items else current_section()
    return result
