"""Checking a candidate the model returned (Assertions REQ-04, REQ-06).

The model's output is untrusted input: a candidate is kept only when this
module finds, mechanically, every piece of its evidence in the sources the
model was given, the quoted text where it is cited, and every entity it is
about among the entities derived from those sources. The checks run in this
order, evidence piece by piece before the entities, and the first that fails
names the reason the candidate is dropped (REQ-06's three):

``evidence-unresolved``
    a piece names a source that was not given, or a line range that is not
    in it (not whole numbers, not ``1 <= start <= end <= the source's last
    line``). Also what a candidate missing its text or its evidence, or with
    them of the wrong type, is dropped as: REQ-06 has no reason of its own
    for a malformed candidate; ``detail`` says what is wrong.
``quote-mismatch``
    a piece's quote is not text of its cited lines. Whitespace runs are
    compared as one space, so a quote that crosses a wrapped line matches;
    every other character must be there. An empty or missing quote is a
    mismatch.
``unknown-entity``
    an ``about`` entry is not the identity of an entity derived from the
    given sources, or is the identity of two (two documents declaring one
    identifier: which was meant cannot be told). Also what a candidate
    missing ``about`` is dropped as.

A candidate that passes is turned into the body ``record.record`` takes: the
text, the entities' IRIs and the evidence in the two source-reference forms.
``record.record`` then resolves every reference against its source's current
state and the entities against the store; a refusal there drops the
candidate with that refusal's reason (``Dropped.from_refusal``).
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from ..assertions.record import EVIDENCE_UNRESOLVED, UNKNOWN_ENTITY, Refused
from .sources import Block, Entity

QUOTE_MISMATCH = 'quote-mismatch'
_SPACE = re.compile(r'\s+')


@dataclass(frozen=True)
class Dropped:
    reason: str
    detail: str

    @staticmethod
    def from_refusal(refused: Refused) -> 'Dropped':
        """A candidate the assertion record refused. Its reason is the
        refusal's when that is one of REQ-06's; any other (the evidence's
        source could not be read, a field that does not fit) leaves the
        location unresolved, and the detail says why."""
        reason = refused.code if refused.code in (EVIDENCE_UNRESOLVED, UNKNOWN_ENTITY) else EVIDENCE_UNRESOLVED
        return Dropped(reason, f'{refused.code}: {refused.message}')


def _flat(text: str) -> str:
    return _SPACE.sub(' ', text).strip()


def _whole(n) -> bool:
    return isinstance(n, int) and not isinstance(n, bool)


def check(candidate, blocks: dict[str, Block], entities: list[Entity]) -> 'dict | Dropped':
    """The body to record for ``candidate``, or the reason it is dropped."""
    if not isinstance(candidate, dict):
        return Dropped(EVIDENCE_UNRESOLVED, 'malformed: the candidate is not an object')
    text, about, pieces = candidate.get('text'), candidate.get('about'), candidate.get('evidence')
    if not isinstance(text, str) or not text.strip():
        return Dropped(EVIDENCE_UNRESOLVED, 'malformed: the candidate has no text')
    if not isinstance(pieces, list) or not pieces:
        return Dropped(EVIDENCE_UNRESOLVED, 'malformed: the candidate has no evidence')
    references = []
    for n, piece in enumerate(pieces):
        outcome = _piece(n, piece, blocks)
        if isinstance(outcome, Dropped):
            return outcome
        references.append(outcome)
    if not isinstance(about, list) or not about or not all(isinstance(a, str) for a in about):
        return Dropped(UNKNOWN_ENTITY, 'malformed: the candidate is about no entity')
    iris = []
    for identity in about:
        found = {e.iri for e in entities if e.identity == identity}
        if not found:
            return Dropped(UNKNOWN_ENTITY, f'{identity!r} is the identity of no entity derived from the sources')
        if len(found) > 1:
            return Dropped(UNKNOWN_ENTITY, f'{identity!r} is the identity of {len(found)} entities')
        iri = found.pop()
        if iri not in iris:
            iris.append(iri)
    return {'text': text.strip(), 'about': iris, 'evidence': references}


def _piece(n: int, piece, blocks: dict[str, Block]) -> 'dict | Dropped':
    where = f'evidence[{n}]'
    if not isinstance(piece, dict):
        return Dropped(EVIDENCE_UNRESOLVED, f'{where}: malformed: not an object')
    block = blocks.get(piece.get('source'))
    if block is None:
        return Dropped(EVIDENCE_UNRESOLVED, f'{where}: {piece.get("source")!r} is not a source that was given')
    start, end = piece.get('start_line'), piece.get('end_line')
    if not (_whole(start) and _whole(end) and 1 <= start <= end <= len(block.lines)):
        return Dropped(EVIDENCE_UNRESOLVED, f'{where}: lines {start!r}-{end!r} are not in {block.name!r}, '
                                            f'which has {len(block.lines)} line(s)')
    quote = piece.get('quote')
    if not isinstance(quote, str) or not _flat(quote) or _flat(quote) not in _flat('\n'.join(block.lines[start - 1:end])):
        return Dropped(QUOTE_MISMATCH, f'{where}: the quoted text is not in lines {start}-{end} of {block.name!r}')
    if 'artifactId' in block.reference:
        return {**block.reference, 'lineStart': start, 'lineEnd': end}
    return dict(block.reference)
