"""Which passages are copies of one statement (Evidence De-duplication
REQ-01, REQ-02).

Two passages are near-duplicates when at most ``MAX_CHANGED_WORDS`` words
must be inserted, deleted or replaced to turn the comparison text of one into
the other's. The comparison text drops only differences of form: speaker and
author labels, Markdown markers, wrapping, quotation marks, the case of
ordinary words and the last full stop. It is used for comparison and never
returned.

A word is enough to reverse a statement, so the threshold is 0. A change to it,
or to a step below, is accepted only when the labelled pairs of
``tests/fixtures/near_duplicates.json`` still separate. No model and no
embedding takes part: an embedding measures what a passage is about, and a
statement and its opposite are about the same thing.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Optional

from index.models import CLASS_COMMENT, CLASS_SESSION

MAX_CHANGED_WORDS = 0

# The labels index.sessions.render and index.render.comment write.
_SPEAKER = re.compile(r'(?:User|Assistant|Reasoning): ')
_AUTHOR = 'Comment by: '

_STRAIGHT_QUOTES = str.maketrans({'‘': "'", '’': "'", '“': '"', '”': '"'})
# A heading marker, or a list marker that no digit follows: "- 5" may be a
# number with its sign.
_BLOCK_MARKER = re.compile(r' {0,3}(?:#{1,6}\s+|[-*+] (?!\s*\d))')
# Pairs are taken from the left, on one line. A run of backquotes (a code
# fence) is not a pair's marker.
_EMPHASIS = (re.compile(r'(?<!`)`(?!`)([^`\n]+)(?<!`)`(?!`)'), re.compile(r'\*\*(.*?)\*\*'))
# What may follow an ordinary word. A mark that can be part of a name, as in
# "C#", is not here, so such a word keeps its case.
_TRAILING_PUNCTUATION = '.,;:!?…)]}"\''


def comparison_words(source_class: str, text: str, reference: dict) -> tuple:
    """The words of a passage's comparison text, in REQ-01's seven steps."""
    text = _without_label(source_class, text, reference)
    text = unicodedata.normalize('NFC', text).translate(_STRAIGHT_QUOTES)
    text = _without_block_markers(text)
    for pair in _EMPHASIS:
        text = pair.sub(_without_emphasis, text)
    text = text.rstrip().removesuffix('.')
    return tuple(map(_folded, text.split()))


def _without_label(source_class: str, text: str, reference: dict) -> str:
    if source_class == CLASS_SESSION:
        label = _SPEAKER.match(text)
        return text[label.end():] if label else text
    if source_class == CLASS_COMMENT:
        for field in reference.get('fields') or []:
            start, end = field['span']
            # The reference says that this is the author: a body may hold a
            # line that only looks like the label.
            if field['path'][-1] == 'author' and text[:start].endswith(_AUTHOR):
                return text[:start - len(_AUTHOR)] + text[end:].removeprefix('\n')
    return text


def _without_block_markers(text: str) -> str:
    lines, after_blank = [], True
    for line in text.split('\n'):
        lines.append(_BLOCK_MARKER.sub('', line, count=1) if after_blank and _BLOCK_MARKER.match(line) else line)
        after_blank = not line.strip()
    return '\n'.join(lines)


def _without_emphasis(pair: re.Match) -> str:
    """The text inside the pair where the pair marks emphasis: that text
    begins and ends with a letter or a digit, and none touches the pair from
    outside. Otherwise the pair as it stands, as in "2**3 + 4**5", where the
    characters are operators."""
    inside = pair.group(1)
    outside = pair.string[max(pair.start() - 1, 0):pair.start()] + pair.string[pair.end():pair.end() + 1]
    emphasis = (inside and _letter_or_digit(inside[0]) and _letter_or_digit(inside[-1])
                and not any(map(_letter_or_digit, outside)))
    return inside if emphasis else pair.group(0)


def _letter_or_digit(character: str) -> bool:
    return character.isalpha() or character.isdigit()


def _folded(word: str) -> str:
    # Lower case, not str.casefold, which also makes "ß" and "ss" equal.
    return word.lower() if word.rstrip(_TRAILING_PUNCTUATION).isalpha() else word


def distance(a: tuple, b: tuple, at_most: Optional[int] = None) -> int:
    """The fewest words to insert, delete or replace to turn ``a`` into
    ``b``. With ``at_most``, the count stops there: any result above it only
    says that the distance is greater."""
    start = 0
    while start < min(len(a), len(b)) and a[start] == b[start]:
        start += 1
    a, b = a[start:], b[start:]
    if not a or not b:
        return len(a) + len(b)
    if at_most is not None and abs(len(a) - len(b)) > at_most:
        return at_most + 1
    row = range(len(b) + 1)
    for i, word in enumerate(a, 1):
        above, row = row, [i]
        for j, other in enumerate(b, 1):
            row.append(min(above[j] + 1, row[j - 1] + 1, above[j - 1] + (word != other)))
        if at_most is not None and min(row) > at_most:
            return at_most + 1
    return row[-1]


def near_duplicates(a: tuple, b: tuple) -> bool:
    """Whether two passages, as ``comparison_words`` gives them, are copies of
    one statement. A passage with no words is a copy of nothing."""
    return bool(a and b) and distance(a, b, at_most=MAX_CHANGED_WORDS) <= MAX_CHANGED_WORDS
