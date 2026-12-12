"""What a document's lines cite and name (Specification Semantics REQ-04,
REQ-05): raw candidates, before any is resolved against other documents.

A *citation* has one of four forms, found in a line outside a fenced code
block, in this order (a token one form takes is not read again by the next):

    link        ``[text](target.md#anchor) REQ-02, REQ-03``: the link, with
                the anchor (anchor form) and the identifiers that follow it
                (link-ids form); one candidate per link
    qualified   ``FEATURE-X#REQ-03``; a backtick ends the token
    bare        ``REQ-03``

A *path* is a token the profile's repository-path pattern matches, outside a
link's target. Both belong to the entity ``Structure.owner`` gives the line.
The defining token of a heading or item is neither a citation nor a path.
"""

from __future__ import annotations

import re
from urllib.parse import unquote

from .structure import Patterns, Structure

_LINK = re.compile(r'(?<!!)\[(?P<text>[^\]]*)\]\(\s*<?(?P<target>[^)\s>]+)>?(?:\s+(?:"[^"]*"|\'[^\']*\'))?\s*\)')
_SCHEME = re.compile(r'^[A-Za-z][A-Za-z0-9+.-]*:')
_SECTION = r'§\d+(?:\.\d+)*'


class Candidates:
    """The citations and paths a document's lines hold. ``citations`` is a
    list of (line, owner, record); ``paths`` a list of (line, owner, path)."""

    def __init__(self):
        self.citations: list[tuple[int, int | None, dict]] = []
        self.paths: list[tuple[int, int | None, str]] = []


def _blank(text: str, start: int, end: int) -> str:
    return text[:start] + ' ' * (end - start) + text[end:]


def scan(structure: Structure, patterns: Patterns, path_pattern: str | None, forms: frozenset) -> Candidates:
    out = Candidates()
    local = f'(?:{patterns.local.pattern})' if patterns.local is not None else None
    identifier = f'(?:{local}|{_SECTION})' if local and patterns.sign else local
    qualified = re.compile(rf'(?<![\w.#§-])(?P<document>[A-Za-z0-9](?:[\w.-]*\w)?)#(?P<local>{identifier})(?![\w-])') \
        if identifier else None
    id_list = re.compile(rf'[ \t]*(?P<ids>{identifier}(?:[ \t]*(?:,|;|/|&|\band\b|\bor\b)[ \t]*{identifier})*)(?![\w-])') \
        if identifier else None
    one_id = re.compile(identifier) if identifier else None
    bare = re.compile(rf'(?<![\w#§-])(?P<local>{local})(?![\w])(?!-\w)') if local else None
    paths = re.compile(path_pattern) if path_pattern else None
    for number, owner in structure.owner.items():
        line = structure.lines[number - 1].rstrip('\r')
        scan_text = line
        if number in structure.defining:
            scan_text = _blank(scan_text, *structure.defining[number])
        path_text = scan_text
        links = _LINK.finditer(line) if forms & {'link-ids', 'anchor'} else ()
        for found in list(links):
            target = unquote(found.group('target'))
            path_text = _blank(path_text, found.start('target'), found.end('target'))
            if _SCHEME.match(target):
                continue
            href, _, fragment = target.partition('#')
            href = href.partition('?')[0]
            if href and '.' not in href.rsplit('/', 1)[-1] and not fragment:
                continue
            ids = []
            if id_list is not None and 'link-ids' in forms:
                following = id_list.match(scan_text, found.end())
                if following:
                    ids = [m.group(0) for m in one_id.finditer(following.group('ids'))]
                    scan_text = _blank(scan_text, following.start('ids'), following.end('ids'))
            record = {'form': 'link', 'href': href, 'locals': ids}
            if fragment and 'anchor' in forms:
                record['fragment'] = fragment
            out.citations.append((number, owner, record))
            scan_text = _blank(scan_text, found.start('target'), found.end('target'))
        if qualified is not None and 'qualified' in forms:
            for found in list(qualified.finditer(scan_text)):
                out.citations.append((number, owner, {'form': 'qualified', 'document': found.group('document'),
                                                      'local': found.group('local')}))
            scan_text = qualified.sub(lambda m: ' ' * len(m.group(0)), scan_text)
        if bare is not None and 'bare' in forms:
            for found in bare.finditer(scan_text):
                out.citations.append((number, owner, {'form': 'bare', 'local': found.group('local')}))
        if paths is not None:
            for found in paths.finditer(path_text):
                out.paths.append((number, owner, found.group(0)))
    return out
