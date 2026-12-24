"""Where a semantic selection starts (Semantic Retrieval REQ-01).

A seed is an entity of the semantic layer. Each comes from one of three
places, and is written as a row of ``related.rq``'s parameters
(``semantics/queries/related.rq``'s header), which resolves it:

``workItemId``
    the request's work item: its node, ``urn:vertair:work-item:<id>``, as the
    record graph names it.
``question``
    each identity the question writes in the qualified-identifier form
    (``FEATURE-X#REQ-04``, or ``BRIEF-X#§1.1``) and each token that could be a
    document identifier (``FEATURE-X``: letters, digits and hyphens, with a
    capital letter and a hyphen); a token that names no entity resolves to
    nothing.
``ranking``
    each of the top ``K`` project passages V6's rankings return: a library or
    specification passage by its document and lines (``related.rq`` finds the
    innermost entity whose span holds them), a record's passage by its
    record's entity (a work item's, comment's, A2A message's or session's
    node; a delivery artifact through the Core record its index row was read
    from). A note, a platform passage or an untyped document seeds nothing.

The degraded selection (REQ-13, ``MEMORY_SEMANTIC_SELECTION=degraded``) seeds
from random entities instead: as many as the request would have had (its
work item, the identifiers its question names and K), each the entity of a
project passage drawn at random from the index, the same for the same
request, with ``from`` ``random``.
"""

from __future__ import annotations

import hashlib
import json
import random
import re
from dataclasses import dataclass
from typing import Optional

from django.db import connection

from index.models import (CLASS_A2A, CLASS_COMMENT, CLASS_DELIVERY, CLASS_LIBRARY, CLASS_SESSION,
                          CLASS_SPECIFICATION, CLASS_WORK_ITEM, SCOPE_PROJECT)
from semantics.records.names import comment_node, library_node, message_node, session_node, work_item_node

FROM_WORK_ITEM, FROM_QUESTION, FROM_RANKING, FROM_RANDOM = 'workItemId', 'question', 'ranking', 'random'

# A qualified identity: a document identifier, '#', and a local identifier or
# a section number (Specification Semantics REQ-04's qualified form; the
# profile's local identifiers are a word, a hyphen and digits).
_QUALIFIED = re.compile(r'(?<![\w.#§-])([A-Za-z0-9](?:[\w.-]*\w)?)#((?:[A-Z]+-[0-9]+[A-Za-z]?)|(?:§\d+(?:\.\d+)*))'
                        r'(?![\w-])')
_DOCUMENT = re.compile(r'(?<![\w.#§-])([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)(?![\w#-])')


@dataclass(frozen=True)
class Seed:
    """One row of related.rq's parameters. ``key`` is an IRI (written
    ``<…>``) or a literal; ``passage`` is ``(document IRI, first line, last
    line)`` for a passage seeded by its place in a document. ``unit`` is the
    passage that seeded it, for a ranking seed."""
    key: str
    origin: str
    passage: Optional[tuple] = None
    unit: Optional[int] = None


def literal(text: str) -> str:
    return json.dumps(text, ensure_ascii=False)


def iri(node) -> str:
    return f'<{node.value}>'


def work_item(work_item_id: str) -> Seed:
    return Seed(iri(work_item_node(work_item_id)), FROM_WORK_ITEM)


def from_question(question: str) -> list[Seed]:
    seeds = []
    for match in _QUALIFIED.finditer(question):
        seeds.append(f'{match.group(1)}#{match.group(2)}')
    for match in _DOCUMENT.finditer(question):
        seeds.append(match.group(1))
    return [Seed(literal(s), FROM_QUESTION) for s in dict.fromkeys(seeds)]


def of_unit(source_class: str, reference: dict, unit_id: int, origin: str) -> Optional[Seed]:
    """The seed a project passage gives, or None."""
    ref = reference or {}
    if source_class in (CLASS_LIBRARY, CLASS_SPECIFICATION):
        if ref.get('artifactId') and ref.get('lineStart') and ref.get('lineEnd'):
            return Seed(literal(f'unit:{unit_id}'), origin,
                        (iri(library_node(ref['artifactId'])), int(ref['lineStart']), int(ref['lineEnd'])), unit_id)
        return None
    if source_class == CLASS_WORK_ITEM and ref.get('workItemId'):
        return Seed(iri(work_item_node(ref['workItemId'])), origin, unit=unit_id)
    if source_class == CLASS_COMMENT and ref.get('commentId'):
        return Seed(iri(comment_node(ref['commentId'])), origin, unit=unit_id)
    if source_class == CLASS_A2A and ref.get('messageId'):
        return Seed(iri(message_node(ref['messageId'])), origin, unit=unit_id)
    if source_class == CLASS_SESSION and ref.get('sessionId'):
        return Seed(iri(session_node(ref['sessionId'])), origin, unit=unit_id)
    if source_class == CLASS_DELIVERY and ref.get('workItemId') and ref.get('deliveryArtifactId'):
        # The Core record the record graph read the delivery artifact's
        # aig:produced from (Record Graph REQ-08).
        return Seed(literal(f"core:work_item:{ref['workItemId']}#artifacts[{ref['deliveryArtifactId']}]"), origin,
                    unit=unit_id)
    return None


def from_ranking(candidates: list, count: int) -> list[Seed]:
    """The seeds of the top ``count`` project passages among ``candidates``
    (V6's fused candidates, best first)."""
    seeds = []
    for candidate in [c for c in candidates if c.scope == SCOPE_PROJECT][:count]:
        seed = of_unit(candidate.source_class, candidate.reference, candidate.unit_id, FROM_RANKING)
        if seed is not None:
            seeds.append(seed)
    return seeds


def at_random(count: int, request_key: str) -> list[Seed]:
    """The degraded selection's seeds: ``count`` seeds from project units
    drawn at random (a unit that seeds nothing is passed over), the same draw
    for the same ``request_key``."""
    with connection.cursor() as cur:
        cur.execute('SELECT id FROM index_unit WHERE current AND scope = %s ORDER BY id', [SCOPE_PROJECT])
        ids = [row[0] for row in cur.fetchall()]
    random.Random(hashlib.sha256(request_key.encode('utf-8')).hexdigest()).shuffle(ids)
    seeds = []
    for start in range(0, len(ids), 200):
        batch = ids[start:start + 200]
        with connection.cursor() as cur:
            cur.execute('SELECT id, source_class, reference FROM index_unit WHERE id = ANY(%s)', [batch])
            rows = {row[0]: row for row in cur.fetchall()}
        for unit_id in batch:
            if unit_id not in rows:
                continue
            _, source_class, reference = rows[unit_id]
            reference = json.loads(reference) if isinstance(reference, str) else reference
            seed = of_unit(source_class, reference, unit_id, FROM_RANDOM)
            if seed is not None:
                seeds.append(seed)
                if len(seeds) == count:
                    return seeds
    return seeds
