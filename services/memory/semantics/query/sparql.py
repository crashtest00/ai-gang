"""Reading a request's SPARQL text without running it.

The endpoint must refuse three things before a query runs, because running
them is already the harm: an update (REQ-02), a ``SERVICE`` clause, which
Oxigraph evaluates by sending the pattern and its bindings to the named
endpoint over HTTP (REQ-10; build brief I-112), and a query that names its
own dataset (REQ-04). Each is a SPARQL keyword, so ``keywords`` lists the
keywords a text holds as SPARQL reads them: the text with its comments,
string literals, IRIs, variables, blank node labels, prefixed names and
language tags taken out, so ``"service"``, ``<urn:x:service>``,
``?service``, ``ex:service`` and ``# SERVICE`` are not keywords, and
``SeRvIcE``, ``SERVICE<…>`` and ``.SERVICE`` are.

Only a text SPARQL accepts can run, so the scan need only agree with SPARQL
on valid text; on any other text Oxigraph refuses the query before it
evaluates anything. The scan errs towards finding a keyword: SPARQL's
``\\u`` escapes are read both escaped and unescaped.
"""

from __future__ import annotations

import re

# Taken out of the text before keywords are read, in this order at each
# position (one scan, left to right, so a ``#`` in a string or an IRI is not
# a comment and a quote in a comment is not a string).
_OPAQUE = re.compile(r'''
      """(?:[^"\\]|\\.|"(?!""))*"""              # long strings
    | \'\'\'(?:[^'\\]|\\.|'(?!''))*\'\'\'
    | "(?:[^"\\\n\r]|\\.)*"                       # strings
    | '(?:[^'\\\n\r]|\\.)*'
    | <[^<>"{}|^`\\\x00-\x20]*>                   # IRIs
    | \#[^\n\r]*                                  # comments
    | [?$][\w·̀-ͯ‿-⁀]+   # variables
    | _:[\w.\-·]*                            # blank node labels
    | @[A-Za-z]+(?:-[A-Za-z0-9]+)*                # language tags
    | (?:[^\W\d][\w.\-]*)?:(?:[\w.\-:%]|\\[_~.\-!$&'()*+,;=/?\#@%])*   # prefixed names
''', re.VERBOSE)

_WORD = re.compile(r'(?<![\w])[A-Za-z]+(?![\w])')
_UNICODE_ESCAPE = re.compile(r'\\u([0-9A-Fa-f]{4})|\\U([0-9A-Fa-f]{8})')

UPDATE_KEYWORDS = frozenset({'INSERT', 'DELETE', 'LOAD', 'CLEAR', 'DROP', 'CREATE', 'ADD', 'MOVE', 'COPY', 'WITH'})
PROLOGUE_KEYWORDS = frozenset({'BASE', 'PREFIX'})


def _unescaped(text: str) -> str:
    def one(match):
        try:
            return chr(int(match.group(1) or match.group(2), 16))
        except (ValueError, OverflowError):
            return match.group(0)
    return _UNICODE_ESCAPE.sub(one, text)


def _keywords(text: str) -> list[str]:
    return [m.group(0).upper() for m in _WORD.finditer(_OPAQUE.sub(' ', text))]


def keywords(text: str) -> list[str]:
    """The keywords ``text`` holds, upper-cased, in order: as written, then
    as written after SPARQL's ``\\u`` escapes are read."""
    found = _keywords(text)
    unescaped = _unescaped(text)
    if unescaped != text:
        found += _keywords(unescaped)
    return found


def is_update(text: str) -> bool:
    """The text's first keyword after its prologue is an update operation's."""
    for word in keywords(text):
        if word in PROLOGUE_KEYWORDS:
            continue
        return word in UPDATE_KEYWORDS
    return False


def names_service(text: str) -> bool:
    return 'SERVICE' in keywords(text)


def names_dataset(text: str) -> bool:
    """``FROM`` or ``FROM NAMED``: the query declares its own dataset."""
    return 'FROM' in keywords(text)
